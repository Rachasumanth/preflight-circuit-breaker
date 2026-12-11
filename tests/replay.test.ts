import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { preflight } from '../src/engine/preflight.js';
import { policy } from '../src/policy/policy.js';
import { ReplaySource, type CapturedSnapshot } from '../src/providers/replay.js';
import { NoRecordedData } from '../src/providers/types.js';

const dir = join(import.meta.dirname, '..', 'fixtures', 'captured');
const snaps: CapturedSnapshot[] = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));

describe('captured real incidents replay through the same engine', () => {
  it('has captured incidents with UTC timestamps', () => {
    expect(snaps.length).toBeGreaterThanOrEqual(1);
    for (const s of snaps) expect(new Date(s.captured_at_utc).toISOString()).toBe(s.captured_at_utc);
  });

  for (const s of snaps) {
    it(`${s.id}: replay reproduces the live verdict`, async () => {
      const r = await preflight({ mint: s.mint, claimed_symbol: s.symbol, usd_size: s.observed_usd!, rwa_id: s.rwa_id }, new ReplaySource(s));
      expect(r.verdict.kind).toBe(s.observed_verdict!.kind);
      expect(r.verdict.reasons).toEqual(s.observed_verdict!.reasons);
      expect(r.verdict.data_source).toEqual({ mode: 'replay', captured_at_utc: s.captured_at_utc });
      // Only a size refusal carries a safe size (policy v1.1). Captures recorded a size on vetoes too; that field is not compared.
      if (r.verdict.kind !== 'REFUSED_OVERSIZE') expect(r.verdict.safe_max_usd_size).toBeNull();
      const observedSafe = r.verdict.kind === 'REFUSED_OVERSIZE' ? s.observed_verdict!.safe_max_usd_size : null;
      if (observedSafe !== null && s.jupiter_exit !== undefined) expect(r.verdict.safe_max_usd_size).toBe(observedSafe); // current captures reproduce exactly
      // Captures from before policy v1.1 cannot be bisected beyond the sizes they recorded, so the new bound may be looser, never tighter than the truth.
      if (observedSafe !== null && s.jupiter_exit === undefined && r.verdict.safe_max_usd_size !== null) expect(r.verdict.safe_max_usd_size).toBeLessThanOrEqual(observedSafe);
    });
  }

  it('replay serves only recorded payloads: anything else fails closed', async () => {
    const s = snaps[0];
    await expect(new ReplaySource(s).quote(s.mint, 123456)).rejects.toThrow(NoRecordedData);
    const r = await preflight({ mint: s.mint, claimed_symbol: s.symbol, usd_size: 123457, rwa_id: s.rwa_id }, new ReplaySource(s));
    expect(r.approved).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The review's counter-example: a one-sided pool passed the liquidity gate and only the ticker collision caught it.
// ---------------------------------------------------------------------------------------------------------------------
describe('the drooling pool is rejected by the liquidity gate itself, not only by its ticker', () => {
  const load = (dir: string, prefix: string): CapturedSnapshot => {
    const d = join(import.meta.dirname, '..', 'fixtures', dir);
    return JSON.parse(readFileSync(join(d, readdirSync(d).find((f) => f.startsWith(prefix))!), 'utf8'));
  };
  /** The same token as if it had a unique ticker: only the recorded ticker-collision search result is emptied. */
  const uniqueTicker = (s: CapturedSnapshot): CapturedSnapshot => {
    const c = structuredClone(s);
    const k = Object.keys(c.coingecko).find((x) => x.startsWith('/search'))!;
    (c.coingecko[k].body as { coins: unknown[] }).coins = [];
    return c;
  };
  const run = (s: CapturedSnapshot) => preflight({ mint: s.mint, claimed_symbol: s.symbol, usd_size: 25000, rwa_id: s.rwa_id }, new ReplaySource(s));

  it('control: with its real ticker collision the token is vetoed by the identity gate', async () => {
    const r = await run(load('captured', 'ghost-drooling'));
    expect(r.verdict.gates.find((g) => g.gate === 'identity')!.status).toBe('veto');
  });
  it('with a unique ticker, identity passes but the liquidity gate vetoes it: no exit route and a dormant pool', async () => {
    const r = await run(uniqueTicker(load('captured', 'ghost-drooling')));
    expect(r.verdict.gates.find((g) => g.gate === 'identity')!.status).toBe('pass');
    const liq = r.verdict.gates.find((g) => g.gate === 'liquidity')!;
    expect(liq.status).toBe('veto');
    expect(liq.reasons).toEqual(expect.arrayContaining(['NO_EXIT_ROUTE', 'DORMANT_POOL']));
    expect(r.verdict.kind).toBe('VETO_TOXIC');
    expect(r.approved).toBe(false);
  });
  it('the OLD capture of the same token (taken before the exit check existed) is also vetoed by the liquidity gate', async () => {
    const r = await run(uniqueTicker(load('captured-legacy', 'impostor-drooling')));
    const liq = r.verdict.gates.find((g) => g.gate === 'liquidity')!;
    expect(liq.status).toBe('veto');
    expect(liq.reasons).toContain('DORMANT_POOL'); // $1.1B TVL, almost no volume
    // At $1.1B advertised TVL, proving the implied depth needs a $2.3M quote, above the probe cap: reported, not guessed.
    expect(String((liq.metrics as Record<string, unknown>).ghost_check)).toMatch(/not testable/);
    expect(r.verdict.caveats).toContain('EXIT_NOT_RECORDED');
  });
  it('the formerly "clean" XAUT capture is no longer approved', async () => {
    const r = await run(load('captured', 'ghost-XAUT'));
    expect(r.verdict.kind).toBe('VETO_TOXIC');
    expect(r.verdict.reasons).toEqual(expect.arrayContaining(['NO_EXIT_ROUTE', 'DORMANT_POOL']));
  });
  it('clean captures with real sell-side data are approved and show the exit check', async () => {
    const r = await run(load('captured', 'clean-Bonk'));
    expect(r.verdict.kind).toBe('APPROVED');
    const m = r.verdict.gates.find((g) => g.gate === 'liquidity')!.metrics as Record<string, unknown>;
    expect(m.exit_checked).toBe(true);
    expect(m.exit_no_route).toBe(false);
    expect(Number(m.exit_roundtrip_loss_pct)).toBeLessThan(15);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Round 3: blue chips with concentrated holders (RAY, USDT) are not blocked; a comparable long-tail token (TRUMP) still is.
// ---------------------------------------------------------------------------------------------------------------------
describe('established-coin exception, on real captured data', () => {
  const load = (prefix: string): CapturedSnapshot => {
    const d = join(import.meta.dirname, '..', 'fixtures', 'captured');
    return JSON.parse(readFileSync(join(d, readdirSync(d).find((f) => f.startsWith(prefix))!), 'utf8'));
  };
  const run = (s: CapturedSnapshot, usd = 25000) => preflight({ mint: s.mint, claimed_symbol: s.symbol, usd_size: usd, rwa_id: s.rwa_id }, new ReplaySource(s));
  const holders = (r: Awaited<ReturnType<typeof run>>) => r.verdict.gates.find((g) => g.gate === 'holders')!;

  it('RAY: one wallet holds about half the supply, and the order is approved with the LISTED_CONCENTRATION note and its numbers', async () => {
    const r = await run(load('clean-RAY'));
    const g = holders(r);
    expect(Number(g.metrics.top1_pct)).toBeGreaterThan(policy.holders.top1_max_pct); // it IS concentrated
    expect(r.verdict.kind).toBe('APPROVED');
    expect(g.caveats).toContain('LISTED_CONCENTRATION');
    expect(g.metrics.established_softened).toBe(true);
    expect(g.explanation).toMatch(/Concentrated, but not blocked/);
  });
  it('USDT: the same, with a top holder above the 35% limit', async () => {
    const r = await run(load('clean-USDT'));
    expect(Number(holders(r).metrics.top1_pct)).toBeGreaterThan(policy.holders.top1_max_pct);
    expect(r.verdict.kind).toBe('APPROVED');
    expect(holders(r).caveats).toContain('LISTED_CONCENTRATION');
  });
  it('TRUMP (rank in the low hundreds, listed, large volume, but 68% in one wallet) is still vetoed', async () => {
    const r = await run(load('holders-TRUMP'));
    expect(r.verdict.kind).toBe('VETO_TOXIC');
    expect(r.verdict.reasons).toContain('TOP_HOLDER_CONCENTRATION');
    expect(holders(r).metrics.established_softened).toBe(false);
  });
  it('the drooling counter-example is still vetoed (by the liquidity gate under a unique ticker)', async () => {
    const d = join(import.meta.dirname, '..', 'fixtures', 'captured');
    const c = JSON.parse(readFileSync(join(d, readdirSync(d).find((f) => f.startsWith('ghost-drooling'))!), 'utf8')) as CapturedSnapshot;
    const k = Object.keys(c.coingecko).find((x) => x.startsWith('/search'))!;
    (c.coingecko[k].body as { coins: unknown[] }).coins = [];
    const r = await run(c);
    expect(r.verdict.kind).toBe('VETO_TOXIC');
    expect(r.verdict.gates.find((g) => g.gate === 'liquidity')!.reasons).toEqual(expect.arrayContaining(['NO_EXIT_ROUTE', 'DORMANT_POOL']));
  });
  it('the softened holder verdict recomputes from the stored bundle alone, market data included', async () => {
    const { recomputeHolderGate } = await import('../src/engine/recompute.js');
    for (const prefix of ['clean-RAY', 'clean-USDT', 'holders-TRUMP']) {
      const r = await run(load(prefix));
      const stored = holders(r);
      const again = recomputeHolderGate(JSON.parse(JSON.stringify(r.bundle)));
      expect(again.status, prefix).toBe(stored.status);
      expect(again.metrics, prefix).toEqual(stored.metrics);
      expect(again.caveats ?? [], prefix).toEqual(stored.caveats ?? []);
    }
  });
});
