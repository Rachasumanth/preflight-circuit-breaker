import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalize, memoFor, sha256Bytes, sha256Hex } from '../shared/canonical.js';

describe('canonical JSON + sha256', () => {
  it('is independent of key order and whitespace', () => {
    expect(canonicalize({ b: 1, a: [2, { d: 1, c: 'x' }] })).toBe('{"a":[2,{"c":"x","d":1}],"b":1}');
    expect(canonicalize({ a: 1, b: 2 })).toBe(canonicalize(JSON.parse('{ "b": 2,\n "a": 1 }')));
  });
  it('rejects undefined and non-finite numbers', () => {
    expect(() => canonicalize({ a: undefined })).toThrow();
    expect(() => canonicalize({ a: NaN })).toThrow();
  });
  it('browser-fallback pure-JS sha256 equals node crypto for many lengths', () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 5000]) {
      const s = 'é€x'.repeat(n);
      const bytes = new TextEncoder().encode(s);
      expect(sha256Bytes(bytes)).toBe(createHash('sha256').update(bytes).digest('hex'));
    }
  });
  it('sha256Hex matches node and memo format is pfcb:v1:<hash>', async () => {
    const h = await sha256Hex('abc');
    expect(h).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(memoFor(h)).toBe('pfcb:v1:' + h);
  });
  it('any change to the bundle changes the hash', async () => {
    const a = await sha256Hex(canonicalize({ verdict: 'APPROVED', size: 100 }));
    const b = await sha256Hex(canonicalize({ verdict: 'APPROVED', size: 101 }));
    expect(a).not.toBe(b);
  });
});
