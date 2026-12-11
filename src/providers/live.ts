import { config, USDC_MINT } from '../core/config.js';
import type { ExitQuoteRecord, JupiterQuoteRecord, MintAccountEvidence, RecordedCall } from '../core/types.js';
import { RateGate, TtlCache } from './cache.js';
import type { EvidenceSource } from './types.js';

/** TTLs per endpoint family (seconds). Spec: 15-60s for market data. */
export function ttlFor(path: string): number {
  if (path.includes('/top_holders')) return 60_000;
  if (path.endsWith('/info')) return 300_000; // token metadata barely changes
  if (path.includes('/pools') || path.includes('/search/pools') || path.includes('trending_pools')) return 45_000;
  if (path.startsWith('/rwas/')) return 45_000;
  if (path.startsWith('/coins/')) return 300_000;
  if (path.startsWith('/search')) return 300_000;
  return 30_000;
}

const cgCache = new TtlCache<RecordedCall>();
const jupCache = new TtlCache<JupiterQuoteRecord>();
const exitCache = new TtlCache<ExitQuoteRecord>();
const mintCache = new TtlCache<MintAccountEvidence>();
const rpcCache = new TtlCache<Record<string, string | null>>();
const cgGate = new RateGate(config.cgRps);
const jupGate = new RateGate(2);

export const cacheStats = () => ({ coingecko: cgCache.stats(), jupiter: jupCache.stats(), rpc: rpcCache.stats() });

function qs(query?: Record<string, string>) {
  if (!query) return '';
  const k = Object.keys(query).sort();
  return k.length ? '?' + k.map((x) => `${encodeURIComponent(x)}=${encodeURIComponent(query[x])}`).join('&') : '';
}

async function fetchJson(url: string, init: RequestInit, retries = 1): Promise<{ status: number; body: unknown }> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
    if (res.status === 429 && attempt < retries) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 1500;
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = { _raw: text.slice(0, 500) };
    }
    return { status: res.status, body };
  }
}

export class LiveSource implements EvidenceSource {
  readonly mode = 'live' as const;

  async cg(path: string, query?: Record<string, string>): Promise<RecordedCall> {
    if (!config.coingeckoKey) throw new Error('COINGECKO_API_KEY is not configured');
    const redacted = `${config.coingeckoBase}${path}${qs(query)}`;
    return cgCache.get(redacted, ttlFor(path), async () => {
      await cgGate.wait();
      const { status, body } = await fetchJson(redacted, { headers: { 'x-cg-pro-api-key': config.coingeckoKey, accept: 'application/json' } });
      if (status >= 400) throw new Error(`coingecko ${status} for ${path}`);
      return { url: redacted, fetched_at: new Date().toISOString(), status, body };
    });
  }

  async quote(mint: string, usd: number): Promise<JupiterQuoteRecord> {
    const amount = Math.round(usd * 1e6);
    const url = `${config.jupiterBase}/quote?inputMint=${USDC_MINT}&outputMint=${mint}&amount=${amount}&slippageBps=50&restrictIntermediateTokens=true`;
    return jupCache.get(url, 15_000, async () => {
      await jupGate.wait();
      try {
        const { status, body } = await fetchJson(url, { headers: { accept: 'application/json' } }, 2);
        const fetched_at = new Date().toISOString();
        if (status >= 400 || (body as { error?: string }).error) {
          return { usd_in: usd, fetched_at, quote: null, error: `jupiter ${status}: ${JSON.stringify(body).slice(0, 200)}` };
        }
        return { usd_in: usd, fetched_at, quote: body };
      } catch (e) {
        return { usd_in: usd, fetched_at: new Date().toISOString(), quote: null, error: `jupiter fetch failed: ${(e as Error).message}` };
      }
    });
  }

  async exitQuote(mint: string, rawAmount: string, buyUsd: number): Promise<ExitQuoteRecord> {
    const url = `${config.jupiterBase}/quote?inputMint=${mint}&outputMint=${USDC_MINT}&amount=${rawAmount}&slippageBps=50&restrictIntermediateTokens=true`;
    return exitCache.get(url, 15_000, async () => {
      await jupGate.wait();
      const base = { token_amount_raw: rawAmount, buy_usd: buyUsd, fetched_at: new Date().toISOString() };
      try {
        const { status, body } = await fetchJson(url, { headers: { accept: 'application/json' } }, 2);
        const b = body as { error?: string; errorCode?: string; outAmount?: string };
        if (status < 400 && !b.error && b.outAmount) return { ...base, quote: body, no_route: false };
        const noRoute = status === 400 && (b.errorCode === 'COULD_NOT_FIND_ANY_ROUTE' || /no routes? found|could not find any route/i.test(String(b.error)));
        return { ...base, quote: null, no_route: noRoute, error: `jupiter ${status}: ${JSON.stringify(body).slice(0, 200)}` };
      } catch (e) {
        return { ...base, quote: null, no_route: false, error: `jupiter fetch failed: ${(e as Error).message}` };
      }
    });
  }

  async mintAccount(mint: string): Promise<MintAccountEvidence> {
    return mintCache.get(mint, 300_000, async () => {
      const fetched_at = new Date().toISOString();
      try {
        const { body } = await fetchJson(config.mainnetRpc, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [mint, { encoding: 'jsonParsed' }] }),
        });
        const value = (body as { result?: { value: { owner: string; data?: { parsed?: { type?: string; info?: Record<string, any> } } } | null } }).result?.value;
        if (value === undefined) return { fetched_at, owner: null, parsed: false, mint_authority: null, freeze_authority: null, extensions: [], error: 'rpc getAccountInfo failed' };
        if (value === null) return { fetched_at, owner: null, parsed: false, mint_authority: null, freeze_authority: null, extensions: [], error: 'account does not exist' };
        const parsed = value.data?.parsed;
        if (parsed?.type !== 'mint') return { fetched_at, owner: value.owner, parsed: false, mint_authority: null, freeze_authority: null, extensions: [], error: 'account is not an SPL mint' };
        const info = parsed.info ?? {};
        return { fetched_at, owner: value.owner, parsed: true, mint_authority: info.mintAuthority ?? null, freeze_authority: info.freezeAuthority ?? null, extensions: ((info.extensions as Array<{ extension?: string }>) ?? []).map((e) => String(e.extension)).filter(Boolean) };
      } catch (e) {
        return { fetched_at, owner: null, parsed: false, mint_authority: null, freeze_authority: null, extensions: [], error: `rpc error: ${(e as Error).message.slice(0, 80)}` };
      }
    });
  }

  async accountOwners(addresses: string[]): Promise<Record<string, string | null>> {
    const key = [...addresses].sort().join(',');
    return rpcCache.get(key, 120_000, async () => {
      const out: Record<string, string | null> = {};
      for (let i = 0; i < addresses.length; i += 100) {
        const chunk = addresses.slice(i, i + 100);
        const { body } = await fetchJson(config.mainnetRpc, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [chunk, { encoding: 'base64', dataSlice: { offset: 0, length: 0 } }] }),
        });
        const value = (body as { result?: { value: Array<{ owner: string } | null> } }).result?.value;
        if (!value) throw new Error('rpc getMultipleAccounts failed');
        chunk.forEach((a, j) => (out[a] = value[j]?.owner ?? null));
      }
      return out;
    });
  }
}
