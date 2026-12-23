import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(60_000);
import fs from 'node:fs';
import path from 'node:path';
import { gskillsPaths, readJson } from '../../lib/install/util.mjs';
import { inspectMuseLauncher } from '../../lib/install/muse.mjs';
import {
  ALL_HARNESS_BINS,
  bun,
  filteredPath,
  gskills,
  install,
  jsonError,
  makeEnv,
  makeSource,
  REPO,
  run,
  shimBin,
  testDir,
} from './helpers.mjs';

const MUSE_STANDIN = path.join(REPO, 'test', 'install', 'stand-ins', 'muse.mjs');
const CLAUDE_STANDIN = path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs');

function makeStandaloneSource(root, fixture = 'skills-v1', opts = {}) {
  const src = makeSource(root, fixture, opts);
  const skills = {};
  for (const ent of fs.readdirSync(path.join(src, 'skills'), { withFileTypes: true })) {
    if (ent.isDirectory()) skills[ent.name] = { brain_mode: 'none' };
  }
  fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ skills }, null, 2) + '\n');
  return src;
}

function makeMuseShim(root, name = 'bin-m') {
  return shimBin(path.join(root, name), {
    muse: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(MUSE_STANDIN) + ' "$@"',
  });
}

function makeColdMuseLauncher(root, markerFile, name = 'bin-cold-muse') {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  // Matches real Muse v4 launcher header (muse-code/launcher-4) without .muse-version / muse-bin-*.
  const script = [
    '#!/usr/bin/env bash',
    '# muse-code/launcher-4',
    'touch ' + JSON.stringify(markerFile),
    'echo "muse: installed binary is missing; rerun the installer" >&2',
    'exit 1',
    '',
  ].join('\n');
  const bin = path.join(dir, 'muse');
  fs.writeFileSync(bin, script, { mode: 0o755 });
  return { dir, bin };
}

function museEnv(root, binDir, extra = {}) {
  const basePath = filteredPath(process.env.PATH || '', ALL_HARNESS_BINS);
  return makeEnv(root, { PATH: (binDir ? binDir + ':' : '') + basePath, ...extra });
}

