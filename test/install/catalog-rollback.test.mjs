import { expect, test } from 'bun:test';
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { catalogFiles, isCatalog, withCatalogLeases } from '../../lib/install/catalog-rollback.mjs';
import { inspectJournal, Journal, journalUnsettled, readRollbackJournal, rollback, rollbackIncomplete, rollbackInProgress } from '../../lib/install/journal.mjs';
import { saveFirst, takeLock } from '../../lib/install/main.mjs';
import { autoCaptureOpenclaw, sessionSave } from '../../lib/install/mine.mjs';
import { hostLauncherKind, hostLauncherPath, writeHostLauncher } from '../../lib/install/mine-host.mjs';
import { doctor } from '../../lib/install/receipt.mjs';
import { reindexStandaloneCatalogs } from '../../lib/install/resolver.mjs';
import { newSyncId, readSyncState, syncPaths, updateSyncState } from '../../lib/install/sync-state.mjs';
import { syncLauncherKind, writeSyncLauncher } from '../../lib/install/schedule.mjs';
import { gskillsPaths, pathDigest, shellQuote, writeJson } from '../../lib/install/util.mjs';
import { releaseLease, tryAcquireLease } from '../../packages/core/src/resolver/lock.ts';
import { encodeVectors } from '../../packages/core/src/resolver/vectors.ts';
import { REPO, fireHook, gskills, install, jsonError, makeEnv, makeSource, readJson, run, shimBin, testDir, whichReal } from './helpers.mjs';

function ok(result) {
  expect(result.status, result.out).toBe(0);
}

function fixture({ claude = false, fresh = true } = {}) {
  const root = testDir('catalog-rollback');
  const shim = shimBin(root, {
    codex: 'echo "codex-cli 0.170.0"',
    ...(claude ? { claude: `exec ${shellQuote(process.execPath)} ${shellQuote(path.join(REPO, 'test/install/stand-ins/claude.mjs'))} "$@"` } : {}),
  });
  fs.symlinkSync(process.execPath, path.join(shim, 'bun'));
  for (const name of ['node', 'git', 'env']) fs.symlinkSync(whichReal(name), path.join(shim, name));
  const env = makeEnv(root, {
    PATH: shim, GSKILLS_STATE_ROOT: path.join(root, 'resolver'),
    GBRAIN_TEST_SKILL_LANE_START_MS: '10000', GBRAIN_TEST_SKILL_LANE_DEADLINE_MS: '10000',
  });
  const args = ['--yes', '--no-schedule'];
  const paths = gskillsPaths(env);
  if (fresh) ok(install(REPO, args, env));
  const dir = path.join(env.GSKILLS_STATE_ROOT, 'skill-index', 'codex-user');
  const undo = (installer, preview, extra = []) => {
    const flags = ['--json', ...(preview ? ['--dry-run'] : []), ...extra];
    return installer ? install(REPO, ['--rollback', ...flags], env) : gskills(['rollback', ...flags], env);
  };
  return { paths, dir, env, args, undo };
}

function injected(env, args, code) {
  const preload = path.join(env.HOME, 'interrupt.mjs');
  fs.writeFileSync(preload, "import fs from 'node:fs';\n" + code);
  return run(process.execPath, ['--preload', preload, path.join(REPO, 'install.mjs'), ...args, '--json'], env);
}

test('a failed first build with only a log can be undone, but added files are protected', () => {
  const { dir, env, args, paths, undo } = fixture({ fresh: false });
  const obstacle = path.join(dir, 'fingerprint.json');
  const failed = injected(env, args, `
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === ${JSON.stringify(paths.journal)} && fs.readFileSync(to, 'utf8').includes('/skill-index/codex-user')) {
        fs.mkdirSync(${JSON.stringify(obstacle)}, { recursive: true });
      }
    };`);
  expect(failed.status, failed.out).not.toBe(0);
  expect(readJson(paths.journal).status).toBe('failed');
  fs.rmdirSync(obstacle);
  expect(fs.readdirSync(dir)).toEqual(['build.log']);
  const mine = path.join(dir, 'source.json');
  fs.writeFileSync(mine, 'mine');
  refuse(undo(true, false));
  expect(fs.readFileSync(mine, 'utf8')).toBe('mine');
  fs.unlinkSync(mine);
  ok(undo(true, true));
  ok(undo(true, false));
  expect(fs.existsSync(dir)).toBe(false);
}, 60_000);

test('resume catalog rollback after a later path fails on first install and upgrade', () => {
  for (const upgrade of [false, true]) {
    const { dir, env, args, paths, undo } = fixture();
    const expected = upgrade ? pathDigest(dir) : null;
    if (upgrade) ok(install(REPO, args, env));
    const interrupted = injected(env, ['--rollback'], `
      const rm = fs.rmSync;
      fs.rmSync = (file, ...rest) => {
        if (String(file).endsWith('/.codex/config.toml')) throw new Error('later file failure');
        return rm(file, ...rest);
      };`);
    expect(refuse(interrupted).side_effects).toBe('partial');
    expect(readJson(paths.journal).status).toBe('rolling_back');
    expect(pathDigest(dir)).toBe(expected);
    const mine = path.join(dir, 'source.json');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(mine, 'added between attempts');
    refuse(undo(false, false));
    expect(fs.readFileSync(mine, 'utf8')).toBe('added between attempts');
    fs.unlinkSync(mine);
    for (const marker of ['stat-check', 'stale.stamp', 'build.log']) fs.writeFileSync(path.join(dir, marker), 'regenerated');
    ok(undo(false, true));
    ok(undo(false, false));
    expect(pathDigest(dir)).toBe(expected);
    expect(readJson(paths.journal).status).toBe('rolled_back');
  }
}, 90_000);

test('lost authority mid-restore preserves successor output and resumes under a fresh lease', () => {
  const { dir, env, paths, undo } = fixture();
  const lock = path.join(dir, 'lock');
  const interrupted = injected(env, ['--rollback'], `
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (String(to).includes('/.gskills-restore-') && String(from).includes('/codex-user/')) {
        const lock = ${JSON.stringify(lock)};
        const prior = JSON.parse(fs.readFileSync(lock));
        fs.writeFileSync(lock, JSON.stringify({ ...prior, purpose: 'build', token: 'next-builder' }));
        fs.writeFileSync(from, 'successor output');
      }
    };`);
  const err = refuse(interrupted, 'GSKILLS_ROLLBACK_BUSY');
  expect(err.side_effects).toBe('partial');
  expect(err.recovery).toContain('journal');
  expect(readJson(lock).token).toBe('next-builder');
  const stage = readJson(paths.journal).touched.find(t => t.path === dir).catalog_restore.stage;
  const displaced = path.join(path.dirname(dir), '.gskills-restore-' + stage);
  const file = path.join(dir, fs.readdirSync(displaced)[0]);
  refuse(undo(false, true), 'GSKILLS_ROLLBACK_BUSY');
  fs.unlinkSync(lock);
  refuse(undo(false, false));
  expect(fs.readFileSync(file, 'utf8')).toBe('successor output');
  fs.renameSync(file, path.join(env.HOME, 'preserved'));
  for (const cat of [dir, displaced]) {
    const marker = path.join(cat, 'stat-check');
    fs.symlinkSync('other', marker);
    expect(refuse(undo(true, true)).side_effects).toBe('none');
    fs.unlinkSync(marker);
    fs.mkdirSync(marker);
    refuse(undo(false, false, ['--force']));
    fs.rmdirSync(marker);
    fs.writeFileSync(marker, 'regenerated');
    fs.writeFileSync(path.join(cat, 'stale.stamp'), 'regenerated');
  }
  ok(undo(true, true));
  ok(undo(true, false));
  expect(fs.existsSync(displaced)).toBe(false);
  expect(fs.existsSync(dir)).toBe(false);
}, 60_000);

function refuse(result, code = 'GSKILLS_ROLLBACK_BLOCKED') {
  expect(result.status, result.out).toBe(1);
  const error = jsonError(result);
  expect(error?.code, result.out).toBe(code);
  return error;
}

test('catalog rollback tracks the core filename contract without exempting every name', () => {
  const source = fs.readFileSync(path.join(REPO, 'packages/core/src/resolver/paths.ts'), 'utf8');
  const union = source.match(/export const catalogFile = .*?file: ([^)]*)\)/)[1];
  expect(catalogFiles.toSorted()).toEqual([...union.matchAll(/'([^']+)'/g)].map(m => m[1]).sort());
});

test('a real turn adds a stat marker but does not break preview or undo', () => {
  const { paths, dir, env, undo } = fixture();
  ok(undo(false, true));
  const hook = readJson(paths.codexHooks).hooks.UserPromptSubmit[0].hooks[0].command;
  const got = fireHook(hook, env, { prompt: 'Make a QR code SVG at ./proof.svg for https://example.com', session_id: 'sample', cwd: env.HOME });
  expect(got.json?.hookSpecificOutput?.additionalContext).toContain('qr-code');
  expect(fs.existsSync(path.join(dir, 'stat-check'))).toBe(true);
  for (const file of ['stale.stamp', 'build.log']) fs.writeFileSync(path.join(dir, file), 'marker');
  const digest = pathDigest(dir);
  ok(undo(true, true));
  ok(undo(false, true));
  expect(pathDigest(dir)).toBe(digest);
  ok(undo(false, false));
  expect(fs.existsSync(dir)).toBe(false);
}, 60_000);

test('mine save rebuilds and the installer restores the prior index in place', () => {
  const { dir, env, args, undo } = fixture();
  const before = pathDigest(dir);
  const inode = fs.statSync(dir).ino;
  ok(install(REPO, args, env));
  const receipt = path.join(dir, 'receipt.json');
  const generation = readJson(receipt).build.generation;
  ok(gskills(['mine', 'save'], env));
  expect(readJson(receipt).build.generation).toBeGreaterThan(generation);
  ok(undo(false, true));
  ok(undo(true, true));
  ok(undo(true, false));
  expect(fs.statSync(dir).ino).toBe(inode);
  expect(pathDigest(dir)).toBe(before);
}, 60_000);

test('an older journal accepts a verified rebuild, but a change to a skill still blocks both commands', () => {
  const { paths, dir, env, undo } = fixture();
  const journal = readJson(paths.journal);
  const entry = journal.touched.find(t => t.path === dir);
  delete entry.catalog_kind;
  delete entry.catalog_generation;
  entry.after = pathDigest(dir);
  writeJson(paths.journal, journal);
  ok(gskills(['mine', 'save'], env));
  const file = path.join(paths.skills, 'qr-code', 'SKILL.md');
  const original = fs.readFileSync(file);
  const edited = Buffer.concat([original, Buffer.from('\nMy own example\n')]);
  fs.writeFileSync(file, edited);
  for (const installer of [true, false]) {
    const err = refuse(undo(installer, false));
    expect(err.fix).toMatch(/copy.*--dry-run.*--force/i);
    expect(fs.readFileSync(file)).toEqual(edited);
  }
  fs.writeFileSync(file, original);
  ok(undo(true, true));
  ok(undo(false, false));
  expect(fs.existsSync(dir)).toBe(false);
}, 60_000);

