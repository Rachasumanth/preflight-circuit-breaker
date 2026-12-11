# Policy v1.1 (`pfcb-policy-v1.1`)

The Circuit Breaker is a pure function of evidence. No LLM, clock, or randomness decides a verdict. The policy lives in `src/policy/policy.ts`; the same file is imported by the tests. Every verdict stores the policy version and the CoinGecko, Jupiter and Solana RPC evidence it used, with the gate metrics derived from it. The holder gate can be recomputed from a stored bundle alone (`src/engine/recompute.ts`). Changes from v1.0 are listed at the end.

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
- `is_honeypot` flag `true`/`"yes"`: `HONEYPOT_FLAG` (veto). CoinGecko returns `"unknown"` for nearly every token (all 7 original captures and 67 of 67 calibration tokens), so a non-`no` value is shown on the card as `HONEYPOT_UNKNOWN` instead of passing silently. The exit-route check in Gate 2 is what actually tests whether a token can be sold.
- Mint or freeze authority. CoinGecko reports `yes`, `no`, or `null` (not reported). Where it reports nothing, the mint account is read from Solana and used instead, but only if it parses as an SPL mint (a wallet, a missing account or an RPC error is "unknown", never "no authority"); the card then carries `AUTHORITY_FROM_CHAIN`. A live authority on a token **without** a CoinGecko coin listing is `LIVE_AUTHORITY` (veto). On a listed asset it is `ISSUER_AUTHORITY`, a note on the card (tokenized stocks, bridged and LP tokens legitimately keep authorities; all eight live-authority tokens in the calibration sample were listed). An authority that neither source can answer is `AUTHORITY_UNKNOWN`: a note for a listed coin, and `REFUSED_UNVERIFIABLE` for an unlisted one. Token-2022 extensions are listed on the card but not scored.

### Gate 1: Top-Holder Concentration
Source: `/onchain/networks/solana/tokens/{mint}/top_holders?holders=40` (up to 40 holders) and Solana RPC `getMultipleAccounts` (owner program of each holder).

A holder is **excluded** from the concentration count only when it is positively identified as one of:

| Class | How it is verified |
|---|---|
| `pool_address` | The address is a pool that CoinGecko lists for this token (`/tokens/{mint}/pools`). |
| `amm_key` | The address is an `ammKey` in a live Jupiter route for this token. |
| `amm_owned` | The account is owned by one of the 106 venue programs in Jupiter's own `program-id-to-label` list (`src/policy/amm-programs.ts`), which includes AMMs, bonding curves and Jupiter Perps (JLP pool custody). Only that program can create such an account, so it is protocol custody. |
| `amm_authority_pda` | The address equals the PDA derived from a known AMM program id and seed (Raydium AMM v4 `amm authority`, Raydium CPMM `vault_and_lp_mint_auth_seed`). Computed at start-up, not taken from a list. |
| `issuer_allowlist` | The address is on the sourced allowlist below. |
| `burn_sink` | The Solana incinerator address. |

**Everything else is counted**, including off-curve PDAs and program-owned accounts of unknown programs (`unidentified_controlled`). This closes a bypass that the audit reproduced: 90% of supply parked in an attacker-controlled PDA used to be excluded and passed with top-1 = 1%. A regression test covers it.

- Vetoes if the largest counted holder exceeds **35%** of supply or the top 10 exceed **70%**.
- **Established-coin exception.** If the coin is CoinGecko-listed with market-cap rank **150 or better**, 24 h volume of **$10M or more**, a top holder at **60% or less** and a top 10 at **90% or less**, the breach is shown as `LISTED_CONCENTRATION` with its numbers and does not block (RAY, USDT). Anything outside those four limits, and every unlisted token, keeps the veto (TRUMP, BP, CASH, CARDS, YZY, jellyjelly, USDA). Market rank alone is not enough: it would have softened TRUMP at 68.6%. The limits come from 12 live breaches and are fitted to them; the data and the cost are in `docs/CALIBRATION.md`.
- Fewer than 5 holders returned, or a snapshot older than 1 hour: `REFUSED_UNVERIFIABLE`.
- Cost of the rule: a legitimate protocol custody account we cannot identify is counted. On 2026-12-11, JUP's two largest holders are system-owned off-curve addresses (24.8% and 24.5%) that we could not identify, so JUP passes with a top-10 of 64.7% against a 70% limit. Adding an address to the allowlist needs a cited source.
- A live false positive found and fixed on 2026-12-11: Wormhole WETH (`7vfCXTUX...`) was vetoed because 65.5% sat in an account owned by Jupiter Perps (`PERPHjGB...`), the JLP pool custody. The first program list had been filtered by name and kept 44 of Jupiter's 106 venue programs; it now uses all of them, with a regression test.
- The verdict explanation says how many unidentified holders were counted. Limit: a counted "wallet" can still be an exchange or treasury. The gate does not parse CLMM LP NFT positions.

#### Allowlist (`src/policy/allowlist.ts`)
| Address | Kind | Sources | Confidence |
|---|---|---|---|
| `S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS` | Tokenized-stock issuer inventory (xStocks) | (1) Dune query "xStock Holder" (dune.com/queries/5444323) labels it "xStock Minter" and excludes it from holder analysis. (2) On-chain, 2026-12-10: it is the `scaledUiAmountConfig` authority of the TSLAx (`XsDoVfqe...`) and AAPLx (`XsbEhLAt...`) Token-2022 mints. (3) On-chain, 2026-12-10: it owns 4,495 Token-2022 accounts across many xStocks mints. (4) docs.xstocks.fi/developers confirms Solana xStocks are Token-2022 with the Scaled UI extension. | Community-labelled and corroborated on-chain. Not named in the xStocks docs themselves. |

