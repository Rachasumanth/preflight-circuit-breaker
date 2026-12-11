/** Policy v1. Pure, deterministic functions. No I/O, no clocks, no randomness, no LLM. */
import { PublicKey } from '@solana/web3.js';
import type { ExitQuoteRecord, GateResult, JupiterQuoteRecord, MintAccountEvidence, ReasonCode } from '../core/types.js';
import { AMM_PROGRAMS } from './amm-programs.js';
import { BURN_SINKS, HOLDER_ALLOWLIST } from './allowlist.js';

export const POLICY_VERSION = 'pfcb-policy-v1.1';

export const policy = {
  version: POLICY_VERSION,
  impact_ceiling_pct: 2,
  /** USD sizes quoted in ascending order. Bisection refines the first bracket that crosses the ceiling. */
  ladder_usd: [10, 100, 500, 2000, 10000, 50000],
  /** Bisect the first bracket that crosses the ceiling until it is this tight (relative to its lower end, or in dollars), at most max_steps quotes. */
  bisect: { max_steps: 5, rel_tol: 0.02, abs_tol_usd: 50 },
  /** When every ladder quote is inside the ceiling, test the TVL-implied depth directly with one quote (capped here). */
  ghost_probe_cap_usd: 2_000_000,
  /** Exit liquidity: the tokens a buy receives must be sellable back to USDC. Calibrated on 67 live tokens: median round-trip loss 2.3% at $500, worst sellable 17.3% (a $17k-TVL pool where $500 is 3% of the pool). */
  exit: { probe_usd: 500, max_roundtrip_loss_pct: 25 },
  /** Advertised TVL with almost no trading is not live liquidity. Calibration: 3 pools sit at 7,000x to 13,000x TVL/24h volume, the next highest is 100x. */
  dormant: { min_tvl_usd: 100_000, max_tvl_to_volume: 500 },
  holders: {
    top1_max_pct: 35,
    top10_max_pct: 70,
    max_age_s: 3600,
    min_holders: 5,
    /**
     * A breach on an established coin is shown as a note, not a veto. Chosen from 12 live breaches (docs/CALIBRATION.md): rank
     * alone would also soften TRUMP, BP, CASH, CARDS and YZY, which are real concentration risks. These four limits separate
     * RAY (rank 113, top holder 50.9%) and USDT (rank 3, 43.2%) from the nearest veto, TRUMP (rank 128, 68.6%).
     */
    established: { max_rank: 150, min_volume_24h_usd: 10_000_000, top1_max_pct: 60, top10_max_pct: 90 },
  },
  ghost: { max_ratio: 5, cpmm_depth_factor: 0.0102, min_tvl_usd: 20000 },
  price: { token_max_dev_pct: 5, rwa_max_dev_pct: 3, rwa_min_venues: 3, ref_max_age_s: 900 },
  excluded_venue_regex: 'raydium|orca|meteora|whirlpool|lifinity|phoenix|jupiter|solana|pump',
} as const;

export type Policy = typeof policy;

const SYSTEM_PROGRAM = '11111111111111111111111111111111';

// ---------------------------------------------------------------- Gate 0: identity
/** "$WIF", "wif" and "WIF" are the same ticker. Anything else is a different one. */
export const normSym = (s: string | undefined | null) => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

export interface IdentityInput {
  claimed_symbol: string;
  mint: string;
  info: { symbol?: string; name?: string; coingecko_coin_id?: string | null; is_honeypot?: unknown; mint_authority?: unknown; freeze_authority?: unknown } | null;
  /** The mint account read from Solana. Used only for an authority that CoinGecko did not report. */
  chain?: MintAccountEvidence | null;
  /** Highest-ranked CoinGecko coin with the same ticker, if any. */
  collision: { id: string; market_cap_rank: number | null; solana_contract: string | null } | null;
}