test('a source file on directory or plugin indexes stays byte-exact across current, old and resumed journals', () => {
  const { paths, dir, undo, env } = fixture({ claude: true });
  const original = readJson(paths.journal);
  const bytes = Buffer.from([0, 255, 11, 77, 128]);
  for (const [name, kind] of [['codex-user', 'dir'], ['claude-code-plugins', 'claude_plugins']]) {
    const cat = path.join(path.dirname(dir), name);
    expect(readJson(path.join(cat, 'receipt.json')).catalog.source.kind).toBe(kind);
    ok(gskills(['skills', 'index', 'build', '--catalog', name], env));
    const file = path.join(cat, 'source.json');
    fs.writeFileSync(file, bytes);
    for (const mode of ['current', 'legacy', 'resumed']) {
      const journal = structuredClone(original);
      const entry = journal.touched.find(t => t.path === cat);
      if (mode === 'legacy') {
        delete entry.catalog_kind;
        delete entry.catalog_generation;
      }
      if (mode === 'resumed') {
        journal.status = 'failed';
        delete entry.after;
      }
      writeJson(paths.journal, journal);
      if (mode === 'resumed') {
        const resumed = Journal.open(paths, { resume: true });
        resumed.touch(cat);
        resumed.finish();
      }
      for (const installer of [false, true]) for (const preview of [true, false]) {
        refuse(undo(installer, preview));
        expect(fs.readFileSync(file)).toEqual(bytes);
      }
    }
    fs.unlinkSync(file);
    writeJson(paths.journal, original);
  }
}, 90_000);

test('a rebuild does not exempt unknown files, non-files, false receipts, or an edited index', () => {
  const { dir, env, undo } = fixture();
  ok(gskills(['skills', 'index', 'build', '--catalog', 'codex-user'], env));
  const receipt = path.join(dir, 'receipt.json');
  const original = readJson(receipt);
  for (const mutate of [
    r => { r.catalog.name = 'other'; },
    r => { r.catalog.source.kind = 'json'; },
    r => { r.index.index_hash = 'bad'; },
  ]) {
    const r = structuredClone(original);
    mutate(r);
    writeJson(receipt, r);
    refuse(undo(false, false));
    expect(readJson(receipt)).toEqual(r);
  }
  writeJson(receipt, original);
  for (const [name, create] of [
    ['notes', p => fs.writeFileSync(p, 'keep me')],
    ['.DS_Store', p => fs.writeFileSync(p, 'keep this too')],
    ['stat-check', p => fs.mkdirSync(p)],
    ['build.log', p => fs.symlinkSync(receipt, p)],
    ['lock', p => fs.symlinkSync('missing', p)],
    ['vectors.bin', p => fs.writeFileSync(p, 'not vectors')],
  ]) {
    const file = path.join(dir, name);
    create(file);
    const inode = fs.lstatSync(file).ino;
    refuse(undo(true, true));
    refuse(undo(false, false));
    expect(fs.lstatSync(file).ino).toBe(inode);
    fs.rmSync(file, { recursive: true });
  }
  fs.appendFileSync(path.join(dir, 'index.bin'), 'a local edit');
  refuse(undo(false, false));
  expect(fs.readFileSync(path.join(dir, 'index.bin')).subarray(-12).toString()).toBe('a local edit');
}, 60_000);

test('busy previews never replace a lock; expired and abandoned writers are reclaimed only on real undo', () => {
  for (const abandoned of [false, true]) {
    const { dir, paths, undo } = fixture();
    const file = path.join(dir, 'lock');
    const lease = tryAcquireLease(file, { purpose: 'build', leaseMs: 120_000 });
    if (abandoned) fs.writeFileSync(file, '{');
    const initial = fs.readFileSync(file);
    const journal = fs.readFileSync(paths.journal);
    let saved = false;
    expect(() => rollback(paths, { saveFirst: () => { saved = true; } })).toThrow(/busy/);
    expect(saved).toBe(false);
    for (const installer of [false, true]) for (const preview of [true, false]) {
      const err = refuse(undo(installer, preview, ['--force']), 'GSKILLS_ROLLBACK_BUSY');
      expect(err.retries_safe).toBe(3);
      expect(err.side_effects).toBe('none');
      expect(err.fix).toContain('rollback --dry-run');
      if (!abandoned) expect(err.message).toContain(`build, pid ${process.pid}`);
      expect(fs.readFileSync(file)).toEqual(initial);
      expect(fs.readFileSync(paths.journal)).toEqual(journal);
    }
    if (abandoned) fs.utimesSync(file, new Date(0), new Date(0));
    else writeJson(file, { ...lease.record, expires_ms: 0 });
    const expired = fs.readFileSync(file);
    const before = fs.statSync(dir).mtimeMs;
    ok(undo(false, true));
    expect(fs.readFileSync(file)).toEqual(expired);
    expect(fs.statSync(dir).mtimeMs).toBe(before);
    ok(undo(abandoned, false));
    expect(fs.existsSync(dir)).toBe(false);
  }
}, 90_000);

test('missing backups and mixed conflicts do not recommend force on either command', () => {
  const { paths, args, env, undo } = fixture();
  ok(install(REPO, args, env));
  const saved = readJson(paths.journal).touched.find(t => t.path === paths.state);
  fs.unlinkSync(saved.backup);
  const skill = path.join(paths.skills, 'qr-code', 'SKILL.md');
  for (const edited of [false, true]) {
    if (edited) fs.appendFileSync(skill, '\nLocal notes\n');
    const before = fs.readFileSync(skill);
    for (const installer of [false, true]) for (const preview of [true, false]) {
      const err = refuse(undo(installer, preview));
      expect(err.message).toContain('backups');
      if (edited) expect(err.message).toContain(paths.skills);
      expect(JSON.stringify(err)).not.toContain('--force');
      expect(fs.readFileSync(skill)).toEqual(before);
    }
  }
}, 60_000);

test('a real builder cannot enter after preflight or during displacement', () => {
  const { paths, env, dir } = fixture();
  const file = path.join(dir, 'lock');
  const probes = [];
  function compete(stage) {
    const prior = readJson(file);
    expect(prior.purpose).toBe('rollback');
    const result = run(process.execPath, ['-e', `
      import { gskillsPaths, readJson } from './lib/install/util.mjs';
      import { indexStandalone } from './lib/install/resolver.mjs';
      const paths = gskillsPaths();
      try { await indexStandalone(paths, readJson(paths.state), 'codex', [paths.skills], process.env); }
      catch (e) { if (e.code !== 'skill_index_locked') throw e; console.log(e.code); }
    `], env, { cwd: REPO });
    ok(result);
    expect(result.stdout.trim()).toBe('skill_index_locked');
    expect(readJson(file).token).toBe(prior.token);
    probes.push(stage);
  }
  const rename = fs.renameSync;
  try {
    fs.renameSync = (src, dest) => {
      rename(src, dest);
      if (path.dirname(src) === dir && probes.length === 1) compete('mid-restore');
    };
    rollback(paths, { saveFirst: () => compete('after preflight') });
  } finally {
    fs.renameSync = rename;
  }
  expect(probes).toEqual(['after preflight', 'mid-restore']);
  expect(fs.existsSync(dir)).toBe(false);
}, 60_000);

test('rollback never releases a successor lease', () => {
  const { paths, dir, undo } = fixture();
  const file = path.join(dir, 'lock');
  const before = [paths.manifest, paths.receipt, paths.journal].map(p => fs.readFileSync(p));
  let successor;
  expect(() => rollback(paths, { saveFirst() {
    successor = tryAcquireLease(file, { purpose: 'build', leaseMs: 120_000, now: () => Date.now() + 180_000 });
  } })).toThrow(expect.objectContaining({ code: 'GSKILLS_ROLLBACK_BUSY', side: 'none', message: expect.stringMatching(/busy/) }));
  expect(readJson(file)).toEqual(successor.record);
  expect([paths.manifest, paths.receipt, paths.journal].map(p => fs.readFileSync(p))).toEqual(before);
  expect(releaseLease(successor)).toBe(true);
  ok(undo(false, false));
}, 60_000);

test('an interruption before catalog restore fences install, resume, uninstall, and sync until retry', () => {
  const { paths, env, args, undo, dir } = fixture();
  const prior = fs.readFileSync(paths.receipt);
  fs.writeFileSync(paths.codexConfig, '# existing config\n');
  ok(install(REPO, args, env));
  const interrupted = injected(env, ['--rollback'], `
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === ${JSON.stringify(paths.receipt)}) throw new Error('interrupted after restoring receipt');
    };`);
  expect(refuse(interrupted).side_effects).toBe('partial');
  const journal = fs.readFileSync(paths.journal);
  expect(JSON.parse(journal).status).toBe('rolling_back');
  expect(JSON.parse(journal).touched.find(t => t.path === dir).catalog_restore).toBeUndefined();
  expect(fs.readFileSync(paths.receipt)).toEqual(prior);
  const code = 'GSKILLS_PARTIAL_INSTALL';
  for (const flags of [[], ['--resume']]) refuse(install(REPO, [...args, ...flags, '--json'], env), code);
  for (const flags of [[], ['--harness', 'codex']]) refuse(gskills(['uninstall', '--yes', '--json', ...flags], env), code);
  const doctor = JSON.parse(gskills(['doctor', '--json'], env).stdout).doctor;
  expect(doctor.code).toBe(code);
  expect(doctor.fix).not.toContain('--resume');
  refuse(gskills(['sync', '--json'], env), code);
  for (const args of [['run-scheduled', '--no-jitter'], ['--scheduled']]) {
    const scheduled = gskills(['sync', ...args, '--json'], { ...env, GSKILLS_AUTO_UPDATE: 'on' });
    ok(scheduled);
    expect(JSON.parse(scheduled.stdout)).toMatchObject({ status: 'skipped_rollback', side_effects: 'none' });
  }
  expect(fs.readFileSync(paths.journal)).toEqual(journal);
  expect(fs.readFileSync(paths.receipt)).toEqual(prior);
  const edit = Buffer.from('my new config\n');
  const config = fs.readFileSync(paths.codexConfig);
  fs.writeFileSync(paths.codexConfig, edit);
  expect(refuse(undo(true, true)).side_effects).toBe('none');
  refuse(undo(false, false));
  expect(fs.readFileSync(paths.codexConfig)).toEqual(edit);
  fs.writeFileSync(paths.codexConfig, config);
  ok(undo(false, false));
  expect(readJson(paths.journal).status).toBe('rolled_back');
}, 60_000);

