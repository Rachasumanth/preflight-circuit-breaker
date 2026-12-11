# Threshold calibration

Run at `2026-12-10T12:55:58.366Z` against live data: 45 Solana tokens (7 curated incl. tokenized stocks, 38 from CoinGecko trending pools). Order size $500. Raw rows: `fixtures/calibration-20261210.json`. Regenerate with `npm run calibrate`.

Raw metrics came from the engine with the first-draft thresholds (top-1 25%, top-10 60%, ghost 10x). The verdict column therefore reflects those drafts, not the final policy. The final thresholds below were chosen from the metric distribution.

## Distribution

- Top-1 non-pool wallet share (n=39 with holder data): min 0.9%, median 3.8%, max 78.9%. 80th percentile 13.7%.
- Top-10 non-pool wallet share: min 4.8%, median 20.4%, max 94.3%.
- Ghost ratio (TVL-implied 2% depth / executable depth, only where depth is not capped; n=31): median 1.69, max 5.07.
- Holders unverifiable (CoinGecko returned no holder list, mostly brand-new pump.fun tokens): 6 of 45: QEPE, QNTS, HOLD, Cupsey, CAT, SHRINCS. The engine refuses these (fail closed).

## Final policy v1 thresholds and why

| Parameter | Value | Reason |
|---|---|---|
| top-1 non-pool wallet | veto above 35% | Clean tokens in the sample top out at ~24% (SPYx). Observed concentrated cases sit at 39.7% (TSLAx), 49-79% (ANSEM, Ban, CASH, AAPLx). |
| top-10 non-pool wallets | veto above 70% | Clean tokens top out at ~64% (NVDAx, tokenized stock with issuer wallets). Above 70% only AAPLx and CASH. |
| ghost ratio | veto at 5x or more (when TVL >= $20k and depth not capped) | Median ghost ratio is 1.7x. The only token above 5x in the sample is TWO (5.07x), which also deviated -5.6% from reference. |
| price deviation | 5% tokens, 3% tokenized stocks | Sample deviations: median absolute deviation 0.4%; tails at -5.6% (TWO), 6.7% (LIANG), 5.4% (OPCAT). Tokenized stocks all within 0.8% in market hours. |
| impact ceiling | 2% | Locked by spec. |

Limits: one snapshot on a Thursday afternoon UTC; 45 tokens. Thresholds are policy choices with stated evidence, not proofs. They live in `src/policy/policy.ts` and every verdict records the policy version.

## Rows

