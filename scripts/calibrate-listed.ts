// Measures, for CoinGecko-listed tokens, the market-cap rank and 24h volume next to the holder-concentration result, so the
// "listed blue chip" rule for the holder gate is chosen from data. Output: .data/calibration-listed.json
import '../src/core/config.js';
import { writeFileSync, readFileSync } from 'node:fs';
import { ROOT } from '../src/core/config.js';
import { holdersGate, policy } from '../src/policy/policy.js';
import { LiveSource } from '../src/providers/live.js';

const src = new LiveSource();
const base = JSON.parse(readFileSync(`${ROOT}/fixtures/calibration-exit-20261211.json`, 'utf8')).rows as Array<{ symbol: string; mint: string; coin_id: string | null; tvl: number; vol24: number }>;
const extra = [['RAY', '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R'], ['USDT', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'], ['USDC', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'], ['SOL', 'So11111111111111111111111111111111111111112'], ['JTO', 'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL'], ['PYTH', 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3'], ['ORCA', 'orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE'], ['JitoSOL', 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn'], ['mSOL', 'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So'], ['POPCAT', '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr']];
const sample = [...base.map((r) => ({ symbol: r.symbol, mint: r.mint })), ...extra.map(([symbol, mint]) => ({ symbol, mint }))].filter((x, i, a) => a.findIndex((y) => y.mint === x.mint) === i);
const rows: any[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
for (const t of sample) {
  try {
    const info = ((await src.cg(`/onchain/networks/solana/tokens/${t.mint}/info`)).body as any).data?.attributes ?? {};
    const coin = info.coingecko_coin_id ?? null;
    let rank: number | null = null, mcap: number | null = null, vol: number | null = null;
    if (coin) {
      const m = ((await src.cg('/coins/markets', { vs_currency: 'usd', ids: coin })).body as any)?.[0];
      rank = m?.market_cap_rank ?? null; mcap = m?.market_cap ?? null; vol = m?.total_volume ?? null;
    }
    const pools = ((await src.cg(`/onchain/networks/solana/tokens/${t.mint}/pools`)).body as any).data ?? [];
    const poolVol = pools.reduce((a: number, p: any) => a + Number(p.attributes?.volume_usd?.h24 ?? 0), 0);
    const th = (await src.cg(`/onchain/networks/solana/tokens/${t.mint}/top_holders`, { holders: '40' })).body as any;
    const holders = th.data?.attributes?.holders ?? [];
    const owners = holders.length ? await src.accountOwners(holders.map((h: any) => h.address)) : {};
    const g = holders.length ? holdersGate({ holders, last_updated_at: th.data.attributes.last_updated_at, now_ms: Date.now(), pool_addresses: new Set(pools.map((p: any) => p.attributes.address)), amm_keys: new Set(), owners }, policy) : null;
    const breach = !!g && g.status === 'veto';
    rows.push({ symbol: t.symbol, mint: t.mint, coin, rank, mcap, cg_volume_24h: vol, pool_volume_24h: poolVol, top1: g?.metrics.top1_pct ?? null, top10: g?.metrics.top10_pct ?? null, breach });
    console.log(String(t.symbol).padEnd(10), 'coin', String(coin ?? '-').padEnd(34), 'rank', String(rank ?? '-').padEnd(6), 'cgvol', vol === null ? '-' : Math.round(vol), 'poolvol', Math.round(poolVol), 'top1', g?.metrics.top1_pct, 'top10', g?.metrics.top10_pct, breach ? 'BREACH' : '');
    await sleep(250);
  } catch (e) { console.log(t.symbol, 'ERR', String((e as Error).message).slice(0, 80)); }
}
writeFileSync(`${ROOT}/.data/calibration-listed.json`, JSON.stringify({ at: new Date().toISOString(), rows }, null, 1));
console.log('DONE');
