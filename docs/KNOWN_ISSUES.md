# Known issues

Last audit: 2026-12-10. Items 1-4 of the first audit are fixed (see below). What remains is listed first.

## Open
1. **Settlement is on devnet only, and it is a demo transfer, not a swap.** Verified on devnet: 8 transactions, each checked on the public RPC and with an independent RFC 8785 verifier (`docs/DEVNET_SETTLEMENT.md`). The devnet signer holds a limited balance (about 10 SOL at the time of writing).
2. **Mainnet swap path is untested with funds.** `src/signer/mainnet.ts` is unit-tested for instruction assembly only. The public deployment uses devnet.
3. **Issuer allowlist rests on a community label.** `S7vYFFWH...` is labelled "xStock Minter" on Dune and corroborated on-chain, but is not named in xStocks' own docs. See `docs/POLICY.md`.
4. **Unidentified custody is counted as concentration.** JUP's two largest holders (24.8% and 24.5%) are system-owned off-curve addresses that we could not identify, so JUP passes with a top-10 of 64.7% against a 70% limit. A live false veto (WETH, Jupiter Perps custody) was found and fixed on 2026-12-11. Other unlisted custody programs would behave the same way until added with a source.
5. **No real off-peg tokenized-stock incident has been captured.** All four xStocks were within 0.4% of reference at the capture time. The off-peg replay is a real memecoin incident (ZCAT).
6. **Price reference for long-tail coins can be circular.** Now reported as weak evidence and never a veto, so a manipulated pool with no independent reference is not caught by Gate 3. Gates 0-2 still apply.
7. **Single-process design.** The signer and the agent code run in one Node process. The agent has no access to the key through any tool, but this is not process isolation.
8. **Public HTTP API calls to `/api/preflight` are rate limited per IP only.** There is no global CoinGecko credit budget.
9. **Groq free tier.** Per-minute 429s occur in practice and the retry path handled them in 3 of 4 live runs. The daily-limit and model-fallback paths have not been triggered by a real response.

## Fixed after the 2026-12-10 audit
- Replayed evidence could pass the signing check. The signer now refuses any evidence whose mode is not `live`.
- Anonymous callers could request settlement through `/api/preflight`. It now requires `PFCB_ADMIN_TOKEN`.
- The holder gate could be bypassed by parking supply in an unidentified PDA. Unidentified controlled accounts are now counted.
- The holder gate vetoed tokenized stocks because of the issuer wallet. A sourced allowlist entry fixes it.
- A circular price reference was presented as a cross-check. It is now flagged as weak evidence.
- The evidence hash was not reproducible outside JavaScript. RFC 8785 is documented and checked with an independent library.
- Settlement tests were silently skipped without a validator. `npm run test:chain` starts and stops its own.
- WETH false veto: pooled custody owned by Jupiter Perps was missed by a name-filtered program list. All 106 Jupiter venue programs are now used.
