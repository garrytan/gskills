import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { dirSource } from '../../lib/install/manifest.mjs';
import { doctor } from '../../lib/install/receipt.mjs';
import { batchTreeEntries, checkUpdates, compareAncestry, DEFAULT_ORIGIN, fetchBranch, fetchRelease, fetchVerifiedTree, INSTALLER_PARTS, isLocalOrigin, localOriginPath, releaseOrigin, resolveEffectiveOrigin, writeTree } from '../../lib/install/release.mjs';
import { gskillsPaths, hashTree, notJunk } from '../../lib/install/util.mjs';
import { bun, commitAll, configSnapshot, git, gskills, install, jsonError, makeLinkedEnv as makeEnv, makeSource, publish, readJson, REPO, run, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

const BOTH = 'claude-code,codex';
const home = (env) => path.join(env.HOME, '.gskills');

const updates = (env) => {
  const r = gskills(['updates', '--json'], env);
  return { status: r.status, u: r.stdout.trim() ? JSON.parse(r.stdout.trim().split('\n').pop()).updates : null, out: r.out };
};

describe('install.mjs --release refuses a release it cannot verify, and changes nothing', () => {
  test('a missing tag, a release with no manifest, an unreachable origin and a timeout each have their own code', () => {
    const root = testDir('release-refuse');
    const env = makeEnv(root);
    const runner = makeSource(root, 'skills-v1', { name: 'runner' });
    const { origin } = publish(root, 'v1.0.0', 'skills-v1');
    git(origin, 'tag', 'v0.9.0', 'HEAD');
    const before = configSnapshot(env);
    const tryRelease = (args, extra = {}) => {
      const r = install(runner, ['--yes', '--harness', 'codex', '--json', ...args], { ...env, ...extra });
      expect(configSnapshot(env)).toEqual(before);
      expect(fs.existsSync(home(env))).toBe(false);
      return { status: r.status, e: jsonError(r), out: r.out };
    };

    let r = tryRelease(['--release', 'v9.9.9', '--origin', origin]);
    expect(r.status).toBe(1);
    expect(r.e).toMatchObject({ code: 'GSKILLS_RELEASE_NOT_FOUND', side_effects: 'none', context: { operation: 'git ls-remote', origin, tag: 'v9.9.9' } });

    r = tryRelease(['--release', 'v0.9.0', '--origin', origin]);
    expect(r.e).toMatchObject({ code: 'GSKILLS_RELEASE_NO_MANIFEST', context: { origin, tag: 'v0.9.0', expected: 'manifest/v0.9.0' } });

    r = tryRelease(['--release', 'v1.0.0', '--origin', 'http://127.0.0.1:9/gskills.git']);
    expect(r.e).toMatchObject({ code: 'GSKILLS_RELEASE_FETCH_FAILED', retries_safe: 3, context: { operation: 'git ls-remote', origin: 'http://127.0.0.1:9/gskills.git', tag: 'v1.0.0', reason: 'unavailable' } });

    r = tryRelease(['--release', 'v1.0.0', '--origin', origin], { PATH: shimBin(root, { git: 'sleep 5' }) + ':' + env.PATH, GSKILLS_FETCH_TIMEOUT_MS: '300' });
    expect(r.e).toMatchObject({ code: 'GSKILLS_RELEASE_FETCH_FAILED', context: { operation: 'git ls-remote', reason: 'timeout' } });

    const withLogin = 'https://' + ['user', 'not-a-password'].join(':') + '@example.invalid/gskills.git';
    r = tryRelease(['--release', 'v1.0.0', '--origin', withLogin]);
    expect(r.e.code).toBe('GSKILLS_USAGE');
    expect(r.out).not.toContain('not-a-password');
    for (const odd of ['https://example.invalid/gskills.git?ref=main', 'https://example.invalid/gskills.git#main']) {
      r = tryRelease(['--release', 'v1.0.0', '--origin', odd]);
      expect(r.e.code).toBe('GSKILLS_USAGE');
      expect(r.e.message).toContain('query or a fragment');
    }
    r = tryRelease(['--release', 'manifest/v1.0.0', '--origin', origin]);
    expect(r.e.code).toBe('GSKILLS_USAGE');
    expect(releaseOrigin('git@example.invalid:gskills.git', {})).toBe('git@example.invalid:gskills.git');
    expect(releaseOrigin('../mirror', {})).toBe(path.resolve('../mirror'));
    expect(() => releaseOrigin('--upload-pack=true:', {})).toThrow('starts with "-"');
  });

  test('a release whose files would land outside its folder is refused before any file is written', () => {
    const root = testDir('release-escape');
    const env = makeEnv(root);
    const runner = makeSource(root, 'skills-v1', { name: 'runner' });
    const origin = path.join(root, 'origin');
    fs.mkdirSync(origin);
    git(origin, 'init', '-q');
    const blob = git(origin, 'hash-object', '-w', path.join(runner, 'levels.json'));
    let tree = run('git', ['-C', origin, 'mktree'], env, { input: '100644 blob ' + blob + '\tescaped-by-release.txt\n' }).stdout.trim();
    for (let i = 0; i < 12; i++) tree = run('git', ['-C', origin, 'mktree'], env, { input: '040000 tree ' + tree + '\t..\n' }).stdout.trim();
    const commit = git(origin, 'commit-tree', tree, '-m', 'escape');
    git(origin, 'tag', 'v1.0.0', commit);
    const file = path.join(root, 'm.json');
    fs.writeFileSync(file, JSON.stringify({ schema_version: 1, installer_min: 1, commit, tag: 'v1.0.0' }));
    git(origin, 'tag', 'manifest/v1.0.0', git(origin, 'hash-object', '-w', file));
    const r = install(runner, ['--yes', '--harness', 'codex', '--json', '--release', 'v1.0.0', '--origin', origin], env);
    expect(r.status).toBe(1);
    expect(jsonError(r)).toMatchObject({ code: 'GSKILLS_RELEASE_DIGEST_MISMATCH', context: { operation: 'release files', expected: 'paths inside the release' } });
    expect(jsonError(r).message).toContain('leave its folder');
    expect(fs.existsSync('/escaped-by-release.txt')).toBe(false);
    expect(fs.existsSync(home(env))).toBe(false);
  });

  test('operating-system clutter is left out of a tracked release listing, and a folder with such a name is not', () => {
    const root = testDir('release-junk');
    const dir = path.join(root, 'repo');
    fs.mkdirSync(path.join(dir, 'skills', 'a', 'Thumbs.db'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills', 'a', 'SKILL.md'), 'a\n');
    fs.writeFileSync(path.join(dir, 'skills', 'a', '.DS_Store'), 'clutter');
    fs.writeFileSync(path.join(dir, 'skills', 'a', 'Thumbs.db', 'notes.txt'), 'mine');
    commitAll(dir);
    expect(dirSource(dir, { tracked: true }).list()).toEqual(['skills/a/SKILL.md', 'skills/a/Thumbs.db/notes.txt']);
    expect(dirSource(dir).list()).toEqual(['skills/a/SKILL.md', 'skills/a/Thumbs.db/notes.txt']);
    expect(Object.keys(hashTree(path.join(dir, 'skills')))).toEqual(['a/SKILL.md', 'a/Thumbs.db/notes.txt']);
    expect([notJunk(path.join(dir, 'skills', 'a', '.DS_Store')), notJunk(path.join(dir, 'skills', 'a', 'Thumbs.db'))]).toEqual([false, true]);
  });

  test('a tracked symlink stops the release listing, since the installer refuses a release that holds one', () => {
    const root = testDir('release-link');
    const dir = path.join(root, 'repo');
    fs.mkdirSync(path.join(dir, 'skills', 'a'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills', 'a', 'SKILL.md'), 'a\n');
    fs.symlinkSync('SKILL.md', path.join(dir, 'skills', 'a', 'README.md'));
    commitAll(dir);
    expect(() => dirSource(dir, { tracked: true })).toThrow(expect.objectContaining({ code: 'GSKILLS_RELEASE_LINKED_FILE' }));
    expect(dirSource(dir).list()).toEqual(['skills/a/README.md', 'skills/a/SKILL.md']);

    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const realGit = run('sh', ['-c', 'command -v git'], process.env).stdout.trim();
    fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\ncase "$*" in *--stage*) printf "100644 0000000000000000000000000000000000000000 0\\tskills/a/SKILL.md\\0"; exit 1;; esac\nexec ' + realGit + ' "$@"\n', { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = bin + ':' + PATH;
    try {
      expect(() => dirSource(dir, { tracked: true })).toThrow(expect.objectContaining({ code: 'GSKILLS_RELEASE_NOT_A_CHECKOUT' }));
    } finally {
      process.env.PATH = PATH;
    }
  });

  test('a moved tag, a wrong commit or manifest digest and an altered entry point are digest mismatches naming expected and actual', () => {
    const root = testDir('release-mismatch');
    const env = makeEnv(root);
    const runner = makeSource(root, 'skills-v1', { name: 'runner' });
    const v1 = publish(root, 'v1.0.0', 'skills-v1');
    const before = configSnapshot(env);
    const tryRelease = (args) => {
      const r = install(runner, ['--yes', '--harness', 'codex', '--json', '--origin', v1.origin, ...args], env);
      expect(r.status).toBe(1);
      expect(configSnapshot(env)).toEqual(before);
      expect(fs.existsSync(home(env))).toBe(false);
      return jsonError(r);
    };

    expect(tryRelease(['--release', 'v1.0.0', '--expect-commit', 'a'.repeat(40)])).toMatchObject({ code: 'GSKILLS_RELEASE_DIGEST_MISMATCH', context: { operation: 'git ls-remote', origin: v1.origin, tag: 'v1.0.0', expected: 'a'.repeat(40), actual: v1.commit } });
    expect(tryRelease(['--release', 'v1.0.0', '--expect-manifest', 'f'.repeat(64)])).toMatchObject({ code: 'GSKILLS_RELEASE_DIGEST_MISMATCH', context: { operation: 'manifest digest', expected: 'f'.repeat(64), actual: v1.sha } });

    fs.appendFileSync(path.join(v1.origin, 'install.mjs'), '\nconsole.log("not the release");\n');
    const moved = commitAll(v1.origin, 'moved');
    git(v1.origin, 'tag', '-f', '-a', 'v1.0.0', '-m', 'moved');
    expect(tryRelease(['--release', 'v1.0.0'])).toMatchObject({ code: 'GSKILLS_RELEASE_DIGEST_MISMATCH', context: { operation: 'manifest commit', expected: v1.commit, actual: moved } });
    expect(tryRelease(['--release', 'v1.0.0', '--expect-commit', v1.commit])).toMatchObject({ code: 'GSKILLS_RELEASE_DIGEST_MISMATCH', context: { operation: 'git ls-remote', expected: v1.commit, actual: moved } });

    const v2 = publish(root, 'v2.0.0', 'skills-v2', { change: (dir) => fs.appendFileSync(path.join(dir, 'install.mjs'), '\n// changed after the manifest was built\n') });
    const e = tryRelease(['--release', 'v2.0.0', '--expect-commit', v2.commit, '--expect-manifest', v2.sha]);
    expect(e).toMatchObject({ code: 'GSKILLS_RELEASE_DIGEST_MISMATCH', context: { operation: 'release files', tag: 'v2.0.0' } });
    expect(e.message).toContain('install.mjs');
    expect(e.context.expected).not.toBe(e.context.actual);
  });

  test('an empty --harness list is a usage refusal', () => {
    const root = testDir('release-harness');
    const env = makeEnv(root);
    const src = makeSource(root, 'skills-v1');
    for (const v of ['', ',', ' , ']) {
      const r = install(src, ['--harness', v, '--json'], env);
      expect(r.status).toBe(2);
      expect(jsonError(r)).toMatchObject({ code: 'GSKILLS_USAGE', message: '--harness needs at least one harness.' });
    }
    expect(fs.existsSync(home(env))).toBe(false);
  });
});

test('the drill: install a release, upgrade, restore the older one and keep an edited skill, on Claude Code and Codex, with no prompts', () => {
  const root = testDir('release-drill');
  const env = makeEnv(root);
  const runner = makeSource(root, 'skills-v1', { name: 'runner' });
  const v1 = publish(root, 'v1.0.0', 'skills-v1');
  const v2 = publish(root, 'v2.0.0', 'skills-v2', { edit: (dir) => {
    fs.writeFileSync(path.join(dir, 'lib', 'only-in-v2.mjs'), 'export const v = 2;\n');
    fs.appendFileSync(path.join(dir, 'lib', 'install', 'errors.mjs'), '\n// the release copy of the installer\n');
  } });
  const paths = gskillsPaths(env);
  const decoy = path.join(root, 'decoy');
  fs.mkdirSync(decoy);
  git(decoy, 'init', '-q');
  const go = (tag, rel) => {
    const r = install(runner, ['--release', tag, '--origin', v1.origin, '--expect-commit', rel.commit, '--expect-manifest', rel.sha, '--yes', '--harness', BOTH], { ...env, GIT_DIR: path.join(decoy, '.git') });
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toContain('Release ' + tag + ' verified');
    expect(r.stdout).toContain('Installed release ' + tag);
    const receipt = readJson(paths.receipt);
    expect(receipt.source).toMatchObject({ kind: 'release', origin: v1.origin, tag, commit: rel.commit, release_commit: rel.commit, manifest_origin: 'release', manifest_sha256: rel.sha });
    expect(fs.readFileSync(paths.manifest, 'utf8')).toBe(rel.text);
    const status = JSON.parse(gskills(['status', '--json'], env).stdout);
    expect([status.harnesses['claude-code'].hooks, status.harnesses.codex.hooks]).toEqual(['wired', 'wired']);
    return receipt;
  };
  const skills = () => Object.keys(readJson(paths.state).skills).sort();
  const edited = path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md');

  go('v1.0.0', v1);
  expect(doctor(paths)).toMatchObject({ status: 'ok' });
  expect(skills()).not.toContain('fixture-new-in-v2');
  fs.appendFileSync(edited, '\nmy own edit\n');
  const mine = fs.readFileSync(edited, 'utf8');

  let receipt = go('v2.0.0', v2);
  expect(JSON.parse(gskills(['status', '--json'], env).stdout).version).toBe('v2.0.0');
  expect(skills()).toContain('fixture-new-in-v2');
  expect(fs.existsSync(path.join(paths.lib, 'only-in-v2.mjs'))).toBe(true);
  expect(fs.readFileSync(path.join(paths.app, 'lib', 'install', 'errors.mjs'), 'utf8')).toBe(fs.readFileSync(path.join(runner, 'lib', 'install', 'errors.mjs'), 'utf8'));
  expect(fs.readFileSync(edited, 'utf8')).toBe(mine);
  expect(receipt.skills['fixture-plain-helper'].status).toBe('kept');
  let d = doctor(paths);
  expect(d.status).toBe('ok');
  expect(d.counts.mine).toBe(1);

  git(v1.origin, 'tag', 'stable', 'v2.0.0^{}');
  git(v1.origin, 'tag', 'zz-no-manifest', 'v2.0.0^{}');
  git(v1.origin, 'tag', 'v2.0.0-rc.1', 'v2.0.0^{}');
  git(v1.origin, 'tag', 'manifest/v2.0.0-rc.1', 'manifest/v2.0.0');
  git(v1.origin, 'tag', 'v9$(id)', 'v2.0.0^{}');
  git(v1.origin, 'tag', 'manifest/v9$(id)', 'manifest/v2.0.0');
  expect(updates(env)).toMatchObject({ status: 0, u: { schema_version: 1, status: 'up_to_date', stable: { tag: 'v2.0.0', commit: v2.commit }, installed: { tag: 'v2.0.0', commit: v2.commit } } });

  receipt = go('v1.0.0', v1);
  expect(skills()).not.toContain('fixture-new-in-v2');
  expect(fs.existsSync(path.join(paths.skills, 'fixture-new-in-v2'))).toBe(false);
  expect(fs.readFileSync(edited, 'utf8')).toBe(mine);
  d = doctor(paths);
  expect(d.status).toBe('ok');
  expect(d.counts.mine).toBe(1);
  const u = updates(env).u;
  expect(u).toMatchObject({ status: 'newer', installed: { tag: 'v1.0.0' }, stable: { tag: 'v2.0.0' }, upgrade: 'install.mjs --release v2.0.0 --origin ' + v1.origin + ' --expect-commit ' + v2.commit });
  expect(gskills(['updates'], env).stdout).toContain('The stable release is v2.0.0');

  const back = gskills(['rollback'], env);
  expect(back.status, back.out).toBe(0);
  expect(readJson(paths.receipt).source.tag).toBe('v2.0.0');
  expect(doctor(paths).status).toBe('ok');
  expect(fs.readFileSync(edited, 'utf8')).toBe(mine);
  expect(updates({ ...env, GSKILLS_UPDATE_CHECK: 'off' }).u).toMatchObject({ status: 'disabled', stable: null });
});

describe('--resume finishes a release install from what its journal recorded', () => {
  test('an interrupted release install resumes from the same verified release, and a resume that names another one is refused', () => {
    const root = testDir('release-resume');
    const env = makeEnv(root);
    const runner = makeSource(root, 'skills-v1', { name: 'runner' });
    const v1 = publish(root, 'v1.0.0', 'skills-v1');
    publish(root, 'v2.0.0', 'skills-v2');
    const killed = run(bun(), ['--preload', path.join(import.meta.dir, 'interrupt.mjs'), path.join(runner, 'install.mjs'), '--release', 'v1.0.0', '--origin', v1.origin, '--yes', '--harness', 'codex'], { ...env, GSKILLS_TEST_INTERRUPT_STEP: 'skills', GSKILLS_TEST_INTERRUPT_AT: 'touch' });
    expect(killed.status).not.toBe(0);
    const journal = readJson(path.join(home(env), 'install-journal.json'));
    expect(journal.source).toMatchObject({ kind: 'release', tag: 'v1.0.0', origin: v1.origin, commit: v1.commit, manifest_sha256: v1.sha });

    const other = install(runner, ['--resume', '--release', 'v2.0.0', '--json'], env);
    expect(jsonError(other)).toMatchObject({ code: 'GSKILLS_PARTIAL_INSTALL', context: { recorded: 'v1.0.0 from ' + v1.origin } });
    for (const pin of [['--expect-commit', 'b'.repeat(40)], ['--expect-manifest', 'c'.repeat(64)]]) {
      const pinned = install(runner, ['--resume', '--release', 'v1.0.0', ...pin, '--json'], env);
      expect(jsonError(pinned)).toMatchObject({ code: 'GSKILLS_PARTIAL_INSTALL', context: { recorded: 'v1.0.0 from ' + v1.origin } });
    }
    const elsewhere = makeSource(root, 'skills-v2', { name: 'elsewhere' });
    const resumed = install(elsewhere, ['--resume'], env);
    expect(resumed.status, resumed.out).toBe(0);
    expect(resumed.stdout).toContain('Release v1.0.0 verified');
    expect(readJson(gskillsPaths(env).receipt).source).toMatchObject({ kind: 'release', tag: 'v1.0.0', commit: v1.commit });
    expect(Object.keys(readJson(gskillsPaths(env).state).skills)).not.toContain('fixture-new-in-v2');
    expect(doctor(gskillsPaths(env)).status).toBe('ok');
  });

  test('a release whose tag moved after the install began is refused on resume', () => {
    const root = testDir('release-resume-moved');
    const env = makeEnv(root);
    const runner = makeSource(root, 'skills-v1', { name: 'runner' });
    const v1 = publish(root, 'v1.0.0', 'skills-v1');
    const killed = run(bun(), ['--preload', path.join(import.meta.dir, 'interrupt.mjs'), path.join(runner, 'install.mjs'), '--release', 'v1.0.0', '--origin', v1.origin, '--yes', '--harness', 'codex'], { ...env, GSKILLS_TEST_INTERRUPT_STEP: 'skills', GSKILLS_TEST_INTERRUPT_AT: 'touch' });
    expect(killed.status).not.toBe(0);
    const moved = commitAll(v1.origin, 'moved');
    git(v1.origin, 'tag', '-f', '-a', 'v1.0.0', '-m', 'moved');
    const r = install(runner, ['--resume', '--json'], env);
    expect(jsonError(r)).toMatchObject({ code: 'GSKILLS_RELEASE_DIGEST_MISMATCH', context: { expected: v1.commit, actual: moved } });
    const back = install(runner, ['--rollback'], env);
    expect(back.status, back.out).toBe(0);
  });

  test('an interrupted checkout install is not resumed from a different checkout', () => {
    const root = testDir('resume-other-checkout');
    const env = makeEnv(root);
    const a = makeSource(root, 'skills-v1', { name: 'a' });
    const b = makeSource(root, 'skills-v2', { name: 'b' });
    const killed = run(bun(), ['--preload', path.join(import.meta.dir, 'interrupt.mjs'), path.join(a, 'install.mjs'), '--yes', '--harness', 'codex'], { ...env, GSKILLS_TEST_INTERRUPT_STEP: 'skills', GSKILLS_TEST_INTERRUPT_AT: 'touch' });
    expect(killed.status).not.toBe(0);
    expect(jsonError(install(b, ['--resume', '--json'], env))).toMatchObject({ code: 'GSKILLS_PARTIAL_INSTALL', context: { recorded: a } });
    expect(jsonError(install(a, ['--resume', '--release', 'v1.0.0', '--json'], env)).code).toBe('GSKILLS_PARTIAL_INSTALL');
    expect(install(a, ['--resume'], env).status).toBe(0);
  });
});

test('gskills updates reports an install from a checkout, an origin with no stable release, and a failed check', () => {
  const root = testDir('updates');
  const env = makeEnv(root);
  const v1 = publish(root, 'v1.0.0', 'skills-v1');
  const src = makeSource(root, 'skills-v1', { name: 'checkout' });
  const head = commitAll(src);
  expect(install(src, ['--yes', '--harness', 'codex'], env).status).toBe(0);
  expect(JSON.parse(gskills(['status', '--json'], env).stdout).version).toBe('commit ' + head.slice(0, 12));
  const withOrigin = { ...env, GSKILLS_ORIGIN: v1.origin };
  expect(updates(withOrigin).u).toMatchObject({ status: 'stale', reason: 'no-stable-release', origin: v1.origin, stable: null });
  git(v1.origin, 'tag', 'stable', 'v1.0.0^{}');
  expect(updates(withOrigin).u).toMatchObject({ status: 'stale', reason: 'not-a-release', installed: { tag: null, commit: head, from: 'checkout' }, stable: { tag: 'v1.0.0', commit: v1.commit } });
  expect(gskills(['updates'], withOrigin).stdout).toContain('install.mjs --release v1.0.0 --origin ' + v1.origin + ' --expect-commit ' + v1.commit);
  const dashed = gskills(['updates', '--json'], { ...env, GSKILLS_ORIGIN: '--upload-pack=true:' });
  expect(jsonError(dashed)).toMatchObject({ code: 'GSKILLS_USAGE' });
  fs.rmSync(gskillsPaths(env).receipt);
  const none = gskills(['updates'], withOrigin);
  expect(none.status, none.out).toBe(0);
  expect(none.stdout).toContain('This install has no receipt');
  const failed = gskills(['updates', '--json'], { ...env, GSKILLS_ORIGIN: 'http://127.0.0.1:9/gskills.git' });
  expect(failed.status).toBe(1);
  expect(jsonError(failed)).toMatchObject({ code: 'GSKILLS_RELEASE_FETCH_FAILED' });
  expect(gskills(['updates', 'now'], env).status).toBe(2);
});

describe('the installer that runs brings everything it imports', () => {
  const imports = (text) => [...text.matchAll(/\b(?:import|export)\s[^;]*?\sfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s+['"]([^'"]+)['"]/g)].map((m) => m[1] ?? m[2] ?? m[3]);
  const under = (rel) => { const full = path.join(REPO, rel); return fs.statSync(full).isDirectory() ? fs.readdirSync(full).flatMap((n) => under(rel + '/' + n)) : [rel]; };

  test('every file that install.mjs, the gskills command and the hooks reach by a relative import is a part the installer copies', () => {
    const queue = ['install.mjs', ...['bin', 'hooks', 'lib/install'].flatMap(under)].filter((f) => f.endsWith('.mjs'));
    const reached = new Set(queue);
    while (queue.length) {
      const file = queue.shift();
      for (const spec of imports(fs.readFileSync(path.join(REPO, file), 'utf8'))) {
        if (!spec.startsWith('.')) continue;
        const rel = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
        expect(fs.existsSync(path.join(REPO, rel)), file + ' imports ' + spec).toBe(true);
        if (!reached.has(rel)) { reached.add(rel); queue.push(rel); }
      }
    }
    expect(fs.readFileSync(path.join(REPO, 'bin', 'gskills'), 'utf8')).toContain('/../lib/install/cli.mjs');
    expect(reached.has('lib/privacy-check.mjs')).toBe(true);
    const covered = (rel) => INSTALLER_PARTS.some((p) => rel === p || rel.startsWith(p + '/'));
    expect([...reached].filter((f) => !covered(f)).sort()).toEqual([]);
  });

  test('a release that lacks a helper the installer imports still installs, and its commands work', () => {
    const root = testDir('release-older-helper');
    const env = makeEnv(root);
    const runner = makeSource(root, 'skills-v1', { name: 'runner' });
    const old = publish(root, 'v0.9.0', 'skills-v1', { edit: (dir) => fs.rmSync(path.join(dir, 'lib', 'privacy-check.mjs')) });
    const r = install(runner, ['--release', 'v0.9.0', '--origin', old.origin, '--expect-commit', old.commit, '--yes', '--harness', 'codex'], env);
    expect(r.status, r.out).toBe(0);
    const paths = gskillsPaths(env);
    expect(fs.readFileSync(path.join(paths.app, 'lib', 'privacy-check.mjs'), 'utf8')).toBe(fs.readFileSync(path.join(runner, 'lib', 'privacy-check.mjs'), 'utf8'));
    fs.appendFileSync(path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md'), '\nMy edit.\n');
    const saved = gskills(['mine', 'save'], env);
    expect(saved.status, saved.out).toBe(0);
    expect(saved.out).toContain('Saved fixture-plain-helper');
  });

  test('assembling an older verified release with a newer installer replaces installer-owned runtime directories cleanly without stale chunks', () => {
    const root = testDir('release-mixed-assembly');
    const runner = makeSource(root, 'skills-v1', { name: 'runner' });
    fs.writeFileSync(path.join(runner, 'lib', 'core', 'chunk-NEWONLY.js'), 'export const newer = true;\n');
    const old = publish(root, 'v0.8.0', 'skills-v1', {
      edit: (dir) => {
        fs.writeFileSync(path.join(dir, 'lib', 'core', 'chunk-STALEOLD.js'), 'export const stale = true;\n');
        fs.writeFileSync(path.join(dir, 'lib', 'follow', 'stale-follow.mjs'), 'export const stale = true;\n');
        fs.writeFileSync(path.join(dir, 'lib', 'gate', 'stale-gate.mjs'), 'export const stale = true;\n');
        fs.writeFileSync(path.join(dir, 'lib', 'release-only-skill-helper.mjs'), 'export const keep = true;\n');
      },
    });
    const listTree = (dir) => {
      const out = [];
      const walk = (rel) => {
        for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const p = rel ? rel + '/' + e.name : e.name;
          if (e.isDirectory()) walk(p);
          else out.push(p);
        }
      };
      walk('');
      return out;
    };
    const assembled = fetchRelease({
      tag: 'v0.8.0',
      origin: old.origin,
      expectCommit: old.commit,
      expectManifest: old.sha,
      runtimeDir: runner,
      env: process.env,
      log: () => {},
    });
    try {
      for (const dirRel of ['lib/core', 'lib/follow', 'lib/gate', 'lib/install']) {
        expect(listTree(path.join(assembled.srcDir, dirRel)), dirRel).toEqual(listTree(path.join(runner, dirRel)));
      }
      expect(fs.existsSync(path.join(assembled.srcDir, 'lib', 'core', 'chunk-STALEOLD.js'))).toBe(false);
      expect(fs.existsSync(path.join(assembled.srcDir, 'lib', 'core', 'chunk-NEWONLY.js'))).toBe(true);
      expect(fs.existsSync(path.join(assembled.srcDir, 'lib', 'follow', 'stale-follow.mjs'))).toBe(false);
      expect(fs.existsSync(path.join(assembled.srcDir, 'lib', 'gate', 'stale-gate.mjs'))).toBe(false);
      expect(fs.existsSync(path.join(assembled.srcDir, 'lib', 'release-only-skill-helper.mjs'))).toBe(true);
    } finally {
      assembled.cleanup();
    }
  });

  test('installing an older verified release with a newer installer leaves zero obsolete chunks in app/lib/core while keeping release-only skill helpers', () => {
    const root = testDir('release-mixed-install');
    const env = makeEnv(root);
    const runner = makeSource(root, 'skills-v1', { name: 'runner' });
    fs.writeFileSync(path.join(runner, 'lib', 'core', 'chunk-NEWONLY.js'), 'export const newer = true;\n');
    const old = publish(root, 'v0.8.1', 'skills-v1', {
      edit: (dir) => {
        fs.writeFileSync(path.join(dir, 'lib', 'core', 'chunk-CZUNNXUR.js'), 'export const stale = true;\n');
        fs.writeFileSync(path.join(dir, 'lib', 'only-in-old-release.mjs'), 'export const v = 1;\n');
      },
    });
    const r = install(runner, ['--release', 'v0.8.1', '--origin', old.origin, '--expect-commit', old.commit, '--expect-manifest', old.sha, '--yes', '--harness', 'codex'], env);
    expect(r.status, r.out).toBe(0);
    const paths = gskillsPaths(env);
    const filesIn = (dir) => fs.readdirSync(dir).sort();
    expect(filesIn(path.join(paths.app, 'lib', 'core'))).toEqual(filesIn(path.join(runner, 'lib', 'core')));
    expect(filesIn(path.join(paths.lib, 'core'))).toEqual(filesIn(path.join(runner, 'lib', 'core')));
    expect(fs.existsSync(path.join(paths.app, 'lib', 'core', 'chunk-CZUNNXUR.js'))).toBe(false);
    expect(fs.existsSync(path.join(paths.lib, 'core', 'chunk-CZUNNXUR.js'))).toBe(false);
    expect(fs.existsSync(path.join(paths.lib, 'only-in-old-release.mjs'))).toBe(true);
  });
});

describe('origin precedence, verified tree equality, fetchBranch, and bounded ancestry', () => {
  test('isLocalOrigin and localOriginPath classify filesystem paths and file:// URLs uniformly', () => {
    expect(isLocalOrigin('/tmp/foo-repo')).toBe(true);
    expect(isLocalOrigin('file:///tmp/foo-repo')).toBe(true);
    expect(isLocalOrigin('file://localhost/tmp/foo-repo')).toBe(true);
    expect(isLocalOrigin('https://github.com/garrytan/gskills.git')).toBe(false);
    expect(isLocalOrigin('git@example.com:owner/gskills.git')).toBe(false);
    expect(localOriginPath('file:///tmp/foo%20bar')).toBe('/tmp/foo bar');
    expect(localOriginPath('/tmp/foo-repo')).toBe('/tmp/foo-repo');
    expect(localOriginPath('https://github.com/garrytan/gskills.git')).toBe(null);
  });

  test('resolveEffectiveOrigin obeys 5-level precedence and reports missing local origins', () => {
    const root = testDir('origin-precedence');
    const missing = path.join(root, 'gone-repo');
    const present = path.join(root, 'present-repo');
    fs.mkdirSync(present, { recursive: true });
    const receipt = { source: { kind: 'release', origin: missing } };
    const syncConfig = { origin: present };

    expect(resolveEffectiveOrigin({ cliOrigin: 'https://example.invalid/cli.git', env: { GSKILLS_ORIGIN: present }, syncConfig, receipt }))
      .toMatchObject({ origin: 'https://example.invalid/cli.git', source: 'cli', local: false, exists: null });
    expect(resolveEffectiveOrigin({ env: { GSKILLS_ORIGIN: 'file://' + missing }, syncConfig, receipt }))
      .toMatchObject({ origin: 'file://' + missing, source: 'env', local: true, exists: false });
    expect(resolveEffectiveOrigin({ env: {}, syncConfig, receipt }))
      .toMatchObject({ origin: present, source: 'sync_config', local: true, exists: true });
    expect(resolveEffectiveOrigin({ env: {}, syncConfig: { origin: null }, receipt }))
      .toMatchObject({ origin: missing, source: 'receipt', local: true, exists: false });
    expect(resolveEffectiveOrigin({ env: {}, syncConfig: { origin: null }, receipt: { source: { kind: 'checkout', path: missing } } }))
      .toMatchObject({ origin: DEFAULT_ORIGIN, source: 'default', local: false, exists: null });
  });

  test('checkUpdates diagnoses stale-local-origin with exact winning-source remediation and supports --channel main', () => {
    const root = testDir('updates-stale-local');
    const env = makeEnv(root);
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.gskills, { recursive: true });
    fs.writeFileSync(paths.state, JSON.stringify({ skills: {} }));
    const gone = path.join(root, 'deleted-origin');
    fs.writeFileSync(paths.receipt, JSON.stringify({
      schema_version: 1,
      source: { kind: 'release', origin: gone, tag: 'v1.0.0', commit: 'a'.repeat(40) },
    }));

    const fromReceipt = checkUpdates(paths, env, { homeCmd: (sub) => 'gskills ' + sub });
    expect(fromReceipt).toMatchObject({
      status: 'stale',
      reason: 'stale-local-origin',
      origin: gone,
      origin_source: 'receipt',
      default_origin: DEFAULT_ORIGIN,
    });
    expect(fromReceipt.fix).toContain('origin reset');

    const fromEnv = checkUpdates(paths, { ...env, GSKILLS_ORIGIN: 'file://' + gone }, { homeCmd: (sub) => 'gskills ' + sub });
    expect(fromEnv).toMatchObject({ status: 'stale', reason: 'stale-local-origin', origin_source: 'env' });
    expect(fromEnv.fix).toContain('unset GSKILLS_ORIGIN');

    const pub = publish(root, 'v1.0.0', 'skills-v1');
    git(pub.origin, 'update-ref', 'refs/heads/main', pub.commit);
    fs.writeFileSync(paths.receipt, JSON.stringify({
      schema_version: 1,
      source: { kind: 'branch', origin: pub.origin, branch: 'main', commit: 'b'.repeat(40) },
    }));
    const onMain = checkUpdates(paths, env, { channel: 'main', homeCmd: (sub) => 'gskills ' + sub });
    expect(onMain).toMatchObject({
      status: 'newer',
      channel: 'main',
      origin: pub.origin,
      target: { branch: 'main', commit: pub.commit },
    });
    expect(onMain.sync_command).toContain('--channel main');
    expect(onMain.sync_command).toContain(pub.commit);
  });

  test('fetchVerifiedTree resolves stable -> manifest/vX.Y.Z, enforces exact bidirectional manifest file equality, and gates installer_min', () => {
    const root = testDir('verified-tree');
    const v1 = publish(root, 'v1.0.0', 'skills-v1');
    git(v1.origin, 'tag', 'stable', 'v1.0.0^{}');

    const ok = fetchVerifiedTree({ tag: 'stable', origin: v1.origin, expectCommit: v1.commit, env: process.env });
    try {
      expect(ok.tag).toBe('v1.0.0');
      expect(ok.commit).toBe(v1.commit);
      expect(ok.manifest.tag).toBe('v1.0.0');
    } finally {
      ok.cleanup();
    }

    // Tamper manifest: omit one tracked file so tree has an unmanifested extra file -> MUST refuse.
    const rawManifest = JSON.parse(git(v1.origin, 'cat-file', 'blob', 'manifest/v1.0.0'));
    const trimmed = { ...rawManifest, files: rawManifest.files.filter((f) => f.path !== 'levels.json') };
    const badFile = path.join(root, 'bad-manifest.json');
    fs.writeFileSync(badFile, JSON.stringify(trimmed, null, 2) + '\n');
    const badBlob = git(v1.origin, 'hash-object', '-w', badFile);
    git(v1.origin, 'tag', '-f', 'manifest/v1.0.0', badBlob);
    expect(() => fetchVerifiedTree({ tag: 'v1.0.0', origin: v1.origin, env: process.env })).toThrow(/differs from the manifest|not listed in manifest/i);

    // Future installer_min: rejected when allowIncompatible=false, allowed when allowIncompatible=true.
    const future = { ...rawManifest, installer_min: 999 };
    const futFile = path.join(root, 'future-manifest.json');
    fs.writeFileSync(futFile, JSON.stringify(future, null, 2) + '\n');
    const futBlob = git(v1.origin, 'hash-object', '-w', futFile);
    git(v1.origin, 'tag', '-f', 'manifest/v1.0.0', futBlob);
    expect(() => fetchVerifiedTree({ tag: 'v1.0.0', origin: v1.origin, allowIncompatible: false, env: process.env })).toThrow(/manifest format 999/i);
    const allowed = fetchVerifiedTree({ tag: 'v1.0.0', origin: v1.origin, allowIncompatible: true, env: process.env });
    try {
      expect(allowed.manifest.installer_min).toBe(999);
    } finally {
      allowed.cleanup();
    }
  });

  test('published benchmark results are checked against the manifest but never written to disk', () => {
    const root = testDir('results-unwritten');
    const RESULT = 'bench/results/run-1/scores.json';
    const v1 = publish(root, 'v1.0.0', 'skills-v1', {
      edit: (dir) => {
        fs.mkdirSync(path.join(dir, 'bench', 'results', 'run-1'), { recursive: true });
        fs.writeFileSync(path.join(dir, RESULT), '{"score": 1}\n');
        fs.writeFileSync(path.join(dir, 'bench', 'results', 'run-1', 'rerun.sh'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
        fs.writeFileSync(path.join(dir, 'bench', 'results-notes.md'), 'Not a result.\n');
        fs.writeFileSync(path.join(dir, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Default skills.', skills: [] } } }, null, 2) + '\n');
      },
    });
    const listed = JSON.parse(git(v1.origin, 'cat-file', 'blob', 'manifest/v1.0.0'));
    expect(listed.files.map((f) => f.path)).toContain(RESULT);

    const publishManifest = (edit) => {
      const m = structuredClone(listed);
      edit(m);
      const file = path.join(root, 'edited-manifest.json');
      fs.writeFileSync(file, JSON.stringify(m, null, 2) + '\n');
      git(v1.origin, 'tag', '-f', 'manifest/v1.0.0', git(v1.origin, 'hash-object', '-w', file));
    };
    const fetch = (extra = {}) => fetchVerifiedTree({ tag: 'v1.0.0', origin: v1.origin, env: process.env, ...extra });

    publishManifest(() => {});
    for (const got of [fetch(), fetchBranch({ branch: 'main', origin: v1.origin, expectCommit: v1.commit, env: process.env })]) {
      try {
        expect(fs.existsSync(path.join(got.dir, 'bench', 'results'))).toBe(false);
        expect(fs.existsSync(path.join(got.dir, 'bench', 'results-notes.md'))).toBe(true);
        expect(fs.existsSync(path.join(got.dir, 'skills'))).toBe(true);
      } finally {
        got.cleanup();
      }
    }

    const entry = (m) => m.files.find((f) => f.path === RESULT);
    const tampered = {
      'a different digest': (m) => { entry(m).sha256 = '0'.repeat(64); },
      'a different size': (m) => { entry(m).bytes += 1; },
      'a different executable bit': (m) => { entry(m).executable = true; },
      'a result the manifest does not list': (m) => { m.files = m.files.filter((f) => f.path !== RESULT); },
      'a listed result the release does not hold': (m) => { m.files.push({ ...entry(m), path: 'bench/results/run-2/scores.json' }); },
    };
    for (const [name, edit] of Object.entries(tampered)) {
      publishManifest(edit);
      for (const allowIncompatible of [false, true]) {
        let error = null;
        try { fetch({ allowIncompatible }).cleanup(); } catch (e) { error = e; }
        expect({ name, code: error?.code }).toEqual({ name, code: 'GSKILLS_RELEASE_DIGEST_MISMATCH' });
        expect(error.message).toContain('bench/results/run-');
      }
    }
  });

  test('fetchBranch safely materializes main via writeTree and validates structure; compareAncestry detects ancestor/descendant/same', () => {
    const root = testDir('fetch-branch-ancestry');
    const bad = publish(root, 'v0.9.9', 'skills-v1');
    expect(() => fetchBranch({ branch: 'main', origin: bad.origin, expectCommit: bad.commit, env: process.env })).toThrow(/missing required file sets\.json/i);

    const withSets = (dir) => {
      fs.writeFileSync(path.join(dir, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Default skills.', skills: [] } } }, null, 2) + '\n');
    };
    const v1 = publish(root, 'v1.0.0', 'skills-v1', { edit: withSets });
    git(v1.origin, 'tag', 'stable', 'v1.0.0^{}');
    const v2 = publish(root, 'v1.1.0', 'skills-v2', { origin: v1.origin, edit: withSets });
    git(v1.origin, 'update-ref', 'refs/heads/main', v2.commit);

    const fetched = fetchBranch({ branch: 'main', origin: v1.origin, expectCommit: v2.commit, env: process.env });
    try {
      expect(fetched.kind).toBe('branch');
      expect(fetched.branch).toBe('main');
      expect(fetched.commit).toBe(v2.commit);
      expect(fs.existsSync(path.join(fetched.dir, 'gskills.json'))).toBe(true);
      expect(fs.existsSync(path.join(fetched.dir, 'sets.json'))).toBe(true);
      expect(fs.existsSync(path.join(fetched.dir, 'skills'))).toBe(true);
    } finally {
      fetched.cleanup();
    }

    expect(compareAncestry({ origin: v1.origin, fromCommit: v1.commit, toCommit: v1.commit, env: process.env }).relation).toBe('same');
    expect(compareAncestry({ origin: v1.origin, fromCommit: v1.commit, toCommit: v2.commit, env: process.env }).relation).toBe('ancestor');
    expect(compareAncestry({ origin: v1.origin, fromCommit: v2.commit, toCommit: v1.commit, env: process.env }).relation).toBe('descendant');
  });

  test('writeTree chunks cat-file --batch across byte-bounded batches so trees above 512 MiB do not overflow spawnSync maxBuffer', () => {
    expect(batchTreeEntries([], 256)).toEqual([]);
    const grouped = batchTreeEntries([
      { file: 'a', size: 100 },
      { file: 'b', size: 100 },
      { file: 'huge', size: 1000 },
      { file: 'c', size: 10 },
      { file: 'd', size: 10 },
    ], 400);
    expect(grouped.map((b) => b.map((e) => e.file))).toEqual([['a'], ['b'], ['huge'], ['c', 'd']]);

    const root = testDir('write-tree-batched');
    const v1 = publish(root, 'v1.0.0', 'skills-v1', {
      edit: (dir) => {
        fs.writeFileSync(path.join(dir, 'empty.txt'), '');
        fs.writeFileSync(path.join(dir, 'dup-a.txt'), 'identical content across two paths\n');
        fs.writeFileSync(path.join(dir, 'dup-b.txt'), 'identical content across two paths\n');
        fs.writeFileSync(path.join(dir, 'binary.bin'), Buffer.from([0, 1, 2, 10, 13, 255, 128, 0]));
        fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'nested', 'run.sh'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
      },
    });

    const countLog = path.join(root, 'cat-file.log');
    const realGit = run('which', ['git'], process.env).stdout.trim();
    const countedEnv = {
      ...process.env,
      PATH: shimBin(root, {
        git: 'case " $* " in *" cat-file --batch "*) printf "1\n" >> "' + countLog + '" ;; esac\nexec "' + realGit + '" "$@"',
      }) + ':' + process.env.PATH,
    };

    const singleDest = path.join(root, 'single');
    const chunkedDest = path.join(root, 'chunked');
    const where = { operation: 'branch files', origin: v1.origin, tag: 'main' };
    writeTree(v1.origin, v1.commit, singleDest, countedEnv, where);
    const singleCalls = fs.readFileSync(countLog, 'utf8').trim().split('\n').filter(Boolean).length;
    expect(singleCalls).toBe(1);

    fs.rmSync(countLog, { force: true });
    writeTree(v1.origin, v1.commit, chunkedDest, countedEnv, where, { maxBatchBytes: 256 });
    const chunkedCalls = fs.readFileSync(countLog, 'utf8').trim().split('\n').filter(Boolean).length;
    expect(chunkedCalls).toBeGreaterThan(1);

    expect(hashTree(chunkedDest, notJunk)).toEqual(hashTree(singleDest, notJunk));
    expect(fs.readFileSync(path.join(chunkedDest, 'empty.txt')).length).toBe(0);
    expect(fs.readFileSync(path.join(chunkedDest, 'dup-a.txt'), 'utf8')).toBe('identical content across two paths\n');
    expect(fs.readFileSync(path.join(chunkedDest, 'dup-b.txt'), 'utf8')).toBe('identical content across two paths\n');
    expect(fs.readFileSync(path.join(chunkedDest, 'binary.bin'))).toEqual(Buffer.from([0, 1, 2, 10, 13, 255, 128, 0]));
    expect((fs.statSync(path.join(chunkedDest, 'nested', 'run.sh')).mode & 0o111) !== 0).toBe(true);
  });
});
