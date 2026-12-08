import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { buildManifest, dirSource, INSTALLER_FORMAT, MANIFEST_NAME, MANIFEST_SCHEMA, manifestText, PAYLOAD } from './manifest.mjs';
import { readJson, repoSkillsTreeCopyFilter, sha256, shellQuote } from './util.mjs';

// A release is a tag in the gskills git repository, plus a second tag,
// manifest/<tag>, that points straight at the bytes of its release manifest.
// The manifest names the release commit, so it cannot sit inside that commit.
export const DEFAULT_ORIGIN = 'https://github.com/garrytan/gskills.git';
export const STABLE_TAG = 'stable';
export const manifestTag = (tag) => 'manifest/' + tag;

const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const HEX = (n) => new RegExp('^[0-9a-f]{' + n + '}$');
const isReleaseTag = (t) => TAG.test(t) && !t.includes('..') && !t.endsWith('.lock') && !t.startsWith('manifest/');

// The origin to fetch releases from: --origin, else GSKILLS_ORIGIN, else the
// gskills repository. A URL with a user name, password, query or fragment in
// it is refused, since any of them can carry a credential. A local path is
// made absolute, since git reads it from more than one folder.
export function releaseOrigin(origin, env) {
  const o = origin ?? (env.GSKILLS_ORIGIN || DEFAULT_ORIGIN);
  if (o.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', 'The release origin starts with "-", so git would read it as an option.', { fix: 'Give the repository URL or path; a local path that starts with "-" can be written as ./-name.' });
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(o);
  if (url && /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(o)) {
    throw new GskillsError('GSKILLS_USAGE', 'The release origin has a user name or password in it, which gskills would record in the receipt.', { fix: 'Use the origin URL without them; git reads credentials from its own credential helper.' });
  }
  if (url && /[?#]/.test(o)) {
    throw new GskillsError('GSKILLS_USAGE', 'The release origin has a query or a fragment in it, which can carry a credential and which gskills would record in the receipt.', { fix: 'Use the plain repository URL; git reads credentials from its own credential helper.' });
  }
  return url || /^[^/]*:/.test(o) ? o : path.resolve(o);
}

export function checkReleaseArgs({ release, expectCommit, expectManifest }) {
  if (release !== null && !isReleaseTag(release)) {
    throw new GskillsError('GSKILLS_USAGE', '"' + release + '" is not a release tag.', { fix: 'install.mjs --release <tag>, for example --release v1.0.0' });
  }
  if (expectCommit !== null && !HEX(40).test(expectCommit)) throw new GskillsError('GSKILLS_USAGE', '--expect-commit needs a 40-character commit.', { fix: 'Copy the commit from the release notes.' });
  if (expectManifest !== null && !HEX(64).test(expectManifest)) throw new GskillsError('GSKILLS_USAGE', '--expect-manifest needs the 64-character sha256 of the release manifest.', { fix: 'Copy it from the release notes.' });
  if (release === null && (expectCommit !== null || expectManifest !== null)) throw new GskillsError('GSKILLS_USAGE', '--expect-commit and --expect-manifest go with --release.', { fix: 'install.mjs --release <tag> --expect-commit <sha>' });
}

const timeoutMs = (env) => Number(env.GSKILLS_FETCH_TIMEOUT_MS) || 120_000;
// Variables that point git at another repository, which would override -C.
const GIT_REPO_VARS = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_SHALLOW_FILE', 'GIT_PREFIX']);

function git(args, env, { cwd, input, encoding = 'utf8' } = {}) {
  const timeout = timeoutMs(env);
  const own = Object.fromEntries(Object.entries(env).filter(([k]) => !GIT_REPO_VARS.has(k)));
  return spawnSync('git', args, { cwd, input, encoding: encoding === 'buffer' ? undefined : encoding, timeout, maxBuffer: 512 * 1024 * 1024, env: { ...own, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true', SSH_ASKPASS: 'true', GIT_CONFIG_NOSYSTEM: '1' } });
}

const lastLine = (r) => String(r.stderr ?? '').trim().split('\n').filter(Boolean).pop() ?? '';

// A git command that reached (or tried to reach) the origin and did not finish.
function fetchFailed(r, operation, origin, tag, env) {
  const timedOut = r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM';
  const why = timedOut ? 'timed out after ' + timeoutMs(env) / 1000 + 's' : r.error ? r.error.message : 'git said: ' + (lastLine(r) || 'exit ' + r.status);
  return new GskillsError('GSKILLS_RELEASE_FETCH_FAILED', 'Could not reach ' + origin + ' to read release ' + tag + ' (' + operation + ' ' + why + ').', {
    fix: 'Check your network or the origin, then run the same command again.',
    context: { operation, origin, tag, reason: timedOut ? 'timeout' : 'unavailable' },
  });
}

function mismatch(what, { operation, origin, tag, expected, actual }) {
  return new GskillsError('GSKILLS_RELEASE_DIGEST_MISMATCH', 'Release ' + tag + ' from ' + origin + ' is not the release it was expected to be: ' + what + '. No release code ran and nothing was changed.', {
    fix: 'Do not install it. Check the tag and the digests in the release notes, and the origin, then try again.',
    context: { operation, origin, tag, expected, actual },
  });
}

// Every tag at the origin as {name: commit or object}, peeled to the commit an
// annotated tag points to. One request.
export function remoteTags(origin, env, tag = STABLE_TAG) {
  const r = git(['ls-remote', '--tags', '--', origin], env);
  if (r.status !== 0 || r.error) throw fetchFailed(r, 'git ls-remote', origin, tag, env);
  const tags = {};
  const peeled = {};
  for (const line of r.stdout.split('\n')) {
    const [sha, ref] = line.split('\t');
    if (!ref?.startsWith('refs/tags/')) continue;
    const name = ref.slice('refs/tags/'.length);
    if (name.endsWith('^{}')) peeled[name.slice(0, -3)] = sha;
    else tags[name] = sha;
  }
  return Object.fromEntries(Object.entries(tags).map(([n, sha]) => [n, { object: sha, commit: peeled[n] ?? sha }]));
}

// The files of one commit, written from git's own objects: no checkout, no
// attributes and no hooks, so nothing from the release runs.
function writeTree(repo, commit, dest, env, where) {
  const ls = git(['-C', repo, 'ls-tree', '-r', '-z', '--full-tree', commit], env);
  if (ls.status !== 0) throw mismatch('its files cannot be read (' + lastLine(ls) + ')', { ...where, expected: commit, actual: null });
  const entries = ls.stdout.split('\0').filter(Boolean).map((e) => { const [meta, file] = e.split('\t'); const [mode, type, sha] = meta.split(' '); return { mode, type, sha, file }; });
  const odd = entries.filter((e) => e.type !== 'blob' || !['100644', '100755'].includes(e.mode));
  if (odd.length) throw mismatch('it holds links or submodules (' + odd.slice(0, 5).map((e) => e.file).join(', ') + '), which a release may not', { ...where, expected: 'plain files', actual: odd[0].file });
  const unsafe = (f) => f.startsWith('/') || f.includes('\\') || f.split('/').some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git') || !path.resolve(dest, f).startsWith(dest + path.sep);
  const outside = entries.filter((e) => unsafe(e.file));
  if (outside.length) throw mismatch('it holds paths that leave its folder or name .git (' + outside.slice(0, 5).map((e) => JSON.stringify(e.file)).join(', ') + '), which a release may not', { ...where, expected: 'paths inside the release', actual: outside[0].file });
  const cat = git(['-C', repo, 'cat-file', '--batch'], env, { input: entries.map((e) => e.sha).join('\n') + '\n', encoding: 'buffer' });
  if (cat.status !== 0) throw mismatch('its files cannot be read', { ...where, expected: commit, actual: null });
  let at = 0;
  for (const e of entries) {
    const nl = cat.stdout.indexOf(10, at);
    const size = Number(cat.stdout.subarray(at, nl).toString().split(' ')[2]);
    const body = cat.stdout.subarray(nl + 1, nl + 1 + size);
    at = nl + 1 + size + 1;
    const out = path.join(dest, e.file);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, body, { mode: e.mode === '100755' ? 0o755 : 0o644 });
  }
}

// The skills' shared helpers and settings come from the release; the installer
// itself comes from the installer that is running, with each file outside
// lib/install that it imports, so a release that lacks one or holds an older
// copy still installs. test/install/release.test.mjs checks that this list
// covers every file the installer and its hooks import. A helper only skills
// use, such as lib/gbrain-verbs.mjs, stays the release's.
const SHARED = ['lib', 'config', 'LICENSE', 'THIRD_PARTY_NOTICES.md'];
export const INSTALLER_PARTS = ['install.mjs', 'bin', 'hooks', 'lib/core', 'lib/install', 'lib/follow', 'lib/gate', 'lib/content-policy.mjs', 'lib/env.mjs', 'lib/load-check.mjs', 'lib/privacy-check.mjs'];

// Fetches release <tag> from origin into a temporary folder and verifies it
// before any of its code runs: the tag exists, its commit and its manifest
// match what the caller expects, the manifest names that commit and tag, this
// installer can read it, and the commit's files are byte for byte what the
// manifest lists. Returns a source folder holding the release's payload and
// shared helpers, this installer and the manifest, and the identity to record.
export function fetchRelease({ tag, origin, expectCommit = null, expectManifest = null, runtimeDir, env, log = () => {} }) {
  const where = { origin, tag };
  log('Checking release ' + tag + ' at ' + origin + ' ...');
  const tags = remoteTags(origin, env, tag);
  if (!tags[tag]) {
    throw new GskillsError('GSKILLS_RELEASE_NOT_FOUND', origin + ' has no release tagged ' + tag + '.', {
      fix: 'Check the tag: git ls-remote --tags ' + origin,
      context: { operation: 'git ls-remote', origin, tag, expected: tag, actual: null },
    });
  }
  const commit = tags[tag].commit;
  if (expectCommit && commit !== expectCommit) throw mismatch('the tag points to ' + commit + ', not to the expected commit ' + expectCommit + ' (the tag moved, or the origin is not the one you meant)', { ...where, operation: 'git ls-remote', expected: expectCommit, actual: commit });
  if (!tags[manifestTag(tag)]) {
    throw new GskillsError('GSKILLS_RELEASE_NO_MANIFEST', 'Release ' + tag + ' at ' + origin + ' has no published manifest (tag ' + manifestTag(tag) + '), so it cannot be verified. It predates release manifests, or its manifest was not published.', {
      fix: 'Install a release that has a manifest, or install from a checkout: git clone ' + origin + ' && <checkout>/install.mjs',
      context: { operation: 'git ls-remote', origin, tag, expected: manifestTag(tag), actual: null },
    });
  }

  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gskills-release-'));
  try {
    const repo = path.join(tmp, 'repo.git');
    const init = git(['init', '-q', '--bare', repo], env);
    if (init.status !== 0) throw new Error('git init failed: ' + lastLine(init));
    const fetch = git(['-C', repo, 'fetch', '-q', '--no-tags', '--depth', '1', '--', origin, 'refs/tags/' + tag + ':refs/tags/' + tag, 'refs/tags/' + manifestTag(tag) + ':refs/tags/' + manifestTag(tag)], env);
    if (fetch.status !== 0 || fetch.error) throw fetchFailed(fetch, 'git fetch', origin, tag, env);
    const fetched = git(['-C', repo, 'rev-parse', '--verify', '--quiet', 'refs/tags/' + tag + '^{commit}'], env).stdout.trim();
    if (fetched !== commit) throw mismatch('the tag pointed to ' + commit + ' and then to ' + (fetched || 'nothing') + ' (it moved while it was fetched)', { ...where, operation: 'git fetch', expected: commit, actual: fetched || null });
    const type = git(['-C', repo, 'cat-file', '-t', 'refs/tags/' + manifestTag(tag)], env).stdout.trim();
    if (type !== 'blob') throw mismatch('tag ' + manifestTag(tag) + ' points to a ' + (type || 'missing object') + ', not to a manifest file', { ...where, operation: 'git fetch', expected: 'blob', actual: type || null });
    const raw = git(['-C', repo, 'cat-file', 'blob', 'refs/tags/' + manifestTag(tag)], env, { encoding: 'buffer' }).stdout;
    const manifestSha = sha256(raw);
    if (expectManifest && manifestSha !== expectManifest) throw mismatch('its manifest has sha256 ' + manifestSha + ', not the expected ' + expectManifest, { ...where, operation: 'manifest digest', expected: expectManifest, actual: manifestSha });
    let manifest;
    try { manifest = JSON.parse(raw.toString('utf8')); } catch { throw mismatch('its manifest is not valid JSON', { ...where, operation: 'manifest digest', expected: 'JSON', actual: manifestSha }); }
    const schemaVer = manifest?.schema_version;
    const minFmt = manifest?.installer_min;
    const schemaOk = typeof schemaVer === 'number' && Number.isInteger(schemaVer) && schemaVer >= 1 && schemaVer <= MANIFEST_SCHEMA;
    const minFmtOk = typeof minFmt === 'number' && Number.isInteger(minFmt) && minFmt >= 1 && minFmt <= INSTALLER_FORMAT;
    if (!schemaOk || !minFmtOk) {
      const rerunCmd = releaseInstallCommand({ tag, origin, expectCommit, expectManifest });
      throw new GskillsError('GSKILLS_RELEASE_INCOMPATIBLE', 'Release ' + tag + ' needs an installer that reads manifest format ' + (minFmt ?? schemaVer) + '; this installer reads format ' + INSTALLER_FORMAT + '.', {
        fix: 'Update your gskills checkout (git pull), then run its ' + rerunCmd,
        context: { operation: 'manifest format', origin, tag, expected: INSTALLER_FORMAT, actual: minFmt ?? schemaVer },
      });
    }
    if (manifest.commit !== commit) throw mismatch('its manifest names commit ' + (manifest.commit ?? 'none') + ', and the tag points to ' + commit, { ...where, operation: 'manifest commit', expected: manifest.commit ?? null, actual: commit });
    if (manifest.tag !== tag) throw mismatch('its manifest names tag ' + (manifest.tag ?? 'none'), { ...where, operation: 'manifest tag', expected: tag, actual: manifest.tag ?? null });

    const tree = path.join(tmp, 'tree');
    writeTree(repo, commit, tree, env, { ...where, operation: 'release files' });
    const built = manifestText(buildManifest(dirSource(tree), { commit, tag, checks: manifest.checks ?? null }));
    if (built !== raw.toString('utf8')) {
      const byPath = (m) => new Map((m.files ?? []).map((f) => [f.path, f.sha256 + (f.executable ? ' (executable)' : '')]));
      const [a, b] = [byPath(manifest), byPath(JSON.parse(built))];
      const differ = [...new Set([...a.keys(), ...b.keys()])].filter((p) => a.get(p) !== b.get(p)).sort();
      const first = differ[0];
      throw mismatch(differ.length ? differ.length + ' file' + (differ.length > 1 ? 's differ' : ' differs') + ' from the manifest (' + differ.slice(0, 5).join(', ') + ')' : 'its manifest is not what its files give', { ...where, operation: 'release files', expected: first ? (a.get(first) ?? 'not listed') : manifestSha, actual: first ? (b.get(first) ?? 'not listed') : sha256(built) });
    }

    const src = path.join(tmp, 'source');
    const installerOwned = INSTALLER_PARTS.map((rel) => path.join(tree, rel));
    const skillsTreeRoot = path.join(tree, 'skills');
    const skillsTreeFilter = repoSkillsTreeCopyFilter(skillsTreeRoot);
    const fromRelease = (s) => !installerOwned.some((owned) => s === owned || s.startsWith(owned + path.sep)) && (s === skillsTreeRoot || !s.startsWith(skillsTreeRoot + path.sep) || skillsTreeFilter(s));
    for (const rel of [...PAYLOAD, ...SHARED]) if (fs.existsSync(path.join(tree, rel))) fs.cpSync(path.join(tree, rel), path.join(src, rel), { recursive: true, filter: fromRelease });
    for (const rel of INSTALLER_PARTS) {
      const dest = path.join(src, rel);
      fs.rmSync(dest, { recursive: true, force: true });
      if (fs.existsSync(path.join(runtimeDir, rel))) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.cpSync(path.join(runtimeDir, rel), dest, { recursive: true });
      }
    }
    fs.writeFileSync(path.join(src, MANIFEST_NAME), raw);
    log('Release ' + tag + ' verified: commit ' + commit + ', manifest sha256 ' + manifestSha + '.');
    return { srcDir: src, release: { kind: 'release', origin, tag, commit, manifest_sha256: manifestSha }, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

// The name to install the stable release by: a release tag at the stable
// commit that has a published manifest, preferring a final version over a
// prerelease and a higher version over a lower one.
function stableName(tags, commit) {
  const rank = (n) => { const v = /^v?(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(n); return v ? [1, v[4] ? 0 : 1, +v[1], +v[2], +v[3]] : [0, 0, 0, 0, 0]; };
  const cmp = (a, b) => { const [x, y] = [rank(a), rank(b)]; const i = x.findIndex((v, k) => v !== y[k]); return i < 0 ? (a < b ? -1 : a > b ? 1 : 0) : x[i] - y[i]; };
  const names = Object.keys(tags).filter((n) => n !== STABLE_TAG && isReleaseTag(n) && tags[manifestTag(n)] && tags[n].commit === commit);
  return names.sort(cmp).pop() ?? null;
}

// Builds a pin-preserving install.mjs --release command, keeping --origin,
// --expect-commit, and --expect-manifest flags whenever supplied.
export function releaseInstallCommand({ tag, origin = DEFAULT_ORIGIN, expectCommit = null, expectManifest = null }) {
  const parts = ['install.mjs', '--release', shellQuote(tag)];
  if (origin && origin !== DEFAULT_ORIGIN) parts.push('--origin', shellQuote(origin));
  if (expectCommit) parts.push('--expect-commit', shellQuote(expectCommit));
  if (expectManifest) parts.push('--expect-manifest', shellQuote(expectManifest));
  return parts.join(' ');
}

// The command that installs a release from origin, pinned to its commit.
export const upgradeCommand = (release, origin) => releaseInstallCommand({ tag: release.tag, origin, expectCommit: release.commit });

// gskills updates: compares the install with the release the origin marks
// stable, in one request, only when asked. Nothing runs on a schedule and
// nothing about the install is sent anywhere.
export function checkUpdates(paths, env) {
  let receipt = null;
  try { receipt = readJson(paths.receipt); } catch {}
  const kept = Object.entries(receipt?.skills ?? {}).filter(([, r]) => r.kept_after_move).sort(([a], [b]) => a.localeCompare(b)).map(([name, r]) => ({ name, ...r.kept_after_move }));
  const base = { schema_version: 1, checked_at: new Date().toISOString(), kept_after_move: kept };
  if (env.GSKILLS_UPDATE_CHECK === 'off') return { ...base, status: 'disabled', reason: 'GSKILLS_UPDATE_CHECK=off', origin: null, installed: null, stable: null, upgrade: null };
  if (!fs.existsSync(paths.state)) throw new GskillsError('GSKILLS_NOT_INSTALLED', 'gskills is not installed for this user (' + paths.state + ' is missing).', { fix: 'Run install.mjs from a gskills checkout.' });
  const src = receipt?.source ?? null;
  const origin = releaseOrigin(src?.kind === 'release' ? src.origin : null, env);
  const installed = src ? { tag: src.kind === 'release' ? src.tag : null, commit: src.commit ?? null, from: src.kind ?? null } : null;
  const tags = remoteTags(origin, env, STABLE_TAG);
  const stableCommit = tags[STABLE_TAG]?.commit ?? null;
  const stableTag = stableCommit ? stableName(tags, stableCommit) : null;
  const stable = stableCommit ? { tag: stableTag, commit: stableCommit } : null;
  const upgrade = stableTag ? upgradeCommand(stable, origin) : null;
  const out = (status, reason = null) => ({ ...base, status, reason, origin, installed, stable, upgrade: status === 'newer' ? upgrade : null });
  if (!stable) return out('stale', 'no-stable-release');
  if (!receipt) return out('stale', 'no-receipt');
  if (!installed.commit) return out('stale', 'unknown-commit');
  if (src.kind !== 'release' && src.dirty) return out('stale', 'uncommitted-changes');
  if (installed.commit === stableCommit) return out('up_to_date');
  return src.kind === 'release' ? out('newer') : out('stale', 'not-a-release');
}
