import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countedRunGuard, exitCode, leftOutSetups, missingPreviousRows, parityFailure, previousLabels, previousWasCounted, renderSummary, rowsOutsideRepo, scoreWarnings } from '../../bench/run.ts';
import { regression } from '../../bench/lib/bars.ts';
import { ALL_SETUPS } from '../../bench/lib/topology.ts';

describe('a counted run compares itself with the run before it', () => {
  test('refuses without --previous unless marked as the first run', () => {
    expect(() => countedRunGuard({ counted: true, first: false })).toThrow(/--previous/);
    expect(() => countedRunGuard({ counted: true, first: true })).not.toThrow();
    expect(() => countedRunGuard({ counted: true, first: false, previous: 'out-before' })).not.toThrow();
  });
  test('refuses --first together with --previous', () => {
    expect(() => countedRunGuard({ counted: true, first: true, previous: 'out-before' })).toThrow(/contradict/);
  });
  test('names each measured setup the previous run has no rows for', () => {
    const d = mkdtempSync(join(tmpdir(), 'prev-'));
    writeFileSync(join(d, 'rows-codex.jsonl'), '');
    expect(missingPreviousRows(d, ALL_SETUPS)).toEqual(['claude-code', 'claude-code+gstack', 'codex+gstack']);
    expect(missingPreviousRows(join(d, 'missing'), [ALL_SETUPS[2]!])).toEqual(['codex']);
  });
  test('only a finished counted run serves as the previous run', () => {
    const d = mkdtempSync(join(tmpdir(), 'prev-'));
    expect(previousWasCounted(d)).toBe(false);
    writeFileSync(join(d, 'results.json'), JSON.stringify({ receipt: { counted: false } }));
    expect(previousWasCounted(d)).toBe(false);
    writeFileSync(join(d, 'results.json'), JSON.stringify({ receipt: { counted: true } }));
    expect(previousWasCounted(d)).toBe(true);
    writeFileSync(join(d, 'results.json'), JSON.stringify({ receipt: { counted: true, gate_excluded: false, settings: { router: false } } }));
    expect(previousWasCounted(d)).toBe(true);
    for (const bad of [
      { counted: true, gate_excluded: true },
      { counted: true, gate_excluded: 1 },
      { counted: true, gate_excluded: null },
      { counted: true, settings: { router: true } },
      { counted: true, settings: { router: 'true' } },
      { counted: true, settings: { router: 'on' } },
      { counted: true, settings: { router: 1 } },
      { counted: true, settings: { router: 'claude-haiku-5-5' } },
    ]) {
      writeFileSync(join(d, 'results.json'), JSON.stringify({ receipt: bad }));
      expect(previousWasCounted(d)).toBe(false);
    }
  });
  test('reads the previous run\'s labels from its row files in this tree or at its recorded commit, and refuses when they do not match', () => {
    const repo = mkdtempSync(join(tmpdir(), 'prev-labels-'));
    const git = (...a: string[]) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
    git('init', '-q');
    mkdirSync(join(repo, 'bench', 'rows'), { recursive: true });
    const text = [
      { id: 'r1', intent: 'one', expected_skill: 'old-skill', source: 'task-list' },
      { id: 'r2', intent: 'two', expected_skill: 'kept', ambiguous_with: ['other'], source: 'task-list' },
      { id: 'r3', intent: 'three', expected_skill: null, source: 'task-list' },
    ].map(r => JSON.stringify(r)).join('\n') + '\n';
    writeFileSync(join(repo, 'bench', 'rows', 'r.jsonl'), text);
    git('add', '.');
    git('commit', '-q', '-m', 'rows');
    const head = git('rev-parse', 'HEAD').stdout.trim();
    writeFileSync(join(repo, 'bench', 'rows', 'r.jsonl'), text.replace('old-skill', 'new-skill'));
    const prev = mkdtempSync(join(tmpdir(), 'prev-'));
    const receipt = (sha256: string) => writeFileSync(join(prev, 'results.json'), JSON.stringify({ receipt: { prereg: { head }, rows: { files: [{ path: 'bench/rows/r.jsonl', sha256 }] } } }));
    receipt(createHash('sha256').update(text).digest('hex'));
    expect([...previousLabels(prev, repo)]).toEqual([['r1', ['old-skill']], ['r2', ['kept', 'other']], ['r3', []]]);
    receipt('0'.repeat(64));
    expect(() => previousLabels(prev, repo)).toThrow(/recorded sha256/);
    writeFileSync(join(prev, 'results.json'), JSON.stringify({ receipt: { prereg: { head: '1'.repeat(40) }, rows: { files: [{ path: 'bench/rows/r.jsonl', sha256: '0'.repeat(64) }] } } }));
    expect(() => previousLabels(prev, repo)).toThrow(/not in this clone/);
    const now = createHash('sha256').update(text.replace('old-skill', 'new-skill')).digest('hex');
    writeFileSync(join(prev, 'results.json'), JSON.stringify({ receipt: { prereg: { head: '1'.repeat(40) }, rows: { files: [{ path: 'bench/rows/r.jsonl', sha256: now }] } } }));
    expect([...previousLabels(prev, repo)]).toEqual([['r1', ['new-skill']], ['r2', ['kept', 'other']], ['r3', []]]);
    writeFileSync(join(prev, 'results.json'), JSON.stringify({ receipt: {} }));
    expect(() => previousLabels(prev, repo)).toThrow(/cannot be compared/);
  });
  test('a recorded row path that is not a regular file in this tree falls back to the recorded commit', () => {
    const repo = mkdtempSync(join(tmpdir(), 'prev-dir-'));
    const git = (...a: string[]) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
    git('init', '-q');
    mkdirSync(join(repo, 'bench', 'rows'), { recursive: true });
    const text = JSON.stringify({ id: 'r1', intent: 'one', expected_skill: 'old-skill', source: 'task-list' }) + '\n';
    writeFileSync(join(repo, 'bench', 'rows', 'r.jsonl'), text);
    git('add', '.');
    git('commit', '-q', '-m', 'rows');
    const head = git('rev-parse', 'HEAD').stdout.trim();
    const prev = mkdtempSync(join(tmpdir(), 'prev-'));
    writeFileSync(join(prev, 'results.json'), JSON.stringify({ receipt: { prereg: { head }, rows: { files: [{ path: 'bench/rows/r.jsonl', sha256: createHash('sha256').update(text).digest('hex') }] } } }));
    rmSync(join(repo, 'bench', 'rows', 'r.jsonl'));
    mkdirSync(join(repo, 'bench', 'rows', 'r.jsonl'));
    expect([...previousLabels(prev, repo)]).toEqual([['r1', ['old-skill']]]);
    rmSync(join(repo, 'bench', 'rows', 'r.jsonl'), { recursive: true });
    const outside = join(mkdtempSync(join(tmpdir(), 'outside-')), 'r.jsonl');
    writeFileSync(outside, text);
    symlinkSync(outside, join(repo, 'bench', 'rows', 'r.jsonl'));
    expect([...previousLabels(prev, repo)]).toEqual([['r1', ['old-skill']]]);
    rmSync(join(repo, 'bench', 'rows'), { recursive: true });
    writeFileSync(join(repo, 'bench', 'rows'), 'not a folder');
    expect([...previousLabels(prev, repo)]).toEqual([['r1', ['old-skill']]]);
    rmSync(join(repo, 'bench', 'rows'));
    const elsewhere = mkdtempSync(join(tmpdir(), 'elsewhere-'));
    writeFileSync(join(elsewhere, 'r.jsonl'), text);
    symlinkSync(elsewhere, join(repo, 'bench', 'rows'));
    const gone = mkdtempSync(join(tmpdir(), 'prev-gone-'));
    writeFileSync(join(gone, 'results.json'), JSON.stringify({ receipt: { prereg: { head: '0'.repeat(40) }, rows: { files: [{ path: 'bench/rows/r.jsonl', sha256: createHash('sha256').update(text).digest('hex') }] } } }));
    expect(() => previousLabels(gone, repo)).toThrow(/not in this clone/);
    rmSync(join(repo, 'bench', 'rows'));
    mkdirSync(join(repo, 'bench', 'rows'));
    writeFileSync(join(repo, 'bench', 'rows', 'r.jsonl'), text);
    expect([...previousLabels(gone, repo)]).toEqual([['r1', ['old-skill']]]);
  });
  test('only an uncounted run may keep to development rows', () => {
    expect(() => countedRunGuard({ counted: false, first: false, half: 'dev' })).not.toThrow();
    expect(() => countedRunGuard({ counted: false, first: false, half: 'heldout' })).toThrow(/only dev/);
    expect(() => countedRunGuard({ counted: true, first: true, half: 'dev' })).toThrow(/every row/);
  });
  test('an uncounted run may skip the comparison', () => {
    expect(() => countedRunGuard({ counted: false, first: false })).not.toThrow();
  });
});

