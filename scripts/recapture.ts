// Re-records existing incident fixtures (and optional extra tokens) against LIVE data with the current engine, so each
// capture has real sell-side quotes and tight safe-size bisection. Nothing is edited by hand. A capture is kept only if
// replaying it reproduces the live verdict at every recorded size. The scenario label follows the TRUE verdict.
// Usage: npx tsx scripts/recapture.ts            (re-record every fixture in fixtures/captured)
//        npx tsx scripts/recapture.ts BONK:MINT  (add a new token under a clean/other label)
import '../src/core/config.js';
import { readdirSync, readFileSync, writeFileSync, mkdirSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../src/core/config.js';
import { preflight } from '../src/engine/preflight.js';
import { LiveSource } from '../src/providers/live.js';
import { RecordingSource, ReplaySource, type CapturedSnapshot } from '../src/providers/replay.js';

const DIR = join(ROOT, 'fixtures', 'captured');
const OLD = join(ROOT, 'fixtures', 'captured-legacy');
type Target = { mint: string; symbol: string; rwa_id?: string; sizes: number[]; title?: string; scenario?: string; oldFile?: string };
const targets: Target[] = [];
for (const f of process.env.ONLY_ARGS ? [] : readdirSync(DIR).filter((x) => x.endsWith('.json'))) {
  const s = JSON.parse(readFileSync(join(DIR, f), 'utf8')) as CapturedSnapshot;
  targets.push({ mint: s.mint, symbol: s.symbol, rwa_id: s.rwa_id, sizes: [s.observed_usd ?? s.intent_sizes_usd.at(-1)!], oldFile: f });
}
for (const a of process.argv.slice(2)) {
  const [symbol, mint, rwa] = a.split(':');
  targets.push({ mint, symbol, rwa_id: rwa, sizes: [25000] });
}
const live = new LiveSource();
const label = (kind: string, reasons: string[], rwa?: string) =>
  reasons.includes('GHOST_TVL') || reasons.includes('DORMANT_POOL') || reasons.includes('NO_EXIT_ROUTE') ? 'ghost'
  : reasons.includes('SYMBOL_COLLISION') || reasons.includes('SPOOFED_TICKER') ? 'impostor'
  : reasons.includes('PRICE_DEVIATION') ? 'offpeg'
  : reasons.includes('TOP_HOLDER_CONCENTRATION') ? 'holders'
  : reasons.includes('LIVE_AUTHORITY') ? 'authority'
  : kind === 'REFUSED_OVERSIZE' ? 'oversize'
  : kind === 'APPROVED' ? (rwa ? 'stock' : 'clean') : 'other';
const TITLE: Record<string, string> = { ghost: 'ghost liquidity (advertised TVL is not real)', impostor: 'ticker impostor', offpeg: 'off-peg price', holders: 'top-holder concentration', authority: 'live mint/freeze authority', oversize: 'oversized order', clean: 'clean liquid trade', stock: 'tokenized stock', other: 'refused' };
mkdirSync(OLD, { recursive: true });
for (const t of targets) {
  const rec = new RecordingSource(live);
  const sizes = [...t.sizes];
  const verdicts: Record<number, { kind: string; reasons: string[]; safe_max_usd_size: number | null }> = {};
  let first: Awaited<ReturnType<typeof preflight>> | null = null;
  for (const usd of sizes) {
    const r = await preflight({ mint: t.mint, claimed_symbol: t.symbol, usd_size: usd, rwa_id: t.rwa_id }, rec);
    first ??= r;
    verdicts[usd] = { kind: r.verdict.kind, reasons: r.verdict.reasons, safe_max_usd_size: r.verdict.safe_max_usd_size };
    // oversize: also record the re-planned size so the replayed agent can finish the story
    if (r.verdict.kind === 'REFUSED_OVERSIZE' && r.verdict.safe_max_usd_size && !sizes.includes(r.verdict.safe_max_usd_size)) sizes.push(r.verdict.safe_max_usd_size);
  }
  const main = verdicts[t.sizes[0]];
  const scenario = label(main.kind, main.reasons, t.rwa_id);
  const times = [...Object.values(rec.coingecko).map((x) => x.fetched_at), ...Object.values(rec.jupiter).map((x) => x.fetched_at), ...Object.values(rec.jupiter_exit).map((x) => x.fetched_at)].sort();
  const captured = times.at(-1)!;
  const stamp = captured.replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const snap: CapturedSnapshot = {
    id: `${scenario}-${t.symbol.replace(/[^A-Za-z0-9]/g, '')}-${stamp}`,
    title: `${t.symbol}: ${TITLE[scenario]}`,
    captured_at_utc: captured, scenario, mint: t.mint, symbol: t.symbol, rwa_id: t.rwa_id,
    coingecko: rec.coingecko, jupiter: rec.jupiter, jupiter_exit: rec.jupiter_exit, rpc_owners: rec.rpc_owners,
      rpc_mint: rec.rpc_mint,
    observed_verdict: main, observed_usd: t.sizes[0],
    intent_sizes_usd: [...new Set(sizes)].sort((a, b) => a - b),
  };
  let ok = true;
  for (const usd of sizes) {
    const chk = await preflight({ mint: t.mint, claimed_symbol: t.symbol, usd_size: usd, rwa_id: t.rwa_id }, new ReplaySource(snap));
    if (chk.verdict.kind !== verdicts[usd].kind) { ok = false; console.log(`REJECT ${t.symbol}: replay ${chk.verdict.kind} != live ${verdicts[usd].kind} at $${usd}`); }
  }
  if (!ok) continue;
  writeFileSync(join(DIR, snap.id + '.json'), JSON.stringify(snap));
  if (t.oldFile && existsSync(join(DIR, t.oldFile)) && t.oldFile !== snap.id + '.json') renameSync(join(DIR, t.oldFile), join(OLD, t.oldFile));
  console.log(`SAVED ${snap.id} [${scenario}] was ${t.oldFile?.split('-')[0] ?? 'new'} -> ${main.kind} ${main.reasons.join(',')} safe=${main.safe_max_usd_size} sizes=${snap.intent_sizes_usd}`);
}
console.log('DONE');
