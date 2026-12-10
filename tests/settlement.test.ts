import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { config } from '../src/core/config.js';
import { fetchMemo } from '../src/evidence/chain.js';
import { hashBundle } from '../src/evidence/store.js';
import { preflight, type PreflightResult } from '../src/engine/preflight.js';
import { Signer, SigningRefused, assertSignable } from '../src/signer/signer.js';
import { assembleInstructions } from '../src/signer/mainnet.js';
import { memoInstruction } from '../src/signer/memo.js';
import { fakeSource, MINT } from './helpers.js';

const LOCAL = process.env.LOCAL_VALIDATOR_URL ?? 'http://127.0.0.1:8899';
const intent = (usd: number) => ({ mint: MINT, claimed_symbol: 'BONK', usd_size: usd });

async function validatorUp() {
  try {
    const r = await fetch(LOCAL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }), signal: AbortSignal.timeout(1500) });
    return (await r.json()).result === 'ok';
  } catch {
    return false;
  }
}
const up = await validatorUp();

describe('signing boundary (pure checks)', () => {
  it('refuses to sign anything that is not an engine-issued APPROVED verdict', async () => {
    const refused = await preflight(intent(100), fakeSource({ symbol: 'SCAM' }));
    expect(() => assertSignable(refused)).toThrow(SigningRefused);
    const approved = await preflight(intent(100), fakeSource({ impact: (u) => u / 100000 }));
    expect(() => assertSignable(approved)).not.toThrow();
    // forged object with the same shape was never issued by the engine
    const forged: PreflightResult = structuredClone(approved);
    expect(() => assertSignable(forged)).toThrow(/not issued/);
    // tampered after issuance: verdict flipped
    const tampered = await preflight(intent(100), fakeSource({ symbol: 'SCAM' }));
    tampered.approved = true;
    tampered.bundle.verdict.kind = 'APPROVED';
    expect(() => assertSignable(tampered)).toThrow(SigningRefused);
    tampered.bundle.final_order_size = tampered.bundle.agent_intent.usd_size;
    expect(() => assertSignable(tampered)).toThrow(/not every gate passed/);
    // stale evidence
    expect(() => assertSignable(approved, Date.now() + 10 * 60_000)).toThrow(/old/);
  });

  it('mainnet assembly puts the Memo inside the same transaction, before the swap', () => {
    const user = Keypair.generate().publicKey;
    const ix = (id: string) => ({ programId: id, accounts: [{ pubkey: user.toBase58(), isSigner: false, isWritable: true }], data: Buffer.from([1]).toString('base64') });
    const swap = Keypair.generate().publicKey.toBase58();
    const out = assembleInstructions({ swapInstruction: ix(swap), setupInstructions: [ix(Keypair.generate().publicKey.toBase58())], cleanupInstruction: null }, memoInstruction('pfcb:v1:abc', user));
    expect(out.map((i) => i.programId.toBase58())).toContain('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
    const m = out.findIndex((i) => i.programId.toBase58().startsWith('MemoSq4'));
    const s = out.findIndex((i) => i.programId.toBase58() === swap);
    expect(m).toBeLessThan(s);
  });
});

describe.skipIf(!up)('settlement on a real Solana validator (local)', () => {
  it('signs and lands an approved trade: Memo carries the evidence hash, in the same tx as the transfer', async () => {
    const conn = new Connection(LOCAL, 'confirmed');
    const kp = Keypair.generate();
    const vault = Keypair.generate().publicKey;
    const sig0 = await conn.requestAirdrop(kp.publicKey, 2 * LAMPORTS_PER_SOL);
    await conn.confirmTransaction(sig0, 'confirmed');
    const signer = new Signer('devnet', kp, vault, conn);

    const result = await preflight(intent(250), fakeSource({ impact: (u) => u / 100000 }));
    expect(result.approved).toBe(true);
    const { hash, memo } = hashBundle(result.bundle);
    const s = await signer.settle(result);
    expect(s.memo).toBe(memo);
    expect(s.evidence_hash).toBe(hash);

    const onchain = await fetchMemo(s.signature, 'devnet', LOCAL);
    expect(onchain.found).toBe(true);
    if (onchain.found) {
      expect(onchain.memos).toEqual([memo]);
      expect(onchain.programs).toEqual(['spl-memo', 'system']);
      expect(onchain.err).toBeNull();
    }
    const vaultBal = await conn.getBalance(new PublicKey(vault));
    expect(vaultBal).toBe(await conn.getMinimumBalanceForRentExemption(0)); // first settlement tops the new vault up to rent-exempt
    const second = await signer.settle(await preflight(intent(250), fakeSource({ impact: (u) => u / 100000 })));
    expect(second.signature).not.toBe(s.signature);
    expect(await conn.getBalance(new PublicKey(vault))).toBe(vaultBal + 250 * config.lamportsPerUsd);
  });

  it('never lands a transaction for a vetoed verdict', async () => {
    const conn = new Connection(LOCAL, 'confirmed');
    const kp = Keypair.generate();
    const sig0 = await conn.requestAirdrop(kp.publicKey, LAMPORTS_PER_SOL);
    await conn.confirmTransaction(sig0, 'confirmed');
    const before = await conn.getBalance(kp.publicKey);
    const signer = new Signer('devnet', kp, Keypair.generate().publicKey, conn);
    const vetoed = await preflight(intent(100), fakeSource({ symbol: 'SCAM' }));
    await expect(signer.settle(vetoed)).rejects.toThrow(SigningRefused);
    expect(await conn.getBalance(kp.publicKey)).toBe(before);
  });
});
