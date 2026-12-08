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
  const hosts = ['original', 'core', 'legacy'].map(name => join(root, name));
  const forCore = home => ({ ...runtime(home), hostId: 'gbrain', hostVersion: current.GBRAIN_VERSION, hostCommit: pins[0], rebuildCommandPrefix: ['gbrain'] });
  const a = await current.buildSkillIndex(input, { home: hosts[0], now, env: {} });
  const b = await core.buildSkillIndex(input, { runtime: forCore(hosts[1]), now, env: {} });
  assert.equal(a.ranker.version, 3);
  const artifact = (home, name) => readFileSync(join(home, 'skill-index', input.catalog, name));
  for (const file of ['index.bin', 'source.json', 'picker.json']) assert.deepEqual(artifact(hosts[1], file), artifact(hosts[0], file));
  const diskReceipt = home => {
    const raw = artifact(home, 'receipt.json').toString();
    return raw.replace(/("ms": )\d+/, '$10');
  };
  assert.equal(diskReceipt(hosts[0]), diskReceipt(hosts[1]));
  assert.deepEqual({ ...a, build: { ...a.build, ms: 0 } }, { ...b, build: { ...b.build, ms: 0 } });
  for (const message of ['/catalog list books', 'measure the shelf', 'unrelated greeting']) {
    const query = { message, session_id: 'reader' };
    const opts = { now, offline: true, env: {}, catalogs: [input.catalog] };
    const expected = (await current.resolveSkills(query, { ...opts, home: hosts[0] })).output;
    expected.meta.timing_ms = 0;
    if (message.startsWith('/')) assert.equal(expected.suggestions[0].id, 'catalog');
    for (const out of [
      (await core.resolveSkills(query, { ...opts, runtime: forCore(hosts[0]) })).output,
      (await current.resolveSkills(query, { ...opts, home: hosts[1] })).output,
    ]) {
      out.meta.timing_ms = 0;
      assert.deepEqual(out, expected);
    }
  }
  const old = await legacy.buildSkillIndex(input, { home: hosts[2], now, env: {} });
  assert.equal(old.ranker.version, 2);
  const before = artifact(hosts[2], 'index.bin');
  await assert.rejects(core.resolveSkills({ message: 'catalog' }, { runtime: forCore(hosts[2]), catalogs: ['books'] }), e => {
    assert.equal(e.code, 'skill_index_incompatible');
    assert.deepEqual(e.fix.argv, old.build.rebuild_argv);
    return true;
  });
  assert.deepEqual(before, artifact(hosts[2], 'index.bin'));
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

  // Mixed-version composable skill parity:
  // (a) pinned GBrain 70d7b1f6 reads a core-built composable index cleanly;
  // (b) new core reads a legacy GBrain-built index of composable SKILL.md files
  //     without blanking the turn (serves uncomposed block, sets index_stale + stale.stamp + composes_missing).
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
  const compCoreReceipt = await core.buildSkillIndex(compInput, { runtime: forCore(compCoreHost), now, env: {} });
  assert.equal(compCoreReceipt.catalog.composes, 1);
  const compQuery = { message: 'generate spec sheet', harness: 'codex' };
  const coreOnCore = (await core.resolveSkills(compQuery, { runtime: forCore(compCoreHost), catalogs: ['comp-parity'], offline: true, now, env: {} })).output;
  assert.equal(coreOnCore.suggestions[0].id, 'parent-spec-sheet');
  assert.equal(coreOnCore.suggestions[1].id, 'base-drafting-rules');
  assert.equal(coreOnCore.suggestions[1].match_strength, 'composed');
  // Pinned GBrain 70d7b1f6 reads core-built composable index without throwing:
  const gbrainOnCore = (await current.resolveSkills(compQuery, { home: compCoreHost, catalogs: ['comp-parity'], offline: true, now, env: {} })).output;
  assert.equal(gbrainOnCore.suggestions[0].id, 'parent-spec-sheet');
  assert.ok(gbrainOnCore.block.includes('parent-spec-sheet'));

  // Pinned GBrain 70d7b1f6 builds an index from composable SKILL.md files (lacks receipt.catalog.composes):
  const compLegacyReceipt = await current.buildSkillIndex(compInput, { home: compGbrainHost, now, env: {} });
  assert.equal(compLegacyReceipt.catalog.composes, undefined);
  // New core serves uncomposed block without blanking as no_match, marks index_stale + composes_missing:
  const coreOnGbrain = (await core.resolveSkills(compQuery, { runtime: forCore(compGbrainHost), catalogs: ['comp-parity'], offline: false, now, env: {} })).output;
  assert.equal(coreOnGbrain.no_skill, false);
  assert.equal(coreOnGbrain.suggestions[0].id, 'parent-spec-sheet');
  assert.equal(coreOnGbrain.meta.index_stale, true);
  assert.ok(coreOnGbrain.compose?.diagnostics.some(d => d.code === 'composes_missing' && d.fix?.includes('skills index build')));
  assert.equal(existsSync(join(compGbrainHost, 'skill-index', 'comp-parity', 'stale.stamp')), true);

  console.log('Two-way ranker v3 + mixed-version composable parity passed; v2 retained its rebuild command.');
} finally { rmSync(root, { recursive: true, force: true }); }
