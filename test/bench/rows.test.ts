import { describe, expect, test } from 'bun:test';
import { assignHalves, parseRows, triggerCopies, validateRow, type Row } from '../../bench/lib/rows.ts';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const row = (id: string, skill: string | null, extra: Partial<Row> = {}): Row => ({ id, intent: `request ${id}`, expected_skill: skill, source: 'skill-text', ...extra });

describe('row validation', () => {
  test('accepts a well-formed row and rejects bad ones', () => {
    expect(validateRow(row('a1', 'brain-pdf'), 'x').id).toBe('a1');
    expect(() => validateRow({ ...row('a1', 'x'), extra: 1 }, 'x')).toThrow(/unknown field/);
    expect(() => validateRow({ ...row('a1', 'Bad Name') }, 'x')).toThrow(/expected_skill/);
    expect(() => validateRow({ ...row('a1', null), ambiguous_with: ['x'] }, 'x')).toThrow(/no-skill/);
    expect(() => validateRow({ ...row('a1', 'x'), source: 'other' as never }, 'x')).toThrow(/source/);
  });
  test('reports the file and line of a bad row', () => {
    expect(() => parseRows('{"id":"a","intent":"x","expected_skill":null,"source":"task-list"}\nnot json\n', 'f.jsonl')).toThrow('f.jsonl:2');
  });
});

describe('assignHalves', () => {
  test('splits each skill evenly, held-out first, and never moves an assigned row', () => {
    const rows = [...Array(6)].map((_, i) => row(`s${i}`, 'alpha')).concat([...Array(5)].map((_, i) => row(`n${i}`, null)));
    const a = assignHalves(rows);
    expect(a.filter(r => r.expected_skill === 'alpha' && r.half === 'heldout').length).toBe(3);
    expect(a.filter(r => r.expected_skill === null && r.half === 'heldout').length).toBe(3);
    const again = assignHalves([...a, row('s9', 'alpha')]);
    for (const r of a) expect(again.find(x => x.id === r.id)!.half).toBe(r.half);
    expect(again.find(x => x.id === 's9')!.half).toBe('heldout');
  });
  test('is deterministic', () => {
    const rows = [...Array(10)].map((_, i) => row(`r${i}`, 'beta'));
    expect(assignHalves(rows)).toEqual(assignHalves([...rows].reverse()).reverse().sort((x, y) => rows.findIndex(r => r.id === x.id) - rows.findIndex(r => r.id === y.id)));
  });
});

describe('triggerCopies', () => {
  test('flags a row that is a trigger phrase word for word', () => {
    const t = new Map([['alpha', ['make me a pdf']]]);
    const rows = [row('a', 'alpha', { intent: 'Make me a PDF!' }), row('b', 'alpha', { intent: 'make me a pdf of the notes' })];
    expect(triggerCopies(rows, t).map(r => r.id)).toEqual(['a']);
  });
});

describe('committed rows', () => {
  const dir = join(import.meta.dir, '..', '..', 'bench', 'rows');
  const files = ['gbrain.jsonl', 'no-skill.jsonl'].map(f => join(dir, f));
  const rows = files.flatMap(f => parseRows(readFileSync(f, 'utf8'), f));
  const map = JSON.parse(readFileSync(join(import.meta.dir, '..', '..', 'coverage', 'gbrain-skills.json'), 'utf8')).skills as Record<string, unknown>;
  const known = new Set([...Object.keys(map), ...readdirSync(join(import.meta.dir, '..', '..', 'skills'))]);
  test('every row is valid, has a half, and names only GBrain or gskills skills', () => {
    const ids = new Set<string>();
    for (const r of rows) {
      expect(ids.has(r.id)).toBe(false);
      ids.add(r.id);
      expect(r.half === 'heldout' || r.half === 'dev').toBe(true);
      for (const n of [r.expected_skill, ...(r.ambiguous_with ?? [])]) if (n !== null) expect(known.has(n)).toBe(true);
    }
  });
  test('meet the preregistered minimums', () => {
    const held = rows.filter(r => r.half === 'heldout');
    expect(held.filter(r => r.expected_skill !== null).length).toBeGreaterThanOrEqual(400);
    expect(held.filter(r => r.expected_skill === null).length).toBeGreaterThanOrEqual(300);
    expect(held.filter(r => r.source === 'task-list').length * 3).toBeGreaterThanOrEqual(held.length);
  });
  test('hold no email address or phone number', () => {
    for (const r of rows) {
      expect(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/.test(r.intent)).toBe(false);
      expect(/\+?\d[\d ().-]{8,}\d/.test(r.intent)).toBe(false);
    }
  });
});

describe('wave w4c dev rows', () => {
  test('each dev row is one of its skill\'s own routing-eval rows, word for word', () => {
    const root = join(import.meta.dir, '..', '..');
    const dir = join(root, 'bench', 'routing', 'w4c');
    const lines = (f: string) => readFileSync(f, 'utf8').split('\n').filter(l => l.trim() && !l.startsWith('//')).map(l => JSON.parse(l));
    let checked = 0;
    for (const f of readdirSync(dir).filter(x => x.endsWith('.jsonl'))) {
      for (const r of lines(join(dir, f)).filter(x => x.half === 'dev')) {
        const own = new Set(lines(join(root, 'skills', r.expected_skill, 'routing-eval.jsonl')).map(x => x.intent));
        expect({ id: r.id, matches: own.has(r.intent) }).toEqual({ id: r.id, matches: true });
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });
});

