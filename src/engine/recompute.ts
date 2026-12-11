import type { EvidenceBundle } from '../core/types.js';
import { holdersGate, type HolderRow } from '../policy/policy.js';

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
  return holdersGate({
    holders: th?.data?.attributes?.holders ?? [],
    last_updated_at: th?.data?.attributes?.last_updated_at ?? null,
    now_ms: Date.parse(asOf),
    pool_addresses: new Set(pools.map((p) => String(p.attributes?.address))),
    amm_keys: ammKeys,
    owners: bundle.solana_rpc.owners,
  });
}
