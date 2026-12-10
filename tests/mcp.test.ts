import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CircuitBreaker } from '../src/engine/service.js';
import { EvidenceStore } from '../src/evidence/store.js';
import { policy } from '../src/policy/policy.js';
import type { Signer } from '../src/signer/signer.js';
import { createMcpServer } from '../src/mcp/server.js';
import { fakeSource, MINT, type FakeOpts } from './helpers.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  delete process.env.PFCB_MCP_ALLOW_EXECUTE;
});

const GOOD: FakeOpts = { impact: (u) => u / 100000 };

async function connect(o: { source?: FakeOpts; allowExecute?: boolean; signer?: Signer | null } = {}) {
  const store = new EvidenceStore(':memory:');
  const breaker = new CircuitBreaker(store, o.signer ?? null);
  const server = createMcpServer({ breaker, sourceFactory: () => fakeSource(o.source ?? GOOD), allowExecute: o.allowExecute });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  return { client, store };
}

const textOf = (r: unknown) => ((r as { content: Array<{ type: string; text: string }> }).content).map((c) => c.text);
const args = { mint: MINT, symbol: 'BONK', usd_size: 500 };

function stubSigner() {
  const settle = vi.fn(async () => ({
    signature: 'S'.repeat(88),
    cluster: 'devnet' as const,
    memo: 'pfcb:v1:x',
    evidence_hash: 'x',
    explorer_url: 'https://explorer.example/tx',
    settlement_kind: 'devnet_demo_transfer' as const,
    notional_usd: 500,
    signer: 'SignerPubkey',
  }));
  return { signer: { settle, publicKey: 'SignerPubkey' } as unknown as Signer, settle };
}

describe('MCP server', () => {
  it('lists the three tools', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['execute_if_approved', 'get_policy', 'preflight_check']);
  });

  it('get_policy returns the policy object', async () => {
    const { client } = await connect();
    const r = await client.callTool({ name: 'get_policy', arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(textOf(r)[1])).toEqual(JSON.parse(JSON.stringify({ policy })));
  });

  it('preflight_check approves a clean trade, stores evidence, text summary first and JSON second', async () => {
    const { client, store } = await connect();
    const r = await client.callTool({ name: 'preflight_check', arguments: args });
    expect(r.isError).toBeFalsy();
    const [text, json] = textOf(r);
    expect(text).toContain('APPROVED');
    const out = JSON.parse(json);
    expect(out.verdict_kind).toBe('APPROVED');
    expect(out.evidence_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(out.evidence_url).toBe(`/api/evidence/${out.evidence_hash}`);
    expect(out.gates.map((g: { gate: string }) => g.gate)).toEqual(['identity', 'holders', 'liquidity', 'price']);
    expect(out.gates[0].explanation).toEqual(expect.any(String));
    expect(out).not.toHaveProperty('settlement');
    expect(store.get(out.evidence_hash)).toBeTruthy();
    expect(r.structuredContent).toMatchObject({ verdict_kind: 'APPROVED' });
  });

  it('preflight_check reports a veto for a spoofed ticker', async () => {
    const { client } = await connect({ source: { ...GOOD, symbol: 'SCAM' } });
    const r = await client.callTool({ name: 'preflight_check', arguments: args });
    expect(r.isError).toBeFalsy();
    const out = JSON.parse(textOf(r)[1]);
    expect(out.verdict_kind).toBe('VETO_TOXIC');
    expect(out.reasons).toContain('SPOOFED_TICKER');
    expect(textOf(r)[0]).toContain('VETO_TOXIC');
  });

  it('preflight_check never settles even when execution is enabled and a signer exists', async () => {
    const { signer, settle } = stubSigner();
    const { client } = await connect({ allowExecute: true, signer });
    const r = await client.callTool({ name: 'preflight_check', arguments: args });
    expect(JSON.parse(textOf(r)[1]).verdict_kind).toBe('APPROVED');
    expect(settle).not.toHaveBeenCalled();
  });

  it('execute_if_approved is disabled by default', async () => {
    const { signer, settle } = stubSigner();
    const { client } = await connect({ signer });
    const r = await client.callTool({ name: 'execute_if_approved', arguments: args });
    expect(r.isError).toBe(true);
    expect(textOf(r).join(' ')).toContain('execution disabled; set PFCB_MCP_ALLOW_EXECUTE=1');
    expect(settle).not.toHaveBeenCalled();
  });

  it('execute_if_approved reads PFCB_MCP_ALLOW_EXECUTE=1 from the environment', async () => {
    process.env.PFCB_MCP_ALLOW_EXECUTE = '1';
    const { signer, settle } = stubSigner();
    const { client } = await connect({ signer });
    const r = await client.callTool({ name: 'execute_if_approved', arguments: args });
    expect(r.isError).toBeFalsy();
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('execute_if_approved with the flag on settles exactly once for APPROVED', async () => {
    const { signer, settle } = stubSigner();
    const { client, store } = await connect({ allowExecute: true, signer });
    const r = await client.callTool({ name: 'execute_if_approved', arguments: args });
    expect(r.isError).toBeFalsy();
    expect(settle).toHaveBeenCalledTimes(1);
    const out = JSON.parse(textOf(r)[1]);
    expect(out.verdict_kind).toBe('APPROVED');
    expect(out.settlement.signature).toBe('S'.repeat(88));
    expect(store.get(out.evidence_hash)?.tx_signature).toBe('S'.repeat(88));
    expect(JSON.stringify(out)).not.toMatch(/secret|keypair|private/i);
  });

  it('execute_if_approved never settles a veto', async () => {
    const { signer, settle } = stubSigner();
    const { client } = await connect({ allowExecute: true, signer, source: { ...GOOD, symbol: 'SCAM' } });
    const r = await client.callTool({ name: 'execute_if_approved', arguments: args });
    expect(JSON.parse(textOf(r)[1]).verdict_kind).toBe('VETO_TOXIC');
    expect(settle).toHaveBeenCalledTimes(0);
  });

  it('rejects a malformed mint and bad sizes without running the engine', async () => {
    const calls: string[] = [];
    const store = new EvidenceStore(':memory:');
    const server = createMcpServer({ breaker: new CircuitBreaker(store, null), sourceFactory: () => (calls.push('factory'), fakeSource()) });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    cleanup.push(async () => {
      await client.close();
      await server.close();
    });
    for (const bad of [{ ...args, mint: 'not-a-mint' }, { ...args, mint: '0OIl' + MINT.slice(4) }, { ...args, usd_size: -5 }, { ...args, usd_size: 0 }, { ...args, symbol: '' }]) {
      for (const name of ['preflight_check', 'execute_if_approved']) {
        const r = await client.callTool({ name, arguments: bad }).catch((e: Error) => ({ isError: true, content: [{ type: 'text', text: e.message }] }));
        expect(r.isError).toBe(true);
      }
    }
    expect(calls).toEqual([]);
  });

  it('turns provider failures into isError results without stack traces', async () => {
    const { client } = await connect({ source: { ...GOOD, failCg: ['/info'] } });
    const r = await client.callTool({ name: 'preflight_check', arguments: args });
    // The engine fails closed: either an error result or a non-APPROVED verdict, never a thrown stack.
    const joined = textOf(r).join('\n');
    expect(joined).not.toMatch(/\n\s+at .*\(/);
    if (!r.isError) expect(JSON.parse(textOf(r)[1]).verdict_kind).not.toBe('APPROVED');
  });
});
