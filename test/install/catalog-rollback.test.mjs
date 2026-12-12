import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { catalogFiles, isCatalog, withCatalogLeases } from '../../lib/install/catalog-rollback.mjs';
import { Journal, journalUnsettled, rollback, rollbackIncomplete, rollbackInProgress } from '../../lib/install/journal.mjs';
import { saveFirst, takeLock } from '../../lib/install/main.mjs';
import { autoCaptureOpenclaw, sessionSave } from '../../lib/install/mine.mjs';
import { reindexStandaloneCatalogs } from '../../lib/install/resolver.mjs';
import { newSyncId, syncPaths } from '../../lib/install/sync-state.mjs';
import { gskillsPaths, pathDigest, shellQuote, writeJson } from '../../lib/install/util.mjs';
import { releaseLease, tryAcquireLease } from '../../packages/core/src/resolver/lock.ts';
import { encodeVectors } from '../../packages/core/src/resolver/vectors.ts';
import { REPO, fireHook, gskills, install, jsonError, makeEnv, readJson, run, shimBin, testDir, whichReal } from './helpers.mjs';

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
