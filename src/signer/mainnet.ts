/**
 * Mainnet settlement path: the Jupiter swap that was quoted in the evidence bundle, plus the
 * evidence-hash Memo, in ONE v0 transaction. Built from the exact quote stored in the bundle.
 */
import { AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction, type Connection } from '@solana/web3.js';
import { config } from '../core/config.js';
import type { EvidenceBundle } from '../core/types.js';
import { memoInstruction } from './memo.js';

interface JupIx {
  programId: string;
  accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
  data: string;
}
export interface SwapInstructionsResponse {
  computeBudgetInstructions?: JupIx[];
  setupInstructions?: JupIx[];
  swapInstruction: JupIx;
  cleanupInstruction?: JupIx | null;
  addressLookupTableAddresses?: string[];
}

export const toIx = (i: JupIx) =>
  new TransactionInstruction({
    programId: new PublicKey(i.programId),
    keys: i.accounts.map((a) => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })),
    data: Buffer.from(i.data, 'base64'),
  });

/** Order: compute budget, setup, MEMO, swap, cleanup. Memo shares the swap's atomicity. */
export function assembleInstructions(resp: SwapInstructionsResponse, memoIx: TransactionInstruction): TransactionInstruction[] {
  return [
    ...(resp.computeBudgetInstructions ?? []).map(toIx),
    ...(resp.setupInstructions ?? []).map(toIx),
    memoIx,
    toIx(resp.swapInstruction),
    ...(resp.cleanupInstruction ? [toIx(resp.cleanupInstruction)] : []),
  ];
}

export async function loadLookupTables(conn: Connection, addrs: string[]): Promise<AddressLookupTableAccount[]> {
  const out: AddressLookupTableAccount[] = [];
  for (const a of addrs) {
    const r = await conn.getAddressLookupTable(new PublicKey(a));
    if (r.value) out.push(r.value);
  }
  return out;
}

export async function fetchSwapInstructions(quote: unknown, user: PublicKey): Promise<SwapInstructionsResponse> {
  const res = await fetch(`${config.jupiterBase}/swap-instructions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ quoteResponse: quote, userPublicKey: user.toBase58(), wrapAndUnwrapSol: false, dynamicComputeUnitLimit: true }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json()) as SwapInstructionsResponse & { error?: string };
  if (!res.ok || body.error) throw new Error(`jupiter swap-instructions failed: ${res.status} ${body.error ?? ''}`);
  return body;
}

export async function buildMainnetSwapTx(bundle: EvidenceBundle, memo: string, user: PublicKey, conn: Connection): Promise<VersionedTransaction> {
  const rec = bundle.jupiter_quotes.find((q) => q.usd_in === bundle.final_order_size && q.quote);
  if (!rec) throw new Error('no stored Jupiter quote at the approved order size; refusing to build');
  const resp = await fetchSwapInstructions(rec.quote, user);
  const lookups = await loadLookupTables(conn, resp.addressLookupTableAddresses ?? []);
  const { blockhash } = await conn.getLatestBlockhash('confirmed');
  const msg = new TransactionMessage({ payerKey: user, recentBlockhash: blockhash, instructions: assembleInstructions(resp, memoInstruction(memo, user)) }).compileToV0Message(lookups);
  return new VersionedTransaction(msg);
}

export { ComputeBudgetProgram };