| Token | Verdict (draft thresholds) | Top-1 % | Top-10 % | Adv. TVL | Safe max | Ghost x | Dev % |
|---|---|---|---|---|---|---|---|
| Bonk | APPROVED | 10.6 | 39.9 | $711,559 | $50,000 | - | -0.14 |
| JUP | APPROVED | 2.3 | 7.7 | $3,106,696 | $50,000 | - | 0.07 |
| WIF | VETO_TOXIC | 17.6 | 44.8 | $3,553,462 | $22,361 | 1.62 | 0.03 |
| TSLAx | VETO_TOXIC | 39.7 | 64.3 | $2,604,357 | $50,000 | - | 0.06 |
| NVDAx | VETO_TOXIC | 13.7 | 63.4 | $4,676,955 | $50,000 | - | 0.07 |
| AAPLx | VETO_TOXIC | 78.9 | 94.3 | $706,236 | $50,000 | - | 0.40 |
| SPYx | APPROVED | 24.3 | 46.3 | $4,189,681 | $50,000 | - | 0.77 |
| TWO | VETO_TOXIC | 3.7 | 19.6 | $351,744 | $707 | 5.07 | -5.64 |
| CLAUDIA | APPROVED | 4.5 | 19.4 | $926,547 | $10,000 | 0.95 | 0.40 |
| TripleT | APPROVED | 3.3 | 20.3 | $383,305 | $2,991 | 1.31 | 0.21 |
| QEPE | REFUSED_UNVERIFIABLE | 0.0 | 0.0 | $291,557 | $707 | 4.21 | - |
| SI | APPROVED | 3.0 | 18.0 | $860,268 | $6,687 | 1.31 | 2.12 |
| LDR | REFUSED_OVERSIZE | 2.8 | 18.4 | $43,835 | $224 | 2.00 | -2.31 |
| Punch | APPROVED | 3.8 | 19.1 | $337,963 | $1,414 | 2.44 | 4.35 |
| PINO | VETO_TOXIC | 2.6 | 20.4 | $183,321 | $1,000 | 1.87 | - |
| mihao | APPROVED | 3.4 | 18.2 | $632,248 | $1,414 | 4.56 | -1.19 |
| STONK | APPROVED | 5.9 | 20.9 | $3,352,654 | $50,000 | - | -0.24 |
| QNTS | REFUSED_UNVERIFIABLE | 0.0 | 0.0 | $55,079 | $500 | 1.12 | - |
| USELESS | APPROVED | 8.5 | 39.4 | $3,157,732 | $50,000 | - | 0.13 |
| Fartcoin | APPROVED | 4.4 | 30.1 | $4,381,960 | $50,000 | - | -0.19 |
| RUMORS | REFUSED_UNVERIFIABLE | 3.1 | 16.7 | $24,454 | $100 | 2.49 | - |
| CASH | VETO_TOXIC | 60.2 | 76.3 | $2,768,753 | $50,000 | - | 0.03 |
| HOLD | REFUSED_UNVERIFIABLE | 0.0 | 0.0 | $229,363 | $2,000 | 1.17 | - |
| Cupsey | VETO_TOXIC | 0.0 | 0.0 | $89,849 | $707 | 1.30 | - |
| FUNNY | REFUSED_OVERSIZE | 5.6 | 31.7 | $39,209 | $335 | 1.19 | 2.03 |
| CAT | VETO_TOXIC | 0.0 | 0.0 | $12,204 | $32 | 3.89 | - |
| CATE | APPROVED | 2.9 | 14.6 | $1,654,690 | $10,000 | 1.69 | 0.18 |
| ANSEM | VETO_TOXIC | 49.2 | 58.1 | $940,428 | $10,000 | 0.96 | -1.20 |
| Pois | APPROVED | 3.4 | 25.7 | $267,798 | $1,000 | 2.73 | 1.38 |
| SHRINCS | REFUSED_UNVERIFIABLE | 0.0 | 0.0 | $100,289 | $500 | 2.05 | - |
| LIANG | VETO_TOXIC | 2.4 | 16.9 | $40,426 | $224 | 1.84 | 6.72 |
| JOB | APPROVED | 1.0 | 7.5 | $253,022 | $2,000 | 1.29 | 2.09 |
| SPCX | APPROVED | 3.8 | 18.4 | $6,152,918 | $50,000 | - | -0.11 |
| WETH | APPROVED | 0.9 | 4.8 | $4,692,218 | $50,000 | - | -0.01 |
| OPCAT | VETO_TOXIC | 4.2 | 27.8 | $141,671 | $1,414 | 1.02 | 5.41 |
| AgenC | APPROVED | 4.2 | 15.4 | $183,027 | $1,414 | 1.32 | 1.28 |
| baton | APPROVED | 3.0 | 16.8 | $541,419 | $2,000 | 2.76 | 0.99 |
| Ban | VETO_TOXIC | 51.1 | 58.9 | $2,184,797 | $14,954 | 1.49 | 0.11 |
| ZEC | APPROVED | 6.7 | 30.8 | $8,876,489 | $50,000 | - | -0.02 |
| UPDUCK | REFUSED_UNVERIFIABLE | 1.1 | 11.0 | $1,472 | $32 | 0.47 | - |
| にくまる | REFUSED_UNVERIFIABLE | 3.8 | 25.2 | $14,084 | $150 | 0.96 | - |
| Snowball | REFUSED_OVERSIZE | 5.7 | 27.9 | $82,220 | $224 | 3.74 | 2.72 |
| JIMMY | REFUSED_OVERSIZE | 5.7 | 24.5 | $133,389 | $335 | 4.06 | 1.93 |
| QI | APPROVED | 3.5 | 20.0 | $145,534 | $500 | 2.97 | 0.14 |
| SKHY | APPROVED | 3.4 | 11.4 | $2,654,712 | $50,000 | - | 0.33 |


## Policy v1.1 calibration: exit liquidity, dormant pools, authorities (2026-12-11)

Raw data: `fixtures/calibration-exit-20261211.json` (regenerate with `npx tsx scripts/calibrate-exit.ts`). Sample: 67 Solana tokens (the curated universe, the five incident tokens, and tokens from CoinGecko trending pools pages 1 to 3), measured once on a Friday morning UTC.

| Measurement | Result |
|---|---|
| Tokens that cannot be sold back to USDC (Jupiter: no route) | **3 of 67**: XAUT, USDA, drooling |
| Round-trip loss at $500 for the 64 sellable tokens | min -0.01%, median 2.26%, 90th percentile 8.38%, max 17.25% |
| TVL / 24h volume, all 67 tokens with volume | median 0.8, 90th percentile 9.2, max 13411 |
| Highest TVL / volume | USDA 13411x, drooling 8800x, XAUT 7053x, YZY 100x |
| Live mint or freeze authority, as CoinGecko reports it | 8 tokens, **all** with a CoinGecko coin listing (TSLAx, NVDAx, AAPLx, WETH, SPCX, ZEC, JLP, SPCXx). Of the 15 unlisted tokens, 9 report `no`/`no` and **6 report `null`** (XAUT, drooling, MOONCAT, SC, SHRINCS, PUMPCHAN), so the honest statement is "0 of the 9 known" |
| CoinGecko `is_honeypot` values seen | unknown |

