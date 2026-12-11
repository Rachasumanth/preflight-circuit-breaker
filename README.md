# Pre-Flight Circuit Breaker

**Live arena:** https://preflight.100-49-174-38.sslip.io (no login, no wallet) · **Demo video:** https://youtu.be/fNz8eesxWYc

A deterministic safety gate between autonomous Solana trading agents and on-chain execution, built for the CoinGecko *Long Tail* hackathon (AI Agents track).

An agent submits a **trade intent**. The Circuit Breaker pulls fresh CoinGecko data and live Jupiter quotes, runs rule-based gates, and then does one of two things:

- **signs and broadcasts the transaction itself**, with a hash of the CoinGecko and Jupiter data that cleared it inside the same atomic transaction, or
- **returns a refusal** with a structured `safe_max_usd_size`, so the agent can re-plan.

The agent never holds the private key and cannot argue past a failed check. The verdict logic is plain code: no LLM decides anything.

## Try it in two minutes, no keys needed

```bash
git clone https://github.com/Rachasumanth/preflight-circuit-breaker && cd preflight-circuit-breaker
npm ci && npm start                  # Node 22.13 or newer (uses the built-in node:sqlite, missing on 22.12). Open http://127.0.0.1:8080
```

Click **[CAPTURED REAL INCIDENT REPLAY]**, pick a scenario, press **Run agent**. Replay runs the real engine on payloads recorded from live markets, so it needs no API keys, no wallet and no network. Live mode, the LLM agent and devnet settlement need keys: see [Run it with live data](#run-it-with-live-data).

**Or use the deployed arena:** https://preflight.100-49-174-38.sslip.io

| | |
|---|---|
| ![Live agent: refused, re-planned, settled](docs/screenshots/05-live-llm-agent-replan.png) | ![Ghost liquidity veto](docs/screenshots/02-replay-ghost-veto.png) |
| ![Tokenized stock approved](docs/screenshots/03-replay-tokenized-stock-approved.png) | ![Re-hash and verify against the on-chain memo](docs/screenshots/04-evidence-rehash-verify.png) |

## Built during the hackathon (from Dec 1)

This is a new project, started inside the 1-15 December build window. The first commit is dated 2026-12-10 (`git log --reverse`); the repository contains no earlier history and it is not a template or a Builder Kit recipe. The first commit is large because the first version was written in one session before the history was published, so the later commits are the better record of how it changed: the post-build audit and its fixes, policy v1.1, and the autonomous watcher.

## What it does

1. **Identity gate.** The ticker the agent claims must match CoinGecko's record for that mint, and no higher-ranked Solana asset may own the same ticker. A live **mint or freeze authority** is a veto for tokens CoinGecko does not list; where CoinGecko does not report it, the mint account is read from Solana. For listed assets (tokenized stocks, bridged and LP tokens) it is shown as a note on the card, because those legitimately keep authorities. CoinGecko's honeypot flag is `"unknown"` for nearly every token, so the card says so instead of passing silently.
2. **Top-holder concentration gate.** From CoinGecko `top_holders`. Only verified pool custody, burn addresses and one sourced issuer wallet are excluded. Unidentified program-controlled holders are counted. A concentrated top holder on an established, CoinGecko-listed coin (rank 150 or better, $10M daily volume, top holder 60% or less) is shown as a note, not a veto, so RAY and USDT pass while TRUMP and long-tail tokens are still blocked.
3. **Liquidity gate.** Advertised CoinGecko pool TVL is compared with Jupiter quotes under a 2% impact ceiling, and the result is a `safe_max_usd_size` that is a lower bound, bisected to within 2% of the true limit (the card shows how tight it is). It also checks **exit liquidity**: the tokens a $500 buy receives must sell back to USDC with under 25% round-trip loss, and the pool must actually trade (advertised TVL against 24-hour volume). The ghost check stays active when the ladder is capped by quoting at the TVL-implied size.
4. **Cross-venue price gate.** Jupiter's price against CoinGecko's global price, or for tokenized stocks the median of fresh off-Solana tickers from `/rwas/{id}/tickers`. When the only reference is the pool Jupiter routes through, the result is marked **weak evidence** and cannot veto.

Rules, thresholds and the data they were chosen from are in [`docs/POLICY.md`](docs/POLICY.md) and [`docs/CALIBRATION.md`](docs/CALIBRATION.md).

## How CoinGecko API is used

CoinGecko data is the main input to every verdict and the only source for identity, holder, TVL, volume and reference-price checks. Executable depth comes from Jupiter quotes, and holder classification also uses Solana RPC. All calls are server-side with the Analyst-plan key in a header.

| Endpoint | Used for |
|---|---|
| `/onchain/networks/solana/tokens/{mint}/info` | Identity gate: symbol, decimals, CoinGecko coin id, mint/freeze authority, honeypot flag |
| `/onchain/networks/solana/tokens/{mint}/top_holders` | Holder-concentration gate (up to 40 holders) |
| `/onchain/networks/solana/tokens/{mint}/pools` | Advertised TVL, 24-hour volume and trade count for the liquidity gate; pool addresses for holder classification; fallback reference price |
| `/search`, `/coins/{id}` | Ticker-collision (impostor) check |
| `/simple/price`, `/simple/token_price/solana` | Independent price reference for the price gate |
| `/rwas/{id}/tickers?depth=true` | Multi-venue reference for tokenized stocks |
| `/onchain/networks/solana/trending_pools`, `/onchain/search/pools`, `/onchain/networks/solana/tokens/multi/{mints}` | The agent's candidate discovery |

Every verdict stores the raw CoinGecko and Jupiter payloads and the Solana RPC owner map it used, so the holder gate can be recomputed from the evidence bundle alone (`src/engine/recompute.ts`). CoinGecko is credited next to the data in the UI, following the [attribution guide](https://brand.coingecko.com/resources/attribution-guide).

## How Solana is used

- **Signing and execution.** The Circuit Breaker is the only component that reads the key (`keys/signer.json`). It builds the transaction, simulates it, signs and sends it.
- **Verifiable on-chain record.** Every approved trade carries a Memo instruction `pfcb:v1:<sha256 of the evidence bundle>` in the **same atomic transaction** as the settlement. Anyone can recompute the hash and compare it with the Memo.
- **On-chain data.** Solana RPC `getMultipleAccounts` classifies each top holder by owner program. Raydium authority PDAs are derived from program ids and seeds. Jupiter quotes provide executable depth.
- **Settlement.** On devnet: a signed transaction with the Memo plus a demo transfer to a settlement vault. Jupiter has no devnet liquidity, so **there is no real swap on devnet**, and the UI says so. A mainnet path (Jupiter `/swap-instructions` built from the exact quote in the bundle, Memo in the same v0 transaction) is implemented but has not been run with funds. Example devnet settlement: [`5H3dSKfd...`](https://explorer.solana.com/tx/5H3dSKfdBKBuubM8a4tt8YRhzo1NZZu5B8CQzdjSRdae2VCNsYLepWayWxd4dARTfwf32uJZXAeBjaj4vEuWcsin?cluster=devnet) (a $22,361 order the agent re-planned after a $40,000 refusal).

## Honest scope

| Item | Status |
|---|---|
| Data | Live CoinGecko Analyst + Jupiter quotes + Solana RPC. Replay mode serves unmodified captured payloads and is labelled with the capture time. Nothing is synthesized. |
| Settlement | **Verified on Solana devnet**: a signed transaction with the Memo plus a demo transfer, atomically. 8 real transactions, each checked on the public RPC and with an independent RFC 8785 verifier, are listed with explorer links in [`docs/DEVNET_SETTLEMENT.md`](docs/DEVNET_SETTLEMENT.md). It is a demo transfer, not a swap, because Jupiter has no devnet liquidity. `signer_balance_sol` in `/api/health` shows the signer's balance. |
| Replay mode | Never settles. The signer refuses any evidence that was not fetched live. |
| Tests | `npm test` plus `npm run test:chain` (starts its own local validator). |
| Known limits | [`docs/KNOWN_ISSUES.md`](docs/KNOWN_ISSUES.md) |

## Run it with live data

```bash
cp .env.example .env          # every variable is documented in the file
#   COINGECKO_API_KEY         required for live mode (an Analyst-plan key)
#   SOLANA_RPC_URL            a keyed mainnet RPC (the public one rate-limits holder lookups)
#   LLM_API_KEY               optional; without it the arena uses a labelled scripted planner
npm run setup:keys            # creates keys/signer.json and keys/vault.json (gitignored) and prints the signer address
npm test                      # unit, engine, replay, API and MCP tests (no network)
npm run test:chain            # settlement tests on a throwaway local validator (needs solana-test-validator)
npm start                     # http://127.0.0.1:8080
```

The LLM is any OpenAI-compatible endpoint (Groq by default). For devnet settlement the signer needs devnet SOL: the public faucet is closed, so request it for the signer address at <https://faucet.solana.com>. Until then verdicts work and settlement is skipped, which the trace says explicitly.

## It also runs on its own

On the deployed server an agent works without anyone clicking anything. Every 30 minutes it screens CoinGecko's trending and brand-new Solana pools, an LLM agent picks a few, the Circuit Breaker checks each one, and approvals settle on devnet with a small notional (orders capped at $100). The **Autonomous runs** feed on the live page lists every run with its verdicts and evidence links, and states whether the LLM or the scripted fallback decided. If Groq is rate limited the run falls back to the labelled scripted planner.

It cannot run away: the limits are enforced in code and tested (`tests/watcher.test.ts`): one run at a time, per-run budgets for CoinGecko, Jupiter and RPC calls, at most 6 checks and 2 approvals per run, 60 settlements a day, a 0.5 SOL total spend cap, a signer balance floor, exponential back-off after failures, a run timeout, and schedule state stored in SQLite so a restart does not double-run. It is on only when `NODE_ENV=production` (or `WATCHER_ENABLED=1`). Try one cycle by hand with `npm run watch:once`.

## Use it as an API

```bash
curl -s https://preflight.100-49-174-38.sslip.io/api/preflight -H 'content-type: application/json' -d '{
  "mint":"XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB","symbol":"TSLAx","usd_size":1000,"rwa_id":"tesla"}'
```

Returns `verdict_kind`, `reasons`, `caveats`, `safe_max_usd_size`, per-gate numbers and an `evidence_hash`. This endpoint never signs for anonymous callers.

## Use it from any agent (MCP and Solana Agent Kit)

`npm run mcp` starts an MCP server with `preflight_check`, `execute_if_approved` (disabled unless `PFCB_MCP_ALLOW_EXECUTE=1`) and `get_policy`. It was run from the official MCP Inspector CLI and from `kiro-cli`, an AI agent that called `preflight_check` itself and refused XAUT because the token cannot be sold ([`docs/transcripts/`](docs/transcripts/)). `integrations/solana-agent-kit/` is a plugin for Solana Agent Kit 2.0.10 that blocks or resizes a swap before it runs; it was run in a real `SolanaAgentKit` instance with a stub swap, since no wallet here holds mainnet funds. Setup and exactly what was and was not run: [`docs/MCP.md`](docs/MCP.md).

## Verify a settlement yourself

- **In the browser:** open a settled trade and click **Re-Hash & Verify Against Onchain Memo**.
- **Independently in Python** (no code from this repo; `pip install jcs`): `python3 scripts/verify_jcs.py <evidence-hash | tx-signature>`. The bundle is canonicalized with RFC 8785 and hashed with SHA-256.
- **Node:** `npm run verify -- <evidence-hash | tx-signature>`

## Architecture

```
Agent (LLM, no key) --intent--> CircuitBreaker.submit()
                                   |- providers: CoinGecko (cache, rate gate), Jupiter, Solana RPC   [live | replay]
                                   |- policy: identity, holders, liquidity, price  (pure functions)
                                   |- evidence store (SQLite): canonical bundle + sha256
                                   '- Signer (only module that reads keys/signer.json)
                                        refuses unless: engine-issued, live evidence, APPROVED, every gate pass, < 90 s old
                                        tx = [Memo "pfcb:v1:<sha256>", settlement ix]  -> simulate -> sign -> send
```

More: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/DEPLOY.md`](docs/DEPLOY.md).

## Public arena protection

CoinGecko key server-side only. TTL cache per endpoint with in-flight de-duplication and stale-if-error, a 6 requests/second gate, per-IP limits (API, LLM runs, `/api/preflight`), a daily LLM quota, a concurrency cap, and per-swap and daily settlement caps. Groq 429s are retried with jittered backoff, then the arena falls back to a smaller Groq model, then to a labelled scripted planner.

## Secrets

Keys live in `.env` and `keys/`, both gitignored. `npm run scan:secrets` checks the working tree and git history for every secret value in `.env`.

Market data provided by [CoinGecko](https://www.coingecko.com). On-chain data provided by [GeckoTerminal](https://www.geckoterminal.com). Powered by [CoinGecko API](https://www.coingecko.com/en/api/).
