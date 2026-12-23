import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { computeCoreEngineSha256 } from '../../bench/lib/engine.ts';
import { carriedPoints, changeGate, isNonRoutingSkillSidecar, isReportOnly, sameEngine, staleRun, validateConfig, type GateRow, type GateSide } from '../../bench/lib/gate.ts';
import { materialize } from '../../bench/lib/topology.ts';
import { candidateProblems, gate, gateWarnings, unqualified } from '../../bench/gate.ts';

setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, '..', '..');
const CONFIG = join(ROOT, 'bench', 'gate.json');
const none0 = { rightSkill: 0, shownWhenNone: 0 };
const FIXTURE_SETS = join(import.meta.dir, 'fixtures', 'gate', 'sets.json');

const FIXTURE_SETS_SHA = new Bun.CryptoHasher('sha256').update(readFileSync(FIXTURE_SETS)).digest('hex');
const FIXTURE_OPTIONAL_SETS = Object.keys(JSON.parse(readFileSync(FIXTURE_SETS, 'utf8')).sets).filter(k => k !== 'default');

const FIXTURE_COVERAGE = '{}\n';

const BASELINE = JSON.parse(readFileSync(CONFIG, 'utf8')).baseline;
const ENGINE = JSON.parse(readFileSync(join(ROOT, BASELINE.default, 'results.json'), 'utf8')).receipt.engine_version.match(/^@gskills\/core@(.+)\+r(\d+)$/);

/** A throwaway checkout standing for the tree being gated: a synthetic sets.json with the committed runs' set names, one skill, a coverage file, and a stand-in core engine with the baseline's version, in one commit. The stand-in keeps these tests about the gate: a change to packages/core is no reason for them to fail. */
function fixtureTree() {
  const dir = mkdtempSync(join(tmpdir(), 'gate-tree-'));
  const git = (...a: string[]) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
  mkdirSync(join(dir, 'skills', 'a'), { recursive: true });
  writeFileSync(join(dir, 'skills', 'a', 'SKILL.md'), '---\nname: a\n---\n');
  mkdirSync(join(dir, 'coverage'));
  writeFileSync(join(dir, 'coverage', 'gbrain-skills.json'), FIXTURE_COVERAGE);
  mkdirSync(join(dir, 'packages', 'core', 'src', 'resolver'), { recursive: true });
  writeFileSync(join(dir, 'packages', 'core', 'src', 'resolver', 'resolver.ts'), 'export {};\n');
  writeFileSync(join(dir, 'packages', 'core', 'package.json'), JSON.stringify({ version: ENGINE[1], type: 'module' }));
  mkdirSync(join(dir, 'lib', 'core'), { recursive: true });
  writeFileSync(join(dir, 'lib', 'core', 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(dir, 'lib', 'core', 'resolver.js'), `export class ResolverError extends Error {}\nexport const errorTurnOutput = () => ({ ranker: { version: ${ENGINE[2]} } });\n`);
  cpSync(FIXTURE_SETS, join(dir, 'sets.json'));
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
  const head = git('rev-parse', 'HEAD').stdout.trim(), engineSha = computeCoreEngineSha256(dir)!;
  return { dir, git, head, engineSha, config: configAt(head, engineSha) };
}

/** bench/gate.json with its baseline runs copied and re-pointed at the fixture tree, so a candidate on the stand-in engine and the baseline are the same build. */
function configAt(head: string, engineSha: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'gate-cfg-')), 'gate.json');
  const at = (run: string) => relative(ROOT, runAt(basename(run), head, undefined, engineSha));
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(CONFIG, 'utf8')), baseline: { ...BASELINE, default: at(BASELINE.default), all_sets: at(BASELINE.all_sets) } }));
  return file;
}

/** A copy of a committed run, re-pointed at the fixture tree's commit, checkout, sets file (and core engine sha when applicable) and marked as counted without --first, with an optional edit to its results.json. */
function runAt(name: string, head: string, edit?: (x: any) => void, engineSha?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'gate-run-'));
  cpSync(join(ROOT, 'bench', 'results', name), dir, { recursive: true });
  const res = JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8'));
  res.receipt.prereg.head = head;
  const checkout = isAbsolute(res.receipt.sets.path) ? dirname(res.receipt.sets.path) + '/' : '';
  const rel = (p: string) => (checkout && p.startsWith(checkout) ? p.slice(checkout.length) : p);
  res.receipt.gskills = res.receipt.gskills.map(rel);
  res.receipt.sets.path = rel(res.receipt.sets.path);
  res.receipt.keep.path = rel(res.receipt.keep.path);
  res.receipt.sets.sha256 = FIXTURE_SETS_SHA;
  res.receipt.keep.sha256 = new Bun.CryptoHasher('sha256').update(FIXTURE_COVERAGE).digest('hex');
  if (Array.isArray(res.receipt.sets.with_sets)) res.receipt.sets.with_sets = [...FIXTURE_OPTIONAL_SETS];
  if (res.receipt.engine_kind === 'core' && engineSha) res.receipt.engine_sha256 = engineSha;
  res.receipt.first = false;
  edit?.(res);
  writeFileSync(join(dir, 'results.json'), JSON.stringify(res));
  return dir;
}

