import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GskillsError } from './errors.mjs';
import { readManifest } from './gbrain.mjs';
import { buildManifest, dirSource, INSTALLER_FORMAT, MANIFEST_NAME, MANIFEST_SCHEMA, manifestText, PAYLOAD, RUNTIME as MANIFEST_RUNTIME, SELF_EXCLUDED } from './manifest.mjs';
import { loadSets } from './sets.mjs';
import { sourceSkills } from './skills.mjs';
import { proxyFor } from './proxy.mjs';
import { isCommitPinnedReceipt, observedTargetKey, readSyncState, updateMode } from './sync-state.mjs';
import { lastUpdateCheck } from './update-notice.mjs';
import { cleanVersion, compareVersions, homeCommand, JUNK, parseFrontmatter, readJson, repoSkillsTreeCopyFilter, sha256, shellQuote } from './util.mjs';

// A release is a tag in the gskills git repository, plus a second tag,
// manifest/<tag>, that points straight at the bytes of its release manifest.
// The manifest names the release commit, so it cannot sit inside that commit.
export const DEFAULT_ORIGIN = 'https://github.com/garrytan/gskills.git';
export const STABLE_TAG = 'stable';
export const manifestTag = (tag) => 'manifest/' + tag;

const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const HEX = (n) => new RegExp('^[0-9a-f]{' + n + '}$');
const WITHDRAWN = 'withdrawn/';
const isReleaseTag = (t) => TAG.test(t) && !t.includes('..') && !t.endsWith('.lock') && !t.startsWith('manifest/') && !t.startsWith(WITHDRAWN);
export const isBranchName = (b) => typeof b === 'string' && BRANCH.test(b) && !b.includes('..') && !b.endsWith('.lock') && !b.endsWith('/') && !b.startsWith('/');

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const SCP_STYLE_RE = /^[^/]*:/;

