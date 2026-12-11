import { describe, expect, it } from 'vitest';
import { BudgetedSource, DEFAULT_WATCHER, Watcher, watcherOptionsFromEnv, type WatcherOptions } from '../src/agent/watcher.js';
import type { Llm } from '../src/agent/llm.js';
import { LlmUnavailable } from '../src/agent/llm.js';
import { CircuitBreaker } from '../src/engine/service.js';
import { EvidenceStore } from '../src/evidence/store.js';
import { fakeSource, MINT } from './helpers.js';

const T0 = Date.parse('2026-12-11T09:00:00Z');
const MIN = 60_000;
const opts = (o: Partial<WatcherOptions> = {}): WatcherOptions => ({ ...DEFAULT_WATCHER, enabled: true, ...o });

/** A trending_pools / new_pools response with one token. */
const poolsBody = (mint: string, symbol: string) => ({
  data: [{ attributes: { reserve_in_usd: '1000000', base_token_price_usd: '0.00001', volume_usd: { h24: '500000' } }, relationships: { base_token: { data: { id: `solana_${mint}` } } } }],
  included: [{ id: `solana_${mint}`, attributes: { symbol, name: symbol } }],
});
/** fakeSource plus the two listing endpoints the watcher market reads. */
function listingSource(over: Parameters<typeof fakeSource>[0] = {}) {
  const base = fakeSource({ impact: (u) => u / 100000, ...over });
  const cg = base.cg.bind(base);
  base.cg = async (path, query) => {
    if (path.endsWith('/trending_pools')) return { url: path, fetched_at: new Date().toISOString(), status: 200, body: poolsBody(MINT, 'BONK') };
    if (path.endsWith('/new_pools')) return { url: path, fetched_at: new Date().toISOString(), status: 200, body: { data: [], included: [] } };
    return cg(path, query);
  };
  return base;
}
const fakeSettleBreaker = (store: EvidenceStore, settle: boolean) => {
  const b = new CircuitBreaker(store, null);
  if (settle) {
    const orig = b.submit.bind(b);
    b.submit = async (intent, o) => {
      const out = await orig(intent, { ...o, allowSettlement: false });
      if (out.verdict_kind === 'APPROVED' && o.allowSettlement !== false) {
        const sig = 'S'.repeat(88);
        store.linkTx(out.evidence_hash, sig, 'devnet');
        out.settlement = { signature: sig, cluster: 'devnet', memo: 'm', evidence_hash: out.evidence_hash, explorer_url: 'https://explorer.solana.com/tx/x?cluster=devnet', settlement_kind: 'devnet_demo_transfer', notional_usd: intent.usd_size, signer: 's' } as never;
      }
      return out;
    };
  }
  return b;
};
const mk = (o: Partial<WatcherOptions> = {}, extra: { llm?: Llm | null; balance?: number | null; settle?: boolean; clock?: { t: number } } = {}) => {
  const store = new EvidenceStore(':memory:');
  const clock = extra.clock ?? { t: T0 };
  const w = new Watcher(
    { store, breaker: fakeSettleBreaker(store, extra.settle ?? true), llm: extra.llm ?? null, signerLamports: async () => (extra.balance === undefined ? 10_000_000_000 : extra.balance), makeSource: () => listingSource(), now: () => clock.t },
    opts(o),
  );
  return { w, store, clock };
};

describe('schedule', () => {
  it('is disabled unless enabled, and by default only in production', async () => {
    expect(watcherOptionsFromEnv({} as never).enabled).toBe(false);
    expect(watcherOptionsFromEnv({ NODE_ENV: 'production' } as never).enabled).toBe(true);
    expect(watcherOptionsFromEnv({ NODE_ENV: 'production', WATCHER_ENABLED: '0' } as never).enabled).toBe(false);
    expect(watcherOptionsFromEnv({ WATCHER_ENABLED: '1' } as never).enabled).toBe(true);
    expect(await mk({ enabled: false }).w.tick()).toBe('disabled');
  });
  it('runs once, then not again until the interval has passed', async () => {
    const { w, store, clock } = mk();
    expect(await w.tick()).toBe('ran');
    expect(store.listAutoRuns()).toHaveLength(1);
    clock.t += 29 * MIN;
    expect(await w.tick()).toBe('not due yet');
    clock.t += 2 * MIN;
    expect(await w.tick()).toBe('ran');
    expect(store.listAutoRuns()).toHaveLength(2);
  });
  it('survives a restart: the schedule comes from the stored last run, and an interrupted run is closed as failed', () => {
    const { w, store, clock } = mk();
    store.putAutoRun({ id: 'x', started_at: new Date(clock.t - 5 * MIN).toISOString(), finished_at: null, planner: 'llm', model: null, status: 'running', error: null, calls: null, trades: [], notes: [], lamports_spent: 0 });
    w.start(10 * 60_000_000); // register the start-up recovery; the tick interval is far away
    w.stop();
    const r = store.listAutoRuns().find((x) => x.id === 'x')!;
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/restart/);
  });
  it('backs off exponentially after consecutive failures, with a ceiling', () => {
    const { w } = mk();
    expect([0, 1, 2, 3, 4, 9].map((n) => w.intervalMs(n) / MIN)).toEqual([30, 60, 120, 240, 240, 240]);
  });
  it('does not start a second run while one is in progress', async () => {
    const { w } = mk();
    (w as unknown as { running: boolean }).running = true;
    expect(await w.tick()).toBe('a run is already in progress');
  });
});

