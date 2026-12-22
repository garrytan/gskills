import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { committedFolders, measuredSpec, preregReceipt } from '../../bench/run.ts';
import { parseSetup, type CatalogSpec } from '../../bench/lib/topology.ts';

const PREREG = join(import.meta.dir, '..', '..', 'bench', 'PREREG.md');
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const V1 = { bytes: 8613, sha256: '57cb19c12bb16436bfbdd7647d87ff1201f34551a7ca62684afcbdfca48f371f' };
const A88 = { bytes: 364738, sha256: 'c8f31dd086755e3133dd18a8d6d8306e707fdf398054e01d92a1bc96b5688177' };
const A251 = { bytes: 1110696, sha256: 'adad0a2fd7cb7eb7537763e1df0322f4b0fd923b07c86334a19b92302d946934' };
const CURRENT = '3ebec086b25b39d26254bbc55c3ed8def2708e2c8f4d25f08d873171236b75f1';

describe('the preregistration file', () => {
  test('keeps version 1 intact at the top', () => {
    expect(sha(readFileSync(PREREG).subarray(0, V1.bytes))).toBe(V1.sha256);
  });
  test('keeps frozen Amendment 88 history intact before Amendment 89', () => {
    expect(sha(readFileSync(PREREG).subarray(0, A88.bytes))).toBe(A88.sha256);
  });
  test('keeps everything through Amendment 251 intact before Amendment 250', () => {
    expect(sha(readFileSync(PREREG).subarray(0, A251.bytes))).toBe(A251.sha256);
  });
  test('is the reviewed version; a change needs a dated amendment and a new hash here', () => {
    expect(sha(readFileSync(PREREG))).toBe(CURRENT);
  });
});

