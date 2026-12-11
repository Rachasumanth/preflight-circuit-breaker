# Devnet settlement evidence

Run 2026-12-11 07:12 to 07:20 UTC against the deployed site (https://preflight.100-49-174-38.sslip.io), signer `DU4kHhJuMC3fQcJmr3NodzYdh57aMRKSjdY7TmxYinN8`, vault `8mxGHFv35ub3yXmjjtqKBwtrsXcHwuFrBWrWtPYaFmiM`. Four live LLM-agent runs (Groq `openai/gpt-oss-120b`), eight approved trades, eight settled transactions.

| Token | Notional | Scenario | Transaction (Solana Explorer, devnet) |
|---|---|---|---|
| WIF | $22,361 | LLM agent: $40,000 refused, safe size $22,361, re-planned, approved | [5H3dSKfdBKBu...](https://explorer.solana.com/tx/5H3dSKfdBKBuubM8a4tt8YRhzo1NZZu5B8CQzdjSRdae2VCNsYLepWayWxd4dARTfwf32uJZXAeBjaj4vEuWcsin?cluster=devnet) |
| JUP | $800 | treasury sweep | [4KVG3XZKjwQM...](https://explorer.solana.com/tx/4KVG3XZKjwQMuaXE3itbm5C5fGeu5rdqWpcFvo9h1keiM5giLNGrsFBN2Gza2T2sUaJh5tFFxdXUrpSBnzR2dT9T?cluster=devnet) |
| NVDAx | $1,200 | treasury sweep | [DWht4S6i1FHT...](https://explorer.solana.com/tx/DWht4S6i1FHTRWBL1xbymJ2y9pVthvPMfsbvEhgzkBXx4QaqM7zd6yF45RqMtSH9xSXYmuqcrgoQMZ29VJEroeF?cluster=devnet) |
| SPYx | $800 | treasury sweep | [48GDTB31J3EV...](https://explorer.solana.com/tx/48GDTB31J3EVGZTFDVzft1NyzS8nYMQ2faDWhSynQad8mnyqw6Wcc5jtZ5YsVRKhdgjWGPEWh1453gMCGJHYxUqQ?cluster=devnet) |
| NVDAx | $1,000 | tokenized stock scenario | [4j3a4KBEs9DD...](https://explorer.solana.com/tx/4j3a4KBEs9DDkQsCmSsr1jMKRNbyPrxbqh7gcRfNepxCe7hXY1EgCsGD4HEX5babq6hPdh4vudkUY8zaiZRrBarm?cluster=devnet) |
| TWO | $300 | trending hunt | [nyPNgW7qs4ZK...](https://explorer.solana.com/tx/nyPNgW7qs4ZKfXfw9LPTTPezxvNbh9aZfd3UqJ23q9zt8G1y1bghJTtgkCYVmSYkWkbCzDVijpbr7siqxLppiUz?cluster=devnet) |
| STONK | $300 | trending hunt | [rqGrYe8786wP...](https://explorer.solana.com/tx/rqGrYe8786wPDSMsaKuFYTRkJceoGUPsQHGz5xov31MTEc6ds3wUgEYZ6uSiSXgbQdKPzeaokuupk1SbbRhzpj2?cluster=devnet) |
| QEPE | $300 | trending hunt (weak price reference: caveat shown) | [5Q1dCBAVswqx...](https://explorer.solana.com/tx/5Q1dCBAVswqxvZWarRwZEEPNS3LHxUzerdbZ2nbenEDiuoZACEm7aqQfWPAB7BLyddgG1qCzmyKVpGngZDeW9SZN?cluster=devnet) |

## What was checked, and how
For **each** of the eight transactions:
1. `getTransaction` on the public devnet RPC (`api.devnet.solana.com`) shows it confirmed with `err: null`, signed by the signer, with two instructions in the same transaction: an `spl-memo` and a `system` transfer to the vault.
2. The transfer equals `notional x 100` lamports (`DEMO_LAMPORTS_PER_USD`): for example $22,361 became 2,236,100 lamports.
3. `python3 scripts/verify_jcs.py <signature>` downloads the evidence bundle, canonicalizes it with the third-party `jcs` library (RFC 8785), takes SHA-256, and requires it to equal both the server's hash and the Memo `pfcb:v1:<hash>` read from the chain. All eight printed `VERIFIED (hash and on-chain memo)`.

Vetoed trades in the same runs (WETH before the fix below, MOONCAT, CASH, bob) produced no transaction. Across all 20 stored evidence records, no non-APPROVED verdict has a transaction signature.

## What this does not show
- These are devnet transactions. The transfer is a demo notional to our own vault, not a swap: Jupiter has no devnet liquidity. The mainnet swap path has not been run with funds.
- The data behind each verdict is live mainnet CoinGecko and Jupiter data.

## Problem found by this run
The sweep run vetoed Wormhole WETH for holder concentration (65.5%). The account was owned by Jupiter Perps (JLP pool custody), which an earlier name-filtered program list missed. Fixed in commit `0a6a73e` and covered by a regression test; WETH is now approved on the live site.

## Groq rate limits
Three of the four runs (sweep, stock, trending) hit real per-minute 429s repeatedly; the WIF run did not. The client waited and retried (up to 3 attempts per model) and all four runs completed. No model fallback or scripted planner was needed.
