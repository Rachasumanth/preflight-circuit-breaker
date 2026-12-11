# Architecture

## Trust boundaries
1. **Agent layer** (`src/agent/*`): LLM planner and tools. Imports no signer or key code. It receives a compact outcome (`verdict`, `reasons`, `safe_max_usd_size`, gate explanations, tx signature), never raw payloads or keys.
2. **Circuit breaker** (`src/engine/*`, `src/policy/*`): evidence collection and deterministic verdicts.
3. **Signing gate** (`src/signer/*`): the only code that reads `keys/signer.json`. `assertSignable` requires that the result object was produced by `preflight()` in this process (a WeakSet registry), the verdict is `APPROVED`, every gate is `pass`, `final_order_size` equals the intent, and the evidence is under 90 s old. A forged or edited object is refused.
4. **Public HTTP layer** (`src/server/*`): input validation with zod, per-IP limits, CSP, no secrets in responses.

## Data flow for one intent
1. Collect in parallel (CoinGecko): token info (symbol, decimals, mint/freeze authority, honeypot flag), top holders, pools (TVL, 24 h volume, trades).
2. Identity gate: ticker search and collision lookup. If CoinGecko did not report an authority, the mint account is read from Solana (`getAccountInfo`, jsonParsed) and stored in the bundle.
3. Reference price: `/rwas/{id}/tickers?depth=true`, `/simple/price`, or the pool fallback (marked weak evidence when circular).
4. Jupiter quote ladder ($10 to $50k, then the TVL-implied probe if the ladder is not exhausted, then the order size), interpolated bisection to a tight safe-size bound, and a **sell-side quote** for the tokens a $500 buy receives (the exit check).
5. Holder classification through Solana RPC `getMultipleAccounts`. If a CoinGecko-listed coin breaches the concentration limit, its market rank and volume are fetched (one call) to apply the established-coin exception.
6. Gates run, verdict aggregated, bundle built (CoinGecko, Jupiter, exit quote, Solana RPC evidence), canonicalized with RFC 8785, hashed, stored.
7. If `APPROVED` and caps allow: simulate, sign, send, confirm, link the signature to the bundle. The Memo carrying the hash is in the same transaction.

## The autonomous watcher
`src/agent/watcher.ts` runs inside the same server process, on a 60-second tick, and starts a run every 30 minutes (state in the `auto_runs` table). Each run builds a market from CoinGecko `trending_pools` and `new_pools`, leaves out tokens it checked recently (memory built from the run log), lets an LLM agent choose a few, and passes every pick through the same `CircuitBreaker.submit`. Provider calls go through a counting wrapper that throws when a per-run budget is spent. Only mints that were listed to the agent are accepted. Results appear on `GET /api/auto/runs` and the page's "Autonomous runs" feed.

## Live and replay
Both implement `EvidenceSource`. Replay serves only recorded payloads and judges freshness as of the capture time. A request without a recording throws and the engine fails closed. `scripts/capture-incidents.ts` records from live markets and refuses to save a capture whose replay does not reproduce the live verdict.

## Evidence
SQLite (`node:sqlite`) table `evidence(hash, canonical, tx_signature, cluster, ...)`. `GET /api/evidence/:hash-or-signature` returns the bundle. `GET /api/tx/:sig/memo` proxies the Memo read so the RPC key stays server-side.
