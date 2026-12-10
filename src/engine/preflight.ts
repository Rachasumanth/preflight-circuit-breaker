import type { EvidenceBundle, GateResult, JupiterQuoteRecord, RecordedCall, TradeIntent, Verdict } from '../core/types.js';
import {
  aggregate,
  caveatsOf,
  holdersGate,
  identityGate,
  liquidityGate,
  policy,
  POLICY_VERSION,
  priceGate,
  quotePoint,
  type HolderRow,
  type IdentityInput,
  type PriceInput,
} from '../policy/policy.js';
import type { EvidenceSource } from '../providers/types.js';
import { markEngineIssued } from './issued.js';

const net = '/onchain/networks/solana';

export interface PreflightResult {
  bundle: EvidenceBundle;
  verdict: Verdict;
  /** Set only when an approved verdict was produced. The signer refuses anything else. */
  approved: boolean;
}

type CG = Record<string, any>;

async function tryCg(source: EvidenceSource, store: Record<string, RecordedCall>, name: string, path: string, query?: Record<string, string>) {
  try {
    const rec = await source.cg(path, query);
    store[name] = rec;
    return rec.body as CG;
  } catch (e) {
    return { __error: (e as Error).message } as CG;
  }
}

const errored = (x: CG | undefined) => !x || '__error' in x || x.error || x.status?.error_code;

