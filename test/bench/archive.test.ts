import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changedArchives } from '../../bench/archive.ts';
import { newestRun, readScores, renderScores } from '../../bench/report.ts';

const ROOT = join(import.meta.dir, '..', '..');

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'archive-'));
  const git = (...a: string[]) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
  const put = (file: string, text: string) => { mkdirSync(join(dir, file, '..'), { recursive: true }); writeFileSync(join(dir, file), text); };
  const commit = (m: string) => { git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', m); return git('rev-parse', 'HEAD').stdout.trim(); };
  git('init', '-q');
  return { dir, git, put, commit };
}

describe('archived results stay as published', () => {
  const rows = '{"id":"a","kind":"skill","hit":true}\n{"id":"b","kind":"skill","hit":false}\n';
  test('a new run and an unrelated edit pass', () => {
    const r = repo();
    r.put('bench/results/one/rows-codex.jsonl', rows);
    r.put('README.md', 'x\n');
    const base = r.commit('base');
    r.put('bench/results/two/rows-codex.jsonl', rows);
    r.put('README.md', 'y\n');
    r.commit('add a run');
    expect(changedArchives(base, r.dir)).toEqual([]);
  });
  test('two rows swapped with the same totals, a deleted file and a renamed file all fail', () => {
    const r = repo();
    for (const f of ['one', 'two', 'three']) r.put(`bench/results/${f}/rows-codex.jsonl`, rows);
    const base = r.commit('base');
    r.put('bench/results/one/rows-codex.jsonl', '{"id":"a","kind":"skill","hit":false}\n{"id":"b","kind":"skill","hit":true}\n');
    r.git('rm', '-q', 'bench/results/two/rows-codex.jsonl');
    r.git('mv', 'bench/results/three', 'bench/results/four');
    r.commit('tamper');
    expect(changedArchives(base, r.dir).sort()).toEqual(['changed bench/results/one/rows-codex.jsonl', 'deleted bench/results/three/rows-codex.jsonl', 'deleted bench/results/two/rows-codex.jsonl']);
  });
  test('a run that only the base has gained is not a deletion, and an unreadable base fails', () => {
    const r = repo();
    r.commit('base');
    const branch = r.git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    r.git('checkout', '-qb', 'change');
    r.commit('change');
    r.git('checkout', '-q', branch);
    r.put('bench/results/one/rows-codex.jsonl', rows);
    const base = r.commit('a run lands first');
    r.git('checkout', '-q', 'change');
    expect(changedArchives(base, r.dir)).toEqual([]);
    expect(() => changedArchives('0'.repeat(40), r.dir)).toThrow(/cannot compare/);
  });
});