test('edits during autosave and the history check are rechecked before any path changes', () => {
  const { paths, dir } = fixture();
  const journal = readJson(paths.journal);
  journal.mine = { pending: [{ skill: 'example' }] };
  writeJson(paths.journal, journal);
  const before = fs.readFileSync(paths.manifest);
  for (const target of [paths.codexConfig, path.join(dir, 'source.json')]) {
    const prior = fs.existsSync(target) ? fs.readFileSync(target) : null;
    const bytes = Buffer.from([0, 255, 16, 64]);
    const edit = () => fs.writeFileSync(target, bytes);
    for (const inject of [{ saveFirst: edit }, { saveFirst() {}, mine: edit }]) {
      expect(() => rollback(paths, inject)).toThrow(expect.objectContaining({ code: 'GSKILLS_ROLLBACK_BLOCKED', side: 'none' }));
      expect(fs.readFileSync(target)).toEqual(bytes);
      expect(fs.readFileSync(paths.manifest)).toEqual(before);
      expect(readJson(paths.journal)).toEqual(journal);
      if (prior) fs.writeFileSync(target, prior);
      else fs.unlinkSync(target);
    }
  }
  journal.status = 'failed';
  delete journal.touched.find(t => t.path === paths.codexConfig).after;
  writeJson(paths.journal, journal);
  expect(() => rollback(paths, { saveFirst: () => fs.writeFileSync(paths.codexConfig, 'late edit') })).toThrow(/changed/);
  expect(fs.readFileSync(paths.codexConfig, 'utf8')).toBe('late edit');
}, 60_000);

test('a retry can fill the gap between removing an installed file and renaming its backup into place', () => {
  const { paths, args, env, undo } = fixture();
  const prior = fs.readFileSync(paths.receipt);
  ok(install(REPO, args, env));
  const interrupted = injected(env, ['--rollback'], `
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === ${JSON.stringify(paths.receipt)}) throw new Error('rename interrupted');
      rename(from, to);
    };`);
  expect(refuse(interrupted).side_effects).toBe('partial');
  expect(fs.existsSync(paths.receipt)).toBe(false);
  ok(undo(true, true));
  ok(undo(false, false));
  expect(fs.readFileSync(paths.receipt)).toEqual(prior);
}, 60_000);

test('only core-formatted outputs are removable after a first build stops before its receipt', () => {
  const { paths, env, args, dir, undo } = fixture({ fresh: false });
  const obstacle = path.join(dir, 'receipt.json');
  const failed = injected(env, args, `
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === ${JSON.stringify(paths.journal)} && fs.readFileSync(to, 'utf8').includes('/skill-index/codex-user')) {
        fs.mkdirSync(${JSON.stringify(obstacle)}, { recursive: true });
      }
    };`);
  expect(failed.status, failed.out).not.toBe(0);
  const journal = readJson(paths.journal);
  expect(journal.status).toBe('failed');
  expect(journal.touched.find(t => t.path === dir).after).toBeUndefined();
  fs.rmdirSync(obstacle);
  const picker = readJson(path.join(dir, 'picker.json'));
  const ids = picker.skills.map(row => row[0]);
  fs.writeFileSync(path.join(dir, 'vectors.bin'), encodeVectors(picker.catalog_hash, 'test', 1, ids, ids.map(() => new Float32Array([1]))));
  ok(undo(true, true));
  for (const name of ['index.bin', 'fingerprint.json', 'picker.json', 'vectors.bin', 'source.json']) {
    const file = path.join(dir, name);
    const prior = name === 'source.json' ? null : fs.readFileSync(file);
    for (const bytes of [Buffer.from([0, 255, 17]), ...(name === 'index.bin' ? [Buffer.concat([prior, Buffer.from('extra')])] : [])]) {
      fs.writeFileSync(file, bytes);
      refuse(undo(false, true));
      refuse(undo(true, false, ['--force']));
      expect(fs.readFileSync(file)).toEqual(bytes);
    }
    if (prior) fs.writeFileSync(file, prior);
    else fs.unlinkSync(file);
  }
  writeJson(paths.journal, { ...journal, status: 'complete' });
  refuse(undo(true, true));
  writeJson(paths.journal, journal);
  ok(undo(false, false));
  expect(fs.existsSync(dir)).toBe(false);
}, 60_000);

test('a verified first build can be undone before finish with and without the immediate stamp', () => {
  const { paths, env, args, dir, undo } = fixture({ fresh: false });
  const failed = injected(env, args, `
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === ${JSON.stringify(paths.journal)} && JSON.parse(fs.readFileSync(to)).steps.includes('standalone-index')) {
        fs.renameSync = rename;
        throw new Error('interrupted after indexing');
      }
    };`);
  expect(failed.status, failed.out).not.toBe(0);
  const journal = readJson(paths.journal);
  expect(journal.status).toBe('failed');
  const entry = journal.touched.find(t => t.path === dir);
  expect(entry.after).toMatch(/^[a-f0-9]{64}$/);
  ok(undo(true, true));
  delete entry.after;
  writeJson(paths.journal, journal);
  ok(undo(false, true));
  ok(undo(true, false));
  expect(fs.existsSync(dir)).toBe(false);
}, 60_000);

test('a damaged catalog backup blocks preview and retry before touching any live path', () => {
  const { paths, dir, env, args, undo } = fixture();
  ok(install(REPO, args, env));
  const interrupted = injected(env, ['--rollback'], `
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (String(to).includes('/.gskills-restore-') && String(from).includes('/codex-user/')) throw new Error('stopped during displacement');
    };`);
  expect(refuse(interrupted).side_effects).toBe('partial');
  const journal = fs.readFileSync(paths.journal);
  const entry = JSON.parse(journal).touched.find(t => t.path === dir);
  const file = path.join(entry.backup, 'index.bin');
  const bytes = fs.readFileSync(file);
  const digest = pathDigest(dir);
  const receipt = fs.statSync(paths.receipt);
  for (const missing of [false, true]) {
    if (missing) fs.unlinkSync(file);
    else fs.writeFileSync(file, 'broken');
    for (const preview of [true, false]) {
      const err = refuse(undo(preview, preview));
      expect(err.message).toContain('backup');
      expect(JSON.stringify(err)).not.toContain('--force');
      expect(err.side_effects).toBe(preview ? 'none' : 'partial');
      expect(fs.statSync(paths.receipt).ino).toBe(receipt.ino);
      expect(pathDigest(dir)).toBe(digest);
      expect(fs.readFileSync(paths.journal)).toEqual(journal);
    }
  }
  fs.writeFileSync(file, bytes);
  ok(undo(false, false));
}, 60_000);

test('a missing first-install catalog requires explicit force but has no added files to move', () => {
  const { dir, undo } = fixture();
  fs.rmSync(dir, { recursive: true });
  for (const preview of [true, false]) {
    const err = refuse(undo(preview, preview));
    expect(err.message).toContain('missing');
    expect(err.fix).not.toContain('move added files');
    expect(fs.existsSync(dir)).toBe(false);
    ok(undo(!preview, preview, ['--force']));
    expect(fs.existsSync(dir)).toBe(false);
  }
}, 60_000);

async function checkWriters({ paths, env, dir }) {
  const code = 'GSKILLS_PARTIAL_INSTALL';
  const state = readJson(paths.state);
  const receipt = fs.readFileSync(path.join(dir, 'receipt.json'));
  const history = pathDigest(paths.mine);
  const journal = fs.readFileSync(paths.journal);
  expect(sessionSave(paths, env, state)).toBeNull();
  let reason;
  expect(saveFirst(paths, env, state, () => {}, { onSaveDetail: r => { reason = r.skipped_reason; } })).toEqual([]);
  expect(reason).toBe('partial_install');
  expect(autoCaptureOpenclaw(paths, { ...env, GSKILLS_MINE_HOST: 'off' }, state).stage0_saved).toEqual([]);
  for (const lock of [false, true]) {
    const [result] = await reindexStandaloneCatalogs(paths, env, { lock });
    expect(result).toMatchObject({ code, status: 'skipped' });
  }
  const syncId = newSyncId();
  const evidence = path.join(syncPaths(paths, env).evidenceDir, syncId, 'example', 'evidence.json');
  writeJson(evidence, {});
  for (const args of [
    ['skills', 'index', 'build', '--catalog', 'codex-user'], ['skills', 'off', 'qr-code'], ['skills', 'on', 'qr-code'],
    ['mine', 'save'], ['mine', 'autosave', 'off'], ['level', '1'], ['guard', 'off'], ['sync', 'apply', syncId],
  ]) {
    refuse(gskills([...args, '--json'], env), code);
    expect(fs.existsSync(path.join(paths.gskills, 'install.lock'))).toBe(false);
  }
  for (const args of [['level'], ['guard', 'status'], ['sets'], ['mine', 'status'], ['sync', 'status']]) ok(gskills(args, env));
  const tick = gskills(['sync', '--scheduled', '--json'], env);
  ok(tick);
  expect(JSON.parse(tick.stdout).status).toBe('skipped_rollback');
  expect(pathDigest(paths.mine)).toBe(history);
  expect(fs.readFileSync(path.join(dir, 'receipt.json'))).toEqual(receipt);
  expect(fs.readFileSync(paths.journal)).toEqual(journal);
}

test('an interruption after restoring the catalog or state still serves turns but fences every writer', async () => {
  for (const point of ['state', 'skills']) {
    const f = fixture();
    const { paths, env, args, dir, undo } = f;
    ok(install(REPO, args, env));
    const interrupted = injected(env, ['--rollback'], `
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        rename(from, to);
        if (to === ${JSON.stringify(paths[point])}) throw new Error('stopped at ${point}');
      };`);
    expect(refuse(interrupted).side_effects).toBe('partial');
    const j = readJson(paths.journal);
    expect(j.touched.find(t => t.path === dir).catalog_restore.stage).toBeNull();
    expect(rollbackInProgress(j)).toBe(true);
    expect(JSON.parse(gskills(['status', '--json'], env).stdout).rollback.status).toBe('rolling_back');
    const hook = readJson(paths.codexHooks).hooks.UserPromptSubmit[0].hooks[0].command;
    writeJson(path.join(dir, 'stat-check'), { verdict: 'stale', cursor: 0 });
    const before = fs.readFileSync(path.join(dir, 'receipt.json'));
    const got = fireHook(hook, env, { prompt: 'Make a QR code SVG at ./proof.svg for https://example.com', session_id: 'recovery', cwd: env.HOME });
    expect(got.json?.hookSpecificOutput?.additionalContext).toContain('qr-code');
    await checkWriters(f);
    expect(fs.readFileSync(path.join(dir, 'receipt.json'))).toEqual(before);
    const invalid = undo(false, false, ['--host-steps-done']);
    expect(invalid.status).toBe(2);
    expect(jsonError(invalid)).toMatchObject({ code: 'GSKILLS_USAGE', side_effects: 'none' });
    const digest = pathDigest(paths.gskills);
    ok(undo(false, true));
    expect(pathDigest(paths.gskills)).toBe(digest);
    ok(undo(false, false));
    expect(readJson(paths.journal).status).toBe('rolled_back');
  }
}, 90_000);

