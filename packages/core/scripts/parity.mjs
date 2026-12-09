import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as core from '@gskills/core/resolver';
import { dormancyRecorder } from '@gskills/core/dormancy';
import { runtime, skills } from '../test/runtime.mjs';

const pins = ['70d7b1f6f6acd1f6a619a1b235256e35cfcc8dde', '54bee78af91a07f14aee87af707d9a72a7592f32'];
const [current, legacy] = await Promise.all(pins.map(async (pin, i) => {
  const dir = resolve(process.argv[i + 2]);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8', timeout: 5000 }).trim(), pin);
  return import(pathToFileURL(join(dir, 'src/core/skills/resolver/index.ts')));
}));
const root = mkdtempSync(join(tmpdir(), 'core-parity-'));
try {
  const fromJson = join(root, 'skills.json');
  writeFileSync(fromJson, JSON.stringify(skills));
  const input = { catalog: 'books', fromJson };
  const now = () => 1796270400000;
  const hosts = ['original', 'core', 'core-repeat', 'legacy'].map(name => join(root, name));
  const forGbrainHost = home => ({
    ...runtime(home),
    hostId: 'gbrain',
    hostVersion: current.GBRAIN_VERSION,
    hostCommit: pins[0],
    rebuildCommandPrefix: ['gbrain'],
    allowedRebuildPrefixes: ['gbrain'],
  });
  const forStandaloneHost = home => ({
    ...runtime(home),
    hostId: 'gskills',
    hostVersion: '1.1.0',
    rebuildCommandPrefix: ['gskills'],
    allowedRebuildPrefixes: ['gskills'],
  });

  // 1. Pinned GBrain 70d7b1f6 builds v3; @gskills/core@1.1.0 builds deterministic v4.
  const a = await current.buildSkillIndex(input, { home: hosts[0], now, env: {} });
  const b = await core.buildSkillIndex(input, { runtime: forGbrainHost(hosts[1]), now, env: {} });
  const bRepeat = await core.buildSkillIndex(input, { runtime: forGbrainHost(hosts[2]), now, env: {} });
  assert.equal(a.ranker.version, 3);
  assert.equal(b.ranker.version, 4);
  assert.equal(b.ranker.params.w.body, 0.2);

  const artifact = (home, name) => readFileSync(join(home, 'skill-index', input.catalog, name));
  // v4 -> v4 build determinism: identical index.bin, source.json, picker.json, and receipt (modulo build.ms)
  for (const file of ['index.bin', 'source.json', 'picker.json']) {
    assert.deepEqual(artifact(hosts[1], file), artifact(hosts[2], file), 'v4 deterministic build mismatch on ' + file);
  }
  const diskReceipt = home => artifact(home, 'receipt.json').toString().replace(/("ms": )\d+/, '$10');
  assert.equal(diskReceipt(hosts[1]), diskReceipt(hosts[2]));
  assert.deepEqual({ ...b, build: { ...b.build, ms: 0 } }, { ...bRepeat, build: { ...bRepeat.build, ms: 0 } });

  // 2. Dual-read parity: core v4 reading GBrain v3 index matches GBrain v3 output on single-catalog queries
  //    AND leaves GBrain-owned catalog untouched when invoked under gskills host (no stale.stamp).
  for (const message of ['/catalog list books', 'measure the shelf', 'unrelated greeting']) {
    const query = { message, session_id: 'reader' };
    const opts = { now, offline: true, env: {}, catalogs: [input.catalog] };
    const expected = (await current.resolveSkills(query, { ...opts, home: hosts[0] })).output;
    const coreOnV3 = (await core.resolveSkills(query, { ...opts, runtime: forStandaloneHost(hosts[0]) })).output;
    if (message.startsWith('/')) assert.equal(expected.suggestions[0].id, 'catalog');
    assert.equal(coreOnV3.no_skill, expected.no_skill);
    assert.equal(coreOnV3.no_skill_reason, expected.no_skill_reason);
    assert.equal(coreOnV3.block_reason, expected.block_reason);
    assert.deepEqual(coreOnV3.suggestions.map(s => s.id), expected.suggestions.map(s => s.id));
    assert.equal(coreOnV3.ranker.version, 3);
  }
  assert.equal(existsSync(join(hosts[0], 'skill-index', input.catalog, 'stale.stamp')), false);

  // 3. Forward incompatibility: pinned GBrain v3 reading core v4 index rejects with skill_index_incompatible.
  const v4Before = artifact(hosts[1], 'index.bin');
  await assert.rejects(
    current.resolveSkills({ message: 'measure the shelf' }, { home: hosts[1], catalogs: ['books'], offline: true, now, env: {} }),
    e => {
      assert.equal(e.code, 'skill_index_incompatible');
      return true;
    },
  );
  assert.deepEqual(v4Before, artifact(hosts[1], 'index.bin'));

  // 4. v4 -> v4 golden routing vectors: exact slash, lexical, and morphological n-gram recall + pure stopword rejection.
  for (const [message, wantId] of [
    ['/catalog list books', 'catalog'],
    ['measure the shelf', 'shelves'],
    ['measuring shelves', 'shelves'],
    ['cataloging books', 'catalog'],
    ['the and for with', null],
  ]) {
    const out = (await core.resolveSkills({ message, session_id: 'v4-golden' }, { runtime: forGbrainHost(hosts[1]), catalogs: ['books'], offline: true, now, env: {} })).output;
    assert.equal(out.ranker.version, 4);
    if (wantId === null) {
      assert.equal(out.suggestions.length, 0);
      assert.equal(out.block, '');
    } else {
      assert.equal(out.suggestions[0]?.id, wantId, 'v4 golden vector mismatch for: ' + message);
    }
  }

  // 5. Legacy GBrain v2 rejection: core v4 rejects v2 with skill_index_incompatible, reason=unsupported_version, and preserves rebuild_argv.
  const old = await legacy.buildSkillIndex(input, { home: hosts[3], now, env: {} });
  assert.equal(old.ranker.version, 2);
  const before = artifact(hosts[3], 'index.bin');
  await assert.rejects(core.resolveSkills({ message: 'catalog' }, { runtime: forGbrainHost(hosts[3]), catalogs: ['books'] }), e => {
    assert.equal(e.code, 'skill_index_incompatible');
    assert.equal(e.context?.reason, 'unsupported_version');
    assert.equal(e.context?.found_version, 2);
    assert.deepEqual(e.fix.argv, old.build.rebuild_argv);
    return true;
  });
  assert.deepEqual(before, artifact(hosts[3], 'index.bin'));

  // 6. Dormancy parity (unchanged).
  const legacyWriter = await import(pathToFileURL(join(resolve(process.argv[3]), 'src/core/skills/surfaced.ts')));
  const day = n => new Date(Date.UTC(2026, 0, n));
  await dormancyRecorder.noteSurfaced(root, ['gsk:books'], 'codex', day(1));
  await dormancyRecorder.noteActivated(root, 'books', 'claude-code', day(1));
  await legacyWriter.noteSurfaced(root, ['books'], 'codex', day(2));
  await dormancyRecorder.noteActivated(root, 'gsk:books', 'claude-code', day(2));
  assert.deepEqual(dormancyRecorder.readSync(root).skills.books, {
    surfaced_last: '2026-01-02', surfaced_days: 2, activated_last: '2026-01-02', activated_days: 2,
  });
  assert.equal(legacyWriter.readSurfaced(root).skill_surfaced, 1);

  // 7. Mixed-version composable skill parity:
  // (a) core v4 builds composable index and resolves composed children;
  // (b) pinned GBrain 70d7b1f6 (v3) rejects core v4 index with skill_index_incompatible;
  // (c) core v4 reads a legacy GBrain v3 index of composable SKILL.md files without blanking
  //     (serves uncomposed block, sets index_stale + composes_missing, and only writes stale.stamp
  //      when host owns rebuild_argv).
  const compDir = join(root, 'composable-skills');
  mkdirSync(join(compDir, 'base-drafting-rules'), { recursive: true });
  mkdirSync(join(compDir, 'parent-spec-sheet'), { recursive: true });
  writeFileSync(
    join(compDir, 'base-drafting-rules', 'SKILL.md'),
    [
      '---',
      'name: base-drafting-rules',
      'description: Reusable drafting and tolerance standards for mechanical blueprints.',
      'triggers:',
      '  - drafting rules',
      '---',
      '# Base Drafting Rules',
      '## §1 Projection',
      'Always declare projection angle.',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(compDir, 'parent-spec-sheet', 'SKILL.md'),
    [
      '---',
      'name: parent-spec-sheet',
      'description: Generate a mechanical spec sheet blueprint from JSON.',
      'triggers:',
      '  - generate mechanical spec sheet',
      'composes:',
      '  - skill: base-drafting-rules',
      '    mode: required',
      '    sections:',
      '      - "§1"',
      '    role: "normative drafting rules"',
      '---',
      '# Parent Spec Sheet',
      'Generate blueprint following the composed standard.',
      '',
    ].join('\n'),
  );
  const compInput = { catalog: 'comp-parity', dirs: [compDir], harness: 'codex' };
  const compCoreHost = join(root, 'comp-core');
  const compGbrainHost = join(root, 'comp-gbrain');
  const compCoreReceipt = await core.buildSkillIndex(compInput, { runtime: forGbrainHost(compCoreHost), now, env: {} });
  assert.equal(compCoreReceipt.ranker.version, 4);
  assert.equal(compCoreReceipt.catalog.composes, 1);
  const compQuery = { message: 'generate spec sheet', harness: 'codex' };
  const coreOnCore = (await core.resolveSkills(compQuery, { runtime: forGbrainHost(compCoreHost), catalogs: ['comp-parity'], offline: true, now, env: {} })).output;
  assert.equal(coreOnCore.suggestions[0].id, 'parent-spec-sheet');
  assert.equal(coreOnCore.suggestions[1].id, 'base-drafting-rules');
  assert.equal(coreOnCore.suggestions[1].match_strength, 'composed');

  await assert.rejects(
    current.resolveSkills(compQuery, { home: compCoreHost, catalogs: ['comp-parity'], offline: true, now, env: {} }),
    e => e.code === 'skill_index_incompatible',
  );

  const compLegacyReceipt = await current.buildSkillIndex(compInput, { home: compGbrainHost, now, env: {} });
  assert.equal(compLegacyReceipt.ranker.version, 3);
  assert.equal(compLegacyReceipt.catalog.composes, undefined);
  // Linked gskills host reading GBrain-owned v3 index: serves uncomposed block cleanly, zero stale.stamp mutation.
  const linkedOnGbrain = (await core.resolveSkills(compQuery, { runtime: forStandaloneHost(compGbrainHost), catalogs: ['comp-parity'], offline: false, now, env: {} })).output;
  assert.equal(linkedOnGbrain.no_skill, false);
  assert.equal(linkedOnGbrain.suggestions[0].id, 'parent-spec-sheet');
  assert.equal(existsSync(join(compGbrainHost, 'skill-index', 'comp-parity', 'stale.stamp')), false);
  // Owning gbrain host reading GBrain-owned v3 index: marks index_stale + writes stale.stamp + composes_missing.
  const coreOnGbrain = (await core.resolveSkills(compQuery, { runtime: forGbrainHost(compGbrainHost), catalogs: ['comp-parity'], offline: false, now, env: {} })).output;
  assert.equal(coreOnGbrain.no_skill, false);
  assert.equal(coreOnGbrain.suggestions[0].id, 'parent-spec-sheet');
  assert.equal(coreOnGbrain.meta.index_stale, true);
  assert.ok(coreOnGbrain.compose?.diagnostics.some(d => d.code === 'composes_missing' && d.fix?.includes('skills index build')));
  assert.equal(existsSync(join(compGbrainHost, 'skill-index', 'comp-parity', 'stale.stamp')), true);

  console.log('Ranker v4 dual-read (v3|v4), v3-on-v4 rejection, v2 rejection, deterministic v4 golden vectors, and composable parity passed.');
} finally { rmSync(root, { recursive: true, force: true }); }