/** n skill rows for skill "s" (the first h hit) and m no-skill rows (the first k shown), all held-out. */
function side(n: number, h: number, m: number, k: number, edit?: (rows: GateRow[]) => void): GateSide {
  const rows: GateRow[] = [];
  for (let i = 0; i < n; i++) rows.push({ id: 's' + i, half: 'heldout', kind: 'skill', expected: 's', hit: i < h, block: true });
  for (let i = 0; i < m; i++) rows.push({ id: 'n' + i, half: 'heldout', kind: 'no-skill', expected: null, hit: false, block: i < k });
  rows.push({ id: 'dev0', half: 'dev', kind: 'skill', expected: 's', hit: false, block: false });
  edit?.(rows);
  const labels = new Map(rows.map(r => [r.id, r.expected ? [r.expected] : []]));
  return { rows, labels };
}

describe('the change gate counts movement away from the bars from a fixed baseline', () => {
  test('identical runs pass with nothing away', () => {
    const g = changeGate(side(100, 50, 100, 40), side(100, 50, 100, 40), { carried: none0, limit: 1 });
    expect(g.pass).toBe(true);
    expect([g.rightSkill.awayRows, g.shownWhenNone.awayRows, g.rightSkill.n, g.shownWhenNone.n]).toEqual([0, 0, 100, 100]);
  });
  test('one point away passes and a little more fails, on each rate', () => {
    expect(changeGate(side(100, 50, 100, 40), side(100, 49, 100, 41), { carried: none0, limit: 1 }).pass).toBe(true);
    const skill = changeGate(side(100, 50, 100, 40), side(100, 48, 100, 40), { carried: none0, limit: 1 });
    expect([skill.pass, skill.rightSkill.pass, skill.rightSkill.away]).toEqual([false, false, 2]);
    const shown = changeGate(side(100, 50, 100, 40), side(100, 50, 100, 42), { carried: none0, limit: 1 });
    expect([shown.pass, shown.shownWhenNone.pass, shown.shownWhenNone.away]).toEqual([false, false, 2]);
  });
  test('moves toward the bars are free and offset moves away on the same rate', () => {
    const g = changeGate(side(100, 50, 100, 40), side(100, 50, 100, 30, rows => { for (const id of ['s0', 's1', 's2']) rows.find(r => r.id === id)!.hit = false; for (const id of ['s50', 's51']) rows.find(r => r.id === id)!.hit = true; }), { carried: none0, limit: 1 });
    expect([g.rightSkill.awayRows, g.shownWhenNone.awayRows, g.pass]).toEqual([1, -10, true]);
  });
  test('points carried from earlier segments count against the limit, and credit carries too', () => {
    expect(changeGate(side(100, 50, 100, 40), side(100, 49, 100, 40), { carried: { rightSkill: 0.5, shownWhenNone: 0 }, limit: 1 }).pass).toBe(false);
    expect(changeGate(side(100, 50, 100, 40), side(100, 48, 100, 40), { carried: { rightSkill: -1, shownWhenNone: 0 }, limit: 1 }).pass).toBe(true);
    const segs = [{ amendment: 'A', reason: 'r', carry: { default: { codex: { right_skill: { away_rows: 3, rows: 600 }, shown_when_none: { away_rows: -1, rows: 400 } } } } }, { amendment: 'B', reason: 'r', carry: { default: { codex: { right_skill: { away_rows: 2, rows: 400 } } } } }];
    expect(carriedPoints(segs, 'default', 'codex', 'right_skill')).toBeCloseTo(1, 12);
    expect(carriedPoints(segs, 'default', 'codex', 'shown_when_none')).toBeCloseTo(-0.25, 12);
    expect(carriedPoints(segs, 'all-sets', 'codex', 'right_skill')).toBe(0);
  });
  test('development rows are never paired', () => {
    const g = changeGate(side(10, 5, 10, 5), side(10, 5, 10, 5, rows => { rows.find(r => r.id === 'dev0')!.hit = true; }), { carried: none0, limit: 1 });
    expect(g.rightSkill.n).toBe(10);
  });
});

