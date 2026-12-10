/**
 * The key-holding signing gate. This is the ONLY module that reads the private key.
 * The agent never imports it. It will sign only a transaction built from an APPROVED
 * verdict that was issued by this process's engine, whose evidence is already stored,
 * and whose Memo carries that evidence's SHA-256.
 */
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
  AddressLookupTableAccount,
} from '@solana/web3.js';
import { config } from '../core/config.js';
import type { EvidenceBundle } from '../core/types.js';
import { explorerTx, rpcFor, type Cluster } from '../evidence/chain.js';
import { hashBundle } from '../evidence/store.js';
import { isEngineIssued } from '../engine/issued.js';
import type { PreflightResult } from '../engine/preflight.js';
import { loadKeypair } from './keys.js';
import { memoInstruction } from './memo.js';

export class SigningRefused extends Error {}

/** Pure check of every precondition. Exported for tests. */
export function assertSignable(result: PreflightResult, nowMs = Date.now(), maxAgeMs = 90_000) {
  if (!isEngineIssued(result)) throw new SigningRefused('verdict was not issued by the circuit-breaker engine');
  const b = result.bundle;
  if (!result.approved || b.verdict.kind !== 'APPROVED') throw new SigningRefused(`verdict is ${b.verdict.kind}, not APPROVED`);
  // Replayed snapshots are for demonstration. Only evidence fetched live may move funds, however fresh its bundle timestamp looks.
  if (b.verdict.data_source.mode !== 'live') throw new SigningRefused(`evidence mode is ${b.verdict.data_source.mode}; only live evidence can be signed`);
  if (!(b.final_order_size > 0) || b.final_order_size !== b.agent_intent.usd_size) throw new SigningRefused('final_order_size does not match approved intent');
  if (b.verdict.gates.some((g) => g.status !== 'pass')) throw new SigningRefused('not every gate passed');
  const age = nowMs - Date.parse(b.timestamp_utc);
  if (!(age >= -5_000 && age <= maxAgeMs)) throw new SigningRefused(`evidence is ${Math.round(age / 1000)}s old (limit ${maxAgeMs / 1000}s)`);
}

export interface Settlement {
  signature: string;
  cluster: Cluster;
  memo: string;
  evidence_hash: string;
  explorer_url: string;
  /** Plain-language description of what settled, so the UI never overstates it. */
  settlement_kind: 'devnet_demo_transfer' | 'mainnet_jupiter_swap';
  notional_usd: number;
  signer: string;
}

export class Signer {
  readonly keypair: Keypair;
  readonly vault: PublicKey;
  constructor(
    private cluster: Cluster = config.cluster,
    keypair?: Keypair,
    vault?: PublicKey,
    private connectionOverride?: Connection,
  ) {
    this.keypair = keypair ?? loadKeypair(config.signerPath);
    this.vault = vault ?? loadKeypair(config.vaultPath).publicKey;
  }

  get publicKey() {
    return this.keypair.publicKey.toBase58();
  }

  connection() {
    return this.connectionOverride ?? new Connection(rpcFor(this.cluster), 'confirmed');
  }

  /** Devnet settlement: Memo + a transfer of `usd * lamportsPerUsd` lamports to the settlement vault, atomically. */
  buildDevnetTx(bundle: EvidenceBundle, memo: string, minLamports = 1): Transaction {
    const lamports = Math.max(minLamports, Math.round(bundle.final_order_size * config.lamportsPerUsd));
    return new Transaction().add(
      memoInstruction(memo, this.keypair.publicKey),
      SystemProgram.transfer({ fromPubkey: this.keypair.publicKey, toPubkey: this.vault, lamports }),
    );
  }

  async settle(result: PreflightResult): Promise<Settlement> {
    assertSignable(result);
    const { hash, memo } = hashBundle(result.bundle);
    const conn = this.connection();
    let signature: string;
    if (this.cluster === 'devnet') {
      // A brand-new vault must end up rent-exempt, so the first settlement tops it up.
      const [vaultBal, rentMin] = await Promise.all([conn.getBalance(this.vault), conn.getMinimumBalanceForRentExemption(0)]);
      const tx = this.buildDevnetTx(result.bundle, memo, Math.max(1, rentMin - vaultBal));
      const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
      tx.recentBlockhash = blockhash;
      tx.feePayer = this.keypair.publicKey;
      tx.sign(this.keypair);
      const sim = await conn.simulateTransaction(tx);
      if (sim.value.err) throw new SigningRefused(`simulation failed: ${JSON.stringify(sim.value.err)}`);
      signature = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
      const conf = await conn.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, 'confirmed');
      if (conf.value.err) throw new SigningRefused(`transaction failed: ${JSON.stringify(conf.value.err)}`);
    } else {
      const { buildMainnetSwapTx } = await import('./mainnet.js');
      const vtx = await buildMainnetSwapTx(result.bundle, memo, this.keypair.publicKey, conn);
      vtx.sign([this.keypair]);
      const sim = await conn.simulateTransaction(vtx, { sigVerify: false });
      if (sim.value.err) throw new SigningRefused(`simulation failed: ${JSON.stringify(sim.value.err)}`);
      const bh = await conn.getLatestBlockhash('confirmed');
      signature = await conn.sendRawTransaction(vtx.serialize(), { skipPreflight: true });
      const conf = await conn.confirmTransaction({ signature, ...bh }, 'confirmed');
      if (conf.value.err) throw new SigningRefused(`transaction failed: ${JSON.stringify(conf.value.err)}`);
    }
    return {
      signature,
      cluster: this.cluster,
      memo,
      evidence_hash: hash,
      explorer_url: explorerTx(signature, this.cluster),
      settlement_kind: this.cluster === 'devnet' ? 'devnet_demo_transfer' : 'mainnet_jupiter_swap',
      notional_usd: result.bundle.final_order_size,
      signer: this.publicKey,
    };
  }
}

export { ComputeBudgetProgram, TransactionMessage, VersionedTransaction, AddressLookupTableAccount };
