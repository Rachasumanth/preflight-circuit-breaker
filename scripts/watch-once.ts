// Runs ONE autonomous watcher cycle right now and prints the result. Uses live data and the configured signer, so approved
// trades settle on devnet like the scheduled runs do. Set DB_PATH to keep the run out of the production database.
//   WATCHER_ENABLED=1 DB_PATH=/tmp/watch.db npx tsx scripts/watch-once.ts
import '../src/core/config.js';
import { OpenAiCompatLlm } from '../src/agent/llm.js';
import { Watcher, watcherOptionsFromEnv } from '../src/agent/watcher.js';
import { config } from '../src/core/config.js';
import { CircuitBreaker } from '../src/engine/service.js';
import { EvidenceStore } from '../src/evidence/store.js';
import { Signer } from '../src/signer/signer.js';
import { existsSync } from 'node:fs';

const store = new EvidenceStore();
const signer = existsSync(config.signerPath) && existsSync(config.vaultPath) ? new Signer() : null;
const breaker = new CircuitBreaker(store, signer);
const models = (process.env.WATCHER_MODELS || 'openai/gpt-oss-20b,openai/gpt-oss-120b').split(',').map((x) => x.trim()).filter(Boolean);
const llm = config.llmKey && !process.env.NO_LLM ? new OpenAiCompatLlm({ models }) : null;
const w = new Watcher({ store, breaker, llm, signerLamports: () => breaker.signerBalanceLamports() }, { ...watcherOptionsFromEnv(), enabled: true });
const row = await w.runOnce();
console.log(JSON.stringify({ status: row.status, planner: row.planner, model: row.model, error: row.error, calls: row.calls, lamports_spent: row.lamports_spent, notes: row.notes }, null, 1));
for (const t of row.trades) console.log(`${t.symbol.padEnd(10)} $${String(t.usd_size).padEnd(5)} ${t.verdict.padEnd(18)} ${t.reasons.join(',').padEnd(34)} caveats=${t.caveats.join(',') || '-'} ${t.tx_signature ? 'tx ' + t.tx_signature.slice(0, 12) + '...' : t.settlement_note ?? ''}`);
