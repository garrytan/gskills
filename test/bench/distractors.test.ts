import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { distractors } from '../../bench/distractors/generate.ts';

const REPO = join(import.meta.dir, '..', '..');
const DIR = join(REPO, 'bench', 'distractors', 'skills');

describe('the crowded condition\'s distractor skills', () => {
  test('the committed folder is exactly what the seeded generator writes, so anyone can rerun it', () => {
    const want = distractors();
    const have = readdirSync(DIR).sort().flatMap(r => readdirSync(join(DIR, r)).sort().map(n => ({ root: r, name: n, text: readFileSync(join(DIR, r, n, 'SKILL.md'), 'utf8') })));
    expect(have.length).toBe(700);
    expect(have).toEqual([...want].sort((a, b) => (a.root + '/' + a.name < b.root + '/' + b.name ? -1 : 1)));
  });
  test('no folder passes OpenClaw\'s default load caps, and no distractor shares a name with a real skill', () => {
    for (const r of readdirSync(DIR)) expect(readdirSync(join(DIR, r)).length).toBeLessThanOrEqual(200);
    const names = new Set(distractors().map(d => d.name));
    expect(names.size).toBe(700);
    const real = [...readdirSync(join(REPO, 'skills')), ...Object.keys(JSON.parse(readFileSync(join(REPO, 'coverage', 'gbrain-skills.json'), 'utf8')).skills)];
    expect(real.filter(n => names.has(n))).toEqual([]);
  });
  test('the generator replaces only its own root-* folders and refuses a folder that holds anything else', () => {
    const gen = (out: string) => spawnSync('bun', [join(REPO, 'bench', 'distractors', 'generate.ts'), '--out', out], { encoding: 'utf8' });
    const busy = mkdtempSync(join(tmpdir(), 'distractors-busy-'));
    writeFileSync(join(busy, 'keep.txt'), 'mine\n');
    const refused = gen(busy);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('holds more than root-* folders');
    expect(readdirSync(busy)).toEqual(['keep.txt']);
    const stale = mkdtempSync(join(tmpdir(), 'distractors-stale-'));
    mkdirSync(join(stale, 'root-9', 'old'), { recursive: true });
    writeFileSync(join(stale, 'root-9', 'old', 'SKILL.md'), 'old\n');
    expect(gen(stale).status).toBe(0);
    expect(existsSync(join(stale, 'root-9'))).toBe(false);
    expect(readdirSync(stale).sort()).toEqual(['root-1', 'root-2', 'root-3', 'root-4']);
  });
});
