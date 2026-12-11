import { describe, expect, it } from 'vitest';
import { preflight } from '../src/engine/preflight.js';
import { recomputeHolderGate } from '../src/engine/recompute.js';
import { hashBundle } from '../src/evidence/store.js';
import { Keypair } from '@solana/web3.js';
import { fakeSource, MINT } from './helpers.js';

describe('the holder gate is recomputable from the evidence bundle alone', () => {
  it('stores the RPC owner map and reproduces the stored gate result exactly', async () => {
    const r = await preflight({ mint: MINT, claimed_symbol: 'BONK', usd_size: 100 }, fakeSource({ impact: (u) => u / 100000 }));
    expect(r.bundle.solana_rpc?.owners).toBeTruthy();
    expect(Object.keys(r.bundle.solana_rpc!.owners).length).toBeGreaterThan(0);
    const stored = r.bundle.verdict.gates.find((g) => g.gate === 'holders')!;
    const again = recomputeHolderGate(JSON.parse(JSON.stringify(r.bundle)));
    expect(again.status).toBe(stored.status);
    expect(again.metrics).toEqual(stored.metrics);
    expect(again.explanation).toBe(stored.explanation);
  });
  it('the owner map is covered by the hash: changing one owner changes the evidence hash', async () => {
    const r = await preflight({ mint: MINT, claimed_symbol: 'BONK', usd_size: 100 }, fakeSource({ impact: (u) => u / 100000 }));
    const before = hashBundle(r.bundle).hash;
    const tampered = JSON.parse(JSON.stringify(r.bundle));
    const k = Object.keys(tampered.solana_rpc.owners)[0];
    tampered.solana_rpc.owners[k] = 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu';
    expect(hashBundle(tampered).hash).not.toBe(before);
  });
  it('a tampered owner map flips the recomputed result, so the stored verdict can be checked against it', async () => {
    const whale = Keypair.generate().publicKey.toBase58();
    const holders = [{ rank: 1, address: whale, label: null, percentage: '60' }, ...Array.from({ length: 6 }, (_, i) => ({ rank: i + 2, address: Keypair.generate().publicKey.toBase58(), label: null, percentage: '1' }))];
    const r = await preflight({ mint: MINT, claimed_symbol: 'BONK', usd_size: 100 }, fakeSource({ impact: (u) => u / 100000, holders }));
    expect(r.verdict.gates.find((g) => g.gate === 'holders')!.status).toBe('veto');
    const forged = JSON.parse(JSON.stringify(r.bundle));
    forged.solana_rpc.owners[whale] = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo'; // claim the whale is a Meteora pool
    expect(recomputeHolderGate(forged).status).toBe('pass');
    expect(hashBundle(forged).hash).not.toBe(hashBundle(r.bundle).hash); // but the forgery no longer matches the on-chain hash
  });
});
