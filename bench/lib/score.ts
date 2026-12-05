import type { Row } from './rows.ts';
import type { Materialized, Origin } from './topology.ts';
import { originOf } from './topology.ts';
import type { TurnOutput } from './engine.ts';
import { wilson, type Interval } from './stats.ts';

export interface RowResult {
  id: string;
  half: 'heldout' | 'dev';
  source: Row['source'];
  expected: string | null;
  /** The expected skill and its accepted alternates, by name; missing on rows from runs before 2026-11-23. */
  accepted?: string[];
  kind: 'skill' | 'no-skill' | 'absent';
  block: boolean;
  hit: boolean;
  rank: number | null;
  suggested: string[];
  block_reason: string | null;
  block_tokens: number;
}

/** Which origin a named skill comes from in this setup (GBrain's kept set, else gskills), or null when the setup lacks it. */
export function expectedOrigin(m: Materialized, name: string): Origin | null {
  if (m.present.gbrain.includes(name)) return 'gbrain';
  if (m.present.gskills.includes(name)) return 'gskills';
  return null;
}

export function scoreRow(m: Materialized, row: Row, out: TurnOutput): RowResult {
  const suggested = out.suggestions.map(s => `${originOf(m, s)}/${s.name}`);
  const block = out.block.length > 0;
  const base = { id: row.id, half: row.half ?? 'heldout', source: row.source, expected: row.expected_skill, accepted: row.expected_skill === null ? [] : [row.expected_skill, ...(row.ambiguous_with ?? [])], block, suggested, block_reason: out.block_reason, block_tokens: out.block_tokens } as const;
  if (row.expected_skill === null) return { ...base, kind: 'no-skill', hit: false, rank: null };
  const accept = [row.expected_skill, ...(row.ambiguous_with ?? [])]
    .map(n => { const o = expectedOrigin(m, n); return o ? `${o}/${n}` : null; })
    .filter((x): x is string => x !== null);
  if (!expectedOrigin(m, row.expected_skill)) return { ...base, kind: 'absent', hit: false, rank: null };
  const idx = suggested.findIndex(s => accept.includes(s));
  return { ...base, kind: 'skill', hit: block && idx >= 0, rank: idx >= 0 ? idx + 1 : null };
}

export interface Summary {
  skill: Interval;
  noSkill: Interval;
  bySource: Record<string, { skill: Interval; noSkill: Interval }>;
  absent: number;
  medianBlockTokens: number | null;
}

export function summarize(results: RowResult[], half: 'heldout' | 'dev' = 'heldout'): Summary {
  const rs = results.filter(r => r.half === half);
  const rate = (xs: RowResult[], kind: 'skill' | 'no-skill') => {
    const ys = xs.filter(r => r.kind === kind);
    return wilson(ys.filter(r => (kind === 'skill' ? r.hit : r.block)).length, ys.length);
  };
  const bySource: Summary['bySource'] = {};
  for (const src of ['skill-text', 'task-list']) {
    const xs = rs.filter(r => r.source === src);
    bySource[src] = { skill: rate(xs, 'skill'), noSkill: rate(xs, 'no-skill') };
  }
  const tokens = rs.filter(r => r.block).map(r => r.block_tokens).sort((a, b) => a - b);
  return {
    skill: rate(rs, 'skill'),
    noSkill: rate(rs, 'no-skill'),
    bySource,
    absent: rs.filter(r => r.kind === 'absent').length,
    medianBlockTokens: tokens.length ? tokens[Math.floor((tokens.length - 1) / 2)]! : null,
  };
}

export interface PerSkill { skill: string; heldout: number; hits: number; pass: boolean }

/** Per-skill bar: a skill passes when it is in the block for at least two thirds of its held-out rows, with at least 3 rows. */
export function perSkill(results: RowResult[], skills: string[]): PerSkill[] {
  return skills.map(skill => {
    const rs = results.filter(r => r.half === 'heldout' && r.kind === 'skill' && r.expected === skill);
    const hits = rs.filter(r => r.hit).length;
    return { skill, heldout: rs.length, hits, pass: rs.length >= 3 && hits * 3 >= rs.length * 2 };
  });
}
