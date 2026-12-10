import '../src/core/config.js';
import { LiveSource } from '../src/providers/live.js';
import { preflight } from '../src/engine/preflight.js';
const [mint, sym, usd, rwa] = process.argv.slice(2);
const r = await preflight({ mint, claimed_symbol: sym, usd_size: Number(usd), rwa_id: rwa || undefined }, new LiveSource());
console.log(r.verdict.kind, r.verdict.reasons, 'safe_max', r.verdict.safe_max_usd_size);
for (const g of r.verdict.gates) console.log(` [${g.gate}] ${g.status}: ${g.explanation}`, process.env.M ? JSON.stringify(g.metrics).slice(0, 600) : '');