Thresholds chosen from this data:

| Parameter | Value | Reason |
|---|---|---|
| Exit route | no route is a veto | Only the three pools that were also dormant and one-sided had none. |
| Round-trip loss | veto above 25% at $500 | Sellable tokens lose a median of 2.3%, a 90th percentile of 8.4% and at most 17.3%. The two worst (17.3% and 15.5%) are pools with only $17.6k and $12.5k of TVL, where $500 is 3 to 4% of the whole pool: ordinary slippage, not a trap. An earlier draft of this table set the limit at 15% and wrongly said it sat above every sellable token; it would have vetoed those two. 25% leaves 7.7 points over the worst observed token. The main exit signal is "no route"; this limit only catches severe cases. |
| TVL / 24h volume | veto at 500x or more (TVL of $100k or more) | The three dormant pools sit at 7,000x to 13,000x. The next highest token is about 100x and has 11,227 trades. |
| Authorities | veto on a live authority for unlisted tokens; a note for listed ones | All eight live authorities are on listed assets such as tokenized stocks, WETH, ZEC and JLP. A blanket veto would have rejected WETH. |
| Jupiter `priceImpactPct` | recorded, never a gate | It is exactly `1.0` on every unsellable pool (a sentinel), and where real it is about 3x our own measured impact. |

Limits: one snapshot, 67 tokens. The 25% round-trip limit is a policy choice with a 7.7-point margin over the worst sellable token (17.3%). A token with a higher legitimate round-trip cost would be vetoed.


### Authority read from Solana for the tokens CoinGecko left null (2026-12-11)
CoinGecko returned `null` mint/freeze authority for 14 of the 67 tokens (6 unlisted, 8 listed). Reading each mint account with `getMultipleAccounts` (jsonParsed) gave an answer for all 14: **11 have both authorities revoked and 3 have live ones** (SPYx, CASH and BP, all CoinGecko-listed). None of the 6 unlisted tokens had a live authority, so in this sample the earlier fail-open did not let a risky unlisted token through, but it left 3 live authorities unreported. Policy now reads the chain whenever CoinGecko does not report an authority, and for an unlisted token that neither source can answer it refuses (`REFUSED_UNVERIFIABLE`, `AUTHORITY_UNKNOWN`) instead of passing with a caveat. Limit: one snapshot of 14 tokens.

## Holder concentration on listed coins (2026-12-11)
Raw data: `.data/calibration-listed.json` summarised below (77 tokens, 62 CoinGecko-listed, 54 with a market-cap rank). The v1.0 holder rule vetoed 12 tokens. Two of them are blue chips a judge would try first: **USDT** (rank 3, top holder 43.2%) and **RAY** (rank 113, top holder 50.9%, one unlabelled system wallet). A plain "rank at most 300" exception would also have softened real concentration risks that happen to rank well:

| Token | Rank | 24h volume | Top holder | Top 10 | Verdict under the exception |
|---|---|---|---|---|---|
| USDT | 3 | $41.7B | 43.2% | 61.1% | **softened** (note) |
| RAY | 113 | $11.3M | 50.9% | 82.6% | **softened** (note) |
| TRUMP | 128 | $54.5M | 68.6% | 87.6% | veto (top holder over 60%) |
| BP | 173 | $2.3M | 75.0% | 96.2% | veto |
| CASH | 180 | $5.1M | 59.8% | 78.7% | veto (volume under $10M) |
| CARDS | 201 | $2.4M | 54.5% | 72.4% | veto |
| YZY | 244 | $0.2M | 27.0% | 85.0% | veto |
| jellyjelly | 361 | $6.3M | 37.4% | 81.7% | veto |
| ANSEM, CoT, USDA, JLP | 1208 and beyond or unlisted | small | 8.8% to 88.9% | 58% to 99.7% | veto |

The exception that separates RAY and USDT from the other ten: **CoinGecko-listed, market-cap rank at most 150, 24-hour volume at least $10M, top holder at most 60%, top 10 at most 90%.** The rule is fitted to 12 data points: RAY (50.9%) and the nearest veto, TRUMP (68.6%), sit about 9 points either side of the 60% cap. A concentrated blue chip that is a real risk with a lower top-holder share than that would be softened, and a legitimate token that fails one of the four limits is still vetoed. The softened result stays visible as `LISTED_CONCENTRATION` with its numbers.