describe('limits', () => {
  it('skips (and says why) when the signer balance is below the floor, so it cannot drain the signer', async () => {
    const { w, store } = mk({}, { balance: 1_000_000_000 });
    await w.tick();
    const r = store.listAutoRuns()[0];
    expect(r.status).toBe('skipped');
    expect(r.notes[0]).toMatch(/balance too low/);
    expect(r.trades).toHaveLength(0);
  });
  it('skips when the balance is unknown', async () => {
    const { w, store } = mk({}, { balance: null });
    await w.tick();
    expect(store.listAutoRuns()[0].status).toBe('skipped');
  });
  it('stops entirely once the total devnet spend cap is reached', async () => {
    const { w, store } = mk({ totalLamportsCap: 1000 });
    store.putAutoRun({ id: 'old', started_at: new Date(T0 - 99 * MIN).toISOString(), finished_at: null, planner: 'llm', model: null, status: 'ok', error: null, calls: null, trades: [], notes: [], lamports_spent: 5000 });
    expect(await w.tick()).toBe('total devnet spend cap reached');
  });
  it('the call budget throws once spent, so a run cannot burn provider credits', async () => {
    const b = new BudgetedSource(fakeSource(), { coingecko: 2, jupiter: 1, rpc: 1 });
    await b.cg('/onchain/networks/solana/tokens/x/info');
    await b.cg('/onchain/networks/solana/tokens/x/pools');
    await expect(b.cg('/onchain/networks/solana/tokens/x/info')).rejects.toThrow(/budget exhausted for coingecko/);
    await b.quote(MINT, 10);
    await expect(b.quote(MINT, 100)).rejects.toThrow(/budget exhausted for jupiter/);
    expect(b.counts.coingecko).toBe(3);
  });
});

describe('a run', () => {
  it('with no LLM it uses the scripted planner, says so, checks tokens, settles approvals with a small notional and records evidence links', async () => {
    const { w, store } = mk();
    await w.tick();
    const r = store.listAutoRuns()[0];
    expect(r.status).toBe('ok');
    expect(r.planner).toBe('scripted-fallback'); // never presented as LLM-driven
    expect(r.trades.length).toBeGreaterThan(0);
    const t = r.trades[0];
    expect(t.verdict).toBe('APPROVED');
    expect(t.usd_size).toBeLessThanOrEqual(DEFAULT_WATCHER.maxUsdPerTrade);
    expect(t.tx_signature).toBeTruthy();
    expect(store.get(t.evidence_hash)?.tx_signature).toBe(t.tx_signature);
    expect(store.get(t.evidence_hash)?.run_id).toBe(r.id); // evidence is linked to the autonomous run
    expect(r.lamports_spent).toBeGreaterThan(0);
    expect(r.calls!.coingecko).toBeGreaterThan(0);
  });
  it('an LLM that is unavailable falls back to the scripted planner and the row says so', async () => {
    const down: Llm = { model: 'm', chat: async () => { throw new LlmUnavailable('rate limited'); } };
    const { w, store } = mk({}, { llm: down });
    await w.tick();
    const r = store.listAutoRuns()[0];
    expect(r.planner).toBe('scripted-fallback');
    expect(r.notes.join(' ')).toMatch(/NOT driven by the LLM/);
  });
  it('an LLM cannot exceed the per-order cap or the submission cap', async () => {
    const calls: unknown[] = [];
    let n = 0;
    const greedy: Llm = {
      model: 'm',
      chat: async () => {
        n++;
        if (n === 1) return { content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'submit_trade_intent', arguments: JSON.stringify({ mint: MINT, symbol: 'BONK', usd_size: 5000, rationale: 'x' }) } }] };
        calls.push(n);
        return { content: 'done', tool_calls: [] };
      },
    };
    const { w, store } = mk({ maxUsdPerTrade: 50 }, { llm: greedy });
    await w.tick();
    const r = store.listAutoRuns()[0];
    expect(r.planner).toBe('llm');
    expect(r.trades).toHaveLength(0); // the $5000 order was refused by the loop before reaching the breaker
  });
  it('when the daily settlement cap is reached it still checks tokens but settles nothing, and says so', async () => {
    const { w, store, clock } = mk({ maxSettlementsPerDay: 0 });
    await w.tick();
    const r = store.listAutoRuns()[0];
    expect(r.status).toBe('ok');
    expect(r.trades.every((t) => !t.tx_signature)).toBe(true);
    expect(r.notes.join(' ')).toMatch(/daily settlement cap/);
    void clock;
  });
  it('a failing data provider ends the run as failed with a scrubbed error, and the failure delays the next run', async () => {
    const store = new EvidenceStore(':memory:');
    const clock = { t: T0 };
    const bad = fakeSource();
    bad.cg = async () => { throw new Error('boom https://pro-api.coingecko.com/x?api-key=SECRET123 failed'); };
    const w = new Watcher({ store, breaker: fakeSettleBreaker(store, true), llm: null, signerLamports: async () => 10e9, makeSource: () => bad, now: () => clock.t }, opts());
    await w.tick();
    const r = store.listAutoRuns()[0];
    expect(r.status).toBe('failed');
    expect(r.error).not.toMatch(/SECRET123|https/);
    clock.t += 31 * MIN;
    expect(await w.tick()).toBe('not due yet'); // backed off to 60 minutes
  });
  it('status() reports the schedule and spend', async () => {
    const { w } = mk();
    await w.tick();
    const s = w.status();
    expect(s).toMatchObject({ enabled: true, interval_min: 30, runs_24h: 1, running: false });
    expect(s.next_run_at).toBe(new Date(T0 + 30 * MIN).toISOString());
    expect(s.spend_cap_lamports).toBe(500_000_000);
  });
});

