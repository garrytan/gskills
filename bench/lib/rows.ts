import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export type Source = 'skill-text' | 'task-list';
export type Half = 'heldout' | 'dev';

export interface Row {
  id: string;
  intent: string;
  expected_skill: string | null;
  ambiguous_with?: string[];
  source: Source;
  half?: Half;
  writer?: string;
}

export const SPLIT_SALT = 'gskills-bench-v1';
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SKILL = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function validateRow(o: unknown, where: string): Row {
  const bad = (msg: string): never => { throw new Error(`${where}: ${msg}`); };
  if (!o || typeof o !== 'object' || Array.isArray(o)) bad('not a JSON object');
  const r = o as Record<string, unknown>;
  const known = new Set(['id', 'intent', 'expected_skill', 'ambiguous_with', 'source', 'half', 'writer']);
  for (const k of Object.keys(r)) if (!known.has(k)) bad(`unknown field "${k}"`);
  if (typeof r.id !== 'string' || !ID.test(r.id)) bad('id must be 1-128 characters of letters, digits, . _ : -');
  if (typeof r.intent !== 'string' || !r.intent.trim()) bad('intent must be a non-empty string');
  if (r.expected_skill !== null && (typeof r.expected_skill !== 'string' || !SKILL.test(r.expected_skill))) bad('expected_skill must be a skill name or null');
  if (r.ambiguous_with !== undefined) {
    if (!Array.isArray(r.ambiguous_with) || r.ambiguous_with.some(x => typeof x !== 'string' || !SKILL.test(x))) bad('ambiguous_with must be a list of skill names');
    if (r.expected_skill === null && r.ambiguous_with.length) bad('a no-skill row cannot have ambiguous_with');
  }
  if (r.source !== 'skill-text' && r.source !== 'task-list') bad('source must be "skill-text" or "task-list"');
  if (r.half !== undefined && r.half !== 'heldout' && r.half !== 'dev') bad('half must be "heldout" or "dev"');
  if (r.writer !== undefined && typeof r.writer !== 'string') bad('writer must be a string');
  return r as unknown as Row;
}

export function parseRows(text: string, file = '<rows>'): Row[] {
  const rows: Row[] = [];
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let o: unknown;
    try { o = JSON.parse(line); } catch { throw new Error(`${file}:${i + 1}: not valid JSON`); }
    rows.push(validateRow(o, `${file}:${i + 1}`));
  });
  return rows;
}

export function loadRows(files: string[]): Row[] {
  const rows = files.flatMap(f => parseRows(readFileSync(f, 'utf8'), f));
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.id)) throw new Error(`duplicate row id ${r.id}`);
    seen.add(r.id);
  }
  return rows;
}

const splitKey = (id: string) => createHash('sha256').update(`${SPLIT_SALT}:${id}`).digest('hex');

/**
 * Give every row without a half one, never moving a row that has one.
 * Within each expected skill (no-skill rows form one group), unassigned rows
 * are ordered by a salted hash of their id and alternate held-out, dev,
 * held-out..., continuing from the group's existing balance, so each skill's
 * rows split evenly and the held-out half gets any odd row.
 */
export function assignHalves(rows: Row[]): Row[] {
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const g = r.expected_skill ?? '<no-skill>';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(r);
  }
  const out = new Map<string, Row>();
  for (const members of groups.values()) {
    let held = members.filter(r => r.half === 'heldout').length;
    let dev = members.filter(r => r.half === 'dev').length;
    for (const r of members) if (r.half) out.set(r.id, r);
    const todo = members.filter(r => !r.half).sort((a, b) => (splitKey(a.id) < splitKey(b.id) ? -1 : 1));
    for (const r of todo) {
      const half: Half = held <= dev ? 'heldout' : 'dev';
      if (half === 'heldout') held++; else dev++;
      out.set(r.id, { ...r, half });
    }
  }
  return rows.map(r => out.get(r.id)!);
}

/** Rows that copy one of a skill's trigger phrases word for word (case-insensitive) are not allowed. */
export function triggerCopies(rows: Row[], triggers: Map<string, string[]>): Row[] {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  return rows.filter(r => {
    if (!r.expected_skill) return false;
    const t = triggers.get(r.expected_skill) ?? [];
    return t.some(x => norm(x).split(' ').length >= 3 && norm(r.intent) === norm(x));
  });
}
