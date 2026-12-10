// Runs the real engine on a sample of live Solana tokens and writes the raw metric distribution,
// so policy thresholds are chosen from data, not guesses. Output: .data/calibration.json
import '../src/core/config.js';
import { writeFileSync } from 'node:fs';
import { config, ROOT } from '../src/core/config.js';
import { DEFAULT_UNIVERSE } from '../src/core/universe.js';
import { preflight } from '../src/engine/preflight.js';
import { LiveSource } from '../src/providers/live.js';

const src = new LiveSource();
const sample: Array<{ mint: string; symbol: string; rwa_id?: string; origin: string }> = DEFAULT_UNIVERSE.map((u) => ({ ...u, origin: 'curated' }));

// Add trending + a second page of pools for long-tail coverage.
for (const page of ['1', '2']) {
  const r = await src.cg('/onchain/networks/solana/trending_pools', { page, include: 'base_token' });
  const body = r.body as any;
  const tokens = new Map<string, any>((body.included ?? []).map((t: any) => [t.id, t.attributes]));
  for (const p of body.data ?? []) {
    const id = p.relationships.base_token.data.id as string;
    const t = tokens.get(id);
    const mint = id.replace(/^solana_/, '');
    if (t && !sample.some((s) => s.mint === mint)) sample.push({ mint, symbol: t.symbol, origin: 'trending' });
  }
}
console.log('sample size', sample.length);
const rows: any[] = [];
for (const s of sample) {
  try {
    const r = await preflight({ mint: s.mint, claimed_symbol: s.symbol, usd_size: 500, rwa_id: s.rwa_id }, src);
    const g = Object.fromEntries(r.verdict.gates.map((x) => [x.gate, x]));
    rows.push({
      symbol: s.symbol, mint: s.mint, origin: s.origin, verdict: r.verdict.kind, reasons: r.verdict.reasons, safe_max: r.verdict.safe_max_usd_size,
      top1: g.holders?.metrics.top1_wallet_pct, top10: g.holders?.metrics.top10_wallet_pct, excluded: g.holders?.metrics.excluded_non_wallet,
      tvl: g.liquidity?.metrics.advertised_tvl_usd, safe: g.liquidity?.metrics.safe_max_usd_size, ghost: g.liquidity?.metrics.ghost_ratio,
      dev: g.price?.metrics.deviation_pct, statuses: r.verdict.gates.map((x) => `${x.gate}:${x.status}`).join(' '),
    });
    const x = rows[rows.length - 1];
    console.log(`${x.symbol.padEnd(10)} ${x.verdict.padEnd(21)} top1=${x.top1} top10=${x.top10} tvl=${Math.round(x.tvl ?? 0)} safe=${x.safe} ghost=${x.ghost} dev=${x.dev} [${x.statuses}]`);
  } catch (e) {
    console.log(s.symbol, 'ERROR', (e as Error).message);
  }
}
writeFileSync(`${ROOT}/.data/calibration.json`, JSON.stringify({ at: new Date().toISOString(), cluster: config.cluster, rows }, null, 1));
