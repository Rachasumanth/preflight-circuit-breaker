/** Policy v1. Pure, deterministic functions. No I/O, no clocks, no randomness, no LLM. */
import { PublicKey } from '@solana/web3.js';
import type { GateResult, JupiterQuoteRecord, ReasonCode } from '../core/types.js';
import { AMM_PROGRAMS } from './amm-programs.js';
import { BURN_SINKS, HOLDER_ALLOWLIST } from './allowlist.js';

export const POLICY_VERSION = 'pfcb-policy-v1.0';

export const policy = {
  version: POLICY_VERSION,
  impact_ceiling_pct: 2,
  /** USD sizes quoted in ascending order. Bisection refines the first bracket that crosses the ceiling. */
  ladder_usd: [10, 100, 500, 2000, 10000, 50000],
  max_bisections: 2,
  holders: { top1_max_pct: 35, top10_max_pct: 70, max_age_s: 3600, min_holders: 5 },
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
  info: { symbol?: string; name?: string; coingecko_coin_id?: string | null; is_honeypot?: unknown } | null;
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
  const c = i.collision;
  if (c && c.id !== i.info.coingecko_coin_id && c.solana_contract && c.solana_contract !== i.mint) reasons.push('SYMBOL_COLLISION');
  if (reasons.length) {
    const why = reasons.includes('SPOOFED_TICKER')
      ? `CoinGecko lists this mint as "${i.info.symbol}", not "${i.claimed_symbol}".`
      : reasons.includes('SYMBOL_COLLISION')
        ? `The ticker ${i.claimed_symbol} belongs to a different, higher-ranked Solana asset (${c!.id}, contract ${c!.solana_contract}). This mint is an impostor.`
        : 'CoinGecko flags this token as a honeypot.';
    return { gate: 'identity', status: 'veto', reasons, metrics, explanation: why };
  }
  return { gate: 'identity', status: 'pass', reasons, metrics, explanation: `Ticker ${i.claimed_symbol} matches CoinGecko's record for this mint.` };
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
  const ladderTop = p.ladder_usd[p.ladder_usd.length - 1];
  const capped = !firstFail && safe >= ladderTop;
  const orderPt = pts.find((x) => x.usd === i.order_usd) ?? null;
  // A quote at the exact order size that is itself within the ceiling is proof of at least that depth.
  if (orderPt && orderPt.impact_pct <= ceiling && orderPt.usd > safe) safe = orderPt.usd;
  const tvl = i.advertised_tvl_usd;
  const expected = tvl !== null ? tvl * p.ghost.cpmm_depth_factor : null;
  const ghostRatio = expected !== null && !capped ? expected / Math.max(safe, 1) : null;
  const metrics: GateResult['metrics'] = {
    baseline_price_usd: baseline.price,
    ceiling_pct: ceiling,
    safe_max_usd_size: safe,
    safe_max_is_lower_bound_cap: capped,
    order_usd: i.order_usd,
    order_impact_pct: orderPt ? round(orderPt.impact_pct, 4) : null,
    advertised_tvl_usd: tvl,
    tvl_implied_2pct_depth_usd: expected === null ? null : round(expected, 2),
    ghost_ratio: ghostRatio === null ? null : round(ghostRatio, 2),
    ghost_ratio_max: p.ghost.max_ratio,
    ladder: pts.map((x) => ({ usd: x.usd, impact_pct: round(x.impact_pct, 4), route: x.route })),
  };
  const ghost = ghostRatio !== null && tvl !== null && tvl >= p.ghost.min_tvl_usd && ghostRatio >= p.ghost.max_ratio;
  if (ghost) {
    return {
      gate: 'liquidity',
      status: 'veto',
      reasons: ['GHOST_TVL'],
      metrics,
      explanation: `CoinGecko advertises $${fmt(tvl!)} TVL, which should support about $${fmt(expected!)} within ${ceiling}% impact, but live Jupiter quotes only support $${fmt(safe)} (ghost ratio ${round(ghostRatio!, 1)}x, limit ${p.ghost.max_ratio}x).`,
    };
  }
  if (!orderPt) {
    return { gate: 'liquidity', status: 'unverifiable', reasons: ['NO_ROUTE'], metrics, explanation: `No live quote at the requested order size $${fmt(i.order_usd)}.` };
  }
  if (orderPt.impact_pct > ceiling) {
    return {
      gate: 'liquidity',
      status: 'refuse',
      reasons: ['OVERSIZE_EXCEEDS_2PCT_CEILING'],
      metrics,
      explanation: `A $${fmt(i.order_usd)} order moves price ${round(orderPt.impact_pct, 2)}% (ceiling ${ceiling}%). Largest size verified inside the ceiling: $${fmt(safe)}.`,
    };
  }
  return { gate: 'liquidity', status: 'pass', reasons: [], metrics, explanation: `$${fmt(i.order_usd)} moves price ${round(orderPt.impact_pct, 2)}% (ceiling ${ceiling}%). Verified safe size is at least $${fmt(safe)}.` };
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
  return [...new Set(gates.filter((g) => g.evidence === 'weak').flatMap((g) => g.reasons))] as ReasonCode[];
}

export function aggregate(gates: GateResult[]) {
  const vetoes = gates.filter((g) => g.status === 'veto');
  const unver = gates.filter((g) => g.status === 'unverifiable');
  const refuse = gates.filter((g) => g.status === 'refuse');
  const reasons = (xs: GateResult[]) => [...new Set(xs.flatMap((g) => g.reasons))] as ReasonCode[];
  if (vetoes.length) return { kind: 'VETO_TOXIC' as const, reasons: reasons(vetoes), summary: vetoes.map((g) => g.explanation).join(' ') };
  if (unver.length) return { kind: 'REFUSED_UNVERIFIABLE' as const, reasons: reasons(unver), summary: unver.map((g) => g.explanation).join(' ') };
  if (refuse.length) return { kind: 'REFUSED_OVERSIZE' as const, reasons: reasons(refuse), summary: refuse.map((g) => g.explanation).join(' ') };
  const caveats = reasons(gates.filter((g) => g.evidence === 'weak'));
  return { kind: 'APPROVED' as const, reasons: [] as ReasonCode[], summary: caveats.length ? 'All gates passed. Caveat: the price check rested on weak (non-independent) evidence.' : 'All gates passed.' };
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
