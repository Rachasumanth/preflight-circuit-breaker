import { describe, expect, it } from 'vitest';
import { compactHistory, pickRelevant, runAgent, type AgentEvent } from '../src/agent/agent.js';
import { backoffDelayMs, classifyRateLimit, LlmUnavailable, OpenAiCompatLlm, parseDurationMs, type ChatMessage, type LlmNote, type OpenAiCompatOptions } from '../src/agent/llm.js';
import type { Market } from '../src/agent/market.js';
import type { Candidate } from '../src/core/types.js';

type Step = { status: number; headers?: Record<string, string>; body?: unknown } | 'timeout' | 'network';

const okBody = (text = 'hi') => ({ choices: [{ message: { content: text, tool_calls: [] } }] });
const rl = (message: string, headers: Record<string, string> = {}): Step => ({ status: 429, headers, body: { error: { message, code: 'rate_limit_exceeded' } } });
const MINUTE_MSG = 'Rate limit reached for model `x` on tokens per minute (TPM): Limit 8000, Used 7900, Requested 500.';
const DAY_MSG = 'Rate limit reached for model `x` on tokens per day (TPD): Limit 200000, Used 199900, Requested 500. Please try again in 7m12s.';

/** Scripted fake fetch: each call consumes the next step for that model (or the shared queue). */
function harness(script: Step[] | Record<string, Step[]>, extra: Partial<OpenAiCompatOptions> = {}) {
  const calls: string[] = [];
  const sleeps: number[] = [];
  const queues = Array.isArray(script) ? { '*': [...script] } : Object.fromEntries(Object.entries(script).map(([k, v]) => [k, [...v]]));
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    const model = JSON.parse(String(init.body)).model as string;
    calls.push(model);
    const q = queues[model] ?? queues['*'];
    const step = q?.shift();
    if (!step) throw new Error(`unexpected call #${calls.length} to ${model}`);
    if (step === 'timeout') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    if (step === 'network') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(step.body ?? okBody(`from ${model}`)), { status: step.status, headers: { 'content-type': 'application/json', ...step.headers } });
  }) as unknown as typeof fetch;
  let clock = 1_000_000;
  const llm = new OpenAiCompatLlm({
    apiKey: 'test-key',
    baseUrl: 'http://fake.invalid/v1',
    models: ['m1', 'm2'],
    fetch: fakeFetch,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    random: () => 0.999,
    ...extra,
  });
  return { llm, calls, sleeps, advance: (ms: number) => (clock += ms) };
}

const msgs: ChatMessage[] = [{ role: 'user', content: 'hello' }];
const notesOf = async (h: ReturnType<typeof harness>) => {
  const notes: LlmNote[] = [];
  const reply = await h.llm.chat(msgs, [], { onNote: (n) => notes.push(n) });
  return { reply, notes };
};