function repo(): string {
  const d = mkdtempSync(join(tmpdir(), 'prereg-'));
  const git = (...a: string[]) => spawnSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
  git('init', '-q');
  mkdirSync(join(d, 'bench', 'lib'), { recursive: true });
  writeFileSync(join(d, 'bench', 'PREREG.md'), 'bars\n');
  writeFileSync(join(d, 'bench', 'lib', 'bars.ts'), 'export const X = 1;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'freeze');
  return d;
}

describe('counted runs need a frozen bench', () => {
  test('a committed, unchanged bench is accepted and recorded', () => {
    const d = repo();
    const r = preregReceipt(true, d);
    expect(r.bench_clean).toBe(true);
    expect(r.committed_in).toMatch(/^[0-9a-f]{40}$/);
    expect(r.head).toBe(r.committed_in);
  });
  test('an edited preregistration, an edited bar or a new file refuses a counted run', () => {
    for (const edit of [['PREREG.md', 'lower bars\n'], ['lib/bars.ts', 'export const X = 0;\n'], ['rows-new.jsonl', '{}\n']] as const) {
      const d = repo();
      writeFileSync(join(d, 'bench', edit[0]), edit[1]);
      expect(() => preregReceipt(true, d)).toThrow(/counted run/);
      expect(preregReceipt(false, d).bench_clean).toBe(false);
    }
  });
  test('an edited, new or deleted skill, sets.json or coverage file refuses a counted run, so it never records a commit it was not measured on', () => {
    const inputs = () => {
      const d = repo();
      const git = (...a: string[]) => spawnSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
      mkdirSync(join(d, 'skills', 'a'), { recursive: true });
      writeFileSync(join(d, 'skills', 'a', 'SKILL.md'), '---\nname: a\n---\n');
      writeFileSync(join(d, 'sets.json'), '{"sets":{"default":{"skills":["a"]}}}\n');
      mkdirSync(join(d, 'coverage'));
      writeFileSync(join(d, 'coverage', 'gbrain-skills.json'), '{}\n');
      git('add', '.');
      git('commit', '-q', '-m', 'inputs');
      return d;
    };
    expect(preregReceipt(true, inputs()).bench_clean).toBe(true);
    const edits: Array<(d: string) => void> = [
      d => writeFileSync(join(d, 'skills', 'a', 'SKILL.md'), '---\nname: a\n---\nOne more line.\n'),
      d => { mkdirSync(join(d, 'skills', 'b')); writeFileSync(join(d, 'skills', 'b', 'SKILL.md'), '---\nname: b\n---\n'); },
      d => rmSync(join(d, 'skills', 'a', 'SKILL.md')),
      d => writeFileSync(join(d, 'sets.json'), '{"sets":{"default":{"skills":[]}}}\n'),
      d => writeFileSync(join(d, 'coverage', 'gbrain-skills.json'), '{"skills":{}}\n'),
      d => { writeFileSync(join(d, '.gitignore'), 'tmp/\n'); mkdirSync(join(d, 'skills', 'tmp')); writeFileSync(join(d, 'skills', 'tmp', 'SKILL.md'), '---\nname: tmp\n---\n'); },
    ];
    for (const edit of edits) {
      const d = inputs();
      edit(d);
      expect(() => preregReceipt(true, d)).toThrow(/GATE_RUN_STALE/);
      expect(() => preregReceipt(false, d)).not.toThrow();
    }
  });
  test('a counted run measures the skills its commit holds, so an edit made while it runs never reaches the catalog', () => {
    const d = repo();
    const git = (...a: string[]) => spawnSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
    mkdirSync(join(d, 'skills', 'a'), { recursive: true });
    writeFileSync(join(d, 'skills', 'a', 'SKILL.md'), 'committed\n');
    git('add', '.');
    git('commit', '-q', '-m', 'skills');
    const head = preregReceipt(true, d).head!;
    writeFileSync(join(d, 'skills', 'a', 'SKILL.md'), 'edited mid-run\n');
    mkdirSync(join(d, 'skills', 'b'));
    writeFileSync(join(d, 'skills', 'b', 'SKILL.md'), 'added mid-run\n');
    const into = mkdtempSync(join(tmpdir(), 'committed-'));
    const [skills, outside] = committedFolders(head, [join(d, 'skills'), '/elsewhere/skills'], into, d);
    expect(readFileSync(join(skills, 'a', 'SKILL.md'), 'utf8')).toBe('committed\n');
    expect(existsSync(join(skills, 'b'))).toBe(false);
    expect(outside).toBe('/elsewhere/skills');
  });
  test('a counted crowded run measures the distractors its commit holds, never the working tree', () => {
    const d = repo();
    const git = (...a: string[]) => spawnSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
    const dist = join(d, 'bench', 'distractors', 'skills');
    mkdirSync(join(dist, 'root-1', 'a'), { recursive: true });
    writeFileSync(join(dist, 'root-1', 'a', 'SKILL.md'), 'committed\n');
    writeFileSync(join(d, '.gitignore'), 'tmp/\n');
    git('add', '.');
    git('commit', '-q', '-m', 'distractors');
    const head = preregReceipt(true, d).head!;
    writeFileSync(join(dist, 'root-1', 'a', 'SKILL.md'), 'edited mid-run\n');
    mkdirSync(join(dist, 'root-1', 'tmp'), { recursive: true });
    writeFileSync(join(dist, 'root-1', 'tmp', 'SKILL.md'), 'ignored\n');
    const spec = { gskills: [], distractors: dist } as unknown as CatalogSpec;
    const into = mkdtempSync(join(tmpdir(), 'committed-'));
    const crowded = measuredSpec(spec, [parseSetup('openclaw+crowded')], head, into, d);
    expect(readFileSync(join(crowded.distractors!, 'root-1', 'a', 'SKILL.md'), 'utf8')).toBe('committed\n');
    expect(existsSync(join(crowded.distractors!, 'root-1', 'tmp'))).toBe(false);
    expect(measuredSpec(spec, [parseSetup('openclaw')], head, mkdtempSync(join(tmpdir(), 'committed-')), d).distractors).toBe(dist);
  });
});
