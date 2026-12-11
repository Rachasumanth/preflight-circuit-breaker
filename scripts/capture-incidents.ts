// Scans LIVE Solana markets with the real engine and saves genuinely observed incidents as
// fixtures/captured/*.json: raw, unmodified CoinGecko + Jupiter + RPC payloads plus a UTC timestamp.
// Nothing is synthesized. If a scenario type does not occur, it is simply not captured.
import '../src/core/config.js';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../src/core/config.js';
import { DEFAULT_UNIVERSE } from '../src/core/universe.js';
import { preflight } from '../src/engine/preflight.js';
import { LiveSource } from '../src/providers/live.js';
import { RecordingSource, ReplaySource, type CapturedSnapshot } from '../src/providers/replay.js';

const OUT = join(ROOT, 'fixtures', 'captured');
mkdirSync(OUT, { recursive: true });
const maxPerType = Number(process.env.MAX_PER_TYPE ?? 1);
const want: Record<string, number> = {};
for (const f of existsSync(OUT) ? readdirSync(OUT) : []) {
  const t = f.split('-')[0];
  want[t] = (want[t] ?? 0) + 1;
}

const live = new LiveSource();
type Cand = { mint: string; symbol: string; rwa_id?: string; hint: string; tvl?: number };
const cands: Cand[] = DEFAULT_UNIVERSE.map((u) => ({ ...u, hint: 'universe' }));
const addTokens = (body: any, hint: string) => {
  const toks = new Map<string, any>((body.included ?? []).map((t: any) => [t.id, t.attributes]));
  for (const p of body.data ?? []) {
    const id = p.relationships.base_token.data.id as string;
    const t = toks.get(id);
    const mint = id.replace(/^solana_/, '');
    if (t && !cands.some((c) => c.mint === mint)) cands.push({ mint, symbol: t.symbol, hint, tvl: Number(p.attributes.reserve_in_usd) });
  }
};
for (const page of ['1', '2', '3']) addTokens((await live.cg('/onchain/networks/solana/trending_pools', { page, include: 'base_token' })).body, 'trending');
for (const q of ['CAT', 'BONK', 'TRUMP', 'PEPE', 'AI', 'WIF', 'USD', 'GOLD', 'TSLA']) addTokens((await live.cg('/onchain/search/pools', { query: q, network: 'solana', include: 'base_token' })).body, 'search:' + q);
// Biggest advertised TVL first within search hits: ghost-TVL suspects.
cands.sort((a, b) => (b.tvl ?? 0) - (a.tvl ?? 0));
console.log(`scanning ${cands.length} candidates`);

const BIG = [25000, 5000];
function typeOf(kind: string, reasons: string[]): string | null {
  if (reasons.includes('GHOST_TVL')) return 'ghost';
  if (reasons.includes('SYMBOL_COLLISION') || reasons.includes('SPOOFED_TICKER')) return 'impostor';
  if (reasons.includes('PRICE_DEVIATION')) return 'offpeg';
  if (reasons.includes('TOP_HOLDER_CONCENTRATION')) return 'holders';
  if (kind === 'REFUSED_OVERSIZE') return 'oversize';
  if (kind === 'APPROVED') return 'clean';
  return null;
}

let saved = 0;
for (const c of cands) {
  if (Object.values(want).length && ['ghost', 'impostor', 'offpeg', 'holders', 'oversize', 'clean'].every((t) => (want[t] ?? 0) >= maxPerType)) break;
  const rec = new RecordingSource(live);
  const startedAt = new Date();
  try {
    let r = await preflight({ mint: c.mint, claimed_symbol: c.symbol, usd_size: BIG[0], rwa_id: c.rwa_id }, rec);
    const sizes = [BIG[0]];
    let type = typeOf(r.verdict.kind, r.verdict.reasons);
    if (!type) {
      r = await preflight({ mint: c.mint, claimed_symbol: c.symbol, usd_size: BIG[1], rwa_id: c.rwa_id }, rec);
      sizes.push(BIG[1]);
      type = typeOf(r.verdict.kind, r.verdict.reasons);
    }
    if (!type) continue;
    // For oversize, also capture the re-planned size so the replayed agent can complete the story.
    const observedUsd = r.bundle.agent_intent.usd_size;
    let observed = { kind: r.verdict.kind, reasons: r.verdict.reasons as string[], safe_max_usd_size: r.verdict.safe_max_usd_size };
    if (type === 'oversize' && r.verdict.safe_max_usd_size) {
      const again = await preflight({ mint: c.mint, claimed_symbol: c.symbol, usd_size: r.verdict.safe_max_usd_size, rwa_id: c.rwa_id }, rec);
      if (again.verdict.kind !== 'APPROVED') continue; // keep only clean re-plan stories
      sizes.unshift(r.verdict.safe_max_usd_size);
    }
    if ((want[type] ?? 0) >= maxPerType) continue;
    const times = [...Object.values(rec.coingecko).map((x) => x.fetched_at), ...Object.values(rec.jupiter).map((x) => x.fetched_at)].sort();
    const captured = times[times.length - 1] ?? startedAt.toISOString();
    const stamp = captured.replace(/[-:]/g, '').slice(0, 15) + 'Z';
    const snap: CapturedSnapshot = {
      id: `${type}-${c.symbol.replace(/[^A-Za-z0-9]/g, '')}-${stamp}`,
      title: `${c.symbol}: ${{ ghost: 'ghost TVL', impostor: 'ticker impostor', offpeg: 'off-peg price', holders: 'top-holder concentration', oversize: 'oversized order', clean: 'clean liquid trade' }[type]}`,
      captured_at_utc: captured,
      scenario: type,
      mint: c.mint,
      symbol: c.symbol,
      rwa_id: c.rwa_id,
      coingecko: rec.coingecko,
      jupiter: rec.jupiter,
      jupiter_exit: rec.jupiter_exit,
      rpc_owners: rec.rpc_owners,
      rpc_mint: rec.rpc_mint,
      observed_verdict: observed,
      observed_usd: observedUsd,
      intent_sizes_usd: [...new Set(sizes)].sort((a, b) => a - b),
    };
    // Self-check: replaying the capture must reproduce the live verdict for the main intent, otherwise do not keep it.
    const chk = await preflight({ mint: c.mint, claimed_symbol: c.symbol, usd_size: observedUsd, rwa_id: c.rwa_id }, new ReplaySource(snap));
    if (chk.verdict.kind !== observed.kind) {
      console.log(`skip ${c.symbol}: replay verdict ${chk.verdict.kind} != live ${observed.kind}`);
      continue;
    }
    writeFileSync(join(OUT, snap.id + '.json'), JSON.stringify(snap));
    want[type] = (want[type] ?? 0) + 1;
    saved++;
    console.log(`SAVED ${snap.id}  ${observed.kind} ${observed.reasons.join(',')} safe=${observed.safe_max_usd_size} sizes=${snap.intent_sizes_usd}`);
  } catch (e) {
    console.log('skip', c.symbol, (e as Error).message.slice(0, 100));
  }
}
console.log('saved', saved, 'totals', want);