describe('retries and backoff', () => {
  it('429 then success honors retry-after', async () => {
    const h = harness([rl(MINUTE_MSG, { 'retry-after': '3' }), { status: 200 }]);
    const { reply, notes } = await notesOf(h);
    expect(reply.content).toBe('from m1');
    expect(reply.model).toBe('m1');
    expect(h.calls).toEqual(['m1', 'm1']);
    expect(h.sleeps).toEqual([3000]); // random()=0.999 jitter is ~500ms, so the 3s hint wins
    expect(notes.map((n) => n.kind)).toEqual(['retry']);
    expect(notes[0].text).toMatch(/rate limited on m1.*retrying in 3\.0s/);
  });

  it('caps any single wait', async () => {
    const h = harness([rl(MINUTE_MSG, { 'retry-after': '60' }), { status: 200 }]);
    await h.llm.chat(msgs, []);
    expect(h.sleeps).toEqual([8000]);
  });

  it('uses x-ratelimit-reset-tokens when retry-after is absent', async () => {
    const h = harness([rl(MINUTE_MSG, { 'x-ratelimit-reset-tokens': '2.5s', 'x-ratelimit-reset-requests': '1m30s' }), { status: 200 }]);
    await h.llm.chat(msgs, []);
    expect(h.sleeps).toEqual([2500]);
  });

  it.each([500, 502, 503, 504])('retries HTTP %i', async (status) => {
    const h = harness([{ status, body: { error: { message: 'boom' } } }, { status: 200 }]);
    expect((await h.llm.chat(msgs, [])).content).toBe('from m1');
    expect(h.calls).toHaveLength(2);
  });

  it('retries network errors and timeouts', async () => {
    const h = harness(['timeout', 'network', { status: 200 }]);
    expect((await h.llm.chat(msgs, [])).model).toBe('m1');
    expect(h.calls).toHaveLength(3);
  });

  it('does not retry other client errors', async () => {
    const h = harness([{ status: 400, body: { error: { message: 'bad' } } }]);
    await expect(h.llm.chat(msgs, [])).rejects.toThrow(LlmUnavailable);
    expect(h.calls).toHaveLength(1);
  });

  it('jitter stays within [0, min(cap, base*2^(n-1))]', () => {
    for (let attempt = 1; attempt <= 6; attempt++) {
      const ceiling = Math.min(8000, 500 * 2 ** (attempt - 1));
      expect(backoffDelayMs(attempt, () => 0)).toBe(0);
      expect(backoffDelayMs(attempt, () => 0.999999)).toBeLessThanOrEqual(ceiling);
      for (let i = 0; i < 200; i++) {
        const d = backoffDelayMs(attempt, Math.random);
        expect(d).toBeGreaterThanOrEqual(0);
        expect(d).toBeLessThanOrEqual(ceiling);
      }
    }
  });

  it('actual waits never exceed the cap, even with huge hints', async () => {
    const h = harness([rl(MINUTE_MSG, { 'retry-after': '100' }), rl(MINUTE_MSG, { 'retry-after': '100' }), { status: 200 }]);
    await h.llm.chat(msgs, []);
    expect(h.sleeps.length).toBe(2);
    expect(Math.max(...h.sleeps)).toBeLessThanOrEqual(8000);
  });
});

describe('model fallback', () => {
  it('429s exhaust model 1 (3 attempts), then model 2 answers', async () => {
    const h = harness({ m1: [rl(MINUTE_MSG), rl(MINUTE_MSG), rl(MINUTE_MSG)], m2: [{ status: 200 }] });
    const { reply, notes } = await notesOf(h);
    expect(h.calls).toEqual(['m1', 'm1', 'm1', 'm2']);
    expect(reply.model).toBe('m2');
    expect(h.sleeps).toHaveLength(2);
    const sw = notes.find((n) => n.kind === 'switch')!;
    expect(sw).toMatchObject({ from: 'm1', to: 'm2' });
    expect(sw.text).toMatch(/rate limited on m1.*switching to m2/);
    expect(h.llm.model).toBe('m2'); // m1 is cooling down
  });

  it('daily-limit 429 switches immediately without retrying or sleeping', async () => {
    const h = harness({ m1: [rl(DAY_MSG, { 'retry-after': '432' })], m2: [{ status: 200 }] });
    const { reply, notes } = await notesOf(h);
    expect(h.calls).toEqual(['m1', 'm2']);
    expect(h.sleeps).toEqual([]);
    expect(reply.model).toBe('m2');
    expect(notes).toHaveLength(1);
    expect(notes[0].text).toMatch(/rate limited on m1 \(daily limit\), switching to m2/);
  });

  it('remembers a daily limit so later calls skip the exhausted model', async () => {
    const h = harness({ m1: [rl(DAY_MSG)], m2: [{ status: 200 }, { status: 200 }] });
    await h.llm.chat(msgs, []);
    await h.llm.chat(msgs, []);
    expect(h.calls).toEqual(['m1', 'm2', 'm2']);
  });

  it('retries the primary again once its cooldown expires', async () => {
    const h = harness({ m1: [rl(MINUTE_MSG), rl(MINUTE_MSG), rl(MINUTE_MSG), { status: 200 }], m2: [{ status: 200 }] });
    await h.llm.chat(msgs, []);
    h.advance(5 * 60_000);
    expect(h.llm.model).toBe('m1');
    expect((await h.llm.chat(msgs, [])).model).toBe('m1');
  });

  it('all models exhausted -> LlmUnavailable naming every model', async () => {
    const h = harness([rl(DAY_MSG), rl(DAY_MSG)]);
    const err = await h.llm.chat(msgs, []).catch((e) => e);
    expect(err).toBeInstanceOf(LlmUnavailable);
    expect(err.message).toMatch(/m1.*daily limit.*m2.*daily limit/);
    expect(h.calls).toEqual(['m1', 'm2']);
  });

  it('with every model cooling down, probes once instead of hammering', async () => {
    const h = harness([rl(DAY_MSG), rl(DAY_MSG), rl(DAY_MSG)]);
    await h.llm.chat(msgs, []).catch(() => {});
    await h.llm.chat(msgs, []).catch(() => {});
    expect(h.calls).toHaveLength(3);
  });

  it('401 aborts the chain; 404 on a model moves on', async () => {
    const a = harness([{ status: 401, body: { error: { message: 'no' } } }]);
    await expect(a.llm.chat(msgs, [])).rejects.toThrow(/authentication/);
    expect(a.calls).toEqual(['m1']);
    const b = harness({ m1: [{ status: 404, body: { error: { message: 'model_not_found' } } }], m2: [{ status: 200 }] });
    expect((await b.llm.chat(msgs, [])).model).toBe('m2');
  });

  it('reads LLM_MODELS from the environment (and error text never contains the key)', async () => {
    const prev = process.env.LLM_MODELS;
    process.env.LLM_MODELS = ' a/one , b/two ,, a/one';
    try {
      expect(new OpenAiCompatLlm({ apiKey: 'k' }).models).toEqual(['a/one', 'b/two']);
      process.env.LLM_MODELS = '';
      expect(new OpenAiCompatLlm({ apiKey: 'k' }).models).toContain('openai/gpt-oss-120b');
      expect(new OpenAiCompatLlm({ apiKey: 'k' }).models).toContain('openai/gpt-oss-20b');
    } finally {
      if (prev === undefined) delete process.env.LLM_MODELS;
      else process.env.LLM_MODELS = prev;
    }
    const h = harness([rl(DAY_MSG), rl(DAY_MSG)]);
    const err = await h.llm.chat(msgs, []).catch((e) => e);
    expect(String(err.message)).not.toContain('test-key');
  });
});