describe('targets that leave the gated catalog stay counted', () => {
  const moved = (candHit: boolean) => {
    const base = side(100, 50, 10, 0);
    base.withSets = base.rows.map(r => ({ ...r }));
    const cand = side(100, 50, 10, 0, rows => { for (const r of rows.slice(0, 5)) { r.kind = 'absent'; r.hit = false; } });
    cand.withSets = base.withSets.map(r => ({ ...r, hit: r.id.startsWith('s') && Number(r.id.slice(1)) < 5 ? candHit : r.hit }));
    return changeGate(base, cand, { carried: none0, limit: 1 });
  };
  test('a pure move to an optional set costs nothing: both sides read from the catalog with every set', () => {
    const g = moved(true);
    expect([g.counts.moved, g.rightSkill.awayRows, g.rightSkill.n, g.pass]).toEqual([5, 0, 100, true]);
  });
  test('a move cannot launder a slide on the moved skill', () => {
    const g = moved(false);
    expect([g.counts.moved, g.rightSkill.awayRows, g.pass]).toEqual([5, 5, false]);
  });
  test('a removed target counts as a miss', () => {
    const base = side(100, 50, 10, 0);
    base.withSets = base.rows;
    const cand = side(100, 50, 10, 0, rows => { for (const r of rows.slice(0, 3)) { r.kind = 'absent'; r.hit = false; } });
    cand.withSets = cand.rows;
    const g = changeGate(base, cand, { carried: none0, limit: 1 });
    expect([g.counts.removed, g.rightSkill.awayRows, g.pass]).toEqual([3, 3, false]);
  });
  test('without the catalog with every set, a missing target is an error, not a free pass', () => {
    const g = changeGate(side(10, 5, 1, 0), side(10, 5, 1, 0, rows => { rows[0]!.kind = 'absent'; }), { carried: none0, limit: 1 });
    expect(g.pass).toBe(false);
    expect(g.errors.join(' ')).toMatch(/no all-sets table/);
  });
  test('a renamed target pairs under its new name only when the rename is recorded', () => {
    const cand = side(10, 5, 1, 0, rows => { for (const r of rows) if (r.expected === 's') r.expected = 't'; });
    expect(changeGate(side(10, 5, 1, 0), cand, { carried: none0, limit: 1, renames: { s: 't' } })).toMatchObject({ pass: true, counts: { renamed: 11 - 1 } });
    const g = changeGate(side(10, 5, 1, 0), cand, { carried: none0, limit: 1 });
    expect(g.pass).toBe(false);
    expect(g.errors.join(' ')).toMatch(/without a recorded reset/);
  });
  test('a label change or a dropped row without a recorded reset fails the gate', () => {
    const relabel = side(10, 5, 2, 0, rows => { rows.find(r => r.id === 'n0')!.kind = 'skill'; rows.find(r => r.id === 'n0')!.expected = 's'; });
    expect(changeGate(side(10, 5, 2, 0), relabel, { carried: none0, limit: 1 }).pass).toBe(false);
    const dropped = side(10, 5, 2, 0, rows => { rows.splice(0, 1); });
    expect(changeGate(side(10, 5, 2, 0), dropped, { carried: none0, limit: 1 }).errors.join(' ')).toMatch(/went missing/);
  });
  test('requests that join the catalog are counted but not paired', () => {
    const base = side(10, 5, 1, 0, rows => { rows[0]!.kind = 'absent'; });
    const g = changeGate(base, side(10, 5, 1, 0), { carried: none0, limit: 1 });
    expect([g.counts.joined, g.rightSkill.n]).toEqual([1, 9]);
  });
});

