import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { preflight } from '../src/engine/preflight.js';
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
      if (s.observed_verdict!.safe_max_usd_size !== null) expect(r.verdict.safe_max_usd_size).toBe(s.observed_verdict!.safe_max_usd_size);
    });
  }

  it('replay serves only recorded payloads: anything else fails closed', async () => {
    const s = snaps[0];
    await expect(new ReplaySource(s).quote(s.mint, 123456)).rejects.toThrow(NoRecordedData);
    const r = await preflight({ mint: s.mint, claimed_symbol: s.symbol, usd_size: 123457, rwa_id: s.rwa_id }, new ReplaySource(s));
    expect(r.approved).toBe(false);
  });
});
