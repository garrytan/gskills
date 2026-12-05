import { createHash } from 'node:crypto';
import type { Row } from './rows.ts';
import type { Engine, TurnInput } from './engine.ts';
import type { Materialized } from './topology.ts';
import { scoreRow } from './score.ts';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export interface ReplayTurn { turn: number; kind: string; hitNow: boolean; hitInSession: boolean; tokens: number; exhausted: boolean }
export interface ReplayResult {
  budget: number;
  sessions: number;
  turns: number;
  recallByTurn: Array<{ turn: number; skillRows: number; inBlock: number; inSession: number }>;
  exhaustedAt: Array<number | null>;
  medianExhaustedAt: number | null;
  spentTokens: number[];
}

const order = (seed: string, id: string) => createHash('sha256').update(`${seed}:${id}`).digest('hex');

/** Scripted sessions: held-out rows in a seeded order, cut into sessions of `turns` turns. */
export function buildSessions(rows: Row[], sessions: number, turns: number, seed = 'gskills-replay-v1'): Row[][] {
  const pool = rows.filter(r => r.half === 'heldout').sort((a, b) => (order(seed, a.id) < order(seed, b.id) ? -1 : 1));
  const out: Row[][] = [];
  for (let i = 0; i < sessions && (i + 1) * turns <= pool.length; i++) out.push(pool.slice(i * turns, (i + 1) * turns));
  return out;
}

/**
 * Replays each session through `gbrain skills resolve --session` at one
 * session token budget. A skill row counts as reached when its skill is in this
 * turn's block (inBlock), or was already suggested earlier in the session and
 * so sits in the agent's context (inSession).
 */
export async function replay(engine: Engine, m: Materialized, sessions: Row[][], budget: number, turn: Omit<TurnInput, 'message' | 'session_id'>, tag: string): Promise<ReplayResult> {
  const cfg = join(m.gbrainHome, '.gbrain', 'config.json');
  writeFileSync(cfg, JSON.stringify({ skills: { resolver: { session_token_budget: budget } } }) + '\n');
  const catalogs = m.catalogs.map(c => c.name);
  const byTurn = new Map<number, { skillRows: number; inBlock: number; inSession: number }>();
  const exhaustedAt: Array<number | null> = [];
  const spentTokens: number[] = [];
  try {
    for (let si = 0; si < sessions.length; si++) {
      const sid = `replay-${tag}-${budget}-${si}`;
      const seen = new Set<string>();
      let exhausted: number | null = null;
      let spent = 0;
      for (let t = 0; t < sessions[si]!.length; t++) {
        const row = sessions[si]![t]!;
        const out = await engine.resolve(m.gbrainHome, catalogs, { message: row.intent, ...turn, session_id: sid });
        const r = scoreRow(m, row, out);
        if (out.block) spent += out.block_tokens;
        if (out.budget_exhausted && exhausted === null) exhausted = t + 1;
        if (r.kind === 'skill') {
          const accept = r.expected!;
          const inSession = r.hit || [...seen].some(s => s.endsWith(`/${accept}`));
          const b = byTurn.get(t + 1) ?? { skillRows: 0, inBlock: 0, inSession: 0 };
          b.skillRows++; if (r.hit) b.inBlock++; if (inSession) b.inSession++;
          byTurn.set(t + 1, b);
        }
        for (const s of r.suggested) seen.add(s);
      }
      exhaustedAt.push(exhausted);
      spentTokens.push(spent);
    }
  } finally {
    rmSync(cfg, { force: true });
    rmSync(join(m.gbrainHome, '.gbrain', 'skill-index', 'sessions'), { recursive: true, force: true });
    mkdirSync(join(m.gbrainHome, '.gbrain'), { recursive: true });
  }
  const ex = exhaustedAt.filter((x): x is number => x !== null).sort((a, b) => a - b);
  const turns = Math.max(0, ...sessions.map(s => s.length));
  return {
    budget, sessions: sessions.length, turns,
    recallByTurn: [...byTurn.entries()].sort((a, b) => a[0] - b[0]).map(([turn, v]) => ({ turn, ...v })),
    exhaustedAt,
    medianExhaustedAt: ex.length * 2 > exhaustedAt.length ? ex[Math.floor((exhaustedAt.length - 1) / 2)] ?? null : null,
    spentTokens,
  };
}
