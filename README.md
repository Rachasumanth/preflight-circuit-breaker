# Pre-Flight Circuit Breaker

Deterministic economic-safety gate between autonomous Solana trading agents and onchain execution. Built for the CoinGecko "Long Tail" hackathon (AI Agents track).

An agent submits a **trade intent**. The Circuit Breaker pulls fresh CoinGecko Analyst data and live Jupiter quotes, runs rule-based gates, and then either **signs and broadcasts the transaction itself** or returns a **hard refusal with a structured `safe_max_usd_size`**. The agent (an LLM) never holds or sees the private key and cannot argue past a failed check.

- Zero-wallet public arena with a real LLM agent loop (tool calling, re-plans after oversize refusals).
- Two labeled modes: `[LIVE MAINNET MODE]` (live CoinGecko + Jupiter data) and `[CAPTURED REAL INCIDENT REPLAY]` (raw payloads recorded from real markets, replayed through the same engine).
- Every verdict is hashed (SHA-256 over canonical JSON). Approved trades carry `pfcb:v1:<hash>` in a Memo instruction **inside the same atomic transaction** as the settlement. The UI has a one-click **Re-Hash & Verify Against Onchain Memo** button that recomputes the hash in the browser.

## Honest scope

| Item | Status |
|---|---|
| Data | Live CoinGecko Analyst + Jupiter quotes + Solana RPC. Nothing synthesized. |
| Settlement | **Solana devnet demo transfer** + Memo, atomically. Jupiter has no devnet liquidity, so there is no real swap on devnet. Labeled as such everywhere in the UI. |
| Mainnet swap path | Implemented (`src/signer/mainnet.ts`: Jupiter `/swap-instructions` from the exact quote in the evidence bundle, Memo in the same v0 transaction). Not exercised with funds. Unit-tested for instruction assembly only. |
| Concentration gate | **Top-Holder Concentration & Ghost-TVL Trap**. It uses CoinGecko `top_holders` (up to 40) and does not parse per-LP CLMM NFT positions. |
| Thresholds | Chosen from a 45-token live sample (`docs/CALIBRATION.md`). They are policy choices, not proofs. |

## Quick start

```bash
git clone <repo> && cd preflight-circuit-breaker
npm install
cp .env.example .env          # fill COINGECKO_API_KEY, SOLANA_RPC_URL, SOLANA_DEVNET_RPC_URL, LLM_API_KEY
npm run setup:keys            # creates keys/signer.json + keys/vault.json (gitignored), tries a devnet airdrop
npm test                      # 60 tests
npm start                     # http://127.0.0.1:8080
```

Devnet SOL: the public RPC faucet is closed. If the airdrop in `setup:keys` fails, claim devnet SOL for the printed signer address at <https://faucet.solana.com> (GitHub login). Until the signer has SOL, approved verdicts are still produced and stored, and the response says settlement was skipped.

Environment variables are listed in `.env.example` and `src/core/config.ts`. The CoinGecko key, Helius RPC key and LLM key are read server-side only and never sent to the browser or stored in evidence bundles (URLs are recorded without keys, the key goes in a header).

## Use it as a library or API

```bash
curl -s localhost:8080/api/preflight -H 'content-type: application/json' -d '{
  "mint":"DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263","symbol":"Bonk","usd_size":500}'
```

Returns `verdict_kind`, `reasons`, `safe_max_usd_size`, per-gate numbers, and `evidence_hash`. Add `"settle": true` to sign and send on the configured cluster (subject to caps).

## Verify a settlement yourself

- UI: open any settled trade, click **Re-Hash & Verify Against Onchain Memo**. The browser re-downloads the bundle, canonicalizes it with `shared/canonical.js`, hashes it, and compares with the Memo that the server fetched from a Solana RPC.
- CLI (talks to the Solana RPC directly): `npm run verify -- <evidence-hash | tx-signature>`

## Architecture

```
Agent (LLM, no key) --intent--> CircuitBreaker.submit()
                                   |- providers: CoinGecko (cache, rate gate), Jupiter, Solana RPC   [live | replay]
                                   |- policy v1: identity, holders, liquidity, price  (pure functions)
                                   |- evidence store (SQLite): canonical bundle + sha256
                                   '- Signer (only module that reads keys/signer.json)
                                        refuses unless: engine-issued, APPROVED, every gate pass, evidence < 90 s old
                                        tx = [Memo "pfcb:v1:<sha256>", settlement ix]  -> simulate -> sign -> send
```

Details: `docs/ARCHITECTURE.md`, `docs/POLICY.md`, `docs/CALIBRATION.md`, `docs/DEPLOY.md`.

## Public arena protection

Server-side CoinGecko key only. TTL cache per endpoint (30-300 s) with in-flight de-duplication and stale-if-error. A rate gate caps CoinGecko at 6 requests per second. Pre-warmed cache for the default tokens every 5 minutes. Per-IP limits: 120 API requests per minute, 2 LLM runs per minute, 20 `/api/preflight` calls per minute. Daily LLM run quota, concurrency cap, per-swap and daily settlement caps. When the LLM provider is rate-limited the arena says so and continues with a labeled scripted planner.

## Tests

`npm test` runs 60 tests: canonical JSON and SHA-256 (including the pure-JS browser fallback), every gate with boundary values, the engine with fake providers (approve, oversize then re-plan, spoofed ticker, impostor, concentration, ghost TVL, off-peg, closed-market, provider failure, stale data), the signing boundary, replay regression on captured incidents, the HTTP API, and a settlement test against a real `solana-test-validator` (skipped automatically when none is running on `127.0.0.1:8899`).

## Secrets

`npm run scan:secrets` checks the working tree and git history for every secret value in `.env`. Keys pasted into chats during development must be rotated before the repo goes public.

Powered by the CoinGecko API.
