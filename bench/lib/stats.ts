export interface Interval { k: number; n: number; p: number; lo: number; hi: number }

const Z95 = 1.959963984540054;

export function wilson(k: number, n: number, z = Z95): Interval {
  if (!Number.isInteger(k) || !Number.isInteger(n) || k < 0 || n < 0 || k > n) throw new Error(`wilson: bad counts k=${k} n=${n}`);
  if (n === 0) return { k, n, p: NaN, lo: 0, hi: 1 };
  const p = k / n;
  const z2 = z * z;
  const centre = (p + z2 / (2 * n)) / (1 + z2 / n);
  const half = (z / (1 + z2 / n)) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return { k, n, p, lo: Math.max(0, centre - half), hi: Math.min(1, centre + half) };
}

/** True when a recorded rate is exactly what these counts give, so a rate or bound edited on its own shows. */
export function sameRate(recorded: Partial<Interval> | null | undefined, k: number, n: number): boolean {
  const want = wilson(k, n);
  return (['k', 'n', 'p', 'lo', 'hi'] as const).every(f => (Number.isNaN(want[f]) ? recorded?.[f] == null || Number.isNaN(recorded[f]) : Math.abs((recorded?.[f] ?? NaN) - want[f]) < 1e-9));
}

export interface PairedDiff { n: number; both: number; onlyA: number; onlyB: number; neither: number; pA: number; pB: number; diff: number; lo: number; hi: number }

/** Difference pA - pB for paired binary outcomes, with Newcombe's method 10 interval (95%). */
export function pairedDiff(pairs: Array<[boolean, boolean]>, z = Z95): PairedDiff {
  let a = 0, b = 0, c = 0, d = 0;
  for (const [x, y] of pairs) {
    if (x && y) a++; else if (x) b++; else if (y) c++; else d++;
  }
  const n = a + b + c + d;
  if (n === 0) return { n, both: 0, onlyA: 0, onlyB: 0, neither: 0, pA: NaN, pB: NaN, diff: NaN, lo: NaN, hi: NaN };
  const A = wilson(a + b, n, z);
  const B = wilson(a + c, n, z);
  const den = Math.sqrt((a + b) * (c + d) * (a + c) * (b + d));
  const phi = den === 0 ? 0 : (a * d - b * c) / den;
  const diff = A.p - B.p;
  const dl = Math.sqrt(Math.max(0, (A.p - A.lo) ** 2 - 2 * phi * (A.p - A.lo) * (B.hi - B.p) + (B.hi - B.p) ** 2));
  const du = Math.sqrt(Math.max(0, (A.hi - A.p) ** 2 - 2 * phi * (A.hi - A.p) * (B.p - B.lo) + (B.p - B.lo) ** 2));
  return { n, both: a, onlyA: b, onlyB: c, neither: d, pA: A.p, pB: B.p, diff, lo: diff - dl, hi: diff + du };
}

/** Round down for a rate we want high, up for a rate we want low, so no printed number flatters the result. */
export function pct(x: number, direction: 'down' | 'up' | 'nearest' = 'nearest', digits = 1): string {
  if (!Number.isFinite(x)) return 'n/a';
  const f = 10 ** digits;
  const v = x * 100 * f;
  const r = direction === 'down' ? Math.floor(v + 1e-9) : direction === 'up' ? Math.ceil(v - 1e-9) : Math.round(v);
  return (r / f).toFixed(digits) + '%';
}