describe('bun bench/gate.ts on the committed runs', () => {
  const tree = fixtureTree();
  test('the baseline named in bench/gate.json is qualified, and gating it against itself passes with nothing away', () => {
    const [def, all] = [BASELINE.default, BASELINE.all_sets].map(run => JSON.parse(readFileSync(join(ROOT, run, 'results.json'), 'utf8')));
    expect([unqualified(def, 'default'), unqualified(all, 'all sets'), sameEngine(def.receipt, all.receipt)]).toEqual([[], [], true]);
    const r = gate(runAt('v4-gate-bridge-59-all-sets', tree.head, undefined, tree.engineSha), undefined, tree.config, ROOT, tree.dir);
    expect(r.notes).toEqual([]);
    expect(r.pass).toBe(true);
    for (const install of ['default', 'all-sets']) for (const g of Object.values(r.report[install]!)) expect([g.rightSkill.awayRows, g.shownWhenNone.awayRows, g.errors]).toEqual([0, 0, []]);
    expect(r.report.default!['claude-code']!.rightSkill.n).toBe(633);
  });
  test('a run that misses one more request than the baseline is one request away on right skill in Claude Code', () => {
    const dir = runAt('v4-gate-bridge-59-all-sets', tree.head, undefined, tree.engineSha);
    const file = join(dir, 'rows-claude-code.jsonl');
    const rows = readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const missed = rows.find(x => x.half === 'heldout' && x.kind === 'skill' && x.hit);
    missed.hit = false;
    writeFileSync(file, rows.map(x => JSON.stringify(x)).join('\n') + '\n');
    const r = gate(dir, undefined, tree.config, ROOT, tree.dir);
    expect(r.report.default!['claude-code']!.rightSkill.awayRows).toBe(1);
    expect(r.pass).toBe(true);
  });
  test('a run far over the limit is reported with its numbers and does not block, and a row it lacks still does', () => {
    const dir = runAt('v4-gate-bridge-55-all-sets', tree.head, undefined, tree.engineSha);
    const file = join(dir, 'rows-claude-code.jsonl');
    const rows = readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const save = (xs: any[]) => writeFileSync(file, xs.map(x => JSON.stringify(x)).join('\n') + '\n');
    for (const r of rows.filter(x => x.half === 'heldout' && x.kind === 'skill' && x.hit).slice(0, 60)) r.hit = false;
    save(rows);
    const low = gate(dir, undefined, CONFIG, ROOT, tree.dir);
    expect(low.report.default!['claude-code']!.rightSkill).toMatchObject({ awayRows: 60, pass: false });
    expect([low.pass, low.blocking]).toEqual([false, []]);
    expect(gateWarnings(low.notes, low.report).join(' ')).toMatch(/default claude-code, right skill: \+\d+\.\d\d points away from the bars, over the limit/);
    save(rows.filter(r => r.id !== rows.find(x => x.half === 'heldout' && x.kind === 'skill').id));
    const short = gate(dir, undefined, CONFIG, ROOT, tree.dir);
    expect(short.blocking.join(' ')).toMatch(/default claude-code: 1 baseline rows changed label or went missing/);
  });
  test('a candidate on another engine build fails until the reset is recorded, and an uncounted one is information only', () => {
    const legacyCfg = join(mkdtempSync(join(tmpdir(), 'gate-legacy-')), 'gate.json');
    const baseCfg = JSON.parse(readFileSync(CONFIG, 'utf8'));
    writeFileSync(legacyCfg, JSON.stringify({
      limit_points: 1,
      baseline: { default: 'bench/results/checkpoint-794', all_sets: 'bench/results/checkpoint-794-all-sets', amendment: 'Amendment 22, 2026-12-02' },
      renames: {},
      segments: baseCfg.archived_epochs[0].segments.slice(0, 2),
    }));
    for (const edit of [(x: any) => { x.receipt.gbrain_version = '0.60.999.0'; }, (x: any) => { x.receipt.counted = false; }]) {
      const r = gate(runAt('checkpoint-794-all-sets', tree.head, edit), undefined, legacyCfg, ROOT, tree.dir);
      expect(r.pass).toBe(false);
      expect(r.notes.length).toBe(1);
    }
    const coreUncounted = gate(runAt('v4-gate-bridge-59-all-sets', tree.head, (x: any) => { x.receipt.counted = false; }, tree.engineSha), undefined, tree.config, ROOT, tree.dir);
    expect(coreUncounted.pass).toBe(false);
    expect(coreUncounted.notes.length).toBe(1);
  });
  test('a run that is not counted, leaves out a setup or differs from the CLI cannot be the baseline', () => {
    const res = JSON.parse(readFileSync(join(ROOT, 'bench', 'results', 'checkpoint-794', 'results.json'), 'utf8'));
    expect(unqualified(res, 'checkpoint-794')).toEqual([]);
    expect(unqualified({ ...res, receipt: { ...res.receipt, counted: false } }, 'x').join(' ')).toMatch(/not a counted run/);
    expect(unqualified({ ...res, receipt: { ...res.receipt, gate_excluded: false, settings: { ...res.receipt.settings, router: false } } }, 'x')).toEqual([]);
    for (const patch of [
      { gate_excluded: true },
      { gate_excluded: 1 },
      { gate_excluded: null },
      { settings: { ...res.receipt.settings, router: true } },
      { settings: { ...res.receipt.settings, router: 'true' } },
      { settings: { ...res.receipt.settings, router: 'on' } },
      { settings: { ...res.receipt.settings, router: 1 } },
    ]) {
      expect(unqualified({ ...res, receipt: { ...res.receipt, ...patch } }, 'x').join(' ')).toMatch(/excluded from the deterministic change gate/);
    }
    expect(unqualified({ ...res, setups: res.setups.slice(1) }, 'x').join(' ')).toMatch(/did not measure claude-code/);
    expect(unqualified({ ...res, setups: [{ ...res.setups[0], parity: { checked: 1, mismatches: ['r'] } }, ...res.setups.slice(1)] }, 'x').join(' ')).toMatch(/differs from the CLI/);
    const dir = mkdtempSync(join(tmpdir(), 'gate-cfg-'));
    const cfg = JSON.parse(readFileSync(CONFIG, 'utf8'));
    writeFileSync(join(dir, 'gate.json'), JSON.stringify({ ...cfg, baseline: { ...cfg.baseline, all_sets: cfg.baseline.default } }));
    expect(() => gate(runAt('checkpoint-794-all-sets', tree.head), undefined, join(dir, 'gate.json'), ROOT, tree.dir)).toThrow(/not qualified/);
  });
});

