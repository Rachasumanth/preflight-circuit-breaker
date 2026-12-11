// Captures REAL tokenized-stock evidence (xStocks) while US markets are open. Raw, unmodified CoinGecko + Jupiter + RPC
// payloads, UTC timestamp. The verdict is whatever the engine truly returned. Nothing is edited or synthesized.
// Usage: npx tsx scripts/capture-stock.ts [SYMBOL ...]
import '../src/core/config.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../src/core/config.js';
import { DEFAULT_UNIVERSE } from '../src/core/universe.js';
import { preflight } from '../src/engine/preflight.js';
import { LiveSource } from '../src/providers/live.js';
import { RecordingSource, ReplaySource, type CapturedSnapshot } from '../src/providers/replay.js';

const SIZES = [1000, 10000, 25000];
const OBSERVED = 10000;
const want = process.argv.slice(2).map((s) => s.toLowerCase());
const targets = DEFAULT_UNIVERSE.filter((u) => /x$/.test(u.symbol) && (!want.length || want.includes(u.symbol.toLowerCase())));
const live = new LiveSource();
for (const u of targets) {
  const rec = new RecordingSource(live);
  const verdicts: Record<number, { kind: string; reasons: string[]; safe_max_usd_size: number | null }> = {};
  for (const usd of SIZES) {
    const r = await preflight({ mint: u.mint, claimed_symbol: u.symbol, usd_size: usd, rwa_id: u.rwa_id }, rec);
    verdicts[usd] = { kind: r.verdict.kind, reasons: r.verdict.reasons, safe_max_usd_size: r.verdict.safe_max_usd_size };
  }
  const times = [...Object.values(rec.coingecko).map((x) => x.fetched_at), ...Object.values(rec.jupiter).map((x) => x.fetched_at)].sort();
  const captured = times[times.length - 1];
  const stamp = captured.replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const snap: CapturedSnapshot = {
    id: `stock-${u.symbol}-${stamp}`,
    title: `${u.symbol}: tokenized stock (${u.name})`,
    captured_at_utc: captured,
    scenario: 'stock',
    mint: u.mint,
    symbol: u.symbol,
    rwa_id: u.rwa_id,
    coingecko: rec.coingecko,
    jupiter: rec.jupiter,
      jupiter_exit: rec.jupiter_exit,
    rpc_owners: rec.rpc_owners,
      rpc_mint: rec.rpc_mint,
    observed_verdict: verdicts[OBSERVED],
    observed_usd: OBSERVED,
    intent_sizes_usd: SIZES,
  };
  // The replay must reproduce every live verdict, otherwise the capture is not kept.
  let ok = true;
  for (const usd of SIZES) {
    const chk = await preflight({ mint: u.mint, claimed_symbol: u.symbol, usd_size: usd, rwa_id: u.rwa_id }, new ReplaySource(snap));
    if (chk.verdict.kind !== verdicts[usd].kind) {
      ok = false;
      console.log(`skip ${u.symbol}: replay ${chk.verdict.kind} != live ${verdicts[usd].kind} at $${usd}`);
    }
  }
  if (!ok) continue;
  writeFileSync(join(ROOT, 'fixtures', 'captured', snap.id + '.json'), JSON.stringify(snap));
  console.log(`SAVED ${snap.id}`, JSON.stringify(verdicts));
}