describe('a counted run reads only rows committed in the repository', () => {
  test('a row file outside the repository is named, and the summary says why the run does not count', () => {
    const d = mkdtempSync(join(tmpdir(), 'rows-'));
    writeFileSync(join(d, 'extra.jsonl'), '');
    const repoRows = join(import.meta.dir, '..', '..', 'bench', 'rows', 'no-skill.jsonl');
    expect(rowsOutsideRepo([repoRows, join(d, 'extra.jsonl')])).toEqual([join(d, 'extra.jsonl')]);
    const md = renderSummary({ label: 't', counted: false, not_counted_reason: 'it reads row files not committed in this repository (extra.jsonl)', rows: { files: [] }, keep: { path: 'k', sha256: 'c'.repeat(64), names: 0 } }, []);
    expect(md).toContain('Counted: no, because it reads row files not committed in this repository (extra.jsonl).');
  });
  test('an edited or untracked row file inside the repository is named too, even when its name looks like a pattern', () => {
    const repo = mkdtempSync(join(tmpdir(), 'repo-'));
    const git = (...a: string[]) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a]);
    git('init', '-q');
    for (const f of ['ab.jsonl', 'kept.jsonl', 'edited.jsonl']) writeFileSync(join(repo, f), '');
    git('add', '.');
    git('commit', '-q', '-m', 'rows');
    writeFileSync(join(repo, 'edited.jsonl'), '{}\n');
    writeFileSync(join(repo, 'a?.jsonl'), '');
    const files = ['kept.jsonl', 'edited.jsonl', 'a?.jsonl'].map(f => join(repo, f));
    expect(rowsOutsideRepo(files, repo)).toEqual(files.slice(1));
  });
});

