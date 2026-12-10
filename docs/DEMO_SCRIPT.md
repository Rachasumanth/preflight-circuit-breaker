# Demo script (target 2:45, hard limit 3:00)

URL for every scene: **https://preflight.100-49-174-38.sslip.io**. Screen: browser at 1280x800, zoom 100%. Narration is written to be read at a calm pace (about 150 words per minute). Total about 400 words.

## Before recording (checklist)
1. `curl -s https://preflight.100-49-174-38.sslip.io/api/health` shows `"ok":true`, `llm` set, `replay_incidents: 7`.
2. **Check `signer_balance_sol`.** If it is above 0, scene 4 ends with a real devnet settlement. If it is 0, use the "unfunded" line in scene 4 and do not claim a settlement.
3. Do one dry run of scene 4 first. It uses the live market and an LLM, so wording and the safe size change from run to run. Re-record the scene if the run errors.
4. Keep `.env`, `keys/` and any terminal with keys off screen.

## Scene 1: the failure mode (0:00 to 0:30)
**Click:** open the URL. Click **[CAPTURED REAL INCIDENT REPLAY]**. Click **CATTRUST: ghost TVL**. Planner: **Scripted fallback**. Click **Run agent**.
**Show:** the verdict card: `VETO_TOXIC`, liquidity row.
**Say:** "Autonomous trading agents fail on long-tail tokens in a quiet way. The price looks normal and the pool looks deep. This is a real token captured today. CoinGecko advertises over seven hundred thousand dollars of liquidity. Live Jupiter quotes show only eighteen dollars can trade inside a two percent price impact. An unguarded agent would just execute. The Circuit Breaker vetoes it and shows the numbers."

## Scene 2: more traps, same engine (0:30 to 1:05)
**Click:** run **ZCAT: off-peg price**, then **drooling: ticker impostor**.
**Say:** "These are real snapshots, labeled with their capture time, replayed through the same engine. Here Jupiter would fill at ten point seven percent above CoinGecko's price. Here the ticker belongs to a different, higher-ranked Solana asset, so this mint is an impostor. Every veto comes from CoinGecko data and says exactly why."

## Scene 3: it works on legitimate assets (1:05 to 1:30)
**Click:** run **TSLAx: tokenized stock**.
**Show:** four green gates, then point at the price row.
**Say:** "A tokenized Tesla share passes. The price check uses the median of seventy-six fresh off-Solana venues from CoinGecko's RWA data, not the pool being traded, so this is a real cross-venue check. When a reference is not independent, the UI labels it weak evidence and it cannot veto."

## Scene 4: the live agent re-plans (1:30 to 2:15)
**Click:** **[LIVE MAINNET MODE]**. Click **Oversized order**. Planner: **LLM agent**. Click **Run agent**.
**Show:** the trace: refusal with `safe_max_usd_size`, the re-plan line, the second verdict.
**Say:** "Now a live agent. Its portfolio manager demands a forty thousand dollar buy. The Circuit Breaker refuses and returns the largest size it can verify inside the ceiling. The agent reads that number, re-plans at the smaller size, resubmits and is approved. The language model never holds the key and cannot override a verdict."
**If funded, add:** "The Circuit Breaker signs the transaction itself and settles on Solana devnet. The link opens the transaction."
**If unfunded, add instead:** "Settlement is skipped on this server because the devnet signer has no SOL right now. Verdicts and evidence are still produced."

## Scene 5: proof (2:15 to 2:40)
**Click:** **Open evidence & verify** on the approved verdict, then **Re-Hash & Verify Against Onchain Memo**.
**Say:** "Every verdict is hashed over the exact CoinGecko and Jupiter data behind it. Approved trades carry that hash in a Memo instruction in the same transaction. This button recomputes the hash in your browser. You can also check it independently in Python with an RFC 8785 library, using the script in the repo."

## Scene 6: close (2:40 to 2:50)
**Show:** the README MCP section or the arena header.
**Say:** "It also runs as an MCP server, so any agent can call it as a guardrail before it trades. Pre-Flight Circuit Breaker. Market data by CoinGecko."

## Recording notes
- The replay scenes are deterministic. Only scene 4 depends on live data and the LLM.
- Do not say "partnered with CoinGecko" or "official data partner" (attribution guide).
- If the LLM is rate limited, the trace says so and switches model or planner. Say what is on screen; do not call a scripted run an LLM run.
