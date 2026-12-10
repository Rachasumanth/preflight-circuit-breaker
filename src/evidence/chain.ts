import { config, MEMO_PROGRAM_ID } from '../core/config.js';

export type Cluster = 'devnet' | 'mainnet';
export const rpcFor = (c: Cluster) => (c === 'devnet' ? config.devnetRpc : config.mainnetRpc);
export const explorerTx = (sig: string, c: Cluster) => `https://explorer.solana.com/tx/${sig}${c === 'devnet' ? '?cluster=devnet' : ''}`;

/** Server-side proxy to read a transaction's Memo, so the RPC key never reaches the browser. */
export async function fetchMemo(signature: string, cluster: Cluster, rpcUrl?: string) {
  const res = await fetch(rpcUrl ?? rpcFor(cluster), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }] }),
    signal: AbortSignal.timeout(15_000),
  });
  const j = (await res.json()) as { result?: any; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  if (!j.result) return { found: false as const };
  const tx = j.result;
  const instrs = [...(tx.transaction?.message?.instructions ?? [])];
  const memos: string[] = [];
  for (const ix of instrs) {
    if (ix.programId === MEMO_PROGRAM_ID || ix.program === 'spl-memo') memos.push(typeof ix.parsed === 'string' ? ix.parsed : String(ix.parsed));
  }
  const programs = instrs.map((ix: any) => ix.program ?? ix.programId);
  return {
    found: true as const,
    memos,
    slot: tx.slot as number,
    block_time: tx.blockTime as number | null,
    err: tx.meta?.err ?? null,
    programs,
    signer: tx.transaction?.message?.accountKeys?.[0]?.pubkey as string | undefined,
  };
}
