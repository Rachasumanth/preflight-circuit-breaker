import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CircuitBreaker } from '../src/engine/service.js';
import { preflight } from '../src/engine/preflight.js';
import { EvidenceStore, hashBundle } from '../src/evidence/store.js';
import { buildServer } from '../src/server/server.js';
import { sha256Hex, canonicalize } from '../shared/canonical.js';
import { fakeSource } from './helpers.js';

async function app() {
  const store = new EvidenceStore(':memory:');
  const breaker = new CircuitBreaker(store, null);
  const server = await buildServer({ store, breaker, llmEnabled: false });
  return { server, store, breaker };
}

describe('HTTP API', () => {
  it('health and policy', async () => {
    const { server } = await app();
    const h = (await server.inject('/api/health')).json();
    expect(h.ok).toBe(true);
    expect(h.policy_version).toBe('pfcb-policy-v1.1');
    expect((await server.inject('/api/policy')).json().policy.impact_ceiling_pct).toBe(2);
  });

  it('serves evidence by hash and by tx, and its hash re-verifies in the browser algorithm', async () => {
    const { server, store } = await app();
    const r = await preflight({ mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', claimed_symbol: 'BONK', usd_size: 500 }, fakeSource({ impact: (u) => u / 100000 }));
    const { hash } = store.put(r.bundle);
    store.linkTx(hash, '5'.repeat(88), 'devnet');
    const byHash = (await server.inject(`/api/evidence/${hash}`)).json();
    expect(byHash.memo).toBe(`pfcb:v1:${hash}`);
    expect(await sha256Hex(canonicalize(byHash.bundle))).toBe(hash); // the exact computation the UI button performs
    expect(hashBundle(byHash.bundle).hash).toBe(hash);
    const byTx = (await server.inject(`/api/evidence/${'5'.repeat(88)}`)).json();
    expect(byTx.hash).toBe(hash);
    expect((await server.inject('/api/evidence/' + 'a'.repeat(64))).statusCode).toBe(404);
    expect((await server.inject('/api/evidence/not-a-hash')).statusCode).toBe(404);
  });

  it('validates /api/preflight input at the trust boundary', async () => {
    const { server } = await app();
    for (const body of [{}, { mint: 'x', symbol: 'A', usd_size: 5 }, { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', symbol: 'A', usd_size: -1 }, { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', symbol: 'A', usd_size: 5, rwa_id: '../etc' }]) {
      const res = await server.inject({ method: 'POST', url: '/api/preflight', payload: body });
      expect(res.statusCode).toBe(400);
    }
  });

  it('rate-limits /api/preflight per IP', async () => {
    const { server } = await app();
    const codes: number[] = [];
    for (let i = 0; i < 25; i++) codes.push((await server.inject({ method: 'POST', url: '/api/preflight', payload: {} })).statusCode);
    expect(codes.slice(0, 20).every((c) => c === 400)).toBe(true);
    expect(codes.slice(20).every((c) => c === 429)).toBe(true);
  });

  it('never exposes secrets in any response', async () => {
    const { server } = await app();
    for (const url of ['/api/health', '/api/policy', '/api/scenarios']) {
      const body = (await server.inject(url)).body;
      expect(body).not.toMatch(/CG-[A-Za-z0-9]{10,}|gsk_[A-Za-z0-9]{10,}|api-key=/);
    }
  });

  it('sets security headers and serves the UI', async () => {
    const { server } = await app();
    const r = await server.inject('/');
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-security-policy']).toContain("script-src 'self'");
    expect((await server.inject('/shared/canonical.js')).statusCode).toBe(200);
  });
});

describe('arena (offline, captured replay, scripted planner)', () => {
  const have = readdirSync(new URL('../fixtures/captured', import.meta.url)).filter((f) => f.endsWith('.json'));
  it.skipIf(!have.length)('runs a replay scenario end to end and streams events', async () => {
    const { server } = await app();
    const sc = (await server.inject('/api/scenarios')).json().replay[0];
    const res = await server.inject({ method: 'POST', url: '/api/arena/run', payload: { mode: 'replay', scenario: sc.id, planner: 'scripted' } });
    expect(res.statusCode).toBe(200);
    const { run_id } = res.json();
    await new Promise((r) => setTimeout(r, 1500));
    const stream = await server.inject(`/api/arena/stream/${run_id}`);
    const events = stream.body.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
    expect(events.map((e) => e.type)).toContain('verdict');
    expect(events.at(-1).type).toBe('stream_end');
    const v = events.find((e) => e.type === 'verdict');
    expect(v.outcome.data_source.mode).toBe('replay');
    expect(v.outcome.data_source.captured_at_utc).toBe(sc.captured_at_utc);
  });
});
