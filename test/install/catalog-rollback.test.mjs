import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { buildSkillIndex, IndexReader, removeSkillIndex, resolveSkills } from '../../lib/core/resolver.js';
import { bundledContentHash, bundledStaleness, readReceipt } from '../../packages/core/src/resolver/catalog-files.ts';
import { releaseLease, tryAcquireLease } from '../../packages/core/src/resolver/lock.ts';
import { catalogFile, validCatalogName } from '../../packages/core/src/resolver/paths.ts';
import { encodeVectors } from '../../packages/core/src/resolver/vectors.ts';
import { acquireCatalogLeaseSync, backupCatalogDir, catalogDigest, holdsCatalogLease, isCatalogDirPath, probeCatalogLease, releaseCatalogLease, snapshotCatalogAfter } from '../../lib/install/catalog-rollback.mjs';
import { restamp } from '../../lib/install/guard.mjs';
import { Journal, ROLLBACK_PHASES, rollback } from '../../lib/install/journal.mjs';
import { gskillsPaths, pathDigest, readJson, writeJson } from '../../lib/install/util.mjs';
import { gskills, install, isolatedPath, makeEnv, makeFakeGbrainShim, REPO, shimBin, testDir } from './helpers.mjs';
setDefaultTimeout(120_000);
const makeRuntime = (stateRoot) => ({ hostId: 'gskills', hostVersion: '1.0.3', rebuildCommandPrefix: ['gskills'], allowedRebuildPrefixes: ['gskills'], paths: { stateRoot, configFile: path.join(stateRoot, 'config.json') } });
const catchErr = (fn) => { try { fn(); return null; } catch (e) { return e; } };
function writeSkill(dir, name, desc, body = 'Do the thing.') {
  const d = path.join(dir, name); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'SKILL.md'), '---\nname: ' + name + '\ndescription: ' + desc + '\n---\n\n' + body + '\n');
}
function makeJournalPaths(root) {
  const gs = path.join(root, '.gskills'); fs.mkdirSync(gs, { recursive: true });
  return { home: root, gskills: gs, app: path.join(gs, 'app'), state: path.join(gs, 'state.json'), journal: path.join(gs, 'install-journal.json'), journalDir: path.join(gs, 'journal'), bunBin: path.join(root, '.bun', 'bin') };
}
describe('cross-boundary contract with packages/core/src/resolver/{lock,paths,catalog-files,build}.ts', () => {
  test('isCatalogDirPath matches paths.ts validCatalogName and 11-file catalogFile union', () => {
    const root = testDir('cat-contract-paths');
    for (const name of ['codex-user', 'claude-code-plugins', 'a', 'z9_test-1', 'sessions', 'logs', 'BadUpper', '-bad', 'has.dot', '']) expect(isCatalogDirPath(path.join(root, 'skill-index', name))).toBe(validCatalogName(name));
    expect(isCatalogDirPath(path.join(root, 'not-skill-index', 'codex-user'))).toBe(false);
    const pathsSrc = fs.readFileSync(path.join(REPO, 'packages/core/src/resolver/paths.ts'), 'utf8');
    const coreFiles = [...pathsSrc.match(/file:\s*([^)]+)\)/)[1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort();
    expect(coreFiles).toEqual(['build.log', 'fingerprint.json', 'index.bin', 'lock', 'picker.json', 'receipt.json', 'skills-applicability.json', 'source.json', 'stale.stamp', 'stat-check', 'vectors.bin']);
    for (const f of coreFiles) expect(path.basename(catalogFile(root, 'codex-user', f))).toBe(f);
  });
  test('O_EXCL lease interop with lock.ts, BUILD_LEASE_MS, UNPARSABLE_GRACE_MS, and token re-check', () => {
    const root = testDir('cat-contract-lock'), catDir = path.join(root, 'skill-index', 'codex-user');
    fs.mkdirSync(catDir, { recursive: true });
    const lockPath = catalogFile(root, 'codex-user', 'lock');
    const buildLeaseMs = Number(fs.readFileSync(path.join(REPO, 'packages/core/src/resolver/build.ts'), 'utf8').match(/const BUILD_LEASE_MS = ([\d_]+)/)[1].replace(/_/g, ''));
    const unparsableGraceMs = Number(fs.readFileSync(path.join(REPO, 'packages/core/src/resolver/lock.ts'), 'utf8').match(/const UNPARSABLE_GRACE_MS = ([\d_]+)/)[1].replace(/_/g, ''));
    let tNow = 1_000_000;
    const rbLease = acquireCatalogLeaseSync(catDir, { now: () => tNow, waitMs: 5, sleepSync: () => { tNow += 10; } });
    expect(rbLease.record.expires_ms - rbLease.record.acquired_ms).toBe(buildLeaseMs);
    expect(holdsCatalogLease(rbLease, { now: () => tNow + buildLeaseMs + 1 })).toBe(false);
    expect('held' in tryAcquireLease(lockPath, { purpose: 'build', leaseMs: buildLeaseMs, now: () => tNow })).toBe(true);
    // Token re-check: replacing lock prevents stale releaseCatalogLease from unlinking successor
    fs.writeFileSync(lockPath, JSON.stringify({ v: 1, token: 'successor-token', host: 'h', pid: 99, purpose: 'build', generation: 2, acquired_ms: tNow, expires_ms: tNow + buildLeaseMs }));
    expect(holdsCatalogLease(rbLease)).toBe(false);
    expect(releaseCatalogLease(rbLease)).toBe(false);
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token).toBe('successor-token');
    fs.unlinkSync(lockPath);
    // lock.ts live lease blocks acquireCatalogLeaseSync (GSKILLS_ROLLBACK_BUSY) until expiry
    expect('token' in tryAcquireLease(lockPath, { purpose: 'build', leaseMs: 500, now: () => tNow })).toBe(true);
    const busy = catchErr(() => acquireCatalogLeaseSync(catDir, { now: () => tNow, waitMs: 30, pollMs: 10, sleepSync: (ms) => { tNow += ms; } }));
    expect(busy).toMatchObject({ code: 'GSKILLS_ROLLBACK_BUSY', retries: 3 });
    tNow += 600;
    const reclaimed = acquireCatalogLeaseSync(catDir, { now: () => tNow, waitMs: 10, sleepSync: () => { tNow += 20; } });
    expect(holdsCatalogLease(reclaimed)).toBe(true);
    expect(releaseCatalogLease(reclaimed)).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
    // Unparsable grace boundary matches UNPARSABLE_GRACE_MS in both lock.ts and catalog-rollback.mjs
    fs.writeFileSync(lockPath, '{truncated');
    const mtimeMs = fs.statSync(lockPath).mtimeMs, atBoundary = mtimeMs + unparsableGraceMs - 1;
    expect(probeCatalogLease(catDir, { now: () => atBoundary }).held).toBe(true);
    expect('held' in tryAcquireLease(lockPath, { purpose: 'build', leaseMs: 500, now: () => atBoundary })).toBe(true);
    let clk = atBoundary - 5;
    expect(catchErr(() => acquireCatalogLeaseSync(catDir, { now: () => clk, waitMs: 2, pollMs: 1, sleepSync: (ms) => { clk += ms; } }))?.code).toBe('GSKILLS_ROLLBACK_BUSY');
    const pastGrace = mtimeMs + unparsableGraceMs + 1;
    expect(probeCatalogLease(catDir, { now: () => pastGrace }).held).toBe(false);
    expect(releaseCatalogLease(acquireCatalogLeaseSync(catDir, { now: () => pastGrace, waitMs: 10, sleepSync: () => {} }))).toBe(true);
    expect(releaseLease(tryAcquireLease(lockPath, { purpose: 'build', leaseMs: 1000 }))).toBe(true);
  });
  test('bundledStaleness receipt backfill under lock.ts allows rollback without --force', async () => {
    const root = testDir('cat-contract-bundled'), paths = makeJournalPaths(root), rt = makeRuntime(paths.gskills);
    const catDir = path.join(paths.gskills, 'skill-index', 'bundled-cat');
    const skills = [{ id: 'b-one', name: 'b-one', description: 'Bundled skill one', triggers: ['bundled one'], routing: [], body: 'Body one' }];
    const adapters = { bundledSource: async () => ({ kind: 'bundled', skills, skipped: [] }) };
    const j = Journal.open(paths); j.touch(catDir);
    await buildSkillIndex({ catalog: 'bundled-cat', bundled: true }, { runtime: rt, adapters });
    const rPath = path.join(catDir, 'receipt.json'), rDoc = readJson(rPath);
    delete rDoc.bundled_content_hash; writeJson(rPath, rDoc);
    j.finish();
    const hash = bundledContentHash(skills);
    expect(bundledStaleness(paths.gskills, 'bundled-cat', readJson(rPath), '1.0.3', hash)).toBeNull();
    expect(readJson(rPath).bundled_content_hash).toBe(hash);
    expect(catalogDigest(catDir)).not.toBe(readJson(paths.journal).touched[0].after);
    expect(() => rollback(paths, { dryRun: true })).not.toThrow();
    rollback(paths);
    expect(fs.existsSync(catDir)).toBe(false);
  });
});
describe('ordinary prompts, markers, verified source-kind rebuilds, and fail-closed guards', () => {
  test('real standalone install + resolveSkills turn (stat-check) -> rollback --dry-run and rollback succeed without --force', async () => {
    const root = testDir('cat-real-turn');
    const fakeCodex = shimBin(root, { codex: 'echo "codex 0.172.0"' }), fakeGb = makeFakeGbrainShim(root);
    const env = makeEnv(root, { PATH: isolatedPath([fakeCodex, fakeGb]) }), paths = gskillsPaths(env);
    const ins = install(REPO, ['--yes', '--standalone', '--harness', 'codex'], env);
    expect(ins.status, ins.out).toBe(0);
    const catDir = path.join(paths.gskills, 'skill-index', 'codex-user');
    expect(fs.existsSync(path.join(catDir, 'receipt.json'))).toBe(true);
    expect(fs.existsSync(path.join(catDir, 'stat-check'))).toBe(false);
    await resolveSkills({ message: 'help with alpha skill', session_id: 's1', harness: 'codex' }, { runtime: makeRuntime(paths.gskills), env });
    expect(fs.existsSync(path.join(catDir, 'stat-check'))).toBe(true);
    for (const [f, body] of [['stale.stamp', '{"reason":"source_changed"}\n'], ['build.log', '{"code":"ok"}\n'], ['.build.log.tmp-0123456789ab', 'tmp'], ['.stat-check.tmp-abcdef012345', 'tmp'], ['lock.0123456789ab', 'tmp']]) {
      fs.writeFileSync(path.join(catDir, f), body);
    }
    expect(gskills(['rollback', '--dry-run'], env).status).toBe(0);
    expect(fs.existsSync(catDir)).toBe(true);
    const rb = gskills(['rollback'], env);
    expect(rb.status, rb.out).toBe(0);
    expect(fs.existsSync(catDir)).toBe(false);
  });
  test('verified rebuilds across dir, claude_plugins, json (+ vectors.bin) succeed without --force; tampered source.json / user edits / symlinks fail closed', async () => {
    const root = testDir('cat-source-kinds'), paths = makeJournalPaths(root), rt = makeRuntime(paths.gskills);
    const skillDir = path.join(root, 'skills-dir'), dirCat = path.join(paths.gskills, 'skill-index', 'codex-user');
    writeSkill(skillDir, 'alpha', 'Alpha v1');
    const v1Rec = await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    const v1IndexSha = pathDigest(path.join(dirCat, 'index.bin'));
    const j = Journal.open(paths); j.touch(dirCat);
    writeSkill(skillDir, 'beta', 'Beta v2');
    await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    j.finish();
    writeSkill(skillDir, 'gamma', 'Gamma v3');
    const v3Rec = await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    expect(v3Rec.build.generation).toBeGreaterThan(v1Rec.build.generation);
    for (const [label, mutate, undo] of [
      ['malformed-temp', () => fs.writeFileSync(path.join(dirCat, '.build.log.tmp-bad'), 'x'), () => fs.rmSync(path.join(dirCat, '.build.log.tmp-bad'))],
      ['index-temp', () => fs.writeFileSync(path.join(dirCat, '.index.bin.tmp-0123456789ab'), 'x'), () => fs.rmSync(path.join(dirCat, '.index.bin.tmp-0123456789ab'))],
      ['symlink-stat-check', () => fs.symlinkSync('/etc/hosts', path.join(dirCat, 'stat-check')), () => fs.unlinkSync(path.join(dirCat, 'stat-check'))],
      ['user-file', () => fs.writeFileSync(path.join(dirCat, 'notes.txt'), 'keep'), () => fs.rmSync(path.join(dirCat, 'notes.txt'))],
      ['source-json-on-dir', () => fs.writeFileSync(path.join(dirCat, 'source.json'), '[]'), () => fs.rmSync(path.join(dirCat, 'source.json'))],
      ['orphan-vectors', () => fs.writeFileSync(path.join(dirCat, 'vectors.bin'), 'junk'), () => fs.rmSync(path.join(dirCat, 'vectors.bin'))],
      ['user-subdir', () => fs.mkdirSync(path.join(dirCat, 'extra')), () => fs.rmdirSync(path.join(dirCat, 'extra'))],
    ]) {
      mutate();
      expect(catchErr(() => rollback(paths, { dryRun: true }))?.code, label).toBe('GSKILLS_ROLLBACK_BLOCKED');
      undo();
    }
    expect(() => rollback(paths, { dryRun: true })).not.toThrow();
    rollback(paths);
    expect(pathDigest(path.join(dirCat, 'index.bin'))).toBe(v1IndexSha);
    expect(readJson(path.join(dirCat, 'receipt.json')).catalog.skill_count).toBe(1);
    // json catalog: rebuild from identical source.json + GSV1 vectors succeeds; 1-byte source.json tamper (even rebuilt) fails closed
    const rootJ = testDir('cat-json-kind'), pJ = makeJournalPaths(rootJ), rtJ = makeRuntime(pJ.gskills);
    const jsonCat = path.join(pJ.gskills, 'skill-index', 'openclaw-user'), srcJsonFile = path.join(rootJ, 'input.json');
    fs.writeFileSync(srcJsonFile, JSON.stringify({ skills: [{ id: 's1', name: 's1', description: 'Skill one', triggers: ['one'], body: 'One body' }] }));
    const jJ = Journal.open(pJ); jJ.touch(jsonCat);
    await buildSkillIndex({ catalog: 'openclaw-user', fromJson: srcJsonFile }, { runtime: rtJ });
    jJ.finish();
    const origSourceBytes = fs.readFileSync(path.join(jsonCat, 'source.json'));
    const rebuilt = await buildSkillIndex({ catalog: 'openclaw-user', fromJson: path.join(jsonCat, 'source.json') }, { runtime: rtJ });
    const vecBytes = encodeVectors(rebuilt.catalog.catalog_hash, 'openai:text-embedding-3-small', 2, ['s1'], [new Float32Array([1, 0])]);
    fs.writeFileSync(path.join(jsonCat, 'vectors.bin'), vecBytes);
    writeJson(path.join(jsonCat, 'receipt.json'), { ...readJson(path.join(jsonCat, 'receipt.json')), vectors: { model: 'openai:text-embedding-3-small', dims: 2, count: 1 } });
    expect(() => rollback(pJ, { dryRun: true })).not.toThrow();
    fs.writeFileSync(path.join(jsonCat, 'vectors.bin'), Buffer.from('BAD!1234'));
    expect(catchErr(() => rollback(pJ, { dryRun: true }))?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    fs.writeFileSync(path.join(jsonCat, 'vectors.bin'), vecBytes);
    fs.writeFileSync(path.join(jsonCat, 'fingerprint.json'), '{"fingerprint":{"dirs":[],"files":[]},"routing":null}');
    expect(catchErr(() => rollback(pJ, { dryRun: true }))?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    fs.rmSync(path.join(jsonCat, 'fingerprint.json'));
    const tamperedFile = path.join(rootJ, 'tampered.json');
    fs.writeFileSync(tamperedFile, JSON.stringify({ skills: [{ id: 's1', name: 's1', description: 'Skill ONE', triggers: ['one'], body: 'One body' }] }));
    await buildSkillIndex({ catalog: 'openclaw-user', fromJson: tamperedFile }, { runtime: rtJ });
    expect(catchErr(() => rollback(pJ, { dryRun: true }))?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    fs.writeFileSync(path.join(jsonCat, 'source.json'), origSourceBytes);
    await buildSkillIndex({ catalog: 'openclaw-user', fromJson: path.join(jsonCat, 'source.json') }, { runtime: rtJ });
    rollback(pJ);
    expect(fs.existsSync(jsonCat)).toBe(false);
    // claude_plugins verified rebuild + source_identity drift rejection
    const rootC = testDir('cat-claude-plugins'), pC = makeJournalPaths(rootC), rtC = makeRuntime(pC.gskills);
    const claudeDir = path.join(rootC, '.claude'), pluginInstall = path.join(rootC, 'plugin-gsk');
    writeSkill(path.join(pluginInstall, 'skills'), 'p-one', 'Plugin skill one');
    writeJson(path.join(claudeDir, 'plugins', 'installed_plugins.json'), { version: 2, plugins: { 'gsk@local': [{ scope: 'user', installPath: pluginInstall }] } });
    writeJson(path.join(claudeDir, 'settings.json'), { enabledPlugins: { 'gsk@local': true } });
    const cpCat = path.join(pC.gskills, 'skill-index', 'claude-code-plugins');
    const jC = Journal.open(pC); jC.touch(cpCat);
    await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: claudeDir, harness: 'claude-code' }, { runtime: rtC });
    jC.finish();
    writeSkill(path.join(pluginInstall, 'skills'), 'p-two', 'Plugin skill two');
    await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: claudeDir, harness: 'claude-code' }, { runtime: rtC });
    expect(() => rollback(pC, { dryRun: true })).not.toThrow();
    const otherClaude = path.join(rootC, '.claude-other');
    fs.mkdirSync(path.join(otherClaude, 'plugins'), { recursive: true });
    await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: otherClaude, harness: 'claude-code' }, { runtime: rtC });
    expect(catchErr(() => rollback(pC, { dryRun: true }))?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
  });
});
describe('missing backups omit --force, O_EXCL contention, P3 TOCTOU, removeSkillIndex race, and atomic restore', () => {
  test('missing backups fail closed WITHOUT suggesting --force even when live catalog is modified or --force is passed', async () => {
    const root = testDir('cat-missing-backup'), paths = makeJournalPaths(root), rt = makeRuntime(paths.gskills);
    const skillDir = path.join(root, 'skills'), catDir = path.join(paths.gskills, 'skill-index', 'codex-user');
    writeSkill(skillDir, 'alpha', 'Alpha');
    await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    const j = Journal.open(paths); j.touch(catDir); j.finish();
    const backupDir = readJson(paths.journal).touched[0].backup;
    fs.rmSync(backupDir, { recursive: true, force: true });
    fs.writeFileSync(path.join(catDir, 'user-edit.txt'), 'mine');
    for (const opts of [{}, { dryRun: true }, { force: true }]) {
      const err = catchErr(() => rollback(paths, opts));
      expect(err?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
      expect(err.message).toContain(catDir);
      expect((err.message ?? '') + (err.fix ?? '') + (err.recovery ?? '')).not.toContain('--force');
    }
    const dummy = path.join(root, 'dummy-backup'); fs.mkdirSync(dummy, { recursive: true }); fs.symlinkSync(dummy, backupDir);
    const symErr = catchErr(() => rollback(paths, { force: true }));
    expect(symErr?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(symErr.fix ?? '').not.toContain('--force');
    expect(fs.readFileSync(path.join(catDir, 'user-edit.txt'), 'utf8')).toBe('mine');
  });
  test('pre-P1 and mid-P3 O_EXCL contention (GSKILLS_ROLLBACK_BUSY), post-lease P3 TOCTOU re-validation, and removeSkillIndex races', async () => {
    const root = testDir('cat-races'), paths = makeJournalPaths(root), rt = makeRuntime(paths.gskills);
    const skillDir = path.join(root, 'skills'), catDir = path.join(paths.gskills, 'skill-index', 'codex-user'), lockPath = path.join(catDir, 'lock');
    writeSkill(skillDir, 'alpha', 'Alpha v1');
    await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    const j = Journal.open(paths); j.touch(catDir);
    writeSkill(skillDir, 'beta', 'Beta v2');
    await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    j.finish();
    // Pre-P1 held lease -> GSKILLS_ROLLBACK_BUSY (side: none, journal untouched)
    const held = tryAcquireLease(lockPath, { purpose: 'build', leaseMs: 60_000 });
    let clk = Date.now();
    const preBusy = catchErr(() => rollback(paths, { catalogOpts: { waitMs: 30, pollMs: 10, now: () => clk, sleepSync: (ms) => { clk += ms; } } }));
    expect(preBusy).toMatchObject({ code: 'GSKILLS_ROLLBACK_BUSY', side: 'none', retries: 3 });
    expect(readJson(paths.journal).status).toBe('complete');
    // Transient lease released during bounded wait -> dryRun succeeds
    let ticks = 0;
    expect(() => rollback(paths, { dryRun: true, catalogOpts: { waitMs: 200, pollMs: 10, sleepSync: () => { if (++ticks === 2) releaseLease(held); } } })).not.toThrow();
    expect(ticks).toBe(2);
    // Mid-P3 contention (builder grabs lock during P2) -> side: partial, no --resume
    let p2Lease = null;
    const midBusy = catchErr(() => rollback(paths, {
      onPhase: (p) => { if (p === ROLLBACK_PHASES.P2_HOST_OPS) p2Lease = tryAcquireLease(lockPath, { purpose: 'build', leaseMs: 60_000 }); },
      catalogOpts: { waitMs: 25, pollMs: 10, now: () => clk, sleepSync: (ms) => { clk += ms; } },
    }));
    expect(midBusy).toMatchObject({ code: 'GSKILLS_ROLLBACK_BUSY', side: 'partial', retries: 3 });
    expect(midBusy.recovery).toContain('do not run install.mjs --resume');
    expect(midBusy.context.rollback_phase).toBe(ROLLBACK_PHASES.P3_CATALOG_AND_TOUCHED);
    releaseLease(p2Lease);
    // Post-lease P3 TOCTOU: edit lands in P2 after P0 passed -> caught under held lease, lock released, edit kept
    const userNote = path.join(catDir, 'user-note.txt');
    const toctouErr = catchErr(() => rollback(paths, { onPhase: (p) => { if (p === ROLLBACK_PHASES.P2_HOST_OPS) fs.writeFileSync(userNote, 'between-p0-p3'); }, catalogOpts: { waitMs: 50 } }));
    expect(toctouErr).toMatchObject({ code: 'GSKILLS_ROLLBACK_BLOCKED', side: 'partial' });
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.readFileSync(userNote, 'utf8')).toBe('between-p0-p3');
    fs.rmSync(userNote);
    // P0-to-P3 removeSkillIndex race (catalog disappears during P2 before P3 acquires lease) -> GSKILLS_ROLLBACK_BUSY
    const p2RmErr = catchErr(() => rollback(paths, {
      onPhase: (p) => { if (p === ROLLBACK_PHASES.P2_HOST_OPS) { const tr = path.join(path.dirname(catDir), '.rm-p2'); fs.renameSync(catDir, tr); fs.rmSync(tr, { recursive: true, force: true }); } },
    }));
    expect(p2RmErr).toMatchObject({ code: 'GSKILLS_ROLLBACK_BUSY', side: 'partial' });
    await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    // Mid-restore removeSkillIndex race (catalog renamed away before receipt.json) -> detected via pinned dirId -> GSKILLS_ROLLBACK_BUSY
    const rmRaceErr = catchErr(() => rollback(paths, {
      catalogOpts: { onBeforeRestoreFile: ({ rel }) => { if (rel === 'receipt.json') { const tr = path.join(path.dirname(catDir), '.rm-mid'); fs.renameSync(catDir, tr); fs.rmSync(tr, { recursive: true, force: true }); } } },
    }));
    expect(rmRaceErr).toMatchObject({ code: 'GSKILLS_ROLLBACK_BUSY', side: 'partial' });
    // Also exercise real removeSkillIndex on rebuilt catalog, then resume interrupted P3 restore cleanly
    await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    await removeSkillIndex('codex-user', { runtime: rt });
    const res = rollback(paths);
    expect(res.restored).toContain(catDir);
    expect(readJson(path.join(catDir, 'receipt.json')).catalog.skill_count).toBe(1);
    expect(fs.existsSync(lockPath)).toBe(false);
  });
  test('inode-pinned per-file atomic restore writes receipt.json LAST, keeps mid-restore hook-lane readers safe, and catches swapped/mutated backup files', async () => {
    const root = testDir('cat-atomic-restore'), paths = makeJournalPaths(root), rt = makeRuntime(paths.gskills);
    const skillDir = path.join(root, 'skills'), catDir = path.join(paths.gskills, 'skill-index', 'codex-user');
    writeSkill(skillDir, 'alpha', 'Alpha deploy tool');
    await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    const j = Journal.open(paths); j.touch(catDir);
    writeSkill(skillDir, 'beta', 'Beta billing tool');
    await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    j.finish();
    fs.writeFileSync(path.join(catDir, 'stat-check'), '{"verdict":"fresh","cursor":0}');
    // 1. Rename-swapping backup inode mid-restore is caught by dev/ino pin
    const swapErr = catchErr(() => rollback(paths, {
      catalogOpts: { onBeforeRestoreFile: ({ rel, srcPath }) => { if (rel === 'index.bin') { const tmp = srcPath + '.sw'; fs.writeFileSync(tmp, fs.readFileSync(srcPath)); fs.renameSync(tmp, srcPath); } } },
    }));
    expect(swapErr?.code).toBe('GSKILLS_ROLLBACK_BUSY');
    expect(fs.existsSync(path.join(catDir, 'lock'))).toBe(false);
    // 2. In-place backup mutation (same dev/ino!) is caught by streamed SHA-256 verification before rename
    const savedBkIdx = fs.readFileSync(path.join(readJson(paths.journal).touched[0].backup, 'index.bin'));
    const mutErr = catchErr(() => rollback(paths, {
      catalogOpts: { onBeforeRestoreFile: ({ rel, srcPath }) => { if (rel === 'index.bin') fs.writeFileSync(srcPath, Buffer.from('corrupted-in-place')); } },
    }));
    expect(mutErr?.code).toBe('GSKILLS_ROLLBACK_BUSY');
    fs.writeFileSync(path.join(readJson(paths.journal).touched[0].backup, 'index.bin'), savedBkIdx);
    // 3. Resume writes receipt.json strictly LAST; mid-restore hook-lane reader (IndexReader.open + readReceipt) sees valid non-torn files
    const order = [];
    let sawMidRestore = false;
    rollback(paths, {
      catalogOpts: {
        onBeforeRestoreFile: ({ rel }) => {
          order.push(rel);
          if (rel === 'receipt.json') {
            const ix = IndexReader.open(path.join(catDir, 'index.bin'), '', ['gskills'], undefined, 'codex-user');
            expect(ix.header.n_skills).toBe(1);
            ix.close();
            expect(readReceipt(paths.gskills, 'codex-user')?.catalog.skill_count).toBe(2);
            sawMidRestore = true;
          }
        },
      },
    });
    expect(sawMidRestore).toBe(true);
    expect(order.at(-1)).toBe('receipt.json');
    expect(order).not.toContain('lock');
    expect(order).not.toContain('stat-check');
    expect(fs.existsSync(path.join(catDir, 'stat-check'))).toBe(false);
    expect(fs.existsSync(path.join(catDir, 'lock'))).toBe(false);
    const turn = await resolveSkills({ message: 'alpha deploy tool', session_id: 'post-rb', harness: 'codex' }, { runtime: rt });
    expect(turn.error).toBeUndefined();
    expect(readJson(path.join(catDir, 'receipt.json')).catalog.skill_count).toBe(1);
  });
});
describe('v1.0.2 legacy backup/digest compatibility and unified catalogDigest restamp', () => {
  test('v1.0.2 journal with stale lock/stat-check in backup rolls back cleanly without --force; legacy json rebuild fails closed', async () => {
    const root = testDir('cat-v102-compat'), paths = makeJournalPaths(root), rt = makeRuntime(paths.gskills);
    const skillDir = path.join(root, 'skills'), catDir = path.join(paths.gskills, 'skill-index', 'codex-user');
    writeSkill(skillDir, 'alpha', 'Alpha v1');
    await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    const backupDir = path.join(paths.journalDir, 'v102', 'backup', '0');
    fs.mkdirSync(backupDir, { recursive: true }); fs.cpSync(catDir, backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'lock'), JSON.stringify({ v: 1, token: 'stale', expires_ms: 1 }));
    fs.writeFileSync(path.join(backupDir, 'stat-check'), '{"verdict":"fresh","cursor":0}');
    writeSkill(skillDir, 'beta', 'Beta v2');
    await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    const v102After = pathDigest(catDir);
    expect(v102After).toBe(catalogDigest(catDir));
    writeJson(paths.journal, { schema_version: 1, id: 'v102', status: 'complete', steps: [], touched: [{ path: catDir, existed: true, backup: backupDir, after: v102After }] });
    fs.writeFileSync(path.join(catDir, 'stat-check'), '{"verdict":"fresh","cursor":0}');
    writeSkill(skillDir, 'gamma', 'Gamma v3');
    await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    rollback(paths);
    expect(readJson(path.join(catDir, 'receipt.json')).catalog.skill_count).toBe(1);
    expect(fs.existsSync(path.join(catDir, 'lock'))).toBe(false);
    expect(fs.existsSync(path.join(catDir, 'stat-check'))).toBe(false);
    const rootJ = testDir('cat-v102-json'), pJ = makeJournalPaths(rootJ), rtJ = makeRuntime(pJ.gskills);
    const jsonCat = path.join(pJ.gskills, 'skill-index', 'openclaw-user'), srcF = path.join(rootJ, 's.json');
    fs.writeFileSync(srcF, JSON.stringify({ skills: [{ id: 'j1', name: 'j1', description: 'J1', triggers: ['j1'], body: 'J1' }] }));
    await buildSkillIndex({ catalog: 'openclaw-user', fromJson: srcF }, { runtime: rtJ });
    fs.writeFileSync(path.join(jsonCat, 'stat-check'), '{"verdict":"fresh","cursor":0}');
    // Legacy v1.0.2 json catalog whose t.after hashed stat-check must pass BOTH P0 and P3 under held O_EXCL lock!
    writeJson(pJ.journal, { schema_version: 1, id: 'v102-json', status: 'complete', steps: [], touched: [{ path: jsonCat, existed: false, after: pathDigest(jsonCat) }] });
    await buildSkillIndex({ catalog: 'openclaw-user', fromJson: path.join(jsonCat, 'source.json') }, { runtime: rtJ });
    expect(catchErr(() => rollback(pJ, { dryRun: true }))?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    fs.writeFileSync(path.join(jsonCat, 'stat-check'), '{"verdict":"fresh","cursor":0}');
    writeJson(pJ.journal, { schema_version: 1, id: 'v102-json', status: 'complete', steps: [], touched: [{ path: jsonCat, existed: false, after: pathDigest(jsonCat) }] });
    fs.writeFileSync(path.join(jsonCat, 'lock'), JSON.stringify({ v: 1, token: 'expired', host: 'h', pid: 1, purpose: 'build', acquired_ms: 1, expires_ms: 2 }));
    expect(() => rollback(pJ, { dryRun: true })).not.toThrow();
    rollback(pJ);
    expect(fs.existsSync(jsonCat)).toBe(false);
  });
  test('unified catalogDigest keeps restamp aligned after stat-check and restores deleted stale catalogs under O_EXCL lease', async () => {
    const root = testDir('cat-restamp-unified'), paths = makeJournalPaths(root), rt = makeRuntime(paths.gskills);
    const skillDir = path.join(root, 'skills'), catDir = path.join(paths.gskills, 'skill-index', 'codex-user');
    writeSkill(skillDir, 'alpha', 'Alpha v1');
    const j = Journal.open(paths); j.touch(catDir);
    await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    j.finish();
    fs.writeFileSync(path.join(catDir, 'stat-check'), '{"verdict":"fresh","cursor":0}');
    const pre = catalogDigest(catDir);
    expect(pre).toBe(readJson(paths.journal).touched[0].after);
    writeSkill(skillDir, 'beta', 'Beta v2');
    const rebuilt = await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    expect(restamp(paths, catDir, pre, catalogDigest(catDir))).toBe(true);
    expect(readJson(paths.journal).touched[0]).toMatchObject({ after: catalogDigest(catDir), catalog_meta: { generation: rebuilt.build.generation } });
    const staleDir = path.join(paths.gskills, 'skill-index', 'muse-user');
    await buildSkillIndex({ catalog: 'muse-user', dirs: [skillDir], harness: 'muse' }, { runtime: rt });
    rollback(paths);
    const j2 = Journal.open(paths); j2.touch(staleDir); fs.rmSync(staleDir, { recursive: true, force: true }); j2.finish();
    expect(readJson(paths.journal).touched[0].after).toBeNull();
    let expClk = 1_000_000, expCalls = 0;
    expect(catchErr(() => rollback(paths, { catalogOpts: { leaseMs: 100, now: () => (++expCalls > 3 ? expClk + 500 : expClk) } }))?.code).toBe('GSKILLS_ROLLBACK_BUSY');
    expect(fs.existsSync(path.join(staleDir, 'lock'))).toBe(true);
    expect(readJson(paths.journal).touched[0].catalog_restore_state).toBeUndefined();
    rollback(paths);
    expect(fs.existsSync(path.join(staleDir, 'receipt.json'))).toBe(true);
    expect(fs.existsSync(path.join(staleDir, 'lock'))).toBe(false);
  });
  test('Pass 1 hardening: --force non-dir/dir-receipt recovery, P0 unsafe lock/parent refusal, atomic backup resume, and rebuild/restamp negative guards', async () => {
    const root = testDir('cat-p1-harden'), paths = makeJournalPaths(root), rt = makeRuntime(paths.gskills);
    const skillDir = path.join(root, 'skills'), catDir = path.join(paths.gskills, 'skill-index', 'codex-user');
    writeSkill(skillDir, 'alpha', 'Alpha v1');
    await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    // Atomic backupCatalogDir clears stale uncommitted backup/<N> and skips resolver build temps
    const staleBk = path.join(root, 'stale-bk');
    fs.mkdirSync(staleBk, { recursive: true }); fs.writeFileSync(path.join(staleBk, 'index.bin'), 'stale');
    const bkLock = tryAcquireLease(path.join(catDir, 'lock'), { purpose: 'build', leaseMs: 60_000 });
    const bkBusy = catchErr(() => backupCatalogDir(catDir, staleBk, { waitMs: 5, pollMs: 2, sleepSync: () => {} }));
    expect(bkBusy).toMatchObject({ code: 'GSKILLS_RESOLVER_SETUP_FAILED', side: 'none', retries: 2 }); expect(bkBusy.fix ?? '').not.toContain('rollback');
    expect(catchErr(() => snapshotCatalogAfter(catDir, { waitMs: 5, pollMs: 2, sleepSync: () => {} }))).toMatchObject({ code: 'GSKILLS_RESOLVER_SETUP_FAILED', side: 'none', retries: 2 }); releaseLease(bkLock);
    fs.symlinkSync('/etc/hosts', path.join(catDir, 'bad-link'));
    expect(catchErr(() => backupCatalogDir(catDir, staleBk))).toMatchObject({ code: 'GSKILLS_RESOLVER_SETUP_FAILED', side: 'none', retries: 0 }); fs.unlinkSync(path.join(catDir, 'bad-link'));
    fs.mkdirSync(path.join(catDir, 'stat-check'));
    expect(catchErr(() => backupCatalogDir(catDir, staleBk))).toMatchObject({ code: 'GSKILLS_RESOLVER_SETUP_FAILED', side: 'none', retries: 0 }); fs.rmdirSync(path.join(catDir, 'stat-check'));
    fs.writeFileSync(path.join(catDir, '.index.bin.tmp-0123456789ab'), 'inflight');
    backupCatalogDir(catDir, staleBk); expect(fs.existsSync(path.join(catDir, 'lock'))).toBe(false);
    expect(fs.existsSync(path.join(staleBk, '.index.bin.tmp-0123456789ab'))).toBe(false); expect(fs.existsSync(path.join(staleBk, 'receipt.json'))).toBe(true);
    fs.rmSync(path.join(catDir, '.index.bin.tmp-0123456789ab'));
    const j = Journal.open(paths); j.touch(catDir);
    writeSkill(skillDir, 'beta', 'Beta v2');
    await buildSkillIndex({ catalog: 'codex-user', dirs: [skillDir], harness: 'codex' }, { runtime: rt });
    j.finish();
    const afterDig = catalogDigest(catDir);
    // restamp guards: BUSY and non-absent null refuse without corrupting journal
    expect(restamp(paths, catDir, 'busy', afterDig)).toBe(false); expect(restamp(paths, catDir, afterDig, 'busy')).toBe(false);
    expect(restamp(paths, catDir, afterDig, null)).toBe(false); expect(restamp(paths, catDir, afterDig, 'deadbeef')).toBe(false);
    expect(readJson(paths.journal).touched[0].after).toBe(afterDig);
    const origRec = readJson(path.join(catDir, 'receipt.json')), origIdx = fs.readFileSync(path.join(catDir, 'index.bin')), origPick = fs.readFileSync(path.join(catDir, 'picker.json'));
    writeJson(path.join(catDir, 'receipt.json'), { ...origRec, build: { ...origRec.build, generation: 0 } }); expect(catchErr(() => rollback(paths, { dryRun: true }))?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    writeJson(path.join(catDir, 'receipt.json'), { ...origRec, catalog: { ...origRec.catalog, source: { kind: 'bundled' } } }); expect(catchErr(() => rollback(paths, { dryRun: true }))?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    writeJson(path.join(catDir, 'receipt.json'), origRec); fs.writeFileSync(path.join(catDir, 'index.bin'), Buffer.from('BADMAGIC')); expect(catchErr(() => rollback(paths, { dryRun: true }))?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    fs.writeFileSync(path.join(catDir, 'index.bin'), origIdx); fs.writeFileSync(path.join(catDir, 'picker.json'), '{bad'); expect(catchErr(() => rollback(paths, { dryRun: true }))?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    fs.writeFileSync(path.join(catDir, 'picker.json'), origPick);
    const ph = []; fs.symlinkSync('/etc/hosts', path.join(catDir, 'lock'));
    const symLockErr = catchErr(() => rollback(paths, { force: true, onPhase: (p) => ph.push(p) }));
    expect(symLockErr).toMatchObject({ code: 'GSKILLS_ROLLBACK_BLOCKED', side: 'none' }); expect(symLockErr.fix ?? '').not.toContain('--force'); expect(ph).toEqual([]); fs.unlinkSync(path.join(catDir, 'lock'));
    const realSi = path.join(paths.gskills, 'skill-index'), movedSi = path.join(root, 'moved-si'); fs.renameSync(realSi, movedSi); fs.symlinkSync(movedSi, realSi);
    const parentSymErr = catchErr(() => rollback(paths, { force: true, onPhase: (p) => ph.push(p) }));
    expect(parentSymErr).toMatchObject({ code: 'GSKILLS_ROLLBACK_BLOCKED', side: 'none' }); expect(parentSymErr.fix ?? '').not.toContain('--force'); expect(ph).toEqual([]); fs.unlinkSync(realSi); fs.renameSync(movedSi, realSi);
    // --force recovers when live catalog path was replaced by a symlink or regular file
    fs.rmSync(catDir, { recursive: true, force: true }); fs.symlinkSync('/etc/hosts', catDir); expect(() => rollback(paths, { dryRun: true, force: true })).not.toThrow();
    fs.unlinkSync(catDir); fs.writeFileSync(catDir, 'not-a-dir'); rollback(paths, { force: true }); expect(readJson(path.join(catDir, 'receipt.json')).catalog.skill_count).toBe(1);
    const root2 = testDir('cat-p1-dir-rec'), p2 = makeJournalPaths(root2), cat2 = path.join(p2.gskills, 'skill-index', 'codex-user');
    fs.mkdirSync(cat2, { recursive: true }); fs.writeFileSync(path.join(cat2, 'picker.json'), '[]');
    const j2 = Journal.open(p2); j2.touch(cat2); j2.finish(); expect(readJson(p2.journal).touched[0].catalog_meta).toBeNull();
    fs.writeFileSync(path.join(cat2, '__proto__'), 'user-file'); expect(catchErr(() => rollback(p2, { dryRun: true }))?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    fs.unlinkSync(path.join(cat2, '__proto__')); fs.mkdirSync(path.join(cat2, 'receipt.json')); rollback(p2, { force: true }); expect(fs.existsSync(path.join(cat2, 'receipt.json'))).toBe(false);
    const root3 = testDir('cat-s11-premut'), p3 = makeJournalPaths(root3), rt3 = makeRuntime(p3.gskills), c3 = path.join(p3.gskills, 'skill-index', 'openclaw-user'), s3 = path.join(root3, 's.json');
    fs.writeFileSync(s3, JSON.stringify({ skills: [{ id: 'a', name: 'a', description: 'A', triggers: ['a'], body: 'A' }] }));
    const badSym = path.join(p3.gskills, 'skill-index', 'bad-sym'); fs.mkdirSync(path.dirname(badSym), { recursive: true }); fs.symlinkSync('/etc/hosts', badSym);
    const j3 = Journal.open(p3); expect(catchErr(() => j3.touch(badSym))).toMatchObject({ code: 'GSKILLS_RESOLVER_SETUP_FAILED', retries: 0 }); fs.unlinkSync(badSym);
    j3.touch(c3); await buildSkillIndex({ catalog: 'openclaw-user', fromJson: s3 }, { runtime: rt3 }); j3.stamp(c3, 'stale-after'); expect(readJson(p3.journal).touched[0].after).toBe('busy');
    j3.data.touched[0].after = undefined; j3.finish();
    fs.renameSync(c3, c3 + '.tmp'); fs.symlinkSync('/etc/hosts', c3); expect(catchErr(() => j3.touch(c3))).toMatchObject({ code: 'GSKILLS_RESOLVER_SETUP_FAILED', retries: 0 }); fs.unlinkSync(c3); fs.renameSync(c3 + '.tmp', c3);
    j3.touch(c3); expect(readJson(p3.journal).touched[0].catalog_meta).toBeUndefined(); expect(readJson(p3.journal).touched[0].after).toBeUndefined(); j3.finish();
    const l3f = tryAcquireLease(path.join(c3, 'lock'), { purpose: 'build', leaseMs: 60_000 }); j3.data.touched[0].after = undefined; j3.finish(); releaseLease(l3f);
    expect(readJson(p3.journal)).toMatchObject({ status: 'complete', finished_at: expect.any(String) }); expect(readJson(p3.journal).touched[0].after).toBe('busy'); expect(readJson(p3.journal).touched[0].catalog_meta).toBeUndefined(); j3.data.touched[0].after = undefined; j3.finish();
    let l3 = null;
    expect(catchErr(() => rollback(p3, { onPhase: (p) => { if (p === ROLLBACK_PHASES.P3_CATALOG_AND_TOUCHED) l3 = tryAcquireLease(path.join(c3, 'lock'), { purpose: 'build', leaseMs: 60_000 }); }, catalogOpts: { waitMs: 5, pollMs: 2, sleepSync: () => {} } }))?.code).toBe('GSKILLS_ROLLBACK_BUSY');
    releaseLease(l3);
    expect(readJson(p3.journal).touched[0].catalog_restore_state).toBeUndefined();
    fs.writeFileSync(path.join(c3, 'source.json'), '{"tampered":true}');
    expect(catchErr(() => rollback(p3))?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    const root4 = testDir('cat-partial-edit'), p4 = makeJournalPaths(root4), rt4 = makeRuntime(p4.gskills), c4 = path.join(p4.gskills, 'skill-index', 'openclaw-user'), s4 = path.join(root4, 's4.json');
    const mkSkill = (id) => ({ id, name: id, description: id, triggers: [id], body: id });
    fs.writeFileSync(s4, JSON.stringify({ skills: [mkSkill('a')] })); await buildSkillIndex({ catalog: 'openclaw-user', fromJson: s4 }, { runtime: rt4 });
    const j4 = Journal.open(p4); j4.touch(c4); fs.writeFileSync(s4, JSON.stringify({ skills: [mkSkill('a'), mkSkill('b')] }));
    await buildSkillIndex({ catalog: 'openclaw-user', fromJson: s4 }, { runtime: rt4 }); j4.finish();
    const origSrc4 = fs.readFileSync(path.join(c4, 'source.json'), 'utf8'); let seen4 = 0;
    expect(catchErr(() => rollback(p4, { catalogOpts: { onBeforeRestoreFile: () => { if (++seen4 === 2) { const e = new Error('disk full'); e.code = 'ENOSPC'; throw e; } } } }))).toMatchObject({ code: 'GSKILLS_UNEXPECTED', side: 'partial' });
    expect(readJson(p4.journal).touched[0].catalog_restore_state).toBe('in_progress');
    expect(typeof readJson(p4.journal).touched[0].catalog_restore_before?.['source.json']).toBe('string');
    fs.writeFileSync(path.join(c4, '.gskills-rb-receipt.json.tmp-0123456789ab'), 'partial-tmp');
    fs.writeFileSync(path.join(c4, 'source.json'), '{"userEdit":true}');
    expect(catchErr(() => rollback(p4))?.code).toBe('GSKILLS_ROLLBACK_BLOCKED'); expect(fs.readFileSync(path.join(c4, 'source.json'), 'utf8')).toBe('{"userEdit":true}');
    fs.writeFileSync(path.join(c4, 'source.json'), origSrc4); fs.writeFileSync(path.join(c4, 'user-note.txt'), 'keep-me');
    expect(catchErr(() => rollback(p4))?.code).toBe('GSKILLS_ROLLBACK_BLOCKED'); expect(fs.readFileSync(path.join(c4, 'user-note.txt'), 'utf8')).toBe('keep-me');
    fs.unlinkSync(path.join(c4, 'user-note.txt'));
    expect(catchErr(() => rollback(p4, { onPhase: (ph2) => { if (ph2 === ROLLBACK_PHASES.P3_CATALOG_AND_TOUCHED) fs.writeFileSync(path.join(c4, 'user-note.txt'), 'p3-race'); } }))?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(fs.readFileSync(path.join(c4, 'user-note.txt'), 'utf8')).toBe('p3-race'); fs.unlinkSync(path.join(c4, 'user-note.txt'));
    expect(() => rollback(p4, { dryRun: true })).not.toThrow();
    await buildSkillIndex({ catalog: 'openclaw-user', fromJson: s4 }, { runtime: rt4 }); fs.writeFileSync(path.join(c4, '.gskills-rb-receipt.json.tmp-0123456789ab'), 'partial-tmp');
    rollback(p4); expect(readJson(path.join(c4, 'receipt.json')).catalog.skill_count).toBe(1);
    expect(fs.existsSync(path.join(c4, '.gskills-rb-receipt.json.tmp-0123456789ab'))).toBe(false); expect(readJson(p4.journal).touched[0].catalog_restore_before).toBeUndefined();
  });
});
