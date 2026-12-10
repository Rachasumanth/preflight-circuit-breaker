import type { JupiterQuoteRecord, RecordedCall } from '../src/core/types.js';
import type { EvidenceSource } from '../src/providers/types.js';

export const MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const rec = (url: string, body: unknown): RecordedCall => ({ url, fetched_at: new Date().toISOString(), status: 200, body });

export interface FakeOpts {
  symbol?: string;
  coinId?: string | null;
  decimals?: number;
  /** price impact model: impact% for a given usd size */
  impact?: (usd: number) => number;
  basePrice?: number;
  refPrice?: number | null;
  tvl?: number;
  holders?: Array<{ rank: number; address: string; label: string | null; percentage: string }>;
  holdersUpdated?: string;
  failCg?: string[];
  rwa?: Array<{ market: string; usd: number; stale?: boolean; anomaly?: boolean }>;
  searchCollision?: { id: string; rank: number; contract: string | null };
  honeypot?: boolean;
  noRoute?: boolean;
}

/** Hand-built provider that follows CoinGecko/Jupiter response shapes. */
export function fakeSource(o: FakeOpts = {}): EvidenceSource & { calls: string[] } {
  const calls: string[] = [];
  const decimals = o.decimals ?? 5;
  const base = o.basePrice ?? 0.00001;
  const impact = o.impact ?? (() => 0.1);
  const holders =
    o.holders ?? Array.from({ length: 12 }, (_, i) => ({ rank: i + 1, address: i === 0 ? '51yZyDSnec4xnUv7XLRVYcDyV4x3wUtzrDcRaYbmQU5j' : `${'H'.repeat(1)}${i}`.padEnd(44, 'x'), label: null, percentage: String(3 - i * 0.1) }));
  return {
    mode: 'live',
    calls,
    async cg(path, query) {
      calls.push(path);
      if (o.failCg?.some((f) => path.includes(f))) throw new Error('boom ' + path);
      if (path.endsWith('/info')) return rec(path, { data: { attributes: { address: MINT, symbol: o.symbol ?? 'BONK', decimals, coingecko_coin_id: o.coinId === undefined ? 'bonk' : o.coinId, is_honeypot: o.honeypot ? 'yes' : 'no' } } });
      if (path.endsWith('/top_holders')) return rec(path, { data: { attributes: { last_updated_at: o.holdersUpdated ?? new Date().toISOString(), holders } } });
      if (path.endsWith('/pools')) return rec(path, { data: [{ attributes: { address: 'PoolAddr1111111111111111111111111111111111111', reserve_in_usd: String(o.tvl ?? 1_000_000), base_token_price_usd: String(base) } }] });
      if (path === '/search') {
        return rec(path, { coins: o.searchCollision ? [{ id: o.searchCollision.id, symbol: o.symbol ?? 'BONK', market_cap_rank: o.searchCollision.rank }] : [] });
      }
      if (path.startsWith('/coins/')) return rec(path, { platforms: { solana: o.searchCollision?.contract ?? null } });
      if (path === '/simple/price') {
        const id = query!.ids;
        return rec(path, { [id]: o.refPrice === null ? {} : { usd: o.refPrice ?? base, last_updated_at: Math.floor(Date.now() / 1000) - 20 } });
      }
      if (path === '/simple/token_price/solana') return rec(path, {});
      if (path.startsWith('/rwas/')) {
        return rec(path, { tickers: (o.rwa ?? []).map((t) => ({ market: { identifier: t.market, name: t.market }, converted_last: { usd: t.usd }, converted_volume: { usd: 1000 }, is_stale: !!t.stale, is_anomaly: !!t.anomaly })) });
      }
      throw new Error('unexpected cg path ' + path);
    },
    async quote(_mint, usd): Promise<JupiterQuoteRecord> {
      calls.push('quote:' + usd);
      if (o.noRoute) return { usd_in: usd, fetched_at: new Date().toISOString(), quote: null, error: 'no route' };
      const price = base * (1 + impact(usd) / 100);
      const out = Math.round((usd / price) * 10 ** decimals);
      return { usd_in: usd, fetched_at: new Date().toISOString(), quote: { inAmount: String(usd * 1e6), outAmount: String(out), routePlan: [{ swapInfo: { ammKey: 'AmmKey1111111111111111111111111111111111111', label: 'Fake' } }] } };
    },
    async accountOwners(addresses) {
      return Object.fromEntries(addresses.map((a) => [a, null]));
    },
  };
}
