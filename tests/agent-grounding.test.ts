// Regression for the review finding: the agent said a trade "was approved and settled" while the run had settled 0.
import { describe, expect, it } from 'vitest';
import { claimsSettlement, outcomeForAgent, runAgent, type AgentEvent } from '../src/agent/agent.js';
import type { ChatMessage, Llm, LlmReply } from '../src/agent/llm.js';
import type { Market } from '../src/agent/market.js';
import type { SubmitOutcome } from '../src/engine/service.js';

const outcome = (over: Partial<SubmitOutcome> = {}): SubmitOutcome => ({
  verdict_kind: 'APPROVED', reasons: [], summary: 'All gates passed.', safe_max_usd_size: null, caveats: [], gates: [],
  evidence_hash: 'a'.repeat(64), evidence_url: '/api/evidence/x', data_source: { mode: 'live' }, ...over,
});
const settlement = { signature: 'sig', cluster: 'devnet', memo: 'm', evidence_hash: 'h', explorer_url: 'u', settlement_kind: 'devnet_demo_transfer', notional_usd: 5, signer: 's' } as never;

describe('claimsSettlement (prose detector)', () => {
  it.each([
    'The $22,361 order for WIF was approved by the Circuit Breaker and settled.',
    'I bought $300 of TWO.',
    'The trade has been executed on-chain.',
    'Settlement completed successfully.',
  ])('flags a claim: %s', (t) => expect(claimsSettlement(t)).toBe(true));
  it.each([
    'The order was approved but not settled because the signer has no SOL.',
    'Approved, but settlement was skipped.',
    'The trade did not settle.',
    'Approved. Settlement failed: simulation error.',
    'I will not execute this trade.',
    'Aborting TWO: ghost TVL.',
  ])('does not flag honest or unrelated text: %s', (t) => expect(claimsSettlement(t)).toBe(false));
});

describe('tool result carries an explicit settlement status', () => {
  it('SETTLED only when a settlement exists', () => {
    expect(outcomeForAgent(outcome({ settlement })).settlement_status).toBe('SETTLED on devnet');
  });
  it('approved without settlement says NOT SETTLED and why', () => {
    const o = outcomeForAgent(outcome({ settlement_note: 'Signer refused: simulation failed' }));
    expect(o.settlement_status).toBe('NOT SETTLED: Signer refused: simulation failed');
    expect(o.settled).toBeNull();
  });
  it('vetoes are not applicable', () => {
    expect(outcomeForAgent(outcome({ verdict_kind: 'VETO_TOXIC' })).settlement_status).toMatch(/NOT APPLICABLE/);
  });
});

/** Fake LLM: step 1 submits an order, step 2 returns the given closing text. */
function scriptedLlm(closing: string) {
  const seen: ChatMessage[][] = [];
  let n = 0;
  const llm: Llm = {
    model: 'fake',
    async chat(messages): Promise<LlmReply> {
      seen.push(structuredClone(messages));
      n++;
      if (n === 1) return { content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'submit_trade_intent', arguments: JSON.stringify({ mint: 'M', symbol: 'AAA', usd_size: 5, rationale: 'test' }) } }] };
      return { content: closing, tool_calls: [] };
    },
  };
  return { llm, seen };
}
const market: Market = { mode: 'live', listCandidates: async () => [], search: async () => [], sourceFor: () => ({}) as never, allowedSizes: () => null };
const breaker = (o: SubmitOutcome) => ({ submit: async () => o }) as never;
const run = async (closing: string, o: SubmitOutcome) => {
  const events: AgentEvent[] = [];
  const { llm, seen } = scriptedLlm(closing);
  await runAgent({ breaker: breaker(o), market, runId: 'r', emit: (e) => events.push(e), allowSettlement: true }, llm, 'brief', []);
  return { events, seen };
};
const corrections = (events: AgentEvent[]) => events.filter((e) => e.type === 'note' && /Correction added by the Circuit Breaker/.test(e.text));

describe('agent loop grounding', () => {
  it('REGRESSION: model claims settlement but the run settled 0 -> visible correction, model text untouched', async () => {
    const { events } = await run('The $5 order for AAA was approved and settled.', outcome({ settlement_note: 'Approved, but no signer is configured on this server.' }));
    expect(events.find((e) => e.type === 'agent_text')).toMatchObject({ text: 'The $5 order for AAA was approved and settled.' });
    expect(corrections(events)).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'done', trades_approved: 1, trades_settled: 0 });
  });
  it('honest model text gets no correction', async () => {
    const { events } = await run('Approved but not settled: no signer is configured.', outcome({ settlement_note: 'no signer' }));
    expect(corrections(events)).toHaveLength(0);
  });
  it('a real settlement gets no correction', async () => {
    const { events } = await run('The order was approved and settled.', outcome({ settlement }));
    expect(corrections(events)).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ trades_settled: 1 });
  });
  it('the model is shown the explicit NOT SETTLED status and the prompt no longer says "already settled"', async () => {
    const { seen } = await run('ok', outcome({ settlement_note: 'Approved, but above the public-arena settlement cap of $1000.' }));
    const toolMsg = seen[1].find((m) => m.role === 'tool')!;
    expect(JSON.parse(toolMsg.content!).settlement_status).toBe('NOT SETTLED: Approved, but above the public-arena settlement cap of $1000.');
    expect(seen[0][0].content).not.toMatch(/already settled/i);
    expect(seen[0][0].content).toMatch(/settlement_status/);
  });
});
