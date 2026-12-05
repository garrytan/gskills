import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CODES } from '../../lib/install/errors.mjs';
import { ancestry, cachePaths, detectLayout, fetchFailure, fetchSource, filterOffered, indexChildren, keepApproved, references } from '../../lib/follow/fetch.mjs';
import { gitFor, objectInfo, readObjects } from '../../lib/follow/git.mjs';
import { describeSource, parseSource, redactLocation } from '../../lib/follow/source.mjs';
import { commitAll, git, REPO, shimBin, snapshot, testDir, whichReal } from './helpers.mjs';

setDefaultTimeout(180_000);

const MB = 1 << 20;
// Built at run time, so no file in the repository holds a token shape.
const TOKEN = ['fake', 'follow', 'secret', crypto.randomBytes(6).toString('hex')].join('_');
const SKILL = (name) => '---\nname: ' + name + '\ndescription: A test skill called ' + name + '.\n---\n\nUse it.\n';

function writeTree(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
}

function sourceRepo(root, files, name = 'src') {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  writeTree(dir, files);
  commitAll(dir, 'first');
  return dir;
}

function setup(root) {
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8' };
}

const local = (dir, opts) => parseSource(dir, opts);
async function failure(p) {
  try { await p; } catch (e) { return e; }
  throw new Error('expected a failure');
}
const grepTree = (dir, needle) => Object.entries(snapshot(dir)).filter(([, v]) => v.includes(needle)).map(([k]) => k);

describe('the source parser', () => {
  test('accepts the documented forms and gives one canonical identity', () => {
    expect(parseSource('someone/skills').identity).toBe('https://github.com/someone/skills');
    expect(parseSource('https://github.com/someone/skills.git/').identity).toBe('https://github.com/someone/skills');
    expect(parseSource('https://Git.Example.com/team/skills').identity).toBe('https://git.example.com/team/skills');
    const t = parseSource('https://github.com/someone/skills/tree/main/plugins/one');
    expect([t.identity, t.ref, t.path]).toEqual(['https://github.com/someone/skills', 'main', 'plugins/one']);
    expect(describeSource(t)).toBe('host github.com, owner someone, repository skills, ref main, path plugins/one');
    expect(parseSource('someone/skills').id).toBe(parseSource('https://github.com/someone/skills').id);
    const l = parseSource('./here', { cwd: '/base/dir' });
    expect([l.kind, l.identity, l.machineLocal]).toEqual(['local', '/base/dir/here', true]);
    expect(parseSource('~/skills', { home: '/home/user' }).identity).toBe('/home/user/skills');
  });

  test('refuses dash, ext::, other transports, traversal and credentials, and never repeats the text', () => {
    const bad = ['-x', '--upload-pack=touch x', 'ext::sh -c touch% /tmp/x', 'fd::17', 'https://github.com/a/../b', 'https://github.com/a/%2e%2e', 'a/..', 'http://github.com/a/b', 'ssh://github.com/a/b', ['git', 'github.com:a/b'].join('@'), 'file:///srv/x', 'git://github.com/a/b', 'https://github.com:8443/a/b', 'https://github.com/a\\b/c', 'skills', 'a/b/c'];
    const secret = ['https://' + TOKEN + '@github.com/a/b', 'https://x-access-token:' + TOKEN + '@github.com/a/b', 'https://github.com/a/b?access_token=' + TOKEN, 'https://github.com/a/b#' + TOKEN];
    for (const s of [...bad, ...secret]) {
      let err;
      try { parseSource(s, { cwd: '/' }); } catch (e) { err = e; }
      expect(err?.code).toBe('GSKILLS_FOLLOW_SOURCE_INVALID');
      expect(JSON.stringify({ m: err.message, f: err.fix, c: err.context })).not.toContain(TOKEN);
    }
    expect(() => parseSource('a/b', { ref: '--upload-pack=x' })).toThrow('ref');
    expect(() => parseSource('a/b', { ref: 'main..x' })).toThrow('ref');
    expect(() => parseSource('a/b', { path: '../up' })).toThrow('path');
    expect(() => parseSource('./x', { auth: 'gh' })).toThrow('local folder');
    expect(() => parseSource('a/b', { auth: 'token' })).toThrow('--auth gh');
  });

  test('a location from a fetched file is shown without its user name or password, however long', () => {
    expect(redactLocation('https://' + 'u'.repeat(250) + ':' + TOKEN + '@example.com/x.git?y=1')).toBe('https://example.com/x.git');
    expect(redactLocation('https://user:' + TOKEN + '@[bad/x')).toBe('(not a readable address)');
    expect(redactLocation('../outside')).toBe('../outside');
  });

  test('a token in the address appears in no output and no file', () => {
    const root = testDir('follow-token');
    const env = setup(root);
    const script = "import { parseSource } from '" + path.join(REPO, 'lib/follow/source.mjs') + "'; import { reportError } from '" + path.join(REPO, 'lib/install/errors.mjs') + "';" +
      "for (const json of [false, true]) { try { parseSource(process.argv[2]); } catch (e) { reportError(e, { json, traceDir: process.env.HOME + '/.gskills/traces' }); } }";
    fs.writeFileSync(path.join(root, 'run.mjs'), script);
    const r = spawnSync(process.execPath, [path.join(root, 'run.mjs'), 'https://user:' + TOKEN + '@github.com/a/b'], { env, encoding: 'utf8' });
    expect(r.stderr).toContain('GSKILLS_FOLLOW_SOURCE_INVALID');
    expect(r.stderr).toContain('"outcome":"refused"');
    expect(r.stdout + r.stderr).not.toContain(TOKEN);
    expect(grepTree(root, TOKEN)).toEqual([]);
  });
});