test('a corrupt journal defers scheduled sync and automatic saves without throwing a JSON error', async () => {
  const { env, paths } = fixture();
  fs.writeFileSync(paths.journal, '{');
  const tick = gskills(['sync', 'run-scheduled', '--no-jitter', '--json'], { ...env, GSKILLS_AUTO_UPDATE: 'on' });
  ok(tick);
  expect(JSON.parse(tick.stdout)).toMatchObject({ status: 'skipped_rollback', side_effects: 'none' });
  refuse(gskills(['sync', '--json'], env), 'GSKILLS_PARTIAL_INSTALL');
  expect(sessionSave(paths, env, readJson(paths.state))).toBeNull();
  expect((await reindexStandaloneCatalogs(paths, env))[0].code).toBe('GSKILLS_PARTIAL_INSTALL');
  expect(fs.readFileSync(paths.journal, 'utf8')).toBe('{');
}, 60_000);

test('an unhandled host change has a manual confirmation path, not a silent retry loop', async () => {
  const f = fixture();
  const { paths, env, args, undo } = f;
  ok(install(REPO, args, env));
  const j = readJson(paths.journal);
  const target = path.join(env.HOME, 'host-record');
  fs.writeFileSync(target, 'host change');
  const op = { id: 'host-1', kind: 'muse_plugin_detach', target, inverse_argv: ['example', 'restore', target] };
  j.ops = [{ ...op, status: 'applied' }];
  writeJson(paths.journal, j);
  for (const installer of [false, true]) {
    const err = refuse(undo(installer, false, ['--force']), 'GSKILLS_PARTIAL_INSTALL');
    expect(err.side_effects).toBe('partial');
    expect(err.message).toContain(op.kind);
    expect(err.message).toContain(target);
    expect(err.message).toContain('restore');
    expect(err.fix).toContain('--host-steps-done');
    const after = readJson(paths.journal);
    expect(after.status).toBe('rollback_incomplete');
    expect(after.unhandled_ops).toEqual([op]);
    expect(rollbackIncomplete(after)).toBe(true);
    expect(rollbackInProgress(after)).toBe(false);
    expect(journalUnsettled(after)).toBe(true);
  }
  expect(refuse(undo(false, true), 'GSKILLS_PARTIAL_INSTALL').side_effects).toBe('none');
  expect(JSON.parse(gskills(['doctor', '--json'], env).stdout).doctor.unhandled_ops).toEqual([op]);
  expect(JSON.parse(gskills(['status', '--json'], env).stdout).rollback.unhandled_ops).toEqual([op]);
  refuse(install(REPO, ['--resume', '--json'], env), 'GSKILLS_PARTIAL_INSTALL');
  refuse(gskills(['uninstall', '--yes', '--force', '--json'], env), 'GSKILLS_PARTIAL_INSTALL');
  await checkWriters(f);
  expect(fs.readFileSync(target, 'utf8')).toBe('host change');
  fs.unlinkSync(target);
  ok(undo(true, false, ['--host-steps-done']));
  const after = readJson(paths.journal);
  expect(after.ops[0].manually_confirmed_at).toBeTruthy();
  expect(after.ops[0].inverse_argv).toEqual(op.inverse_argv);
  expect(after.status).toBe('rolled_back');
  expect(journalUnsettled(after)).toBe(false);
  takeLock(paths)();
}, 60_000);

test('a newly available handler can complete an outstanding host operation without acknowledgement', () => {
  const paths = gskillsPaths(makeEnv(testDir('retry-host')));
  const j = Journal.open(paths);
  const id = j.recordOp({ kind: 'muse_plugin_detach', target: paths.home });
  j.commitOp(id);
  j.finish();
  expect(rollback(paths).incomplete).toBe(true);
  const handled = [];
  expect(rollback(paths, { opHandlers: { muse_plugin_detach(op) { handled.push(op.id); return { status: 'undone' }; } } }).incomplete).toBe(false);
  expect(handled).toEqual([id]);
  expect(readJson(paths.journal).status).toBe('rolled_back');
});

test('catalog acquisition cleans up empty folders, rejects parent links, and one release cannot mask another', () => {
  const root = testDir('catalog-leases');
  const parent = path.join(root, 'skill-index');
  const entries = ['codex-user', 'hermes-user'].map(name => ({ path: path.join(parent, name) }));
  for (const name of ['state.json', 'skills', 'app']) expect(isCatalog({ path: path.join(parent, name) })).toBe(false);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, parent);
  for (const dry of [false, true]) expect(() => withCatalogLeases(entries, dry, () => {})).toThrow(/safely replace/);
  expect(fs.readdirSync(outside)).toEqual([]);
  fs.unlinkSync(parent);
  const write = fs.writeFileSync;
  const unlink = fs.unlinkSync;
  const first = path.join(entries[0].path, 'lock');
  const second = path.join(entries[1].path, 'lock');
  try {
    fs.writeFileSync = (file, ...args) => {
      if (file === first) throw new Error('acquire failed');
      return write(file, ...args);
    };
    expect(() => withCatalogLeases(entries, false, () => {})).toThrow('acquire failed');
    expect(fs.existsSync(entries[0].path)).toBe(false);
    fs.writeFileSync = write;
    fs.unlinkSync = file => {
      if (file === first) throw new Error('cleanup failed');
      return unlink(file);
    };
    expect(() => withCatalogLeases(entries, false, () => { throw new Error('original failure'); })).toThrow('original failure');
    expect(fs.existsSync(second)).toBe(false);
  } finally { fs.writeFileSync = write; fs.unlinkSync = unlink; }
});

test('rollback renews the same lease across slow autosave, history, and host operations', () => {
  const { paths, dir } = fixture();
  const j = readJson(paths.journal);
  j.mine = { pending: [{ skill: 'example' }] };
  j.openclaw_config = { after: ['example'], applied: true };
  j.plugin_hosts = { example: {} };
  writeJson(paths.journal, j);
  const now = Date.now;
  let offset = 0;
  const leases = [];
  const delay = () => {
    leases.push(readJson(path.join(dir, 'lock')));
    offset += 80_000;
  };
  try {
    Date.now = () => now() + offset;
    rollback(paths, { saveFirst: delay, mine: delay, unregister: delay, pluginHosts: delay });
  } finally { Date.now = now; }
  expect(leases).toHaveLength(4);
  for (let i = 1; i < leases.length; i++) {
    expect(leases[i].token).toBe(leases[0].token);
    expect(leases[i].expires_ms).toBeGreaterThan(leases[i - 1].expires_ms);
  }
  expect(fs.existsSync(dir)).toBe(false);
}, 60_000);

test('a torn copy never enters the live catalog and preserves actionable error details', () => {
  const { paths, dir, env, args, undo } = fixture();
  const before = pathDigest(dir);
  ok(install(REPO, args, env));
  const entry = readJson(paths.journal).touched.find(t => t.path === dir);
  const copy = fs.copyFileSync;
  let staged;
  let failure;
  try {
    fs.copyFileSync = (from, to, ...rest) => {
      if (path.dirname(from) !== entry.backup) return copy(from, to, ...rest);
      staged = to;
      fs.writeFileSync(to, 'torn');
      throw Object.assign(new Error('no space left'), { code: 'ENOSPC', path: to });
    };
    rollback(paths);
  } catch (e) { failure = e; } finally { fs.copyFileSync = copy; }
  expect(failure?.side).toBe('partial');
  expect(failure.message).toContain('no space left');
  expect(failure.cause.code).toBe('ENOSPC');
  expect(failure.context).toMatchObject({ code: 'ENOSPC', path: staged });
  expect(path.dirname(staged)).not.toBe(dir);
  expect(fs.existsSync(path.dirname(staged))).toBe(false);
  expect(fs.existsSync(path.join(dir, path.basename(staged)))).toBe(false);
  ok(undo(false, true));
  ok(undo(true, false));
  expect(pathDigest(dir)).toBe(before);
}, 60_000);

test('only exact regular marker temporaries are disposable, including a name vanishing during enumeration', () => {
  const { paths, dir, undo } = fixture();
  const temps = ['.stat-check.tmp-abcdef123456', '.stale.stamp.tmp-123456789abc', 'lock.a123456789bc'];
  for (const name of ['.stat-check.tmp-mine', '.stale.stamp.tmp-a123456789bcx', 'lock.not-a-token']) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'mine');
    refuse(undo(true, false, ['--force']));
    expect(fs.readFileSync(file, 'utf8')).toBe('mine');
    fs.unlinkSync(file);
  }
  for (const name of temps) {
    const file = path.join(dir, name);
    fs.symlinkSync('elsewhere', file);
    refuse(undo(false, true));
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    refuse(undo(false, false, ['--force']));
    fs.rmdirSync(file);
    fs.writeFileSync(file, 'transient');
  }
  const list = fs.readdirSync;
  try {
    fs.readdirSync = (folder, ...args) => {
      const files = list(folder, ...args);
      if (folder === dir) files.push('.stat-check.tmp-012345abcdef');
      return files;
    };
    rollback(paths);
  } finally { fs.readdirSync = list; }
  expect(fs.existsSync(dir)).toBe(false);
}, 60_000);

test('an interrupted upgrade can restore a verified preimage without trusting names or a damaged backup', () => {
  const { paths, dir, env, args, undo } = fixture();
  const before = pathDigest(dir);
  ok(install(REPO, args, env));
  const j = readJson(paths.journal);
  const entry = j.touched.find(t => t.path === dir);
  expect(entry.catalog_before).toMatch(/^[a-f0-9]{64}$/);
  const extra = path.join(paths.skills, 'sample-extra');
  fs.mkdirSync(extra);
  fs.writeFileSync(path.join(extra, 'SKILL.md'), '---\nname: sample-extra\ndescription: A new example\n---\nDemo.\n');
  ok(gskills(['skills', 'index', 'build', '--catalog', 'codex-user'], env));
  fs.rmSync(extra, { recursive: true });
  for (const name of ['picker.json', 'receipt.json']) fs.copyFileSync(path.join(entry.backup, name), path.join(dir, name));
  const index = path.join(dir, 'index.bin');
  expect(pathDigest(index)).not.toBe(pathDigest(path.join(entry.backup, 'index.bin')));
  j.status = 'failed';
  delete entry.after;
  writeJson(paths.journal, j);
  ok(undo(true, true));
  const live = fs.readFileSync(index);
  for (const name of ['index.bin', 'receipt.json', 'source.json', 'notes']) {
    const file = path.join(dir, name);
    const original = fs.existsSync(file) ? fs.readFileSync(file) : null;
    fs.writeFileSync(file, 'my data');
    refuse(undo(false, false, ['--force']));
    expect(fs.readFileSync(file, 'utf8')).toBe('my data');
    if (original) fs.writeFileSync(file, original);
    else fs.unlinkSync(file);
  }
  const backup = path.join(entry.backup, 'index.bin');
  const bytes = fs.readFileSync(backup);
  fs.unlinkSync(backup);
  for (const preview of [true, false]) {
    const err = refuse(undo(true, preview, ['--force']));
    expect(err.message).toContain('backup');
    expect(JSON.stringify(err)).not.toContain('--force');
    expect(fs.readFileSync(index)).toEqual(live);
  }
  fs.writeFileSync(backup, bytes);
  delete entry.catalog_before;
  writeJson(paths.journal, j);
  ok(undo(false, true));
  ok(undo(false, false));
  expect(pathDigest(dir)).toBe(before);
}, 60_000);

