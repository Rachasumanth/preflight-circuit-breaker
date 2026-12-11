// Measures, on live data, two things the policy needs: TVL vs 24h volume of each token's pools (CoinGecko), and whether
// the token can be sold back to USDC and at what round-trip loss (Jupiter). Output: .data/calibration-exit.json
import '../src/core/config.js';
import { writeFileSync } from 'node:fs';
import { ROOT } from '../src/core/config.js';
import { DEFAULT_UNIVERSE } from '../src/core/universe.js';
import { LiveSource } from '../src/providers/live.js';
import { USDC_MINT } from '../src/core/config.js';

const src = new LiveSource();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sample: Array<{ mint: string; symbol: string; origin: string }> = DEFAULT_UNIVERSE.map((u) => ({ mint: u.mint, symbol: u.symbol, origin: 'curated' }));
for (const m of [['BqqwjLdgXzNErmpayZ3AahXNfAq9jGdcPLtjFLeNzVAK', 'XAUT'], ['GRLJyF6Mo2dtjMwresV58qC4CBAT5HxUbFRr8LVen7kH', 'USDA'], ['FF1316Kd6P5cJiyYQxu7GaGheKYiMwqn3AzKSD7PwU76', 'drooling'], ['HcRLc9VDgjLeK154xDawfb1dmVJ98DoSqcwTHGqiDeJR', 'ZCAT'], ['7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', 'WETH']]) sample.push({ mint: m[0], symbol: m[1], origin: 'incident' });
for (const page of ['1', '2', '3']) {
  const r = await src.cg('/onchain/networks/solana/trending_pools', { page, include: 'base_token' });
  const body = r.body as any; const toks = new Map<string, any>((body.included ?? []).map((t: any) => [t.id, t.attributes]));
  for (const p of body.data ?? []) { const id = p.relationships.base_token.data.id as string; const mint = id.replace(/^solana_/, ''); const t = toks.get(id); if (t && !sample.some((s) => s.mint === mint)) sample.push({ mint, symbol: t.symbol, origin: 'trending' }); }
}
console.log('sample', sample.length);
const rows: any[] = [];
for (const s of sample) {
  try {
    const pools = ((await src.cg(`/onchain/networks/solana/tokens/${s.mint}/pools`)).body as any).data ?? [];
    const tvl = pools.reduce((a: number, p: any) => a + Number(p.attributes.reserve_in_usd ?? 0), 0);
    const vol = pools.reduce((a: number, p: any) => a + Number(p.attributes.volume_usd?.h24 ?? 0), 0);
    const tx = pools.reduce((a: number, p: any) => a + Number(p.attributes.transactions?.h24?.buys ?? 0) + Number(p.attributes.transactions?.h24?.sells ?? 0), 0);
    const info = ((await src.cg(`/onchain/networks/solana/tokens/${s.mint}/info`)).body as any).data?.attributes ?? {};
    const dec = Number(info.decimals); let sell: any = null;
    if (Number.isFinite(dec)) {
      await sleep(400); const buy = await src.quote(s.mint, 500) as any;
      if (buy.quote?.outAmount) {
        await sleep(400);
        const r = await fetch(`https://lite-api.jup.ag/swap/v1/quote?inputMint=${s.mint}&outputMint=${USDC_MINT}&amount=${buy.quote.outAmount}&slippageBps=50&restrictIntermediateTokens=true`);
        const b: any = await r.json();
        sell = b.outAmount ? { back: Number(b.outAmount) / 1e6, loss_pct: (1 - Number(b.outAmount) / 1e6 / 500) * 100, jup_impact: b.priceImpactPct } : { none: String(b.error ?? r.status).slice(0, 40) };
      }
    }
    rows.push({ symbol: s.symbol, mint: s.mint, origin: s.origin, tvl, vol24: vol, tx24: tx, tvl_to_vol: vol > 0 ? tvl / vol : null, mint_authority: info.mint_authority ?? null, freeze_authority: info.freeze_authority ?? null, honeypot: info.is_honeypot ?? null, coin_id: info.coingecko_coin_id ?? null, sell });
    const x = rows.at(-1); console.log(String(x.symbol).padEnd(10), 'tvl', Math.round(x.tvl), 'vol24', Math.round(x.vol24), 'tx24', x.tx24, 'tvl/vol', x.tvl_to_vol === null ? 'n/a' : x.tvl_to_vol.toFixed(1), '| sell', JSON.stringify(x.sell), '| auth', x.mint_authority, x.freeze_authority, '| coin', x.coin_id ? 'yes' : 'no');
  } catch (e) { console.log(s.symbol, 'ERR', String((e as Error).message).slice(0, 80)); }
}
writeFileSync(`${ROOT}/.data/calibration-exit.json`, JSON.stringify({ at: new Date().toISOString(), rows }, null, 1));
console.log('DONE');
