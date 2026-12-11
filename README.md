# Pre-Flight Circuit Breaker

**Live arena:** https://preflight.100-49-174-38.sslip.io (no login, no wallet)

A deterministic safety gate between autonomous Solana trading agents and on-chain execution, built for the CoinGecko *Long Tail* hackathon (AI Agents track).

An agent submits a **trade intent**. The Circuit Breaker pulls fresh CoinGecko data and live Jupiter quotes, runs rule-based gates, and then does one of two things:

- **signs and broadcasts the transaction itself**, with a hash of the exact evidence inside the same atomic transaction, or
- **returns a refusal** with a structured `safe_max_usd_size`, so the agent can re-plan.

The agent never holds the private key and cannot argue past a failed check. The verdict logic is plain code: no LLM decides anything.

![Tokenized stock approved on strong evidence](docs/screenshots/03-replay-tokenized-stock-approved.png)

| | |
|---|---|
| ![Live scenarios](docs/screenshots/01-arena-live-scenarios.png) | ![Off-peg veto](docs/screenshots/02-replay-offpeg-veto.png) |
| ![Re-hash and verify](docs/screenshots/04-evidence-rehash-verify.png) | ![LLM agent re-plans](docs/screenshots/05-live-llm-agent-replan.png) |

## Built during the hackathon (from Dec 1)

This is a new project. The first commit is dated 2026-12-10 (see `git log`), inside the 1-15 December build window. Nothing existed before. It is not a template or a Builder Kit recipe.

## What it does

1. **Identity gate.** The ticker the agent claims must match CoinGecko's record for that mint, and no higher-ranked Solana asset may own the same ticker (impostor check).
2. **Top-holder concentration gate.** From CoinGecko `top_holders`. Only verified pool custody, burn addresses and one sourced issuer wallet are excluded. Unidentified program-controlled holders are counted.
3. **Ghost-liquidity and slippage gate.** Advertised CoinGecko pool TVL is compared with live stepped Jupiter quotes ($10 up to $50k, bisected) under a 2% impact ceiling. It returns the exact `safe_max_usd_size`.
4. **Cross-venue price gate.** Jupiter's price against CoinGecko's global price, or for tokenized stocks the median of fresh off-Solana venues from `/rwas/{id}/tickers`. When the only reference is the pool Jupiter routes through, the result is marked **weak evidence** and cannot veto.

Rules, thresholds and their evidence are in [`docs/POLICY.md`](docs/POLICY.md) and [`docs/CALIBRATION.md`](docs/CALIBRATION.md).

## How CoinGecko API is used

CoinGecko data decides every verdict. All calls are server-side with the Analyst-plan key in a header.

| Endpoint | Used for |
|---|---|
| `/onchain/networks/solana/tokens/{mint}/info` | Identity gate: symbol, decimals, CoinGecko coin id, honeypot flag |
| `/onchain/networks/solana/tokens/{mint}/top_holders` | Holder-concentration gate (up to 40 holders) |
| `/onchain/networks/solana/tokens/{mint}/pools` | Advertised TVL for the ghost-liquidity gate; pool addresses for holder classification; fallback reference price |
| `/search`, `/coins/{id}` | Ticker-collision (impostor) check |
| `/simple/price`, `/simple/token_price/solana` | Independent price reference for the price gate |
| `/rwas/{id}/tickers?depth=true` | Multi-venue reference for tokenized stocks |
| `/onchain/networks/solana/trending_pools`, `/onchain/search/pools`, `/onchain/networks/solana/tokens/multi/{mints}` | The agent's candidate discovery |

Every verdict stores the raw CoinGecko payloads it used, so each number is traceable. CoinGecko is credited next to the data in the UI, following the [attribution guide](https://brand.coingecko.com/resources/attribution-guide).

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

## Run it yourself

```bash
git clone https://github.com/Rachasumanth/preflight-circuit-breaker && cd preflight-circuit-breaker
npm install                   # Node 22.5 or newer (uses node:sqlite)
cp .env.example .env          # fill COINGECKO_API_KEY, SOLANA_RPC_URL, SOLANA_DEVNET_RPC_URL, LLM_API_KEY
npm run setup:keys            # creates keys/signer.json and keys/vault.json (gitignored)
npm test                      # unit, engine, replay, API, MCP tests
npm run test:chain            # settlement tests on a throwaway local validator (needs solana-test-validator)
npm start                     # http://127.0.0.1:8080
```

The LLM is any OpenAI-compatible endpoint (Groq by default). Without an LLM key the arena uses a labelled scripted planner. Devnet SOL: the public RPC faucet is closed, so request it for the signer address at <https://faucet.solana.com>.

## Use it as an API

```bash
curl -s https://preflight.100-49-174-38.sslip.io/api/preflight -H 'content-type: application/json' -d '{
  "mint":"XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB","symbol":"TSLAx","usd_size":1000,"rwa_id":"tesla"}'
```

Returns `verdict_kind`, `reasons`, `caveats`, `safe_max_usd_size`, per-gate numbers and an `evidence_hash`. This endpoint never signs for anonymous callers.

## Use it from any agent (MCP)

`npm run mcp` starts an MCP server with `preflight_check`, `execute_if_approved` (disabled unless `PFCB_MCP_ALLOW_EXECUTE=1`) and `get_policy`. Setup for Claude Code, Cursor and a Solana Agent Kit example are in [`docs/MCP.md`](docs/MCP.md). The Agent Kit snippet there is an illustration and has not been run against Agent Kit.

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
