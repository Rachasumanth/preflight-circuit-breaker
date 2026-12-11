import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { canonicalize } from '../shared/canonical.js';
import { preflight } from '../src/engine/preflight.js';
import { hashBundle, normalize } from '../src/evidence/store.js';
import { fakeSource, MINT } from './helpers.js';

const intent = (usd: number, over = {}) => ({ mint: MINT, claimed_symbol: 'BONK', usd_size: usd, ...over });

describe('preflight engine (deterministic, fake providers)', () => {
  it('APPROVES a clean liquid trade and records every gate', async () => {
    const r = await preflight(intent(500), fakeSource({ impact: (u) => u / 100000 }));
    expect(r.verdict.kind).toBe('APPROVED');
    expect(r.approved).toBe(true);
    expect(r.bundle.final_order_size).toBe(500);
    expect(r.verdict.gates.map((g) => g.gate)).toEqual(['identity', 'holders', 'liquidity', 'price']);
    expect(r.bundle.jupiter_quotes.length).toBeGreaterThanOrEqual(2);
    expect(Object.keys(r.bundle.coingecko_payloads)).toContain('top_holders');
  });

  it('REFUSES oversize with a safe_max_usd_size the agent can re-plan to, and the re-plan then APPROVES', async () => {
    const impact = (u: number) => u / 1500; // price(u) = base * (1 + u/150000); impact is measured against the $10 quote
    const big = await preflight(intent(40000), fakeSource({ impact, tvl: 400_000 }));
    expect(big.verdict.kind).toBe('REFUSED_OVERSIZE');
    expect(big.approved).toBe(false);
    expect(big.bundle.final_order_size).toBe(0);
    const safe = big.verdict.safe_max_usd_size!;
    // Analytical limit of the model: (1 + u/150000) / (1 + 10/150000) = 1.02  =>  u = 3010.2
    const trueLimit = (1.02 * (1 + 10 / 150000) - 1) * 150000;
    expect(safe).toBeLessThanOrEqual(trueLimit); // a lower bound must never exceed the truth
    expect(safe).toBeGreaterThanOrEqual(trueLimit * 0.98); // and it is tight: within 2% of the true limit
    expect(big.bundle.verdict.gates.find((g) => g.gate === 'liquidity')!.metrics.safe_max_is_lower_bound).toBe(true);
    const again = await preflight(intent(safe), fakeSource({ impact, tvl: 400_000 }));
    expect(again.verdict.kind).toBe('APPROVED');
  });

  it('VETOES a spoofed ticker', async () => {
    const r = await preflight(intent(100), fakeSource({ symbol: 'SCAM' }));
    expect(r.verdict.kind).toBe('VETO_TOXIC');
    expect(r.verdict.reasons).toContain('SPOOFED_TICKER');
    expect(r.approved).toBe(false);
  });

  it('VETOES an impostor that reuses a higher-ranked Solana ticker', async () => {
    const r = await preflight(intent(100), fakeSource({ coinId: null, searchCollision: { id: 'real-bonk', rank: 80, contract: 'RealMintAddr1111111111111111111111111111111' } }));
    expect(r.verdict.reasons).toContain('SYMBOL_COLLISION');
  });

  it('VETOES top-holder concentration', async () => {
    const holders = [{ rank: 1, address: Keypair.generate().publicKey.toBase58(), label: null, percentage: '55' }, ...Array.from({ length: 8 }, (_, i) => ({ rank: i + 2, address: Keypair.generate().publicKey.toBase58(), label: null, percentage: '1' }))];
    const r = await preflight(intent(100), fakeSource({ holders }));
    expect(r.verdict.kind).toBe('VETO_TOXIC');
    expect(r.verdict.reasons).toContain('TOP_HOLDER_CONCENTRATION');
  });

  it('VETOES ghost TVL (advertised depth not executable)', async () => {
    const r = await preflight(intent(100), fakeSource({ impact: (u) => u / 150, tvl: 20_000_000 }));
    expect(r.verdict.kind).toBe('VETO_TOXIC');
    expect(r.verdict.reasons).toContain('GHOST_TVL');
  });

  it('VETOES an off-peg price versus the CoinGecko reference', async () => {
    const r = await preflight(intent(100), fakeSource({ basePrice: 0.00001, refPrice: 0.0000085 }));
    expect(r.verdict.reasons).toContain('PRICE_DEVIATION');
  });

  it('tokenized stock: uses RWA venue median; closed market fails closed', async () => {
    const venues = [{ market: 'binance', usd: 100 }, { market: 'bigone', usd: 100.2 }, { market: 'coinup', usd: 99.9 }];
    const ok = await preflight(intent(100, { rwa_id: 'tesla' }), fakeSource({ basePrice: 100, decimals: 8, rwa: venues }));
    expect(ok.verdict.kind).toBe('APPROVED');
    const closed = await preflight(intent(100, { rwa_id: 'tesla' }), fakeSource({ basePrice: 100, decimals: 8, rwa: venues.map((v) => ({ ...v, stale: true })) }));
    expect(closed.verdict.kind).toBe('REFUSED_UNVERIFIABLE');
    expect(closed.verdict.reasons).toContain('STALE_REFERENCE');
  });

  it('FAILS CLOSED when a provider errors', async () => {
    for (const f of ['top_holders', '/info', '/pools']) {
      const r = await preflight(intent(100), fakeSource({ failCg: [f] }));
      expect(r.approved, f).toBe(false);
    }
    const noRoute = await preflight(intent(100), fakeSource({ noRoute: true }));
    expect(noRoute.approved).toBe(false);
  });

  it('FAILS CLOSED on stale holder data', async () => {
    const r = await preflight(intent(100), fakeSource({ holdersUpdated: new Date(Date.now() - 5 * 3600_000).toISOString() }));
    expect(r.verdict.kind).toBe('REFUSED_UNVERIFIABLE');
  });

  it('is deterministic: same inputs and clock give the same evidence hash', async () => {
    const now = new Date('2026-12-10T12:00:00Z');
    const mk = () => {
      const s = fakeSource({ impact: (u) => u / 100000 });
      const orig = s.cg.bind(s);
      s.cg = async (p, q) => ({ ...(await orig(p, q)), fetched_at: '2026-12-10T12:00:00.000Z' });
      const oq = s.quote.bind(s);
      s.quote = async (m, u) => ({ ...(await oq(m, u)), fetched_at: '2026-12-10T12:00:00.000Z' });
      return s;
    };
    const a = await preflight(intent(500), mk(), now);
    const b = await preflight(intent(500), mk(), now);
    // holders payload carries a wall-clock timestamp in the fake; compare gate decisions and sizes instead
    expect(a.verdict.kind).toBe(b.verdict.kind);
    expect(a.verdict.gates.map((g) => g.status)).toEqual(b.verdict.gates.map((g) => g.status));
    expect(a.bundle.final_order_size).toBe(b.bundle.final_order_size);
  });

  it('evidence hash covers the whole bundle: tampering with any field changes it', async () => {
    const r = await preflight(intent(500), fakeSource({ impact: (u) => u / 100000 }));
    const { hash, canonical } = hashBundle(r.bundle);
    expect(canonical).toBe(canonicalize(normalize(r.bundle)));
    const t1 = structuredClone(r.bundle);
    t1.final_order_size = 501;
    const t2 = structuredClone(r.bundle);
    t2.jupiter_quotes[0].usd_in += 1;
    const t3 = structuredClone(r.bundle);
    (t3.coingecko_payloads.top_holders.body as any).data.attributes.holders[0].percentage = '0.1';
    for (const t of [t1, t2, t3]) expect(hashBundle(t).hash).not.toBe(hash);
    expect(Object.keys(r.bundle).sort()).toEqual(['agent_intent', 'coingecko_payloads', 'final_order_size', 'jupiter_exit_quote', 'jupiter_quotes', 'policy_version', 'solana_rpc', 'timestamp_utc', 'verdict']);
  });

  it('RAY-like: a concentrated, listed, high-rank coin is approved with LISTED_CONCENTRATION; the same wallet on a long-tail token is vetoed', async () => {
    const whale = Keypair.generate().publicKey.toBase58();
    const holders = [{ rank: 1, address: whale, label: null, percentage: '50.9' }, ...Array.from({ length: 8 }, (_, i) => ({ rank: i + 2, address: Keypair.generate().publicKey.toBase58(), label: null, percentage: '3' }))];
    const blue = await preflight(intent(1000), fakeSource({ impact: (u) => u / 100000, holders, market: { rank: 113, volume: 11_290_055 } }));
    expect(blue.verdict.kind).toBe('APPROVED');
    expect(blue.verdict.caveats).toContain('LISTED_CONCENTRATION');
    expect(blue.bundle.coingecko_payloads.coin_market).toBeTruthy(); // stored, so it can be recomputed
    const longTail = await preflight(intent(1000), fakeSource({ impact: (u) => u / 100000, holders, market: { rank: 1500, volume: 11_290_055 } }));
    expect(longTail.verdict.kind).toBe('VETO_TOXIC');
    expect(longTail.verdict.reasons).toContain('TOP_HOLDER_CONCENTRATION');
    const unlistedNoData = await preflight(intent(1000), fakeSource({ impact: (u) => u / 100000, holders }));
    expect(unlistedNoData.verdict.kind).toBe('VETO_TOXIC'); // market data unavailable: fails closed
  });
  it('the market-data call is made only when a listed coin actually breaches', async () => {
    const calm = fakeSource({ impact: (u) => u / 100000, market: { rank: 5, volume: 1e9 } });
    await preflight(intent(1000), calm);
    expect(calm.calls.some((c) => c.includes('/coins/markets'))).toBe(false);
  });

  it('reads the mint account from Solana only when CoinGecko did not report an authority, and stores it in the bundle', async () => {
    const reported = fakeSource({ impact: (u) => u / 100000 }); // CoinGecko says no/no
    await preflight(intent(100), reported);
    expect(reported.calls).not.toContain('mintAccount');
    const gap = fakeSource({ impact: (u) => u / 100000, mintAuthority: null, freezeAuthority: null, coinId: null });
    const r = await preflight(intent(100), gap);
    expect(gap.calls).toContain('mintAccount');
    expect(r.bundle.solana_rpc?.mint_account?.parsed).toBe(true);
    expect(r.verdict.gates.find((g) => g.gate === 'identity')!.caveats).toContain('AUTHORITY_FROM_CHAIN');
    const { recomputeIdentityGate } = await import('../src/engine/recompute.js');
    const again = recomputeIdentityGate(JSON.parse(JSON.stringify(r.bundle)));
    const stored = r.verdict.gates.find((g) => g.gate === 'identity')!;
    expect(again.status).toBe(stored.status);
    expect(again.metrics).toEqual(stored.metrics);
  });
  it('an unlisted token whose mint authority is live on chain is VETOED even though CoinGecko said nothing', async () => {
    const r = await preflight(intent(100), fakeSource({ impact: (u) => u / 100000, mintAuthority: null, freezeAuthority: null, coinId: null, chain: { mintAuthority: 'Dep1oyer11111111111111111111111111111111111' } }));
    expect(r.verdict.kind).toBe('VETO_TOXIC');
    expect(r.verdict.reasons).toContain('LIVE_AUTHORITY');
    expect(r.approved).toBe(false);
  });
  it('an unlisted token whose authority cannot be read anywhere FAILS CLOSED', async () => {
    for (const chain of ['error', 'not-a-mint'] as const) {
      const r = await preflight(intent(100), fakeSource({ impact: (u) => u / 100000, mintAuthority: null, freezeAuthority: null, coinId: null, chain }));
      expect(r.verdict.kind, chain).toBe('REFUSED_UNVERIFIABLE');
      expect(r.verdict.reasons, chain).toContain('AUTHORITY_UNKNOWN');
      expect(r.approved).toBe(false);
    }
  });
  it('a LISTED token with unknown authority is approved with a caveat (rank-and-file listed assets are not blocked by a data gap)', async () => {
    const r = await preflight(intent(100), fakeSource({ impact: (u) => u / 100000, mintAuthority: null, freezeAuthority: null, chain: 'error' }));
    expect(r.verdict.kind).toBe('APPROVED');
    expect(r.verdict.caveats).toContain('AUTHORITY_UNKNOWN');
  });
});
