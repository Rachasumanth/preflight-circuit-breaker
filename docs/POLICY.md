# Policy v1 (`pfcb-policy-v1.0`)

The Circuit Breaker is a pure function of evidence. No LLM, clock, or randomness decides a verdict. The policy lives in `src/policy/policy.ts`; the same file is imported by the tests. Every verdict stores the policy version and every number behind it.

## Verdicts

| Verdict | Meaning | Signer |
|---|---|---|
| `APPROVED` | Every gate passed. | Signs and broadcasts. |
| `REFUSED_OVERSIZE` | Only the 2% impact ceiling failed. Returns `safe_max_usd_size`. | Never signs. |
| `VETO_TOXIC` | At least one gate found a trap (spoofed ticker, ghost TVL, concentration, off-peg). | Never signs. |
| `REFUSED_UNVERIFIABLE` | Evidence was missing, stale or failed to load. The system fails closed. | Never signs. |

Precedence when several gates disagree: `VETO_TOXIC` > `REFUSED_UNVERIFIABLE` > `REFUSED_OVERSIZE` > `APPROVED`.

## Gates

### Gate 0: Identity
Source: `/onchain/networks/solana/tokens/{mint}/info`, `/search?query=<ticker>`, `/coins/{id}`.
- Claimed ticker must equal CoinGecko's ticker for the mint (case and `$` ignored): else `SPOOFED_TICKER`.
- If a higher-ranked CoinGecko coin has the same ticker, a different `coingecko_coin_id`, and a Solana contract other than this mint: `SYMBOL_COLLISION` (impostor).
- `is_honeypot` flag: `HONEYPOT_FLAG`.

### Gate 1: Top-Holder Concentration
Source: `/onchain/networks/solana/tokens/{mint}/top_holders?holders=40` (up to 40 holders).
- Removes addresses that are CoinGecko pool addresses, Jupiter route `ammKey`s, program-owned accounts (Solana RPC `getMultipleAccounts`), or off-curve PDAs.
- Vetoes if the largest remaining wallet exceeds **35%** of supply or the top 10 exceed **70%**.
- Fewer than 5 holders returned, or a snapshot older than 1 hour: `REFUSED_UNVERIFIABLE`.
- Limit: a remaining "wallet" can still be an exchange, treasury or issuer reserve. We label the gate "Top-Holder Concentration" because that is what it measures. It does not parse CLMM LP NFT positions.

### Gate 2: Ghost liquidity and slippage ceiling
Source: CoinGecko pool TVL (`/tokens/{mint}/pools`, sum of `reserve_in_usd`) and live Jupiter USDC to token quotes at $10, $100, $500, $2k, $10k, $50k, plus up to 2 bisections inside the first bracket that crosses the ceiling, plus an exact quote at the order size.
- Price impact at size S = (price(S) / price($10) - 1). Ceiling **2%**.
- `safe_max_usd_size` = largest quoted size inside the ceiling (lower bound; the evidence lists every quote).
- Order above the ceiling: `REFUSED_OVERSIZE` with `safe_max_usd_size`.
- Ghost ratio = (advertised TVL x 0.0102) / safe_max. The factor is the order size that moves a constant-product pool 2%, about 1.02% of TVL. A ratio of **5x or more**, with TVL of $20k or more and depth below the $50k ladder top, is `GHOST_TVL`.
- No pool TVL, no route, or no quote at the order size: `REFUSED_UNVERIFIABLE`.

### Gate 3: Cross-venue price deviation
- Ordinary tokens: Jupiter price at $10 vs CoinGecko global price (`/simple/price`, falling back to `/simple/token_price/solana`, then the deepest CoinGecko pool). Veto above **5%**. Reference older than 15 min: `REFUSED_UNVERIFIABLE`.
- Tokenized stocks (`rwa_id` set): median of non-stale, non-anomalous, off-Solana venues from `/rwas/{id}/tickers?depth=true`. Needs at least 3 such venues (otherwise the market is probably closed and the verdict is `REFUSED_UNVERIFIABLE`). Veto above **3%**.

## Evidence bundle and hash
`{ policy_version, timestamp_utc, coingecko_payloads, jupiter_quotes, agent_intent, verdict, final_order_size }`. Canonical JSON (sorted keys, no whitespace) hashed with SHA-256. Memo text: `pfcb:v1:<hex>`. The bundle cannot contain its own transaction signature, so the signature is stored beside it.

Thresholds come from `docs/CALIBRATION.md`.
