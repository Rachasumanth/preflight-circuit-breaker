import { config } from '../core/config.js';
import { DEFAULT_UNIVERSE } from '../core/universe.js';
import { LiveSource } from '../providers/live.js';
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