export function identityGate(i: IdentityInput): GateResult {
  const reasons: ReasonCode[] = [];
  const metrics: GateResult['metrics'] = {
    claimed_symbol: i.claimed_symbol,
    coingecko_symbol: i.info?.symbol ?? null,
    coingecko_coin_id: i.info?.coingecko_coin_id ?? null,
    collision_coin_id: i.collision?.id ?? null,
    collision_rank: i.collision?.market_cap_rank ?? null,
    collision_solana_contract: i.collision?.solana_contract ?? null,
  };
  if (!i.info) {
    return { gate: 'identity', status: 'unverifiable', reasons: ['PROVIDER_ERROR'], metrics, explanation: 'CoinGecko has no token info for this mint.' };
  }
  if (normSym(i.info.symbol) !== normSym(i.claimed_symbol)) reasons.push('SPOOFED_TICKER');
  if (i.info.is_honeypot === true || i.info.is_honeypot === 'yes') reasons.push('HONEYPOT_FLAG');
  // Authorities. CoinGecko reports "yes" / "no" / null (null = not reported). A live authority lets the deployer mint more
  // supply or freeze holders. Established assets keep them legitimately (tokenized stocks, bridged and LP tokens), so a
  // CoinGecko listing downgrades the finding to a caveat; an unlisted token with a live authority is vetoed.
  const yes = (v: unknown) => v === 'yes' || v === true;
  const no = (v: unknown) => v === 'no' || v === false;
  // CoinGecko reports "yes", "no" or null (null = not reported, 6 of the 15 unlisted tokens in calibration). Where it did not
  // report, the mint account on Solana is the source of truth, but only if it really parsed as an SPL mint: a wallet, a missing
  // account or an RPC error is "unknown", never "no authority".
  const chain = i.chain && i.chain.parsed ? i.chain : null;
  const resolve = (cg: unknown, onChain: string | null | undefined): { live: boolean | null; from: 'coingecko' | 'chain' | null } => {
    if (yes(cg)) return { live: true, from: 'coingecko' };
    if (no(cg)) return { live: false, from: 'coingecko' };
    if (chain) return { live: onChain != null, from: 'chain' };
    return { live: null, from: null };
  };
  const mintA = resolve(i.info.mint_authority, chain?.mint_authority);
  const freezeA = resolve(i.info.freeze_authority, chain?.freeze_authority);
  const liveAuth = mintA.live === true || freezeA.live === true;
  const listed = !!i.info.coingecko_coin_id;
  const caveats: ReasonCode[] = [];
  const notes: string[] = [];
  if (liveAuth && !listed) reasons.push('LIVE_AUTHORITY');
  else if (liveAuth) {
    caveats.push('ISSUER_AUTHORITY');
    const which = [mintA.live ? 'mint' : '', freezeA.live ? 'freeze' : ''].filter(Boolean).join(' and ');
    notes.push(`The ${which} authority is live. The issuer can ${mintA.live ? 'create more supply' : 'freeze accounts'}; this is normal for tokenized stocks, bridged and LP tokens, and CoinGecko lists this asset (${i.info.coingecko_coin_id}).`);
  }
  // Unknowns are carried as caveats (and rendered as short notes by the UI); they are not repeated in the sentence.
  if (mintA.live === null || freezeA.live === null) caveats.push('AUTHORITY_UNKNOWN');
  if (mintA.from === 'chain' || freezeA.from === 'chain') caveats.push('AUTHORITY_FROM_CHAIN');
  if (i.info.is_honeypot !== false && i.info.is_honeypot !== 'no' && !reasons.includes('HONEYPOT_FLAG')) caveats.push('HONEYPOT_UNKNOWN');
  metrics.mint_authority_live = mintA.live;
  metrics.freeze_authority_live = freezeA.live;
  metrics.authority_source = mintA.from === 'chain' || freezeA.from === 'chain' ? 'solana_rpc' : mintA.from === 'coingecko' || freezeA.from === 'coingecko' ? 'coingecko' : 'unknown';
  if (chain) metrics.token_extensions = chain.extensions;
  metrics.mint_authority = (i.info.mint_authority as string | null) ?? null;
  metrics.freeze_authority = (i.info.freeze_authority as string | null) ?? null;
  metrics.coingecko_listed = listed;
  metrics.is_honeypot = (i.info.is_honeypot as string | boolean | null) ?? null;
  const c = i.collision;
  if (c && c.id !== i.info.coingecko_coin_id && c.solana_contract && c.solana_contract !== i.mint) reasons.push('SYMBOL_COLLISION');
  // Fail closed: for a token CoinGecko does not list, an authority that neither CoinGecko nor the mint account on Solana could
  // confirm is not safe to approve silently (the listing names "mint authority still live" as a core risk).
  if (!reasons.length && !listed && (mintA.live === null || freezeA.live === null)) {
    return { gate: 'identity', status: 'unverifiable', reasons: ['AUTHORITY_UNKNOWN'], metrics, caveats, explanation: `Mint/freeze authority could not be determined: CoinGecko did not report it${i.chain ? ` and the mint account could not be read from Solana (${i.chain.error ?? 'not parsed as a mint'})` : ' and the mint account was not read'}, and CoinGecko has no listing for this token.` };
  }
  if (reasons.length) {
    const why = reasons.includes('SPOOFED_TICKER')
      ? `CoinGecko lists this mint as "${i.info.symbol}", not "${i.claimed_symbol}".`
      : reasons.includes('LIVE_AUTHORITY')
        ? `The ${mintA.live ? 'mint' : 'freeze'} authority is still live${mintA.from === 'chain' || freezeA.from === 'chain' ? ' (read from the mint account on Solana)' : ''} and CoinGecko has no listing for this token: the deployer can create more supply or freeze your tokens.`
        : reasons.includes('SYMBOL_COLLISION')
        ? `The ticker ${i.claimed_symbol} belongs to a different, higher-ranked Solana asset (${c!.id}, contract ${c!.solana_contract}). This mint is an impostor.`
        : 'CoinGecko flags this token as a honeypot.';
    return { gate: 'identity', status: 'veto', reasons, metrics, caveats, explanation: why };
  }
  return { gate: 'identity', status: 'pass', reasons, metrics, caveats, explanation: `Ticker ${i.claimed_symbol} matches CoinGecko's record for this mint.${notes.length ? ' ' + notes.join(' ') : ''}` };
}

