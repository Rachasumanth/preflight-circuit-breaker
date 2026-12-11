# Submission draft (Long Tail: AI Agents with CoinGecko Data)

## Placeholders to fill in before submitting
Search this file for `<DEMO_VIDEO_URL>` and `<X_HANDLE>`. These are the only two.

| Placeholder | Where | What to put |
|---|---|---|
| `<DEMO_VIDEO_URL>` | "Demo video" below | The public YouTube, Loom or X link to the demo video (up to 3 minutes). A rendered file is at `~/handover/preflight/demo.mp4`. |
| `<X_HANDLE>` | "Team members' X handles" below | Your X handle, one per team member. |

Everything else is final text. The repository link is public only after the handover step.

## Public GitHub repository
https://github.com/Rachasumanth/preflight-circuit-breaker (link works once the repository is public)

## Demo video (up to 3 minutes)
`<DEMO_VIDEO_URL>` (script: `docs/DEMO_SCRIPT.md`).

## Live app
https://preflight.100-49-174-38.sslip.io

## Project name and one-line pitch
**Pre-Flight Circuit Breaker.** A deterministic guardrail that checks every autonomous Solana trade against live CoinGecko data and signs it only if it is safe.

## What role does the CoinGecko API play in your project?
CoinGecko is the main data source behind every verdict. Before an agent's order can be signed, the Circuit Breaker calls CoinGecko to check: token info (does the ticker match the mint?), search and coin data (does a higher-ranked Solana asset own that ticker?), `top_holders` (is supply concentrated?), pool data (how much liquidity is advertised?), `/simple/price` and `/rwas/{id}/tickers` (what is the independent market price?). It compares the advertised liquidity with live Jupiter quotes to find the largest size that stays inside a 2% price impact, and returns that size as `safe_max_usd_size` so the agent can re-plan. Each verdict stores the raw CoinGecko and Jupiter payloads and the Solana RPC owner map, and a hash of them. When CoinGecko's only price is derived from the pool being traded, the system says so and does not treat it as confirmation.

## How does your project use Solana?
The Circuit Breaker holds the signing key. An LLM agent submits trade intents and never sees the key. Approved trades are simulated, signed and sent by the Circuit Breaker, with a Memo instruction `pfcb:v1:<sha256 of the evidence bundle>` in the same atomic transaction, so anyone can verify on-chain which CoinGecko and Jupiter data cleared the trade. It uses Solana RPC to classify top holders by owner program and derives AMM authority PDAs from program ids. Settlement on the public arena is on Solana devnet: a signed transaction carrying the Memo plus a demo transfer to a settlement vault, because Jupiter has no devnet liquidity (so no real swap happens there). This is verified on devnet with real transactions, listed with Explorer links in `docs/DEVNET_SETTLEMENT.md` and the README. A mainnet Jupiter-swap path is implemented but has not been run with funds.

## Team members' X handles
`<X_HANDLE>`

## Feedback on building with the CoinGecko API (optional)
What worked well:
- `top_holders`, pool data and `/rwas/{id}/tickers?depth=true` made the guardrail possible. The RWA ticker data with stale and anomaly flags allowed a real multi-venue reference for tokenized stocks.
- The Analyst plan's rate limit was comfortable for a public demo with caching.

Suggestions:
- `top_holders` returns owner addresses with `label: null` for almost every holder. Labels for pools, exchanges and issuer wallets (for example the xStocks minter, which dominated TSLAx and AAPLx) would remove the need to classify them ourselves through RPC.
- A way to map a Solana mint to its RWA id (for xStocks) would save a hand-kept table.
- For long-tail tokens with no aggregated price, the only reference is a pool price, which is circular for agents that trade through the same pool. A flag on how many independent venues back a price would help.
- Documentation for which endpoints need which plan was hard to find; we found out by calling them.