test('the recount fails when an archived run lost a rows file or a row no longer matches its published total', () => {
  const dir = mkdtempSync(join(tmpdir(), 'recount-gap-'));
  try {
    mkdirSync(join(dir, 'bench', 'results'), { recursive: true });
    for (const name of readdirSync(join(ROOT, 'bench'))) {
      if (name === 'suites') continue;
      if (name !== 'results') cpSync(join(ROOT, 'bench', name), join(dir, 'bench', name), { recursive: true });
      else for (const run of readdirSync(join(ROOT, 'bench', name))) symlinkSync(join(ROOT, 'bench', name, run), join(dir, 'bench', name, run), 'dir');
    }
    for (const name of ['coverage', 'lib']) cpSync(join(ROOT, name), join(dir, name), { recursive: true });
    cpSync(join(ROOT, 'sets.json'), join(dir, 'sets.json'));
    const run = 'archive-lock-advice-v4', copy = join(dir, 'bench', 'results', run);
    const recount = () => { const r = spawnSync('bun', [join(dir, 'bench', 'recount.ts')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); return { status: r.status, out: r.stdout }; };
    rmSync(copy);
    cpSync(join(ROOT, 'bench', 'results', run), copy, { recursive: true });
    const file = join(copy, 'rows-codex.jsonl'), text = readFileSync(file, 'utf8');
    const summary = join(copy, 'results.json'), published = readFileSync(summary, 'utf8');
    for (const [rate, field] of [['skill', 'p'], ['noSkill', 'hi']] as const) {
      const res = JSON.parse(published);
      res.setups.find((s: any) => s.setup === 'codex').heldout[rate][field] = 0.1;
      writeFileSync(summary, JSON.stringify(res));
      expect(recount()).toEqual({ status: 1, out: expect.stringContaining('MISMATCH ' + run + ' codex') });
    }
    writeFileSync(summary, published);
    writeFileSync(file, text.replace('"hit":true', '"hit":false'));
    expect(recount()).toEqual({ status: 1, out: expect.stringContaining('MISMATCH ' + run + ' codex') });
    rmSync(file);
    expect(recount()).toEqual({ status: 1, out: expect.stringContaining('MISSING ' + run + ' codex') });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

describe('the score report', () => {
  /** The archived run as a full checkout judges it: a shallow one can't read the commit it was measured at. */
  const trusted = (name: string) => { const s = readScores(name); return renderScores({ ...s, verdict: { ...s.verdict, blocking: [] } }); };
  test('says MISSED and warns for a score outside its target, and never calls it met', () => {
    const { markdown, warnings } = trusted('archive-lock-advice-v4');
    const row = markdown.split('\n').find(l => l.startsWith('| default | claude-code |'))!;
    expect(row).toContain('338 of 633 (53.3%) | **MISSED** |');
    expect(row).toContain('114 of 456 (25.0%, up to 29.2%) | **MISSED** |');
    expect(warnings).toContain('default claude-code: right skill shown on 53.3% of requests, target at least 70%');
    expect(markdown).toMatch(/^## Skill routing scores: \d+ warning\(s\)/);
  });
  test('reads a run that holds both tables in one folder the same way as a separate pair', () => {
    const cells = (name: string) => trusted(name).markdown.split('\n').filter(l => /^\| (default|all-sets) \|/.test(l)).map(l => l.split('|').slice(1, 8).join('|'));
    expect(cells('archive-lock-advice-v4-all-sets')).toEqual(cells('archive-lock-advice-v4'));
    expect(cells('archive-lock-advice-v4')).toHaveLength(8);
  });
  test('shows no number from a run that cannot be trusted, only why', () => {
    const s = readScores('archive-lock-advice-v4');
    const r = renderScores({ ...s, verdict: { ...s.verdict, blocking: ['GATE_SETS_PARTIAL: the table with every optional set left out meetings'] } });
    expect(r.trusted).toBe(false);
    expect(r.markdown).toContain('left out meetings');
    expect(r.markdown).not.toMatch(/\d+ of \d+|\d%/);
  });
  test('shows no number when results.json claims a score, a bound or a 3-point result that its rows do not give', () => {
    const results = mkdtempSync(join(tmpdir(), 'report-forged-')), name = 'archive-lock-advice-v4';
    try {
      for (const n of [name, name + '-all-sets', 'archive-self-check-v4']) cpSync(join(ROOT, 'bench', 'results', n), join(results, n), { recursive: true });
      const file = join(results, name, 'results.json'), published = readFileSync(file, 'utf8');
      const forged = (edit: (x: any) => void) => { const x = JSON.parse(published); edit(x); writeFileSync(file, JSON.stringify(x)); return readScores(name, ROOT, results); };
      const claims: Array<[RegExp, (x: any) => void]> = [
        [/default claude-code: results\.json gives other scores/, x => { x.setups[0].heldout.skill.p = 0.95; }],
        [/default claude-code: results\.json gives other scores/, x => { x.setups[0].heldout.noSkill.hi = 0.1; }],
        [/default claude-code: results\.json gives other scores/, x => { x.setups.push(x.setups[0]); }],
        [/default claude-code: results\.json gives another 3-point result/, x => { x.setups[0].wave_gate.pass = !x.setups[0].wave_gate.pass; }],
        [/records no previous run and was not counted with --first/, x => { x.receipt.previous = null; }],
        [/its previous run, never-archived, isn't in bench\/results\//, x => { x.receipt.previous = '/elsewhere/never-archived'; }],
      ];
      const told = (s: { verdict: { blocking: string[] } }) => s.verdict.blocking.filter(b => /results\.json|previous run/.test(b)).join(' ');
      expect(told(forged(() => {}))).toBe('');
      for (const [why, edit] of claims) {
        const s = forged(edit);
        expect(told(s)).toMatch(why);
        expect(renderScores(s)).toMatchObject({ trusted: false, markdown: expect.not.stringMatching(/\d+ of \d+|\d%/) });
      }
      writeFileSync(file, published);
      const rows = join(results, name, 'rows-claude-code.jsonl');
      writeFileSync(rows, readFileSync(rows, 'utf8').replaceAll('"hit":true', '"hit":false'));
      const slid = readScores(name, ROOT, results).cells[0]!;
      expect([slid.skill.k, slid.check!.pass]).toEqual([0, false]);
      rmSync(join(results, 'archive-self-check-v4', 'rows-codex.jsonl'));
      expect(readScores(name, ROOT, results).verdict.blocking.join(' ')).toMatch(/its rows can't be recounted/);
    } finally {
      rmSync(results, { recursive: true, force: true });
    }
  }, 60_000);
  test('picks the run measured at the newest commit in this history', () => {
    const r = repo();
    const first = r.commit('first'), second = r.commit('second');
    const add = (name: string, head: string, counted = true) => {
      for (const n of [name, name + '-all-sets']) r.put(`bench/results/${n}/results.json`, JSON.stringify({ receipt: { counted, prereg: { head } } }));
    };
    add('older', first);
    add('newer', second);
    add('uncounted', second, false);
    add('elsewhere', 'f'.repeat(40));
    expect(newestRun(r.dir)).toBe('newer');
    const third = r.commit('third');
    r.put('bench/results/both-tables-in-one/results.json', JSON.stringify({ receipt: { counted: true, prereg: { head: third } }, with_sets: { setups: [] } }));
    expect(newestRun(r.dir)).toBe('both-tables-in-one');
  });
});