describe('fetching runs nothing from the source or the caller', () => {
  test('canary hook, filter, submodule, executable and caller git settings never run', async () => {
    const root = testDir('follow-canary');
    const marker = path.join(root, 'ran');
    const touch = '#!/bin/sh\necho "$0" >> ' + JSON.stringify(marker) + '\n';
    const hooks = path.join(root, 'canary-hooks');
    fs.mkdirSync(hooks);
    for (const h of ['reference-transaction', 'post-checkout', 'post-merge', 'pre-push', 'post-index-change', 'fsmonitor-watchman', 'pre-auto-gc', 'post-rewrite']) fs.writeFileSync(path.join(hooks, h), touch, { mode: 0o755 });
    const canary = path.join(hooks, 'post-checkout');
    const decoy = sourceRepo(root, { 'skills/decoy/SKILL.md': SKILL('decoy') }, 'decoy');
    const src = sourceRepo(root, {
      'skills/clean/SKILL.md': SKILL('clean'),
      'skills/clean/run.sh': touch,
      '.gitattributes': '* filter=canary diff=canary\n',
      '.gitmodules': '[submodule "vendor"]\n\tpath = skills/clean/vendor\n\turl = ' + decoy + '\n',
    });
    fs.chmodSync(path.join(src, 'skills/clean/run.sh'), 0o755);
    git(src, 'update-index', '--add', '--cacheinfo', '160000,' + git(decoy, 'rev-parse', 'HEAD') + ',skills/clean/vendor');
    git(src, 'commit', '-q', '-m', 'add submodule');
    for (const h of fs.readdirSync(hooks)) fs.copyFileSync(path.join(hooks, h), path.join(src, '.git', 'hooks', h));
    fs.chmodSync(path.join(src, '.git', 'hooks'), 0o755);
    for (const h of fs.readdirSync(path.join(src, '.git', 'hooks'))) fs.chmodSync(path.join(src, '.git', 'hooks', h), 0o755);
    git(src, 'config', 'core.hooksPath', hooks);

    const env = setup(root);
    fs.writeFileSync(path.join(env.HOME, '.gitconfig'), '[core]\n\thooksPath = ' + hooks + '\n\tfsmonitor = ' + canary + '\n\taskPass = ' + canary + '\n[filter "canary"]\n\tsmudge = ' + canary + '\n\tclean = ' + canary + '\n\tprocess = ' + canary + '\n[diff "canary"]\n\ttextconv = ' + canary + '\n[credential]\n\thelper = !' + canary + '\n[url "' + decoy + '"]\n\tinsteadOf = ' + src + '\n[protocol]\n\tallow = always\n');
    Object.assign(env, {
      GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'url.' + decoy + '.insteadOf', GIT_CONFIG_VALUE_0: src, GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: hooks,
      GIT_ASKPASS: canary, SSH_ASKPASS: canary, GIT_SSH_COMMAND: canary, GIT_TRACE: path.join(root, 'trace.txt'), GIT_DIR: decoy + '/.git', GIT_TEMPLATE_DIR: path.join(src, '.git'),
    });
    const r = await fetchSource(local(src), { env });
    expect(r.commit).toBe(git(src, 'rev-parse', 'HEAD'));
    expect(r.skills.map((s) => s.name)).toEqual(['clean']);
    const files = Object.fromEntries(r.skills[0].files.map((f) => [f.path, f.kind]));
    expect(files).toEqual({ 'skills/clean/SKILL.md': 'file', 'skills/clean/run.sh': 'file', 'skills/clean/vendor': 'submodule' });
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(path.join(root, 'trace.txt'))).toBe(false);
    expect(fs.existsSync(path.join(r.cache, 'hooks'))).toBe(false);
    const gitHome = cachePaths(local(src), env).home;
    expect(['.gitconfig', 'config/git/config', 'config/git/attributes'].filter((f) => fs.existsSync(path.join(gitHome, f)))).toEqual([]);
  });

  test('credentials: the caller\'s helper and askpass are ignored, nothing prompts, and a token reaches only its host', async () => {
    const root = testDir('follow-cred');
    const marker = path.join(root, 'ran');
    const canary = path.join(root, 'canary.sh');
    fs.writeFileSync(canary, '#!/bin/sh\ntouch ' + JSON.stringify(marker) + '\necho password=leaked\n', { mode: 0o755 });
    const env = { ...setup(root), GIT_ASKPASS: canary, SSH_ASKPASS: canary, DISPLAY: ':0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '!' + canary };
    fs.writeFileSync(path.join(env.HOME, '.gitconfig'), '[credential]\n\thelper = !' + canary + '\n');
    const ask = 'protocol=https\nhost=github.com\npath=someone/private.git\n\n';
    const plain = gitFor({ env, home: path.join(root, 'git-home'), host: 'github.com' });
    const started = Date.now();
    const none = await plain.run(['credential', 'fill'], { input: ask });
    expect(none.status).not.toBe(0);
    expect(none.stdout.toString()).not.toContain('password=');
    expect(Date.now() - started).toBeLessThan(10_000);
    const authed = gitFor({ env, home: path.join(root, 'git-home'), host: 'github.com', token: TOKEN });
    const got = await authed.run(['credential', 'fill'], { input: ask });
    expect(got.stdout.toString()).toContain('password=' + TOKEN);
    const other = await authed.run(['credential', 'fill'], { input: 'protocol=https\nhost=example.com\n\n' });
    expect(other.status).not.toBe(0);
    expect(other.stdout.toString()).not.toContain(TOKEN);
    expect(fs.existsSync(marker)).toBe(false);
  });

  test('a private source without --auth fails at once, without a prompt, and says to add --auth gh', async () => {
    const root = testDir('follow-private');
    const env = { ...setup(root), GIT_TERMINAL_PROMPT: '1' };
    const started = Date.now();
    const e = await failure(fetchSource(parseSource('https://example.invalid/someone/private'), { env }));
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(e.code).toBe('GSKILLS_FOLLOW_FETCH_FAILED');
    expect([e.exit, e.retries, e.outcome]).toEqual([8, 2, 'offline']);
    expect(fs.existsSync(cachePaths(parseSource('https://example.invalid/someone/private'), env).dir)).toBe(false);
    const refused = fetchFailure("fatal: could not read Username for 'https://github.com': terminal prompts disabled", { source: parseSource('someone/private') });
    expect([refused.code, refused.context.cause]).toEqual(['GSKILLS_FOLLOW_FETCH_FAILED', 'sign-in-or-not-found']);
    expect(refused.fix).toContain('--auth gh');
    const scope = fetchFailure('remote: Repository not found.', { source: parseSource('someone/private', { auth: 'gh' }), auth: true });
    expect(scope.code).toBe('GSKILLS_FOLLOW_AUTH_SCOPE');
    expect(scope.fix).toContain('gh auth refresh -h github.com -s repo');
    const errs = path.join(root, 'errs.mjs');
    fs.writeFileSync(errs, "import { fetchFailure } from '" + path.join(REPO, 'lib/follow/fetch.mjs') + "'; import { parseSource } from '" + path.join(REPO, 'lib/follow/source.mjs') + "'; import { reportError } from '" + path.join(REPO, 'lib/install/errors.mjs') + "';" +
      "process.exitCode = reportError(fetchFailure(process.argv[2], { source: parseSource('someone/private') }), { json: true });");
    const lasting = spawnSync(process.execPath, [errs, "fatal: couldn't find remote ref nope"], { env, encoding: 'utf8' });
    expect(lasting.status).toBe(5);
    expect(JSON.parse(lasting.stderr).error).toMatchObject({ outcome: 'refused', retries_safe: 0, context: { cause: 'ref-not-found' } });
    const transient = spawnSync(process.execPath, [errs, 'fatal: Could not resolve host: github.com'], { env, encoding: 'utf8' });
    expect(transient.status).toBe(8);
    expect(JSON.parse(transient.stderr).error).toMatchObject({ outcome: 'offline', retries_safe: 2, context: { cause: 'offline' } });
  });

  test('--auth gh: gh missing, gh signed out, and a token that is never printed or stored', async () => {
    const root = testDir('follow-gh');
    const gitOnly = shimBin(root, { git: 'exec ' + whichReal('git') + ' "$@"' });
    const env = { ...setup(root), PATH: gitOnly };
    const src = parseSource('someone/private', { auth: 'gh' });
    expect((await failure(fetchSource(src, { env }))).code).toBe('GSKILLS_FOLLOW_GH_MISSING');
    const out = shimBin(root, { gh: 'echo "You are not logged into any GitHub hosts." >&2; exit 1' });
    const signedOut = await failure(fetchSource(src, { env: { ...env, PATH: out + ':' + gitOnly } }));
    expect([signedOut.code, signedOut.fix]).toEqual(['GSKILLS_FOLLOW_GH_SIGNED_OUT', 'gh auth login --hostname github.com, then run the same command again.']);
    const args = path.join(root, 'gh-args');
    const ok = shimBin(root, { gh: 'echo "$@" > ' + JSON.stringify(args) + '; [ -t 0 ] && exit 3; echo ' + TOKEN });
    const offline = await failure(fetchSource(parseSource('https://example.invalid/someone/private', { auth: 'gh' }), { env: { ...env, PATH: ok + ':' + gitOnly } }));
    expect(fs.readFileSync(args, 'utf8').trim()).toBe('auth token --hostname example.invalid');
    expect(['GSKILLS_FOLLOW_FETCH_FAILED', 'GSKILLS_FOLLOW_AUTH_SCOPE']).toContain(offline.code);
    expect(JSON.stringify({ m: offline.message, f: offline.fix, c: offline.context })).not.toContain(TOKEN);
    expect(grepTree(env.HOME, TOKEN)).toEqual([]);
    const seen = path.join(root, 'gh-env');
    const ent = shimBin(root, { gh: 'echo "${GH_ENTERPRISE_TOKEN:-unset} ${GITHUB_ENTERPRISE_TOKEN:-unset} ${GH_TOKEN:-unset} ${GITHUB_TOKEN:-unset}" > ' + JSON.stringify(seen) + '; exit 1' });
    await failure(fetchSource(parseSource('https://example.invalid/someone/private', { auth: 'gh' }), { env: { ...env, PATH: ent + ':' + gitOnly, GH_ENTERPRISE_TOKEN: TOKEN, GITHUB_ENTERPRISE_TOKEN: TOKEN, GH_TOKEN: TOKEN, GITHUB_TOKEN: TOKEN } }));
    expect(fs.readFileSync(seen, 'utf8').trim()).toBe('unset unset unset unset');
  });
});