describe('the gate checks what it is given before it counts', () => {
  const tree = fixtureTree();
  test('a candidate that differs from the CLI, leaves out a setup, or measured other skills, sets or coverage is information only', () => {
    for (const edit of [
      (x: any) => { x.setups[0].parity = { checked: 3, mismatches: ['a', 'b', 'c'] }; },
      (x: any) => { x.receipt.setups_left_out = [{ setup: 'codex', reason: 'not chosen with --setups' }]; },
      (x: any) => { x.receipt.gskills = ['/somewhere/else/skills']; },
      (x: any) => { x.receipt.sets.sha256 = '0'.repeat(64); },
      (x: any) => { x.receipt.keep.path = '/somewhere/else/gbrain-skills.json'; },
    ]) {
      const r = gate(runAt('checkpoint-794-all-sets', tree.head, edit), undefined, CONFIG, ROOT, tree.dir);
      expect(r.pass).toBe(false);
      expect(r.notes.join(' ')).toMatch(/information only/);
    }
    const bridge = JSON.parse(readFileSync(join(runAt('checkpoint-794-all-sets', tree.head), 'results.json'), 'utf8'));
    expect(candidateProblems(bridge, 'checkpoint-794-all-sets', tree.dir)).toEqual([]);
  });
  test('a run measured before a change to skills, sets.json or the coverage file, or at a commit outside the tree, cannot judge the tree', () => {
    const t = fixtureTree();
    const at = (head: string) => gate(runAt('v4-gate-bridge-59-all-sets', head, undefined, t.engineSha), undefined, t.config, ROOT, t.dir);
    expect(at(t.head).notes).toEqual([]);
    const outside = JSON.parse(readFileSync(join(ROOT, 'bench', 'results', 'v4-gate-bridge-59-all-sets', 'results.json'), 'utf8')).receipt.prereg.head;
    expect(at(outside).notes.join(' ')).toMatch(/GATE_RUN_COMMIT_UNKNOWN/);
    writeFileSync(join(t.dir, 'skills', 'a', 'SKILL.md'), '---\nname: a\n---\nOne more line.\n');
    const dirty = at(t.head);
    expect([dirty.pass, dirty.notes.join(' ')]).toEqual([false, expect.stringMatching(/GATE_RUN_STALE: skills\/a\/SKILL.md/)]);
    t.git('commit', '-qam', 'edit a skill');
    expect(at(t.head).notes.join(' ')).toMatch(/GATE_RUN_STALE/);
    const edited = t.git('rev-parse', 'HEAD').stdout.trim();
    expect(at(edited).notes).toEqual([]);
    mkdirSync(join(t.dir, 'skills', 'b'));
    writeFileSync(join(t.dir, 'skills', 'b', 'SKILL.md'), '---\nname: b\n---\n');
    expect(at(edited).notes.join(' ')).toMatch(/GATE_RUN_STALE: skills\/b\/SKILL.md/);
    t.git('add', '-A');
    t.git('commit', '-qm', 'add a skill');
    writeFileSync(join(t.dir, 'coverage', 'gbrain-skills.json'), '{"skills":{}}\n');
    expect(at(t.git('rev-parse', 'HEAD').stdout.trim()).notes.join(' ')).toMatch(/GATE_RUN_STALE: coverage\/gbrain-skills.json/);
    t.git('checkout', '-q', '--', 'coverage');
    const branch = t.git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    t.git('checkout', '-qb', 'side');
    t.git('commit', '-q', '--allow-empty', '-m', 'side');
    const side = t.git('rev-parse', 'HEAD').stdout.trim();
    t.git('checkout', '-q', branch);
    expect(at(side).notes.join(' ')).toMatch(/GATE_RUN_NOT_ANCESTOR/);
    expect(gate(runAt('v4-gate-bridge-59-all-sets', 'not-a-commit', undefined, t.engineSha), undefined, t.config, ROOT, t.dir).notes.join(' ')).toMatch(/GATE_RUN_NO_COMMIT/);
  });
  test('an older run is reported without blocking, and evidence that contradicts itself still blocks', () => {
    const t = fixtureTree();
    const at = (head: string, edit?: (x: any) => void, sha = t.engineSha) => gate(runAt('v4-gate-bridge-55-all-sets', head, edit, sha), undefined, CONFIG, ROOT, t.dir);
    const lies: Array<[RegExp, (x: any) => void]> = [
      [/records another core engine than/, x => { x.receipt.engine_sha256 = '0'.repeat(64); }],
      [/records another engine version \(@gskills\/core@9\.9\.9\+r4\)/, x => { x.receipt.engine_version = '@gskills/core@9.9.9+r4'; }],
      [/records another sets\.json than/, x => { x.receipt.sets.sha256 = '0'.repeat(64); }],
      [/records another coverage file than/, x => { x.receipt.keep.sha256 = '0'.repeat(64); }],
      [/GATE_SETS_PARTIAL: .*left out meetings/, x => { x.receipt.sets.with_sets = x.receipt.sets.with_sets.filter((s: string) => s !== 'meetings'); }],
      [/not a counted run/, x => { x.receipt.counted = false; }],
    ];
    for (const [why, edit] of lies) expect(at(t.head, edit).blocking.join(' ')).toMatch(why);

    writeFileSync(join(t.dir, 'skills', 'a', 'SKILL.md'), '---\nname: a\n---\nOne more line.\n');
    writeFileSync(join(t.dir, 'packages', 'core', 'src', 'resolver', 'added.ts'), 'export const added = 1;\n');
    const sets = JSON.parse(readFileSync(join(t.dir, 'sets.json'), 'utf8'));
    sets.sets['a-new-set'] = { description: 'x', skills: ['a'] };
    sets.sets['meeting-audits'] = sets.sets.meetings;
    delete sets.sets.meetings;
    writeFileSync(join(t.dir, 'sets.json'), JSON.stringify(sets));
    t.git('add', '-A');
    t.git('commit', '-qm', 'edit a skill, the engine and the sets');
    const older = at(t.head);
    expect([older.pass, older.blocking]).toEqual([false, []]);
    for (const code of ['GATE_RUN_STALE', 'GATE_ENGINE_STALE', 'GATE_SETS_STALE']) expect(older.notes.join(' ')).toContain(code + ': ');
    expect(older.notes.every(isReportOnly)).toBe(true);

    for (const [why, edit] of lies) expect(at(t.head, edit).blocking.join(' ')).toMatch(why);
    const now = computeCoreEngineSha256(t.dir)!;
    expect(at(t.head, undefined, now).blocking.join(' ')).toMatch(/records another core engine than/);
    expect(isReportOnly('GATE_SOMETHING_NEW: x')).toBe(false);
  });
  test('a newer build of the same engine over the same GBrain skills is reported, and any other engine difference blocks', () => {
    const t = fixtureTree();
    const at = (edit?: (x: any) => void) => gate(runAt('v4-gate-bridge-55-all-sets', t.head, edit, t.engineSha), undefined, CONFIG, ROOT, t.dir);
    writeFileSync(join(t.dir, 'packages', 'core', 'src', 'resolver', 'added.ts'), 'export const added = 1;\n');
    t.git('add', '-A');
    t.git('commit', '-qm', 'a newer engine');
    const newer = gate(runAt('v4-gate-bridge-55-all-sets', t.git('rev-parse', 'HEAD').stdout.trim(), undefined, computeCoreEngineSha256(t.dir)!), undefined, CONFIG, ROOT, t.dir);
    expect(newer.notes).toEqual([expect.stringMatching(/^GATE_BASELINE_STALE: /)]);
    expect(newer.blocking).toEqual([]);
    for (const edit of [
      (x: any) => { x.receipt.gbrain_skills.commit = '0'.repeat(40); },
      (x: any) => { x.receipt.gbrain_skills.tree = '0'.repeat(40); },
      (x: any) => { Object.assign(x.receipt, { engine_kind: 'gbrain', gbrain_version: '0.60.999.0', engine_version: 'gbrain@0.60.999.0' }); },
    ]) expect(at(edit).blocking.join(' ')).toMatch(/GATE_BASELINE_INPUTS: /);
  });
  test('the command exits 0 on a score over the limit and 4 on evidence it cannot trust', () => {
    const t = fixtureTree();
    mkdirSync(join(t.dir, 'bench'));
    cpSync(join(ROOT, 'lib'), join(t.dir, 'lib'), { recursive: true, filter: p => p !== join(ROOT, 'lib', 'core') });
    for (const name of readdirSync(join(ROOT, 'bench'))) {
      if (name === 'results') symlinkSync(join(ROOT, 'bench', name), join(t.dir, 'bench', name), 'dir');
      else if (name === 'lib' || name.endsWith('.ts') || name === 'gate.json' || name === 'rows' || name === 'routing') cpSync(join(ROOT, 'bench', name), join(t.dir, 'bench', name), { recursive: true });
    }
    const run = (edit?: (x: any) => void) => {
      const dir = runAt('v4-gate-bridge-55-all-sets', t.head, edit, t.engineSha);
      const file = join(dir, 'rows-codex.jsonl');
      writeFileSync(file, readFileSync(file, 'utf8').replaceAll('"hit":true', '"hit":false'));
      const r = spawnSync('bun', [join(t.dir, 'bench', 'gate.ts'), dir], { encoding: 'utf8' });
      return { status: r.status, out: r.stdout + r.stderr };
    };
    const low = run();
    expect(low.out).toContain('Change gate: REPORTED, does not block');
    expect(low.out).toMatch(/warning: default codex, right skill: \+\d+\.\d\d points away/);
    expect(low.status).toBe(0);
    const uncounted = run(x => { x.receipt.counted = false; });
    expect([uncounted.status, uncounted.out]).toEqual([4, expect.stringContaining('Change gate: FAIL')]);
  }, 60_000);
  test('a candidate counted with --first is refused, though a --first run can still be the baseline bench/gate.json names', () => {
    const first = (x: any) => { x.receipt.first = true; };
    const own = gate(runAt('v4-gate-bridge-59-all-sets', tree.head, first, tree.engineSha), undefined, tree.config, ROOT, tree.dir);
    expect([own.pass, own.notes.join(' ')]).toEqual([false, expect.stringMatching(/GATE_RUN_FIRST/)]);
    const viaDir = gate(runAt('v4-gate-bridge-59', tree.head, undefined, tree.engineSha), runAt('v4-gate-bridge-59-all-sets', tree.head, first, tree.engineSha), tree.config, ROOT, tree.dir);
    expect(viaDir.notes.join(' ')).toMatch(/GATE_RUN_FIRST: the --sets-dir run/);
    const bridge = JSON.parse(readFileSync(join(ROOT, 'bench', 'results', 'v4-gate-bridge-59', 'results.json'), 'utf8'));
    expect(unqualified({ ...bridge, receipt: { ...bridge.receipt, first: true } }, 'a bridge run')).toEqual([]);
  });
  test('a table with every optional set must hold every optional set sets.json names', () => {
    const partial = (x: any) => { x.receipt.sets.with_sets = x.receipt.sets.with_sets.filter((s: string) => s !== 'meetings'); };
    const own = gate(runAt('v4-gate-bridge-59-all-sets', tree.head, partial, tree.engineSha), undefined, tree.config, ROOT, tree.dir);
    expect([own.pass, own.notes.join(' ')]).toEqual([false, expect.stringMatching(/GATE_SETS_PARTIAL: .*left out meetings/)]);
    const viaDir = gate(runAt('v4-gate-bridge-59', tree.head, undefined, tree.engineSha), runAt('v4-gate-bridge-59-all-sets', tree.head, partial, tree.engineSha), tree.config, ROOT, tree.dir);
    expect([viaDir.pass, viaDir.notes.join(' ')]).toEqual([false, expect.stringMatching(/GATE_SETS_PARTIAL/)]);
    expect(gate(runAt('v4-gate-bridge-59', tree.head, undefined, tree.engineSha), runAt('v4-gate-bridge-59-all-sets', tree.head, undefined, tree.engineSha), tree.config, ROOT, tree.dir).notes).toEqual([]);
  });
  test('a --sets-dir table from another run cannot stand in for the candidate', () => {
    const r = gate(runAt('v4-gate-bridge-59', tree.head, undefined, tree.engineSha), runAt('v4-gate-bridge-59-all-sets', tree.head, x => { x.receipt.engine_sha256 = '0'.repeat(64); }, tree.engineSha), tree.config, ROOT, tree.dir);
    expect(r.pass).toBe(false);
    expect(r.notes.join(' ')).toMatch(/--sets-dir run comes from another commit/);
    expect(gate(runAt('v4-gate-bridge-59', tree.head, undefined, tree.engineSha), runAt('v4-gate-bridge-59-all-sets', tree.head, undefined, tree.engineSha), tree.config, ROOT, tree.dir).notes).toEqual([]);
  });
  test('bench/gate.json is refused when a carry key is mistyped, a combination is missing or a count is impossible', () => {
    const cfg = JSON.parse(readFileSync(CONFIG, 'utf8'));
    expect(validateConfig(cfg)).toBe(cfg);
    const full = () => Object.fromEntries(['default', 'all-sets'].map(i => [i, Object.fromEntries(['claude-code', 'claude-code+gstack', 'codex', 'codex+gstack'].map(s => [s, { right_skill: { away_rows: 1, rows: 600 }, shown_when_none: { away_rows: 0, rows: 400 } }]))]));
    expect(() => validateConfig({ ...cfg, segments: [{ amendment: 'A', reason: 'r', carry: full() }] })).not.toThrow();
    const broken = [
      (c: any) => { c['all_sets'] = c['all-sets']; delete c['all-sets']; },
      (c: any) => { c.default.codex.rightSkill = c.default.codex.right_skill; delete c.default.codex.right_skill; },
      (c: any) => { delete c.default['codex+gstack']; },
      (c: any) => { c.default.codex.right_skill.rows = 0; },
      (c: any) => { c.default.codex.right_skill.away_rows = 1.5; },
    ];
    for (const b of broken) {
      const carry = full();
      b(carry);
      expect(() => validateConfig({ ...cfg, segments: [{ amendment: 'A', reason: 'r', carry }] })).toThrow(/bench\/gate.json/);
    }
    expect(() => validateConfig({ ...cfg, limit_points: 2 })).toThrow(/limit_points/);
  });
});

