import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import {
  cliEngine,
  computeCoreEngineSha256,
  coreChildEnv,
  coreColdEngine,
  coreEngine,
  formatEngineDiagnostic,
  parseBuildArgs,
  scrubDiagnostic,
  type TurnOutput,
} from '../../bench/lib/engine.ts';
import {
  carriedPoints,
  engineIdentity,
  engineLabel,
  sameEngine,
  staleRun,
  validateConfig,
} from '../../bench/lib/gate.ts';
import { buildSessions, replay } from '../../bench/lib/replay.ts';
import { materialize, parseSetup, type CatalogSpec } from '../../bench/lib/topology.ts';
import { assignHalves, loadRows, type Row } from '../../bench/lib/rows.ts';
import {
  checkGbrainSkillsCheckout,
  committedSubtree,
  compareParityRow,
  countedRunGuard,
  parityFailure,
  preregReceipt,
  renderSummary,
  resolveEngineSelection,
} from '../../bench/run.ts';
import { bridgeGate, candidateProblems, gate, unqualified } from '../../bench/gate.ts';

setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, '..', '..');
const RUN = join(ROOT, 'bench', 'run.ts');
const CONFIG = join(ROOT, 'bench', 'gate.json');
const FIXTURE_SETS = join(import.meta.dir, 'fixtures', 'gate', 'sets.json');
const FIXTURE_SETS_SHA = new Bun.CryptoHasher('sha256').update(readFileSync(FIXTURE_SETS)).digest('hex');
const FIXTURE_OPTIONAL_SETS = Object.keys(JSON.parse(readFileSync(FIXTURE_SETS, 'utf8')).sets).filter(k => k !== 'default');

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

function gitIn(dir: string, ...args: string[]) {
  return spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
}

const FIXTURE_COVERAGE = '{"skills":{}}\n';

function makeCoreFixtureRepo() {
  const dir = tmp('core-gate-tree-');
  mkdirSync(join(dir, 'skills', 'a'), { recursive: true });
  writeFileSync(join(dir, 'skills', 'a', 'SKILL.md'), '---\nname: a\ndescription: synthetic skill a\n---\nBody.\n');
  mkdirSync(join(dir, 'coverage'), { recursive: true });
  writeFileSync(join(dir, 'coverage', 'gbrain-skills.json'), FIXTURE_COVERAGE);
  cpSync(FIXTURE_SETS, join(dir, 'sets.json'));
  mkdirSync(join(dir, 'bench', 'lib'), { recursive: true });
  writeFileSync(join(dir, 'bench', 'PREREG.md'), 'prereg\n');
  mkdirSync(join(dir, 'packages', 'core', 'src', 'resolver'), { recursive: true });
  mkdirSync(join(dir, 'packages', 'core', 'src', 'util'), { recursive: true });
  mkdirSync(join(dir, 'lib', 'core'), { recursive: true });
  writeFileSync(join(dir, 'packages', 'core', 'package.json'), JSON.stringify({ name: '@gskills/core', version: '1.0.0' }) + '\n');
  writeFileSync(join(dir, 'packages', 'core', 'src', 'resolver', 'rank.ts'), 'export const RANK = 3;\n');
  writeFileSync(join(dir, 'packages', 'core', 'src', 'util', 'cjk.ts'), 'export const CJK = 1;\n');
  writeFileSync(join(dir, 'lib', 'core', 'resolver.js'), 'export const BUNDLE = 3;\n');
  writeFileSync(join(dir, '.gitignore'), 'packages/core/dist/\n');
  gitIn(dir, 'init', '-q');
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-q', '-m', 'init core fixture');
  return { dir, head: gitIn(dir, 'rev-parse', 'HEAD').stdout.trim(), sha: computeCoreEngineSha256(dir)! };
}

function coreRunCopy(baseName: string, head: string, engineSha: string, edit?: (x: any) => void): string {
  const dir = tmp('core-gate-run-');
  cpSync(join(ROOT, 'bench', 'results', baseName), dir, { recursive: true });
  const res = JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8'));
  const checkout = isAbsolute(res.receipt.sets.path) ? dirname(res.receipt.sets.path) + '/' : '';
  const rel = (p: string) => (checkout && p.startsWith(checkout) ? p.slice(checkout.length) : p);
  res.receipt.prereg.head = head;
  res.receipt.gskills = res.receipt.gskills.map(rel);
  res.receipt.sets.path = rel(res.receipt.sets.path);
  res.receipt.keep.path = rel(res.receipt.keep.path);
  res.receipt.sets.sha256 = FIXTURE_SETS_SHA;
  res.receipt.keep.sha256 = new Bun.CryptoHasher('sha256').update(FIXTURE_COVERAGE).digest('hex');
  if (Array.isArray(res.receipt.sets.with_sets)) res.receipt.sets.with_sets = [...FIXTURE_OPTIONAL_SETS];
  res.receipt.first = false;
  res.receipt.engine_kind = 'core';
  res.receipt.engine_version = '@gskills/core@1.0.0+r3';
  res.receipt.engine_sha256 = engineSha;
  res.receipt.gbrain_version = null;
  res.receipt.gbrain_cli_version = null;
  res.receipt.engine = 'core';
  res.receipt.gbrain_skills = { path: '../gbrain/skills', rel: 'skills', commit: '54bee78af91a'.padEnd(40, '0'), tree: '99ccdd001122'.padEnd(40, '0'), clean: true };
  for (const s of res.setups ?? []) s.parity = { checked: 40, mismatches: [], errors: 0 };
  for (const s of res.with_sets?.setups ?? []) s.parity = { checked: 40, mismatches: [], errors: 0 };
  edit?.(res);
  writeFileSync(join(dir, 'results.json'), JSON.stringify(res, null, 2) + '\n');
  return dir;
}