test('a busy upgrade and absent or empty catalog recover only from an intact backup', () => {
  for (const scenario of ['busy', 'missing', 'empty']) {
    const { paths, env, args, dir, undo } = fixture();
    const before = pathDigest(dir);
    ok(install(REPO, args, env));
    const j = readJson(paths.journal);
    const entry = j.touched.find(t => t.path === dir);
    if (scenario === 'busy') {
      entry.after = 'busy';
      const file = path.join(dir, 'source.json');
      fs.writeFileSync(file, 'not generated');
      writeJson(paths.journal, j);
      refuse(undo(true, false, ['--force']));
      expect(fs.readFileSync(file, 'utf8')).toBe('not generated');
      fs.unlinkSync(file);
    } else {
      fs.rmSync(dir, { recursive: true });
      if (scenario === 'empty') {
        entry.after = null;
        fs.mkdirSync(dir);
      }
    }
    writeJson(paths.journal, j);
    const file = path.join(entry.backup, 'picker.json');
    const bytes = fs.readFileSync(file);
    fs.writeFileSync(file, 'damaged');
    const err = refuse(undo(false, true));
    expect(JSON.stringify(err)).not.toContain('--force');
    expect(err.message).toContain('backup');
    fs.writeFileSync(file, bytes);
    ok(undo(true, true));
    ok(undo(false, false));
    expect(pathDigest(dir)).toBe(before);
  }
}, 60_000);

test('Grok Bot standalone counts exclude all required-brain skills even with the bridge enabled', () => {
  const { paths, env } = fixture();
  const state = readJson(paths.state);
  const modes = readJson(path.join(paths.app, 'brain-modes.json')).skills;
  for (const with_brain of [false, true]) {
    state.harnesses = { 'grok-bot': { with_brain, selected_sets: [] } };
    writeJson(paths.state, state);
    const listing = gskills(['sets', '--skills', '--json'], env);
    ok(listing);
    const sets = JSON.parse(listing.stdout).sets;
    const { stdout } = gskills(['sets'], env);
    expect(stdout).toContain('grok-bot');
    for (const set of sets) {
      const count = set.skill_names.filter(name => modes[name]?.brain_mode !== 'required').length;
      const line = stdout.split('\n').find(s => s.includes(` ${set.name} (`));
      expect(Number(line?.match(/(\d+) standalone available/)?.[1] ?? 0)).toBe(count);
    }
  }
}, 60_000);

test('untrusted journal fails closed consistently across takeLock, doctor, status, and writers while genuinely absent journal works cleanly', () => {
  const { paths, env } = fixture();
  const savedJournal = fs.readFileSync(paths.journal, 'utf8');
  const savedState = fs.readFileSync(paths.state, 'utf8');

  // Control: genuinely absent journal on a clean install stays usable and healthy.
  fs.unlinkSync(paths.journal);
  const unlockClean = takeLock(paths, env);
  unlockClean();
  expect(doctor(paths, env).status).toBe('ok');
  const stClean = gskills(['status', '--json'], env);
  ok(stClean);
  expect(JSON.parse(stClean.stdout).rollback).toBeUndefined();
  ok(gskills(['level', '0'], env));
  fs.writeFileSync(paths.state, savedState);

  const cases = [
    ['corrupt', () => fs.writeFileSync(paths.journal, '{not-json')],
    ['symlink', () => {
      const target = path.join(path.dirname(paths.journal), 'symlink-target.json');
      fs.writeFileSync(target, savedJournal);
      fs.symlinkSync(target, paths.journal);
    }],
    ['unknown-status', () => writeJson(paths.journal, { schema_version: 1, id: 'x', status: 'mystery', touched: [] })],
  ];

  for (const [label, corrupt] of cases) {
    fs.rmSync(paths.journal, { force: true });
    corrupt();
    const stateBefore = fs.readFileSync(paths.state, 'utf8');

    // takeLock fails closed with GSKILLS_PARTIAL_INSTALL and side: 'none'.
    let caught = null;
    try { const u = takeLock(paths, env); u(); } catch (e) { caught = e; }
    expect(caught?.code, label).toBe('GSKILLS_PARTIAL_INSTALL');
    expect(caught?.side, label).toBe('none');
    expect(caught?.context?.reason, label).toBe('untrusted_journal');

    // Mutating CLI commands refuse without mutating state.json.
    for (const args of [['level', '1', '--json'], ['skills', 'index', 'build', '--catalog', 'codex-user', '--json'], ['uninstall', '--yes', '--json'], ['rollback', '--json']]) {
      const res = gskills(args, env);
      const err = refuse(res, 'GSKILLS_PARTIAL_INSTALL');
      expect(err.side_effects, label + ' ' + args.join(' ')).toBe('none');
    }
    const instRb = install(REPO, ['--rollback', '--json'], env);
    expect(refuse(instRb, 'GSKILLS_PARTIAL_INSTALL').side_effects, label + ' install --rollback').toBe('none');
    expect(fs.readFileSync(paths.state, 'utf8'), label).toBe(stateBefore);

    // doctor() reports broken (never ok) with non-circular recovery naming the journal path.
    const doc = doctor(paths, env);
    expect(doc.status, label).toBe('error');
    expect(doc.code, label).toBe('GSKILLS_PARTIAL_INSTALL');
    expect(doc.fix, label).toContain(paths.journal);
    const docCli = gskills(['doctor', '--json'], env);
    expect(docCli.status, label).not.toBe(0);
    expect(JSON.parse(docCli.stdout).doctor.code, label).toBe('GSKILLS_PARTIAL_INSTALL');

    // status surfaces untrusted journal cleanly (read-only) both with state.json present and absent.
    const stWithState = gskills(['status', '--json'], env);
    ok(stWithState);
    expect(JSON.parse(stWithState.stdout).rollback?.status, label).toBe('untrusted');
    expect(fs.readFileSync(paths.state, 'utf8'), label).toBe(stateBefore);

    fs.unlinkSync(paths.state);
    const stMissingState = gskills(['status', '--json'], env);
    ok(stMissingState);
    const missingBody = JSON.parse(stMissingState.stdout);
    expect(missingBody.installed, label).toBe(false);
    expect(missingBody.rollback?.status, label).toBe('untrusted');
    expect(missingBody.rollback?.fix, label).toContain(paths.journal);
    fs.writeFileSync(paths.state, stateBefore);
  }

  // Fresh-install rollback_incomplete after state.json was deleted reports rollback_incomplete (never GSKILLS_NOT_INSTALLED).
  fs.rmSync(paths.journal, { force: true });
  fs.unlinkSync(paths.state);
  writeJson(paths.journal, {
    schema_version: 1,
    id: 'inc-1',
    status: 'rollback_incomplete',
    rollback_incomplete: true,
    touched_restored: true,
    unhandled_ops: [{ id: 'op-1', kind: 'muse_plugin_detach', target: '/muse', inverse_argv: null }],
    touched: [],
  });
  const stInc = gskills(['status', '--json'], env);
  ok(stInc);
  const incBody = JSON.parse(stInc.stdout);
  expect(incBody.installed).toBe(false);
  expect(incBody.rollback?.status).toBe('rollback_incomplete');
  expect(incBody.rollback?.unhandled_ops?.[0]?.id).toBe('op-1');
}, 60_000);

test('transient .build.log.tmp sibling is tolerated only as a regular file while orphaned output temp files and hostile entries are preserved on both entry points', () => {
  for (const useInstaller of [false, true]) {
    const { paths, dir, env, undo } = fixture();
    // Symlink and directory with exact .build.log.tmp-<12hex> name MUST block even with --force.
    const symTmp = path.join(dir, '.build.log.tmp-a1b2c3d4e5f6');
    fs.symlinkSync(path.join(dir, 'index.bin'), symTmp);
    refuse(undo(useInstaller, false, ['--force']), 'GSKILLS_ROLLBACK_BLOCKED');
    expect(fs.lstatSync(symTmp).isSymbolicLink()).toBe(true);
    fs.unlinkSync(symTmp);

    fs.mkdirSync(symTmp);
    refuse(undo(useInstaller, false, ['--force']), 'GSKILLS_ROLLBACK_BLOCKED');
    expect(fs.lstatSync(symTmp).isDirectory()).toBe(true);
    fs.rmdirSync(symTmp);

    // Orphaned builder output temp file (.index.bin.tmp-<12hex>) MUST NOT be erased even under --force;
    // it reports a truthful check-and-report recovery path and preserves bytes intact.
    const idxTmp = path.join(dir, '.index.bin.tmp-a1b2c3d4e5f6');
    fs.writeFileSync(idxTmp, 'partial-index-bytes');
    const idxErr = refuse(undo(useInstaller, false, ['--force']), 'GSKILLS_ROLLBACK_BLOCKED');
    expect(idxErr.context?.reason).toBe('orphaned_builder_temp');
    expect(idxErr.message).toContain('Nothing was deleted');
    expect(fs.readFileSync(idxTmp, 'utf8')).toBe('partial-index-bytes');
    fs.unlinkSync(idxTmp);

    // User source.json on a dir catalog stays byte-for-byte intact even with --force.
    const srcFile = path.join(dir, 'source.json');
    fs.writeFileSync(srcFile, '{"custom":true}');
    refuse(undo(useInstaller, false, ['--force']), 'GSKILLS_ROLLBACK_BLOCKED');
    expect(fs.readFileSync(srcFile, 'utf8')).toBe('{"custom":true}');
    fs.unlinkSync(srcFile);

    // Regular transient .build.log.tmp-<12hex> succeeds on preview and real undo.
    fs.writeFileSync(symTmp, 'build log temp');
    ok(undo(useInstaller, true));
    ok(undo(useInstaller, false));
    expect(fs.existsSync(dir)).toBe(false);
  }
}, 60_000);