export async function preflight(intent: TradeIntent, source: EvidenceSource, now = new Date()): Promise<PreflightResult> {
  // Replayed evidence is judged as of the moment it was captured, so freshness gates mean the same thing
  // they meant then. Everything else (bundle timestamp, signing freshness) uses the real clock.
  const policyNow = source.capturedAtUtc ? new Date(source.capturedAtUtc) : now;
  const cgp: Record<string, RecordedCall> = {};
  const quotes: JupiterQuoteRecord[] = [];
  const gates: GateResult[] = [];
  const mint = intent.mint;

  // ---- CoinGecko evidence (parallel)
  const [info, holdersBody, poolsBody] = await Promise.all([
    tryCg(source, cgp, 'token_info', `${net}/tokens/${mint}/info`),
    tryCg(source, cgp, 'top_holders', `${net}/tokens/${mint}/top_holders`, { holders: '40' }),
    tryCg(source, cgp, 'token_pools', `${net}/tokens/${mint}/pools`),
  ]);
  const infoAttr = errored(info) ? null : (info.data?.attributes as CG | undefined) ?? null;
  const decimals = Number(infoAttr?.decimals ?? NaN);

  // ---- Gate 0: identity (+ ticker collision lookup)
  let collision: IdentityInput['collision'] = null;
  let collisionError: string | null = null;
  if (infoAttr) {
    const search = await tryCg(source, cgp, 'symbol_search', '/search', { query: intent.claimed_symbol });
    if (errored(search)) collisionError = String(search.__error ?? 'search failed');
    else {
      const exact = ((search.coins as CG[]) ?? [])
        .filter((c) => String(c.symbol).toLowerCase() === intent.claimed_symbol.toLowerCase() && c.market_cap_rank)
        .sort((a, b) => a.market_cap_rank - b.market_cap_rank)[0];
      if (exact && exact.id !== infoAttr.coingecko_coin_id) {
        const coin = await tryCg(source, cgp, 'collision_coin', `/coins/${exact.id}`, {
          localization: 'false', tickers: 'false', market_data: 'false', community_data: 'false', developer_data: 'false', sparkline: 'false',
        });
        if (errored(coin)) collisionError = String(coin.__error ?? 'coin lookup failed');
        else collision = { id: exact.id, market_cap_rank: exact.market_cap_rank, solana_contract: coin.platforms?.solana || null };
      }
    }
  }
  let idGate = identityGate({ claimed_symbol: intent.claimed_symbol, mint, info: infoAttr as IdentityInput['info'], collision });
  if (collisionError && idGate.status === 'pass') {
    idGate = { ...idGate, status: 'unverifiable', reasons: ['PROVIDER_ERROR'], explanation: `Ticker-collision lookup failed: ${collisionError}` };
  }
  gates.push(idGate);

  // ---- Reference price evidence
  let reference: PriceInput['reference'] = null;
  if (intent.rwa_id) {
    const rwa = await tryCg(source, cgp, 'rwa_tickers', `/rwas/${intent.rwa_id}/tickers`, { depth: 'true' });
    if (!errored(rwa)) {
      reference = {
        kind: 'rwa_venues',
        venues: ((rwa.tickers as CG[]) ?? []).map((t) => ({
          market: String(t.market?.identifier ?? t.market?.name ?? '?') + ' ' + String(t.market?.name ?? ''),
          price_usd: Number(t.converted_last?.usd ?? 0),
          is_stale: !!t.is_stale,
          is_anomaly: !!t.is_anomaly,
          volume: Number(t.converted_volume?.usd ?? 0),
        })),
      };
    }
  } else if (infoAttr?.coingecko_coin_id) {
    const sp = await tryCg(source, cgp, 'reference_price', '/simple/price', { ids: String(infoAttr.coingecko_coin_id), vs_currencies: 'usd', include_last_updated_at: 'true' });
    if (!errored(sp)) {
      const row = sp[String(infoAttr.coingecko_coin_id)];
      reference = { kind: 'coin_price', price_usd: row?.usd ?? null, last_updated_at_s: row?.last_updated_at ?? null, source: 'coingecko_global' };
    }
  } else if (infoAttr) {
    const sp = await tryCg(source, cgp, 'reference_price', '/simple/token_price/solana', { contract_addresses: mint, vs_currencies: 'usd', include_last_updated_at: 'true' });
    if (!errored(sp)) {
      const row = sp[mint] ?? Object.values(sp)[0];
      reference = { kind: 'coin_price', price_usd: (row as CG)?.usd ?? null, last_updated_at_s: (row as CG)?.last_updated_at ?? null, source: 'coingecko_onchain' };
    }
    if (!reference || reference.kind !== 'coin_price' || !reference.price_usd) {
      // Fresh long-tail tokens often have no aggregated price yet. Fall back to the deepest CoinGecko pool's USD price.
      const pools = errored(poolsBody) ? [] : ((poolsBody.data as CG[]) ?? []);
      const best = [...pools].sort((a, b) => Number(b.attributes?.reserve_in_usd ?? 0) - Number(a.attributes?.reserve_in_usd ?? 0))[0];
      const px = Number(best?.attributes?.base_token_price_usd ?? NaN);
      if (Number.isFinite(px) && px > 0) reference = { kind: 'coin_price', price_usd: px, last_updated_at_s: null, source: 'coingecko_onchain_pool' };
    }
  }

  // ---- Jupiter quote ladder (ascending, stop at the first violation, then bisect, then the exact order)
  const ask = async (usd: number) => {
    const existing = quotes.find((q) => q.usd_in === usd);
    if (existing) return existing;
    const q = await source.quote(mint, usd);
    quotes.push(q);
    return q;
  };
  const ceiling = policy.impact_ceiling_pct;
  let ladderNote: string | null = null;
  if (Number.isFinite(decimals)) {
    try {
      let basePrice: number | null = null;
      let lastOk = 0;
      let firstFail = 0;
      for (const usd of policy.ladder_usd) {
        const q = await ask(usd);
        const pt = quotePoint(q, decimals);
        if (!pt) {
          if (usd === policy.ladder_usd[0]) break;
          firstFail = usd;
          break;
        }
        basePrice ??= pt.price;
        if ((pt.price / basePrice - 1) * 100 <= ceiling) lastOk = usd;
        else {
          firstFail = usd;
          break;
        }
      }
      if (basePrice !== null && firstFail && lastOk) {
        let lo = lastOk;
        let hi = firstFail;
        for (let i = 0; i < policy.max_bisections && hi / lo > 1.3; i++) {
          const mid = Math.round(Math.sqrt(lo * hi));
          if (mid <= lo || mid >= hi) break;
          const pt = quotePoint(await ask(mid), decimals);
          if (pt && (pt.price / basePrice - 1) * 100 <= ceiling) lo = mid;
          else hi = mid;
        }
      }
      await ask(intent.usd_size);
    } catch (e) {
      ladderNote = (e as Error).message;
    }
  }

  // ---- Holder classification inputs
  const holderRows: HolderRow[] = errored(holdersBody) ? [] : (holdersBody.data?.attributes?.holders as HolderRow[]) ?? [];
  const poolAddresses = new Set<string>(((errored(poolsBody) ? [] : (poolsBody.data as CG[])) ?? []).map((p) => String(p.attributes?.address)));
  const ammKeys = new Set<string>();
  for (const q of quotes) for (const r of ((q.quote as CG | null)?.routePlan as CG[]) ?? []) if (r.swapInfo?.ammKey) ammKeys.add(String(r.swapInfo.ammKey));
  let owners: Record<string, string | null> = {};
  let holdersGateResult: GateResult;
  if (errored(holdersBody)) {
    holdersGateResult = { gate: 'holders', status: 'unverifiable', reasons: ['PROVIDER_ERROR'], metrics: {}, explanation: `CoinGecko top_holders unavailable: ${String(holdersBody.__error ?? 'error')}` };
  } else {
    try {
      owners = await source.accountOwners(holderRows.map((h) => h.address));
      holdersGateResult = holdersGate({
        holders: holderRows,
        last_updated_at: holdersBody.data?.attributes?.last_updated_at ?? null,
        now_ms: policyNow.getTime(),
        pool_addresses: poolAddresses,
        amm_keys: ammKeys,
        owners,
      });
    } catch (e) {
      holdersGateResult = { gate: 'holders', status: 'unverifiable', reasons: ['PROVIDER_ERROR'], metrics: {}, explanation: `Holder account classification failed: ${(e as Error).message}` };
    }
  }
  gates.push(holdersGateResult);

  // ---- Gate 2 + 3
  const tvl = errored(poolsBody) ? null : ((poolsBody.data as CG[]) ?? []).reduce((s, p) => s + Number(p.attributes?.reserve_in_usd ?? 0), 0);
  if (!Number.isFinite(decimals)) {
    gates.push({ gate: 'liquidity', status: 'unverifiable', reasons: ['PROVIDER_ERROR'], metrics: {}, explanation: 'Token decimals unknown (CoinGecko info unavailable).' });
    gates.push({ gate: 'price', status: 'unverifiable', reasons: ['PROVIDER_ERROR'], metrics: {}, explanation: 'Token decimals unknown (CoinGecko info unavailable).' });
  } else {
    let liq = liquidityGate({ decimals, order_usd: intent.usd_size, quotes, advertised_tvl_usd: tvl });
    if (ladderNote && liq.status !== 'veto') liq = { ...liq, status: 'unverifiable', reasons: ['PROVIDER_ERROR'], explanation: `Quote evidence incomplete: ${ladderNote}` };
    gates.push(liq);
    const basePt = quotes.length ? quotePoint([...quotes].sort((a, b) => a.usd_in - b.usd_in)[0], decimals) : null;
    // A pool-derived reference is circular when the deepest CoinGecko pool is one Jupiter routes through.
    if (reference?.kind === 'coin_price' && reference.source !== 'coingecko_global') {
      const pools = errored(poolsBody) ? [] : ((poolsBody.data as CG[]) ?? []);
      const deepest = [...pools].sort((a, b) => Number(b.attributes?.reserve_in_usd ?? 0) - Number(a.attributes?.reserve_in_usd ?? 0))[0];
      reference = { ...reference, circular: !!deepest && ammKeys.has(String(deepest.attributes?.address)) };
    }
    gates.push(priceGate({ jupiter_price_usd: basePt?.price ?? null, reference, now_ms: policyNow.getTime() }));
  }

  const agg = aggregate(gates);
  const liqMetrics = gates.find((g) => g.gate === 'liquidity')?.metrics;
  const safe = liqMetrics && typeof liqMetrics.safe_max_usd_size === 'number' && agg.kind !== 'REFUSED_UNVERIFIABLE' ? (liqMetrics.safe_max_usd_size as number) : null;
  const verdict: Verdict = {
    kind: agg.kind,
    reasons: agg.reasons,
    safe_max_usd_size: agg.kind === 'APPROVED' ? null : safe,
    caveats: caveatsOf(gates),
    gates,
    summary: agg.summary,
    data_source: source.capturedAtUtc ? { mode: source.mode, captured_at_utc: source.capturedAtUtc } : { mode: source.mode },
  };
  const approved = agg.kind === 'APPROVED';
  const bundle: EvidenceBundle = {
    policy_version: POLICY_VERSION,
    timestamp_utc: now.toISOString(),
    coingecko_payloads: cgp,
    jupiter_quotes: [...quotes].sort((a, b) => a.usd_in - b.usd_in),
    agent_intent: intent,
    verdict,
    final_order_size: approved ? intent.usd_size : 0,
  };
  const result: PreflightResult = { bundle, verdict, approved };
  markEngineIssued(result);
  return result;
}
