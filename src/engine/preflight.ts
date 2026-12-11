import type { EvidenceBundle, ExitQuoteRecord, GateResult, JupiterQuoteRecord, MintAccountEvidence, RecordedCall, RpcEvidence, TradeIntent, Verdict } from '../core/types.js';
import {
  aggregate,
  caveatsOf,
  ghostProbeUsd,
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
import { NoRecordedData, type EvidenceSource } from '../providers/types.js';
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
  // Read the mint account from Solana only for an authority CoinGecko did not report. A failed read leaves the authority unknown.
  let mintEvidence: MintAccountEvidence | undefined;
  if (infoAttr && (infoAttr.mint_authority == null || infoAttr.freeze_authority == null)) {
    try {
      mintEvidence = await source.mintAccount(mint);
    } catch (e) {
      if (!(e instanceof NoRecordedData)) mintEvidence = { fetched_at: new Date().toISOString(), owner: null, parsed: false, mint_authority: null, freeze_authority: null, extensions: [], error: `rpc error: ${(e as Error).message.slice(0, 80)}` };
    }
  }
  let idGate = identityGate({ claimed_symbol: intent.claimed_symbol, mint, info: infoAttr as IdentityInput['info'], chain: mintEvidence ?? null, collision });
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

  // ---- Jupiter quote ladder: ascending until the first violation, then interpolate to a tight bound, then the order size.
  const ask = async (usd: number) => {
    const existing = quotes.find((q) => q.usd_in === usd);
    if (existing) return existing;
    const q = await source.quote(mint, usd);
    quotes.push(q);
    return q;
  };
  const ceiling = policy.impact_ceiling_pct;
  const bisect = policy.bisect;
  /** Replays only hold the sizes that were recorded. Missing ones end the refinement instead of failing the verdict. */
  const askOrStop = async (usd: number) => {
    try {
      return await ask(usd);
    } catch (e) {
      if (e instanceof NoRecordedData) return null;
      throw e;
    }
  };
  let ladderNote: string | null = null;
  let exitRecord: ExitQuoteRecord | null = null;
  const tvlForProbe = errored(poolsBody) ? null : ((poolsBody.data as CG[]) ?? []).reduce((s, p) => s + Number(p.attributes?.reserve_in_usd ?? 0), 0);
  if (Number.isFinite(decimals)) {
    try {
      let basePrice: number | null = null;
      let lastOk = 0;
      let lastOkImpact = 0;
      let firstFail = 0;
      let firstFailImpact = 0;
      const rungs: number[] = [...policy.ladder_usd];
      for (let ri = 0; ri < rungs.length; ri++) {
        const usd = rungs[ri];
        const q = await ask(usd);
        const pt = quotePoint(q, decimals);
        if (!pt) {
          if (usd === policy.ladder_usd[0]) break;
          firstFail = usd;
          firstFailImpact = Infinity;
          break;
        }
        basePrice ??= pt.price;
        const impact = (pt.price / basePrice - 1) * 100;
        if (impact <= ceiling) {
          lastOk = usd;
          lastOkImpact = impact;
          // The whole ladder is inside the ceiling. Keep climbing to (1) the size that would prove the TVL-implied depth is real
          // and (2) the requested order size if it is larger, so that a refusal bisects up to the order and not from the ladder top.
          if (ri === rungs.length - 1 && usd === policy.ladder_usd[policy.ladder_usd.length - 1]) {
            const probe = ghostProbeUsd(tvlForProbe);
            const extra = [probe, intent.usd_size > usd && intent.usd_size <= 50_000_000 ? intent.usd_size : null].filter((x): x is number => x !== null);
            for (const x of [...new Set(extra)].sort((a, b) => a - b)) if (x > usd) rungs.push(x);
          }
        } else {
          firstFail = usd;
          firstFailImpact = impact;
          break;
        }
      }
      if (basePrice !== null && firstFail && lastOk) {
        let lo = lastOk, hi = firstFail, ilo = lastOkImpact, ihi = firstFailImpact;
        for (let step = 0; step < bisect.max_steps; step++) {
          if ((hi - lo) / lo <= bisect.rel_tol || hi - lo <= bisect.abs_tol_usd) break;
          // Secant step toward the ceiling, kept away from the ends so every step makes progress.
          const t = Number.isFinite(ihi) && ihi > ilo ? (ceiling - ilo) / (ihi - ilo) : 0.5;
          const mid = Math.round(lo + Math.min(0.9, Math.max(0.1, t)) * (hi - lo));
          if (mid <= lo || mid >= hi) break;
          const mq = await askOrStop(mid);
          if (!mq) break;
          const pt = quotePoint(mq, decimals);
          const impact = pt ? (pt.price / basePrice - 1) * 100 : Infinity;
          if (impact <= ceiling) { lo = mid; ilo = impact; } else { hi = mid; ihi = impact; }
        }
      }
      await ask(intent.usd_size);
      // Exit liquidity: sell back what a $500 buy receives.
      const probeBuy = await askOrStop(policy.exit.probe_usd);
      const outRaw = (probeBuy?.quote as { outAmount?: string } | null)?.outAmount;
      if (outRaw && source.exitRecorded !== false) {
        try {
          exitRecord = await source.exitQuote(mint, outRaw, policy.exit.probe_usd);
        } catch (e) {
          if (!(e instanceof NoRecordedData)) throw e;
        }
      }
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
  let rpcEvidence: RpcEvidence | undefined;
  let holdersGateResult: GateResult;
  if (errored(holdersBody)) {
    holdersGateResult = { gate: 'holders', status: 'unverifiable', reasons: ['PROVIDER_ERROR'], metrics: {}, explanation: `CoinGecko top_holders unavailable: ${String(holdersBody.__error ?? 'error')}` };
  } else {
    try {
      owners = await source.accountOwners(holderRows.map((h) => h.address));
      rpcEvidence = { fetched_at: new Date().toISOString(), owners };
      const holderInput = {
        holders: holderRows,
        last_updated_at: holdersBody.data?.attributes?.last_updated_at ?? null,
        now_ms: policyNow.getTime(),
        pool_addresses: poolAddresses,
        amm_keys: ammKeys,
        owners,
      };
      holdersGateResult = holdersGate(holderInput);
      // Only when a CoinGecko-listed coin actually breaches: fetch its market data (one cached call) and judge again. The
      // payload is stored in the bundle, so the softened result can be recomputed from the bundle alone.
      if (holdersGateResult.status === 'veto' && infoAttr?.coingecko_coin_id) {
        const mk = await tryCg(source, cgp, 'coin_market', '/coins/markets', { vs_currency: 'usd', ids: String(infoAttr.coingecko_coin_id) });
        const row = Array.isArray(mk) ? (mk as unknown as CG[])[0] : null;
        if (row) holdersGateResult = holdersGate({ ...holderInput, established: { coin_id: String(infoAttr.coingecko_coin_id), market_cap_rank: row.market_cap_rank ?? null, volume_24h_usd: row.total_volume ?? null } });
      }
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
    const poolList = errored(poolsBody) ? [] : ((poolsBody.data as CG[]) ?? []);
    const volume24 = poolList.some((p) => p.attributes?.volume_usd?.h24 !== undefined) ? poolList.reduce((s, p) => s + Number(p.attributes?.volume_usd?.h24 ?? 0), 0) : null;
    const tx24 = poolList.some((p) => p.attributes?.transactions?.h24 !== undefined) ? poolList.reduce((s, p) => s + Number(p.attributes?.transactions?.h24?.buys ?? 0) + Number(p.attributes?.transactions?.h24?.sells ?? 0), 0) : null;
    let liq = liquidityGate({ decimals, order_usd: intent.usd_size, quotes, advertised_tvl_usd: tvl, volume_24h_usd: volume24, tx_24h: tx24, exit: exitRecord, exit_expected: source.exitRecorded !== false });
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
  // Only a size refusal carries a safe size. On a veto or an unverifiable result a "safe size" would invite an agent to trade a token it must not trade.
  const safe = liqMetrics && typeof liqMetrics.safe_max_usd_size === 'number' && agg.kind === 'REFUSED_OVERSIZE' ? (liqMetrics.safe_max_usd_size as number) : null;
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
    jupiter_exit_quote: exitRecord,
    solana_rpc: rpcEvidence || mintEvidence ? { fetched_at: rpcEvidence?.fetched_at ?? mintEvidence!.fetched_at, owners: rpcEvidence?.owners ?? {}, ...(mintEvidence ? { mint_account: mintEvidence } : {}) } : undefined,
    agent_intent: intent,
    verdict,
    final_order_size: approved ? intent.usd_size : 0,
  };
  const result: PreflightResult = { bundle, verdict, approved };
  markEngineIssued(result);
  return result;
}