test('missing catalog backup lists the catalog path once without duplicating it under Also edited, and legacy rollback_incomplete journals complete cleanly', () => {
  const { paths, dir, env, args, undo } = fixture();
  ok(install(REPO, args, env));
  const j = readJson(paths.journal);
  const cat = j.touched.find(t => t.path === dir);
  fs.rmSync(cat.backup, { recursive: true, force: true });
  const err = refuse(undo(false, true), 'GSKILLS_ROLLBACK_BLOCKED');
  expect(err.message).toContain(dir);
  expect(err.message).not.toContain('Also edited: ' + dir);

  // Legacy journal (status: 'complete', rollback_incomplete: true, touched_restored: true) surfaces in doctor/status and completes with --host-steps-done.
  const op = { id: 'legacy-op-1', kind: 'muse_plugin_detach', target: '/legacy-muse', status: 'applied', inverse_argv: ['muse', 'detach'] };
  writeJson(paths.journal, {
    ...j,
    status: 'complete',
    rollback_incomplete: true,
    touched_restored: true,
    ops: [op],
    unhandled_ops: [{ id: op.id, kind: op.kind, target: op.target, inverse_argv: op.inverse_argv }],
  });
  expect(rollbackIncomplete(readJson(paths.journal))).toBe(true);
  expect(doctor(paths, env).code).toBe('GSKILLS_PARTIAL_INSTALL');
  ok(undo(true, false, ['--host-steps-done']));
  expect(readJson(paths.journal).status).toBe('rolled_back');
}, 60_000);

test('post-rollback cleanup (OpenClaw pins, host launcher, rollback hold, sync schedule) matches uninterrupted undo across interrupted retry and --host-steps-done on both entry points', () => {
  const standinGbrain = path.join(REPO, 'test', 'install', 'stand-ins', 'gbrain.mjs');
  const runScenario = (mode, useInstaller, { stripAppModules = true } = {}) => {
    const root = testDir('rb-cleanup-' + mode + '-' + (useInstaller ? 'inst' : 'cli'));
    const gbrainHome = path.join(root, 'gb-home');
    const gbrainDir = path.join(gbrainHome, '.gbrain');
    fs.mkdirSync(gbrainDir, { recursive: true });
    writeJson(path.join(gbrainDir, 'config.json'), { engine: 'pglite', database_path: path.join(gbrainDir, 'brain.pglite'), embedding_disabled: true });
    const pinCatalog = 'openclaw-main';
    writeJson(path.join(gbrainDir, 'pins-' + pinCatalog + '.json'), ['pre-pin', 'new-pin']);

    const shim = shimBin(root, {
      codex: 'echo "codex-cli 0.170.0"',
      gbrain: [
        'if [ "$1" = "--version" ]; then echo "99.0.0"; exit 0; fi',
        'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(standinGbrain) + ' "$@"',
      ].join('\n'),
    });
    fs.symlinkSync(process.execPath, path.join(shim, 'bun'));
    for (const name of ['node', 'git', 'env']) fs.symlinkSync(whichReal(name), path.join(shim, name));

    const ocStateDir = path.join(root, 'oc-state');
    fs.mkdirSync(ocStateDir, { recursive: true });
    const env = makeEnv(root, {
      PATH: shim,
      GBRAIN_HOME: gbrainHome,
      OPENCLAW_STATE_DIR: ocStateDir,
      GSKILLS_STATE_ROOT: path.join(root, 'resolver'),
    });
    const paths = gskillsPaths(env);
    ok(install(REPO, ['--standalone', '--harness', 'codex', '--yes', '--no-schedule'], env));

    // Craft a realistic pre-restore upgrade journal whose restored state represents an older OpenClaw release
    // (without mine-host.mjs and without schedule.mjs) that originally had only pre-pin.
    const curState = readJson(paths.state);
    const oldState = {
      ...curState,
      harnesses: { openclaw: { state_dir: path.join(root, 'oc-state') } },
      openclaw_pins: { main: { catalog: pinCatalog, home: gbrainDir, pins: [{ name: 'pre-pin' }] } },
    };
    const newState = {
      ...oldState,
      openclaw_pins: { main: { catalog: pinCatalog, home: gbrainDir, pins: [{ name: 'pre-pin' }, { name: 'new-pin' }] } },
    };
    writeJson(paths.state, newState);

    // Put a live host launcher + live sync launcher on disk, and pre-sync/pre-host-capture backups in the journal.
    writeHostLauncher(paths, env, { bun: process.execPath, expectedSetup: newState.harnesses.openclaw });
    expect(hostLauncherKind(paths)).toBe('live');
    writeSyncLauncher(paths, env, { bun: process.execPath, force: true });
    expect(syncLauncherKind(paths)).toBe('live');
    updateSyncState(paths, env, (s) => {
      s.schedule = { enabled: true, backend: 'cron', tag: 'test-tag', interval_hours: 6, launcher: path.join(paths.gskills, 'bin', 'gskills-sync') };
      return s;
    });

    const curReceipt = readJson(paths.receipt);
    const newReceipt = { ...curReceipt, source: { kind: 'release', tag: 'v2.0.0', commit: 'deadbeef00001111222233334444555566667777' } };
    writeJson(paths.receipt, newReceipt);

    // Backups: old state.json (pre-pin only), old receipt, and old app dir lacking mine-host.mjs & schedule.mjs.
    const jId = 'upgrade-' + mode;
    const bakRoot = path.join(paths.journalDir, jId, 'backup');
    fs.mkdirSync(bakRoot, { recursive: true });
    const stateBak = path.join(bakRoot, 'state.json');
    const receiptBak = path.join(bakRoot, 'receipt.json');
    const oldMineHost = path.join(paths.app, 'lib', 'install', 'mine-host.mjs');
    const oldSchedule = path.join(paths.app, 'lib', 'install', 'schedule.mjs');
    writeJson(stateBak, oldState);
    writeJson(receiptBak, curReceipt);

    const extraFile = path.join(paths.gskills, 'after-state.txt');
    fs.writeFileSync(extraFile, 'new-install-file');

    // Note reverse restore order: touched is restored from last -> first, so state.json at the end is restored FIRST.
    const touched = [
      { path: extraFile, existed: false, after: pathDigest(extraFile) },
      ...(stripAppModules ? [
        { path: oldMineHost, existed: false, after: pathDigest(oldMineHost) },
        { path: oldSchedule, existed: false, after: pathDigest(oldSchedule) },
      ] : []),
      { path: paths.receipt, existed: true, backup: receiptBak, after: pathDigest(paths.receipt) },
      { path: paths.state, existed: true, backup: stateBak, after: pathDigest(paths.state) },
    ];
    const ops = mode === 'incomplete'
      ? [{ id: 'op-unhandled-1', kind: 'muse_plugin_detach', target: '/muse-test', status: 'applied', inverse_argv: ['muse', 'detach'] }]
      : [];
    writeJson(paths.journal, {
      schema_version: 1,
      id: jId,
      status: 'complete',
      openclaw: newState.harnesses.openclaw,
      steps: ['skills', 'state'],
      touched,
      ops,
    });

    const runUndo = (extra = []) => (useInstaller
      ? install(REPO, ['--rollback', '--json', ...extra], env)
      : gskills(['rollback', '--json', ...extra], env));

    if (mode === 'uninterrupted') {
      ok(runUndo());
    } else if (mode === 'incomplete') {
      // Attempt 1 restores files (state.json now has pre-pin only!) and stops on unhandled op.
      const err1 = refuse(runUndo(), 'GSKILLS_PARTIAL_INSTALL');
      expect(err1.context?.unhandled_ops?.[0]?.id).toBe('op-unhandled-1');
      const jMid = readJson(paths.journal);
      expect(jMid.status).toBe('rollback_incomplete');
      // Minimal cleanup metadata captured before restore, with no secret/whole-config dump.
      expect(jMid.rollback_cleanup?.openclaw_pins?.main?.pins?.map(p => p.name)).toEqual(['pre-pin', 'new-pin']);
      expect(jMid.rollback_cleanup?.launcher_existed_before).toBe(true);
      expect(jMid.rollback_cleanup?.receipt_source?.commit).toBe('deadbeef00001111222233334444555566667777');
      expect(Object.keys(jMid.rollback_cleanup).sort()).toEqual([
        'gbrain_hint', 'launcher_existed_before', 'openclaw_pins', 'plugin_edit_baseline', 'receipt_source', 'restored_plugin_hosts',
      ]);
      // State on disk is ALREADY restored to oldState (only pre-pin) before Attempt 2 runs!
      expect(readJson(paths.state).openclaw_pins.main.pins.map(p => p.name)).toEqual(['pre-pin']);
      // Attempt 2 completes with --host-steps-done using persisted pre-restore cleanup inputs.
      ok(runUndo(['--host-steps-done']));
      // Attempt 3 refuses cleanly with exit 2 (no double effects).
      const alreadyInc = runUndo();
      expect(alreadyInc.status, alreadyInc.out).toBe(2);
      expect(jsonError(alreadyInc)?.code).toBe('GSKILLS_USAGE');
    } else if (mode === 'retry') {
      // Make extraFile fail on Attempt 1 by making its parent read-only AFTER state.json is restored?
      // Even cleaner & deterministic: replace extraFile with a non-removable dir on Attempt 1 or block via chmod 0o500 on a subdir!
      const blockerDir = path.join(paths.gskills, 'retry-sub');
      fs.mkdirSync(blockerDir, { mode: 0o700 });
      const blockedFile = path.join(blockerDir, 'file.txt');
      fs.writeFileSync(blockedFile, 'temp');
      const j0 = readJson(paths.journal);
      j0.touched[0] = { path: blockedFile, existed: false, after: pathDigest(blockedFile) };
      writeJson(paths.journal, j0);
      fs.chmodSync(blockerDir, 0o500);
      try {
        const err1 = refuse(runUndo(), 'GSKILLS_ROLLBACK_BLOCKED');
        expect(err1.side_effects).toBe('partial');
      } finally {
        fs.chmodSync(blockerDir, 0o700);
      }
      // state.json was already restored on Attempt 1 (pre-pin only) while journal is rolling_back with rollback_cleanup saved!
      expect(readJson(paths.journal).status).toBe('rolling_back');
      expect(readJson(paths.state).openclaw_pins.main.pins.map(p => p.name)).toEqual(['pre-pin']);
      // Attempt 2 retries and completes cleanup using Attempt 1's persisted pre-restore snapshot.
      ok(runUndo());
      const alreadyRet = runUndo();
      expect(alreadyRet.status, alreadyRet.out).toBe(2);
      expect(jsonError(alreadyRet)?.code).toBe('GSKILLS_USAGE');
    }

    return {
      pins: readJson(path.join(gbrainDir, 'pins-' + pinCatalog + '.json')),
      launcherKind: hostLauncherKind(paths),
      syncLauncher: syncLauncherKind(paths),
      holdCommit: readSyncState(paths, env).rollback_hold?.commit ?? null,
      journalStatus: readJson(paths.journal).status,
    };
  };

  // install.mjs --rollback runs from the source tree, so even a cross-version downgrade that
  // removes mine-host.mjs and schedule.mjs from paths.app can resume cleanly across all three modes.
  const instBase = runScenario('uninterrupted', true, { stripAppModules: true });
  expect(instBase.pins).toEqual(['pre-pin']);
  expect(instBase.launcherKind).toBe('rollback-stub');
  expect(instBase.holdCommit).toBe('deadbeef00001111222233334444555566667777');
  expect(instBase.journalStatus).toBe('rolled_back');
  expect(runScenario('incomplete', true, { stripAppModules: true })).toEqual(instBase);
  expect(runScenario('retry', true, { stripAppModules: true })).toEqual(instBase);

  // gskills rollback runs from paths.app: uninterrupted downgrade stubs removed host/sync launchers,
  // and same-version interrupted retry / --host-steps-done preserve identical cleanup outcomes.
  const cliDowngrade = runScenario('uninterrupted', false, { stripAppModules: true });
  expect(cliDowngrade).toEqual(instBase);
  const cliBase = runScenario('uninterrupted', false, { stripAppModules: false });
  expect(cliBase.pins).toEqual(['pre-pin']);
  expect(cliBase.holdCommit).toBe('deadbeef00001111222233334444555566667777');
  expect(cliBase.journalStatus).toBe('rolled_back');
  expect(runScenario('incomplete', false, { stripAppModules: false })).toEqual(cliBase);
  expect(runScenario('retry', false, { stripAppModules: false })).toEqual(cliBase);
}, 120_000);