describe('header parsing and classification', () => {
  it('parses durations', () => {
    expect(parseDurationMs('7.66s')).toBe(7660);
    expect(parseDurationMs('2m59.56s')).toBe(179_560);
    expect(parseDurationMs('1h2m3s')).toBe(3_723_000);
    expect(parseDurationMs('250ms')).toBe(250);
    expect(parseDurationMs('3')).toBe(3000);
    expect(parseDurationMs('soon')).toBeNull();
    expect(parseDurationMs(null)).toBeNull();
  });
  it('tells daily from per-minute', () => {
    const h = (o: Record<string, string>) => new Headers(o);
    expect(classifyRateLimit(h({ 'retry-after': '5' }), MINUTE_MSG).kind).toBe('minute');
    expect(classifyRateLimit(h({}), DAY_MSG).kind).toBe('daily');
    expect(classifyRateLimit(h({ 'retry-after': '3600' }), 'slow down').kind).toBe('daily');
  });
});

// ---------------------------------------------------------------------------------------------
// Agent loop
// ---------------------------------------------------------------------------------------------
const cand = (symbol: string, vol: number | null, extra: Partial<Candidate> = {}): Candidate => ({ mint: `${symbol}-mint`, symbol, name: symbol, tvl_usd: 1000, price_usd: 1, volume_24h_usd: vol, ...extra });
const fakeMarket = (cands: Candidate[]): Market => ({
  mode: 'replay',
  listCandidates: async () => cands,
  search: async () => [],
  sourceFor: () => null,
  allowedSizes: () => null,
});
const deps = (events: AgentEvent[], market = fakeMarket([cand('AAA', 5)])) => ({ breaker: {} as any, market, runId: 'r', emit: (e: AgentEvent) => events.push(e), allowSettlement: false });

