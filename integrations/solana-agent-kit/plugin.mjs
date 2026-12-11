// Pre-Flight Circuit Breaker plugin for Solana Agent Kit (v2 plugin API: { name, methods, actions, initialize }).
// It calls the Circuit Breaker's HTTP API. The check is read-only: it never signs, and it needs no key from the caller.
import { z } from 'zod';

const BASE = () => (process.env.PFCB_URL || 'https://preflight.100-49-174-38.sslip.io').replace(/\/$/, '');

/** Ask the Circuit Breaker whether a USDC -> token buy is safe. Never throws on a refusal; throws on transport errors. */
export async function preflightCheck({ mint, symbol, usd_size, rwa_id }) {
  const res = await fetch(`${BASE()}/api/preflight`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mint, symbol, usd_size, ...(rwa_id ? { rwa_id } : {}) }),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`preflight HTTP ${res.status}: ${body.error ?? res.statusText}`);
  return body;
}

/**
 * Wrap any swap function. `swap(size)` is only called when the Circuit Breaker approves. If the order is too big it is
 * retried ONCE at the returned safe size. A veto, an unverifiable result or any error means the swap is not called.
 */
export async function guardedSwap(params, swap) {
  let order = { ...params };
  let verdict = await preflightCheck(order);
  if (verdict.verdict_kind === 'REFUSED_OVERSIZE' && verdict.safe_max_usd_size) {
    order = { ...order, usd_size: verdict.safe_max_usd_size };
    verdict = await preflightCheck(order);
  }
  if (verdict.verdict_kind !== 'APPROVED') return { executed: false, usd_size: 0, verdict };
  return { executed: true, usd_size: order.usd_size, verdict, result: await swap(order.usd_size) };
}

const schema = z.object({
  mint: z.string().describe('SPL mint address of the token to buy'),
  symbol: z.string().describe('Ticker the agent believes this mint is'),
  usd_size: z.number().positive().describe('Order size in USD'),
  rwa_id: z.string().optional().describe('CoinGecko RWA id for tokenized stocks, e.g. "tesla"'),
});

const summarize = (v) => ({
  status: v.verdict_kind === 'APPROVED' ? 'success' : 'blocked',
  verdict: v.verdict_kind,
  reasons: v.reasons,
  safe_max_usd_size: v.safe_max_usd_size,
  caveats: v.caveats,
  summary: v.summary,
  evidence_url: `${BASE()}${v.evidence_url}`,
});

export const preflightAction = {
  name: 'PREFLIGHT_CHECK',
  similes: ['check trade safety', 'preflight check', 'is this token safe to buy', 'verify liquidity before swap'],
  description:
    'Run the Pre-Flight Circuit Breaker on a token buy BEFORE swapping. It checks the ticker, holder concentration, liquidity, exit route and price against live CoinGecko and Jupiter data. Returns APPROVED, a refusal with safe_max_usd_size, or a veto. Do not swap unless the verdict is APPROVED.',
  examples: [[{ input: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', symbol: 'Bonk', usd_size: 1000 }, output: { status: 'success', verdict: 'APPROVED' }, explanation: 'Check Bonk before buying $1000' }]],
  schema,
  handler: async (_agent, input) => summarize(await preflightCheck(input)),
};

export const PreflightPlugin = {
  name: 'preflight-circuit-breaker',
  methods: { preflightCheck, guardedSwap },
  actions: [preflightAction],
  initialize() {},
};
export default PreflightPlugin;
