# Known issues

Audited 2026-12-10, 2026-12-11 (live run) and 2026-12-11 (independent judge-style review). Items 1-4 of the first audit are fixed (see below). What remains is listed first.

## Open
1. **Settlement is on devnet only, and it is a demo transfer, not a swap.** Verified on devnet: 8 transactions, each checked on the public RPC and with an independent RFC 8785 verifier (`docs/DEVNET_SETTLEMENT.md`). The devnet signer holds a limited balance (about 10 SOL at the time of writing).
2. **Mainnet swap path is untested with funds.** `src/signer/mainnet.ts` is unit-tested for instruction assembly only. The public deployment uses devnet.
3. **Issuer allowlist rests on a community label.** `S7vYFFWH...` is labelled "xStock Minter" on Dune and corroborated on-chain, but is not named in xStocks' own docs. See `docs/POLICY.md`.
4. **Unidentified custody is counted as concentration.** JUP's two largest holders (24.8% and 24.5%) are system-owned off-curve addresses that we could not identify, so JUP passes with a top-10 of 64.7% against a 70% limit. A live false veto (WETH, Jupiter Perps custody) was found and fixed on 2026-12-11. Other unlisted custody programs would behave the same way until added with a source.
5. **No real off-peg tokenized-stock incident has been captured.** All four xStocks were within 0.4% of reference at the capture time. The off-peg replay is a real memecoin incident (ZCAT).
6. **Price reference for long-tail coins can be circular.** Now reported as weak evidence and never a veto, so a manipulated pool with no independent reference is not caught by Gate 3. Gates 0-2 still apply.
7. **Single-process design.** The signer and the agent code run in one Node process. The agent has no access to the key through any tool, but this is not process isolation.
8. **Public HTTP API calls to `/api/preflight` are rate limited per IP only.** There is no global CoinGecko credit budget.
9. **The watcher's small model (`gpt-oss-20b`) is less careful than the 120b model.** It copies long addresses imperfectly (guarded, see below) and picks few tokens. Verdicts do not depend on it: the engine decides, the model only chooses what to check.
10. **Groq free tier.** Per-minute 429s occur in practice and the retry path handled them in 3 of 4 live runs. The daily-limit and model-fallback paths have not been triggered by a real response.
11. **The 25% exit-loss limit is a policy choice.** The worst sellable token in the 67-token sample lost 17.3% at $500 (a $17.6k-TVL pool). A legitimate token with a higher round-trip cost would be vetoed. An earlier draft used 15% and would have vetoed two ordinary small pools; see `docs/CALIBRATION.md`.
12. **Exit liquidity is tested at $500 only.** A token that sells back fine at $500 can still have no exit for a large position. The check proves a route exists, not depth on the way out.
13. **The ghost check is "not testable" above about $10B advertised TVL** (the TVL-implied probe would exceed the $2M cap). The dormant-pool and exit checks still apply.
14. **Safe size is a lower bound** (the card shows how tight), and legacy captures from before v1.1 cannot be refined beyond the sizes they recorded.
15. **Honeypot status is unknown for almost every token.** CoinGecko returns `"unknown"`; the card says so. Selling is tested by the exit check, not by the flag.
16. **The blue-chip holder exception is fitted to 12 data points.** A listed coin of rank 150 or better, with $10M or more of daily volume, a top holder at 60% or less and a top 10 at 90% or less, passes with a `LISTED_CONCENTRATION` note instead of a veto (`docs/CALIBRATION.md`). RAY and USDT pass; TRUMP, BP, CASH, CARDS, YZY, jellyjelly stay vetoed. A real concentration risk that clears all four limits would be softened, and the market data comes from one extra CoinGecko call made only when a listed coin breaches.
17. **Authority from chain is read once per check and only when CoinGecko is silent.** It covers SPL Token and Token-2022 mints that parse as a mint. Extensions such as a permanent delegate are listed on the card but not scored.
18. **The watcher's memory is coarse.** It skips a token vetoed in the last 6 hours unless its listed TVL or volume moved by more than 2x, and a token that settled in the last 2 hours. It does not re-check whether the verdict inputs changed, because that would spend the check it saves.

## Fixed in round 3 (2026-12-11)
- **RAY and USDT were vetoed by the holder rule.** Now approved with a visible `LISTED_CONCENTRATION` note; TRUMP and the other concentrated tokens keep the veto.
- **A `null` mint/freeze authority from CoinGecko silently passed.** The mint account is now read from Solana; an unlisted token that nothing can answer for is refused.
- **"Bought" for a devnet demo transfer.** The agent's status text, prompt, guard and the watcher's notes now say nothing was bought, and the guard also fires when a run did settle.
- **Watcher:** a truncated USDT mint in its skip list (it was not skipped); tokens vetoed minutes earlier were re-checked every run. Both fixed.
- **Node:** `node:sqlite` needs 22.13, not 22.5. `package.json` and `.npmrc` (`engine-strict`) now make `npm ci` stop on an older Node with a clear message.

## Fixed in round 2 (2026-12-11)
- **Watcher: an LLM mistyped a mint.** In the second scheduled run (09:04 UTC) the model dropped the last character of QEPE's 44-character mint. CoinGecko returned 404, every gate failed closed, nothing was approved, and the feed showed it honestly, but it used one of six checks. Now the watcher only accepts mints it listed, rejects others before any data call, and tells the model the right mint when the ticker matches. Regression test: `tests/watcher.test.ts`. The candidate list is also fetched once per run (it was fetched twice).
- The agent claimed "approved and settled" next to "settled 0" (the prompt said approved means already settled). The prompt is truthful, the tool result carries `settlement_status`, and a guard appends a visible correction if the model's text claims a settlement the run does not have.
- Exit liquidity, dormant pools, live mint/freeze authority and the capped-ladder ghost check were missing. The "clean" XAUT capture could not be sold back at any size and was approved. All fixed in policy v1.1.
- The Solana RPC owner map that decides holder exclusion was not stored in the bundle. It is now, and the holder gate recomputes from the bundle.

## Fixed after the 2026-12-10 audit
- Replayed evidence could pass the signing check. The signer now refuses any evidence whose mode is not `live`.
- Anonymous callers could request settlement through `/api/preflight`. It now requires `PFCB_ADMIN_TOKEN`.
- The holder gate could be bypassed by parking supply in an unidentified PDA. Unidentified controlled accounts are now counted.
- The holder gate vetoed tokenized stocks because of the issuer wallet. A sourced allowlist entry fixes it.
- A circular price reference was presented as a cross-check. It is now flagged as weak evidence.
- The evidence hash was not reproducible outside JavaScript. RFC 8785 is documented and checked with an independent library.
- Settlement tests were silently skipped without a validator. `npm run test:chain` starts and stops its own.
- WETH false veto: pooled custody owned by Jupiter Perps was missed by a name-filtered program list. All 106 Jupiter venue programs are now used.
