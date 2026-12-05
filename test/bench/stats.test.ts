import { describe, expect, test } from 'bun:test';
import { pairedDiff, pct, wilson } from '../../bench/lib/stats.ts';

describe('wilson', () => {
  test('matches published values', () => {
    const a = wilson(0, 10);
    expect(a.lo).toBe(0);
    expect(a.hi).toBeCloseTo(0.2775, 4);
    const b = wilson(81, 263);
    expect(b.p).toBeCloseTo(0.30798, 4);
    expect(b.lo).toBeCloseTo(0.2553, 3);
    expect(b.hi).toBeCloseTo(0.3662, 3);
  });
  test('upper bound sits above the point estimate', () => {
    const w = wilson(60, 300);
    expect(w.p).toBeCloseTo(0.2, 9);
    expect(w.hi).toBeGreaterThan(0.2);
    expect(w.lo).toBeLessThan(0.2);
  });
  test('rejects impossible counts', () => {
    expect(() => wilson(5, 4)).toThrow();
    expect(() => wilson(-1, 4)).toThrow();
  });
  test('empty sample is not a pass', () => {
    const w = wilson(0, 0);
    expect(Number.isNaN(w.p)).toBe(true);
    expect(w.hi).toBe(1);
  });
});

describe('pairedDiff', () => {
  test('identical outcomes give zero difference with an interval around it', () => {
    const pairs: Array<[boolean, boolean]> = [...Array(50)].map((_, i) => [i % 2 === 0, i % 2 === 0]);
    const d = pairedDiff(pairs);
    expect(d.diff).toBe(0);
    expect(d.lo).toBeLessThanOrEqual(0);
    expect(d.hi).toBeGreaterThanOrEqual(0);
  });
  test('counts discordant pairs and brackets the difference', () => {
    const pairs: Array<[boolean, boolean]> = [];
    const add = (n: number, a: boolean, b: boolean) => { for (let i = 0; i < n; i++) pairs.push([a, b]); };
    add(12, true, true); add(9, true, false); add(2, false, true); add(4, false, false);
    const d = pairedDiff(pairs);
    expect([d.both, d.onlyA, d.onlyB, d.neither]).toEqual([12, 9, 2, 4]);
    expect(d.diff).toBeCloseTo(7 / 27, 9);
    expect(d.lo).toBeGreaterThan(0);
    expect(d.lo).toBeLessThan(d.diff);
    expect(d.hi).toBeGreaterThan(d.diff);
    expect(d.hi).toBeLessThan(1);
    const swapped = pairedDiff(pairs.map(([a, b]) => [b, a] as [boolean, boolean]));
    expect(swapped.diff).toBeCloseTo(-d.diff, 9);
    expect(swapped.lo).toBeCloseTo(-d.hi, 9);
  });
  test('more pairs give a narrower interval', () => {
    const make = (k: number) => [...Array(k)].flatMap((_, i) => [[i % 4 === 0, false], [true, true], [false, i % 8 === 0]] as Array<[boolean, boolean]>);
    const small = pairedDiff(make(20));
    const big = pairedDiff(make(200));
    expect(big.hi - big.lo).toBeLessThan(small.hi - small.lo);
  });
});

describe('pct', () => {
  test('rounds in the stated direction', () => {
    expect(pct(0.69996, 'down')).toBe('69.9%');
    expect(pct(0.20001, 'up')).toBe('20.1%');
    expect(pct(0.2, 'up')).toBe('20.0%');
  });
});