describe('routing-gate sidecar exemption (isNonRoutingSkillSidecar and --no-renames -z)', () => {
  test('classifies skills/<slug>/evals/** and skills/<slug>/RESEARCH.md as non-routing sidecars only', () => {
    expect(isNonRoutingSkillSidecar('skills/qr-code/evals/precheck.mjs')).toBe(true);
    expect(isNonRoutingSkillSidecar('skills/qr-code/evals/tasks/t01-ec-1.json')).toBe(true);
    expect(isNonRoutingSkillSidecar('skills/qr-code/RESEARCH.md')).toBe(true);

    expect(isNonRoutingSkillSidecar('skills/qr-code/SKILL.md')).toBe(false);
    expect(isNonRoutingSkillSidecar('skills/qr-code/scripts/run.mjs')).toBe(false);
    expect(isNonRoutingSkillSidecar('skills/qr-code/references/guide.md')).toBe(false);
    expect(isNonRoutingSkillSidecar('skills/qr-code/references/RESEARCH.md')).toBe(false);
    expect(isNonRoutingSkillSidecar('skills/qr-code/references/research.md')).toBe(false);
    expect(isNonRoutingSkillSidecar('skills/qr-code/routing-eval.jsonl')).toBe(false);
    expect(isNonRoutingSkillSidecar('skills/qr-code/evals')).toBe(false);
    expect(isNonRoutingSkillSidecar('skills/conventions/RESEARCH.md')).toBe(false);
    expect(isNonRoutingSkillSidecar('skills/conventions/evals/foo.json')).toBe(false);
    expect(isNonRoutingSkillSidecar('skills/RESEARCH.md')).toBe(false);
    expect(isNonRoutingSkillSidecar('sets.json')).toBe(false);
    expect(isNonRoutingSkillSidecar('coverage/gbrain-skills.json')).toBe(false);
  });

  test('adding or editing evals/ or RESEARCH.md does not invalidate a counted routing run', () => {
    const t = fixtureTree();
    mkdirSync(join(t.dir, 'skills', 'a', 'evals', 'tasks'), { recursive: true });
    writeFileSync(join(t.dir, 'skills', 'a', 'evals', 'precheck.mjs'), '// untracked precheck\n');
    writeFileSync(join(t.dir, 'skills', 'a', 'RESEARCH.md'), '# Research\n');
    expect(staleRun(t.head, 'cand', t.dir)).toEqual([]);

    t.git('add', '-A');
    t.git('commit', '-q', '-m', 'add sidecars');
    expect(staleRun(t.head, 'cand', t.dir)).toEqual([]);

    writeFileSync(join(t.dir, 'skills', 'a', 'evals', 'tasks', 't01.json'), '{"id":"t01"}\n');
    writeFileSync(join(t.dir, 'skills', 'a', 'RESEARCH.md'), '# Research updated\n');
    expect(staleRun(t.head, 'cand', t.dir)).toEqual([]);
  });

  test('editing SKILL.md, scripts/, or references/ still invalidates the routing gate', () => {
    const cases: Array<[string, string]> = [
      ['skills/a/SKILL.md', '---\nname: a\ndescription: edited\n---\n'],
      ['skills/a/scripts/tool.mjs', 'export const x = 1;\n'],
      ['skills/a/references/guide.md', '# Guide\n'],
      ['skills/a/references/research.md', '# Misplaced research\n'],
    ];
    for (const [rel, body] of cases) {
      const t = fixtureTree();
      mkdirSync(dirname(join(t.dir, rel)), { recursive: true });
      writeFileSync(join(t.dir, rel), body);
      const stale = staleRun(t.head, 'cand', t.dir);
      expect(stale.length, rel).toBe(1);
      expect(stale[0], rel).toContain('GATE_RUN_STALE');
      expect(stale[0], rel).toContain(rel);
    }
  });

  test('renaming SKILL.md -> RESEARCH.md or SKILL.md -> evals/... CANNOT bypass the gate (--no-renames -z)', () => {
    const t1 = fixtureTree();
    t1.git('mv', 'skills/a/SKILL.md', 'skills/a/RESEARCH.md');
    const staged = staleRun(t1.head, 'cand', t1.dir);
    expect(staged.length).toBe(1);
    expect(staged[0]).toContain('GATE_RUN_STALE');
    expect(staged[0]).toContain('skills/a/SKILL.md');

    t1.git('commit', '-q', '-m', 'rename SKILL.md to RESEARCH.md');
    const committed = staleRun(t1.head, 'cand', t1.dir);
    expect(committed.length).toBe(1);
    expect(committed[0]).toContain('GATE_RUN_STALE');
    expect(committed[0]).toContain('skills/a/SKILL.md');

    const t2 = fixtureTree();
    mkdirSync(join(t2.dir, 'skills', 'a', 'evals'), { recursive: true });
    t2.git('mv', 'skills/a/SKILL.md', 'skills/a/evals/moved.md');
    t2.git('commit', '-q', '-m', 'rename SKILL.md into evals');
    const movedEval = staleRun(t2.head, 'cand', t2.dir);
    expect(movedEval.length).toBe(1);
    expect(movedEval[0]).toContain('GATE_RUN_STALE');
    expect(movedEval[0]).toContain('skills/a/SKILL.md');
  });

  test('materialize excludes skills/<slug>/evals/ strictly for gskills while preserving SKILL.md, RESEARCH.md, and non-gskills catalogs', () => {
    const base = mkdtempSync(join(tmpdir(), 'gskills-topo-evals-'));
    const gbrainSkills = join(base, 'gbrain-skills');
    const gskills = join(base, 'gskills');
    const project = join(base, 'project-skills');
    const outRoot = join(base, 'out');
    mkdirSync(join(gbrainSkills, 'kept'), { recursive: true });
    writeFileSync(join(gbrainSkills, 'kept', 'SKILL.md'), '---\nname: kept\ndescription: kept skill\n---\n# kept\n');
    mkdirSync(join(gskills, 'demo', 'evals', 'tmp'), { recursive: true });
    writeFileSync(join(gskills, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: demo skill\n---\n# demo\n');
    writeFileSync(join(gskills, 'demo', 'RESEARCH.md'), '# Research\n');
    writeFileSync(join(gskills, 'demo', 'evals', 'precheck.mjs'), '// eval only\n');
    writeFileSync(join(gskills, 'demo', 'evals', 'tmp', 'SKILL.md'), '---\nname: leaked\n---\n');
    mkdirSync(join(project, 'proj', 'evals'), { recursive: true });
    writeFileSync(join(project, 'proj', 'SKILL.md'), '---\nname: proj\ndescription: proj skill\n---\n# proj\n');
    writeFileSync(join(project, 'proj', 'evals', 'keep.txt'), 'kept for project catalog\n');

    materialize(outRoot, { harness: 'codex', gstack: false }, {
      gbrainSkills,
      gbrainKeep: ['kept'],
      gskills: [gskills],
      project,
      gskillsPlugin: 'gsk',
    });

    const staged = join(outRoot, 'home', '.gskills', 'skills', 'demo');
    expect(existsSync(join(staged, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(staged, 'RESEARCH.md'))).toBe(true);
    expect(existsSync(join(staged, 'evals'))).toBe(false);
    expect(existsSync(join(staged, 'evals', 'tmp', 'SKILL.md'))).toBe(false);
    expect(existsSync(join(outRoot, 'project', '.agents', 'skills', 'proj', 'evals', 'keep.txt'))).toBe(true);
  });
});