describe('Muse Code cold v4 launcher protection', () => {
  test('installing twice, asking for the removed rollback, and going back all keep the Muse hooks', () => {
    const root = testDir('muse-hooks-stay'), env = museEnv(root, makeMuseShim(root));
    const settings = gskillsPaths(env).museSettings, args = ['--standalone', '--harness', 'muse', '--resolver-only=muse', '--yes'];
    const v1 = makeStandaloneSource(root), v2 = makeStandaloneSource(root, 'skills-v2');
    const installs = (src) => {
      const r = install(src, args, env);
      expect(r.status, r.out).toBe(0);
      return readJson(settings).hooks;
    };
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, '{ "theme": "dark" }\n');
    const hooks = installs(v1);
    expect(JSON.stringify(hooks)).toContain('gskills');
    expect(installs(v1)).toEqual(hooks);
    const before = fs.readFileSync(settings, 'utf8');
    expect(gskills(['rollback'], env).status).not.toBe(0);
    expect(install(v1, ['--rollback'], env).status).not.toBe(0);
    expect(fs.readFileSync(settings, 'utf8')).toBe(before);
    const otherBun = path.join(root, 'other-bun');
    fs.mkdirSync(otherBun);
    fs.copyFileSync(fs.realpathSync(bun()), path.join(otherBun, 'bun'));
    fs.chmodSync(path.join(otherBun, 'bun'), 0o755);
    const stopped = run(bun(), ['--preload', path.join(REPO, 'test', 'install', 'interrupt.mjs'), path.join(v1, 'install.mjs'), ...args], { ...env, PATH: otherBun + ':' + env.PATH, GSKILLS_TEST_INTERRUPT_STEP: 'verify', GSKILLS_TEST_INTERRUPT_AT: 'start' });
    expect(stopped.status, stopped.out).toBeNull();
    fs.writeFileSync(settings, JSON.stringify({ ...readJson(settings), mine: 'added after the stop' }));
    expect(installs(v1)).toEqual(hooks);
    expect(gskills(['rollback'], env).status).not.toBe(0);
    expect(Object.keys(installs(v2))).toEqual(Object.keys(hooks));
    expect(installs(v1)).toEqual(hooks);
    expect(readJson(settings)).toMatchObject({ theme: 'dark', mine: 'added after the stop' });
  });

  test('reinstall repairs a registered but missing Muse package without enabling it', () => {
    const root = testDir('muse-repair-cache'), bin = makeMuseShim(root), env = museEnv(root, bin);
    const paths = gskillsPaths(env), src = makeStandaloneSource(root), args = ['--harness', 'muse', '--yes'];
    expect(install(src, args, env).status).toBe(0);
    expect(run(path.join(bin, 'muse'), ['plugins', 'disable', 'gsk'], env).status).toBe(0);
    const before = readJson(paths.state).harnesses.muse;
    fs.rmSync(before.installed_path, { recursive: true });
    const repair = install(src, args, env);
    expect(repair.status, repair.out).toBe(0);
    const after = readJson(paths.state).harnesses.muse;
    expect(after.enabled).toBe(false);
    expect(after.package_digest).toBe(before.package_digest);
    expect(fs.existsSync(path.join(after.installed_path, '.claude-plugin/plugin.json'))).toBe(true);
  });

  test('the next install finishes the recorded detach and restores a user disable after a stopped reinstall', () => {
    const root = testDir('muse-again-intent');
    const src = makeStandaloneSource(root);
    const bin = shimBin(path.join(root, 'bin'), {
      grok: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(path.join(REPO, 'test/install/stand-ins/grok.mjs')) + ' "$@"',
      muse: 'if [ -n "$BREAK_MUSE_REINSTALL" ] && { [ "$2" = update ] || [ "$2" = disable ]; }; then exit 1; fi\nexec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(MUSE_STANDIN) + ' "$@"',
    });
    const env = museEnv(root, bin), paths = gskillsPaths(env);
    const first = install(src, ['--harness', 'grok,muse', '--yes'], env);
    expect(first.status, first.out).toBe(0);
    expect(run(path.join(bin, 'muse'), ['plugins', 'disable', 'gsk'], env).status).toBe(0);
    const stop = install(src, ['--harness', 'muse', '--yes'], { ...env, BREAK_MUSE_REINSTALL: '1' });
    expect(stop.status).not.toBe(0);
    expect(readJson(paths.state).harnesses.grok).toBeUndefined();
    expect(readJson(paths.museInstalled).plugins.gsk.enabled).toBe(true);
    const again = install(src, ['--harness', 'muse', '--yes'], env);
    expect(again.status, again.out).toBe(0);
    expect(readJson(paths.museInstalled).plugins.gsk.enabled).toBe(false);
    expect(Object.values(readJson(paths.grokPluginRegistry).repos).some((r) => r.plugins.gsk)).toBe(false);
    expect(gskills(['uninstall', '--yes'], { ...env, XDG_DATA_HOME: path.join(root, 'new-data') }).status).toBe(0);
    expect(readJson(paths.museInstalled).plugins.gsk).toBeUndefined();
  });

  test('a soft failure is tried again by the next install', () => {
    const root = testDir('muse-soft-retry'), src = makeStandaloneSource(root);
    const bin = shimBin(path.join(root, 'bin'), {
      grok: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(path.join(REPO, 'test/install/stand-ins/grok.mjs')) + ' "$@"',
      muse: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(MUSE_STANDIN) + ' "$@"',
    });
    const env = museEnv(root, bin), paths = gskillsPaths(env);
    expect(install(src, ['--yes'], { ...env, FAKE_GROK_FAIL: 'install', FAKE_MUSE_FAIL: 'install' }).status).not.toBe(0);
    const again = install(src, ['--yes'], env);
    expect(again.status, again.out).toBe(0);
    expect(readJson(paths.state).harnesses.grok.status).toBe('active');
    expect(gskills(['doctor'], env).status).toBe(0);
  });

  test('detects cold Muse v4 launcher statically and never invokes it during explicit --harness claude-code or auto-detect', () => {
    const root = testDir('muse-cold');
    const src = makeStandaloneSource(root, 'skills-v1');
    const marker = path.join(root, 'cold-muse-invoked');
    const cold = makeColdMuseLauncher(root, marker);
    expect(inspectMuseLauncher(cold.bin)).toMatchObject({ launcher: true, cold: true });

    const binClaude = shimBin(path.join(root, 'bin-c'), {
      claude: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(CLAUDE_STANDIN) + ' "$@"',
    });
    const envBoth = museEnv(root, binClaude + ':' + cold.dir);

    // 1. Explicit --harness claude-code NEVER invokes cold muse.
    expect(install(src, ['--harness', 'claude-code', '--yes'], envBoth).status).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);

    // 2. Fresh auto-detect prints 1-line cold notice, installs Claude cleanly, and NEVER invokes cold muse!
    const envAuto = museEnv(path.join(root, 'auto'), binClaude + ':' + cold.dir);
    const rAuto = install(src, ['--yes'], envAuto);
    expect(rAuto.status).toBe(0);
    expect(rAuto.out).toContain('Muse Code launcher found but not initialized');
    expect(fs.existsSync(marker)).toBe(false);

    // 3. Explicit --harness muse fails cleanly with GSKILLS_HARNESS_NOT_FOUND and NEVER invokes cold muse!
    const envOnlyCold = museEnv(path.join(root, 'only-cold'), cold.dir);
    const rExplicit = install(src, ['--harness', 'muse', '--yes', '--json'], envOnlyCold);
    expect(rExplicit.status).toBe(1);
    expect(jsonError(rExplicit).code).toBe('GSKILLS_HARNESS_NOT_FOUND');
    expect(jsonError(rExplicit).fix).toContain('muse --version');
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('Muse Code plugin-host lifecycle', () => {
  test('fresh --harness muse validates and installs local bundle with relative cache_path, zero ~/.agents/skills writes, intact lib/ imports, and zero-subprocess status', () => {
    const root = testDir('muse-fresh');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeMuseShim(root);
    const logFile = path.join(root, 'muse-calls.log');
    const env = museEnv(root, bin, { FAKE_MUSE_LOG: logFile });
    const paths = gskillsPaths(env);

    const r = install(src, ['--harness', 'muse', '--yes'], env);
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(paths.home, '.agents', 'skills'))).toBe(false);

    const inst = readJson(paths.museInstalled);
    expect(inst.plugins.gsk).toBeTruthy();
    expect(path.isAbsolute(inst.plugins.gsk.cache_path)).toBe(false);

    const st = readJson(paths.state);
    expect(st.harnesses.muse.status).toBe('active');
    expect(st.harnesses.muse.version).toBe('1.4.25');
    expect(fs.existsSync(path.join(st.harnesses.muse.installed_path, 'lib'))).toBe(true);
    expect(fs.existsSync(path.join(st.harnesses.muse.installed_path, 'config'))).toBe(true);

    // Verify validate + install were both invoked.
    const calls = fs.readFileSync(logFile, 'utf8');
    expect(calls).toContain('"validate"');
    expect(calls).toContain('"install"');

    // Clear log and verify gskills status makes ZERO subprocess calls.
    fs.writeFileSync(logFile, '');
    const stOut = gskills(['status', '--json'], env);
    expect(stOut.status).toBe(0);
    expect(fs.readFileSync(logFile, 'utf8')).toBe('');
    const stDoc = JSON.parse(stOut.stdout);
    expect(stDoc.harnesses.muse.effective_level).toBe(0);
    expect(stDoc.harnesses.muse.status).toBe('active');
    expect(stDoc.harnesses.muse.guard.state).toBe('not_applied');
  });

  test('updates via muse plugins update --json and preserves user plugin disablement', () => {
    const root = testDir('muse-update-disabled');
    const src1 = makeStandaloneSource(root, 'skills-v1', { name: 'v1' });
    const src2 = makeStandaloneSource(root, 'skills-v2', { name: 'v2' });
    const bin = makeMuseShim(root);
    const env = museEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(src1, ['--harness', 'muse', '--yes'], env).status).toBe(0);
    expect(run(path.join(bin, 'muse'), ['plugins', 'disable', 'gsk', '--json'], env).status).toBe(0);

    const up = install(src2, ['--harness', 'muse', '--yes'], env);
    expect(up.status).toBe(0);

    const inst = readJson(paths.museInstalled);
    expect(inst.plugins.gsk.enabled).toBe(false);
    const st = readJson(paths.state);
    expect(fs.readdirSync(path.join(st.harnesses.muse.installed_path, 'skills'))).toContain('fixture-new-in-v2');

    const doc = JSON.parse(gskills(['doctor', '--json'], env).stdout).doctor;
    expect(doc.plugin_hosts.muse.status).toBe('disabled');
  });

  test('emits explicit 32 KB skills_catalog warning with narrowing guidance during install and doctor', () => {
    const root = testDir('muse-32kb');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeMuseShim(root);
    const env = museEnv(root, bin, { FAKE_MUSE_EXTRA_STARTUP_BYTES: '40000' });

    const r = install(src, ['--harness', 'muse', '--yes'], env);
    expect(r.status).toBe(0);
    expect(r.out).toContain('32 KB');
    expect(r.out).toContain('gskills remove');

    const doc = gskills(['doctor', '--json'], env);
    expect(doc.status).toBe(0);
    const dj = JSON.parse(doc.stdout).doctor;
    expect(dj.plugin_hosts.muse.catalog_over_limit).toBe(true);
    expect(dj.plugin_hosts.muse.warnings.some((w) => w.code === 'muse_catalog_32kb')).toBe(true);
  });

  test('refuses foreign gsk plugin in Muse installed.json (GSKILLS_PLUGIN_CONFLICT) and detects cache edits', () => {
    const root = testDir('muse-foreign');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeMuseShim(root);
    const env = museEnv(root, bin);

    const foreignDir = path.join(root, 'foreign-muse-gsk');
    fs.mkdirSync(path.join(foreignDir, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(foreignDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'gsk', version: '3.0.0' }));
    expect(run(path.join(bin, 'muse'), ['plugins', 'install', foreignDir, '--scope', 'user', '--json'], env).status).toBe(0);

    const r = install(src, ['--harness', 'muse', '--yes', '--json'], env);
    expect(r.status).toBe(1);
    expect(jsonError(r).code).toBe('GSKILLS_PLUGIN_CONFLICT');

    // Clean install in a fresh root and verify edit conflict detection on Muse cache copy.
    const root2 = testDir('muse-edits');
    const env2 = museEnv(root2, bin);
    const paths2 = gskillsPaths(env2);
    expect(install(src, ['--harness', 'muse', '--yes'], env2).status).toBe(0);
    const st2 = readJson(paths2.state);
    fs.appendFileSync(path.join(paths2.skills, 'fixture-plain-helper', 'SKILL.md'), '\n<!-- home edit -->\n');
    fs.appendFileSync(path.join(st2.harnesses.muse.installed_path, 'skills', 'fixture-plain-helper', 'SKILL.md'), '\n<!-- muse edit -->\n');

    const rEdit = install(src, ['--harness', 'muse', '--yes', '--json'], env2);
    expect(rEdit.status).toBe(3);
    expect(jsonError(rEdit).code).toBe('GSKILLS_PLUGIN_EDIT_CONFLICT');
  });

  test('uninstall preserves unrelated Muse plugins and never pass --delete-data', () => {
    const root = testDir('muse-uninstall');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeMuseShim(root);
    const env = museEnv(root, bin, { FAKE_MUSE_FORBID_DELETE_DATA: '1' });
    const paths = gskillsPaths(env);

    expect(install(src, ['--harness', 'muse', '--yes'], env).status).toBe(0);

    // Add user plugin data AND a concurrently installed second Muse plugin.
    const dataFile = path.join(paths.musePlugins, 'data', 'gsk', 'user-note.txt');
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    fs.writeFileSync(dataFile, 'keep me');

    const otherDir = path.join(root, 'other-muse-plugin');
    fs.mkdirSync(path.join(otherDir, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(otherDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'other-muse', version: '1.0.0' }));
    expect(run(path.join(bin, 'muse'), ['plugins', 'install', otherDir, '--scope', 'user', '--json'], env).status).toBe(0);

    // Uninstall without the muse CLI waits, then completes cleanly with it restored.
    const installedPath = readJson(paths.state).harnesses.muse.installed_path;
    const envNoMuse = museEnv(root, '');
    const u1 = gskills(['uninstall', '--yes'], envNoMuse);
    expect(u1.status).toBe(1);
    expect(u1.out).toContain(installedPath);
    expect(readJson(paths.state).harnesses.muse).toBeTruthy();

    const u2 = gskills(['uninstall', '--yes'], env);
    expect(u2.status).toBe(0);
    expect(fs.existsSync(paths.state)).toBe(false);
    expect(fs.readFileSync(dataFile, 'utf8')).toBe('keep me');
    expect(readJson(paths.museInstalled).plugins['other-muse']).toBeTruthy();
  });

  test('doctor reports cli_cold without invoking cold launcher, warns on untested versions, and check --installed covers Muse skills and malformed installed.json', () => {
    const root = testDir('muse-doctor-check');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeMuseShim(root);
    const env = museEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(src, ['--harness', 'muse', '--yes'], env).status).toBe(0);

    // Doctor with cold launcher -> cli_cold and NEVER runs cold launcher.
    const marker = path.join(root, 'doctor-cold-invoked');
    const cold = makeColdMuseLauncher(root, marker, 'bin-cold-doc');
    const envCold = museEnv(root, cold.dir);
    const docCold = gskills(['doctor', '--json'], envCold);
    expect(docCold.status).toBe(0);
    expect(JSON.parse(docCold.stdout).doctor.plugin_hosts.muse.status).toBe('cli_cold');
    expect(fs.existsSync(marker)).toBe(false);

    // A tampered cache is a mismatch even while the launcher is cold.
    const cachedSkill = path.join(readJson(paths.state).harnesses.muse.installed_path, 'skills', 'fixture-plain-helper', 'SKILL.md');
    const cachedText = fs.readFileSync(cachedSkill, 'utf8');
    fs.appendFileSync(cachedSkill, '\ntampered\n');
    const docColdTampered = gskills(['doctor', '--json'], envCold);
    expect(docColdTampered.status).toBe(1);
    expect(JSON.parse(docColdTampered.stdout).doctor.plugin_hosts.muse.status).toBe('mismatch');
    expect(fs.existsSync(marker)).toBe(false);
    fs.writeFileSync(cachedSkill, cachedText);

    // Doctor warns on untested Muse 2.1.0.
    const docFuture = gskills(['doctor', '--json'], { ...env, FAKE_MUSE_VERSION: '2.1.0' });
    expect(docFuture.status).toBe(0);
    expect(JSON.parse(docFuture.stdout).doctor.plugin_hosts.muse.warnings.some((w) => w.code === 'untested_version')).toBe(true);

    // check --installed scans $XDG_CONFIG_HOME/muse/skills and owned gsk plugin with bundled: true.
    fs.mkdirSync(path.join(paths.museSkills, 'personal-muse'), { recursive: true });
    fs.writeFileSync(path.join(paths.museSkills, 'personal-muse', 'SKILL.md'), '---\nname: personal-muse\ndescription: user muse skill\n---\nSafe text.\n');

    const chk = gskills(['check', '--installed', '--json'], env);
    expect(chk.status).toBe(0);
    const doc = JSON.parse(chk.stdout);
    expect(doc.complete).toBe(true);
    expect(doc.skills.some((s) => s.harness === 'muse' && s.scope === 'personal' && s.name === 'personal-muse')).toBe(true);
    expect(doc.skills.some((s) => s.harness === 'muse' && s.scope.startsWith('plugin gsk') && s.name === 'fixture-plain-helper' && s.bundled === true)).toBe(true);

    // Malformed installed.json -> complete: false, exit 8.
    fs.writeFileSync(paths.museInstalled, '{ not valid json');
    const chkBad = gskills(['check', '--installed', '--json'], env);
    expect(chkBad.status).toBe(8);
    expect(JSON.parse(chkBad.stdout).complete).toBe(false);
  });

  test('doctor reports mismatch when live muse plugins list omits gsk and fails closed when muse plugins list fails', () => {
    const root = testDir('muse-doctor-live');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeMuseShim(root);
    const env = museEnv(root, bin);

    expect(install(src, ['--harness', 'muse', '--yes'], env).status).toBe(0);

    // Live listing succeeds cleanly but omits gsk -> doctor must report mismatch (not fall back to installed.json).
    const omitRes = gskills(['doctor', '--json'], { ...env, FAKE_MUSE_OMIT_PLUGIN: 'gsk' });
    expect(omitRes.status).toBe(1);
    const omitDoc = JSON.parse(omitRes.stdout);
    expect(omitDoc.doctor.status).toBe('mismatch');
    expect(omitDoc.doctor.plugin_hosts.muse.status).toBe('mismatch');

    // Live listing fails -> doctor must fail closed with status error (exit 3).
    const failRes = gskills(['doctor', '--json'], { ...env, FAKE_MUSE_FAIL: 'list' });
    expect(failRes.status).toBe(3);
    const failDoc = JSON.parse(failRes.stdout);
    expect(failDoc.doctor.status).toBe('error');
    expect(failDoc.doctor.plugin_hosts.muse.status).toBe('unverified');
  });
});
