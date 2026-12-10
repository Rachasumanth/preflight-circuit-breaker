// Regressions for defects found in the post-build audit. Each of these passed the original 60 tests.
import { Keypair } from '@solana/web3.js';
import { config } from '../src/core/config.js';
import { describe, expect, it } from 'vitest';
import { CircuitBreaker } from '../src/engine/service.js';
import { preflight } from '../src/engine/preflight.js';
import { EvidenceStore } from '../src/evidence/store.js';
import { buildServer } from '../src/server/server.js';
import { assertSignable, SigningRefused } from '../src/signer/signer.js';
import { fakeSource, MINT } from './helpers.js';

const intent = { mint: MINT, claimed_symbol: 'BONK', usd_size: 100 };
const approvedLive = () => preflight(intent, fakeSource({ impact: (u) => u / 100000 }));

describe('audit: replayed evidence must never be signable', () => {
  it('refuses an APPROVED verdict whose evidence was not fetched live', async () => {
    const src = { ...fakeSource({ impact: (u) => u / 100000 }), mode: 'replay' as const, capturedAtUtc: new Date(Date.now() - 30 * 60_000).toISOString() };
    const r = await preflight(intent, src);
    expect(r.approved).toBe(true); // the engine can legitimately approve replayed evidence
    expect(() => assertSignable(r)).toThrow(SigningRefused);
    expect(() => assertSignable(r)).toThrow(/only live evidence/);
  });
  it('still signs live evidence', async () => {
    const r = await approvedLive();
    expect(() => assertSignable(r)).not.toThrow();
  });
});

describe('audit: anonymous callers cannot trigger signing', () => {
  const body = { mint: MINT, symbol: 'BONK', usd_size: 100, settle: true };
  async function setup() {
    const store = new EvidenceStore(':memory:');
    const calls: string[] = [];
    const signer = {
      publicKey: 'x',
      keypair: { publicKey: Keypair.generate().publicKey },
      connection: () => ({ getBalance: async () => 0 }),
      settle: async () => {
        calls.push('settle');
        throw new Error('stub: signing reached');
      },
    };
    const breaker = new CircuitBreaker(store, signer as never);
    const server = await buildServer({ store, breaker, llmEnabled: false, liveSource: () => fakeSource({ impact: (u) => u / 100000 }) });
    return { server, calls };
  }
  it('settle:true without the admin header never reaches the signer', async () => {
    const { server, calls } = await setup();
    const res = await server.inject({ method: 'POST', url: '/api/preflight', payload: body });
    expect(res.json().verdict_kind).toBe('APPROVED');
    expect(calls).toEqual([]);
  });
  it('is also ignored when the wrong token is sent, or no token is configured', async () => {
    const { server, calls } = await setup();
    await server.inject({ method: 'POST', url: '/api/preflight', payload: body, headers: { 'x-pfcb-admin': 'guess' } });
    expect(calls).toEqual([]);
  });
  it('reaches the signer only with the configured admin token', async () => {
    const { server, calls } = await setup();
    config.adminToken = 'secret-for-test';
    try {
      await server.inject({ method: 'POST', url: '/api/preflight', payload: body, headers: { 'x-pfcb-admin': 'secret-for-test' } });
    } finally {
      config.adminToken = '';
    }
    expect(calls).toEqual(['settle']);
  });
});

describe('audit: per-IP limits cannot be dodged with a forged cf-connecting-ip header', () => {
  async function hammer(trustProxy: boolean, header: (i: number) => Record<string, string>) {
    const prev = config.trustProxy;
    config.trustProxy = trustProxy;
    try {
      const server = await buildServer({ store: new EvidenceStore(':memory:'), breaker: new CircuitBreaker(new EvidenceStore(':memory:'), null), llmEnabled: false });
      const codes: number[] = [];
      for (let i = 0; i < 26; i++) {
        const r = await server.inject({ method: 'POST', url: '/api/preflight', payload: {}, remoteAddress: '203.0.113.7', headers: header(i) });
        codes.push(r.statusCode);
      }
      return codes;
    } finally {
      config.trustProxy = prev;
    }
  }
  it('ignores cf-connecting-ip entirely (behind Caddy it is attacker-controlled)', async () => {
    // Client forges a different cf-connecting-ip AND prepends a fake XFF entry; the proxy appends the real address.
    const codes = await hammer(true, (i) => ({ 'cf-connecting-ip': `10.9.8.${i}`, 'x-forwarded-for': `10.0.0.${i}, 198.51.100.9` }));
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(5);
  });
  it('without a trusted proxy, forged forwarding headers are ignored too', async () => {
    const codes = await hammer(false, (i) => ({ 'cf-connecting-ip': `10.9.8.${i}`, 'x-forwarded-for': `10.7.7.${i}` }));
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(5);
  });
  it('different real client addresses are limited separately', async () => {
    const server = await buildServer({ store: new EvidenceStore(':memory:'), breaker: new CircuitBreaker(new EvidenceStore(':memory:'), null), llmEnabled: false });
    for (let i = 0; i < 25; i++) await server.inject({ method: 'POST', url: '/api/preflight', payload: {}, remoteAddress: '203.0.113.7' });
    const other = await server.inject({ method: 'POST', url: '/api/preflight', payload: {}, remoteAddress: '203.0.113.8' });
    expect(other.statusCode).toBe(400);
  });
});