describe('budgets', () => {
  test('a 60 MB file outside the skills is never downloaded, and one inside stops the fetch and keeps nothing', async () => {
    const root = testDir('follow-big');
    const env = setup(root);
    const src = sourceRepo(root, { 'skills/one/SKILL.md': SKILL('one'), 'media/big.bin': crypto.randomBytes(60 * MB) });
    const s = local(src);
    const r = await fetchSource(s, { env });
    expect(r.skills.map((x) => x.name)).toEqual(['one']);
    expect(r.bytes.downloaded).toBeLessThan(MB);
    expect(r.bytes.cache).toBeLessThan(MB);
    await keepApproved(s, r.commit, { env });
    const kept = snapshot(r.cache);

    writeTree(src, { 'skills/one/big.bin': crypto.randomBytes(60 * MB) });
    commitAll(src, 'big file in a skill');
    const e = await failure(fetchSource(s, { env }));
    expect([e.code, e.context.budget]).toEqual(['GSKILLS_FOLLOW_TOO_BIG', 'download']);
    expect(e.fix).toContain('--path');
    expect(snapshot(r.cache)).toEqual(kept);

    fs.rmSync(path.join(src, 'skills/one/big.bin'));
    writeTree(src, { 'skills/one/zeros.txt': Buffer.alloc(100 * MB) });
    commitAll(src, 'a highly compressible file');
    const z = await failure(fetchSource(s, { env }));
    expect([z.code, z.context.budget]).toEqual(['GSKILLS_FOLLOW_TOO_BIG', 'expanded size']);
    expect(snapshot(r.cache)).toEqual(kept);
  });

  test('a long history stays within budget, and too many tree entries stop before any file is read', async () => {
    const root = testDir('follow-history');
    const env = setup(root);
    const src = path.join(root, 'src');
    fs.mkdirSync(src);
    git(src, 'init', '-q');
    const lines = [];
    for (let i = 1; i <= 3000; i++) {
      const body = SKILL('one') + '\nversion ' + i + '\n';
      lines.push('commit refs/heads/main', 'committer t <t@example.invalid> ' + (1700000000 + i) + ' +0000', 'data 2', 'v', ...(i > 1 ? [] : []), 'M 100644 inline skills/one/SKILL.md', 'data ' + Buffer.byteLength(body), body, '');
    }
    const fi = spawnSync('git', ['-C', src, 'fast-import', '--quiet'], { input: lines.join('\n') + '\n', encoding: 'utf8' });
    expect(fi.status).toBe(0);
    git(src, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    const r = await fetchSource(local(src), { env });
    expect(r.skills.map((x) => x.name)).toEqual(['one']);
    expect(r.bytes.cache).toBeLessThan(10 * MB);
    const e = await failure(fetchSource(local(src), { env, budgets: { entries: 2 } }));
    expect([e.code, e.context.budget]).toEqual(['GSKILLS_FOLLOW_TOO_BIG', 'tree entries']);
  });
});

describe('refs and locking', () => {
  test('--ref picks a branch, and only one fetch of a source runs at a time', async () => {
    const root = testDir('follow-ref');
    const env = setup(root);
    const src = sourceRepo(root, { 'skills/a/SKILL.md': SKILL('a') });
    git(src, 'checkout', '-q', '-b', 'next');
    writeTree(src, { 'skills/b/SKILL.md': SKILL('b') });
    commitAll(src, 'next');
    git(src, 'checkout', '-q', '-');
    const r = await fetchSource(local(src, { ref: 'next' }), { env });
    expect([r.ref, r.skills.map((x) => x.name)]).toEqual(['next', ['a', 'b']]);
    const lock = path.join(cachePaths(local(src), env).dir, 'fetch.lock');
    fs.writeFileSync(lock, process.pid + ' held');
    const busy = await failure(fetchSource(local(src), { env }));
    expect([busy.context.cause, busy.exit, busy.fix.includes(lock)]).toEqual(['busy', 8, true]);
    expect((await failure(keepApproved(local(src), r.commit, { env }))).context.cause).toBe('busy');
    fs.writeFileSync(lock, '');
    expect((await failure(fetchSource(local(src), { env }))).context.cause).toBe('busy');
    fs.writeFileSync(lock, '999999999 ended');
    fs.writeFileSync(lock + '.takeover', 'another process taking it over');
    expect((await failure(fetchSource(local(src), { env }))).context.cause).toBe('busy');
    fs.rmSync(lock + '.takeover');
    expect((await fetchSource(local(src), { env })).skills.map((x) => x.name)).toEqual(['a']);
    expect(fs.readdirSync(path.dirname(lock)).filter((n) => n.startsWith('fetch.lock'))).toEqual([]);
    fs.rmSync(lock, { force: true });
    fs.mkdirSync(lock);
    expect((await failure(fetchSource(local(src), { env }))).context.cause).toBe('cache');
    fs.rmdirSync(lock);
    const missing = await failure(fetchSource(local(src, { ref: 'missing' }), { env }));
    expect([missing.context.cause, missing.exit, missing.outcome, missing.retries]).toEqual(['ref-not-found', 5, 'refused', 0]);
  });

  test('git older than 2.45.1 is refused before anything is fetched', async () => {
    const root = testDir('follow-oldgit');
    const src = sourceRepo(root, { 'skills/a/SKILL.md': SKILL('a') });
    const shim = shimBin(root, { git: 'for a in "$@"; do last="$a"; done; [ "$last" = version ] && { echo "git version 2.45.0"; exit 0; }; exec ' + whichReal('git') + ' "$@"' });
    const env = { ...setup(root), PATH: shim + ':' + process.env.PATH };
    const e = await failure(fetchSource(local(src), { env }));
    expect([e.context.cause, e.exit]).toEqual(['git-too-old', 5]);
    expect(e.message).toContain('2.45.1');
    expect(fs.existsSync(cachePaths(local(src), env).dir)).toBe(false);
  });
});

describe('ancestry', () => {
  test('advanced after several commits, diverged after a force-push, unknown past a shallow boundary', async () => {
    const root = testDir('follow-ancestry');
    const env = setup(root);
    const src = sourceRepo(root, { 'skills/one/SKILL.md': SKILL('one') });
    const s = local(src);
    const first = await fetchSource(s, { env, depth: 1 });
    expect(first.ancestry).toBe(null);
    await keepApproved(s, first.commit, { env });
    for (let i = 0; i < 3; i++) { writeTree(src, { ['skills/one/n' + i + '.md']: 'note ' + i }); commitAll(src, 'step ' + i); }
    const ahead = await fetchSource(s, { env });
    expect(ahead.ancestry).toEqual({ approved: first.commit, state: 'advanced' });
    expect((await fetchSource(local(src, { path: 'skills/one' }), { env })).ancestry).toBe(null);
    await keepApproved(s, ahead.commit, { env });
    git(src, 'reset', '-q', '--hard', 'HEAD~2');
    writeTree(src, { 'skills/one/other.md': 'rewritten' });
    commitAll(src, 'rewritten history');
    expect((await fetchSource(s, { env })).ancestry.state).toBe('diverged');

    const src2 = sourceRepo(root, { 'skills/one/SKILL.md': SKILL('one') }, 'src2');
    const s2 = local(src2);
    await keepApproved(s2, (await fetchSource(s2, { env, depth: 1 })).commit, { env });
    for (let i = 0; i < 3; i++) { writeTree(src2, { ['skills/one/n' + i + '.md']: 'note ' + i }); commitAll(src2, 'step ' + i); }
    expect((await fetchSource(s2, { env, depth: 1 })).ancestry.state).toBe('unknown');
  });
});

describe('layouts', () => {
  test('all four layouts are found, and a plugin from another repository is listed and not followed', async () => {
    const root = testDir('follow-layouts');
    const env = setup(root);
    const fetchOf = async (name, files, opts = {}) => fetchSource(local(sourceRepo(root, files, name), opts), { env });
    const plain = await fetchOf('plain', { 'skills/a/SKILL.md': SKILL('a'), 'skills/b/SKILL.md': SKILL('b'), 'skills/notes.md': 'not a skill' });
    expect([plain.layout, plain.skills.map((x) => x.name)]).toEqual(['skills', ['a', 'b']]);
    const plugin = await fetchOf('plugin', { '.claude-plugin/plugin.json': '{"name":"team-tools"}', 'skills/a/SKILL.md': SKILL('a'), 'hooks/hooks.json': '{}' });
    expect([plugin.layout, plugin.skills.map((x) => [x.name, x.plugin])]).toEqual(['plugin', [['a', 'team-tools']]]);
    const urlWithToken = 'https://user:' + TOKEN + '@example.com/x.git';
    const market = await fetchOf('market', {
      '.claude-plugin/marketplace.json': JSON.stringify({ name: 'm', plugins: [{ name: 'one', source: './plugins/one' }, { name: 'far', source: { source: 'github', repo: 'someone/elsewhere' } }, { name: 'link', source: { source: 'url', url: urlWithToken } }, { name: 'up', source: '../outside' }] }),
      'plugins/one/skills/a/SKILL.md': SKILL('a'),
      'plugins/two/skills/b/SKILL.md': SKILL('b'),
    });
    expect(market.layout).toBe('marketplace');
    expect(market.skills.map((x) => [x.name, x.plugin, x.dir])).toEqual([['a', 'one', 'plugins/one/skills/a']]);
    expect(market.not_followed).toEqual([
      { plugin: 'far', reason: 'outside-repository', location: 'github:someone/elsewhere' },
      { plugin: 'link', reason: 'outside-repository', location: 'https://example.com/x.git' },
      { plugin: 'up', reason: 'outside-repository', location: '../outside' },
    ]);
    expect(JSON.stringify(market)).not.toContain(TOKEN);
    const published = await fetchOf('published', { '.claude-plugin/marketplace.json': JSON.stringify({ name: 'skills', plugins: [{ name: 'skills', source: './' }] }), '.claude-plugin/plugin.json': '{"name":"skills"}', 'skills/a/SKILL.md': SKILL('a'), 'lib/env.mjs': 'export {};\n', 'config/models.json': '{}' });
    expect([published.layout, published.skills.map((x) => x.name)]).toEqual(['gskills', ['a']]);
    const one = await fetchSource(local(path.join(root, 'plain'), { path: 'skills/b' }), { env });
    expect(one.skills.map((x) => [x.name, x.dir])).toEqual([['b', 'skills/b']]);
    const none = await failure(fetchOf('empty', { 'README.md': 'no skills here' }));
    expect(none.code).toBe('GSKILLS_FOLLOW_NO_SKILLS');
    expect(none.message).toContain('skills/');
    expect(none.fix).toContain('--path');
  });

  test('files a skill references are fetched and nothing else; a binary file keeps its blob id', async () => {
    const root = testDir('follow-refs');
    const env = setup(root);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0xff, 0xfe]), crypto.randomBytes(4096)]);
    const src = sourceRepo(root, {
      '.claude-plugin/plugin.json': '{"name":"p"}',
      'skills/a/SKILL.md': SKILL('a') + '\nRead [the guide](../../docs/guide.md) and run ${CLAUDE_PLUGIN_ROOT}/scripts/tool.sh.\n',
      'skills/a/logo.png': png,
      'docs/guide.md': 'See ./more.md\n',
      'docs/more.md': 'See ./c1.md\n',
      'docs/c1.md': 'See ./c2.md\n',
      'docs/c2.md': 'See ./c3.md\n',
      'docs/c3.md': 'the end',
      'docs/unrelated.md': 'never fetched',
      'scripts/tool.sh': 'echo tool\n',
    });
    const r = await fetchSource(local(src), { env });
    expect(r.helpers.map((h) => h.path).sort()).toEqual(['docs/c1.md', 'docs/c2.md', 'docs/c3.md', 'docs/guide.md', 'docs/more.md', 'scripts/tool.sh']);
    const narrowed = await fetchSource(local(src, { path: 'skills' }), { env });
    expect([narrowed.helpers, narrowed.not_followed]).toEqual([[], [{ skill: 'a', reason: 'outside-path', location: 'docs/guide.md' }, { skill: 'a', reason: 'outside-path', location: 'scripts/tool.sh' }]]);
    const g = gitFor({ env, home: cachePaths(local(src), env).home, local: true });
    const unrelated = git(src, 'rev-parse', 'HEAD:docs/unrelated.md');
    expect((await objectInfo(g, r.cache, [unrelated])).get(unrelated).type).toBe('missing');
    const logo = r.skills[0].files.find((f) => f.path === 'skills/a/logo.png');
    const bytes = (await readObjects(g, r.cache, [logo.oid])).get(logo.oid);
    expect(Buffer.compare(bytes, png)).toBe(0);
    const out = path.join(root, 'copy.png');
    fs.writeFileSync(out, bytes);
    expect(git(root, 'hash-object', out)).toBe(logo.oid);
    const odd = sourceRepo(root, { 'skills/a/SKILL.md': SKILL('a') }, 'odd');
    fs.writeFileSync(Buffer.concat([Buffer.from(odd + '/skills/a/'), Buffer.from([0xff, 0x2e, 0x6d, 0x64])]), 'x');
    commitAll(odd, 'odd name');
    const bad = await failure(fetchSource(local(odd), { env }));
    expect([bad.code, bad.context.cause, bad.exit]).toEqual(['GSKILLS_FOLLOW_FETCH_FAILED', 'bad-objects', 5]);
    expect(references('[x](https://example.com/a) [y](#top) [z](./z.md#part) ./run.sh, ../lib/a.mjs')).toEqual(['./z.md', './run.sh', '../lib/a.mjs']);
  });
});

