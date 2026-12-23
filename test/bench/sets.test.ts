import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chooseSets, excludedSkills, readSets } from '../../bench/run.ts';
import { materialize, parseSetup, type CatalogSpec } from '../../bench/lib/topology.ts';
import { scoreRow } from '../../bench/lib/score.ts';
import type { TurnOutput } from '../../bench/lib/engine.ts';

const RUN = join(import.meta.dir, '..', '..', 'bench', 'run.ts');
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

function skillsDir(names: string[]): string {
  const d = tmp('sets-skills-');
  for (const n of names) {
    mkdirSync(join(d, n), { recursive: true });
    writeFileSync(join(d, n, 'SKILL.md'), `---\nname: ${n}\ndescription: Synthetic skill ${n} for tests\n---\nBody of ${n}.\n`);
  }
  return d;
}

function setsFile(sets: Record<string, string[]>): string {
  const f = join(tmp('sets-file-'), 'sets.json');
  writeFileSync(f, JSON.stringify({ schema_version: 1, sets: Object.fromEntries(Object.entries(sets).map(([k, v]) => [k, { description: k, skills: v }])) }));
  return f;
}

const SETS = { default: ['def-skill'], extra: ['opt-skill'], more: ['other-skill'] };

describe('sets.json', () => {
  test('a missing sets file puts every skill in the default set', () => {
    const { sets, sha256 } = readSets(join(tmp('no-sets-'), 'sets.json'));
    expect(sets).toEqual({ default: [] });
    expect(sha256).toBeNull();
    expect(excludedSkills(sets, [])).toEqual([]);
  });
  test('the gated catalog leaves out every optional set; --sets adds them back', () => {
    const { sets } = readSets(setsFile(SETS));
    expect(excludedSkills(sets, [])).toEqual(['opt-skill', 'other-skill']);
    expect(excludedSkills(sets, ['extra'])).toEqual(['other-skill']);
    expect(excludedSkills(sets, chooseSets(sets, 'all'))).toEqual([]);
  });
  test('--sets takes all or named optional sets', () => {
    expect(chooseSets(SETS, 'all')).toEqual(['extra', 'more']);
    expect(chooseSets(SETS, 'extra')).toEqual(['extra']);
    expect(chooseSets(SETS, 'more,extra')).toEqual(['more', 'extra']);
    expect(chooseSets({ default: [] }, 'all')).toEqual([]);
  });
  test('a sets file with no default set is refused before anything is measured', () => {
    const f = join(tmp('sets-file-'), 'sets.json');
    writeFileSync(f, JSON.stringify({ schema_version: 1, sets: { extra: { description: 'x', skills: ['a'] } } }));
    expect(() => readSets(f)).toThrow('has no default set');
  });
  test('an unknown set is an error that names the known sets', () => {
    expect(() => chooseSets(SETS, 'extra,nope')).toThrow('unknown set nope; known sets: default, extra, more');
    expect(() => chooseSets(SETS, '')).toThrow(/set names or all/);
  });
});

describe('the gated catalog is the default set', () => {
  const spec = (exclude: string[]): CatalogSpec => ({
    gbrainSkills: skillsDir(['keeper']), gbrainKeep: ['keeper'], gskills: [skillsDir(['def-skill', 'opt-skill', 'unlisted'])], gskillsPlugin: 'gsk', gskillsExclude: exclude,
  });
  const turn = (name: string, catalog: string, id = name): TurnOutput => ({
    block: '<relevant_skills>...</relevant_skills>', block_tokens: 100, suggestions: [{ id, name, catalog, score: 1, match_strength: 'description' }],
    no_skill: false, block_reason: null, budget_exhausted: false, catalog_hash: 'h', gbrain_version: 't',
  });
  const row = { id: 'o1', intent: 'x', expected_skill: 'opt-skill', source: 'task-list', half: 'heldout' } as const;

  for (const harness of ['claude-code', 'codex']) {
    test(`${harness}: an optional-set skill is left out, and its rows count as absent until its set is in the catalog`, () => {
      const exclude = excludedSkills(readSets(setsFile({ default: ['def-skill'], extra: ['opt-skill'] })).sets, []);
      const gated = materialize(tmp('sets-root-'), parseSetup(harness), spec(exclude));
      expect(gated.present.gskills).toEqual(['def-skill', 'unlisted']);
      const withSet = materialize(tmp('sets-root-'), parseSetup(harness), spec([]));
      expect(withSet.present.gskills).toEqual(['def-skill', 'opt-skill', 'unlisted']);
      const out = harness === 'codex' ? turn('opt-skill', 'codex-user') : turn('opt-skill', 'claude-code-plugins', 'gsk:opt-skill');
      expect(scoreRow(gated, row, out).kind).toBe('absent');
      expect(scoreRow(withSet, row, out)).toMatchObject({ kind: 'skill', hit: true, rank: 1 });
    });
  }
});

