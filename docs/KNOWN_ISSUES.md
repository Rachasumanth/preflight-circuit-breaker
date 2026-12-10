# Known issues (from the post-build audit, 2026-12-10)

Fixed in this commit: replayed evidence could pass the signing check; anonymous callers could request settlement via `POST /api/preflight {settle:true}`; replay arena runs requested settlement; default settlement cap was $100,000; `package.json` referenced a missing script.

Open. These are policy decisions, not bugs with one obvious fix:

1. **Holder gate can be bypassed.** Holders that are off-curve PDAs or program-owned are excluded from concentration, so supply parked in an attacker-controlled PDA is not counted (reproduced: 90% of supply in a PDA passes with top1 = 1%). Excluded classes need to be restricted to positively identified AMM/pool accounts.
2. **Holder gate vetoes tokenized stocks.** One non-pool wallet (`S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS`) holds 39.7% of TSLAx and 78.9% of AAPLx, so both are vetoed. It is likely issuer or market-maker inventory but CoinGecko does not label it.
3. **Price gate is partly circular for long-tail tokens.** When CoinGecko has no aggregated price, the reference is the deepest CoinGecko pool, which Jupiter also routes through (true for all 6 captured incidents). Such a pass is weak evidence. The gate's `reference_source` metric says which kind was used.
4. **Evidence hash is reproducible only with RFC 8785 (JCS) number formatting.** Plain `json.dumps` gives different bytes (`1.88e-06` vs `0.00000188`). Use a JCS library or `scripts/verify.ts`.
5. **Devnet settlement has not landed on a public cluster.** The signer is unfunded (faucets closed). Verified only on a local validator.
6. **Public URL is a quick tunnel** and changes when the tunnel restarts.