Why an address-level exemption cannot be abused: it exempts one specific address that a token deployer does not control. Naming that address as an authority on a scam mint exempts nothing of the attacker's, because the attacker's own wallet is still counted. Without this entry, TSLAx (39.7% in that wallet) and AAPLx (78.9%) were vetoed.

### Gate 2: Liquidity (depth, ghost TVL, exit, activity)
Source: CoinGecko pool TVL, 24-hour volume and trade counts (`/tokens/{mint}/pools`) and Jupiter USDC to token quotes.

- **Quote ladder:** $10, $100, $500, $2k, $10k, $50k, then the order size if larger. At the first size that crosses the ceiling, the bracket is narrowed by interpolating on the measured impact (at most 5 more quotes) until it is within 2% of its lower end or $50. Price impact at size S = price(S) / price($10) - 1. Ceiling **2%**.
- **`safe_max_usd_size`** is the largest quoted size inside the ceiling. It is a **lower bound**: the card reports `safe_max_precision_pct`, the gap between it and the first quote that failed. Only a size refusal (`REFUSED_OVERSIZE`) carries one; vetoes and unverifiable results do not.
- **Ghost ratio** = (advertised TVL x 0.0102) / safe size, where 0.0102 is the share of a constant-product pool that moves it 2%. 5x or more, with TVL of $20k or more, is `GHOST_TVL`. When the whole ladder is inside the ceiling the engine sends one probe quote at the TVL-implied size (up to $2M) so the check still runs. If proving the depth would need a larger probe, the card says "not testable" instead of guessing.
- **Exit route:** the tokens a $500 buy receives are quoted back to USDC. No route is `NO_EXIT_ROUTE` (veto). A round-trip loss above **25%** is `EXIT_LOSS_TOO_HIGH` (veto). A missing sell quote in live mode is `REFUSED_UNVERIFIABLE`. Captures made before v1.1 have none and show `EXIT_NOT_RECORDED`.
- **Dormant pool:** TVL of $100k or more with TVL/24h-volume of **500x** or more is `DORMANT_POOL` (veto). Calibration: three pools at 7,000x to 13,000x, next highest about 100x.
- **Jupiter `priceImpactPct`** is recorded. Exactly `1.0` means "unknown" (it appears on every unsellable pool). It never decides a verdict by itself.
- No pool TVL, no route, or no quote at the order size: `REFUSED_UNVERIFIABLE`.

### Gate 3: Cross-venue price deviation
- **Independent references** (can veto):
  - Ordinary coins: Jupiter price at $10 vs CoinGecko global price (`/simple/price?ids=<coingecko_coin_id>`). Veto above **5%**. Reference older than 15 min: `REFUSED_UNVERIFIABLE`.
  - Tokenized stocks (`rwa_id` set): median of non-stale, non-anomalous, off-Solana venues from `/rwas/{id}/tickers?depth=true`. Needs at least 3 such venues (otherwise the market is probably closed and the verdict is `REFUSED_UNVERIFIABLE`). Veto above **3%**.
- **Weak evidence** (cannot veto): when CoinGecko has no aggregated price and the reference is its onchain token price or the deepest CoinGecko pool, and that pool is one Jupiter routes through, the comparison is circular. The gate passes with `evidence: "weak"` and reason `UNVERIFIABLE_REFERENCE`. The UI shows a WEAK EVIDENCE badge, the verdict lists it under `caveats`, and the agent is told. The other gates still decide. Of the 6 incidents captured before this rule, 3 (clean, ghost, impostor) rested on a circular reference.

## Evidence bundle and hash
`{ policy_version, timestamp_utc, coingecko_payloads, jupiter_quotes, jupiter_exit_quote, solana_rpc, agent_intent, verdict, final_order_size }`. `jupiter_exit_quote` is the sell-side quote; `solana_rpc` holds the holder owner map and, when CoinGecko did not report an authority, the mint account read from chain. Canonicalized per **RFC 8785 (JSON Canonicalization Scheme)**: keys sorted by UTF-16 code unit, no whitespace, numbers serialized as ECMAScript does (`1.88e-06` becomes `0.00000188`), then SHA-256 over the UTF-8 bytes. Memo text: `pfcb:v1:<hex>`. The bundle cannot contain its own transaction signature, so the signature is stored beside it.

Reproduce it without our code (`pip install jcs`):

```python
import hashlib, json, jcs, urllib.request
ev = json.load(urllib.request.urlopen("https://preflight.100-49-174-38.sslip.io/api/evidence/<hash-or-tx-signature>"))
print(hashlib.sha256(jcs.canonicalize(ev["bundle"])).hexdigest() == ev["hash"])
```

`scripts/verify_jcs.py` does this and also compares the result with the Memo in the Solana transaction. Checked on 2026-12-10: the `jcs` library reproduced 7 of 7 stored bundles, while plain `json.dumps(sort_keys=True, separators=(",",":"))` failed 4 of 7 because of number formatting. `jq -cS .` only re-emits the stored canonical text, so it checks nothing independently.

Thresholds come from `docs/CALIBRATION.md`.


## Changes in v1.1 (2026-12-11)
Found by a judge-style review and live testing: the "clean liquid trade" XAUT (Tether Gold) advertised $897M TVL with 16 trades in 24 hours and **cannot be sold back at any size**; the v1.0 gates approved it. v1.1 adds the exit-route and dormant-pool checks, keeps the ghost check active when the ladder caps, reports authorities and the honeypot flag honestly, bisects the safe size to a stated precision, stores the Solana RPC owner map in the bundle, and returns a safe size only on size refusals. Evidence: `docs/CALIBRATION.md`, `tests/policy.test.ts`, `tests/replay.test.ts`.