/** A stand-in for the gbrain CLI: suggests the skill named by a pick:<name> token in the message, and nothing otherwise. */
const FAKE_GBRAIN = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('gbrain 0.0.0-test'); process.exit(0); }
if (a[0] === 'skills' && a[1] === 'index') process.exit(0);
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  const calls = process.env.FAKE_CALLS;
  if (calls) {
    const n = (existsSync(calls) ? Number(readFileSync(calls, 'utf8')) : 0) + 1;
    writeFileSync(calls, String(n));
    if (n === 1 && process.env.FAKE_EDIT) appendFileSync(process.env.FAKE_EDIT, '\\n');
    if (process.env.FAKE_FAIL_AFTER && n > Number(process.env.FAKE_FAIL_AFTER)) { console.error('fake gbrain stopped'); process.exit(1); }
  }
  const m = /pick:(\\S+)/.exec(JSON.parse(input).message);
  const suggestions = m ? [{ id: m[1], name: m[1], catalog: 'codex-user', score: 1, match_strength: 'name' }] : [];
  console.log(JSON.stringify({ block: m ? 'block' : '', block_tokens: m ? 10 : 0, suggestions, no_skill: !m, block_reason: m ? null : 'weak_top_match', budget_exhausted: false, catalog_hash: 'fake', gbrain_version: '0.0.0-test' }));
});
`;

function fixture() {
  const d = tmp('sets-run-');
  writeFileSync(join(d, 'gbrain.mjs'), FAKE_GBRAIN);
  const keep = join(d, 'keep.json');
  writeFileSync(keep, JSON.stringify({ skills: { keeper: { disposition: 'keep' } } }));
  const rows = [
    ...[1, 2, 3].map(i => ({ id: `d${i}`, intent: `pick:def-skill please ${i}`, expected_skill: 'def-skill', source: 'task-list', half: 'heldout' })),
    ...[1, 2, 3].map(i => ({ id: `o${i}`, intent: `the optional thing ${i}`, expected_skill: 'opt-skill', source: 'task-list', half: 'heldout' })),
    ...[1, 2].map(i => ({ id: `n${i}`, intent: `nothing needed ${i}`, expected_skill: null, source: 'task-list', half: 'heldout' })),
  ];
  writeFileSync(join(d, 'rows.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const prev = join(d, 'prev');
  mkdirSync(prev);
  const before = rows.map(r => ({ id: r.id, half: 'heldout', source: 'task-list', expected: r.expected_skill, accepted: r.expected_skill ? [r.expected_skill] : [], kind: r.expected_skill ? 'skill' : 'no-skill', block: !!r.expected_skill, hit: !!r.expected_skill, rank: r.expected_skill ? 1 : null, suggested: [], block_reason: null, block_tokens: 0 }));
  writeFileSync(join(prev, 'rows-codex.jsonl'), before.map(r => JSON.stringify(r)).join('\n') + '\n');
  let n = 0;
  const run = (extra: string[], env: Record<string, string> = {}, out = join(d, `out-${n++}`), previous = prev) => {
    const r = spawnSync('bun', [RUN, '--gbrain', `node ${join(d, 'gbrain.mjs')}`, '--gbrain-skills', skillsDir(['keeper']), '--keep', keep,
      '--gskills', skillsDir(['def-skill', 'opt-skill', 'other-skill']), '--project', tmp('sets-project-'), '--rows', join(d, 'rows.jsonl'),
      '--setups', 'codex', '--previous', previous, '--out', out, ...extra], { encoding: 'utf8', env: { ...process.env, ...env } });
    return { status: r.status, stderr: r.stderr, out };
  };
  const legacy = join(d, 'prev-legacy');
  mkdirSync(legacy);
  writeFileSync(join(legacy, 'rows-codex.jsonl'), before.map(({ accepted, ...r }) => JSON.stringify(r)).join('\n') + '\n');
  return { run, legacy };
}

const read = (out: string) => JSON.parse(readFileSync(join(out, 'results.json'), 'utf8'));
const rowsOf = (out: string, file: string) => readFileSync(join(out, file), 'utf8').trim().split('\n').map(l => JSON.parse(l));

describe('a run with --sets', () => {
  const f = fixture();
  const sets = setsFile(SETS);

  test('measures a second table that gates nothing, and the exit code comes from the default set only', () => {
    const r = f.run(['--sets-file', sets, '--sets', 'all']);
    expect(r.stderr).not.toContain('bench:');
    const res = read(r.out);
    expect(res.receipt.sets).toMatchObject({ path: sets, default_size: 1, with_sets: ['extra', 'more'] });
    expect(res.receipt.sets.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(res.setups[0].present.gskills).toBe(1);
    expect(res.setups[0].heldout.absent).toBe(3);
    expect(res.setups[0].wave_gate.pass).toBe(true);
    expect(res.with_sets.sets).toEqual(['extra', 'more']);
    expect(res.with_sets.setups[0].present.gskills).toBe(3);
    expect(res.with_sets.setups[0].heldout.absent).toBe(0);
    expect(res.with_sets.setups[0].wave_gate).toBeNull();
    expect(rowsOf(r.out, 'rows-codex.jsonl').filter(x => x.expected === 'opt-skill').map(x => x.kind)).toEqual(['absent', 'absent', 'absent']);
    const scored = rowsOf(r.out, 'rows-codex-with-sets.jsonl').filter(x => x.expected === 'opt-skill');
    expect(scored.map(x => [x.kind, x.hit])).toEqual([['skill', false], ['skill', false], ['skill', false]]);
    expect(r.status).toBe(3);
    const md = readFileSync(join(r.out, 'summary.md'), 'utf8');
    expect(md).toContain('## With optional sets: extra, more (the all-sets table)');
    expect(md).toContain('Release bars (launch gate, all sets)');
  }, 60_000);

  test('a named set adds only that set', () => {
    const res = read(f.run(['--sets-file', sets, '--sets', 'more']).out);
    expect(res.with_sets.setups[0].present.gskills).toBe(2);
    expect(res.with_sets.setups[0].heldout.absent).toBe(3);
  }, 60_000);

  test('a previous run whose rows carry no alternates and whose labels cannot be recovered fails the wave gate', () => {
    const r = f.run([], {}, undefined, f.legacy);
    const res = read(r.out);
    expect(res.setups[0].wave_gate.pass).toBe(false);
    expect(res.setups[0].wave_gate.reasons.join(' ')).toMatch(/regression check could not run: .*cannot be compared/);
    expect(r.status).toBe(4);
  }, 60_000);
  test('without --sets there is no second table', () => {
    const r = f.run(['--sets-file', sets]);
    expect(read(r.out).with_sets).toBeNull();
    expect(readFileSync(join(r.out, 'summary.md'), 'utf8')).not.toContain('With optional sets');
  }, 60_000);

  test('a run that stops part way leaves no results from an earlier run in its folder', () => {
    const out = tmp('sets-stale-');
    writeFileSync(join(out, 'results.json'), '{"receipt":{"label":"older run"}}\n');
    writeFileSync(join(out, 'summary.md'), '# older run\n');
    writeFileSync(join(out, 'rows-codex-with-sets.jsonl'), '{"id":"older"}\n');
    const r = f.run(['--sets-file', sets, '--sets', 'all'], { FAKE_CALLS: join(tmp('sets-calls-'), 'n'), FAKE_FAIL_AFTER: '0' }, out);
    expect(r.status).not.toBe(0);
    for (const file of ['results.json', 'summary.md', 'rows-codex-with-sets.jsonl']) expect(existsSync(join(out, file))).toBe(false);
  }, 60_000);

  test('a failed optional-set table is reported on its own and keeps the default results and exit code', () => {
    const r = f.run(['--sets-file', sets, '--sets', 'all'], { FAKE_CALLS: join(tmp('sets-calls-'), 'n'), FAKE_FAIL_AFTER: '8' });
    expect(r.stderr).toContain('with-sets table not measured');
    const res = read(r.out);
    expect(res.setups[0].heldout.absent).toBe(3);
    expect(res.with_sets).toMatchObject({ sets: ['extra', 'more'], gates: 'nothing' });
    expect(res.with_sets.error).toBeTruthy();
    expect(r.status).toBe(3);
    expect(readFileSync(join(r.out, 'summary.md'), 'utf8')).toContain('(not measured)');
  }, 60_000);

  test('the receipt hashes the sets.json the catalog was chosen from, even if the file changes during the run', () => {
    const file = setsFile(SETS);
    const before = createHash('sha256').update(readFileSync(file)).digest('hex');
    const r = f.run(['--sets-file', file], { FAKE_CALLS: join(tmp('sets-calls-'), 'n'), FAKE_EDIT: file });
    expect(createHash('sha256').update(readFileSync(file)).digest('hex')).not.toBe(before);
    expect(read(r.out).receipt.sets.sha256).toBe(before);
  }, 60_000);

  test('an unknown set stops the run and names the known sets', () => {
    const r = f.run(['--sets-file', sets, '--sets', 'nope']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('unknown set nope; known sets: default, extra, more');
  }, 60_000);

  test('with no sets file every skill is in the gated catalog, so the optional rows are scored and gated', () => {
    const missing = join(tmp('no-sets-'), 'sets.json');
    const r = f.run(['--sets-file', missing]);
    const res = read(r.out);
    expect(res.receipt.sets).toEqual({ path: missing, sha256: null, default_size: null, with_sets: null });
    expect(res.setups[0].present.gskills).toBe(3);
    expect(res.setups[0].heldout.absent).toBe(0);
    expect(res.setups[0].wave_gate).toMatchObject({ pass: false, comparable: true });
    expect(r.stderr).toMatch(/warning: codex: 3-point check against the previous run: right-skill rate fell/);
    expect(r.status).toBe(3);
  }, 60_000);
});
