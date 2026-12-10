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
  | 'UNVERIFIABLE_REFERENCE';

export interface GateResult {
  gate: 'identity' | 'holders' | 'liquidity' | 'price';
  status: 'pass' | 'veto' | 'refuse' | 'unverifiable';
  reasons: ReasonCode[];
  /** Raw numbers behind the decision so the UI can render the proof. */
  metrics: Record<string, number | string | boolean | null | Array<unknown>>;
  explanation: string;
  /** 'weak' marks a pass that rests on evidence which is not independent. Shown in the UI, never a veto. */
  evidence?: 'strong' | 'weak';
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

export interface EvidenceBundle {
  policy_version: string;
  timestamp_utc: string;
  coingecko_payloads: Record<string, RecordedCall>;
  jupiter_quotes: JupiterQuoteRecord[];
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