describe('setups left out are named', () => {
  test('missing gstack folders leave out the gstack setups, with the option to pass', () => {
    const measured = ALL_SETUPS.filter(s => !s.gstack);
    expect(leftOutSetups(measured, {}, false)).toEqual([
      { setup: 'claude-code+gstack', reason: 'no gstack folder given (--gstack-claude)' },
      { setup: 'codex+gstack', reason: 'no gstack folder given (--gstack-codex)' },
    ]);
  });
  test('all four setups leave nothing out', () => {
    expect(leftOutSetups(ALL_SETUPS, { gstackClaude: 'a', gstackCodex: 'b' }, false)).toEqual([]);
  });
  test('setups dropped with --setups say so', () => {
    expect(leftOutSetups([ALL_SETUPS[0]!], {}, true).map(l => l.reason)).toEqual(Array(3).fill('not chosen with --setups'));
  });
});

describe('the exit code separates the release bars from the wave gate', () => {
  const setup = (release: boolean, gate: boolean | null, extra: Record<string, unknown> = {}) => ({
    setup: 'codex',
    verdict: { pass: release, powered: true, reasons: release ? [] : ['right skill in block on 60/100 held-out skill rows, under 70%'] },
    wave_gate: gate === null ? null : { pass: gate, comparable: true, reasons: gate ? [] : ['right-skill rate fell 9.0 points on 100 paired rows'] },
    ...extra,
  });
  test('0 when every setup was measured in full, and 3 when one was left out or nothing was measured', () => {
    expect(exitCode([setup(true, true), setup(true, null)], false)).toBe(0);
    expect(exitCode([setup(true, true)], true)).toBe(3);
    expect(exitCode([], false)).toBe(3);
  });
  test('a missed release bar or a fall of more than 3 points is a warning, not a failure (Amendment 250)', () => {
    const report = [setup(false, true), setup(true, false)];
    expect(exitCode(report, false)).toBe(0);
    expect(scoreWarnings(report)).toEqual([
      'codex: below the release bars: right skill in block on 60/100 held-out skill rows, under 70%',
      'codex: 3-point check against the previous run: right-skill rate fell 9.0 points on 100 paired rows',
    ]);
    expect(scoreWarnings([setup(true, true), setup(true, null)])).toEqual([]);
  });
  test('too few rows, an uncounted run, a check that could not compare, or a parity failure still fails', () => {
    expect(exitCode([setup(false, true, { verdict: { pass: false, powered: false, reasons: [] } })], false)).toBe(3);
    expect(exitCode([setup(true, true)], false, true)).toBe(4);
    expect(exitCode([setup(true, true, { wave_gate: { pass: false, comparable: false, reasons: [] } })], false)).toBe(4);
    expect(exitCode([setup(true, true, { wave_gate: { pass: true } })], false)).toBe(4);
    expect(exitCode([setup(true, null, { parity: { mismatches: ['r1'] } })], false)).toBe(4);
    expect(exitCode([setup(true, null, { parity: { mismatches: [], errors: 1 } })], false)).toBe(4);
  });
  test('a paired check with missing rows is not comparable, and one with a score that fell is', () => {
    const row = (id: string, hit: boolean) => ({ id, half: 'heldout', kind: 'skill', expected: 's', accepted: ['s'], hit, block: true }) as any;
    const before = Array.from({ length: 10 }, (_, i) => row('r' + i, true));
    expect(regression(before.map(r => ({ ...r, hit: false })), before)).toMatchObject({ pass: false, comparable: true });
    expect(regression([], before)).toMatchObject({ pass: false, comparable: false });
    expect(regression(before, [])).toMatchObject({ pass: false, comparable: false });
  });
});

