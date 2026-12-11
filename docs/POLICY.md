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
- Fewer than 5 holders returned, or a snapshot older than 1 hour: `REFUSED_UNVERIFIABLE`.
- Cost of the rule: a legitimate protocol custody account we cannot identify is counted. On 2026-12-11, JUP's two largest holders are system-owned off-curve addresses (24.8% and 24.5%) that we could not identify, so JUP passes with a top-10 of 64.7% against a 70% limit. Adding an address to the allowlist needs a cited source.
- A live false positive found and fixed on 2026-12-11: Wormhole WETH (`7vfCXTUX...`) was vetoed because 65.5% sat in an account owned by Jupiter Perps (`PERPHjGB...`), the JLP pool custody. The first program list had been filtered by name and kept 44 of Jupiter's 106 venue programs; it now uses all of them, with a regression test.
- The verdict explanation says how many unidentified holders were counted. Limit: a counted "wallet" can still be an exchange or treasury. The gate does not parse CLMM LP NFT positions.

#### Allowlist (`src/policy/allowlist.ts`)
| Address | Kind | Sources | Confidence |
|---|---|---|---|
| `S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS` | Tokenized-stock issuer inventory (xStocks) | (1) Dune query "xStock Holder" (dune.com/queries/5444323) labels it "xStock Minter" and excludes it from holder analysis. (2) On-chain, 2026-12-10: it is the `scaledUiAmountConfig` authority of the TSLAx (`XsDoVfqe...`) and AAPLx (`XsbEhLAt...`) Token-2022 mints. (3) On-chain, 2026-12-10: it owns 4,495 Token-2022 accounts across many xStocks mints. (4) docs.xstocks.fi/developers confirms Solana xStocks are Token-2022 with the Scaled UI extension. | Community-labelled and corroborated on-chain. Not named in the xStocks docs themselves. |

Why an address-level exemption cannot be abused: it exempts one specific address that a token deployer does not control. Naming that address as an authority on a scam mint exempts nothing of the attacker's, because the attacker's own wallet is still counted. Without this entry, TSLAx (39.7% in that wallet) and AAPLx (78.9%) were vetoed.

### Gate 2: Ghost liquidity and slippage ceiling
Source: CoinGecko pool TVL (`/tokens/{mint}/pools`, sum of `reserve_in_usd`) and live Jupiter USDC to token quotes at $10, $100, $500, $2k, $10k, $50k, plus up to 2 bisections inside the first bracket that crosses the ceiling, plus an exact quote at the order size.
- Price impact at size S = (price(S) / price($10) - 1). Ceiling **2%**.
- `safe_max_usd_size` = largest quoted size inside the ceiling (lower bound; the evidence lists every quote).
- Order above the ceiling: `REFUSED_OVERSIZE` with `safe_max_usd_size`.
- Ghost ratio = (advertised TVL x 0.0102) / safe_max. The factor is the order size that moves a constant-product pool 2%, about 1.02% of TVL. A ratio of **5x or more**, with TVL of $20k or more and depth below the $50k ladder top, is `GHOST_TVL`.
- No pool TVL, no route, or no quote at the order size: `REFUSED_UNVERIFIABLE`.

### Gate 3: Cross-venue price deviation
- **Independent references** (can veto):
  - Ordinary coins: Jupiter price at $10 vs CoinGecko global price (`/simple/price?ids=<coingecko_coin_id>`). Veto above **5%**. Reference older than 15 min: `REFUSED_UNVERIFIABLE`.
  - Tokenized stocks (`rwa_id` set): median of non-stale, non-anomalous, off-Solana venues from `/rwas/{id}/tickers?depth=true`. Needs at least 3 such venues (otherwise the market is probably closed and the verdict is `REFUSED_UNVERIFIABLE`). Veto above **3%**.
- **Weak evidence** (cannot veto): when CoinGecko has no aggregated price and the reference is its onchain token price or the deepest CoinGecko pool, and that pool is one Jupiter routes through, the comparison is circular. The gate passes with `evidence: "weak"` and reason `UNVERIFIABLE_REFERENCE`. The UI shows a WEAK EVIDENCE badge, the verdict lists it under `caveats`, and the agent is told. The other gates still decide. Of the 6 incidents captured before this rule, 3 (clean, ghost, impostor) rested on a circular reference.

## Evidence bundle and hash
`{ policy_version, timestamp_utc, coingecko_payloads, jupiter_quotes, agent_intent, verdict, final_order_size }`. Canonicalized per **RFC 8785 (JSON Canonicalization Scheme)**: keys sorted by UTF-16 code unit, no whitespace, numbers serialized as ECMAScript does (`1.88e-06` becomes `0.00000188`), then SHA-256 over the UTF-8 bytes. Memo text: `pfcb:v1:<hex>`. The bundle cannot contain its own transaction signature, so the signature is stored beside it.

Reproduce it without our code (`pip install jcs`):

```python
import hashlib, json, jcs, urllib.request
ev = json.load(urllib.request.urlopen("https://preflight.100-49-174-38.sslip.io/api/evidence/<hash-or-tx-signature>"))
print(hashlib.sha256(jcs.canonicalize(ev["bundle"])).hexdigest() == ev["hash"])
```

`scripts/verify_jcs.py` does this and also compares the result with the Memo in the Solana transaction. Checked on 2026-12-10: the `jcs` library reproduced 7 of 7 stored bundles, while plain `json.dumps(sort_keys=True, separators=(",",":"))` failed 4 of 7 because of number formatting. `jq -cS .` only re-emits the stored canonical text, so it checks nothing independently.

Thresholds come from `docs/CALIBRATION.md`.