describe('engine selection and counted guard validation', () => {
  test('defaults to gbrain and preserves --gbrain-src inference when --engine is omitted', () => {
    expect(resolveEngineSelection({})).toEqual({ engineKind: 'gbrain', gbrainCmd: ['gbrain'], gbrainSrc: undefined });
    expect(resolveEngineSelection({ gbrain: 'bun ../gbrain/src/cli.ts', 'gbrain-src': '../gbrain' })).toEqual({
      engineKind: 'gbrain',
      gbrainCmd: ['bun', '../gbrain/src/cli.ts'],
      gbrainSrc: '../gbrain',
    });
    expect(resolveEngineSelection({ engine: 'core' })).toEqual({ engineKind: 'core', gbrainCmd: null });
  });

  test('rejects unknown --engine and conflicting --engine core + --gbrain/--gbrain-src before work', () => {
    expect(() => resolveEngineSelection({ engine: 'invalid' })).toThrow(/BENCH_USAGE_ERROR: invalid --engine/);
    expect(() => resolveEngineSelection({ engine: 'core', 'gbrain-src': '../gbrain' })).toThrow(/BENCH_USAGE_ERROR: --engine core cannot be combined/);
    expect(() => resolveEngineSelection({ engine: 'core', gbrain: 'gbrain' })).toThrow(/BENCH_USAGE_ERROR: --engine core cannot be combined/);

    const badOut = join(tmp('usage-fail-'), 'never-created');
    const r = spawnSync('bun', [RUN, '--engine', 'core', '--gbrain-src', '/tmp/nope', '--out', badOut], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('BENCH_USAGE_ERROR');
    expect(r.stderr).toContain('bench/README.md');
    expect(existsSync(badOut)).toBe(false);
  });

  test('enforces --engine core counted refusal guards (--setups, --parity < 40, dirty core, dirty gbrain-skills)', () => {
    expect(() => countedRunGuard({ counted: true, first: true, engineKind: 'core', setups: 'codex', parity: 40, gstackClaude: '/tmp/c', gstackCodex: '/tmp/x' })).toThrow(/--setups/);
    expect(() => countedRunGuard({ counted: true, first: true, engineKind: 'core', parity: 40 })).toThrow(/all four standard setups/);
    expect(() => countedRunGuard({ counted: true, first: true, engineKind: 'core', parity: 0, gstackClaude: '/tmp/c', gstackCodex: '/tmp/x' })).toThrow(/--parity of at least 40/);
    expect(() => countedRunGuard({ counted: true, first: true, engineKind: 'core', parity: 39, gstackClaude: '/tmp/c', gstackCodex: '/tmp/x' })).toThrow(/--parity of at least 40/);
    expect(() => countedRunGuard({ counted: true, first: true, engineKind: 'core', parity: 40, gstackClaude: '/tmp/c', gstackCodex: '/tmp/x' })).not.toThrow();

    const nonGit = tmp('gbrain-skills-nongit-');
    expect(checkGbrainSkillsCheckout(nonGit)).toMatchObject({ commit: null, clean: false });

    const gbRepo = tmp('gbrain-skills-git-');
    mkdirSync(join(gbRepo, 'skills', 'kept'), { recursive: true });
    writeFileSync(join(gbRepo, 'skills', 'kept', 'SKILL.md'), '---\nname: kept\n---\n');
    gitIn(gbRepo, 'init', '-q');
    gitIn(gbRepo, 'add', '-A');
    gitIn(gbRepo, 'commit', '-q', '-m', 'pin');
    const gbHead = gitIn(gbRepo, 'rev-parse', 'HEAD').stdout.trim();
    const gbInfo = checkGbrainSkillsCheckout(join(gbRepo, 'skills'));
    expect(gbInfo).toMatchObject({ path: join(gbRepo, 'skills'), rel: 'skills', commit: gbHead, clean: true });
    expect(gbInfo.tree).toMatch(/^[0-9a-f]{40}$/);
    writeFileSync(join(gbRepo, 'skills', 'kept', 'SKILL.md'), '---\nname: kept\n---\nedited\n');
    expect(checkGbrainSkillsCheckout(join(gbRepo, 'skills'))).toMatchObject({ commit: gbHead, clean: false });

    const t = makeCoreFixtureRepo();
    // Gitignored packages/core/dist/ does not mark core dirty
    mkdirSync(join(t.dir, 'packages', 'core', 'dist'), { recursive: true });
    writeFileSync(join(t.dir, 'packages', 'core', 'dist', 'index.js'), '// built\n');
    expect(preregReceipt(true, t.dir, { engineKind: 'core' }).bench_clean).toBe(true);

    // Dirty packages/core/src/resolver/ or lib/core/ refuses counted core run
    writeFileSync(join(t.dir, 'packages', 'core', 'src', 'resolver', 'rank.ts'), 'export const RANK = 4;\n');
    expect(() => preregReceipt(true, t.dir, { engineKind: 'core' })).toThrow('packages/core/ and lib/core/');
    gitIn(t.dir, 'checkout', '-q', '--', 'packages/core/src/resolver/rank.ts');
    writeFileSync(join(t.dir, 'lib', 'core', 'extra.js'), '// untracked\n');
    expect(() => preregReceipt(true, t.dir, { engineKind: 'core' })).toThrow('packages/core/ and lib/core/');
  });

  test('parseBuildArgs maps topology build flags and rejects unknown flags', () => {
    expect(parseBuildArgs(['--catalog', 'codex-user', '--dir', '/a', '--dir', '/b', '--harness', 'codex', '--scope', 'user'])).toEqual({
      catalog: 'codex-user',
      dirs: ['/a', '/b'],
      harness: 'codex',
      scope: 'user',
    });
    expect(parseBuildArgs(['--catalog', 'claude-code-plugins', '--claude-plugins', '/c', '--harness', 'claude-code'])).toEqual({
      catalog: 'claude-code-plugins',
      claudePlugins: '/c',
      harness: 'claude-code',
    });
    expect(() => parseBuildArgs(['--catalog', 'x', '--bogus', '1'])).toThrow(/unsupported build flag/);
    expect(() => parseBuildArgs(['--dir', '/a'])).toThrow(/--catalog is required/);
  });
});

describe('core engine digest, tree-verified staleness, and gate branching', () => {
  test('computeCoreEngineSha256 is deterministic, sensitive to packages/core/src and lib/core, and rejects symlinks', () => {
    const repoSha = computeCoreEngineSha256(ROOT);
    expect(repoSha).toMatch(/^[0-9a-f]{64}$/);
    expect(computeCoreEngineSha256(ROOT)).toBe(repoSha);

    const t = makeCoreFixtureRepo();
    const sha1 = computeCoreEngineSha256(t.dir)!;
    writeFileSync(join(t.dir, 'packages', 'core', 'src', 'util', 'cjk.ts'), 'export const CJK = 2;\n');
    const sha2 = computeCoreEngineSha256(t.dir)!;
    expect(sha2).not.toBe(sha1);

    writeFileSync(join(t.dir, 'lib', 'core', 'resolver.js'), 'export const BUNDLE = 4;\n');
    const sha3 = computeCoreEngineSha256(t.dir)!;
    expect(sha3).not.toBe(sha2);

    const outside = join(tmp('symlink-target-'), 'x.js');
    writeFileSync(outside, 'x');
    symlinkSync(outside, join(t.dir, 'lib', 'core', 'link.js'));
    expect(() => computeCoreEngineSha256(t.dir)).toThrow(/BENCH_ENGINE_SYMLINK/);

    expect(computeCoreEngineSha256(tmp('no-core-'))).toBeNull();
  });

  test('engineIdentity, engineLabel, sameEngine, and renderSummary handle core without printing GBrain null', () => {
    const coreR = {
      label: 'core-test',
      engine_kind: 'core',
      engine_version: '@gskills/core@1.0.0+r3',
      engine_sha256: 'a'.repeat(64),
      gbrain_version: null,
      engine: 'core',
      counted: true,
      rows: { files: [] },
      keep: { path: 'k', sha256: 'b'.repeat(64), names: 50 },
    };
    const legacyGbrain = { gbrain_version: '0.60.794.0', engine: 'lib' };
    const newGbrain = { engine_kind: 'gbrain', engine_version: 'gbrain@0.60.794.0', engine_sha256: null, gbrain_version: '0.60.794.0', engine: 'lib' };

    const coreWithGb = { ...coreR, gbrain_skills: { path: '../gbrain/skills', rel: 'skills', commit: '1'.repeat(40), tree: '3'.repeat(40), clean: true } };
    expect(engineIdentity(coreWithGb)).toEqual({ kind: 'core', version: '@gskills/core@1.0.0+r3', gbrainVersion: null, sha256: 'a'.repeat(64), gbrainSkillsCommit: '1'.repeat(40), gbrainSkillsTree: '3'.repeat(40) });
    expect(engineLabel(coreWithGb)).toBe('@gskills/core@1.0.0+r3 (aaaaaaaaaaaa)');
    expect(engineLabel(legacyGbrain)).toBe('GBrain 0.60.794.0');
    expect(sameEngine(legacyGbrain, newGbrain)).toBe(true);
    expect(sameEngine(coreWithGb, legacyGbrain)).toBe(false);
    expect(sameEngine(coreWithGb, { ...coreWithGb, engine_sha256: 'b'.repeat(64) })).toBe(false);
    expect(sameEngine(coreWithGb, { ...coreWithGb, gbrain_skills: { path: '../gbrain/skills', rel: 'skills', commit: '2'.repeat(40), tree: '3'.repeat(40), clean: true } })).toBe(false);
    expect(sameEngine(coreWithGb, { ...coreWithGb, gbrain_skills: { path: '../gbrain', rel: '.', commit: '1'.repeat(40), tree: '4'.repeat(40), clean: true } })).toBe(false);

    const md = renderSummary(coreR, []);
    expect(md).toContain('@gskills/core@1.0.0+r3 (aaaaaaaaaaaa), top_k 5, top_gate 0.6, engine core.');
    expect(md).not.toContain('GBrain null');
  });

  test('unqualified branches on engine_kind and enforces strict core parity, version, hash, and null gbrain_version', () => {
    const t = makeCoreFixtureRepo();
    const dir = coreRunCopy('books-pr2-4-all-sets', t.head, t.sha);
    const valid = JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8'));
    expect(unqualified(valid, 'core-ok')).toEqual([]);

    // Non-null gbrain_version fails
    expect(unqualified({ ...valid, receipt: { ...valid.receipt, gbrain_version: '0.60.794.0' } }, 'x').join(' ')).toMatch(/gbrain_version: null/);
    // Missing or malformed engine_sha256 fails
    expect(unqualified({ ...valid, receipt: { ...valid.receipt, engine_sha256: null } }, 'x').join(' ')).toMatch(/engine_sha256/);
    // Missing engine_version fails
    expect(unqualified({ ...valid, receipt: { ...valid.receipt, engine_version: '' } }, 'x').join(' ')).toMatch(/engine_version/);
    // Missing or dirty gbrain_skills commit or subtree OID fails
    expect(unqualified({ ...valid, receipt: { ...valid.receipt, gbrain_skills: { path: '../gbrain/skills', commit: null, tree: null, clean: false } } }, 'x').join(' ')).toMatch(/gbrain_skills/);
    expect(unqualified({ ...valid, receipt: { ...valid.receipt, gbrain_skills: { path: '../gbrain/skills', commit: '1'.repeat(40), tree: '3'.repeat(40), clean: false } } }, 'x').join(' ')).toMatch(/gbrain_skills/);
    expect(unqualified({ ...valid, receipt: { ...valid.receipt, gbrain_skills: { path: '../gbrain/skills', commit: '1'.repeat(40), tree: null, clean: true } } }, 'x').join(' ')).toMatch(/gbrain_skills/);
    // Empty with_sets.setups or missing parity.mismatches fails
    expect(unqualified({ ...valid, with_sets: { sets: ['books'], setups: [] } }, 'x').join(' ')).toMatch(/did not measure claude-code in with_sets/);
    const noMismatches = structuredClone(valid);
    delete noMismatches.setups[0].parity.mismatches;
    expect(unqualified(noMismatches, 'x').join(' ')).toMatch(/missing parity.mismatches/);
    // Missing/zero/<40 parity or non-zero/missing parity.errors fails
    for (const badParity of [null, undefined, { checked: 0, mismatches: [], errors: 0 }, { checked: 39, mismatches: [], errors: 0 }, { checked: 40, mismatches: ['r1'], errors: 0 }, { checked: 40, mismatches: [], errors: 1 }, { checked: 40, mismatches: [] }]) {
      const broken = structuredClone(valid);
      broken.setups[0].parity = badParity;
      expect(unqualified(broken, 'x').length).toBeGreaterThan(0);
    }
    // Same check on with_sets setups
    const brokenWithSets = structuredClone(valid);
    brokenWithSets.with_sets.setups[0].parity = { checked: 40, mismatches: [], errors: 1 };
    expect(unqualified(brokenWithSets, 'x').join(' ')).toMatch(/parity.errors/);
  });

  test('committed core-only edit after a counted run invalidates both candidate and --sets-dir even when baseline and candidate hashes match', () => {
    const t = makeCoreFixtureRepo();
    const baseDir = coreRunCopy('checkpoint-794', t.head, t.sha);
    const baseAllDir = coreRunCopy('checkpoint-794-all-sets', t.head, t.sha);
    const candDir = coreRunCopy('checkpoint-794', t.head, t.sha);
    const setsDir = coreRunCopy('checkpoint-794-all-sets', t.head, t.sha);

    const cfgDir = tmp('core-cfg-');
    const cfg = JSON.parse(readFileSync(CONFIG, 'utf8'));
    const cfgPath = join(cfgDir, 'gate.json');
    // Put baseline dirs relative to a fake repo root or reuse absolute paths? gate() joins repo + baseline, so pass paths relative to ROOT? Wait: test candidateProblems & staleRun directly AND full gate()!
    expect(candidateProblems(JSON.parse(readFileSync(join(candDir, 'results.json'), 'utf8')), 'cand', t.dir)).toEqual([]);
    expect(candidateProblems(JSON.parse(readFileSync(join(setsDir, 'results.json'), 'utf8')), 'sets', t.dir)).toEqual([]);

    // Now commit a core-only edit (no skills/, sets.json, or coverage/ change)
    writeFileSync(join(t.dir, 'packages', 'core', 'src', 'resolver', 'rank.ts'), 'export const RANK = 4;\n');
    gitIn(t.dir, 'commit', '-qam', 'core-only edit');

    const candProbs = candidateProblems(JSON.parse(readFileSync(join(candDir, 'results.json'), 'utf8')), 'cand', t.dir);
    const setsProbs = candidateProblems(JSON.parse(readFileSync(join(setsDir, 'results.json'), 'utf8')), 'sets', t.dir);
    expect(candProbs.join(' ')).toMatch(/GATE_ENGINE_STALE/);
    expect(setsProbs.join(' ')).toMatch(/GATE_ENGINE_STALE/);

    // Even if someone re-stamps prereg.head to the new commit while keeping the old engine_sha256, live tree hashing still fails it!
    const newHead = gitIn(t.dir, 'rev-parse', 'HEAD').stdout.trim();
    const forged = JSON.parse(readFileSync(join(candDir, 'results.json'), 'utf8'));
    forged.receipt.prereg.head = newHead;
    expect(candidateProblems(forged, 'forged', t.dir).join(' ')).toMatch(/GATE_ENGINE_STALE/);

    // Verify full gate() fails when core baseline and core candidate share old sha on edited tree
    const fakeRepo = tmp('core-gate-repo-');
    cpSync(baseDir, join(fakeRepo, 'base'), { recursive: true });
    cpSync(baseAllDir, join(fakeRepo, 'base-all'), { recursive: true });
    writeFileSync(cfgPath, JSON.stringify({ ...cfg, baseline: { default: 'base', all_sets: 'base-all', amendment: 'test' } }));
    // Copy row files referenced by previousLabels so previousLabels finds them in fakeRepo
    cpSync(join(ROOT, 'bench', 'rows'), join(fakeRepo, 'bench', 'rows'), { recursive: true });
    cpSync(join(ROOT, 'bench', 'routing'), join(fakeRepo, 'bench', 'routing'), { recursive: true });
    const g = gate(candDir, setsDir, cfgPath, fakeRepo, t.dir);
    expect(g.pass).toBe(false);
    expect(g.notes.join(' ')).toMatch(/GATE_ENGINE_STALE/);
  });

  test('validateConfig supports optional archived_epochs[] strictly without weakening segments or adding active carry', () => {
    const cfg = JSON.parse(readFileSync(CONFIG, 'utf8'));
    expect(validateConfig(cfg)).toBe(cfg);
    expect(Array.isArray(cfg.archived_epochs)).toBe(true);
    expect(cfg.archived_epochs.length).toBeGreaterThanOrEqual(1);
    const withArchived = structuredClone(cfg);
    expect(validateConfig(withArchived)).toBe(withArchived);
    const withEmptySegments = { ...structuredClone(cfg), segments: [] };
    expect(validateConfig(withEmptySegments)).toBe(withEmptySegments);
    expect(carriedPoints(withEmptySegments.segments, 'default', 'claude-code', 'right_skill')).toBe(0);
    expect(carriedPoints(withEmptySegments.segments, 'all-sets', 'codex+gstack', 'shown_when_none')).toBe(0);
    expect(carriedPoints(withArchived.segments, 'default', 'claude-code', 'right_skill')).toBeCloseTo((2 / 633) * 100, 10);
    expect(carriedPoints(withArchived.segments.slice(0, 46), 'all-sets', 'codex+gstack', 'shown_when_none')).toBeCloseTo((-33 / 456) * 100, 10);
    expect(carriedPoints(withArchived.segments, 'all-sets', 'codex+gstack', 'shown_when_none')).toBeCloseTo((-32 / 456) * 100, 10);

    // Malformed archived_epochs entries must throw
    expect(() => validateConfig({ ...withArchived, archived_epochs: 'not-array' })).toThrow(/archived_epochs must be a list/);
    expect(() => validateConfig({ ...withArchived, archived_epochs: [{ ...withArchived.archived_epochs[0], extra: 1 }] })).toThrow(/unknown key/);
    const badSeg = structuredClone(withArchived);
    badSeg.archived_epochs[0].segments[0].carry.default.codex.right_skill.rows = 0;
    expect(() => validateConfig(badSeg)).toThrow(/whole away_rows/);
  });

  test('bridgeGate requires recorded baselines, carries cumulative budget from gate.json, and catches a planted regression', () => {
    const t = makeCoreFixtureRepo();
    const bridgeCand = coreRunCopy('books-pr2-4-all-sets', t.head, t.sha, (x) => { x.receipt.first = true; });
    const baseDefault = join(ROOT, 'bench', 'results', 'books-pr2-4');
    const baseAll = join(ROOT, 'bench', 'results', 'books-pr2-4-all-sets');
    const cfg = JSON.parse(readFileSync(CONFIG, 'utf8'));
    const preResetCfg = {
      limit_points: 1,
      baseline: { default: 'bench/results/checkpoint-794', all_sets: 'bench/results/checkpoint-794-all-sets', amendment: 'Amendment 22, 2026-12-02' },
      renames: {},
      segments: cfg.archived_epochs[0].segments.slice(0, 2),
    };
    const preResetCfgFile = join(tmp('pre-reset-cfg-'), 'gate.json');
    writeFileSync(preResetCfgFile, JSON.stringify(preResetCfg));

    // Ordinary gate() MUST still refuse this --first cross-engine candidate against legacy pre-reset baseline
    const normal = gate(bridgeCand, undefined, preResetCfgFile, ROOT, t.dir);
    expect(normal.pass).toBe(false);
    expect(normal.notes.join(' ')).toMatch(/GATE_RUN_FIRST/);
    expect(normal.notes.join(' ')).toMatch(/a new build is a reset/);

    // When books-pr2-4 is NOT named in gate.json, bridgeGate treats it as information only (GATE_BRIDGE_UNRECORDED)
    const unrecorded = bridgeGate(bridgeCand, undefined, baseDefault, baseAll, preResetCfgFile, ROOT, t.dir);
    expect(unrecorded.recordedInConfig).toBe(false);
    expect(unrecorded.pass).toBe(false);
    expect(unrecorded.notes.join(' ')).toMatch(/GATE_BRIDGE_UNRECORDED/);

    // Committed Amendment 88 bench/gate.json records books-pr2-4 in archived_epochs[].baseline with full closing carry (+0.84)
    const recCfgFile = CONFIG;
    const ok = bridgeGate(bridgeCand, undefined, baseDefault, baseAll, recCfgFile, ROOT, t.dir);
    expect(ok.recordedInConfig).toBe(true);
    expect(ok.notes).toEqual([]);
    expect(ok.pass).toBe(true);
    expect(ok.report['all-sets']!['claude-code']!.rightSkill.carried).toBeGreaterThan(0.8);
    expect(ok.report['all-sets']!['claude-code']!.rightSkill.carried).toBeLessThan(0.9);
    for (const install of ['default', 'all-sets']) {
      for (const setup of ['claude-code', 'claude-code+gstack', 'codex', 'codex+gstack']) {
        expect(ok.report[install]![setup]!.pass).toBe(true);
        expect(ok.report[install]![setup]!.rightSkill.awayRows).toBe(0);
        expect(ok.report[install]![setup]!.shownWhenNone.awayRows).toBe(0);
      }
    }

    // Planted +2 row regression on all-sets claude-code right_skill (already at +0.84 carried) pushes total > 1.00 and MUST fail!
    const regressed = coreRunCopy('books-pr2-4-all-sets', t.head, t.sha, (x) => { x.receipt.first = true; });
    const f = join(regressed, 'rows-claude-code-with-sets.jsonl');
    const rows = readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    let flipped = 0;
    for (const row of rows) {
      if (row.half === 'heldout' && row.kind === 'skill' && row.hit && flipped < 2) {
        row.hit = false;
        flipped++;
      }
    }
    writeFileSync(f, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const fail = bridgeGate(regressed, undefined, baseDefault, baseAll, recCfgFile, ROOT, t.dir);
    expect(fail.notes).toEqual([]);
    expect(fail.pass).toBe(false);
    expect(fail.report['all-sets']!['claude-code']!.rightSkill.pass).toBe(false);
    expect(fail.report['all-sets']!['claude-code']!.rightSkill.awayRows).toBe(2);
    expect(fail.report['all-sets']!['claude-code']!.rightSkill.total).toBeGreaterThan(1);
  });
});

describe('canonical scoreRow parity and diagnostics', () => {
  test('planted-bug test: identical block text and suggestion id with mismatched suggestion.catalog FAILS parity', () => {
    const base = tmp('parity-plant-');
    const gb = join(base, 'gb');
    const gsk = join(base, 'gsk');
    const proj = join(base, 'proj');
    mkdirSync(join(gb, 'kept'), { recursive: true });
    writeFileSync(join(gb, 'kept', 'SKILL.md'), '---\nname: kept\ndescription: kept\n---\n');
    mkdirSync(join(gsk, 'demo'), { recursive: true });
    writeFileSync(join(gsk, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: demo\n---\n');
    mkdirSync(join(proj, 'demo'), { recursive: true });
    writeFileSync(join(proj, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: project demo\n---\n');
    const m = materialize(join(base, 'mat'), parseSetup('claude-code'), {
      gbrainSkills: gb,
      gbrainKeep: ['kept'],
      gskills: [gsk],
      project: proj,
      gskillsPlugin: 'gsk',
    });
    const row: Row = { id: 'p-1', intent: 'run demo', expected_skill: 'demo', source: 'task-list', half: 'heldout' };
    const warm: TurnOutput = {
      block: '<relevant_skills>demo</relevant_skills>',
      block_tokens: 12,
      suggestions: [{ id: 'gsk:demo', name: 'demo', score: 2.5, match_strength: 'name', catalog: 'claude-code-plugins' }],
      no_skill: false,
      block_reason: null,
      budget_exhausted: false,
      catalog_hash: 'h',
      gbrain_version: '@gskills/core@1.0.0+r3',
    };
    const cold: TurnOutput = {
      ...warm,
      suggestions: [{ ...warm.suggestions[0]!, catalog: 'claude-code-project-bench' }],
    };
    const cmp = compareParityRow(m, row, warm, cold);
    expect(cmp.ok).toBe(false);
    expect(cmp.reasons).toContain('suggestion catalogs differ');
    expect(cmp.reasons).toContain('canonical scoreRow differs');
  });

  test('errors on warm or cold side fail parity even when both blocks are empty', () => {
    const base = tmp('parity-err-');
    const gb = join(base, 'gb');
    mkdirSync(join(gb, 'kept'), { recursive: true });
    writeFileSync(join(gb, 'kept', 'SKILL.md'), '---\nname: kept\ndescription: kept\n---\n');
    const m = materialize(join(base, 'mat'), parseSetup('codex'), {
      gbrainSkills: gb,
      gbrainKeep: ['kept'],
      gskills: [],
      gskillsPlugin: 'gsk',
    });
    const row: Row = { id: 'e-1', intent: 'hello', expected_skill: null, source: 'task-list', half: 'heldout' };
    const clean: TurnOutput = {
      block: '',
      block_tokens: 0,
      suggestions: [],
      no_skill: true,
      block_reason: 'no_match',
      budget_exhausted: false,
      catalog_hash: 'h',
      gbrain_version: '@gskills/core@1.0.0+r3',
    };
    const errored: TurnOutput = { ...clean, block_reason: 'error', error: { code: 'skill_resolve_timeout', message: 'timeout' } };
    const cmp = compareParityRow(m, row, clean, errored);
    expect(cmp.ok).toBe(false);
    expect(cmp.errored).toBe(true);

    const verdict = { pass: true, reasons: [] as string[] };
    const wg = { pass: true, reasons: [] as string[] };
    expect(parityFailure('codex', { mismatches: [], errors: 1 }, verdict, wg)).toContain('1 error(s)');
    expect(verdict.pass).toBe(false);
    expect(wg.pass).toBe(false);
  });

  test('scrubDiagnostic redacts secret tokens and formatEngineDiagnostic omits prompt text', () => {
    const skTok = ['sk', 'test', 'SENTINEL9876543210'].join('-');
    const ghTok = ['ghp', 'abcdefghijklmnopqrstuvwxyz123456'].join('_');
    const bearerTok = ['secret', 'token', 'value', '12345'].join('_');
    const dirty = `Authorization: Bearer ${bearerTok} ${skTok} ${ghTok} OPENAI_API_KEY=mysecret123`;
    const clean = scrubDiagnostic(dirty);
    expect(clean).not.toContain(bearerTok);
    expect(clean).not.toContain(skTok);
    expect(clean).not.toContain(ghTok);
    expect(clean).not.toContain('mysecret123');
    expect(clean).toContain('[REDACTED]');

    const msg = formatEngineDiagnostic({
      code: 'BENCH_PARITY_ERROR',
      op: 'parity',
      engine: 'core',
      engineVersion: '@gskills/core@1.0.0+r3',
      setup: 'codex',
      rowId: 'row-42',
      exitCode: 1,
      detail: `failed with ${skTok}`,
    });
    expect(msg).toContain('BENCH_PARITY_ERROR');
    expect(msg).toContain('row=row-42');
    expect(msg).toContain('doc=bench/README.md');
    expect(msg).not.toContain(skTok);
  });
});

describe('shipping v3 --engine core 40/40 cold-vs-warm parity, replay parity, and CLI parity', () => {
  function makeSyntheticKept(names: string[]) {
    const dir = tmp('core-kept-');
    for (const n of names) {
      mkdirSync(join(dir, n), { recursive: true });
      writeFileSync(join(dir, n, 'SKILL.md'), `---\nname: ${n}\ndescription: Synthetic kept skill ${n}\n---\nBody of ${n}.\n`);
    }
    return dir;
  }

  test('proves 40/40 canonical scoreRow cold-vs-warm parity on shipping v3 across claude-code and codex', () => {
    const work = tmp('core-v3-parity-');
    const gbSkills = makeSyntheticKept(['kept-a']);
    const keepFile = join(work, 'keep.json');
    writeFileSync(keepFile, JSON.stringify({ skills: { 'kept-a': { disposition: 'keep' } } }));

    // Take 44 real rows from the repo (24 routing skill rows + 20 no-skill rows)
    const skillRows = [
      ...readFileSync(join(ROOT, 'bench', 'routing', 'w4c', 'qr-code.jsonl'), 'utf8').trim().split('\n'),
      ...readFileSync(join(ROOT, 'bench', 'routing', 'w4c', 'render-pdf.jsonl'), 'utf8').trim().split('\n'),
      ...readFileSync(join(ROOT, 'bench', 'routing', 'w4c', 'refactor.jsonl'), 'utf8').trim().split('\n'),
    ].slice(0, 24);
    const noSkillRows = readFileSync(join(ROOT, 'bench', 'rows', 'no-skill.jsonl'), 'utf8').trim().split('\n').slice(0, 20);
    const rowsFile = join(work, 'rows44.jsonl');
    writeFileSync(rowsFile, [...skillRows, ...noSkillRows].join('\n') + '\n');
    const out = join(work, 'out');

    const r = spawnSync('bun', [
      RUN,
      '--engine', 'core',
      '--gbrain-skills', gbSkills,
      '--keep', keepFile,
      '--gskills', join(ROOT, 'skills'),
      '--rows', rowsFile,
      '--setups', 'claude-code,codex',
      '--parity', '40',
      '--replay',
      '--replay-budgets', '250,800',
      '--replay-sessions', '2',
      '--out', out,
      '--label', 'v3-core-parity',
    ], { encoding: 'utf8' });

    expect([0, 3]).toContain(r.status);
    const res = JSON.parse(readFileSync(join(out, 'results.json'), 'utf8'));
    expect(res.receipt.engine_kind).toBe('core');
    expect(res.receipt.engine_version).toBe('@gskills/core@1.3.1+r4');
    expect(res.receipt.engine_sha256).toBe(computeCoreEngineSha256(ROOT));
    expect(res.receipt.gbrain_version).toBeNull();
    expect(res.receipt.gbrain_cli_version).toBeNull();
    expect(res.receipt.engine).toBe('core');
    expect(res.setups.map((s: any) => s.setup)).toEqual(['claude-code', 'codex']);
    for (const s of res.setups) {
      expect(s.parity).toEqual({ checked: 40, mismatches: [], errors: 0 });
      expect(s.replay).toHaveLength(2);
    }
    const md = readFileSync(join(out, 'summary.md'), 'utf8');
    expect(md).toContain('@gskills/core@1.3.1+r4');
    expect(md).not.toContain('GBrain null');
  }, 120_000);

  test('proves identical session replay deduplication, budget exhaustion, and spend between warm coreEngine and cold coreColdEngine', async () => {
    const work = tmp('core-replay-parity-');
    const gbSkills = makeSyntheticKept(['kept-a']);
    const spec: CatalogSpec = {
      gbrainSkills: gbSkills,
      gbrainKeep: ['kept-a'],
      gskills: [join(ROOT, 'skills')],
      project: join(ROOT, 'bench', 'project-skills'),
      gskillsPlugin: 'gsk',
    };
    const mWarm = materialize(join(work, 'warm'), parseSetup('claude-code'), spec);
    const mCold = materialize(join(work, 'cold'), parseSetup('claude-code'), spec);
    const warm = await coreEngine(ROOT);
    const cold = await coreColdEngine(ROOT);

    try {
      for (const c of mWarm.catalogs) await warm.build(mWarm.gbrainHome, c.build);
      for (const c of mCold.catalogs) await cold.build(mCold.gbrainHome, c.build);

      // Build repeated-skill sessions so both dedup and tight-budget exhaustion fire deterministically
      const qrRows = assignHalves(loadRows([
        join(ROOT, 'bench', 'routing', 'w4c', 'qr-code.jsonl'),
        join(ROOT, 'bench', 'routing', 'w4c', 'render-pdf.jsonl'),
        join(ROOT, 'bench', 'routing', 'w4c', 'refactor.jsonl'),
        join(ROOT, 'bench', 'routing', 'w4c', 'make-html.jsonl'),
        join(ROOT, 'bench', 'routing', 'w4c', 'transcribe.jsonl'),
      ])).filter(r => r.half === 'heldout');
      const sessions = [qrRows.slice(0, 12), qrRows.slice(12, 24)].filter(s => s.length >= 8);
      expect(sessions.length).toBeGreaterThanOrEqual(1);
      const turn = { harness: 'claude-code', top_k: 5, top_gate: 0.6 };

      for (const budget of [180, 1200]) {
        const wRes = await replay(warm, mWarm, sessions, budget, turn, 'cc');
        await warm.close();
        const cRes = await replay(cold, mCold, sessions, budget, turn, 'cc');
        await cold.close();
        expect(wRes).toEqual(cRes);
        expect(wRes.spentTokens.some(t => t > 0)).toBe(true);
        if (budget === 180) {
          expect(wRes.exhaustedAt.some(x => x !== null)).toBe(true);
        }
      }
    } finally {
      await warm.close();
      await cold.close();
    }
  }, 120_000);

  test('proves single-catalog prompt parity between warm coreEngine and real bin/gskills launcher', async () => {
    const work = tmp('core-cli-inspect-');
    const dir = join(work, 'skills');
    for (const slug of ['qr-code', 'render-pdf', 'refactor']) {
      cpSync(join(ROOT, 'skills', slug), join(dir, slug), { recursive: true });
    }
    const gbrainHome = join(work, 'home');
    mkdirSync(join(gbrainHome, '.gbrain'), { recursive: true });
    const eng = await coreEngine(ROOT);
    try {
      await eng.build(gbrainHome, ['--catalog', 'inspect-dir', '--dir', dir, '--harness', 'claude-code']);
      const prompts = [
        'generate a high-contrast QR code PNG for this checkout URL',
        'render this markdown report into a print-ready PDF',
        'thanks sounds good',
      ];
      for (const prompt of prompts) {
        const warmOut = await eng.resolve(gbrainHome, ['inspect-dir'], {
          message: prompt,
          harness: 'claude-code',
          top_k: 5,
          top_gate: 0.6,
        });
        const cli = spawnSync(join(ROOT, 'bin', 'gskills'), ['skills', 'resolve', '--text', prompt, '--dir', dir, '--harness', 'claude-code', '--top-gate', '0.6', '--json'], {
          encoding: 'utf8',
          env: { ...process.env, HOME: join(work, 'cli-home'), GSKILLS_HOME: join(work, 'cli-gskills'), NO_COLOR: '1' },
        });
        expect(cli.status).toBe(0);
        const parsed = JSON.parse(cli.stdout);
        expect(parsed.suggestions.map((s: any) => s.id)).toEqual(warmOut.suggestions.map(s => s.id));
        expect(parsed.block).toBe(warmOut.block);
        expect(parsed.block_reason).toBe(warmOut.block_reason);
      }
    } finally {
      await eng.close();
    }
  }, 60_000);
});

describe('partial failure, --counted --sets all failure guard, secret scrubbing, and README hygiene', () => {
  test('a counted run where --sets all throws writes counted:false, scrubs secrets from results/summary/stderr, and exits 1', () => {
    const repo = tmp('counted-sets-fail-');
    cpSync(join(ROOT, 'bench', 'run.ts'), join(repo, 'bench', 'run.ts'));
    cpSync(join(ROOT, 'bench', 'lib'), join(repo, 'bench', 'lib'), { recursive: true });
    cpSync(join(ROOT, 'lib'), join(repo, 'lib'), { recursive: true });
    writeFileSync(join(repo, 'bench', 'PREREG.md'), 'prereg\n');
    mkdirSync(join(repo, 'skills', 'def-skill'), { recursive: true });
    writeFileSync(join(repo, 'skills', 'def-skill', 'SKILL.md'), '---\nname: def-skill\ndescription: default skill\n---\nBody.\n');
    mkdirSync(join(repo, 'skills', 'opt-skill'), { recursive: true });
    writeFileSync(join(repo, 'skills', 'opt-skill', 'SKILL.md'), '---\nname: opt-skill\ndescription: optional skill\n---\nBody.\n');
    mkdirSync(join(repo, 'bench', 'project-skills', 'p'), { recursive: true });
    writeFileSync(join(repo, 'bench', 'project-skills', 'p', 'SKILL.md'), '---\nname: p\ndescription: p\n---\n');
    mkdirSync(join(repo, 'coverage'), { recursive: true });
    writeFileSync(join(repo, 'coverage', 'gbrain-skills.json'), JSON.stringify({ skills: { keeper: { disposition: 'keep' } } }) + '\n');
    writeFileSync(join(repo, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'd', skills: ['def-skill'] }, extra: { description: 'e', skills: ['opt-skill'] } } }) + '\n');
    mkdirSync(join(repo, 'bench', 'rows'), { recursive: true });
    const rows = [
      { id: 'r1', intent: 'pick:def-skill one', expected_skill: 'def-skill', source: 'task-list', half: 'heldout' },
      { id: 'r2', intent: 'nothing needed', expected_skill: null, source: 'task-list', half: 'heldout' },
    ];
    writeFileSync(join(repo, 'bench', 'rows', 'r.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    gitIn(repo, 'init', '-q');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'init');

    const work = tmp('counted-sets-work-');
    const gbSkills = join(work, 'gb-skills');
    mkdirSync(join(gbSkills, 'keeper'), { recursive: true });
    writeFileSync(join(gbSkills, 'keeper', 'SKILL.md'), '---\nname: keeper\ndescription: k\n---\n');
    const sentinel = ['sk', 'test', 'SENTINEL9876543210'].join('-');
    const fakeCli = join(work, 'fake-gbrain.mjs');
    writeFileSync(fakeCli, `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('0.60.794.0'); process.exit(0); }
if (a[0] === 'skills' && a[1] === 'index') {
  const c = process.env.CALL_LOG;
  const n = (existsSync(c) ? Number(readFileSync(c, 'utf8')) : 0) + 1;
  writeFileSync(c, String(n));
  if (n > 2) { console.error('build failed with token ' + process.env.SYNTH_SECRET); process.exit(1); }
  process.exit(0);
}
let buf = '';
process.stdin.on('data', d => { buf += d; });
process.stdin.on('end', () => {
  console.log(JSON.stringify({ block: '', block_tokens: 0, suggestions: [], no_skill: true, block_reason: 'no_match', budget_exhausted: false, catalog_hash: 'h', gbrain_version: '0.60.794.0' }));
});
`);

    const out = join(work, 'out');
    const r = spawnSync('bun', [
      join(repo, 'bench', 'run.ts'),
      '--gbrain', `node ${fakeCli}`,
      '--gbrain-skills', gbSkills,
      '--keep', join(repo, 'coverage', 'gbrain-skills.json'),
      '--gskills', join(repo, 'skills'),
      '--sets-file', join(repo, 'sets.json'),
      '--sets', 'all',
      '--rows', join(repo, 'bench', 'rows', 'r.jsonl'),
      '--setups', 'codex',
      '--counted', '--first',
      '--out', out,
    ], {
      encoding: 'utf8',
      env: { ...process.env, CALL_LOG: join(work, 'calls.txt'), SYNTH_SECRET: sentinel },
    });

    expect(r.status).toBe(1);
    expect(existsSync(join(out, 'results.json')), r.stderr).toBe(true);
    const resText = readFileSync(join(out, 'results.json'), 'utf8');
    const sumText = readFileSync(join(out, 'summary.md'), 'utf8');
    const res = JSON.parse(resText);
    expect(res.receipt.counted).toBe(false);
    expect(res.with_sets.error).toContain('[REDACTED]');
    expect(resText).not.toContain(sentinel);
    expect(sumText).not.toContain(sentinel);
    expect(r.stderr).not.toContain(sentinel);
    expect(r.stderr).toContain('retry into a fresh --out directory');
  }, 60_000);

  test('a partial build failure over a pre-existing output folder removes stale green results.json so bench/gate.ts cannot pass on it', () => {
    const work = tmp('partial-wipe-');
    const out = join(work, 'out');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'results.json'), JSON.stringify({ receipt: { counted: true, label: 'stale-green' } }) + '\n');
    writeFileSync(join(out, 'summary.md'), '# stale\n');
    writeFileSync(join(out, 'rows-codex.jsonl'), '{"id":"old"}\n');

    const gbSkills = join(work, 'gb');
    mkdirSync(join(gbSkills, 'keeper'), { recursive: true });
    writeFileSync(join(gbSkills, 'keeper', 'SKILL.md'), '---\nname: keeper\ndescription: k\n---\n');
    const keep = join(work, 'keep.json');
    writeFileSync(keep, JSON.stringify({ skills: { keeper: { disposition: 'keep' } } }));
    const rows = join(work, 'rows.jsonl');
    writeFileSync(rows, JSON.stringify({ id: 'r1', intent: 'hi', expected_skill: null, source: 'task-list', half: 'heldout' }) + '\n');
    const failCli = join(work, 'fail.mjs');
    writeFileSync(failCli, `
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('0.60.794.0'); process.exit(0); }
console.error('boom Bearer secret_abcdef123456');
process.exit(1);
`);
    const r = spawnSync('bun', [
      RUN,
      '--gbrain', `node ${failCli}`,
      '--gbrain-skills', gbSkills,
      '--keep', keep,
      '--rows', rows,
      '--setups', 'codex',
      '--out', out,
    ], { encoding: 'utf8' });

    expect(r.status).toBe(1);
    expect(existsSync(join(out, 'results.json'))).toBe(false);
    expect(existsSync(join(out, 'summary.md'))).toBe(false);
    expect(existsSync(join(out, 'rows-codex.jsonl'))).toBe(false);
    expect(r.stderr).not.toContain('secret_abcdef123456');
    expect(r.stderr).toContain('[REDACTED]');
    expect(r.stderr).toContain('retry into a fresh --out directory');
  }, 60_000);

  test('bench/gate.ts CLI prints engineLabel (never GBrain null) for core receipts and validates paired --bridge flags', () => {
    const t = makeCoreFixtureRepo();
    const coreCand = coreRunCopy('books-pr2-4-all-sets', t.head, t.sha);
    const r = spawnSync('bun', [join(ROOT, 'bench', 'gate.ts'), coreCand], { encoding: 'utf8' });
    expect(r.status).toBe(4);
    expect(r.stdout).toContain('@gskills/core@1.0.0+r3');
    expect(r.stdout).not.toContain('GBrain null');

    const badBridge = spawnSync('bun', [join(ROOT, 'bench', 'gate.ts'), coreCand, '--bridge-base', join(ROOT, 'bench', 'results', 'books-pr2-4')], { encoding: 'utf8' });
    expect(badBridge.status).toBe(1);
    expect(badBridge.stderr).toContain('--bridge-base and --bridge-all-sets must be passed together');
  });

  test('--engine core --sets all writes both default and -with-sets tables with 40/40 cold-vs-warm parity in one --out directory', () => {
    const work = tmp('core-sets-all-');
    const gbSkills = join(work, 'gb');
    mkdirSync(join(gbSkills, 'kept-a'), { recursive: true });
    writeFileSync(join(gbSkills, 'kept-a', 'SKILL.md'), '---\nname: kept-a\ndescription: kept skill\n---\nBody.\n');
    const keepFile = join(work, 'keep.json');
    writeFileSync(keepFile, JSON.stringify({ skills: { 'kept-a': { disposition: 'keep' } } }));
    const skillRows = [
      ...readFileSync(join(ROOT, 'bench', 'routing', 'w4c', 'qr-code.jsonl'), 'utf8').trim().split('\n'),
      ...readFileSync(join(ROOT, 'bench', 'routing', 'w4c', 'render-pdf.jsonl'), 'utf8').trim().split('\n'),
    ].slice(0, 22);
    const noSkillRows = readFileSync(join(ROOT, 'bench', 'rows', 'no-skill.jsonl'), 'utf8').trim().split('\n').slice(0, 20);
    const rowsFile = join(work, 'rows42.jsonl');
    writeFileSync(rowsFile, [...skillRows, ...noSkillRows].join('\n') + '\n');
    const out = join(work, 'out');
    const r = spawnSync('bun', [
      RUN,
      '--engine', 'core',
      '--gbrain-skills', gbSkills,
      '--keep', keepFile,
      '--gskills', join(ROOT, 'skills'),
      '--sets', 'all',
      '--rows', rowsFile,
      '--setups', 'codex',
      '--parity', '40',
      '--out', out,
      '--label', 'v3-core-all-sets',
    ], { encoding: 'utf8' });
    expect([0, 3]).toContain(r.status);
    const res = JSON.parse(readFileSync(join(out, 'results.json'), 'utf8'));
    expect(res.setups[0].parity).toEqual({ checked: 40, mismatches: [], errors: 0 });
    expect(res.with_sets.setups[0].parity).toEqual({ checked: 40, mismatches: [], errors: 0 });
    expect(existsSync(join(out, 'rows-codex.jsonl'))).toBe(true);
    expect(existsSync(join(out, 'rows-codex-with-sets.jsonl'))).toBe(true);
  }, 120_000);

  test('scrubDiagnostic redacts JSON-quoted credentials and credentialed URLs, and coreChildEnv strips expanded secret keys', () => {
    const sentinel = 'TopSecretValue_987654321';
    const jsonErr = JSON.stringify({ password: sentinel, nested: { api_key: sentinel, credentials: sentinel } });
    const scrubbedJson = scrubDiagnostic(jsonErr);
    expect(scrubbedJson).not.toContain(sentinel);
    expect(scrubbedJson).toContain('[REDACTED]');

    const scheme = 'postgres' + '://';
    const urlErr = 'connect failed ' + scheme + 'admin:' + sentinel + '@db.example.test:5432/app';
    const scrubbedUrl = scrubDiagnostic(urlErr);
    expect(scrubbedUrl).not.toContain(sentinel);
    expect(scrubbedUrl).toContain(scheme + '[REDACTED]@db.example.test:5432/app');

    const prev = { AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY, DATABASE_URL: process.env.DATABASE_URL, APP_CREDENTIALS: process.env.APP_CREDENTIALS };
    try {
      process.env.AWS_SECRET_ACCESS_KEY = sentinel;
      process.env.DATABASE_URL = scheme + ['user', 'pass'].join(':') + '@h/db';
      process.env.APP_CREDENTIALS = sentinel;
      const env = coreChildEnv('/tmp/gb-home');
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.DATABASE_URL).toBeUndefined();
      expect(env.APP_CREDENTIALS).toBeUndefined();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test('compareParityRow fails when block_tokens differs between warm and cold outputs', () => {
    const m = {
      gbrainHome: '/tmp/h',
      catalogs: [],
      catalogOrigin: { 'claude-code-plugins': 'gskills' },
      present: { gbrain: [], gskills: ['qr-code'], gstack: [], project: [], distractor: [] },
      duplicates: [],
      nativeListing: [],
    } as any;
    const row = { id: 'tok-1', intent: 'make a qr code', expected_skill: 'qr-code', source: 'task-list' as const, half: 'heldout' as const };
    const warm = { block: 'skills: qr-code', block_tokens: 1, suggestions: [{ id: 'gsk/qr-code', name: 'qr-code', catalog: 'claude-code-plugins', score: 0.9, reason: 'trigger' }], no_skill: false, block_reason: 'matched', budget_exhausted: false, catalog_hash: 'h', gbrain_version: null } as any;
    const cold = { ...warm, block_tokens: 999 };
    const cmp = compareParityRow(m, row, warm, cold);
    expect(cmp.ok).toBe(false);
    expect(cmp.reasons.join(' ')).toMatch(/block_tokens differs/);
  });

  test('checkGbrainSkillsCheckout distinguishes repo root from skills/ subdirectory via subtree OID', () => {
    const repo = tmp('gb-subtree-');
    mkdirSync(join(repo, 'skills', 'alpha'), { recursive: true });
    writeFileSync(join(repo, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: a\n---\n');
    writeFileSync(join(repo, 'README.md'), '# root\n');
    gitIn(repo, 'init', '-q');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'init');

    const rootInfo = checkGbrainSkillsCheckout(repo);
    const subInfo = checkGbrainSkillsCheckout(join(repo, 'skills'));
    expect(rootInfo.clean).toBe(true);
    expect(subInfo.clean).toBe(true);
    expect(rootInfo.commit).toBe(subInfo.commit);
    expect(rootInfo.rel).toBe('.');
    expect(subInfo.rel).toBe('skills');
    expect(rootInfo.tree).not.toBe(subInfo.tree);
  });

  test('computeCoreEngineSha256 skips git-ignored files like .DS_Store while hashing non-ignored additions', () => {
    const t = makeCoreFixtureRepo();
    writeFileSync(join(t.dir, '.gitignore'), '.DS_Store\n');
    gitIn(t.dir, 'add', '.gitignore');
    gitIn(t.dir, 'commit', '-q', '-m', 'add gitignore');
    const before = computeCoreEngineSha256(t.dir);
    writeFileSync(join(t.dir, 'packages', 'core', 'src', '.DS_Store'), 'junk');
    expect(computeCoreEngineSha256(t.dir)).toBe(before);
    writeFileSync(join(t.dir, 'packages', 'core', 'src', 'new-file.ts'), 'export const x = 1;\n');
    expect(computeCoreEngineSha256(t.dir)).not.toBe(before);
  });

  test('bridgeGate refuses same-engine candidates and uses archived_epochs[].segments when active baseline is a different engine', () => {
    const t = makeCoreFixtureRepo();
    const baseDefault = join(ROOT, 'bench', 'results', 'books-pr2-4');
    const baseAll = join(ROOT, 'bench', 'results', 'books-pr2-4-all-sets');
    const activeCore = coreRunCopy('books-pr2-4-all-sets', t.head, t.sha);
    const bridgeCand = coreRunCopy('books-pr2-4-all-sets', t.head, t.sha, (x) => { x.receipt.first = true; });

    // Same-engine candidate against activeCore must be refused with GATE_BRIDGE_SAME_ENGINE + GATE_RUN_FIRST
    const cfg = JSON.parse(readFileSync(CONFIG, 'utf8'));
    const sameCfgFile = join(tmp('bridge-same-'), 'gate.json');
    const activeRel = relative(ROOT, activeCore);
    // Keep same-engine check using checkpoint-794 (gbrain) candidate vs checkpoint-794 (gbrain) baseline
    const gbFirst = join(tmp('gb-first-'), 'run');
    cpSync(join(ROOT, 'bench', 'results', 'books-pr2-4-all-sets'), gbFirst, { recursive: true });
    const gbRes = JSON.parse(readFileSync(join(gbFirst, 'results.json'), 'utf8'));
    gbRes.receipt.first = true;
    gbRes.receipt.prereg.head = t.head;
    gbRes.receipt.sets.sha256 = createHash('sha256').update(readFileSync(join(t.dir, 'sets.json'))).digest('hex');
    gbRes.receipt.gskills = ['skills'];
    gbRes.receipt.sets.path = 'sets.json';
    gbRes.receipt.keep.path = 'coverage/gbrain-skills.json';
    writeFileSync(join(gbFirst, 'results.json'), JSON.stringify(gbRes, null, 2));
    const sameRes = bridgeGate(gbFirst, undefined, join(ROOT, 'bench', 'results', 'checkpoint-794'), join(ROOT, 'bench', 'results', 'checkpoint-794-all-sets'), CONFIG, ROOT, t.dir);
    expect(sameRes.pass).toBe(false);
    expect(sameRes.notes.join(' ')).toMatch(/GATE_BRIDGE_SAME_ENGINE/);
    expect(sameRes.notes.join(' ')).toMatch(/GATE_RUN_FIRST/);

    // Archived epoch on a DIFFERENT engine from active baseline (v4 reset with empty cfg.segments) MUST use archived epoch's own segments (+0.84)
    const archivedCarryCfg = {
      ...cfg,
      baseline: { default: activeRel, all_sets: activeRel, amendment: 'v4 reset' },
      segments: [],
      archived_epochs: [{
        epoch: 'gbrain-0.60.794.0-books',
        amendment: 'archive gbrain',
        reason: 'v4 engine reset',
        baseline: { default: 'bench/results/books-pr2-4', all_sets: 'bench/results/books-pr2-4-all-sets', amendment: 'books' },
        segments: [{
          amendment: 'carried from books-pr2-4',
          reason: 'closed gbrain 0.60.794.0 epoch at books-pr2-4',
          carry: {
            default: {
              'claude-code': { right_skill: { away_rows: 0, rows: 633 }, shown_when_none: { away_rows: 0, rows: 456 } },
              'claude-code+gstack': { right_skill: { away_rows: 0, rows: 633 }, shown_when_none: { away_rows: 0, rows: 456 } },
              codex: { right_skill: { away_rows: 0, rows: 633 }, shown_when_none: { away_rows: 0, rows: 456 } },
              'codex+gstack': { right_skill: { away_rows: 0, rows: 633 }, shown_when_none: { away_rows: 0, rows: 456 } },
            },
            'all-sets': {
              'claude-code': { right_skill: { away_rows: 9, rows: 1072 }, shown_when_none: { away_rows: 0, rows: 456 } },
              'claude-code+gstack': { right_skill: { away_rows: 0, rows: 1072 }, shown_when_none: { away_rows: 0, rows: 456 } },
              codex: { right_skill: { away_rows: 0, rows: 1072 }, shown_when_none: { away_rows: 0, rows: 456 } },
              'codex+gstack': { right_skill: { away_rows: 0, rows: 1072 }, shown_when_none: { away_rows: 0, rows: 456 } },
            },
          },
        }],
      }],
    };
    writeFileSync(sameCfgFile, JSON.stringify(archivedCarryCfg));
    const regressed = coreRunCopy('books-pr2-4-all-sets', t.head, t.sha, (x) => { x.receipt.first = true; });
    const f = join(regressed, 'rows-claude-code-with-sets.jsonl');
    const rows = readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    let flipped = 0;
    for (const row of rows) {
      if (row.half === 'heldout' && row.kind === 'skill' && row.hit && flipped < 2) {
        row.hit = false;
        flipped++;
      }
    }
    writeFileSync(f, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const archivedFail = bridgeGate(regressed, undefined, baseDefault, baseAll, sameCfgFile, ROOT, t.dir);
    expect(archivedFail.notes).toEqual([]);
    expect(archivedFail.pass).toBe(false);
    expect(archivedFail.report['all-sets']!['claude-code']!.rightSkill.carried).toBeCloseTo(0.84, 2);
    expect(archivedFail.report['all-sets']!['claude-code']!.rightSkill.total).toBeGreaterThan(1);
    expect(bridgeCand).toBeTruthy();
  });

  test('output cleanup preserves unrelated rows-*.jsonl inputs inside --out and refuses collisions with generated filenames', () => {
    const work = tmp('out-collision-');
    const out = join(work, 'out');
    mkdirSync(out, { recursive: true });
    const gbSkills = join(work, 'gb');
    mkdirSync(join(gbSkills, 'kept-a'), { recursive: true });
    writeFileSync(join(gbSkills, 'kept-a', 'SKILL.md'), '---\nname: kept-a\ndescription: kept skill\n---\n');
    const keepFile = join(work, 'keep.json');
    writeFileSync(keepFile, JSON.stringify({ skills: { 'kept-a': { disposition: 'keep' } } }));

    // Custom input file named rows-intents.jsonl inside --out MUST NOT be deleted
    const inputInOut = join(out, 'rows-intents.jsonl');
    writeFileSync(inputInOut, JSON.stringify({ id: 'i1', intent: 'hi there', expected_skill: null, source: 'task-list', half: 'heldout' }) + '\n');
    const okRun = spawnSync('bun', [
      RUN, '--engine', 'core', '--gbrain-skills', gbSkills, '--keep', keepFile,
      '--gskills', join(ROOT, 'skills'), '--rows', inputInOut, '--setups', 'codex', '--out', out,
    ], { encoding: 'utf8' });
    expect([0, 3], okRun.stderr).toContain(okRun.status);
    expect(existsSync(inputInOut)).toBe(true);

    // Input file colliding with a generated filename (rows-codex.jsonl) MUST be refused without deleting it
    const colliding = join(out, 'rows-codex.jsonl');
    writeFileSync(colliding, JSON.stringify({ id: 'i2', intent: 'hello', expected_skill: null, source: 'task-list', half: 'heldout' }) + '\n');
    const badRun = spawnSync('bun', [
      RUN, '--engine', 'core', '--gbrain-skills', gbSkills, '--keep', keepFile,
      '--rows', colliding, '--setups', 'codex', '--out', out,
    ], { encoding: 'utf8' });
    expect(badRun.status).toBe(1);
    expect(badRun.stderr).toContain('BENCH_USAGE_ERROR');
    expect(badRun.stderr).toContain('collides with generated output');
    expect(existsSync(colliding)).toBe(true);
  }, 60_000);

  test('warm coreEngine and cold coreColdEngine fail with BENCH_SESSION_COMMIT_FAILED when session commit returns false', async () => {
    const work = tmp('commit-fail-');
    const skillDir = join(work, 'skills');
    cpSync(join(ROOT, 'skills', 'qr-code'), join(skillDir, 'qr-code'), { recursive: true });
    const gbrainHome = join(work, 'home');
    mkdirSync(join(gbrainHome, '.gbrain'), { recursive: true });
    const warm = await coreEngine(ROOT);
    const cold = await coreColdEngine(ROOT);
    try {
      await warm.build(gbrainHome, ['--catalog', 'cat', '--dir', skillDir, '--harness', 'claude-code']);
      // Hold an active lock on the session state file so @gskills/core commit() returns false
      const sessDir = join(gbrainHome, '.gbrain', 'skill-index', 'sessions');
      mkdirSync(sessDir, { recursive: true });
      const sessKey = createHash('sha256').update(JSON.stringify(['gbrain-skill-resolver-session', 1, 'on', 'claude-code', 'sess-commit-fail'])).digest('hex');
      writeFileSync(join(sessDir, `${sessKey}.json.lock`), JSON.stringify({ pid: process.pid, purpose: 'test-hold', expiresAt: Date.now() + 60_000 }));
      const turn = {
        message: 'generate a high-contrast QR code PNG for this checkout URL',
        harness: 'claude-code',
        session_id: 'sess-commit-fail',
        top_k: 5,
        top_gate: 0.6,
      };
      await expect(warm.resolve(gbrainHome, ['cat'], turn)).rejects.toThrow(/BENCH_SESSION_COMMIT_FAILED/);
      await expect(cold.resolve(gbrainHome, ['cat'], turn)).rejects.toThrow(/BENCH_SESSION_COMMIT_FAILED/);
    } finally {
      await warm.close();
      await cold.close();
    }
  }, 60_000);

  test('scrubDiagnostic redacts PKCS#8 PEMs (complete and truncated) and runs in linear time on large unbroken strings', () => {
    const beginPkcs8 = ['-----', 'BEGIN ', 'PRIVATE KEY', '-----'].join('');
    const endPkcs8 = ['-----', 'END ', 'PRIVATE KEY', '-----'].join('');
    const body = 'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCtestbody';
    const fullPem = 'err: ' + beginPkcs8 + '\n' + body + '\n' + endPkcs8 + ' tail';
    const scrubbedFull = scrubDiagnostic(fullPem);
    expect(scrubbedFull).not.toContain(body);
    expect(scrubbedFull).toContain('[REDACTED_KEY]');

    const truncatedPem = 'err: ' + beginPkcs8 + '\n' + body;
    const scrubbedTrunc = scrubDiagnostic(truncatedPem);
    expect(scrubbedTrunc).not.toContain(body);
    expect(scrubbedTrunc).toContain('[REDACTED_KEY]');

    // Linear-time guard: 100k unbroken chars must scrub in well under 200ms
    const huge = 'a'.repeat(100_000);
    const t0 = performance.now();
    const outHuge = scrubDiagnostic(huge);
    // gstack-timing-ok: bound proves O(n) scrubbing over 100k unbroken chars instead of quadratic backtracking
    expect(performance.now() - t0).toBeLessThan(200);
    expect(outHuge).toContain('...[truncated]');
  });

  test('candidateProblems rejects mismatched ranker.version (@gskills/core@1.1.0+r999 on ranker-4 tree) even with valid sha256', () => {
    const t = makeCoreFixtureRepo();
    cpSync(join(ROOT, 'lib', 'core'), join(t.dir, 'lib', 'core'), { recursive: true });
    gitIn(t.dir, 'add', 'lib/core');
    gitIn(t.dir, 'commit', '-q', '-m', 'real bundle');
    const head = gitIn(t.dir, 'rev-parse', 'HEAD').stdout.trim();
    const sha = computeCoreEngineSha256(t.dir)!;
    const forged = coreRunCopy('books-pr2-4-all-sets', head, sha, (x) => {
      x.receipt.engine_version = '@gskills/core@1.1.0+r999';
    });
    const probs = candidateProblems(JSON.parse(readFileSync(join(forged, 'results.json'), 'utf8')), 'forged', t.dir);
    expect(probs.join(' ')).toMatch(/GATE_ENGINE_STALE.*1\.1\.0\+r999.*1\.0\.0\+r4/);
  });

  test('cliEngine normalizes raw "gbrain X.Y.Z.W" version for receipt.gbrain_version and engine_version while keeping rawVersion', () => {
    const work = tmp('cli-ver-');
    const fakeCli = join(work, 'fake-gbrain.mjs');
    writeFileSync(fakeCli, 'console.log("gbrain 0.60.794.0");\n');
    const eng = cliEngine(['node', fakeCli]);
    expect(eng.version()).toBe('0.60.794.0');
    expect(eng.rawVersion?.()).toBe('gbrain 0.60.794.0');
    expect(eng.engineVersion()).toBe('gbrain@0.60.794.0');
    const sample = JSON.parse(readFileSync(join(ROOT, 'bench', 'results', 'checkpoint-794', 'results.json'), 'utf8'));
    sample.receipt.engine_kind = 'gbrain';
    sample.receipt.gbrain_version = eng.version();
    sample.receipt.gbrain_cli_version = eng.rawVersion?.();
    sample.receipt.engine_version = eng.engineVersion();
    expect(unqualified(sample, 'cli-only')).toEqual([]);
  });

  test('committedSubtree rejects escaping symlinks inside a pinned gbrain_skills checkout', () => {
    const work = tmp('gb-sym-');
    const repo = join(work, 'repo');
    mkdirSync(join(repo, 'skills', 'bad'), { recursive: true });
    writeFileSync(join(work, 'host-secret.txt'), 'outside');
    symlinkSync(join(work, 'host-secret.txt'), join(repo, 'skills', 'bad', 'SKILL.md'));
    gitIn(repo, 'init', '-q');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'symlink');
    const head = gitIn(repo, 'rev-parse', 'HEAD').stdout.trim();
    expect(() => committedSubtree(repo, head, 'skills', join(work, 'extract'))).toThrow(/BENCH_GBRAIN_SKILLS_SYMLINK/);
  });

  test('output collision guard refuses symlinked out/rows-codex.jsonl passed via --rows without unlinking it', () => {
    const work = tmp('out-sym-');
    const out = join(work, 'out');
    mkdirSync(out, { recursive: true });
    const realRows = join(work, 'committed.jsonl');
    writeFileSync(realRows, JSON.stringify({ id: 's1', intent: 'hi', expected_skill: null, source: 'task-list', half: 'heldout' }) + '\n');
    const symInOut = join(out, 'rows-codex.jsonl');
    symlinkSync(realRows, symInOut);

    const gbSkills = join(work, 'gb');
    mkdirSync(join(gbSkills, 'kept-a'), { recursive: true });
    writeFileSync(join(gbSkills, 'kept-a', 'SKILL.md'), '---\nname: kept-a\ndescription: k\n---\n');
    const keepFile = join(work, 'keep.json');
    writeFileSync(keepFile, JSON.stringify({ skills: { 'kept-a': { disposition: 'keep' } } }));

    const r = spawnSync('bun', [
      RUN, '--engine', 'core', '--gbrain-skills', gbSkills, '--keep', keepFile,
      '--gskills', join(ROOT, 'skills'), '--rows', symInOut, '--setups', 'codex', '--out', out,
    ], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('BENCH_USAGE_ERROR');
    expect(r.stderr).toContain('collides with generated output');
    expect(existsSync(symInOut)).toBe(true);
    expect(readFileSync(realRows, 'utf8')).toContain('"s1"');
  }, 60_000);

  test('staleRun for core ignores git-ignored .DS_Store under packages/core/src and lib/core consistently with computeCoreEngineSha256', () => {
    const t = makeCoreFixtureRepo();
    writeFileSync(join(t.dir, '.gitignore'), '.DS_Store\n');
    gitIn(t.dir, 'add', '.gitignore');
    gitIn(t.dir, 'commit', '-q', '-m', 'ignore ds');
    const head = gitIn(t.dir, 'rev-parse', 'HEAD').stdout.trim();
    const sha = computeCoreEngineSha256(t.dir)!;
    writeFileSync(join(t.dir, 'packages', 'core', 'src', '.DS_Store'), 'junk');
    writeFileSync(join(t.dir, 'lib', 'core', '.DS_Store'), 'junk');
    expect(staleRun(head, 'cand', t.dir, { engineKind: 'core', engineSha256: sha })).toEqual([]);
  });

  test('counted --engine core refuses up front when --gstack-claude or --gstack-codex is omitted', () => {
    const work = tmp('core-missing-gstack-');
    const gbRepo = join(work, 'gb');
    mkdirSync(join(gbRepo, 'skills', 'kept-a'), { recursive: true });
    writeFileSync(join(gbRepo, 'skills', 'kept-a', 'SKILL.md'), '---\nname: kept-a\ndescription: k\n---\n');
    gitIn(gbRepo, 'init', '-q');
    gitIn(gbRepo, 'add', '-A');
    gitIn(gbRepo, 'commit', '-q', '-m', 'pin');

    const r = spawnSync('bun', [
      RUN, '--engine', 'core', '--counted', '--first', '--parity', '40',
      '--gbrain-skills', join(gbRepo, 'skills'),
      '--gskills', join(ROOT, 'skills'),
      '--rows', join(ROOT, 'bench', 'rows', 'no-skill.jsonl'),
      '--out', join(work, 'out'),
    ], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('BENCH_USAGE_ERROR');
    expect(r.stderr).toContain('all four standard setups');
  }, 30_000);

  test('same-engine archived_epochs bridge carries active cfg.segments rather than archived.segments', () => {
    const t = makeCoreFixtureRepo();
    const bridgeCand = coreRunCopy('books-pr2-4-all-sets', t.head, t.sha, (x) => { x.receipt.first = true; });
    const baseDefault = join(ROOT, 'bench', 'results', 'books-pr2-4');
    const baseAll = join(ROOT, 'bench', 'results', 'books-pr2-4-all-sets');
    const cfg = JSON.parse(readFileSync(CONFIG, 'utf8'));
    // Deliberately set archived_epochs[0].segments to [] while active cfg.segments carries +0.09 (total +0.84 through books-pr2-4)
    const sameEngCfgFile = join(tmp('same-arch-'), 'gate.json');
    writeFileSync(sameEngCfgFile, JSON.stringify({
      limit_points: 1,
      baseline: { default: 'bench/results/checkpoint-794', all_sets: 'bench/results/checkpoint-794-all-sets', amendment: 'Amendment 22, 2026-12-02' },
      renames: {},
      segments: cfg.archived_epochs[0].segments.slice(0, 2),
      archived_epochs: [{
        epoch: 'gbrain-same-engine-intermediate',
        amendment: 'test',
        reason: 'intermediate run on same engine',
        baseline: { default: 'bench/results/books-pr2-4', all_sets: 'bench/results/books-pr2-4-all-sets', amendment: 'test' },
        segments: [],
      }],
    }));
    const ok = bridgeGate(bridgeCand, undefined, baseDefault, baseAll, sameEngCfgFile, ROOT, t.dir);
    expect(ok.notes).toEqual([]);
    expect(ok.pass).toBe(true);
    // Must carry cfg.segments (+0.09) + active->books-pr2-4 (+0.75) = ~0.84, NOT 0 + 0.75 = 0.75!
    expect(ok.report['all-sets']!['claude-code']!.rightSkill.carried).toBeGreaterThan(0.8);
  });

  test('coreColdEngine enforces timeoutMs and fails with BENCH_COLD_TIMEOUT instead of hanging', async () => {
    const work = tmp('cold-timeout-');
    const hangWorker = join(work, 'hang.mjs');
    writeFileSync(hangWorker, 'setInterval(() => {}, 10000);\n');
    const eng = await coreColdEngine(ROOT, { workerPath: hangWorker, timeoutMs: 150 });
    await expect(
      eng.resolve(join(work, 'home'), ['cat'], { message: 'hello', harness: 'claude-code', top_k: 5, top_gate: 0.6 }),
    ).rejects.toThrow(/BENCH_COLD_TIMEOUT/);
  }, 30_000);

  test('bench/README.md documents runnable --engine core, --counted, v3 guard, --bridge-base, and --explain-target without stale flags', () => {
    const readme = readFileSync(join(ROOT, 'bench', 'README.md'), 'utf8');
    expect(readme).toContain('--engine core --counted');
    expect(readme).toContain('--engine gbrain --gbrain');
    expect(readme).toContain('--bridge-base');
    expect(readme).toContain('--bridge-all-sets');
    expect(readme).toContain('--explain-target');
    expect(readme).toContain('rc=$?');
    expect(readme).not.toContain('--gbrain-bin');
    expect(readme).not.toContain('bench/rows.jsonl');
    expect(readme).not.toMatch(/--explain(?!-target)\b/);
  });
});
