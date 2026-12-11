import { config } from '../core/config.js';
import { DEFAULT_UNIVERSE } from '../core/universe.js';
import { LiveSource } from '../providers/live.js';
import { OpenAiCompatLlm } from '../agent/llm.js';
import { Watcher, watcherOptionsFromEnv } from '../agent/watcher.js';
import { buildServer } from './server.js';

const app = await buildServer();

/** Keep the default tokens' CoinGecko evidence warm so judge traffic is served from cache. */
async function prewarm() {
  const src = new LiveSource();
  for (const u of DEFAULT_UNIVERSE) {
    for (const [path, q] of [
      [`/onchain/networks/solana/tokens/${u.mint}/info`, undefined],
      [`/onchain/networks/solana/tokens/${u.mint}/top_holders`, { holders: '40' }],
      [`/onchain/networks/solana/tokens/${u.mint}/pools`, undefined],
    ] as Array<[string, Record<string, string> | undefined]>) {
      try {
        await src.cg(path, q);
      } catch (e) {
        app.log.warn(`prewarm ${path}: ${(e as Error).message}`);
      }
    }
  }
  app.log.info('cache prewarmed');
}

await app.listen({ port: config.port, host: config.host });
void prewarm();
setInterval(() => void prewarm(), 5 * 60_000).unref();

// Autonomous watcher: on only in production (or WATCHER_ENABLED=1). It uses a smaller Groq model first so the public
// arena's quota on the larger model is left alone, and falls back to the labelled scripted planner.
const wopts = watcherOptionsFromEnv();
const { store, breaker } = (app as unknown as { pfcb: { store: import('../evidence/store.js').EvidenceStore; breaker: import('../engine/service.js').CircuitBreaker } }).pfcb;
const wllm = config.llmKey ? new OpenAiCompatLlm({ models: (process.env.WATCHER_MODELS || 'openai/gpt-oss-20b,openai/gpt-oss-120b').split(',').map((x) => x.trim()).filter(Boolean) }) : null;
const watcher = new Watcher({ store, breaker, llm: wllm, signerLamports: () => breaker.signerBalanceLamports(), log: { info: (m) => app.log.info(m), warn: (m) => app.log.warn(m) } }, wopts);
(app as unknown as { watcher: Watcher }).watcher = watcher;
watcher.start();
app.log.info(wopts.enabled ? `watcher enabled: every ${wopts.intervalMin} min` : 'watcher disabled');
