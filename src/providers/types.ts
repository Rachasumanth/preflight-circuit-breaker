import type { JupiterQuoteRecord, Mode, RecordedCall } from '../core/types.js';

/** Everything the engine needs from the outside world. Live and replay both implement it. */
export interface EvidenceSource {
  readonly mode: Mode;
  readonly capturedAtUtc?: string;
  /** CoinGecko GET. Path is relative to the API base, e.g. "/onchain/networks/solana/tokens/<mint>/info". */
  cg(path: string, query?: Record<string, string>): Promise<RecordedCall>;
  /** Jupiter quote: USDC -> mint for `usd` dollars. Must not throw for "no route"; return error in record. */
  quote(mint: string, usd: number): Promise<JupiterQuoteRecord>;
  /** Owner program of each address on Solana mainnet (null = account does not exist, i.e. plain wallet). */
  accountOwners(addresses: string[]): Promise<Record<string, string | null>>;
}

export class NoRecordedData extends Error {
  constructor(public key: string) {
    super(`no recorded data for ${key}`);
  }
}
