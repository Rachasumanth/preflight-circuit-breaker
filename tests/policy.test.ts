import { Keypair, PublicKey } from '@solana/web3.js';
import type { ExitQuoteRecord } from '../src/core/types.js';
import { describe, expect, it } from 'vitest';
import { AMM_AUTHORITY_PDAS, aggregate, caveatsOf, ghostProbeUsd, holdersGate, identityGate, jupiterImpactPct, liquidityGate, normSym, policy, priceGate } from '../src/policy/policy.js';

const q = (usd: number, price: number, decimals = 6) => ({ usd_in: usd, fetched_at: '', quote: { outAmount: String(Math.round((usd / price) * 10 ** decimals)) } });
const ladder = (impactAt: (u: number) => number) => [10, 100, 500, 2000, 10000, 50000].map((u) => q(u, 1 * (1 + impactAt(u) / 100)));

describe('identity gate', () => {
  const base = { mint: 'M', claimed_symbol: 'BONK', collision: null };
  it('passes on matching ticker, ignoring $ and case', () => {
    expect(identityGate({ ...base, info: { symbol: 'Bonk', mint_authority: 'no', freeze_authority: 'no' } }).status).toBe('pass');
    expect(normSym('$WIF')).toBe('wif');
  });
  it('vetoes spoofed ticker', () => {
    const g = identityGate({ ...base, info: { symbol: 'SCAM' } });
    expect(g.status).toBe('veto');
    expect(g.reasons).toContain('SPOOFED_TICKER');
  });
  it('vetoes symbol collision with a different higher-ranked Solana contract', () => {
    const g = identityGate({ ...base, info: { symbol: 'BONK', coingecko_coin_id: null }, collision: { id: 'bonk', market_cap_rank: 50, solana_contract: 'RealMint' } });
    expect(g.reasons).toEqual(['SYMBOL_COLLISION']);
  });
  it('does not veto when the colliding coin has no Solana contract or is the same coin', () => {
    expect(identityGate({ ...base, info: { symbol: 'BONK', coingecko_coin_id: 'x' }, collision: { id: 'y', market_cap_rank: 5, solana_contract: null } }).status).toBe('pass');
    expect(identityGate({ ...base, info: { symbol: 'BONK', coingecko_coin_id: 'bonk' }, collision: { id: 'bonk', market_cap_rank: 5, solana_contract: 'M2' } }).status).toBe('pass');
  });
  it('vetoes honeypot flag', () => {
    expect(identityGate({ ...base, info: { symbol: 'BONK', is_honeypot: 'yes' as never } }).reasons).toContain('HONEYPOT_FLAG');
  });
});

import { HOLDER_ALLOWLIST } from '../src/policy/allowlist.js';
import { AMM_PROGRAMS } from '../src/policy/amm-programs.js';