// Unified classifier for local origins (plain filesystem paths and file:// URLs).
export function isLocalOrigin(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const o = raw.trim();
  if (/^file:\/\//i.test(o)) return true;
  if (URL_SCHEME_RE.test(o)) return false;
  if (SCP_STYLE_RE.test(o)) return false;
  return true;
}

export function localOriginPath(raw) {
  if (!isLocalOrigin(raw)) return null;
  const o = raw.trim();
  if (/^file:\/\//i.test(o)) {
    try {
      const u = new URL(o);
      if (u.hostname && u.hostname !== 'localhost') {
        throw new GskillsError('GSKILLS_USAGE', 'file:// release origin names a remote host ("' + u.hostname + '").', { fix: 'Use a local path, file:///path/to/repo, or an HTTPS/SSH git URL.' });
      }
      return fileURLToPath(u);
    } catch (e) {
      if (e instanceof GskillsError) throw e;
      throw new GskillsError('GSKILLS_USAGE', 'The release origin "' + o + '" is not a valid file:// URL.', { fix: 'Use a local path or valid file:///path/to/repo URL.' });
    }
  }
  return path.resolve(o);
}

// The origin to fetch releases from: --origin, else GSKILLS_ORIGIN, else the
// gskills repository. A URL with a user name, password, query or fragment in
// it is refused, since any of them can carry a credential. A local path is
// made absolute, since git reads it from more than one folder.
export function releaseOrigin(origin, env = process.env) {
  const raw = origin ?? (env?.GSKILLS_ORIGIN || DEFAULT_ORIGIN);
  const o = typeof raw === 'string' ? raw.trim() : String(raw ?? '');
  if (!o) return DEFAULT_ORIGIN;
  if (o.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', 'The release origin starts with "-", so git would read it as an option.', { fix: 'Give the repository URL or path; a local path that starts with "-" can be written as ./-name.' });
  const url = URL_SCHEME_RE.test(o);
  if (url && /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(o)) {
    throw new GskillsError('GSKILLS_USAGE', 'The release origin has a user name or password in it, which gskills would record in the receipt.', { fix: 'Use the origin URL without them; git reads credentials from its own credential helper.' });
  }
  if (url && /[?#]/.test(o)) {
    throw new GskillsError('GSKILLS_USAGE', 'The release origin has a query or a fragment in it, which can carry a credential and which gskills would record in the receipt.', { fix: 'Use the plain repository URL; git reads credentials from its own credential helper.' });
  }
  if (/^file:\/\//i.test(o)) {
    localOriginPath(o);
    return o;
  }
  return url || SCP_STYLE_RE.test(o) ? o : path.resolve(o);
}

// Exact 5-level origin precedence:
//   --origin > GSKILLS_ORIGIN > sync/state.json config.origin > receipt.source.origin (release|branch) > DEFAULT_ORIGIN
export function resolveEffectiveOrigin({ cliOrigin = null, env = process.env, syncConfig = null, receipt = null } = {}) {
  let raw = null;
  let source = 'default';
  if (typeof cliOrigin === 'string' && cliOrigin.trim()) {
    raw = cliOrigin.trim();
    source = 'cli';
  } else if (typeof env?.GSKILLS_ORIGIN === 'string' && env.GSKILLS_ORIGIN.trim()) {
    raw = env.GSKILLS_ORIGIN.trim();
    source = 'env';
  } else if (typeof syncConfig?.origin === 'string' && syncConfig.origin.trim()) {
    raw = syncConfig.origin.trim();
    source = 'sync_config';
  } else if ((receipt?.source?.kind === 'release' || receipt?.source?.kind === 'branch') && typeof receipt.source.origin === 'string' && receipt.source.origin.trim()) {
    raw = receipt.source.origin.trim();
    source = 'receipt';
  } else {
    raw = DEFAULT_ORIGIN;
    source = 'default';
  }
  const origin = releaseOrigin(raw, env);
  const local = isLocalOrigin(origin);
  const localPath = local ? localOriginPath(origin) : null;
  const exists = local ? fs.existsSync(localPath) : null;
  return { origin, source, local, localPath, exists };
}

export function checkReleaseArgs({ release, expectCommit, expectManifest }) {
  if (release !== null && !isReleaseTag(release)) {
    throw new GskillsError('GSKILLS_USAGE', '"' + release + '" is not a release tag.', { fix: 'install.mjs --release <tag>, for example --release v1.0.0' });
  }
  if (expectCommit !== null && !HEX(40).test(expectCommit)) throw new GskillsError('GSKILLS_USAGE', '--expect-commit needs a 40-character commit.', { fix: 'Copy the commit from the release notes.' });
  if (expectManifest !== null && !HEX(64).test(expectManifest)) throw new GskillsError('GSKILLS_USAGE', '--expect-manifest needs the 64-character sha256 of the release manifest.', { fix: 'Copy it from the release notes.' });
  if (release === null && (expectCommit !== null || expectManifest !== null)) throw new GskillsError('GSKILLS_USAGE', '--expect-commit and --expect-manifest go with --release.', { fix: 'install.mjs --release <tag> --expect-commit <sha>' });
}

const timeoutMs = (env) => Number(env?.GSKILLS_FETCH_TIMEOUT_MS) || 120_000;
// Variables that point git at another repository, which would override -C.
const GIT_REPO_VARS = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_SHALLOW_FILE', 'GIT_PREFIX']);

function git(args, env, { cwd = path.parse(path.resolve(os.homedir())).root, input, encoding = 'utf8' } = {}) {
  const timeout = timeoutMs(env);
  const own = Object.fromEntries(Object.entries(env ?? process.env).filter(([k]) => !GIT_REPO_VARS.has(k)));
  return spawnSync('git', args, { cwd, input, encoding: encoding === 'buffer' ? undefined : encoding, timeout, maxBuffer: 512 * 1024 * 1024, env: { ...own, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true', SSH_ASKPASS: 'true', GIT_CONFIG_NOSYSTEM: '1' } });
}

const lastLine = (r) => String(r.stderr ?? '').trim().split('\n').filter(Boolean).pop() ?? '';

// A git command that reached (or tried to reach) the origin and did not finish.
function fetchFailed(r, operation, origin, tag, env) {
  const timedOut = r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM';
  const why = timedOut ? 'timed out after ' + timeoutMs(env) / 1000 + 's' : r.error ? r.error.message : 'git said: ' + (lastLine(r) || 'exit ' + r.status);
  const set = git(['config', '--get-urlmatch', 'http.proxy', origin], env);
  const signIn = /\b407\b/.test(why);
  // An HTTP error other than 407 comes from the origin, so the proxy works.
  const proxy = signIn || !/returned error|not found/i.test(why) ? proxyFor(origin, env, set.status === 0 ? set.stdout.replace(/\n$/, '') : null) : null;
  return new GskillsError('GSKILLS_RELEASE_FETCH_FAILED', 'Could not reach ' + origin + (proxy ? ' through ' + proxy.label : '') + ' to read release ' + tag + ' (' + operation + ' ' + (proxy?.hide(why) ?? why) + ').' + (proxy && signIn ? ' The proxy asks for a user name and password (HTTP 407).' : ''), {
    fix: proxy?.fix ?? 'Check your network or the origin, then run the same command again.',
    ...(proxy ? { recovery: 'Nothing was changed. ' + (signIn ? 'The proxy answered, so your network works.' : 'The proxy or the network behind it may be down.') } : {}),
    context: { operation, origin, tag, reason: timedOut ? 'timeout' : 'unavailable', ...(proxy ? { proxy: proxy.address ?? 'set' } : {}) },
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

// Whether a version was called back: the origin has a tag withdrawn/<version>
// for it. An install from a branch or a checkout at that version's commit counts.
export function isWithdrawn(tags, { tag = null, commit = null } = {}) {
  if (tag && tags[WITHDRAWN + tag]) return true;
  return Boolean(commit) && Object.keys(tags).some((n) => n.startsWith(WITHDRAWN) && (tags[n.slice(WITHDRAWN.length)] ?? tags[n]).commit === commit);
}

// The commit SHA at refs/heads/<branch> on origin. One request.
export function remoteBranchCommit(origin, branch = 'main', env = process.env) {
  if (!isBranchName(branch)) {
    throw new GskillsError('GSKILLS_USAGE', '"' + branch + '" is not a valid branch name.', { fix: 'Use a branch name such as main.' });
  }
  const r = git(['ls-remote', '--heads', '--', origin, 'refs/heads/' + branch], env);
  if (r.status !== 0 || r.error) throw fetchFailed(r, 'git ls-remote', origin, branch, env);
  for (const line of r.stdout.split('\n')) {
    const [sha, ref] = line.split('\t');
    if (ref === 'refs/heads/' + branch && HEX(40).test(sha)) return sha;
  }
  return null;
}

export const WRITE_TREE_BATCH_BYTES = 128 * 1024 * 1024;

export function batchTreeEntries(entries, maxBytes = WRITE_TREE_BATCH_BYTES) {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : WRITE_TREE_BATCH_BYTES;
  const batches = [];
  let current = [];
  let bytes = 0;
  for (const e of entries) {
    const est = (Number.isFinite(e.size) && e.size >= 0 ? e.size : 0) + 128;
    if (current.length > 0 && bytes + est > limit) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(e);
    bytes += est;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

// Published benchmark results are checked like every other file but never
// written to disk: nothing an install uses is in them.
const CHECK_ONLY = 'bench/results/';

// The files of one commit, written from git's own objects: no checkout, no
// attributes and no hooks, so nothing from the release runs. Returns the
// CHECK_ONLY files it read but did not write, as a manifest lists them.
export function writeTree(repo, commit, dest, env, where, { maxBatchBytes = WRITE_TREE_BATCH_BYTES } = {}) {
  const unwritten = new Map();
  const ls = git(['-C', repo, 'ls-tree', '-r', '-l', '-z', '--full-tree', commit], env);
  if (ls.status !== 0 || ls.error) throw mismatch('its files cannot be read (' + lastLine(ls) + ')', { ...where, expected: commit, actual: null });
  const entries = ls.stdout.split('\0').filter(Boolean).map((e) => {
    const tab = e.indexOf('\t');
    if (tab === -1) throw mismatch('its files cannot be read', { ...where, expected: commit, actual: null });
    const [mode, type, sha, rawSize] = e.slice(0, tab).trim().split(/\s+/);
    return { mode, type, sha, size: Number(rawSize), file: e.slice(tab + 1) };
  });
  const odd = entries.filter((e) => e.type !== 'blob' || !['100644', '100755'].includes(e.mode));
  if (odd.length) throw mismatch('it holds links or submodules (' + odd.slice(0, 5).map((e) => e.file).join(', ') + '), which a release may not', { ...where, expected: 'plain files', actual: odd[0].file });
  const badSize = entries.filter((e) => !Number.isInteger(e.size) || e.size < 0);
  if (badSize.length) throw mismatch('its file sizes cannot be read', { ...where, expected: commit, actual: badSize[0].file });
  const resolvedDest = path.resolve(dest);
  const unsafe = (f) => f.startsWith('/') || f.includes('\\') || f.split('/').some((s) => s === '' || s === '.' || s === '..' || s.toLowerCase() === '.git') || !path.resolve(resolvedDest, f).startsWith(resolvedDest + path.sep);
  const outside = entries.filter((e) => unsafe(e.file));
  if (outside.length) throw mismatch('it holds paths that leave its folder or name .git (' + outside.slice(0, 5).map((e) => JSON.stringify(e.file)).join(', ') + '), which a release may not', { ...where, expected: 'paths inside the release', actual: outside[0].file });
  fs.mkdirSync(resolvedDest, { recursive: true });
  for (const batch of batchTreeEntries(entries, maxBatchBytes)) {
    const cat = git(['-C', repo, 'cat-file', '--batch'], env, { input: batch.map((e) => e.sha).join('\n') + '\n', encoding: 'buffer' });
    if (cat.status !== 0 || cat.error) throw mismatch('its files cannot be read', { ...where, expected: commit, actual: null });
    let at = 0;
    for (const e of batch) {
      const nl = cat.stdout.indexOf(10, at);
      if (nl === -1) throw mismatch('its files cannot be read', { ...where, expected: commit, actual: null });
      const parts = cat.stdout.subarray(at, nl).toString().split(' ');
      const size = Number(parts[2]);
      if (parts.length !== 3 || parts[0] !== e.sha || parts[1] !== 'blob' || !Number.isInteger(size) || size !== e.size || nl + 1 + size + 1 > cat.stdout.length || cat.stdout[nl + 1 + size] !== 10) {
        throw mismatch('its files cannot be read', { ...where, expected: commit, actual: null });
      }
      const body = cat.stdout.subarray(nl + 1, nl + 1 + size);
      at = nl + 1 + size + 1;
      if (e.file.startsWith(CHECK_ONLY)) {
        if (!JUNK.has(path.basename(e.file))) unwritten.set(e.file, { sha256: sha256(body), bytes: size, executable: e.mode === '100755' });
        continue;
      }
      const out = path.join(resolvedDest, e.file);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, body, { mode: e.mode === '100755' ? 0o755 : 0o644 });
    }
    if (at !== cat.stdout.length) throw mismatch('its files cannot be read', { ...where, expected: commit, actual: null });
  }
  return unwritten;
}

// Walks every non-junk file in tree minus SELF_EXCLUDED and verifies exact
// bidirectional equality against manifest.files[] (path, bytes, sha256, executable).
function verifyBidirectionalFiles(tree, manifest, where, unwritten) {
  if (!Array.isArray(manifest?.files) || !manifest.files.length) {
    throw mismatch('its manifest has no files inventory', { ...where, operation: 'release files', expected: 'non-empty manifest.files[]', actual: null });
  }
  const actualFiles = new Map(unwritten);
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name === '.git') continue;
      const full = path.join(dir, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw mismatch('release tree holds a symbolic link (' + r + ')', { ...where, operation: 'release files', expected: 'plain files', actual: r });
      }
      if (lst.isDirectory()) {
        walk(full, r);
      } else if (lst.isFile()) {
        if (JUNK.has(e.name) || SELF_EXCLUDED.includes(r)) continue;
        const body = fs.readFileSync(full);
        actualFiles.set(r, { sha256: sha256(body), bytes: body.length, executable: (lst.mode & 0o111) !== 0 });
      }
    }
  };
  walk(tree, '');

  const listed = new Map();
  for (const f of manifest.files) {
    if (!f || typeof f.path !== 'string' || !f.path || listed.has(f.path)) {
      throw mismatch('its manifest has a duplicate or invalid file entry (' + String(f?.path ?? 'empty') + ')', { ...where, operation: 'release files', expected: 'unique file paths', actual: String(f?.path ?? '') });
    }
    listed.set(f.path, { sha256: f.sha256, bytes: f.bytes, executable: Boolean(f.executable) });
  }

  const differ = [];
  for (const p of new Set([...listed.keys(), ...actualFiles.keys()])) {
    const exp = listed.get(p);
    const act = actualFiles.get(p);
    if (!exp || !act || exp.sha256 !== act.sha256 || exp.bytes !== act.bytes || exp.executable !== act.executable) {
      differ.push(p);
    }
  }
  differ.sort();
  if (differ.length) {
    const first = differ[0];
    const fmt = (entry) => (entry ? entry.sha256 + ' (' + entry.bytes + 'b' + (entry.executable ? ', executable' : '') + ')' : 'not listed');
    throw mismatch(
      differ.length + ' file' + (differ.length > 1 ? 's differ' : ' differs') + ' from the manifest (' + differ.slice(0, 5).join(', ') + ')',
      { ...where, operation: 'release files', expected: fmt(listed.get(first)), actual: fmt(actualFiles.get(first)) },
    );
  }
}

// The skills' shared helpers and settings come from the release; the installer
// itself comes from the installer that is running, with each file outside
// lib/install that it imports, so a release that lacks one or holds an older
// copy still installs. test/install/release.test.mjs checks that this list
// covers every file the installer and its hooks import. A helper only skills
// use, such as lib/gbrain-verbs.mjs, stays the release's.
const SHARED = ['lib', 'config', 'LICENSE', 'THIRD_PARTY_NOTICES.md'];
export const INSTALLER_PARTS = ['install.mjs', 'bin', 'hooks', 'lib/core', 'lib/install', 'lib/follow', 'lib/gate', 'lib/boundary-lint.mjs', 'lib/compose-check.mjs', 'lib/content-policy.mjs', 'lib/env.mjs', 'lib/gbrain-bin.mjs', 'lib/load-check.mjs', 'lib/outbound-firewall.mjs', 'lib/privacy-check.mjs'];

// The name to install the stable release by: a release tag at the stable
// commit that has a published manifest, preferring a final version over a
// prerelease and a higher version over a lower one.
export function stableName(tags, commit) {
  const rank = (n) => { const v = /^v?(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(n); return v ? [1, v[4] ? 0 : 1, +v[1], +v[2], +v[3]] : [0, 0, 0, 0, 0]; };
  const cmp = (a, b) => { const [x, y] = [rank(a), rank(b)]; const i = x.findIndex((v, k) => v !== y[k]); return i < 0 ? (a < b ? -1 : a > b ? 1 : 0) : x[i] - y[i]; };
  const names = Object.keys(tags).filter((n) => n !== STABLE_TAG && isReleaseTag(n) && tags[manifestTag(n)] && tags[n].commit === commit);
  return names.sort(cmp).pop() ?? null;
}

// Fetches and byte-verifies release <tag> from origin into a temporary tree
// BEFORE any of its code runs. Resolves tag === 'stable' via stableName() to
// its version tag (vX.Y.Z) before checking manifest/<vX.Y.Z>. Enforces exact
// bidirectional manifest.files[] equality even when allowIncompatible is true
// (allowing sync to inspect installer_min and spawn the verified child or hold).
export function fetchVerifiedTree({ tag, origin, expectCommit = null, expectManifest = null, allowIncompatible = false, allowWithdrawn = false, env = process.env, log = () => {} }) {
  const requestedTag = tag;
  log('Checking release ' + tag + ' at ' + origin + ' ...');
  const tags = remoteTags(origin, env, tag);
  if (!tags[tag]) {
    throw new GskillsError('GSKILLS_RELEASE_NOT_FOUND', origin + ' has no release tagged ' + tag + '.', {
      fix: 'Check the tag: git ls-remote --tags -- ' + shellQuote(origin),
      context: { operation: 'git ls-remote', origin, tag, expected: tag, actual: null },
    });
  }
  const commit = tags[tag].commit;
  let effectiveTag = tag;
  if (tag === STABLE_TAG && !tags[manifestTag(STABLE_TAG)]) {
    const resolved = stableName(tags, commit);
    if (!resolved) {
      throw new GskillsError('GSKILLS_RELEASE_NO_MANIFEST', 'Release ' + tag + ' at ' + origin + ' points to ' + commit + ' but has no version tag with a published manifest.', {
        fix: 'Inspect available release tags: git ls-remote --tags -- ' + shellQuote(origin) + ', then install a version tag that has a matching manifest/<tag>.',
        context: { operation: 'git ls-remote', origin, tag, expected: manifestTag(tag), actual: null },
      });
    }
    effectiveTag = resolved;
  }
  const where = { origin, tag: effectiveTag };
  if (!allowWithdrawn && isWithdrawn(tags, { tag: effectiveTag, commit })) {
    const stable = tags[STABLE_TAG]?.commit;
    const current = stable && !isWithdrawn(tags, { commit: stable }) ? stableName(tags, stable) : null;
    throw new GskillsError('GSKILLS_RELEASE_WITHDRAWN', 'Release ' + effectiveTag + ' was called back, so gskills does not install it.', {
      fix: current ? 'Install the current release: ' + releaseInstallCommand({ tag: current, origin }) : 'Wait for the next release.',
      context: { operation: 'git ls-remote', origin, tag: effectiveTag, expected: 'a release that was not called back', actual: WITHDRAWN + effectiveTag },
    });
  }
  if (expectCommit && commit !== expectCommit) {
    throw mismatch('the tag points to ' + commit + ', not to the expected commit ' + expectCommit + ' (the tag moved, or the origin is not the one you meant)', { ...where, operation: 'git ls-remote', expected: expectCommit, actual: commit });
  }
  if (!tags[manifestTag(effectiveTag)]) {
    throw new GskillsError('GSKILLS_RELEASE_NO_MANIFEST', 'Release ' + effectiveTag + ' at ' + origin + ' has no published manifest (tag ' + manifestTag(effectiveTag) + '), so it cannot be verified. It predates release manifests, or its manifest was not published.', {
      fix: 'Inspect available tags with: git ls-remote --tags -- ' + shellQuote(origin) + ', and install a release tag that publishes ' + manifestTag('<tag>') + '.',
      context: { operation: 'git ls-remote', origin, tag: effectiveTag, expected: manifestTag(effectiveTag), actual: null },
    });
  }

  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gskills-release-'));
  try {
    const repo = path.join(tmp, 'repo.git');
    const init = git(['init', '-q', '--bare', repo], env);
    if (init.status !== 0) throw new Error('git init failed: ' + lastLine(init));
    const fetch = git(['-C', repo, 'fetch', '-q', '--no-tags', '--depth', '1', '--', origin, 'refs/tags/' + effectiveTag + ':refs/tags/' + effectiveTag, 'refs/tags/' + manifestTag(effectiveTag) + ':refs/tags/' + manifestTag(effectiveTag)], env);
    if (fetch.status !== 0 || fetch.error) throw fetchFailed(fetch, 'git fetch', origin, effectiveTag, env);
    const fetched = git(['-C', repo, 'rev-parse', '--verify', '--quiet', 'refs/tags/' + effectiveTag + '^{commit}'], env).stdout.trim();
    if (fetched !== commit) throw mismatch('the tag pointed to ' + commit + ' and then to ' + (fetched || 'nothing') + ' (it moved while it was fetched)', { ...where, operation: 'git fetch', expected: commit, actual: fetched || null });
    const type = git(['-C', repo, 'cat-file', '-t', 'refs/tags/' + manifestTag(effectiveTag)], env).stdout.trim();
    if (type !== 'blob') throw mismatch('tag ' + manifestTag(effectiveTag) + ' points to a ' + (type || 'missing object') + ', not to a manifest file', { ...where, operation: 'git fetch', expected: 'blob', actual: type || null });
    const raw = git(['-C', repo, 'cat-file', 'blob', 'refs/tags/' + manifestTag(effectiveTag)], env, { encoding: 'buffer' }).stdout;
    const manifestSha = sha256(raw);
    if (expectManifest && manifestSha !== expectManifest) throw mismatch('its manifest has sha256 ' + manifestSha + ', not the expected ' + expectManifest, { ...where, operation: 'manifest digest', expected: expectManifest, actual: manifestSha });
    let manifest;
    try { manifest = JSON.parse(raw.toString('utf8')); } catch { throw mismatch('its manifest is not valid JSON', { ...where, operation: 'manifest digest', expected: 'JSON', actual: manifestSha }); }
    const schemaVer = manifest?.schema_version;
    const minFmt = manifest?.installer_min;
    const schemaOk = typeof schemaVer === 'number' && Number.isInteger(schemaVer) && schemaVer >= 1 && schemaVer <= MANIFEST_SCHEMA;
    const minFmtValid = typeof minFmt === 'number' && Number.isInteger(minFmt) && minFmt >= 1;
    const minFmtOk = minFmtValid && minFmt <= INSTALLER_FORMAT;
    if (!schemaOk || !minFmtValid || (!allowIncompatible && !minFmtOk)) {
      const rerunCmd = releaseInstallCommand({ tag: effectiveTag, origin, expectCommit, expectManifest });
      throw new GskillsError('GSKILLS_RELEASE_INCOMPATIBLE', 'Release ' + effectiveTag + ' needs an installer that reads manifest format ' + (minFmt ?? schemaVer) + '; this installer reads format ' + INSTALLER_FORMAT + '.', {
        fix: 'Update your gskills checkout (git fetch origin refs/tags/stable && git merge --ff-only FETCH_HEAD), then run its ' + rerunCmd,
        context: { operation: 'manifest format', origin, tag: effectiveTag, expected: INSTALLER_FORMAT, actual: minFmt ?? schemaVer },
      });
    }
    if (manifest.commit !== commit) throw mismatch('its manifest names commit ' + (manifest.commit ?? 'none') + ', and the tag points to ' + commit, { ...where, operation: 'manifest commit', expected: manifest.commit ?? null, actual: commit });
    if (manifest.tag !== effectiveTag) throw mismatch('its manifest names tag ' + (manifest.tag ?? 'none'), { ...where, operation: 'manifest tag', expected: effectiveTag, actual: manifest.tag ?? null });

    const tree = path.join(tmp, 'tree');
    const unwritten = writeTree(repo, commit, tree, env, { ...where, operation: 'release files' });
    verifyBidirectionalFiles(tree, manifest, where, unwritten);
    if (minFmtOk) {
      const rebuilt = buildManifest(dirSource(tree), { commit, tag: effectiveTag, checks: manifest.checks ?? null });
      rebuilt.files = [...rebuilt.files, ...[...unwritten].map(([file, digest]) => ({ path: file, ...digest }))].sort((a, b) => (a.path < b.path ? -1 : 1));
      const built = manifestText(rebuilt);
      if (built !== raw.toString('utf8')) {
        const byPath = (m) => new Map((m.files ?? []).map((f) => [f.path, f.sha256 + (f.executable ? ' (executable)' : '')]));
        const [a, b] = [byPath(manifest), byPath(JSON.parse(built))];
        const differ = [...new Set([...a.keys(), ...b.keys()])].filter((p) => a.get(p) !== b.get(p)).sort();
        const first = differ[0];
        throw mismatch(differ.length ? differ.length + ' file' + (differ.length > 1 ? 's differ' : ' differs') + ' from the manifest (' + differ.slice(0, 5).join(', ') + ')' : 'its manifest is not what its files give', { ...where, operation: 'release files', expected: first ? (a.get(first) ?? 'not listed') : manifestSha, actual: first ? (b.get(first) ?? 'not listed') : sha256(built) });
      }
    }

    let taggerDate = null;
    const tsOut = git(['-C', repo, 'for-each-ref', '--format=%(taggerdate:unix) %(committerdate:unix)', 'refs/tags/' + effectiveTag], env);
    if (tsOut.status === 0) {
      const unix = tsOut.stdout.trim().split(/\s+/).map(Number).find((n) => Number.isFinite(n) && n > 0);
      if (unix) taggerDate = new Date(unix * 1000).toISOString();
    }
    fs.writeFileSync(path.join(tree, MANIFEST_NAME), raw);
    log('Release ' + effectiveTag + ' verified: commit ' + commit + ', manifest sha256 ' + manifestSha + '.');
    return {
      kind: 'release',
      origin,
      dir: tree,
      treeDir: tree,
      repoDir: repo,
      tmpDir: tmp,
      manifest,
      derived: manifest,
      raw,
      manifestRaw: raw,
      manifestSha,
      tag: effectiveTag,
      requestedTag,
      branch: null,
      commit,
      taggerDate,
      compatible: minFmtOk,
      release: {
        kind: 'release',
        origin,
        tag: effectiveTag,
        commit,
        manifest_sha256: manifestSha,
        commit_pinned: Boolean(expectCommit || expectManifest),
        ...(expectCommit ? { expect_commit: expectCommit } : {}),
        ...(expectManifest ? { expect_manifest: expectManifest } : {}),
      },
      cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
    };
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

// Fetches release <tag> from origin into a temporary folder and verifies it
// before any of its code runs, then overlays the running installer parts so
// older releases install cleanly with the current installer.
export function fetchRelease({ tag, origin, expectCommit = null, expectManifest = null, runtimeDir, env, log = () => {} }) {
  const verified = fetchVerifiedTree({ tag, origin, expectCommit, expectManifest, allowIncompatible: false, env, log });
  try {
    const src = path.join(verified.tmpDir, 'source');
    const tree = verified.treeDir;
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
    fs.writeFileSync(path.join(src, MANIFEST_NAME), verified.manifestRaw);
    return { srcDir: src, release: verified.release, manifest: verified.manifest, cleanup: verified.cleanup };
  } catch (e) {
    verified.cleanup();
    throw e;
  }
}

// Fetches a branch (default: main) by pinned commit via bare repo + writeTree
// (zero git hooks, zero symlinks, zero traversal) and validates required
// structural files and skill frontmatter before returning.
export function fetchBranch({ branch = 'main', origin, expectCommit = null, env = process.env, log = () => {} }) {
  if (!isBranchName(branch)) {
    throw new GskillsError('GSKILLS_USAGE', '"' + branch + '" is not a valid branch name.', { fix: 'Use a valid branch name such as main.' });
  }
  const where = { origin, tag: branch };
  log('Checking branch ' + branch + ' at ' + origin + ' ...');
  const probed = remoteBranchCommit(origin, branch, env);
  if (!probed && !expectCommit) {
    throw new GskillsError('GSKILLS_RELEASE_NOT_FOUND', origin + ' has no branch named ' + branch + '.', {
      fix: 'Check branches: git ls-remote --heads -- ' + shellQuote(origin),
      context: { operation: 'git ls-remote', origin, branch, expected: branch, actual: null },
    });
  }
  const commit = expectCommit ?? probed;
  if (expectCommit && probed && probed !== expectCommit) {
    // Allow explicit commit fetch when resuming a specific historical branch commit,
    // otherwise verify below when fetching by commit SHA.
  }
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gskills-branch-'));
  try {
    const repo = path.join(tmp, 'repo.git');
    const init = git(['init', '-q', '--bare', repo], env);
    if (init.status !== 0) throw new Error('git init failed: ' + lastLine(init));
    let fetch = git(['-C', repo, 'fetch', '-q', '--no-tags', '--depth', '1', '--', origin, commit], env);
    if (fetch.status !== 0 || fetch.error) {
      // Fallback for origins that disallow fetching bare commit SHAs directly.
      fetch = git(['-C', repo, 'fetch', '-q', '--no-tags', '--depth', '1', '--', origin, 'refs/heads/' + branch + ':refs/heads/' + branch], env);
    }
    if (fetch.status !== 0 || fetch.error) throw fetchFailed(fetch, 'git fetch', origin, branch, env);
    const fetched = git(['-C', repo, 'rev-parse', '--verify', '--quiet', commit + '^{commit}'], env).stdout.trim()
      || git(['-C', repo, 'rev-parse', '--verify', '--quiet', 'FETCH_HEAD^{commit}'], env).stdout.trim();
    if (fetched !== commit) {
      throw mismatch('branch ' + branch + ' resolved to ' + (fetched || 'nothing') + ', expected ' + commit, { ...where, operation: 'git fetch', expected: commit, actual: fetched || null });
    }
    const tree = path.join(tmp, 'tree');
    writeTree(repo, commit, tree, env, { ...where, operation: 'branch files' });

    // Structural validation before any file is installed or executed.
    for (const req of ['gskills.json', 'sets.json', 'levels.json']) {
      if (!fs.existsSync(path.join(tree, req))) {
        throw mismatch('branch ' + branch + ' is missing required file ' + req, { ...where, operation: 'branch validate', expected: req, actual: null });
      }
    }
    try {
      readManifest(tree);
      loadSets(tree);
      JSON.parse(fs.readFileSync(path.join(tree, 'levels.json'), 'utf8'));
    } catch (err) {
      throw mismatch('branch ' + branch + ' has invalid metadata (' + (err?.message ?? String(err)) + ')', { ...where, operation: 'branch validate', expected: 'valid metadata', actual: null });
    }
    const skills = sourceSkills(tree);
    if (!skills.length) {
      throw mismatch('branch ' + branch + ' contains no valid skills under skills/', { ...where, operation: 'branch validate', expected: 'non-empty skills/', actual: '0' });
    }
    for (const s of skills) {
      const fm = parseFrontmatter(fs.readFileSync(path.join(s.dir, 'SKILL.md'), 'utf8'));
      if (!fm.name || !fm.description) {
        throw mismatch('skill "' + s.name + '" in branch ' + branch + ' has invalid SKILL.md frontmatter', { ...where, operation: 'branch validate', expected: 'name and description', actual: s.name });
      }
    }

    const derived = buildManifest(dirSource(tree, { roots: [...PAYLOAD, ...MANIFEST_RUNTIME] }), { inventory: false, commit, tag: null });
    return {
      kind: 'branch',
      origin,
      dir: tree,
      treeDir: tree,
      repoDir: repo,
      tmpDir: tmp,
      manifest: derived,
      derived,
      raw: null,
      manifestRaw: null,
      manifestSha: null,
      tag: null,
      branch,
      commit,
      compatible: derived.installer_min <= INSTALLER_FORMAT,
      release: {
        kind: 'branch',
        origin,
        branch,
        commit,
        commit_pinned: Boolean(expectCommit),
        ...(expectCommit ? { expect_commit: expectCommit } : {}),
      },
      cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
    };
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

// Tri-state git ancestry check beyond --depth 1 using bounded blobless fetch
// (--filter=blob:none with automatic fallback for local repos without filter
// support) and capped deepening. Fails closed to 'diverged_or_unknown'.
export function compareAncestry({ origin, fromCommit, toCommit, env = process.env, maxDeepen = 8, depthStep = 128 }) {
  if (!fromCommit || !toCommit || !HEX(40).test(fromCommit) || !HEX(40).test(toCommit)) {
    return { relation: 'diverged_or_unknown', reason: 'missing_or_invalid_commit' };
  }
  if (fromCommit === toCommit) return { relation: 'same', reason: null };
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gskills-ancestry-'));
  try {
    const repo = path.join(tmp, 'repo.git');
    if (git(['init', '-q', '--bare', repo], env).status !== 0) {
      return { relation: 'diverged_or_unknown', reason: 'git_init_failed' };
    }
    let useFilter = true;
    const runFetch = (extraArgs, refs) => {
      const base = ['-C', repo, 'fetch', '-q', '--no-tags'];
      if (useFilter) {
        const r = git([...base, '--filter=blob:none', ...extraArgs, '--', origin, ...refs], env);
        if (r.status === 0 && !r.error) return r;
        const stderr = String(r.stderr ?? '');
        if (/filter|allowfilter|unsupported/i.test(stderr)) {
          useFilter = false;
        } else {
          return r;
        }
      }
      return git([...base, ...extraArgs, '--', origin, ...refs], env);
    };

    // Fetch all heads/tags shallowly first (or specific commits if allowed) so
    // local and remote origins both resolve both SHAs reliably.
    let f = runFetch(['--depth=' + depthStep], [toCommit, fromCommit]);
    if (f.status !== 0 || f.error) {
      f = runFetch(['--depth=' + depthStep], ['refs/heads/*:refs/remotes/origin/*', 'refs/tags/*:refs/tags/*']);
      if (f.status !== 0 || f.error) {
        return { relation: 'diverged_or_unknown', reason: 'fetch_failed' };
      }
    }

    const hasCommit = (sha) => git(['-C', repo, 'cat-file', '-e', sha + '^{commit}'], env).status === 0;
    const checkPair = () => {
      if (!hasCommit(fromCommit) || !hasCommit(toCommit)) return null;
      if (git(['-C', repo, 'merge-base', '--is-ancestor', fromCommit, toCommit], env).status === 0) return 'ancestor';
      if (git(['-C', repo, 'merge-base', '--is-ancestor', toCommit, fromCommit], env).status === 0) return 'descendant';
      return null;
    };

    let rel = checkPair();
    if (rel) return { relation: rel, reason: null };

    const isShallow = () => git(['-C', repo, 'rev-parse', '--is-shallow-repository'], env).stdout.trim() === 'true';
    for (let i = 0; i < maxDeepen && isShallow(); i++) {
      let d = runFetch(['--deepen=' + depthStep], [toCommit, fromCommit]);
      if (d.status !== 0 || d.error) {
        d = runFetch(['--deepen=' + depthStep], ['refs/heads/*:refs/remotes/origin/*', 'refs/tags/*:refs/tags/*']);
      }
      if (d.status !== 0 || d.error) break;
      rel = checkPair();
      if (rel) return { relation: rel, reason: null };
    }
    return { relation: 'diverged_or_unknown', reason: hasCommit(fromCommit) && hasCommit(toCommit) ? 'diverged_or_cap_reached' : 'commit_not_found' };
  } catch {
    return { relation: 'diverged_or_unknown', reason: 'error' };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Builds a pin-preserving install.mjs --release command, keeping --origin,
// --expect-commit, and --expect-manifest flags whenever supplied.
export function releaseInstallCommand({ tag, origin = DEFAULT_ORIGIN, expectCommit = null, expectManifest = null }) {
  const parts = ['install.mjs', '--release', shellQuote(tag)];
  if (origin) parts.push('--origin', shellQuote(origin));
  if (expectCommit) parts.push('--expect-commit', shellQuote(expectCommit));
  if (expectManifest) parts.push('--expect-manifest', shellQuote(expectManifest));
  return parts.join(' ');
}

// The command that installs a release from origin. It names no commit, because
// that would also pin the install and stop automatic updates.
export const upgradeCommand = (release, origin) => releaseInstallCommand({ tag: release.tag, origin });

// The shell-quoted gskills sync command for an origin and channel, and pinned to
// a commit when one is given.
export function syncCommandFor({ origin = DEFAULT_ORIGIN, channel = 'stable', expectCommit = null, homeCmd = null } = {}) {
  const parts = ['sync'];
  if (origin) parts.push('--origin', shellQuote(origin));
  if (channel) parts.push('--channel', shellQuote(channel));
  if (expectCommit) parts.push('--expect-commit', shellQuote(expectCommit));
  const sub = parts.join(' ');
  return typeof homeCmd === 'function' ? homeCmd(sub) : 'gskills ' + sub;
}

const withdrawnOf = (tags, src, target) => ({
  installed_withdrawn: Boolean(src) && isWithdrawn(tags, { tag: src.kind === 'release' ? src.tag : null, commit: src.commit }),
  target_withdrawn: Boolean(target) && isWithdrawn(tags, target),
});

// gskills updates: compares the install with the release the origin marks
// stable (or main branch when --channel main), in one request, only when asked.
export function checkUpdates(paths, env = process.env, { origin: cliOrigin = null, channel = 'stable', syncConfig = null, homeCmd = null } = {}) {
  let receipt = null;
  try { receipt = readJson(paths.receipt); } catch {}
  const kept = Object.entries(receipt?.skills ?? {}).filter(([, r]) => r.kept_after_move).sort(([a], [b]) => a.localeCompare(b)).map(([name, r]) => ({ name, ...r.kept_after_move }));
  const base = { schema_version: 1, checked_at: new Date().toISOString(), channel, kept_after_move: kept };
  if (env.GSKILLS_UPDATE_CHECK === 'off') {
    return { ...base, status: 'disabled', reason: 'GSKILLS_UPDATE_CHECK=off', origin: null, origin_source: null, installed: null, stable: null, upgrade: null, sync_command: null };
  }
  if (!fs.existsSync(paths.state)) {
    throw new GskillsError('GSKILLS_NOT_INSTALLED', 'gskills is not installed for this user (' + paths.state + ' is missing).', { fix: 'Run install.mjs from a gskills checkout.' });
  }
  const effectiveConfig = syncConfig ?? readSyncState(paths, env).config;
  const resolved = resolveEffectiveOrigin({ cliOrigin, env, syncConfig: effectiveConfig, receipt });
  const src = receipt?.source ?? null;
  const installed = src ? { tag: src.kind === 'release' ? src.tag : null, branch: src.kind === 'branch' ? (src.branch ?? 'main') : null, commit: src.commit ?? null, from: src.kind ?? null } : null;

  if (resolved.local && !resolved.exists) {
    const remediation = resolved.source === 'env'
      ? 'unset GSKILLS_ORIGIN'
      : resolved.source === 'cli'
        ? 'Pass a reachable --origin <url> (or omit --origin to use ' + DEFAULT_ORIGIN + ')'
        : (typeof homeCmd === 'function' ? homeCmd('origin reset') : 'gskills origin reset');
    return {
      ...base,
      status: 'stale',
      reason: 'stale-local-origin',
      origin: resolved.origin,
      origin_source: resolved.source,
      default_origin: DEFAULT_ORIGIN,
      remediation,
      fix: remediation,
      installed,
      stable: null,
      upgrade: null,
      sync_command: null,
    };
  }

  const origin = resolved.origin;
  if (channel === 'main') {
    const mainCommit = remoteBranchCommit(origin, 'main', env);
    const called = withdrawnOf(remoteTags(origin, env, 'main'), src, { commit: mainCommit });
    const target = mainCommit ? { branch: 'main', commit: mainCommit } : null;
    const syncCmd = mainCommit ? syncCommandFor({ origin, channel: 'main', homeCmd }) : null;
    const out = (status, reason = null) => ({
      ...base,
      status,
      reason,
      origin,
      origin_source: resolved.source,
      installed,
      stable: null,
      target,
      ...called,
      upgrade: null,
      sync_command: status === 'up_to_date' ? null : syncCmd,
    });
    if (!target) return out('stale', 'no-main-branch');
    if (!receipt) return out('stale', 'no-receipt');
    if (!installed.commit) return out('stale', 'unknown-commit');
    if (src.kind === 'checkout' && src.dirty) return out('stale', 'uncommitted-changes');
    if (installed.commit === mainCommit) return out('up_to_date');
    if (called.target_withdrawn) return out('up_to_date', 'main-withdrawn');
    return out('newer');
  }

  const tags = remoteTags(origin, env, STABLE_TAG);
  const stableCommit = tags[STABLE_TAG]?.commit ?? null;
  const stableTag = stableCommit ? stableName(tags, stableCommit) : null;
  const stable = stableCommit ? { tag: stableTag, commit: stableCommit } : null;
  const called = withdrawnOf(tags, src, stable);
  const upgrade = stableTag ? upgradeCommand(stable, origin) : null;
  const syncCmd = stableTag ? syncCommandFor({ origin, channel: 'stable', homeCmd }) : null;
  const out = (status, reason = null) => ({
    ...base,
    status,
    reason,
    origin,
    origin_source: resolved.source,
    installed,
    stable,
    ...called,
    upgrade: status === 'newer' ? upgrade : null,
    sync_command: status === 'up_to_date' ? null : syncCmd,
  });
  if (!stable) return out('stale', 'no-stable-release');
  if (!receipt) return out('stale', 'no-receipt');
  if (!installed.commit) return out('stale', 'unknown-commit');
  if (src.kind !== 'release' && src.kind !== 'branch' && src.dirty) return out('stale', 'uncommitted-changes');
  if (installed.commit === stableCommit) return out('up_to_date');
  if (called.target_withdrawn) return out('up_to_date', 'stable-withdrawn');
  if (src.kind === 'release' || src.kind === 'branch') return out('newer');
  return out('stale', 'not-a-release');
}

// Whether the target is newer than what is installed: by version when both are
// releases, else by history. null when that cannot be told.
function isNewer({ installed, target, origin, env }) {
  if (installed.commit === target.commit) return false;
  const [from, to] = [installed.tag, target.tag].map(cleanVersion);
  if (from && to && compareVersions(to, from) !== 0) return compareVersions(to, from) > 0;
  const { relation } = compareAncestry({ origin, fromCommit: installed.commit, toCommit: target.commit, env });
  return relation === 'ancestor' ? true : relation === 'descendant' ? false : null;
}

const versionOf = (r) => (r ? cleanVersion(r.tag) ?? r.commit?.slice(0, 12) ?? null : null);

// The update_status block of gskills updates --json, version 1, from what
// checkUpdates found, or without it when the check failed. gstack and gbrain can
// use the same fields.
export function updateStatus(paths, env, u, { channel = 'stable' } = {}) {
  const state = readSyncState(paths, env);
  const mode = updateMode(paths, env, state);
  let receipt = null;
  try { receipt = readJson(paths.receipt, null); } catch {}
  const target = u?.target ?? u?.stable ?? null;
  const readable = target && u.installed?.commit && !['no-receipt', 'unknown-commit', 'uncommitted-changes'].includes(u.reason);
  const available = !readable ? null
    : u.target_withdrawn || u.installed.commit === target.commit ? false
      : u.installed_withdrawn && channel === 'stable' ? true : isNewer({ installed: u.installed, target, origin: u.origin, env });
  const pinned = !state.config.track_channel_explicit && isCommitPinnedReceipt(receipt) !== 'unpinned';
  const waits = () => {
    if (mode.mode !== 'auto' || channel !== 'stable' || (u.installed_withdrawn && !isNewer({ installed: u.installed, target, origin: u.origin, env }))) return false;
    const seen = Object.entries(state.observed_targets).find(([k]) => k.startsWith(observedTargetKey({ origin: u.origin, tag: target.tag, commit: target.commit })));
    return !seen || Date.now() - Date.parse(seen[1].first_seen_at) < (Number(state.config.soak_hours) || 0) * 3600_000;
  };
  return {
    schema_version: 1,
    product: 'gskills',
    current: versionOf(receipt?.source),
    latest: u?.target_withdrawn ? null : versionOf(target),
    update_available: available,
    withdrawn: u?.installed_withdrawn ?? null,
    channel: channel === 'main' ? 'latest' : 'stable',
    mode: mode.mode,
    mode_source: mode.source === 'env' ? 'env' : mode.source === 'default' || (mode.source === 'assumed' && mode.mode === 'notify') ? 'default' : 'user',
    checked_at: target ? u.checked_at : lastUpdateCheck(paths) ?? state.last_checked_at,
    held_reason: !u ? 'check_failed' : !available ? null : pinned ? 'pinned' : waits() ? 'waiting_period' : null,
    command: available ? homeCommand(paths, env, 'sync') : null,
  };
}