test('interrupted Codex migration rollback eligibility and malformed journal shapes hold consistently across both entry points', () => {
  const setupMigFixture = (label) => {
    const root = testDir('codex-mig-elig-' + label);
    const shim = shimBin(root, { codex: '#!/bin/sh\nexit 0\n' });
    const env = makeEnv(root, { PATH: shim + ':' + process.env.PATH, GSKILLS_STATE_ROOT: path.join(root, 'resolver') });
    ok(install(REPO, ['--standalone', '--harness', 'codex', '--yes'], env));
    const paths = gskillsPaths(env);

    // Edit an installed skill so saveBeforeRestore() would create ~/.gskills/mine if it erroneously ran.
    const anySkill = fs.readdirSync(paths.skills).find((d) => fs.existsSync(path.join(paths.skills, d, 'SKILL.md')));
    if (anySkill) fs.appendFileSync(path.join(paths.skills, anySkill, 'SKILL.md'), '\n# local edit\n');
    expect(fs.existsSync(paths.mine)).toBe(false);

    const migId = 'mig-interrupted-' + label;
    const backupDir = path.join(paths.gskills, 'migrations', migId);
    const symlinksDir = path.join(backupDir, 'symlinks');
    fs.mkdirSync(symlinksDir, { recursive: true, mode: 0o700 });
    const targetSkill = path.join(root, 'ext-skill');
    fs.mkdirSync(targetSkill, { recursive: true });
    fs.writeFileSync(path.join(targetSkill, 'SKILL.md'), '# external skill\n');
    const origLink = path.join(root, 'home', '.codex', 'skills', 'ext-skill');
    fs.mkdirSync(path.dirname(origLink), { recursive: true });
    const backupLink = path.join(symlinksDir, 'ext-skill');
    fs.symlinkSync(targetSkill, backupLink);
    const manifestPath = path.join(backupDir, 'manifest.json');
    writeJson(manifestPath, {
      schema_version: 1,
      id: migId,
      status: 'in_progress',
      symlinks: [{ skill: 'ext-skill', original_path: origLink, link_target: targetSkill, backup_link_path: backupLink }],
    });
    const ptrPath = path.join(paths.gskills, 'codex-migration-active.json');
    writeJson(ptrPath, { migration_id: migId, backup_dir: backupDir, manifest_path: manifestPath });
    return { root, env, paths, origLink, targetSkill, ptrPath, manifestPath };
  };

  const runUndo = (useInstaller, env, args = []) => (useInstaller
    ? install(REPO, ['--rollback', '--json', ...args], env)
    : gskills(['rollback', '--json', ...args], env));

  // 1) Absent and settled (rolled_back, complete w/ different migration id, legacy done) journals:
  //    - --host-steps-done and --host-steps-done --dry-run refuse with exit 2 GSKILLS_USAGE (no link/pointer/mine mutations).
  //    - --dry-run previews without mutating link/pointer/mine.
  //    - plain rollback recovers the interrupted Codex symlink and clears pointer.
  const settledModes = [
    ['absent', (f) => fs.rmSync(f.paths.journal, { force: true })],
    ['rolled_back', (f) => writeJson(f.paths.journal, { schema_version: 1, id: 'old-rb', status: 'rolled_back', touched: [] })],
    ['complete_other', (f) => writeJson(f.paths.journal, { schema_version: 1, id: 'old-ok', status: 'complete', touched: [], codex_migration: { id: 'other-mig' } })],
    ['legacy_done', (f) => writeJson(f.paths.journal, { schema_version: 1, id: 'old-done', status: 'done', steps: [], touched: [] })],
  ];
  for (const useInstaller of [false, true]) {
    for (const [label, setJournal] of settledModes) {
      const f = setupMigFixture(label + '-' + (useInstaller ? 'inst' : 'cli'));
      setJournal(f);

      for (const badArgs of [['--host-steps-done', '--dry-run'], ['--host-steps-done']]) {
        const res = runUndo(useInstaller, f.env, badArgs);
        expect(res.status, label + ' ' + badArgs.join(' ') + ': ' + res.out).toBe(2);
        expect(jsonError(res)?.code).toBe('GSKILLS_USAGE');
        expect(jsonError(res)?.side_effects).toBe('none');
        expect(fs.lstatSync(f.origLink, { throwIfNoEntry: false })).toBeUndefined();
        expect(fs.existsSync(f.ptrPath)).toBe(true);
        expect(fs.existsSync(f.paths.mine)).toBe(false);
      }

      // Dry-run previews recovery with zero writes.
      const dry = runUndo(useInstaller, f.env, ['--dry-run']);
      ok(dry);
      expect(dry.stdout).toContain('would recover interrupted Codex migration');
      expect(fs.lstatSync(f.origLink, { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.existsSync(f.ptrPath)).toBe(true);
      expect(fs.existsSync(f.paths.mine)).toBe(false);

      // Legitimate interrupted recovery restores the symlink and clears the pointer.
      ok(runUndo(useInstaller, f.env));
      const linkStat = fs.lstatSync(f.origLink, { throwIfNoEntry: false });
      expect(linkStat?.isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(f.origLink)).toBe(f.targetSkill);
      expect(fs.existsSync(f.ptrPath)).toBe(false);
    }

    // 2) Legitimately rollback_incomplete journal + active migration pointer:
    //    - --host-steps-done --dry-run refuses with exit 2 GSKILLS_USAGE (zero mutations).
    //    - --host-steps-done completes rollback and restores the active Codex migration symlink.
    const fInc = setupMigFixture('inc-' + (useInstaller ? 'inst' : 'cli'));
    writeJson(fInc.paths.journal, {
      schema_version: 1,
      id: 'inc-mig',
      status: 'rollback_incomplete',
      rollback_incomplete: true,
      touched_restored: true,
      touched: [],
      ops: [{ id: 'op-1', kind: 'muse_plugin_detach', target: '/muse-x', status: 'applied', inverse_argv: ['muse', 'detach'] }],
      unhandled_ops: [{ id: 'op-1', kind: 'muse_plugin_detach', target: '/muse-x', inverse_argv: ['muse', 'detach'] }],
    });
    const incDry = runUndo(useInstaller, fInc.env, ['--host-steps-done', '--dry-run']);
    expect(incDry.status, incDry.out).toBe(2);
    expect(jsonError(incDry)?.code).toBe('GSKILLS_USAGE');
    expect(fs.lstatSync(fInc.origLink, { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.existsSync(fInc.ptrPath)).toBe(true);
    expect(readJson(fInc.paths.journal).status).toBe('rollback_incomplete');

    ok(runUndo(useInstaller, fInc.env, ['--host-steps-done']));
    expect(readJson(fInc.paths.journal).status).toBe('rolled_back');
    expect(fs.lstatSync(fInc.origLink, { throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
    expect(fs.existsSync(fInc.ptrPath)).toBe(false);

    // 3) Untrusted journal (corrupt JSON, symlink, unknown status, malformed shapes) + active migration pointer:
    //    - NEVER enters interruptedOnly; fails closed on BOTH entry points with GSKILLS_PARTIAL_INSTALL, zero mutations.
    const badJournals = [
      ['corrupt', (p) => fs.writeFileSync(p, '{not-json')],
      ['symlink', (p) => { const t = p + '.target'; writeJson(t, { schema_version: 1, id: 's', status: 'complete', touched: [] }); fs.symlinkSync(t, p); }],
      ['unknown_status', (p) => writeJson(p, { schema_version: 1, id: 'u', status: 'mystery', touched: [] })],
      ['null_root', (p) => fs.writeFileSync(p, 'null')],
      ['array_root', (p) => fs.writeFileSync(p, '[]')],
      ['missing_touched', (p) => writeJson(p, { schema_version: 1, id: 'm', status: 'complete' })],
      ['non_array_touched', (p) => writeJson(p, { schema_version: 1, id: 'm2', status: 'complete', touched: 'bad' })],
      ['bad_touched_entry', (p) => writeJson(p, { schema_version: 1, id: 'm3', status: 'complete', touched: [null] })],
      ['bad_unhandled_ops', (p) => writeJson(p, { schema_version: 1, id: 'm4', status: 'rollback_incomplete', touched_restored: true, unhandled_ops: 'bad' })],
      ['bad_ops', (p) => writeJson(p, { schema_version: 1, id: 'm5', status: 'complete', touched: [], ops: 'bad' })],
      ['bad_cleanup', (p) => writeJson(p, { schema_version: 1, id: 'm6', status: 'complete', touched: [], rollback_cleanup: 'bad' })],
    ];
    for (const [bLabel, writeBad] of badJournals) {
      const fBad = setupMigFixture('bad-' + bLabel + '-' + (useInstaller ? 'inst' : 'cli'));
      fs.rmSync(fBad.paths.journal, { force: true });
      writeBad(fBad.paths.journal);

      // Malformed shapes never throw raw TypeError in takeLock / doctor / status.
      if (!useInstaller) {
        let lockErr = null;
        try { const u = takeLock(fBad.paths, fBad.env); u(); } catch (e) { lockErr = e; }
        expect(lockErr?.code, bLabel + ' takeLock').toBe('GSKILLS_PARTIAL_INSTALL');
        expect(lockErr?.side, bLabel + ' takeLock').toBe('none');
        expect(doctor(fBad.paths, fBad.env).code, bLabel + ' doctor').toBe('GSKILLS_PARTIAL_INSTALL');
        const stRes = gskills(['status', '--json'], fBad.env);
        ok(stRes);
        expect(JSON.parse(stRes.stdout).rollback?.status, bLabel + ' status').toBe('untrusted');
      }

      for (const extraArgs of [[], ['--host-steps-done']]) {
        const res = runUndo(useInstaller, fBad.env, extraArgs);
        const err = refuse(res, 'GSKILLS_PARTIAL_INSTALL');
        expect(err.side_effects, bLabel).toBe('none');
        expect(err.context?.reason, bLabel).toBe('untrusted_journal');
        expect(fs.lstatSync(fBad.origLink, { throwIfNoEntry: false })).toBeUndefined();
        expect(fs.existsSync(fBad.ptrPath)).toBe(true);
        expect(fs.existsSync(fBad.paths.mine)).toBe(false);
      }

      const dryBad = runUndo(useInstaller, fBad.env, ['--host-steps-done', '--dry-run']);
      expect(dryBad.status, bLabel + ' hsd dry-run').toBe(2);
      expect(jsonError(dryBad)?.code).toBe('GSKILLS_USAGE');
      expect(fs.lstatSync(fBad.origLink, { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.existsSync(fBad.ptrPath)).toBe(true);
      expect(fs.existsSync(fBad.paths.mine)).toBe(false);
    }
  }
}, 180_000);

test('shared journal contract enforces OpenClaw stage-0 vs host capture, legacy complete+incomplete recovery, resume non-mutation, and under-lock TOCTOU checks', () => {
  const makeOcFixture = (label) => {
    const root = testDir('shared-jrn-oc-' + label);
    const src = makeSource(root, 'skills-v1');
    const ocState = path.join(root, 'oc-state');
    const wsMain = path.join(root, 'ws-main');
    fs.mkdirSync(path.join(wsMain, 'skills', 'host-sk'), { recursive: true });
    fs.writeFileSync(path.join(wsMain, 'skills', 'host-sk', 'SKILL.md'), '---\nname: host-sk\ndescription: host skill\n---\nHost v1.\n');
    fs.mkdirSync(ocState, { recursive: true });
    fs.writeFileSync(path.join(ocState, 'openclaw.json'), JSON.stringify({
      agents: { list: [{ id: 'main', default: true, workspace: wsMain }] },
      skills: { load: { extraDirs: [] } },
    }, null, 2));
    const binDir = path.join(root, 'oc-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const ocBin = path.join(binDir, 'openclaw');
    fs.writeFileSync(ocBin, `#!${process.execPath}
const args = process.argv.slice(2);
const fs = require('node:fs');
const cfgPath = process.env.OPENCLAW_STATE_DIR + '/openclaw.json';
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
if (args[0] === '--version') { console.log('2026.9.24'); process.exit(0); }
if (args[0] === 'agents' && args[1] === 'list') { console.log(JSON.stringify(cfg.agents.list)); process.exit(0); }
if (args[0] === 'skills' && args[1] === 'list') { console.log(JSON.stringify({ skills: [] })); process.exit(0); }
if (args[0] === 'config' && args[1] === 'get') {
  if (args[2] === 'agents') { console.log(JSON.stringify(cfg.agents)); process.exit(0); }
  if (args[2] === 'skills.load.extraDirs') { console.log(JSON.stringify(cfg.skills?.load?.extraDirs ?? [])); process.exit(0); }
  console.log('null'); process.exit(0);
}
if (args[0] === 'config' && args[1] === 'set') {
  if (args[2] === 'skills.load.extraDirs') { cfg.skills = cfg.skills || {}; cfg.skills.load = cfg.skills.load || {}; cfg.skills.load.extraDirs = JSON.parse(args[3]); fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2)); }
  process.exit(0);
}
process.exit(0);
`);
    fs.chmodSync(ocBin, 0o755);
    const env = makeEnv(root, {
      PATH: binDir + ':' + process.env.PATH,
      OPENCLAW_STATE_DIR: ocState,
      GSKILLS_STATE_ROOT: path.join(root, 'resolver'),
    });
    ok(install(src, ['--harness', 'openclaw', '--yes'], env));
    const paths = gskillsPaths(env);
    const stockSkill = fs.readdirSync(paths.skills).find((d) => fs.existsSync(path.join(paths.skills, d, 'SKILL.md')));
    fs.appendFileSync(path.join(paths.skills, stockSkill, 'SKILL.md'), '\n# edited stock skill\n');
    fs.writeFileSync(path.join(wsMain, 'skills', 'host-sk', 'SKILL.md'), '---\nname: host-sk\ndescription: host skill\n---\nHost v2.\n');
    return { root, src, env, paths, stockSkill };
  };

  const stockInMineMain = (paths, name) => {
    if (!fs.existsSync(path.join(paths.mine, '.git'))) return false;
    const r = cp.spawnSync('git', ['-C', paths.mine, 'ls-tree', '--name-only', 'refs/heads/main', 'skills/'], { encoding: 'utf8' });
    return r.status === 0 && r.stdout.includes('skills/' + name);
  };

  // Table-driven OpenClaw mine save contract:
  // - Control absent/settled: both stock Stage-0 save and independent host capture run.
  // - Untrusted/malformed/unknown-status (including complete + bad fields, empty touched object, unknown status + rollback_incomplete):
  //   stock Stage-0 save is blocked (not committed to main), independent host capture STILL succeeds, and command fails with GSKILLS_PARTIAL_INSTALL.
  // - Valid legacy complete + rollback_incomplete: recognized as requiring recovery (never classified corrupt, never silently bypassed, recoverable via --host-steps-done).
  const cases = [
    { label: 'absent', doc: null, expectInspect: 'null', expectExit: 0, expectStock: true, expectHost: true },
    { label: 'settled-complete', doc: { schema_version: 1, id: 'ok-1', status: 'complete', touched: [] }, expectInspect: 'complete', expectExit: 0, expectStock: true, expectHost: true },
    { label: 'bad-complete-inc-str', doc: { schema_version: 1, id: 'x', status: 'complete', rollback_incomplete: true, unhandled_ops: 'bad' }, expectInspect: 'undefined', expectExit: 1, expectStock: false, expectHost: true },
    { label: 'bad-complete-touched-str', doc: { schema_version: 1, id: 'x', status: 'complete', touched: 'bad' }, expectInspect: 'undefined', expectExit: 1, expectStock: false, expectHost: true },
    { label: 'bad-complete-touched-emptyobj', doc: { schema_version: 1, id: 'x', status: 'complete', touched: [{}] }, expectInspect: 'undefined', expectExit: 1, expectStock: false, expectHost: true },
    { label: 'bad-complete-touched-blankpath', doc: { schema_version: 1, id: 'x', status: 'complete', touched: [{ path: '   ' }] }, expectInspect: 'undefined', expectExit: 1, expectStock: false, expectHost: true },
    { label: 'bad-mystery-inc', doc: { schema_version: 1, id: 'x', status: 'mystery', rollback_incomplete: true, unhandled_ops: [] }, expectInspect: 'undefined', expectExit: 1, expectStock: false, expectHost: true },
    { label: 'bad-mystery-restore', doc: { schema_version: 1, id: 'x', status: 'mystery', touched: [{ path: '/a', catalog_restore: true }] }, expectInspect: 'undefined', expectExit: 1, expectStock: false, expectHost: true },
    { label: 'legacy-complete-inc-valid', doc: { schema_version: 1, id: 'leg-1', status: 'complete', rollback_incomplete: true, touched_restored: true, touched: [], ops: [{ id: 'op-1', kind: 'muse_plugin_detach', target: '/m', status: 'applied' }], unhandled_ops: [{ id: 'op-1', kind: 'muse_plugin_detach', target: '/m' }] }, expectInspect: 'complete', expectExit: 1, expectStock: false, expectHost: false },
  ];

  for (const c of cases) {
    const h = makeOcFixture(c.label);
    if (c.doc === null) fs.rmSync(h.paths.journal, { force: true });
    else writeJson(h.paths.journal, c.doc);

    const inspected = inspectJournal(h.paths);
    const kind = inspected === null ? 'null' : inspected === undefined ? 'undefined' : inspected.status;
    expect(kind, c.label).toBe(c.expectInspect);

    const res = gskills(['mine', 'save', '--json'], h.env);
    expect(res.status, c.label + ': ' + res.out).toBe(c.expectExit);
    expect(stockInMineMain(h.paths, h.stockSkill), c.label + ' stock').toBe(c.expectStock);
    const line = res.stdout.trim().split('\n').reverse().find((l) => l.startsWith('{'));
    const body = line ? JSON.parse(line) : null;
    expect(Boolean(body?.host?.saved?.some((s) => s.name === 'host-sk')), c.label + ' host').toBe(c.expectHost);

    if (c.expectExit !== 0) {
      expect(jsonError(res)?.code, c.label).toBe('GSKILLS_PARTIAL_INSTALL');
    }
    if (c.label === 'legacy-complete-inc-valid') {
      // Valid legacy complete + rollback_incomplete stays recoverable via --host-steps-done on both entry points.
      expect(rollbackIncomplete(inspected)).toBe(true);
      expect(doctor(h.paths, h.env).code).toBe('GSKILLS_PARTIAL_INSTALL');
      ok(gskills(['rollback', '--host-steps-done', '--json'], h.env));
      expect(readJson(h.paths.journal).status).toBe('rolled_back');
    }
  }

  // Resume non-mutation: malformed failed/running journals missing touched/steps fail closed with zero disk mutation.
  const { paths, env } = fixture();
  for (const badResume of [
    { schema_version: 1, id: 'bad-res-1', status: 'failed' },
    { schema_version: 1, id: 'bad-res-2', status: 'running', touched: [] },
    { schema_version: 1, id: 'bad-res-3', status: 'mystery', rollback_incomplete: true, unhandled_ops: [] },
  ]) {
    writeJson(paths.journal, badResume);
    const before = fs.readFileSync(paths.journal, 'utf8');
    const res = install(REPO, ['--resume', '--json'], env);
    const err = refuse(res, 'GSKILLS_PARTIAL_INSTALL');
    expect(err.side_effects).toBe('none');
    expect(err.context?.reason).toBe('untrusted_journal');
    expect(fs.readFileSync(paths.journal, 'utf8')).toBe(before);
  }

  // Under-lock TOCTOU check: readRollbackJournal rejects concurrent journal swap/appearance and fails closed on corruption.
  writeJson(paths.journal, { schema_version: 1, id: 'id-b', status: 'complete', touched: [] });
  expect(() => readRollbackJournal(paths, 'id-a')).toThrow(/Another gskills command finished/);
  expect(() => readRollbackJournal(paths, null)).toThrow(/Another gskills command finished/);
  expect(readRollbackJournal(paths, 'id-b')?.id).toBe('id-b');
  fs.writeFileSync(paths.journal, '{corrupt');
  expect(readRollbackJournal(paths, 'id-b')).toBeUndefined();
}, 180_000);