describe('the summary records what the run read', () => {
  test('row files, the kept-skills file, the previous run and left-out setups appear', () => {
    const receipt = {
      label: 't', gbrain_version: '0', engine: 'cli', counted: true, first: false, previous: 'out-before',
      rows: { files: [{ path: 'rows-a.jsonl', sha256: 'a'.repeat(64) }, { path: 'rows-b.jsonl', sha256: 'b'.repeat(64) }] },
      keep: { path: 'keep.json', sha256: 'c'.repeat(64), names: 50 },
      setups_left_out: [{ setup: 'codex+gstack', reason: 'no gstack folder given (--gstack-codex)' }],
    };
    const md = renderSummary(receipt, []);
    expect(md).toContain('Rows: rows-a.jsonl (sha256 aaaaaaaaaaaa)');
    expect(md).toContain('Rows: rows-b.jsonl (sha256 bbbbbbbbbbbb)');
    expect(md).toContain('Kept GBrain skills: keep.json (sha256 cccccccccccc, 50 names)');
    expect(md).toContain('Previous run: out-before.');
    expect(md).toContain('Setups left out: codex+gstack (no gstack folder given (--gstack-codex)).');
  });

  test('openclaw settings and the distractor count appear when those setups ran', () => {
    const receipt = { label: 't', gbrain_version: '0', engine: 'lib', counted: true, rows: { files: [] }, keep: { path: 'k', sha256: 'c'.repeat(64), names: 0 },
      settings: { top_k: 5, top_gate: 0.6, openclaw: { top_k: 3, min_match_strength: 'description', top_gate: 0.6 } } };
    const setup = (name: string, distractor: number) => ({ setup: name, present: { gbrain: 1, gskills: 1, gstack: 0, project: 0, distractor },
      heldout: { skill: { k: 1, n: 2, p: 0.5, lo: 0.1, hi: 0.9 }, noSkill: { k: 0, n: 2, p: 0, lo: 0, hi: 0.6 }, absent: 0 }, verdict: { pass: false, reasons: ['x'] } });
    const md = renderSummary(receipt, [setup('openclaw', 0), setup('openclaw+crowded', 700)]);
    expect(md).toContain('The openclaw setups send top_k 3 and min_match_strength description, with top_gate 0.6.');
    expect(md).toContain('openclaw+crowded also has 700 distractor skills in its catalog.');
    expect(renderSummary({ ...receipt, settings: { top_k: 5, top_gate: 0.6 } }, [])).not.toContain('openclaw');
  });
});

describe('a parity mismatch', () => {
  test('is a reason not to count the run, with or without a previous run, for every setup', () => {
    for (const setup of ['claude-code', 'openclaw']) {
      const verdict = { pass: true, reasons: [] as string[] };
      const why = parityFailure(setup, { mismatches: ['g-1'] }, verdict, null);
      expect(why).toContain(setup + "'s rows g-1, so this run does not count");
      expect(verdict).toEqual({ pass: false, reasons: [why!] });
      const gate = { pass: true, reasons: [] as string[] };
      expect(parityFailure(setup, { mismatches: ['g-1'] }, { pass: true, reasons: [] }, gate)).toBe(why);
      expect(gate.pass).toBe(false);
    }
    expect(parityFailure('codex', { mismatches: [] }, { pass: true, reasons: [] }, null)).toBeNull();
    expect(parityFailure('codex', undefined, { pass: true, reasons: [] }, null)).toBeNull();
    expect(exitCode([], false, true)).toBe(4);
  });
});