describe('holders gate', () => {
  const now = Date.now();
  const wallets = Array.from({ length: 12 }, () => Keypair.generate().publicKey.toBase58());
  const mk = (pcts: number[], extra: Partial<Parameters<typeof holdersGate>[0]> = {}) => ({
    holders: pcts.map((p, i) => ({ rank: i + 1, address: wallets[i % wallets.length], label: null, percentage: String(p) })),
    last_updated_at: new Date(now - 30_000).toISOString(),
    now_ms: now,
    pool_addresses: new Set<string>(),
    amm_keys: new Set<string>(),
    owners: {},
    ...extra,
  });
  it('passes a well-distributed token', () => {
    expect(holdersGate(mk([4, 3, 3, 2, 2, 2, 1, 1])).status).toBe('pass');
  });
  it('vetoes top-1 wallet above limit', () => {
    const g = holdersGate(mk([40, 3, 3, 2, 2, 2]));
    expect(g.status).toBe('veto');
    expect(g.reasons).toEqual(['TOP_HOLDER_CONCENTRATION']);
  });
  it('excludes CoinGecko pool addresses and AMM keys from concentration', () => {
    const rows = mk([50, 3, 3, 2, 2, 2]);
    const g = holdersGate({ ...rows, pool_addresses: new Set([rows.holders[0].address]) });
    expect(g.status).toBe('pass');
    expect(g.metrics.excluded_count).toBe(1);
    const k = holdersGate({ ...rows, amm_keys: new Set([rows.holders[0].address]) });
    expect(k.status).toBe('pass');
  });
  it('excludes an account owned by a known AMM program (pool state), and says why', () => {
    const rows = mk([50, 3, 3, 2, 2, 2]);
    const g = holdersGate({ ...rows, owners: { [rows.holders[0].address]: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo' } }); // Meteora DLMM
    expect(g.status).toBe('pass');
    expect((g.metrics.excluded as any[])[0].class).toBe('amm_owned');
  });
  it('REGRESSION (live WETH, 2026-12-11): an account owned by Jupiter Perps (JLP pool custody) is pooled custody, not a whale', () => {
    const rows = mk([65.5, 3, 3, 2, 2, 2]);
    const g = holdersGate({ ...rows, owners: { [rows.holders[0].address]: 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu' } });
    expect(g.status).toBe('pass');
    expect((g.metrics.excluded as any[])[0].class).toBe('amm_owned');
  });
  it('covers every venue program in the Jupiter label list, not a name-filtered subset', () => {
    expect(Object.keys(AMM_PROGRAMS).length).toBeGreaterThanOrEqual(100);
    for (const id of ['PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu', 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN', '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8']) expect(AMM_PROGRAMS[id]).toBeTruthy();
  });
  it('excludes the derived Raydium AMM v4 and CPMM authority PDAs', () => {
    expect(AMM_AUTHORITY_PDAS['5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1']).toMatch(/Raydium AMM v4/);
    expect(AMM_AUTHORITY_PDAS['GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL']).toMatch(/Raydium CPMM/);
    const rows = mk([50, 3, 3, 2, 2, 2]);
    rows.holders[0].address = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1';
    expect(holdersGate(rows).status).toBe('pass');
  });
  it('REGRESSION: supply parked in an attacker-owned PDA is counted, not excluded', () => {
    const prog = Keypair.generate().publicKey;
    const [pda] = PublicKey.findProgramAddressSync([Buffer.from('vault')], prog);
    const rows = mk([90, 1, 1, 1, 1, 1]);
    rows.holders[0].address = pda.toBase58();
    const g = holdersGate({ ...rows, owners: { [pda.toBase58()]: null } });
    expect(g.status).toBe('veto');
    expect(g.metrics.unidentified_counted).toBe(1);
    expect(g.metrics.top1_class).toBe('unidentified_controlled');
    // same for a program-owned account of an unknown program
    const g2 = holdersGate({ ...rows, owners: { [pda.toBase58()]: Keypair.generate().publicKey.toBase58() } });
    expect(g2.status).toBe('veto');
  });
  it('exempts the sourced xStocks issuer wallet, but only that exact address', () => {
    const issuer = HOLDER_ALLOWLIST[0];
    expect(issuer.sources.length).toBeGreaterThanOrEqual(2);
    const rows = mk([40, 3, 3, 2, 2, 2]);
    rows.holders[0].address = issuer.address;
    const g = holdersGate(rows);
    expect(g.status).toBe('pass');
    expect((g.metrics.excluded as any[])[0].class).toBe('issuer_allowlist');
    // a different wallet holding the same share is still vetoed
    expect(holdersGate(mk([40, 3, 3, 2, 2, 2])).status).toBe('veto');
  });
  it('does not count the incinerator as a holder', () => {
    const rows = mk([60, 3, 3, 2, 2, 2]);
    rows.holders[0].address = '1nc1nerator11111111111111111111111111111111';
    expect(holdersGate(rows).status).toBe('pass');
  });
  it('is unverifiable on stale or too-few holders (fails closed)', () => {
    expect(holdersGate(mk([4, 3], {})).status).toBe('unverifiable');
    expect(holdersGate(mk([4, 3, 3, 2, 2, 2], { last_updated_at: new Date(now - 2 * 3600_000).toISOString() })).reasons).toEqual(['STALE_DATA']);
  });
  it('boundary: exactly at the limit passes, just above vetoes', () => {
    expect(holdersGate(mk([policy.holders.top1_max_pct, 3, 3, 2, 2, 2])).status).toBe('pass');
    expect(holdersGate(mk([policy.holders.top1_max_pct + 0.01, 3, 3, 2, 2, 2])).status).toBe('veto');
  });
});

const exitOk = (lossPct = 0.5, buyUsd = 500): ExitQuoteRecord => ({ token_amount_raw: '1', buy_usd: buyUsd, fetched_at: '', quote: { outAmount: String(Math.round(buyUsd * (1 - lossPct / 100) * 1e6)) }, no_route: false });
const exitNone = (): ExitQuoteRecord => ({ token_amount_raw: '1', buy_usd: 500, fetched_at: '', quote: null, no_route: true, error: 'jupiter 400: No routes found' });
const liq = (o: Partial<Parameters<typeof liquidityGate>[0]> & { quotes: any[] }) => liquidityGate({ decimals: 6, order_usd: 500, advertised_tvl_usd: 1e6, volume_24h_usd: 500_000, exit: exitOk(), ...o });

describe('established coins: a concentration breach is a note, not a veto (RAY, USDT) but long-tail tokens keep the veto', () => {
  const now = Date.now();
  const w = Array.from({ length: 12 }, () => Keypair.generate().publicKey.toBase58());
  const mk = (pcts: number[], established?: Parameters<typeof holdersGate>[0]['established']) => ({
    holders: pcts.map((p, i) => ({ rank: i + 1, address: w[i % w.length], label: null, percentage: String(p) })),
    last_updated_at: new Date(now - 30_000).toISOString(), now_ms: now, pool_addresses: new Set<string>(), amm_keys: new Set<string>(), owners: {}, established,
  });
  const est = (rank: number | null, vol: number | null) => ({ coin_id: 'x', market_cap_rank: rank, volume_24h_usd: vol });
  // The live numbers from calibration (docs/CALIBRATION.md): RAY rank 113, top1 50.93, top10 82.58, vol $11.3M. USDT rank 3, top1 43.16.
  const RAY = [50.93, 8, 6, 5, 4, 3, 2.5, 2, 1, 0.6];
  const USDT = [43.16, 5, 4, 3, 2.5, 1.5, 1, 0.5, 0.3, 0.1];

  it('RAY and USDT: breached, but passes with the LISTED_CONCENTRATION note and the numbers', () => {
    for (const [pcts, rank, vol] of [[RAY, 113, 11_290_055], [USDT, 3, 41_728_063_619]] as const) {
      const g = holdersGate(mk([...pcts], est(rank, vol)));
      expect(g.status).toBe('pass');
      expect(g.reasons).toEqual([]);
      expect(g.caveats).toEqual(['LISTED_CONCENTRATION']);
      expect(g.metrics.concentration_breach).toBe(true);
      expect(g.metrics.established_softened).toBe(true);
      expect(g.explanation).toMatch(/Concentrated, but not blocked/);
      expect(g.explanation).toMatch(/exchange, treasury or reserve/);
    }
  });
  it('without market data the same breach is still a veto (fails closed)', () => {
    expect(holdersGate(mk([...RAY])).status).toBe('veto');
    expect(holdersGate(mk([...RAY], null)).status).toBe('veto');
  });
  it('the live long-tail and mid-rank breaches keep their veto: TRUMP, BP, CASH, CARDS, jellyjelly, ANSEM, USDA, JLP', () => {
    const cases: Array<[string, number[], number | null, number | null]> = [
      ['TRUMP rank 128, $54M volume, top1 68.6', [68.61, 8, 4, 3, 2, 1, 0.5, 0.3, 0.2, 0.1], 128, 54_532_775],
      ['BP rank 173, top1 75.0', [75, 8, 4, 3, 2, 1.5, 1, 0.8, 0.5, 0.3], 173, 2_281_574],
      ['CASH rank 180, top1 59.8 (volume under $10M)', [59.8, 8, 4, 3, 2, 1.5, 1, 0.8, 0.5, 0.3], 180, 5_091_140],
      ['CARDS rank 201', [54.52, 8, 4, 3, 2, 1.5, 1, 0.8, 0.5, 0.3], 201, 2_419_873],
      ['jellyjelly rank 361, $6.3M volume', [37.36, 20, 10, 5, 3, 2, 1.5, 1, 0.8, 0.5], 361, 6_254_278],
      ['ANSEM rank 1208', [49.23, 3, 2, 1.5, 1, 0.5, 0.4, 0.3, 0.2, 0.1], 1208, 926_327],
      ['unlisted (no rank), big volume', [88.89, 8, 1, 0.5, 0.3, 0.2, 0.1, 0.1, 0.1, 0.1], null, 63_235_000],
    ];
    for (const [name, pcts, rank, vol] of cases) {
      const g = holdersGate(mk(pcts, est(rank, vol)));
      expect(g.status, name).toBe('veto');
      expect(g.reasons, name).toEqual(['TOP_HOLDER_CONCENTRATION']);
    }
  });
  it('each limit of the exception is enforced at its boundary', () => {
    const e = policy.holders.established;
    const ok = (rank: number, vol: number, top1: number, top10: number) => holdersGate(mk([top1, ...Array.from({ length: 9 }, () => (top10 - top1) / 9)], est(rank, vol))).status;
    expect(ok(e.max_rank, e.min_volume_24h_usd, e.top1_max_pct, e.top10_max_pct)).toBe('pass'); // exactly at every limit
    expect(ok(e.max_rank + 1, e.min_volume_24h_usd, 50, 85)).toBe('veto');
    expect(ok(e.max_rank, e.min_volume_24h_usd - 1, 50, 85)).toBe('veto');
    expect(ok(e.max_rank, e.min_volume_24h_usd, e.top1_max_pct + 0.5, 85)).toBe('veto');
    expect(ok(e.max_rank, e.min_volume_24h_usd, 50, e.top10_max_pct + 0.5)).toBe('veto');
  });
  it('never creates a breach: a spread-out established coin passes without the note', () => {
    const g = holdersGate(mk([4, 3, 3, 2, 2, 2, 1, 1], est(5, 1e9)));
    expect(g.status).toBe('pass');
    expect(g.caveats ?? []).not.toContain('LISTED_CONCENTRATION');
  });
  it('a missing rank or volume does not soften', () => {
    expect(holdersGate(mk([...RAY], est(null, 11_290_055))).status).toBe('veto');
    expect(holdersGate(mk([...RAY], est(113, null))).status).toBe('veto');
  });
});

describe('authority read from Solana when CoinGecko did not report it', () => {
  const base = { claimed_symbol: 'AAA', mint: 'M', collision: null };
  const info = (o: Record<string, unknown>) => ({ symbol: 'AAA', coingecko_coin_id: null, is_honeypot: 'no', mint_authority: null, freeze_authority: null, ...o });
  const chain = (o: Partial<{ parsed: boolean; mint_authority: string | null; freeze_authority: string | null; extensions: string[]; error: string }> = {}) => ({ fetched_at: '', owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', parsed: true, mint_authority: null, freeze_authority: null, extensions: [], ...o });
  it('REGRESSION: CoinGecko null + live mint authority on chain + unlisted -> VETO (it used to pass with a caveat)', () => {
    const g = identityGate({ ...base, info: info({}), chain: chain({ mint_authority: 'Deployer111111111111111111111111111111111111' }) });
    expect(g.status).toBe('veto');
    expect(g.reasons).toEqual(['LIVE_AUTHORITY']);
    expect(g.explanation).toMatch(/read from the mint account on Solana/);
    expect(identityGate({ ...base, info: info({}), chain: chain({ freeze_authority: 'F1111111111111111111111111111111111111111' }) }).reasons).toEqual(['LIVE_AUTHORITY']);
  });
  it('both revoked on chain: passes, says the answer came from chain, and is no longer "unknown"', () => {
    const g = identityGate({ ...base, info: info({}), chain: chain() });
    expect(g.status).toBe('pass');
    expect(g.caveats).toContain('AUTHORITY_FROM_CHAIN');
    expect(g.caveats).not.toContain('AUTHORITY_UNKNOWN');
    expect(g.metrics.authority_source).toBe('solana_rpc');
    expect(g.metrics.mint_authority_live).toBe(false);
  });
  it('unlisted and unknown from BOTH sources fails closed (unverifiable), not a silent pass', () => {
    for (const c of [null, undefined, chain({ parsed: false, error: 'rpc error: boom' }), chain({ parsed: false, error: 'account is not an SPL mint' })]) {
      const g = identityGate({ ...base, info: info({}), chain: c as never });
      expect(g.status).toBe('unverifiable');
      expect(g.reasons).toEqual(['AUTHORITY_UNKNOWN']);
    }
  });
  it('a wallet, a missing account or an RPC error is never read as "no authority"', () => {
    expect(identityGate({ ...base, info: info({}), chain: chain({ parsed: false }) }).status).toBe('unverifiable');
  });
  it('a LISTED token with unknown authority stays a caveat (not blocked), and a listed token with a live one keeps the issuer note', () => {
    const unknown = identityGate({ ...base, info: info({ coingecko_coin_id: 'x' }), chain: null });
    expect(unknown.status).toBe('pass');
    expect(unknown.caveats).toContain('AUTHORITY_UNKNOWN');
    const live = identityGate({ ...base, info: info({ coingecko_coin_id: 'x' }), chain: chain({ mint_authority: 'Issuer1111111111111111111111111111111111111' }) });
    expect(live.status).toBe('pass');
    expect(live.caveats).toEqual(expect.arrayContaining(['ISSUER_AUTHORITY', 'AUTHORITY_FROM_CHAIN']));
  });
  it('CoinGecko stays authoritative where it did report: "no" is not overridden', () => {
    const g = identityGate({ ...base, info: info({ mint_authority: 'no', freeze_authority: 'no' }), chain: chain({ mint_authority: 'X1111111111111111111111111111111111111111' }) });
    expect(g.status).toBe('pass');
    expect(g.caveats).not.toContain('AUTHORITY_FROM_CHAIN');
  });
  it('Token-2022 extensions are shown, not scored', () => {
    const g = identityGate({ ...base, info: info({}), chain: chain({ extensions: ['permanentDelegate', 'transferHook'] }) });
    expect(g.status).toBe('pass');
    expect(g.metrics.token_extensions).toEqual(['permanentDelegate', 'transferHook']);
  });
});

describe('liquidity gate', () => {
  it('passes when the order is inside the 2% ceiling', () => {
    const g = liq({ quotes: ladder((u) => u / 50000) });
    expect(g.status).toBe('pass');
  });
  it('refuses oversize and returns the largest verified safe size', () => {
    // impact grows 1% per $1000
    const quotes = ladder((u) => u / 1000);
    const g = liq({ order_usd: 10000, quotes: quotes.filter((x) => x.usd_in <= 10000), advertised_tvl_usd: 50_000, volume_24h_usd: 50_000 });
    expect(g.status).toBe('refuse');
    expect(g.metrics.safe_max_usd_size).toBe(2000); // impact(2000)=2.0% is on the ceiling; impact(10000)=10%
    expect(g.metrics.safe_max_is_lower_bound).toBe(true);
    expect(g.reasons).toEqual(['OVERSIZE_EXCEEDS_2PCT_CEILING']);
  });
  it('flags ghost TVL: huge advertised TVL, tiny executable depth', () => {
    const g = liq({ order_usd: 100, quotes: ladder((u) => u / 100).filter((x) => x.usd_in <= 500), advertised_tvl_usd: 5_000_000, volume_24h_usd: 5_000_000 });
    expect(g.status).toBe('veto');
    expect(g.reasons).toEqual(['GHOST_TVL']);
  });
  it('REGRESSION: a capped ladder no longer skips the ghost check ($500M advertised, only $50k proven)', () => {
    const g = liq({ quotes: ladder(() => 0.01), advertised_tvl_usd: 500_000_000, volume_24h_usd: 400_000_000 });
    expect(g.status).toBe('veto');
    expect(g.reasons).toContain('GHOST_TVL');
    expect(g.metrics.ghost_ratio).toBeGreaterThan(policy.ghost.max_ratio);
  });
  it('the ghost probe: a quote at the TVL-implied size that stays inside the ceiling proves the depth', () => {
    const probe = ghostProbeUsd(500_000_000)!;
    expect(probe).toBeGreaterThan(50_000);
    expect(probe).toBeLessThanOrEqual(policy.ghost_probe_cap_usd);
    const g = liq({ quotes: [...ladder(() => 0.01), q(probe, 1.0001)], advertised_tvl_usd: 500_000_000, volume_24h_usd: 400_000_000 });
    expect(g.status).toBe('pass');
    expect(g.metrics.ghost_ratio).toBeLessThan(policy.ghost.max_ratio);
  });
  it('when proving the depth would need a quote above the probe cap, the ghost check is reported as not testable, not guessed', () => {
    expect(ghostProbeUsd(5_000_000_000)).toBeNull();
    const g = liq({ quotes: ladder(() => 0.01), advertised_tvl_usd: 5_000_000_000, volume_24h_usd: 4_000_000_000 });
    expect(g.metrics.ghost_ratio).toBeNull();
    expect(String(g.metrics.ghost_check)).toMatch(/not testable/);
  });
  it('is unverifiable with no route', () => {
    expect(liq({ quotes: [{ usd_in: 10, fetched_at: '', quote: null }], advertised_tvl_usd: 1 }).status).toBe('unverifiable');
  });
  it('unverifiable when no quote exists at the order size', () => {
    expect(liq({ order_usd: 777, quotes: ladder(() => 0) }).status).toBe('unverifiable');
  });
  it('safe size reports how tight the bound is', () => {
    const g = liq({ order_usd: 10000, quotes: [q(10, 1), q(2000, 1.0199), q(2050, 1.0205), q(10000, 1.1)], advertised_tvl_usd: 100_000, volume_24h_usd: 100_000 });
    expect(g.metrics.safe_max_usd_size).toBe(2000);
    expect(g.metrics.safe_max_precision_pct).toBe(2.5);
  });
});

describe('exit liquidity (calibrated: 3 of 67 live tokens have no sell route; median round trip loss 2.3%)', () => {
  it('VETOES a token that cannot be sold back, however deep the buy side looks', () => {
    const g = liq({ quotes: ladder(() => 0.0), exit: exitNone() });
    expect(g.status).toBe('veto');
    expect(g.reasons).toEqual(['NO_EXIT_ROUTE']);
    expect(g.explanation).toMatch(/buy it but not leave/);
  });
  it('vetoes a round-trip loss above the limit and passes below it', () => {
    expect(liq({ quotes: ladder(() => 0.0), exit: exitOk(26) }).reasons).toEqual(['EXIT_LOSS_TOO_HIGH']);
    expect(liq({ quotes: ladder(() => 0.0), exit: exitOk(24.9) }).status).toBe('pass');
    expect(liq({ quotes: ladder(() => 0.0), exit: exitOk(policy.exit.max_roundtrip_loss_pct) }).status).toBe('pass'); // exactly at the limit passes
  });
  it('a missing sell quote fails closed in live mode', () => {
    const g = liq({ quotes: ladder(() => 0.0), exit: null });
    expect(g.status).toBe('unverifiable');
  });
  it('a capture from before the check existed is shown with an explicit caveat, not silently passed or failed', () => {
    const g = liq({ quotes: ladder(() => 0.0), exit: null, exit_expected: false });
    expect(g.status).toBe('pass');
    expect(g.caveats).toContain('EXIT_NOT_RECORDED');
  });
});

describe('dormant pool (calibrated: the three unsellable pools sit at 7,000x to 13,000x TVL/volume; the next highest is 100x)', () => {
  it('vetoes huge TVL with almost no trading, with the numbers in the explanation', () => {
    const g = liq({ quotes: ladder(() => 0.0), advertised_tvl_usd: 1_100_000_000, volume_24h_usd: 126_000, tx_24h: 12 });
    expect(g.status).toBe('veto');
    expect(g.reasons).toContain('DORMANT_POOL');
    expect(g.explanation).toMatch(/12 trades/);
  });
  it('does not veto an active pool or a small one', () => {
    expect(liq({ quotes: ladder(() => 0.0), advertised_tvl_usd: 4_000_000, volume_24h_usd: 400_000 }).status).toBe('pass'); // 10x, like Fartcoin
    expect(liq({ quotes: ladder(() => 0.0), advertised_tvl_usd: 50_000, volume_24h_usd: 10 }).status).toBe('pass'); // below the TVL floor
  });
  it('zero volume with large TVL is dormant', () => {
    expect(liq({ quotes: ladder(() => 0.0), advertised_tvl_usd: 300_000, volume_24h_usd: 0 }).reasons).toContain('DORMANT_POOL');
  });
});

describe('Jupiter priceImpactPct', () => {
  it('treats exactly 1 as unknown (it appears on every pool with no usable depth) and reads other values as a fraction', () => {
    expect(jupiterImpactPct({ usd_in: 1, fetched_at: '', quote: { priceImpactPct: '1.0' } })).toBeNull();
    expect(jupiterImpactPct({ usd_in: 1, fetched_at: '', quote: { priceImpactPct: '0.0454' } })).toBeCloseTo(4.54, 2);
    expect(jupiterImpactPct({ usd_in: 1, fetched_at: '', quote: null })).toBeNull();
  });
});

describe('identity gate: authorities and honeypot honesty', () => {
  const base = { claimed_symbol: 'AAA', mint: 'M', collision: null };
  const info = (o: Record<string, unknown>) => ({ symbol: 'AAA', coingecko_coin_id: null, is_honeypot: 'no', mint_authority: 'no', freeze_authority: 'no', ...o });
  it('VETOES a live mint or freeze authority on a token CoinGecko does not list', () => {
    const g = identityGate({ ...base, info: info({ mint_authority: 'yes' }) });
    expect(g.status).toBe('veto');
    expect(g.reasons).toEqual(['LIVE_AUTHORITY']);
    expect(identityGate({ ...base, info: info({ freeze_authority: 'yes' }) }).reasons).toEqual(['LIVE_AUTHORITY']);
  });
  it('a live authority on a CoinGecko-listed asset is a visible caveat and says why it is normal', () => {
    const g = identityGate({ ...base, info: info({ mint_authority: 'yes', freeze_authority: 'yes', coingecko_coin_id: 'tesla-xstock' }) });
    expect(g.status).toBe('pass');
    expect(g.caveats).toContain('ISSUER_AUTHORITY');
    expect(g.explanation).toMatch(/mint and freeze authority is live/);
    expect(g.explanation).toMatch(/tokenized stocks/);
  });
  it('unknown authority (null) is never a silent pass: a caveat for a listed coin, unverifiable for an unlisted one', () => {
    const listed = identityGate({ ...base, info: info({ mint_authority: null, coingecko_coin_id: 'listed-coin' }) });
    expect(listed.status).toBe('pass');
    expect(listed.caveats).toContain('AUTHORITY_UNKNOWN');
    expect(listed.explanation).not.toMatch(/does not report/); // carried as a caveat, not duplicated in the sentence
    expect(identityGate({ ...base, info: info({ mint_authority: null }) }).status).toBe('unverifiable');
  });
  it('is_honeypot "unknown" is reported as unknown; "no" is not', () => {
    expect(identityGate({ ...base, info: info({ is_honeypot: 'unknown' }) }).caveats).toContain('HONEYPOT_UNKNOWN');
    expect(identityGate({ ...base, info: info({ is_honeypot: 'no' }) }).caveats).not.toContain('HONEYPOT_UNKNOWN');
    expect(identityGate({ ...base, info: info({ is_honeypot: 'yes' }) }).reasons).toContain('HONEYPOT_FLAG');
  });
});

describe('price gate', () => {
  const now = Date.now();
  it('vetoes off-peg versus coin reference', () => {
    const g = priceGate({ jupiter_price_usd: 110, reference: { kind: 'coin_price', price_usd: 100, last_updated_at_s: now / 1000 - 5, source: 'coingecko_global' }, now_ms: now });
    expect(g.status).toBe('veto');
    expect(g.reasons).toEqual(['PRICE_DEVIATION']);
  });
  it('passes within tolerance', () => {
    expect(priceGate({ jupiter_price_usd: 101, reference: { kind: 'coin_price', price_usd: 100, last_updated_at_s: now / 1000, source: 'coingecko_global' }, now_ms: now }).status).toBe('pass');
  });
  it('stale coin reference is unverifiable', () => {
    expect(priceGate({ jupiter_price_usd: 100, reference: { kind: 'coin_price', price_usd: 100, last_updated_at_s: now / 1000 - 7200, source: 'coingecko_global' }, now_ms: now }).reasons).toEqual(['STALE_REFERENCE']);
  });
  const v = (m: string, p: number, extra = {}) => ({ market: m, price_usd: p, is_stale: false, is_anomaly: false, volume: 1000, ...extra });
  it('RWA: uses median of fresh off-Solana venues, ignoring stale, anomalous and Solana DEXes', () => {
    const g = priceGate({ jupiter_price_usd: 352, reference: { kind: 'rwa_venues', venues: [v('binance', 350), v('bigone', 352), v('coinup', 351), v('raydium', 999), v('x', 5, { is_stale: true }), v('y', 7, { is_anomaly: true })] }, now_ms: now }, policy);
    expect(g.status).toBe('pass');
    expect(g.metrics.reference_price_usd).toBe(351);
    expect(g.metrics.venues_used).toBe(3);
  });
  it('RWA: too few fresh venues (market closed) is unverifiable, not a guess', () => {
    const g = priceGate({ jupiter_price_usd: 352, reference: { kind: 'rwa_venues', venues: [v('binance', 350), v('a', 1, { is_stale: true })] }, now_ms: now });
    expect(g.reasons).toEqual(['STALE_REFERENCE']);
  });
  it('RWA: severe off-peg vetoes', () => {
    const g = priceGate({ jupiter_price_usd: 380, reference: { kind: 'rwa_venues', venues: [v('binance', 350), v('bigone', 352), v('coinup', 351)] }, now_ms: now });
    expect(g.status).toBe('veto');
  });
});

describe('price gate: circular reference is weak evidence, never a veto', () => {
  const now = Date.now();
  const ref = (circular: boolean, px = 100) => ({ kind: 'coin_price' as const, price_usd: px, last_updated_at_s: null, source: 'coingecko_onchain_pool' as const, circular });
  it('marks a pool-derived reference weak and passes, even with a large deviation', () => {
    const g = priceGate({ jupiter_price_usd: 130, reference: ref(true), now_ms: now });
    expect(g.status).toBe('pass');
    expect(g.evidence).toBe('weak');
    expect(g.reasons).toEqual(['UNVERIFIABLE_REFERENCE']);
    expect(g.metrics.reference_independent).toBe(false);
    expect(g.explanation).toMatch(/Weak evidence/);
  });
  it('still vetoes when the reference is independent', () => {
    const g = priceGate({ jupiter_price_usd: 130, reference: { ...ref(false), source: 'coingecko_global' }, now_ms: now });
    expect(g.status).toBe('veto');
    expect(g.evidence).toBeUndefined();
  });
  it('the weak flag surfaces as a caveat on an APPROVED verdict, not as a reason', () => {
    const gates = [priceGate({ jupiter_price_usd: 100, reference: ref(true), now_ms: now })];
    const agg = aggregate(gates);
    expect(agg.kind).toBe('APPROVED');
    expect(agg.reasons).toEqual([]);
    expect(caveatsOf(gates)).toEqual(['UNVERIFIABLE_REFERENCE']);
  });
});

describe('aggregation precedence', () => {
  const g = (status: any, reasons: any[] = []) => ({ gate: 'identity' as const, status, reasons, metrics: {}, explanation: status });
  it('veto > unverifiable > oversize > approved', () => {
    expect(aggregate([g('pass'), g('veto', ['PRICE_DEVIATION']), g('unverifiable', ['STALE_DATA'])]).kind).toBe('VETO_TOXIC');
    expect(aggregate([g('pass'), g('unverifiable', ['STALE_DATA']), g('refuse', ['OVERSIZE_EXCEEDS_2PCT_CEILING'])]).kind).toBe('REFUSED_UNVERIFIABLE');
    expect(aggregate([g('pass'), g('refuse', ['OVERSIZE_EXCEEDS_2PCT_CEILING'])]).kind).toBe('REFUSED_OVERSIZE');
    expect(aggregate([g('pass'), g('pass')]).kind).toBe('APPROVED');
  });
});
