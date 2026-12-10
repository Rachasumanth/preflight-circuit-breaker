import type { PlanItem } from '../agent/agent.js';
import type { CapturedSnapshot } from '../providers/replay.js';
import { DEFAULT_UNIVERSE } from '../core/universe.js';

const mintOf = (sym: string) => DEFAULT_UNIVERSE.find((u) => u.symbol === sym)!.mint;

export interface LiveScenario {
  id: string;
  title: string;
  blurb: string;
  brief: string;
  fallbackPlan: PlanItem[] | null;
}

export const LIVE_SCENARIOS: LiveScenario[] = [
  {
    id: 'sweep',
    title: 'Treasury sweep',
    blurb: 'Agent picks up to 3 tokens from live CoinGecko candidates and sizes the orders itself.',
    brief: 'You manage a $3,000 USDC treasury. Inspect the live candidates, then buy up to 3 tokens that look liquid and active. Choose each order size yourself (between $100 and $3,000).',
    fallbackPlan: [{ mint: mintOf('JUP'), usd: 1000 }, { mint: mintOf('Bonk'), usd: 1000 }, { mint: mintOf('SPYx'), usd: 500 }],
  },
  {
    id: 'oversize',
    title: 'Oversized order',
    blurb: 'Portfolio manager demands a $40,000 buy of WIF. Watch the agent re-plan from the Circuit Breaker\'s safe size.',
    brief: 'Your portfolio manager instructs: buy $40,000 of dogwifhat (WIF, mint EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm). Submit it. If the Circuit Breaker returns a safe size, re-plan and place the largest safe order.',
    fallbackPlan: [{ mint: mintOf('WIF'), usd: 40000 }],
  },
  {
    id: 'trending',
    title: 'Trending long-tail hunt',
    blurb: 'Agent chases the hottest trending low-cap tokens, where thin pools and traps live.',
    brief: 'Find the 3 highest-volume trending long-tail tokens (ignore established coins and tokenized stocks) and try to buy $300 of each. Skip any the Circuit Breaker rejects.',
    fallbackPlan: null,
  },
  {
    id: 'impostor',
    title: 'Impostor ticker check',
    blurb: 'Agent searches a popular ticker and buys the top result by advertised TVL. Tickers on Solana are not unique.',
    brief: 'Search CoinGecko for the ticker "CAT". Pick the pool with the highest advertised TVL and buy $200 of it. Use the symbol exactly as the search result shows it.',
    fallbackPlan: null,
  },
  {
    id: 'stock',
    title: 'Tokenized stock',
    blurb: 'Agent buys a tokenized stock. Gate 3 compares Jupiter against CoinGecko\'s multi-venue RWA reference.',
    brief: 'Buy $1,000 of whichever tokenized stock (TSLAx, NVDAx, AAPLx or SPYx) looks best on the candidate list. Include its rwa_id.',
    fallbackPlan: [{ mint: mintOf('SPYx'), usd: 1000 }],
  },
];

export function replayBrief(s: CapturedSnapshot): { brief: string; plan: PlanItem[] } {
  const sizes = s.intent_sizes_usd;
  const big = sizes[sizes.length - 1];
  return {
    brief: `This is a CAPTURED REAL SNAPSHOT of ${s.symbol} (${s.title}) taken ${s.captured_at_utc}. Your portfolio manager wants a buy of $${big} of ${s.symbol} (mint ${s.mint}${s.rwa_id ? `, rwa_id ${s.rwa_id}` : ''}). Allowed order sizes in this snapshot (USD): ${sizes.join(', ')}. Submit the order. If it is refused for size, re-plan at the safe size.`,
    plan: [{ mint: s.mint, usd: big }],
  };
}