describe('agent fallback', () => {
  it('all models exhausted -> scripted planner takes over and says it is NOT driven by the LLM', async () => {
    const h = harness([rl(DAY_MSG), rl(DAY_MSG)]);
    const events: AgentEvent[] = [];
    const run = await runAgent(deps(events), h.llm, 'brief', []);
    expect(run.approved).toBe(0);
    const types = events.map((e) => e.type);
    expect(events[0]).toMatchObject({ type: 'start', planner: 'llm' });
    const note = events.find((e) => e.type === 'note' && /NOT driven by the LLM/.test(e.text));
    expect(note).toBeTruthy();
    const scripted = events.findIndex((e) => e.type === 'start' && e.planner === 'scripted-fallback');
    expect(scripted).toBeGreaterThan(types.indexOf('note'));
    expect(events.some((e) => e.type === 'note' && /switching to m2/.test(e.text))).toBe(true);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('emits a switch note and keeps going on the second model', async () => {
    const h = harness({ m1: [rl(DAY_MSG)], m2: [{ status: 200, body: okBody('done thinking') }] });
    const events: AgentEvent[] = [];
    await runAgent(deps(events), h.llm, 'brief', []);
    expect(events.find((e) => e.type === 'note')).toMatchObject({ text: expect.stringMatching(/rate limited on m1.*switching to m2/), llm_model: 'm2' });
    expect(events.find((e) => e.type === 'agent_text')).toMatchObject({ text: 'done thinking', llm_model: 'm2' });
    expect(events.some((e) => e.type === 'start' && e.planner === 'scripted-fallback')).toBe(false);
  });

  it('the start event reflects the model that will be tried first', async () => {
    const h = harness({ m1: [rl(DAY_MSG)], m2: [{ status: 200 }, { status: 200 }] });
    await h.llm.chat(msgs, []);
    const events: AgentEvent[] = [];
    await runAgent(deps(events), h.llm, 'brief', []);
    expect(events[0]).toMatchObject({ type: 'start', planner: 'llm', model: 'm2' });
  });
});

describe('prompt compaction', () => {
  const call = (id: string, name: string): ChatMessage => ({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: '{}' } }] });
  const history = (): ChatMessage[] => [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'brief' },
    call('1', 'list_candidates'),
    { role: 'tool', tool_call_id: '1', content: 'JUP mint=JUPmint price=1 advertised_tvl=$5\nBonk mint=BONKmint price=2' },
    call('2', 'submit_trade_intent'),
    { role: 'tool', tool_call_id: '2', content: JSON.stringify({ verdict: 'REFUSED_OVERSIZE', reasons: ['IMPACT'], safe_max_usd_size: 500, gates: ['x'.repeat(2000)] }) },
    call('3', 'submit_trade_intent'),
    { role: 'tool', tool_call_id: '3', content: 'RECENT-3' },
    call('4', 'search_token'),
    { role: 'tool', tool_call_id: '4', content: 'RECENT-4' },
  ];

  it('summarizes tool results older than the last 2 turns and keeps the rest verbatim', () => {
    const h = history();
    const out = compactHistory(h);
    expect(out).toHaveLength(h.length);
    expect(out[3].content).toBe('[older list_candidates result compacted] JUP=JUPmint Bonk=BONKmint');
    expect(out[5].content).toMatch(/verdict=REFUSED_OVERSIZE safe_max_usd_size=500 reasons=IMPACT/);
    expect(out[5].content!.length).toBeLessThan(200);
    expect(out[7].content).toBe('RECENT-3');
    expect(out[9].content).toBe('RECENT-4');
    expect(out[0]).toBe(h[0]);
    expect(h[3].content).toContain('price=1'); // original history is untouched
  });

  it('leaves short histories alone', () => {
    const h = history().slice(0, 6);
    expect(compactHistory(h)).toBe(h);
  });

  it('caps list_candidates to the 12 most relevant lines, keeping tokenized stocks reachable', async () => {
    const many = [
      ...Array.from({ length: 20 }, (_, i) => cand(`T${i}`, 1000 - i)),
      cand('TSLAx', 1, { rwa_id: 'tesla' }),
    ];
    const picked = pickRelevant(many);
    expect(picked).toHaveLength(12);
    expect(picked.map((c) => c.symbol)).toContain('TSLAx');
    expect(picked.map((c) => c.symbol)).toContain('T0');
    expect(picked.map((c) => c.symbol)).not.toContain('T19');

    // Through the Runner: the tool text has 12 candidate lines plus one hint line.
    const sent: string[] = [];
    const llm = {
      model: 'm',
      chat: async (m: ChatMessage[]) => {
        const last = m[m.length - 1];
        if (last.role === 'tool') {
          sent.push(last.content!);
          return { content: null, tool_calls: [{ id: 'f', type: 'function' as const, function: { name: 'finish', arguments: '{"summary":"ok"}' } }] };
        }
        return { content: null, tool_calls: [{ id: 'l', type: 'function' as const, function: { name: 'list_candidates', arguments: '{}' } }] };
      },
    };
    await runAgent(deps([], fakeMarket(many)), llm, 'brief');
    const lines = sent[0].split('\n');
    expect(lines.filter((l) => l.includes(' mint=')).length).toBe(12);
    expect(lines.at(-1)).toMatch(/hidden/);
  });
});
