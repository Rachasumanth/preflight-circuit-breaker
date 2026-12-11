import type { ExitQuoteRecord, JupiterQuoteRecord, MintAccountEvidence, Mode, RecordedCall } from '../core/types.js';

/** Everything the engine needs from the outside world. Live and replay both implement it. */
export interface EvidenceSource {
  readonly mode: Mode;
  readonly capturedAtUtc?: string;
  /** False for a capture taken before the exit check existed. Undefined for live sources. */
  readonly exitRecorded?: boolean;
  /** CoinGecko GET. Path is relative to the API base, e.g. "/onchain/networks/solana/tokens/<mint>/info". */
  cg(path: string, query?: Record<string, string>): Promise<RecordedCall>;
  /** Jupiter quote: USDC -> mint for `usd` dollars. Must not throw for "no route"; return error in record. */
  quote(mint: string, usd: number): Promise<JupiterQuoteRecord>;
  /** Jupiter quote selling `rawAmount` of the token back to USDC. Must not throw for "no route"; set `no_route`. */
  exitQuote(mint: string, rawAmount: string, buyUsd: number): Promise<ExitQuoteRecord>;
  /** Reads the mint account from Solana (getAccountInfo, jsonParsed). Never throws for a bad account; set `parsed` false. */
  mintAccount(mint: string): Promise<MintAccountEvidence>;
  /** Owner program of each address on Solana mainnet (null = account does not exist, i.e. plain wallet). */
  accountOwners(addresses: string[]): Promise<Record<string, string | null>>;
}

export class NoRecordedData extends Error {
  constructor(public key: string) {
    super(`no recorded data for ${key}`);
  }
}