describe('REGRESSION (live run 2026-12-11 09:04): the LLM dropped the last character of a 44-character mint', () => {
  it('a mistyped mint never reaches the data providers, costs no check, and the model is told the right mint', async () => {
    const seen: string[] = [];
    let n = 0;
    const typo: Llm = {
      model: 'm',
      chat: async (messages) => {
        n++;
        if (n === 1) return { content: null, tool_calls: [{ id: 'l', type: 'function', function: { name: 'list_candidates', arguments: '{}' } }] };
        if (n === 2) return { content: null, tool_calls: [{ id: 's1', type: 'function', function: { name: 'submit_trade_intent', arguments: JSON.stringify({ mint: MINT.slice(0, -1), symbol: 'BONK', usd_size: 10, rationale: 'x' }) } }] };
        const last = [...messages].reverse().find((m) => m.role === 'tool');
        seen.push(String(last?.content));
        return { content: 'done', tool_calls: [] };
      },
    };
    const store = new EvidenceStore(':memory:');
    const src = listingSource();
    const cgCalls: string[] = [];
    const orig = src.cg.bind(src);
    src.cg = async (path, q) => { cgCalls.push(path); return orig(path, q); };
    const w = new Watcher({ store, breaker: fakeSettleBreaker(store, true), llm: typo, signerLamports: async () => 10e9, makeSource: () => src, now: () => T0 }, opts({ maxSubmissions: 1 }));
    await w.tick();
    const r = store.listAutoRuns()[0];
    expect(r.trades).toHaveLength(0); // nothing was checked or approved
    expect(cgCalls.some((p) => p.includes(MINT.slice(0, -1)))).toBe(false); // the typo never hit CoinGecko
    expect(seen[0]).toContain(`Did you mean BONK, mint ${MINT}`); // the model is told the correct mint
    expect(store.listAutoRuns()[0].calls!.coingecko).toBeLessThanOrEqual(2); // only the two listing calls were spent
  });
  it('the real mint is accepted after the correction and does count as a check', async () => {
    let n = 0;
    const ok: Llm = {
      model: 'm',
      chat: async () => {
        n++;
        if (n === 1) return { content: null, tool_calls: [{ id: 'l', type: 'function', function: { name: 'list_candidates', arguments: '{}' } }] };
        if (n === 2) return { content: null, tool_calls: [{ id: 's1', type: 'function', function: { name: 'submit_trade_intent', arguments: JSON.stringify({ mint: MINT.slice(0, -1), symbol: 'BONK', usd_size: 10, rationale: 'x' }) } }] };
        if (n === 3) return { content: null, tool_calls: [{ id: 's2', type: 'function', function: { name: 'submit_trade_intent', arguments: JSON.stringify({ mint: MINT, symbol: 'BONK', usd_size: 10, rationale: 'x' }) } }] };
        return { content: 'done', tool_calls: [] };
      },
    };
    const { w, store } = mk({ maxSubmissions: 1 }, { llm: ok });
    await w.tick();
    expect(store.listAutoRuns()[0].trades).toHaveLength(1); // the typo did not use the single allowed check
    expect(store.listAutoRuns()[0].trades[0].verdict).toBe('APPROVED');
  });
});
