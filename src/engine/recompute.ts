import type { EvidenceBundle } from '../core/types.js';
import { holdersGate, identityGate, type HolderRow, type IdentityInput } from '../policy/policy.js';

/**
 * Re-runs the holder gate using ONLY what is stored in the evidence bundle: CoinGecko top_holders and pools, the Jupiter
 * route accounts, and the Solana RPC owner map. If this equals the stored gate result, the holder verdict is reproducible
 * by anyone holding the bundle, with no network access.
 */
export function recomputeHolderGate(bundle: EvidenceBundle) {
  const cg = bundle.coingecko_payloads;
  const th = cg.top_holders?.body as { data?: { attributes?: { holders?: HolderRow[]; last_updated_at?: string } } } | undefined;
  const pools = (cg.token_pools?.body as { data?: Array<{ attributes?: { address?: string } }> } | undefined)?.data ?? [];
  const ammKeys = new Set<string>();
  for (const q of bundle.jupiter_quotes) {
    const plan = (q.quote as { routePlan?: Array<{ swapInfo?: { ammKey?: string } }> } | null)?.routePlan ?? [];
    for (const r of plan) if (r.swapInfo?.ammKey) ammKeys.add(String(r.swapInfo.ammKey));
  }
  if (!bundle.solana_rpc) throw new Error('bundle has no solana_rpc evidence (captured before policy v1.1)');
  // The gate judges freshness at the time the evidence was gathered, not at recompute time.
  const asOf = bundle.verdict.data_source.captured_at_utc ?? bundle.timestamp_utc;
  const coinId = (cg.token_info?.body as { data?: { attributes?: { coingecko_coin_id?: string } } } | undefined)?.data?.attributes?.coingecko_coin_id;
  const mk = cg.coin_market?.body as Array<{ market_cap_rank?: number | null; total_volume?: number | null }> | undefined;
  const base = {
    holders: th?.data?.attributes?.holders ?? [],
    last_updated_at: th?.data?.attributes?.last_updated_at ?? null,
    now_ms: Date.parse(asOf),
    pool_addresses: new Set(pools.map((p) => String(p.attributes?.address))),
    amm_keys: ammKeys,
    owners: bundle.solana_rpc.owners,
  };
  // Mirrors the engine: judge once without market data, and again with it only if the first result was a veto.
  const first = holdersGate(base);
  if (first.status === 'veto' && coinId && Array.isArray(mk) && mk[0]) return holdersGate({ ...base, established: { coin_id: coinId, market_cap_rank: mk[0].market_cap_rank ?? null, volume_24h_usd: mk[0].total_volume ?? null } });
  return first;
}

/**
 * Re-runs the identity gate (authorities, honeypot flag, ticker, collision) from the bundle alone. The collision lookup is
 * stored as `symbol_search` and `collision_coin`; the on-chain mint account is stored in `solana_rpc.mint_account`.
 */
export function recomputeIdentityGate(bundle: EvidenceBundle) {
  const cg = bundle.coingecko_payloads;
  const info = (cg.token_info?.body as { data?: { attributes?: IdentityInput['info'] } } | undefined)?.data?.attributes ?? null;
  const search = (cg.symbol_search?.body as { coins?: Array<{ id: string; symbol: string; market_cap_rank: number | null }> } | undefined)?.coins ?? [];
  const claimed = bundle.agent_intent.claimed_symbol;
  const exact = search.filter((c) => String(c.symbol).toLowerCase() === claimed.toLowerCase() && c.market_cap_rank).sort((a, b) => (a.market_cap_rank as number) - (b.market_cap_rank as number))[0];
  let collision: IdentityInput['collision'] = null;
  if (exact && exact.id !== (info as { coingecko_coin_id?: string } | null)?.coingecko_coin_id) {
    const coin = cg.collision_coin?.body as { platforms?: { solana?: string } } | undefined;
    collision = { id: exact.id, market_cap_rank: exact.market_cap_rank, solana_contract: coin?.platforms?.solana || null };
  }
  return identityGate({ claimed_symbol: claimed, mint: bundle.agent_intent.mint, info, chain: bundle.solana_rpc?.mint_account ?? null, collision });
}