describe('the cache, the host and the clock', () => {
  test('a linked cache folder is refused, and a failed first fetch removes only the repository it made', async () => {
    const root = testDir('follow-cache-link');
    const env = setup(root);
    const src = local(sourceRepo(root, { 'skills/a/SKILL.md': SKILL('a') }));
    const paths = cachePaths(src, env);
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'precious.txt'), 'keep me');
    fs.mkdirSync(path.dirname(paths.dir), { recursive: true });
    fs.symlinkSync(elsewhere, paths.dir);
    const linked = await failure(fetchSource(src, { env }));
    expect([linked.code, linked.context.cause, linked.exit]).toEqual(['GSKILLS_FOLLOW_FETCH_FAILED', 'cache', 5]);
    expect(linked.message).toContain('symbolic link');
    expect(fs.readdirSync(elsewhere)).toEqual(['precious.txt']);
    fs.rmSync(paths.dir);
    fs.renameSync(path.dirname(paths.dir), path.join(root, 'old-cache'));
    fs.symlinkSync(elsewhere, path.dirname(paths.dir));
    expect((await failure(fetchSource(src, { env }))).context.cause).toBe('cache');
    expect(fs.readdirSync(elsewhere)).toEqual(['precious.txt']);
    fs.rmSync(path.dirname(paths.dir));

    const empty = local(sourceRepo(root, { 'README.md': 'no skills' }, 'empty'));
    const ep = cachePaths(empty, env);
    fs.mkdirSync(ep.dir, { recursive: true });
    fs.writeFileSync(path.join(ep.dir, 'other.txt'), 'not gskills\' to remove');
    expect((await failure(fetchSource(empty, { env }))).code).toBe('GSKILLS_FOLLOW_NO_SKILLS');
    expect(fs.readdirSync(ep.dir)).toEqual(['other.txt']);
  });

  test('a shallow clone is refused with cause shallow and the fix that deepens it', async () => {
    const root = testDir('follow-shallow');
    const env = setup(root);
    const full = sourceRepo(root, { 'skills/a/SKILL.md': SKILL('a') });
    fs.writeFileSync(path.join(full, 'skills', 'a', 'more.md'), 'more\n');
    commitAll(full, 'second');
    const shallow = path.join(root, 'shallow');
    git(root, 'clone', '-q', '--depth', '1', 'file://' + full, shallow);
    const e = await failure(fetchSource(local(shallow), { env }));
    expect([e.code, e.context.cause, e.exit, e.retries]).toEqual(['GSKILLS_FOLLOW_FETCH_FAILED', 'shallow', 5, 0]);
    expect(e.fix).toContain('fetch --unshallow');
  });

  test('git runs in the C locale, and a host that offers no filtering is refused before anything downloads', async () => {
    const root = testDir('follow-filter');
    const real = whichReal('git');
    const log = path.join(root, 'git-log');
    const src = sourceRepo(root, { 'skills/a/SKILL.md': SKILL('a') });
    const shim = shimBin(root, { git: 'echo "$LC_ALL|$LANG|$*" >> ' + JSON.stringify(log) + '\nfor a; do shift; case "$a" in --upload-pack=*) a=$(printf %s "$a" | sed s/allowFilter=true/allowFilter=false/);; esac; set -- "$@" "$a"; done\nexec ' + real + ' "$@"' });
    const env = { ...setup(root), PATH: shim + ':' + process.env.PATH, LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8', LC_MESSAGES: 'de_DE.UTF-8' };
    const e = await failure(fetchSource(local(src), { env }));
    expect([e.code, e.context.cause, e.exit]).toEqual(['GSKILLS_FOLLOW_FETCH_FAILED', 'no-filter', 5]);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    expect(calls.every((l) => l.startsWith('C||'))).toBe(true);
    expect(calls.some((l) => / fetch /.test(l))).toBe(false);
    expect(fs.existsSync(cachePaths(local(src), env).repo)).toBe(false);
    expect(filterOffered('t pkt-line.c:85 packet:    ls-remote< fetch=shallow wait-for-done filter')).toBe(true);
    expect(filterOffered('t pkt-line.c:85 packet:    ls-remote< ' + 'a'.repeat(40) + ' HEAD\\0multi_ack side-band filter agent=x')).toBe(true);
    expect(filterOffered('t pkt-line.c:85 packet:    ls-remote< ' + 'a'.repeat(40) + ' refs/heads/multi_ack-filter')).toBe(false);
    expect(filterOffered('t pkt-line.c:85 packet:  upload-pack> fetch=shallow filter')).toBe(false);
  });

  test('a pack left by a fetch that was killed is removed before it counts against the cache', async () => {
    const root = testDir('follow-orphan');
    const env = setup(root);
    const src = local(sourceRepo(root, { 'skills/a/SKILL.md': SKILL('a') }));
    const first = await fetchSource(src, { env });
    const orphan = path.join(first.cache, 'objects', 'pack', 'pack-' + 'f'.repeat(40));
    fs.writeFileSync(orphan + '.pack', crypto.randomBytes(3 * MB));
    fs.writeFileSync(orphan + '.idx', crypto.randomBytes(1024));
    const again = await fetchSource(src, { env, budgets: { cache: first.bytes.cache + 2 * MB } });
    expect(again.commit).toBe(first.commit);
    expect(fs.existsSync(orphan + '.pack') || fs.existsSync(orphan + '.idx')).toBe(false);
    expect(again.bytes.cache).toBeLessThan(first.bytes.cache + 2 * MB);
  });

  test('the folder index holds each entry once however deep the tree is', () => {
    const tree = new Map();
    let p = '';
    for (let i = 0; i < 3000; i++) { p = p ? p + '/d' : 'd'; tree.set(p, { type: 'tree', i }); }
    tree.set(p + '/SKILL.md', { type: 'blob', i: 3000 });
    const kids = indexChildren(tree);
    expect([...kids.values()].reduce((n, l) => n + l.length, 0)).toBe(tree.size);
    expect(kids.get(p).map(([k]) => k)).toEqual([p + '/SKILL.md']);
  });

  test('a marketplace reads the tree once, and a plugin folder listed twice is followed once', async () => {
    const tree = new Map([['.claude-plugin/marketplace.json', { type: 'blob' }]]);
    const plugins = [];
    for (let i = 0; i < 300; i++) {
      for (const p of ['plugins/p' + i, 'plugins/p' + i + '/skills', 'plugins/p' + i + '/skills/s']) tree.set(p, { type: 'tree' });
      tree.set('plugins/p' + i + '/skills/s/SKILL.md', { type: 'blob' });
      plugins.push({ name: 'p' + i, source: './plugins/p' + i });
    }
    plugins.push({ name: 'again', source: './plugins/p0/' });
    let reads = 0;
    const counted = { get: (k) => tree.get(k), has: (k) => tree.has(k), [Symbol.iterator]: () => { reads++; return tree[Symbol.iterator](); } };
    const found = await detectLayout(counted, '', async () => JSON.stringify({ plugins }), { kids: indexChildren(counted) });
    expect(reads).toBe(1);
    expect(found.skills.length).toBe(300);
    expect(found.notFollowed).toEqual([{ plugin: 'again', reason: 'repeated-folder', location: 'plugins/p0' }]);
  });

  test('identical files are read once, so many copies of one body fit the budget', async () => {
    const root = testDir('follow-dupes');
    const env = setup(root);
    const body = ('A line of text that repeats. ' + crypto.randomBytes(8).toString('hex') + '\n').repeat(Math.ceil(MB / 46));
    const files = { 'skills/a/SKILL.md': SKILL('a') };
    for (let i = 0; i < 12; i++) files['skills/a/copy-' + i + '.md'] = body;
    const r = await fetchSource(local(sourceRepo(root, files)), { env, budgets: { expanded: 4 * MB } });
    expect(r.skills[0].files.length).toBe(13);
    expect(r.bytes.expanded).toBeLessThan(2 * MB);
  });

  test('with --path, \${CLAUDE_PLUGIN_ROOT} is the plugin the folder sits in', async () => {
    const root = testDir('follow-plugin-root');
    const env = setup(root);
    const ref = '\nRun \${CLAUDE_PLUGIN_ROOT}/scripts/tool.sh.\n';
    const plugin = sourceRepo(root, { '.claude-plugin/plugin.json': '{"name":"p"}', 'skills/a/SKILL.md': SKILL('a') + ref, 'skills/a/scripts/tool.sh': 'decoy', 'scripts/tool.sh': 'echo tool\n' }, 'plugin');
    const one = await fetchSource(local(plugin, { path: 'skills/a' }), { env });
    expect([one.plugin_root, one.skills[0].plugin_root, one.not_followed]).toEqual(['', '', [{ skill: 'a', reason: 'outside-path', location: 'scripts/tool.sh' }]]);
    const whole = await fetchSource(local(plugin), { env });
    expect(whole.helpers.map((h) => h.path)).toEqual(['scripts/tool.sh']);
    const market = sourceRepo(root, { '.claude-plugin/marketplace.json': JSON.stringify({ plugins: [{ name: 'one', source: './plugins/one' }] }), 'plugins/one/skills/a/SKILL.md': SKILL('a') + ref, 'plugins/one/scripts/tool.sh': 'echo tool\n' }, 'market');
    const sub = await fetchSource(local(market, { path: 'plugins/one/skills' }), { env });
    expect([sub.plugin_root, sub.not_followed]).toEqual(['plugins/one', [{ skill: 'a', reason: 'outside-path', location: 'plugins/one/scripts/tool.sh' }]]);
    const plugin2 = await fetchSource(local(market, { path: 'plugins/one' }), { env });
    expect(plugin2.helpers.map((h) => h.path)).toEqual(['plugins/one/scripts/tool.sh']);
  });

  test('one deadline covers the whole fetch, and a fetch past it keeps nothing', async () => {
    const root = testDir('follow-deadline');
    const real = whichReal('git');
    const shim = shimBin(root, { git: 'case " $* " in *" fetch "*) sleep 20;; esac\nexec ' + real + ' "$@"' });
    const env = { ...setup(root), PATH: shim + ':' + process.env.PATH };
    const src = local(sourceRepo(root, { 'skills/a/SKILL.md': SKILL('a') }));
    const started = Date.now();
    const e = await failure(fetchSource(src, { env, budgets: { total: 1500 } }));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect([e.code, e.context.cause, e.outcome]).toEqual(['GSKILLS_FOLLOW_FETCH_FAILED', 'timeout', 'offline']);
    expect(fs.existsSync(cachePaths(src, env).repo)).toBe(false);
  });
});
