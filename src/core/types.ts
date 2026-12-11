// Shared contracts for the whole system.

export type Mode = 'live' | 'replay';

export interface TradeIntent {
  /** SPL mint the agent wants to BUY with USDC. */
  mint: string;
  /** Ticker the agent believes it is buying. Checked against CoinGecko. */
  claimed_symbol: string;
  /** Order size in USD (USDC in). */
  usd_size: number;
  /** Optional CoinGecko RWA id when the token is a tokenized stock (e.g. "tesla"). */
  rwa_id?: string;
  /** Free-text rationale from the agent. Never used by policy. */
  rationale?: string;
}

export type VerdictKind = 'APPROVED' | 'REFUSED_OVERSIZE' | 'VETO_TOXIC' | 'REFUSED_UNVERIFIABLE';

export type ReasonCode =
  | 'SPOOFED_TICKER'
  | 'SYMBOL_COLLISION'
  | 'HONEYPOT_FLAG'
  | 'TOP_HOLDER_CONCENTRATION'
  | 'GHOST_TVL'
  | 'PRICE_DEVIATION'
  | 'OVERSIZE_EXCEEDS_2PCT_CEILING'
  | 'NO_ROUTE'
  | 'PROVIDER_ERROR'
  | 'STALE_DATA'
  | 'STALE_REFERENCE'
  | 'INSUFFICIENT_REFERENCE'
  /** Informational only: the price reference is not independent of the pool being traded. Never a veto. */
  | 'UNVERIFIABLE_REFERENCE'
  /** No Jupiter route sells the token back to USDC: you could buy it but not leave. */
  | 'NO_EXIT_ROUTE'
  | 'EXIT_LOSS_TOO_HIGH'
  /** CoinGecko lists huge TVL but almost no trading, so the advertised liquidity is not live. */
  | 'DORMANT_POOL'
  /** Mint or freeze authority is live on a token with no CoinGecko listing. */
  | 'LIVE_AUTHORITY'
  /** Informational: live authority on a CoinGecko-listed token (tokenized stocks, bridged and LP tokens). */
  | 'ISSUER_AUTHORITY'
  | 'AUTHORITY_UNKNOWN'
  /** Informational: the authority was read from the mint account on Solana because CoinGecko did not report it. */
  | 'AUTHORITY_FROM_CHAIN'
  | 'HONEYPOT_UNKNOWN'
  | 'JUPITER_IMPACT_ABOVE_CEILING'
  /** Informational: a capture taken before the exit check existed has no sell quote. */
  | 'EXIT_NOT_RECORDED'
  /** Informational: concentrated holders on an established, CoinGecko-listed coin (probably an exchange, treasury or reserve). Never on long-tail tokens. */
  | 'LISTED_CONCENTRATION';

export interface GateResult {
  gate: 'identity' | 'holders' | 'liquidity' | 'price';
  status: 'pass' | 'veto' | 'refuse' | 'unverifiable';
  reasons: ReasonCode[];
  /** Raw numbers behind the decision so the UI can render the proof. */
  metrics: Record<string, number | string | boolean | null | Array<unknown>>;
  explanation: string;
  /** 'weak' marks a pass that rests on evidence which is not independent. Shown in the UI, never a veto. */
  evidence?: 'strong' | 'weak';
  /** Informational flags that do not change the status (for example a live issuer authority). */
  caveats?: ReasonCode[];
}

export interface Verdict {
  kind: VerdictKind;
  reasons: ReasonCode[];
  /** Present on refusals where a safe size could be computed. */
  safe_max_usd_size: number | null;
  /** Informational flags on an otherwise passing verdict (for example UNVERIFIABLE_REFERENCE). */
  caveats: ReasonCode[];
  gates: GateResult[];
  /** Human-readable one-liner. */
  summary: string;
  data_source: { mode: Mode; captured_at_utc?: string };
}

export interface RecordedCall {
  /** Redacted URL (no API keys). */
  url: string;
  fetched_at: string;
  status: number;
  body: unknown;
}

export interface JupiterQuoteRecord {
  usd_in: number;
  fetched_at: string;
  quote: unknown | null;
  error?: string;
}

/** Jupiter quote for SELLING the tokens a buy would receive back to USDC. Proves there is a way out. */
export interface ExitQuoteRecord {
  /** Raw token amount sold (taken from the stored buy quote at `buy_usd`). */
  token_amount_raw: string;
  buy_usd: number;
  fetched_at: string;
  quote: unknown | null;
  /** True when Jupiter answered that no route exists (as opposed to a transient error). */
  no_route: boolean;
  error?: string;
}

/** Results of the Solana RPC calls that decide which top holders are excluded. Stored so the holder gate can be recomputed. */
export interface RpcEvidence {
  fetched_at: string;
  /** holder address -> owner program (null = account does not exist) */
  owners: Record<string, string | null>;
  /** The mint account read from chain. Present only when CoinGecko did not report the mint or freeze authority. */
  mint_account?: MintAccountEvidence;
}

/** What a Solana RPC `getAccountInfo` (jsonParsed) says about a mint. Trusted only when `parsed` is true. */
export interface MintAccountEvidence {
  fetched_at: string;
  /** Owning program (Token or Token-2022), or null if the account does not exist. */
  owner: string | null;
  /** True only when the account parsed as an SPL mint. A wallet, a missing account or an RPC error is not "no authority". */
  parsed: boolean;
  mint_authority: string | null;
  freeze_authority: string | null;
  /** Token-2022 extension names (for example permanentDelegate). Shown, not scored. */
  extensions: string[];
  error?: string;
}

export interface EvidenceBundle {
  policy_version: string;
  timestamp_utc: string;
  coingecko_payloads: Record<string, RecordedCall>;
  jupiter_quotes: JupiterQuoteRecord[];
  /** Present from policy v1.1. */
  jupiter_exit_quote?: ExitQuoteRecord | null;
  /** Present from policy v1.1. */
  solana_rpc?: RpcEvidence;
  agent_intent: TradeIntent;
  verdict: Verdict;
  final_order_size: number;
}

export interface Candidate {
  mint: string;
  symbol: string;
  name: string;
  rwa_id?: string;
  tvl_usd: number | null;
  price_usd: number | null;
  volume_24h_usd: number | null;
  note?: string;
}
