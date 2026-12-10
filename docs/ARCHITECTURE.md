# Architecture

## Trust boundaries
1. **Agent layer** (`src/agent/*`): LLM planner and tools. Imports no signer or key code. It receives a compact outcome (`verdict`, `reasons`, `safe_max_usd_size`, gate explanations, tx signature), never raw payloads or keys.
2. **Circuit breaker** (`src/engine/*`, `src/policy/*`): evidence collection and deterministic verdicts.
3. **Signing gate** (`src/signer/*`): the only code that reads `keys/signer.json`. `assertSignable` requires that the result object was produced by `preflight()` in this process (a WeakSet registry), the verdict is `APPROVED`, every gate is `pass`, `final_order_size` equals the intent, and the evidence is under 90 s old. A forged or edited object is refused.
4. **Public HTTP layer** (`src/server/*`): input validation with zod, per-IP limits, CSP, no secrets in responses.

## Data flow for one intent
1. Collect in parallel: token info, top holders, pools (CoinGecko).
2. Identity gate: ticker search and collision lookup.
3. Reference price: `/rwas/{id}/tickers?depth=true`, `/simple/price`, or pool fallback.
4. Jupiter quote ladder, bisection, exact order quote.
5. Holder classification through Solana RPC `getMultipleAccounts`.
6. Gates run, verdict aggregated, bundle built, canonicalized, hashed, stored.
7. If `APPROVED` and caps allow: simulate, sign, send, confirm, link signature to the bundle.

## Live and replay
Both implement `EvidenceSource`. Replay serves only recorded payloads and judges freshness as of the capture time. A request without a recording throws and the engine fails closed. `scripts/capture-incidents.ts` records from live markets and refuses to save a capture whose replay does not reproduce the live verdict.

## Evidence
SQLite (`node:sqlite`) table `evidence(hash, canonical, tx_signature, cluster, ...)`. `GET /api/evidence/:hash-or-signature` returns the bundle. `GET /api/tx/:sig/memo` proxies the Memo read so the RPC key stays server-side.
