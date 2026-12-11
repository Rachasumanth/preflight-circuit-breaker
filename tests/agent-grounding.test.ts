// Regression for the review finding: the agent said a trade "was approved and settled" while the run had settled 0.
import { describe, expect, it } from 'vitest';
import { claimsPurchase, claimsSettlement, outcomeForAgent, runAgent, settledText, type AgentEvent } from '../src/agent/agent.js';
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
  it('SETTLED only when a settlement exists, and a devnet demo transfer says nothing was bought', () => {
    const o = outcomeForAgent(outcome({ settlement }));
    expect(o.settlement_status).toMatch(/^SETTLED as a devnet DEMO TRANSFER/);
    expect(o.settlement_status).toMatch(/NO tokens were bought/);
    expect(o.settlement_status).toContain('Approved; devnet demo transfer settled (nothing bought).'); // one exact sentence, so the model does not merge two templates
    expect(o.tokens_bought).toBe(false);
  });
  it('only a real swap is described as one', () => {
    expect(settledText({ cluster: 'mainnet', settlement_kind: 'mainnet_jupiter_swap' })).toBe('SETTLED on mainnet as a swap.');
    expect(outcomeForAgent(outcome({ settlement: { ...(settlement as object), cluster: 'mainnet', settlement_kind: 'mainnet_jupiter_swap' } as never })).tokens_bought).toBe(true);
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


describe('REGRESSION (review 2): "Bought $32,105 of WIF" for a devnet demo transfer', () => {
  it.each([
    'Bought $32,105 of WIF.',
    'The agent purchased dogwifhat after the re-plan.',
    'I bought $12 of BOB and moved on.',
    'The order was filled and we now hold WIF.',
  ])('flags purchase language: %s', (t) => expect(claimsPurchase(t)).toBe(true));
  it.each([
    'Approved; devnet demo transfer settled (nothing bought).',
    'No tokens were bought; this is a demo transfer.',
    'The order was approved and settled as a devnet demo transfer.',
    'Nothing was purchased.',
    'The Circuit Breaker vetoed PUNCH.',
  ])('does not flag honest wording: %s', (t) => expect(claimsPurchase(t)).toBe(false));

  it('the guard now fires even though the run DID settle (the old guard only fired at zero settlements)', async () => {
    const { events } = await run('The $5 order for AAA was approved and bought on devnet.', outcome({ settlement }));
    expect(events.at(-1)).toMatchObject({ type: 'done', trades_settled: 1 });
    const c = corrections(events);
    expect(c).toHaveLength(1);
    expect((c[0] as { text: string }).text).toMatch(/demo transfer/);
    expect((c[0] as { text: string }).text).toMatch(/No tokens were bought/);
  });
  it('honest wording about a settled demo transfer gets no correction', async () => {
    const { events } = await run('Approved; devnet demo transfer settled (nothing bought).', outcome({ settlement }));
    expect(corrections(events)).toHaveLength(0);
  });
  it('purchase language about a REAL swap is not flagged (only demo transfers buy nothing)', async () => {
    const swap = { ...(settlement as object), cluster: 'mainnet', settlement_kind: 'mainnet_jupiter_swap' } as never;
    const { events } = await run('I bought $5 of AAA via a Jupiter swap.', outcome({ settlement: swap }));
    expect(corrections(events)).toHaveLength(0);
  });
  it('the prompt no longer says the agent "buys tokens" and tells it settlement buys nothing', async () => {
    const { seen } = await run('ok', outcome({ settlement }));
    const system = String(seen[0][0].content);
    expect(system).not.toMatch(/that buys tokens/);
    expect(system).toMatch(/demo transfer/);
    expect(system).toMatch(/nothing bought/);
    expect(system).toContain('Approved; devnet demo transfer settled (nothing bought).');
  });
});