// ---------------------------------------------------------------- Gate 1: top-holder concentration
export interface HolderRow {
  rank: number;
  address: string;
  label: string | null;
  percentage: string | number;
  value?: string | number;
}

/**
 * How a top holder is treated.
 * Excluded from the concentration count ONLY when positively identified as pool custody, an issuer on the sourced
 * allowlist, or a burn sink. Everything else, including unknown PDAs and unknown program-owned accounts, is counted.
 */
export type HolderClass =
  | 'wallet'
  | 'unidentified_controlled'
  | 'pool_address'
  | 'amm_key'
  | 'amm_owned'
  | 'amm_authority_pda'
  | 'issuer_allowlist'
  | 'burn_sink';

const COUNTED: ReadonlySet<HolderClass> = new Set<HolderClass>(['wallet', 'unidentified_controlled']);

/** Authority PDAs of AMMs whose pool vaults are owned by one shared PDA. Derived, not trusted from any list. */
const AMM_AUTHORITY_SEEDS: Array<{ program: string; seed: string; label: string }> = [
  { program: '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8', seed: 'amm authority', label: 'Raydium AMM v4 authority' },
  { program: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C', seed: 'vault_and_lp_mint_auth_seed', label: 'Raydium CPMM authority' },
];
export const AMM_AUTHORITY_PDAS: Record<string, string> = Object.fromEntries(
  AMM_AUTHORITY_SEEDS.map((x) => [PublicKey.findProgramAddressSync([Buffer.from(x.seed)], new PublicKey(x.program))[0].toBase58(), x.label]),
);

export function classifyHolder(
  address: string,
  poolAddresses: Set<string>,
  ammKeys: Set<string>,
  owners: Record<string, string | null>,
): HolderClass {
  if (BURN_SINKS[address]) return 'burn_sink';
  if (HOLDER_ALLOWLIST.some((e) => e.address === address)) return 'issuer_allowlist';
  if (poolAddresses.has(address)) return 'pool_address';
  if (ammKeys.has(address)) return 'amm_key';
  const owner = owners[address];
  if (owner && AMM_PROGRAMS[owner]) return 'amm_owned';
  if (AMM_AUTHORITY_PDAS[address]) return 'amm_authority_pda';
  if (owner && owner !== SYSTEM_PROGRAM) return 'unidentified_controlled';
  let onCurve = true;
  try {
    onCurve = PublicKey.isOnCurve(new PublicKey(address).toBytes());
  } catch {
    onCurve = false;
  }
  return onCurve ? 'wallet' : 'unidentified_controlled';
}

export interface HoldersInput {
  holders: HolderRow[];
  last_updated_at: string | null;
  now_ms: number;
  pool_addresses: Set<string>;
  amm_keys: Set<string>;
  owners: Record<string, string | null>;
  /** CoinGecko market data for a listed coin (from /coins/markets). Used only to soften a breach, never to create one. */
  established?: { coin_id: string; market_cap_rank: number | null; volume_24h_usd: number | null } | null;
}

export function holdersGate(i: HoldersInput, p: Policy = policy): GateResult {
  const rows = i.holders.map((h) => ({ ...h, pct: Number(h.percentage), cls: classifyHolder(h.address, i.pool_addresses, i.amm_keys, i.owners) }));
  const counted = rows.filter((r) => COUNTED.has(r.cls)).sort((a, b) => b.pct - a.pct);
  const excluded = rows.filter((r) => !COUNTED.has(r.cls));
  const unidentified = counted.filter((r) => r.cls === 'unidentified_controlled');
  const top1 = counted[0]?.pct ?? 0;
  const top10 = counted.slice(0, 10).reduce((s, r) => s + r.pct, 0);
  const ageS = i.last_updated_at ? (i.now_ms - Date.parse(i.last_updated_at)) / 1000 : null;
  const metrics: GateResult['metrics'] = {
    holders_returned: rows.length,
    excluded_count: excluded.length,
    unidentified_counted: unidentified.length,
    top1_pct: round(top1, 4),
    top1_address: counted[0]?.address ?? null,
    top1_class: counted[0]?.cls ?? null,
    top10_pct: round(top10, 4),
    top1_max_pct: p.holders.top1_max_pct,
    top10_max_pct: p.holders.top10_max_pct,
    data_age_s: ageS === null ? null : Math.round(ageS),
    excluded: excluded.slice(0, 12).map((r) => ({ address: r.address, class: r.cls, pct: r.pct })),
    unidentified: unidentified.slice(0, 8).map((r) => ({ address: r.address, pct: r.pct })),
  };
  if (rows.length < p.holders.min_holders) {
    return { gate: 'holders', status: 'unverifiable', reasons: ['INSUFFICIENT_REFERENCE'], metrics, explanation: `CoinGecko returned only ${rows.length} holders; concentration cannot be assessed.` };
  }
  if (ageS !== null && ageS > p.holders.max_age_s) {
    return { gate: 'holders', status: 'unverifiable', reasons: ['STALE_DATA'], metrics, explanation: `Top-holder snapshot is ${Math.round(ageS / 60)} min old (limit ${p.holders.max_age_s / 60} min).` };
  }
  const reasons: ReasonCode[] = [];
  if (top1 > p.holders.top1_max_pct || top10 > p.holders.top10_max_pct) reasons.push('TOP_HOLDER_CONCENTRATION');
  const idNote = unidentified.length ? ` ${unidentified.length} unidentified program-controlled holder(s) are counted because they are not verified pool vaults.` : '';
  if (reasons.length && i.established) {
    // Established, CoinGecko-listed coin: a large holder is most likely an exchange, treasury or protocol reserve, so the
    // breach is reported with its numbers but does not block. Long-tail tokens never reach this branch.
    const e = p.holders.established;
    const est = i.established;
    const ok = est.market_cap_rank !== null && est.market_cap_rank <= e.max_rank && (est.volume_24h_usd ?? 0) >= e.min_volume_24h_usd && top1 <= e.top1_max_pct && top10 <= e.top10_max_pct;
    metrics.concentration_breach = true;
    metrics.established_coin_id = est.coin_id;
    metrics.established_rank = est.market_cap_rank;
    metrics.established_volume_24h_usd = est.volume_24h_usd;
    metrics.established_softened = ok;
    if (ok) {
      return {
        gate: 'holders',
        status: 'pass',
        reasons: [],
        caveats: ['LISTED_CONCENTRATION'],
        metrics,
        explanation: `Concentrated, but not blocked: the largest holder holds ${round(top1, 2)}% (limit ${p.holders.top1_max_pct}%) and the top 10 hold ${round(top10, 2)}% (limit ${p.holders.top10_max_pct}%). This is an established coin (CoinGecko rank ${est.market_cap_rank}, $${fmt(est.volume_24h_usd ?? 0)} 24h volume), where a large holder is usually an exchange, treasury or reserve. Limits for this exception: rank at most ${e.max_rank}, volume at least $${fmt(e.min_volume_24h_usd)}, top holder at most ${e.top1_max_pct}%, top 10 at most ${e.top10_max_pct}%.${idNote}`,
      };
    }
  }
  if (reasons.length) {
    return {
      gate: 'holders',
      status: 'veto',
      reasons,
      metrics,
      explanation: `After excluding ${excluded.length} verified pool, issuer or burn address(es), the largest holder holds ${round(top1, 2)}% (limit ${p.holders.top1_max_pct}%) and the top 10 hold ${round(top10, 2)}% (limit ${p.holders.top10_max_pct}%).${idNote}`,
    };
  }
  return {
    gate: 'holders',
    status: 'pass',
    reasons,
    metrics,
    explanation: `Largest counted holder holds ${round(top1, 2)}%, top 10 hold ${round(top10, 2)}%. Within limits.${idNote}`,
  };
}

// ---------------------------------------------------------------- Gate 2: ghost liquidity and slippage ceiling
export interface LiquidityInput {
  decimals: number;
  order_usd: number;
  quotes: JupiterQuoteRecord[];
  /** Advertised TVL: sum of reserve_in_usd over CoinGecko's pools for the token. */
  advertised_tvl_usd: number | null;
  /** Sum of CoinGecko pool volume_usd.h24 and trade count, or null if CoinGecko did not report them. */
  volume_24h_usd?: number | null;
  tx_24h?: number | null;
  /** Result of quoting a sale of the tokens a buy would receive. null = no quote was obtained. */
  exit?: ExitQuoteRecord | null;
  /** False for captures taken before the exit check existed: the check is reported as not recorded instead of failing. */
  exit_expected?: boolean;
}

interface Point {
  usd: number;
  price: number;
  impact_pct: number;
  out_tokens: number;
  route: string;
}

export function quotePoint(q: JupiterQuoteRecord, decimals: number): Point | null {
  const quote = q.quote as { outAmount?: string; routePlan?: Array<{ swapInfo?: { label?: string } }> } | null;
  if (!quote?.outAmount) return null;
  const out = Number(quote.outAmount) / 10 ** decimals;
  if (!(out > 0)) return null;
  return { usd: q.usd_in, price: q.usd_in / out, impact_pct: 0, out_tokens: out, route: [...new Set((quote.routePlan ?? []).map((r) => r.swapInfo?.label ?? '?'))].join('+') };
}

/** The smallest quote size that proves the TVL-implied depth is real: if this size stays inside the ceiling, the ghost ratio is below the limit. */
export function ghostProbeUsd(tvl: number | null, p: Policy = policy): number | null {
  if (tvl === null || tvl < p.ghost.min_tvl_usd) return null;
  const need = Math.ceil(((tvl * p.ghost.cpmm_depth_factor) / p.ghost.max_ratio) * 1.02);
  return need > p.ladder_usd[p.ladder_usd.length - 1] && need <= p.ghost_probe_cap_usd ? need : null;
}

/** Jupiter reports priceImpactPct as a fraction. Exactly 1 appears on every pool with no usable depth, so it is treated as "unknown". */
export function jupiterImpactPct(q: JupiterQuoteRecord | undefined): number | null {
  const v = Number((q?.quote as { priceImpactPct?: string } | null)?.priceImpactPct);
  return Number.isFinite(v) && v !== 1 ? v * 100 : null;
}

export function liquidityGate(i: LiquidityInput, p: Policy = policy): GateResult {
  const pts = i.quotes
    .map((q) => quotePoint(q, i.decimals))
    .filter((x): x is Point => x !== null)
    .sort((a, b) => a.usd - b.usd);
  const baseline = pts[0];
  if (!baseline) {
    return { gate: 'liquidity', status: 'unverifiable', reasons: ['NO_ROUTE'], metrics: { quotes: i.quotes.length }, explanation: 'Jupiter returned no executable route for this token.' };
  }
  if (i.advertised_tvl_usd === null) {
    return { gate: 'liquidity', status: 'unverifiable', reasons: ['PROVIDER_ERROR'], metrics: { quotes: i.quotes.length }, explanation: 'CoinGecko pool TVL is unavailable, so advertised liquidity cannot be compared with executable depth.' };
  }
  for (const pt of pts) pt.impact_pct = (pt.price / baseline.price - 1) * 100;
  const ceiling = p.impact_ceiling_pct;
  // Largest quoted size whose impact is within the ceiling, scanning up until the first violation.
  let safe = baseline.usd;
  let firstFail: Point | null = null;
  for (const pt of pts) {
    if (pt.impact_pct <= ceiling) {
      if (!firstFail) safe = pt.usd;
    } else if (!firstFail) firstFail = pt;
  }
  const topQuoted = pts[pts.length - 1].usd;
  const capped = !firstFail && safe >= topQuoted;
  const orderPt = pts.find((x) => x.usd === i.order_usd) ?? null;
  // A quote at the exact order size that is itself within the ceiling is proof of at least that depth.
  if (orderPt && orderPt.impact_pct <= ceiling && orderPt.usd > safe) safe = orderPt.usd;
  // Precision of the bound: the gap to the first quote that crossed the ceiling.
  const precisionPct = firstFail && safe > 0 ? round(((firstFail.usd - safe) / safe) * 100, 1) : null;
  const tvl = i.advertised_tvl_usd;
  const expected = tvl * p.ghost.cpmm_depth_factor;
  // The ghost check needs depth evidence at the TVL-implied size. If proving it would need a quote above the probe cap,
  // the check is reported as not testable instead of guessed.
  const ghostTestable = expected / p.ghost.max_ratio <= p.ghost_probe_cap_usd;
  const ghostRatio = capped && !ghostTestable ? null : expected / Math.max(safe, 1);
  const vol = i.volume_24h_usd ?? null;
  const tvlToVol = vol === null || tvl === null ? null : vol > 0 ? tvl / vol : Infinity;
  const orderQuote = i.quotes.find((q) => q.usd_in === i.order_usd);
  const jupImpact = jupiterImpactPct(orderQuote);

  // ---- exit liquidity
  const exit = i.exit ?? null;
  let exitBackUsd: number | null = null;
  let exitLossPct: number | null = null;
  if (exit?.quote) {
    const out = Number((exit.quote as { outAmount?: string }).outAmount);
    if (Number.isFinite(out)) {
      exitBackUsd = out / 1e6;
      exitLossPct = round((1 - exitBackUsd / exit.buy_usd) * 100, 4); // rounded so a loss exactly at the limit is not tipped over by float error
    }
  }
  const metrics: GateResult['metrics'] = {
    baseline_price_usd: baseline.price,
    ceiling_pct: ceiling,
    safe_max_usd_size: safe,
    safe_max_is_lower_bound: true,
    safe_max_precision_pct: precisionPct,
    safe_max_is_lower_bound_cap: capped,
    order_usd: i.order_usd,
    order_impact_pct: orderPt ? round(orderPt.impact_pct, 4) : null,
    jupiter_price_impact_pct: jupImpact === null ? null : round(jupImpact, 4),
    advertised_tvl_usd: tvl,
    volume_24h_usd: vol,
    tx_24h: i.tx_24h ?? null,
    tvl_to_volume: tvlToVol === null ? null : Number.isFinite(tvlToVol) ? round(tvlToVol, 1) : 'infinite',
    tvl_to_volume_max: p.dormant.max_tvl_to_volume,
    tvl_implied_2pct_depth_usd: round(expected, 2),
    ghost_ratio: ghostRatio === null ? null : round(ghostRatio, 2),
    ghost_ratio_max: p.ghost.max_ratio,
    ghost_check: ghostRatio === null ? 'not testable: proving the TVL-implied depth needs a quote above the probe cap' : 'tested',
    exit_checked: exit !== null,
    exit_no_route: exit?.no_route ?? null,
    exit_back_usd: exitBackUsd === null ? null : round(exitBackUsd, 2),
    exit_roundtrip_loss_pct: exitLossPct === null ? null : round(exitLossPct, 2),
    exit_loss_max_pct: p.exit.max_roundtrip_loss_pct,
    ladder: pts.map((x) => ({ usd: x.usd, impact_pct: round(x.impact_pct, 4), route: x.route })),
  };

  const vetoReasons: ReasonCode[] = [];
  const vetoWhy: string[] = [];
  const caveats: ReasonCode[] = [];
  const ghost = ghostRatio !== null && tvl >= p.ghost.min_tvl_usd && ghostRatio >= p.ghost.max_ratio;
  if (ghost) {
    vetoReasons.push('GHOST_TVL');
    vetoWhy.push(`CoinGecko advertises $${fmt(tvl)} TVL, which should support about $${fmt(expected)} within ${ceiling}% impact, but Jupiter quotes only support $${fmt(safe)} (ghost ratio ${round(ghostRatio!, 1)}x, limit ${p.ghost.max_ratio}x).`);
  }
  if (tvlToVol !== null && tvl >= p.dormant.min_tvl_usd && tvlToVol >= p.dormant.max_tvl_to_volume) {
    vetoReasons.push('DORMANT_POOL');
    vetoWhy.push(`CoinGecko advertises $${fmt(tvl)} TVL but only $${fmt(vol!)} traded in 24 hours${i.tx_24h != null ? ` (${i.tx_24h} trades)` : ''}: ${Number.isFinite(tvlToVol) ? round(tvlToVol, 0) + 'x' : 'infinite'} TVL-to-volume (limit ${p.dormant.max_tvl_to_volume}x). That liquidity is not live.`);
  }
  if (exit) {
    if (exit.no_route) {
      vetoReasons.push('NO_EXIT_ROUTE');
      vetoWhy.push('Jupiter has no route to sell this token back to USDC. You could buy it but not leave.');
    } else if (exitLossPct !== null && exitLossPct > p.exit.max_roundtrip_loss_pct) {
      vetoReasons.push('EXIT_LOSS_TOO_HIGH');
      vetoWhy.push(`Buying $${fmt(exit.buy_usd)} and selling it straight back returns $${fmt(exitBackUsd!)}: a ${round(exitLossPct, 1)}% round-trip loss (limit ${p.exit.max_roundtrip_loss_pct}%).`);
    }
  } else if (i.exit_expected === false) {
    caveats.push('EXIT_NOT_RECORDED');
  }
  if (jupImpact !== null && orderPt && orderPt.impact_pct <= ceiling && jupImpact > 2 * ceiling) caveats.push('JUPITER_IMPACT_ABOVE_CEILING');
  if (vetoReasons.length) {
    return { gate: 'liquidity', status: 'veto', reasons: vetoReasons, metrics, caveats, explanation: vetoWhy.join(' ') };
  }
  if (exit && !exit.no_route && exitLossPct === null) {
    return { gate: 'liquidity', status: 'unverifiable', reasons: ['PROVIDER_ERROR'], metrics, caveats, explanation: `The exit-route check failed: ${exit.error ?? 'no usable sell quote'}.` };
  }
  if (!exit && i.exit_expected !== false) {
    return { gate: 'liquidity', status: 'unverifiable', reasons: ['PROVIDER_ERROR'], metrics, caveats, explanation: 'No sell-side quote was obtained, so exit liquidity cannot be verified.' };
  }
  if (!orderPt) {
    return { gate: 'liquidity', status: 'unverifiable', reasons: ['NO_ROUTE'], metrics, caveats, explanation: `No live quote at the requested order size $${fmt(i.order_usd)}.` };
  }
  const bound = precisionPct === null ? `at least $${fmt(safe)}` : `$${fmt(safe)} or more (a lower bound, within ${precisionPct}% of the true limit)`;
  if (orderPt.impact_pct > ceiling) {
    return {
      gate: 'liquidity',
      status: 'refuse',
      reasons: ['OVERSIZE_EXCEEDS_2PCT_CEILING'],
      metrics,
      caveats,
      explanation: `A $${fmt(i.order_usd)} order moves price ${round(orderPt.impact_pct, 2)}% (ceiling ${ceiling}%). Largest size verified inside the ceiling: $${fmt(safe)}${precisionPct === null ? '' : ` (a lower bound, within ${precisionPct}% of the true limit)`}.`,
    };
  }
  const exitNote = exitLossPct === null ? '' : ` Exit check: selling back returns ${round(100 - exitLossPct, 1)}% of the buy.`;
  return { gate: 'liquidity', status: 'pass', reasons: [], metrics, caveats, explanation: `$${fmt(i.order_usd)} moves price ${round(orderPt.impact_pct, 2)}% (ceiling ${ceiling}%). Verified safe size is ${bound}.${exitNote}` };
}

// ---------------------------------------------------------------- Gate 3: cross-venue price deviation
export interface PriceInput {
  jupiter_price_usd: number | null;
  reference:
    | { kind: 'rwa_venues'; venues: Array<{ market: string; price_usd: number; is_stale: boolean; is_anomaly: boolean; volume: number }> }
    | { kind: 'coin_price'; price_usd: number | null; last_updated_at_s: number | null; source: 'coingecko_global' | 'coingecko_onchain' | 'coingecko_onchain_pool'; /** True when the deepest CoinGecko pool behind this price is a pool Jupiter routes through. */ circular?: boolean }
    | null;
  now_ms: number;
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function priceGate(i: PriceInput, p: Policy = policy): GateResult {
  const metrics: GateResult['metrics'] = { jupiter_price_usd: i.jupiter_price_usd };
  if (i.jupiter_price_usd === null) return { gate: 'price', status: 'unverifiable', reasons: ['NO_ROUTE'], metrics, explanation: 'No Jupiter price available.' };
  if (!i.reference) return { gate: 'price', status: 'unverifiable', reasons: ['INSUFFICIENT_REFERENCE'], metrics, explanation: 'No CoinGecko reference price available.' };
  let ref: number;
  let maxDev: number;
  if (i.reference.kind === 'rwa_venues') {
    const re = new RegExp(p.excluded_venue_regex, 'i');
    const usable = i.reference.venues.filter((v) => !v.is_stale && !v.is_anomaly && v.price_usd > 0 && v.volume > 0 && !re.test(v.market));
    metrics.reference_source = 'coingecko_rwa_tickers_median';
    metrics.venues_total = i.reference.venues.length;
    metrics.venues_used = usable.length;
    if (usable.length < p.price.rwa_min_venues) {
      return { gate: 'price', status: 'unverifiable', reasons: ['STALE_REFERENCE'], metrics, explanation: `Only ${usable.length} fresh off-Solana venues quote this asset (need ${p.price.rwa_min_venues}). Market is likely closed; refusing to guess.` };
    }
    ref = median(usable.map((v) => v.price_usd));
    maxDev = p.price.rwa_max_dev_pct;
  } else {
    metrics.reference_source = i.reference.source;
    if (i.reference.price_usd === null || !(i.reference.price_usd > 0)) {
      return { gate: 'price', status: 'unverifiable', reasons: ['INSUFFICIENT_REFERENCE'], metrics, explanation: 'CoinGecko returned no price for this asset.' };
    }
    if (i.reference.last_updated_at_s !== null) {
      const age = i.now_ms / 1000 - i.reference.last_updated_at_s;
      metrics.reference_age_s = Math.round(age);
      if (age > p.price.ref_max_age_s) {
        return { gate: 'price', status: 'unverifiable', reasons: ['STALE_REFERENCE'], metrics, explanation: `CoinGecko reference price is ${Math.round(age / 60)} min old (limit ${p.price.ref_max_age_s / 60} min).` };
      }
    }
    ref = i.reference.price_usd;
    maxDev = p.price.token_max_dev_pct;
    if (i.reference.circular) {
      // The reference is derived from the same pool Jupiter routes through, so agreement proves little. Record the
      // number, show it as weak evidence, and never veto on it. The other gates still decide.
      const d = (i.jupiter_price_usd / ref - 1) * 100;
      metrics.reference_price_usd = ref;
      metrics.deviation_pct = round(d, 4);
      metrics.reference_independent = false;
      return {
        gate: 'price',
        status: 'pass',
        evidence: 'weak',
        reasons: ['UNVERIFIABLE_REFERENCE'],
        metrics,
        explanation: `Weak evidence: no independent reference. CoinGecko's price ($${sig(ref)}) comes from a pool that Jupiter also routes through (${d > 0 ? '+' : ''}${round(d, 2)}%), so this check is not a cross-venue confirmation and cannot veto.`,
      };
    }
  }
  const dev = (i.jupiter_price_usd / ref - 1) * 100;
  metrics.reference_price_usd = ref;
  metrics.deviation_pct = round(dev, 4);
  metrics.max_deviation_pct = maxDev;
  if (Math.abs(dev) > maxDev) {
    return { gate: 'price', status: 'veto', reasons: ['PRICE_DEVIATION'], metrics, explanation: `Jupiter executes at $${sig(i.jupiter_price_usd)} but the CoinGecko reference is $${sig(ref)} (${dev > 0 ? '+' : ''}${round(dev, 2)}%, limit ±${maxDev}%).` };
  }
  return { gate: 'price', status: 'pass', reasons: [], metrics, explanation: `Jupiter $${sig(i.jupiter_price_usd)} vs CoinGecko $${sig(ref)}: ${dev > 0 ? '+' : ''}${round(dev, 2)}% (limit ±${maxDev}%).` };
}

// ---------------------------------------------------------------- aggregation
export function caveatsOf(gates: GateResult[]): ReasonCode[] {
  return [...new Set([...gates.filter((g) => g.evidence === 'weak').flatMap((g) => g.reasons), ...gates.flatMap((g) => g.caveats ?? [])])] as ReasonCode[];
}

export function aggregate(gates: GateResult[]) {
  const vetoes = gates.filter((g) => g.status === 'veto');
  const unver = gates.filter((g) => g.status === 'unverifiable');
  const refuse = gates.filter((g) => g.status === 'refuse');
  const reasons = (xs: GateResult[]) => [...new Set(xs.flatMap((g) => g.reasons))] as ReasonCode[];
  if (vetoes.length) return { kind: 'VETO_TOXIC' as const, reasons: reasons(vetoes), summary: vetoes.map((g) => g.explanation).join(' ') };
  if (unver.length) return { kind: 'REFUSED_UNVERIFIABLE' as const, reasons: reasons(unver), summary: unver.map((g) => g.explanation).join(' ') };
  if (refuse.length) return { kind: 'REFUSED_OVERSIZE' as const, reasons: reasons(refuse), summary: refuse.map((g) => g.explanation).join(' ') };
  const caveats = caveatsOf(gates);
  return { kind: 'APPROVED' as const, reasons: [] as ReasonCode[], summary: caveats.length ? `All gates passed. Caveats: ${caveats.join(', ')}.` : 'All gates passed.' };
}

export function round(n: number, d = 2) {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}
export function fmt(n: number) {
  return n >= 100 ? Math.round(n).toLocaleString('en-US') : String(round(n, 2));
}
function sig(n: number) {
  return n >= 1 ? n.toFixed(4) : n.toPrecision(4);
}
