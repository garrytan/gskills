import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import crypto from 'node:crypto';
import { GskillsError } from '../install/errors.mjs';
import { gskillsPaths, sha256, which } from '../install/util.mjs';
import { dirBytes, GIT_MIN, gitFor, gitVersion, objectInfo, readObjects } from './git.mjs';
import { redactLocation } from './source.mjs';
import { PLUGIN_PARTS } from '../load-check.mjs';

const MB = 1 << 20;
export const BUDGETS = { download: 50 * MB, expanded: 64 * MB, entries: 100_000, cache: 50 * MB, manifest: 256 << 10, total: 300_000 };

const tooBig = (budget, limit, actual, narrowing) => new GskillsError('GSKILLS_FOLLOW_TOO_BIG', 'The source is over gskills\' ' + budget + ' budget: ' + actual + ' against a limit of ' + limit + '. gskills stopped before going further and kept nothing from this fetch.', { fix: narrowing, context: { budget, limit, actual } });
const mb = (n) => (n / MB).toFixed(1) + ' MB';
const cacheError = (source, e) => new GskillsError('GSKILLS_FOLLOW_FETCH_FAILED', 'gskills could not write or read its cache of ' + source.identity + ' (cache).', { fix: 'Run the same command again. If it fails the same way, the cause above says why.', cause: e, context: { cause: 'cache' } });

export function cachePaths(source, env = process.env) {
  const root = path.join(gskillsPaths(env).gskills, 'follow');
  const dir = path.join(root, 'cache', source.id);
  return { root, dir, repo: path.join(dir, 'repo.git'), home: path.join(root, 'git-home') };
}

// Asks gh for a token for the source's host, with no prompt. The token is
// never printed, stored or put in an argument. gh would hand back a token
// from GH_TOKEN, GITHUB_TOKEN or their enterprise forms for any host they
// cover, so all four are removed: only a sign-in made for this host is used.
export function ghToken(host, env = process.env, timeoutMs = 15_000) {
  const gh = which('gh', env);
  if (!gh) throw new GskillsError('GSKILLS_FOLLOW_GH_MISSING', '--auth gh needs the GitHub CLI, gh, and it is not on your PATH.', { fix: 'Install gh from https://cli.github.com and sign in with: gh auth login --hostname ' + host + '. Or follow a public source without --auth.' });
  const { GH_ENTERPRISE_TOKEN, GITHUB_ENTERPRISE_TOKEN, GH_TOKEN, GITHUB_TOKEN, ...rest } = env;
  const r = cp.spawnSync(gh, ['auth', 'token', '--hostname', host], { env: { ...rest, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'], timeout: Math.max(1, timeoutMs), encoding: 'utf8' });
  if (r.error?.code === 'ETIMEDOUT') throw new GskillsError('GSKILLS_FOLLOW_FETCH_FAILED', 'gh auth token did not answer in time, so gskills fetched nothing from ' + host + '.', { fix: 'Run the same command again.', context: { cause: 'timeout' } });
  const token = (r.stdout ?? '').trim();
  if (r.status !== 0 || !token) throw new GskillsError('GSKILLS_FOLLOW_GH_SIGNED_OUT', 'gh is not signed in to ' + host + ', so gskills has no token to fetch with.', { fix: 'gh auth login --hostname ' + host + ', then run the same command again.' });
  return token;
}

// Sorts a failed fetch into a cause a person can act on. With a token, a
// refusal from the host means the token can't read the repository.
export function fetchFailure(stderr, { source, auth, stop }) {
  const s = stderr || '';
  let cause = 'unknown';
  if (stop === 'timeout') cause = 'timeout';
  else if (/could not resolve host|couldn't connect|connection (?:refused|timed out|reset)|network is unreachable|failed to connect|operation timed out|ssl|tls/i.test(s)) cause = 'offline';
  else if (/redirect/i.test(s)) cause = 'moved';
  else if (/could not read username|authentication failed|terminal prompts disabled|\b40[13]\b|repository not found|not found|does not appear to be a git repository|no such file or directory|not a git repository/i.test(s)) cause = 'sign-in-or-not-found';
  else if (/couldn't find remote ref|no matching remote head|invalid refspec|not our ref/i.test(s)) cause = 'ref-not-found';
  else if (/fsck|bad object|invalid object|object .* is corrupt|missing .* object|did not send all necessary objects/i.test(s)) cause = 'bad-objects';
  const where = source.identity;
  if (auth && cause === 'sign-in-or-not-found') return new GskillsError('GSKILLS_FOLLOW_AUTH_SCOPE', 'The host refused gh\'s token for ' + where + ': the token can\'t read this repository, or it doesn\'t exist.', { fix: 'gh auth refresh -h ' + source.host + ' -s repo, then run the same command again. Check the address if it still fails.', context: { cause } });
  const fixes = {
    'sign-in-or-not-found': source.kind === 'local' ? 'Check that ' + source.identity + ' is a git repository.' : 'Check the address. If the repository is private, run the same command with --auth gh.',
    'ref-not-found': 'Check the branch, tag or commit you named with --ref, or leave it out to use the default branch.',
    moved: 'The host answered with a redirect, which gskills does not follow. Use the repository\'s new address.',
    offline: 'Check your network connection, then run the same command again.',
    timeout: 'The host was too slow. Run the same command again later.',
    'bad-objects': 'The source sent objects that failed git\'s checks. Tell its author; gskills kept nothing from it.',
    unknown: 'Run the same command again. If it fails the same way, the cause above says why.',
  };
  const lasting = !['offline', 'timeout', 'unknown'].includes(cause);
  return new GskillsError('GSKILLS_FOLLOW_FETCH_FAILED', 'gskills could not fetch ' + where + ' (' + cause + ').', { fix: fixes[cause], ...(lasting ? { outcome: 'refused', exit: 5, retries: 0 } : {}), context: { cause, detail: s.slice(0, 300) || undefined } });
}

// Fetches a parsed source (lib/follow/source.mjs) into gskills' cache without
// running anything from it: the commit graph and trees first, then only the
// files of the skills it finds and the files they reference. Returns the
// commit, the layout, each skill's files with their blob ids, what was listed
// and not followed, and how the commit relates to the last approved one.
export async function fetchSource(source, opts = {}) {
  const paths = cachePaths(source, opts.env ?? process.env);
  const release = lockSource(paths, source);
  try { return await fetchLocked(source, paths, opts); } finally { release(); }
}

// One fetch or approval of a source at a time: a second one stops with cause
// busy. The lock is created whole (written aside, then linked into place), so
// it is never seen empty. Only a lock whose process has ended is taken over,
// and only by the one process holding fetch.lock.takeover, which checks the
// lock is still the dead one before it removes it. A lock left by a live
// process, even a reused pid, is never taken; the busy error names it. A
// source whose first fetch failed leaves no folder behind. The cache folders
// are gskills' own: a link or a file in their place is refused, never
// followed.
const GUARD_MAX_MS = 60_000;
function lockSource(paths, source) {
  const dir = paths.dir;
  fs.mkdirSync(path.dirname(paths.root), { recursive: true, mode: 0o700 });
  for (const d of [paths.root, path.dirname(dir), dir]) {
    let st = fs.lstatSync(d, { throwIfNoEntry: false });
    if (!st) { try { fs.mkdirSync(d, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw cacheError(source, e); } st = fs.lstatSync(d); }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new GskillsError('GSKILLS_FOLLOW_FETCH_FAILED', 'gskills\' cache folder ' + d + ' is ' + (st.isSymbolicLink() ? 'a symbolic link' : 'not a folder') + ', so gskills will not write through it (cache).', { fix: 'Move ' + d + ' aside, then run the same command again; gskills makes a new one.', outcome: 'refused', exit: 5, retries: 0, context: { cause: 'cache' } });
  }
  const file = path.join(dir, 'fetch.lock');
  const guard = file + '.takeover';
  const mine = process.pid + ' ' + crypto.randomUUID();
  const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw cacheError(source, e); } };
  const busy = () => new GskillsError('GSKILLS_FOLLOW_FETCH_FAILED', 'Another gskills fetch of ' + source.identity + ' is running (busy).', { fix: 'Wait for it to finish, then run the same command again. If no gskills command is running, delete ' + file + '.', context: { cause: 'busy', lock: file } });
  const ended = (held) => {
    const pid = Number(held.split(' ')[0]);
    if (!(pid > 0)) return false;
    try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
  };
  for (let tries = 0; tries < 3; tries++) {
    const temp = file + '.' + crypto.randomUUID();
    fs.writeFileSync(temp, mine);
    try { fs.linkSync(temp, file); return () => { if (read(file) === mine) fs.rmSync(file, { force: true }); try { fs.rmdirSync(dir); } catch {} }; } catch (e) { if (e.code !== 'EEXIST') throw cacheError(source, e); } finally { fs.rmSync(temp, { force: true }); }
    const held = read(file);
    if (held === null) continue;
    if (!ended(held)) throw busy();
    try { fs.writeFileSync(guard, mine, { flag: 'wx' }); } catch (e) {
      if (e.code !== 'EEXIST') throw cacheError(source, e);
      if (Date.now() - (fs.statSync(guard, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > GUARD_MAX_MS) fs.rmSync(guard, { force: true });
      throw busy();
    }
    try { if (read(file) === held) fs.rmSync(file, { force: true }); } finally { fs.rmSync(guard, { force: true }); }
  }
  throw busy();
}

// offline reads one commit already in the cache, for --confirm: nothing is
// fetched, and anything missing makes the review stale.
// known is the commit the last check fetched: when the host still names it,
// nothing more is fetched and { unchanged: true } comes back. deepen fetches
// the history a shallow cache lacks, so ancestry can be told.
async function fetchLocked(source, paths, { env = process.env, budgets: over = {}, depth, timeoutMs, offline = false, commit: at = null, known = null, deepen = false }) {
  const budgets = { ...BUDGETS, ...over };
  const stale = (what) => new GskillsError('GSKILLS_FOLLOW_DIGEST_STALE', 'gskills\' cache of ' + source.identity + ' no longer holds ' + what + ', so it can\'t apply that review without fetching again. Nothing was changed.', { fix: 'Run the follow again with --dry-run to fetch and review it afresh.', context: { missing: what } });
  const deadline = Date.now() + budgets.total;
  const token = source.auth === 'gh' && !offline ? ghToken(source.host, env, Math.min(15_000, deadline - Date.now())) : null;
  const auth = Boolean(token);
  const git = gitFor({ env, home: paths.home, local: source.kind === 'local', host: source.host, token, timeoutMs, deadline });
  const repo = paths.repo;
  const g = (args, opts) => git.run(['--git-dir=' + repo, ...args], opts);
  const created = !fs.existsSync(repo);
  let before = null; let shallowBefore = null;
  try {
    const v = await gitVersion(git);
    const differs = v ? v.findIndex((n, i) => n !== GIT_MIN[i]) : 0;
    if (!v || (differs >= 0 && v[differs] < GIT_MIN[differs])) throw new GskillsError('GSKILLS_FOLLOW_FETCH_FAILED', 'gskills needs git ' + GIT_MIN.join('.') + ' or newer to fetch without running anything from the source; this git is ' + (v ? v.join('.') : 'unknown') + '.', { fix: 'Install a newer git, then run the same command again.', outcome: 'refused', exit: 5, retries: 0, context: { cause: 'git-too-old' } });
    if (offline && created) throw stale('the reviewed commit');
    if (created) await initCache(git, repo);
    clearLeftovers(repo);
    before = pruneOrphans(repo);
    shallowBefore = readOrNull(path.join(repo, 'shallow'));
    const cacheBefore = dirBytes(repo);
    const room = Math.min(budgets.download, budgets.cache - cacheBefore);
    const narrow = 'Follow part of the source with --path <folder>, for example one skill folder: --path skills/<name>.';
    if (room <= 0) throw tooBig('cache', mb(budgets.cache), mb(cacheBefore), 'Unfollow sources you no longer use, or follow a smaller part with --path.');
    const objects = path.join(repo, 'objects');
    const uploadPack = source.kind === 'local' ? ['--upload-pack=git -c uploadpack.allowFilter=true -c uploadpack.allowAnySHA1InWant=true upload-pack'] : [];
    const noFilter = () => new GskillsError('GSKILLS_FOLLOW_FETCH_FAILED', 'The host of ' + source.identity + ' can\'t send only part of a repository, so gskills stopped instead of downloading all of it (no-filter).', { fix: 'Ask the host to turn on partial clone (uploadpack.allowFilter), or follow the source from a host that supports it.', outcome: 'refused', exit: 5, retries: 0, context: { cause: 'no-filter' } });

    // The host's capabilities first, before any object is sent: a host that
    // doesn't offer filtering is refused here, so it never sends a whole
    // repository.
    if (!offline) {
      const probe = await git.run(['-c', 'remote.origin.url=' + source.url, '--git-dir=' + repo, 'ls-remote', ...uploadPack, 'origin', source.ref ?? 'HEAD'], { trace: true, limit: 1 << 20 });
      if (probe.status !== 0) throw fetchFailure(untraced(probe.stderr), { source, auth, stop: probe.stop });
      if (!filterOffered(probe.stderr)) throw noFilter();
      const heads = probe.stdout.toString('latin1').split('\n').filter(Boolean).map((l) => l.split('\t')[0]);
      if (known && heads.length === 1 && heads[0] === known && (await g(['cat-file', '-e', known + '^{commit}'])).status === 0) return { unchanged: true, source: source.identity, commit: known };
    }

    let downloaded = 0;
    // One fetch, with the objects folder watched: git is stopped the moment
    // this fetch would take the bytes downloaded past the budget.
    const fetch = async (args, input) => {
      if (offline) throw stale('every file the review read');
      const start = dirBytes(objects);
      const r = await git.run(['-c', 'remote.origin.url=' + source.url, ...(input ? ['-c', 'fetch.negotiationAlgorithm=noop'] : []), '--git-dir=' + repo, 'fetch', '--no-tags', '--no-write-fetch-head', '--recurse-submodules=no', '--no-auto-gc', '--filter=blob:none', ...uploadPack, ...args], { input, watch: { dir: objects, maxBytes: start + room - downloaded } });
      downloaded += Math.max(0, r.peak - start);
      if (r.stop === 'watch' || downloaded > room) throw tooBig('download', mb(room), 'more than ' + mb(room), narrow);
      if (r.status !== 0) throw fetchFailure(r.stderr, { source, auth, stop: r.stop });
      if (/shallow roots are not allowed/i.test(r.stderr)) throw new GskillsError('GSKILLS_FOLLOW_FETCH_FAILED', source.identity + ' is a shallow clone, so its history stops short and gskills can\'t keep a full copy of it (shallow).', { fix: source.kind === 'local' ? 'Run git -C ' + source.identity + ' fetch --unshallow, or follow the repository by its address, then run the same command again.' : 'Follow the repository the source was cloned from.', outcome: 'refused', exit: 5, retries: 0, context: { cause: 'shallow' } });
      if (/filtering not recognized by server/i.test(r.stderr)) throw noFilter();
    };

    let commit = at;
    if (offline) {
      if (!/^[0-9a-f]{40,64}$/.test(at ?? '') || (await g(['cat-file', '-e', at + '^{commit}'])).status !== 0) throw stale('the reviewed commit');
    } else {
      await fetch([...(depth ? ['--depth=' + depth] : []), ...(deepen && shallowBefore !== null ? ['--unshallow'] : []), 'origin', '+' + (source.ref ?? 'HEAD') + ':refs/gskills/incoming']);
      commit = (await g(['rev-parse', '--verify', '-q', 'refs/gskills/incoming^{commit}'])).stdout.toString().trim();
      if (!/^[0-9a-f]{40,64}$/.test(commit)) throw fetchFailure('', { source, auth });
    }

    const root = source.path ?? '';
    const ls = await g(['ls-tree', '-r', '-t', '-z', '--full-tree', commit, ...(root ? ['--', root + '/'] : [])], { limit: budgets.entries * 600 });
    if (ls.status !== 0 && ls.stop !== 'limit') throw fetchFailure(ls.stderr, { source, auth, stop: ls.stop });
    let entries = null;
    if (ls.stop !== 'limit') entries = utf8Entries(ls.stdout, source);
    if (!entries || entries.length > budgets.entries) throw tooBig('tree entries', budgets.entries, 'more than ' + budgets.entries, narrow);
    const tree = parseEntries(entries);
    const kids = indexChildren(tree);

    let expanded = 0;
    const counted = new Set();
    // Fetches the blobs not yet in the cache, then checks every size with
    // cat-file --batch-check before any body is read.
    const take = async (oids) => {
      const want = [...new Set(oids)];
      if (!want.length) return new Map();
      const missing = [...(await objectInfo(git, repo, want))].filter(([, i]) => i.type === 'missing').map(([o]) => o);
      if (missing.length) await fetch(['--stdin', 'origin'], missing.join('\n') + '\n');
      const info = await objectInfo(git, repo, want);
      for (const o of want) {
        const i = info.get(o);
        if (!i || i.type === 'missing') throw fetchFailure('the source did not send object ' + o, { source, auth });
        if (!counted.has(o)) { counted.add(o); expanded += i.size; }
      }
      if (expanded > budgets.expanded) throw tooBig('expanded size', mb(budgets.expanded), mb(expanded), narrow);
      return info;
    };
    const readManifest = async (oid) => {
      if ((await take([oid])).get(oid).size > budgets.manifest) return null;
      return (await readObjects(git, repo, [oid])).get(oid).toString('utf8');
    };

    // With --path, the plugin a selected folder sits in is found above it, so
    // ${CLAUDE_PLUGIN_ROOT} means the same with --path as without it.
    let outer = root;
    if (root) {
      const ups = [];
      for (let d = path.posix.dirname(root); ; d = path.posix.dirname(d)) { ups.push(d === '.' ? '' : d); if (d === '.') break; }
      const want = [...ups.map((d) => (d ? d + '/' : '') + '.claude-plugin/plugin.json'), '.claude-plugin/marketplace.json'];
      const up = await g(['ls-tree', '-z', '--full-tree', commit, '--', ...want], { limit: 1 << 20 });
      if (up.status !== 0) throw fetchFailure(up.stderr, { source, auth, stop: up.stop });
      const found = parseEntries(utf8Entries(up.stdout, source));
      const roots = ups.filter((d) => found.get((d ? d + '/' : '') + '.claude-plugin/plugin.json')?.type === 'blob');
      const market = found.get('.claude-plugin/marketplace.json');
      if (market?.type === 'blob') {
        const doc = parseJson(await readManifest(market.oid));
        for (const rel of pluginFolders(doc, '')) if (rel !== null && (root === rel || rel === '' || root.startsWith(rel + '/'))) roots.push(rel);
      }
      outer = roots.length ? roots.reduce((a, b) => (b.length > a.length ? b : a)) : '';
    }

    const found = await detectLayout(tree, root, async (p) => {
      const e = tree.get(p);
      return e && e.type === 'blob' ? readManifest(e.oid) : null;
    }, { kids, outer, rootName: source.repo });
    if (!found.skills.length) {
      throw new GskillsError('GSKILLS_FOLLOW_NO_SKILLS', 'No skills found in ' + source.identity + ' at ' + (source.ref ?? 'the default branch') + ' (commit ' + commit.slice(0, 12) + '). Searched: ' + found.searched.join(', ') + '.', { fix: 'gskills follows SKILL.md folders in skills/<name>/, in a Claude Code plugin (.claude-plugin/plugin.json beside skills/) or in a marketplace (.claude-plugin/marketplace.json). If the skills are elsewhere, name the folder holding them with --path, for example --path plugins/<name>.', context: { ref: source.ref ?? 'HEAD', roots: found.searched } });
    }

    const filesUnder = (dir) => {
      const out = []; const stack = [dir];
      while (stack.length) for (const [p, e] of kids.get(stack.pop()) ?? []) { if (e.type === 'tree') stack.push(p); out.push([p, e]); }
      return out.sort((a, b) => a[1].i - b[1].i).map(([p, e]) => ({ path: p, mode: e.mode, oid: e.oid, kind: e.type === 'commit' ? 'submodule' : e.mode === '120000' ? 'link' : e.type === 'tree' ? 'folder' : 'file' }));
    };
    const skills = found.skills.map((s) => ({ ...s, files: filesUnder(s.dir).filter((f) => f.kind !== 'folder' && owns(s, f.path)) }));
    const blobs = skills.flatMap((s) => s.files.filter((f) => f.kind === 'file' || f.kind === 'link').map((f) => f.oid));
    await take(blobs);

    // Follows the files skills point at, reading each distinct blob once
    // however many paths hold it.
    const helpers = new Map();
    const uses = new Map(skills.map((s) => [s.dir, new Set()]));
    const refsOf = new Map();
    let scan = skills.flatMap((s) => s.files.filter((f) => f.kind === 'file' && TEXT.test(f.path)).map((f) => ({ ...f, skill: s, pluginRoot: s.pluginRoot })));
    const outside = new Set();
    while (scan.length) {
      const fresh = [...new Set(scan.map((f) => f.oid))].filter((o) => !refsOf.has(o));
      const bodies = await readObjects(git, repo, fresh, { maxBytes: budgets.expanded });
      for (const o of fresh) refsOf.set(o, references(bodies.get(o)?.toString('utf8') ?? ''));
      const next = []; const added = [];
      for (const f of scan) {
        for (const ref of refsOf.get(f.oid)) {
          const target = resolveRef(ref, f.path, f.skill.dir, f.pluginRoot);
          if (target === null || owns(f.skill, target)) continue;
          if (root && !target.startsWith(root + '/')) {
            const key = f.skill.dir + '\0' + target;
            if (!outside.has(key)) { outside.add(key); found.notFollowed.push({ skill: f.skill.name, reason: 'outside-path', location: printable(target.slice(0, 200)) }); }
            continue;
          }
          const e = tree.get(target);
          const add = !e ? [] : e.type === 'tree' ? filesUnder(target).filter((x) => x.kind === 'file' || x.kind === 'link') : e.type === 'blob' ? [{ path: target, mode: e.mode, oid: e.oid, kind: e.mode === '120000' ? 'link' : 'file' }] : [];
          const used = uses.get(f.skill.dir);
          for (const h of add) {
            if (!helpers.has(h.path)) { helpers.set(h.path, h); added.push(h); }
            if (used.has(h.path)) continue;
            used.add(h.path);
            if (h.kind === 'file' && TEXT.test(h.path)) next.push({ ...h, skill: f.skill, pluginRoot: f.pluginRoot });
          }
        }
      }
      await take(added.map((h) => h.oid));
      scan = next;
    }

    const cacheAfter = dirBytes(repo);
    if (cacheAfter > budgets.cache) throw tooBig('cache', mb(budgets.cache), mb(cacheAfter), narrow);
    const prev = approvedRefs(repo, selection(source)).at(-1)?.commit ?? null;
    if (!offline) {
      const moved = await g(['update-ref', 'refs/gskills/fetched', commit]);
      if (moved.status !== 0) throw new Error('git update-ref failed: ' + moved.stderr);
      await g(['update-ref', '-d', 'refs/gskills/incoming']);
    }
    const state = prev ? { approved: prev, state: await ancestry(git, repo, prev, commit) } : null;
    if (!offline) recordObjects(repo);
    return {
      source: source.identity, kind: source.kind, host: source.host, owner: source.owner, repo: source.repo, ref: source.ref ?? null, path: source.path ?? null,
      tree, commit, layout: found.layout, plugin_root: outer, skills: skills.map(({ pluginRoot, ...s }) => ({ ...s, plugin_root: pluginRoot, helpers: [...uses.get(s.dir)].sort() })), helpers: [...helpers.values()], not_followed: found.notFollowed,
      ancestry: state, cache: repo, bytes: { downloaded, expanded, cache: cacheAfter },
    };
  } catch (e) {
    // A failed first fetch removes only the repository it made; a later one
    // removes only what it added.
    if (created) fs.rmSync(repo, { recursive: true, force: true });
    else if (before) discardNew(repo, before, shallowBefore);
    if (e?.deadline) throw new GskillsError('GSKILLS_FOLLOW_FETCH_FAILED', 'gskills stopped fetching ' + source.identity + ' after ' + Math.round(budgets.total / 1000) + ' seconds, the longest one fetch may take, and kept nothing from it (timeout).', { fix: 'Run the same command again later, or follow a smaller part with --path.', context: { cause: 'timeout' } });
    throw e instanceof GskillsError ? e : cacheError(source, e);
  }
}

function utf8Entries(buf, source) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).split('\0').filter(Boolean); } catch {
    throw new GskillsError('GSKILLS_FOLLOW_FETCH_FAILED', 'A file name in ' + source.identity + ' is not valid UTF-8, so gskills can\'t show you exactly which files it holds (bad-objects).', { fix: 'Tell the source\'s author; gskills kept nothing from it.', outcome: 'refused', exit: 5, retries: 0, context: { cause: 'bad-objects' } });
  }
}

// ls-tree -z lines into a map of path to { mode, type, oid, i }, where i keeps
// git's own order.
function parseEntries(entries) {
  const tree = new Map();
  entries.forEach((e, i) => {
    const tab = e.indexOf('\t');
    const [mode, type, oid] = e.slice(0, tab).split(' ');
    tree.set(e.slice(tab + 1), { mode, type, oid, i });
  });
  return tree;
}

// Each folder's immediate entries, so the index grows with the number of
// entries, not with how deep the tree goes.
export function indexChildren(tree) {
  const kids = new Map();
  for (const entry of tree) {
    const i = entry[0].lastIndexOf('/');
    const d = i < 0 ? '' : entry[0].slice(0, i);
    let list = kids.get(d);
    if (!list) kids.set(d, (list = []));
    list.push(entry);
  }
  return kids;
}

const parseJson = (text) => { try { return text === null ? null : JSON.parse(text); } catch { return null; } };

// The repository folder of each plugin a marketplace lists, relative to the
// marketplace's root, or null for one outside the repository.
function pluginFolders(doc, base) {
  if (!doc || !Array.isArray(doc.plugins)) return [];
  const prefix = typeof doc.metadata?.pluginRoot === 'string' ? doc.metadata.pluginRoot : '';
  return doc.plugins.map((p) => {
    const src = p?.source;
    if (typeof src !== 'string' || /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('/')) return null;
    const rel = path.posix.normalize(path.posix.join(base || '.', prefix || '.', src)).replace(/\/+$/, '');
    if (rel === '..' || rel.startsWith('../') || rel.startsWith('/')) return null;
    return rel === '.' ? '' : rel;
  });
}

// A fetch that git ran with GIT_TRACE_PACKET: whether the host's capabilities
// offer filtering, read from the packet lines (LC_ALL=C keeps them in
// English), and the stderr without those lines.
const PACKET = / packet: /;
// Only lines gskills' own git received count: protocol version 2 lists
// fetch=<features>, and version 0 puts the features after a NUL (traced as
// \0) on the first ref line. A ref name holds no space, so it can't pose as
// either.
export function filterOffered(stderr) {
  return stderr.split('\n').some((l) => {
    const m = PACKET.test(l) && / (?:ls-remote|git)< (.*)$/.exec(l);
    if (!m) return false;
    const v2 = /^fetch=(.*)$/.exec(m[1]);
    const v0 = m[1].indexOf('\\0');
    const features = v2 ? v2[1] : v0 >= 0 ? m[1].slice(v0 + 2) : '';
    return features.split(' ').includes('filter');
  });
}
const untraced = (stderr) => stderr.split('\n').filter((l) => !PACKET.test(l)).join('\n').trim();

// Removes object files no completed fetch recorded: a pack from a fetch that
// was killed after its download (the process gone before it could clean up)
// would otherwise sit in the cache and count against its budget. The record
// is written after each fetch that completes. A cache without one, from an
// earlier gskills, keeps what it has.
const OBJECTS = 'gskills-objects';
function pruneOrphans(repo) {
  const objects = path.join(repo, 'objects');
  const listed = readOrNull(path.join(repo, OBJECTS));
  if (listed === null) { recordObjects(repo); return listFiles(objects); }
  const keep = new Set(listed.split('\n').filter(Boolean).map((r) => path.join(objects, r)));
  for (const p of listFiles(objects)) if (!keep.has(p)) fs.rmSync(p, { force: true });
  return listFiles(objects);
}
function recordObjects(repo) {
  const objects = path.join(repo, 'objects');
  const tmp = path.join(repo, OBJECTS + '.tmp');
  fs.writeFileSync(tmp, [...listFiles(objects)].map((p) => path.relative(objects, p)).sort().join('\n') + '\n');
  fs.renameSync(tmp, path.join(repo, OBJECTS));
}

async function initCache(git, repo) {
  fs.mkdirSync(path.dirname(repo), { recursive: true, mode: 0o700 });
  const tmp = repo + '.new-' + process.pid;
  fs.rmSync(tmp, { recursive: true, force: true });
  const steps = [['init', '-q', '--bare', '--template=', tmp], ['--git-dir=' + tmp, 'config', 'core.repositoryformatversion', '1'], ['--git-dir=' + tmp, 'config', 'extensions.partialClone', 'origin'], ['--git-dir=' + tmp, 'config', 'remote.origin.promisor', 'true'], ['--git-dir=' + tmp, 'config', 'remote.origin.partialclonefilter', 'blob:none'], ['--git-dir=' + tmp, 'config', 'gc.auto', '0'], ['--git-dir=' + tmp, 'config', 'gc.pruneExpire', 'never'], ['--git-dir=' + tmp, 'config', 'core.logAllRefUpdates', 'false']];
  for (const a of steps) {
    const r = await git.run(a);
    if (r.status !== 0) { fs.rmSync(tmp, { recursive: true, force: true }); throw new Error('git ' + a.filter((x) => !x.startsWith('--git-dir')).join(' ') + ' failed: ' + r.stderr.slice(0, 300)); }
  }
  fs.renameSync(tmp, repo);
}

// Text from the source is printed only with control and escape characters
// replaced, so it can't move the cursor or rewrite what a terminal shows.
const printable = (t) => t.replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '?');

const TEXT = /\.(?:md|markdown|mdx|txt|mjs|cjs|js|ts|sh|bash|py|json|ya?ml|toml)$/i;

// Whether a path is one of a skill's own files: inside its folder, outside
// the skill folders a top skill holds, and not a plugin part of the plugin a
// root skill is.
export function owns(s, p) {
  if (s.dir && p !== s.dir && !p.startsWith(s.dir + '/')) return false;
  if (s.children?.some((c) => p === c || p.startsWith(c + '/'))) return false;
  const rel = s.dir ? p.slice(s.dir.length + 1) : p;
  return !(s.pluginParts && [...PLUGIN_PARTS, '.claude-plugin'].some((x) => rel === x || rel.startsWith(x + '/')));
}

// Relative paths a file names: Markdown link targets, ./ and ../ paths, and
// paths under ${CLAUDE_SKILL_DIR} or ${CLAUDE_PLUGIN_ROOT}.
export function references(text) {
  const out = new Set();
  for (const m of text.matchAll(/\]\(\s*<?([^)\s>]+)>?/g)) out.add(m[1]);
  for (const m of text.matchAll(/(?:^|[\s"'\x60(=,[{:])((?:\.\.?\/)[^\s"'\x60)<>\]},;]+|\$\{CLAUDE_(?:SKILL_DIR|PLUGIN_ROOT)\}\/[^\s"'\x60)<>\]},;]+)/gm)) out.add(m[1]);
  return [...out].map((r) => r.replace(/[#?].*$/, '').replace(/[.:]+$/, '')).filter((r) => r && !/^[a-z][a-z0-9+.-]*:/i.test(r) && !r.startsWith('/') && !r.startsWith('~'));
}

// Resolves a reference to a repository path, or null when it leaves the
// repository; the load check decides what a reference that leaves means.
function resolveRef(ref, from, skillDir, pluginRoot) {
  let base = path.posix.dirname(from); let rel = ref;
  if (ref.startsWith('${CLAUDE_SKILL_DIR}/')) { base = skillDir; rel = ref.slice(20); }
  else if (ref.startsWith('${CLAUDE_PLUGIN_ROOT}/')) { base = pluginRoot; rel = ref.slice(22); }
  const joined = path.posix.normalize(path.posix.join(base || '.', rel)).replace(/\/+$/, '');
  return joined === '.' || joined.startsWith('../') || joined === '..' ? null : joined;
}

// Finds the skills in one of the four layouts, under root ('' is the
// repository root): a repository gskills published, a Claude Code marketplace,
// a single plugin, or a plain skills folder. A marketplace plugin whose source
// is outside the repository is listed and not followed, and a plugin folder a
// marketplace lists twice is read once. outer is the plugin root of skills in
// a plain folder: the plugin the selected folder sits in, or the repository.
export async function detectLayout(tree, root, readText, { kids = indexChildren(tree), outer = root, rootName = null } = {}) {
  const at = (p) => (root ? root + '/' + p : p);
  const at2 = (d, p) => (d ? d + '/' + p : p);
  const rootMd = (d) => tree.get(at2(d, 'SKILL.md'))?.type === 'blob';
  const slug = (n) => String(n ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  const asides = [];
  // A plugin with no skills/ folder and a SKILL.md at its root is one skill,
  // as Claude Code loads it; its plugin parts stay out of the skill, as they
  // do for every plugin. A plugin with both loads only its skills/ folder in
  // Claude Code, so its root SKILL.md is listed as not followed.
  const skillsIn = (dir, plugin, pluginRoot, rootSkill = false) => {
    const found = (kids.get(dir) ?? []).filter(([p, e]) => e.type === 'tree' && tree.get(p + '/SKILL.md')?.type === 'blob').map(([p]) => ({ name: p.slice(dir ? dir.length + 1 : 0), dir: p, plugin, pluginRoot }));
    if (rootSkill && found.length && rootMd(pluginRoot)) asides.push({ skill: printable(at2(pluginRoot, 'SKILL.md')), reason: 'root-skill-beside-skills', location: printable(at2(dir, '')) });
    if (found.length || !rootSkill || tree.has(dir) || !rootMd(pluginRoot)) return found;
    return [{ name: path.posix.basename(pluginRoot) || slug(plugin) || slug(rootName) || 'skill', dir: pluginRoot, plugin, pluginRoot, root: true, pluginParts: true }];
  };
  const searched = [];
  const market = at('.claude-plugin/marketplace.json');
  if (tree.has(market)) {
    searched.push(market);
    const doc = parseJson(await readText(market));
    if (!doc || !Array.isArray(doc.plugins)) return { layout: 'marketplace', skills: [], notFollowed: [], searched: [market + ' (not a readable marketplace file)'] };
    const folders = pluginFolders(doc, root);
    const skills = []; const notFollowed = []; const seen = new Set(); let rootPlugin = false;
    doc.plugins.forEach((p, i) => {
      const name = typeof p?.name === 'string' ? printable(p.name.slice(0, 100)) : '(unnamed)';
      const src = p?.source;
      const dir = folders[i];
      if (dir === null || (root && dir !== root && !dir.startsWith(root + '/'))) { notFollowed.push({ plugin: name, reason: 'outside-repository', location: typeof src === 'string' ? redactLocation(src) : redactLocation(src?.url ?? (src?.repo ? 'github:' + src.repo : src?.package ? 'npm:' + src.package : src?.source)) }); return; }
      if (dir === root) rootPlugin = true;
      if (seen.has(dir)) { notFollowed.push({ plugin: name, reason: 'repeated-folder', location: printable((dir || '.').slice(0, 200)) }); return; }
      seen.add(dir);
      searched.push(printable((dir ? dir + '/' : '') + 'skills/'));
      skills.push(...skillsIn(dir ? dir + '/skills' : 'skills', name, dir, true));
    });
    const gskills = rootPlugin && tree.get(at('lib'))?.type === 'tree' && tree.get(at('config'))?.type === 'tree';
    return { layout: gskills ? 'gskills' : 'marketplace', skills, notFollowed: [...notFollowed, ...asides], searched };
  }
  const plugin = at('.claude-plugin/plugin.json');
  if (tree.has(plugin)) {
    searched.push(at('skills/'));
    const name = parseJson(await readText(plugin))?.name;
    const skills = skillsIn(at('skills'), typeof name === 'string' ? printable(name.slice(0, 100)) : null, root, true);
    return { layout: 'plugin', skills, notFollowed: asides, searched };
  }
  // A folder with a SKILL.md at its top is a skill, and the skill folders in
  // its skills/ folder are skills of their own, which the top skill's files
  // leave out.
  searched.push(at('skills/'));
  let skills = skillsIn(at('skills'), null, outer);
  if (rootMd(root)) {
    searched.push(at('SKILL.md'));
    skills = [{ name: root ? path.posix.basename(root) : slug(rootName) || 'skill', dir: root, plugin: null, pluginRoot: outer, root: true, children: skills.map((s) => s.dir) }, ...skills];
  } else if (!skills.length && root) {
    searched.push(root + '/');
    skills = skillsIn(root, null, outer);
  }
  return { layout: 'skills', skills, notFollowed: [], searched };
}

// Each --ref and --path of one source is approved on its own, so a version
// is only ever compared with what was approved for the same selection.
const selection = (source) => sha256(JSON.stringify([source.ref ?? null, source.path ?? null])).slice(0, 16);

// Keeps an approved commit in the cache under
// refs/gskills/approved/<selection>/<n>; the cache never runs gc, so it stays
// until gskills removes the ref.
export async function keepApproved(source, commit, { env = process.env } = {}) {
  const paths = cachePaths(source, env);
  const release = lockSource(paths, source);
  try {
    const git = gitFor({ env, home: paths.home, local: source.kind === 'local' });
    const sel = selection(source);
    const n = Math.max(0, ...approvedRefs(paths.repo, sel).map((r) => r.n)) + 1;
    const r = await git.run(['--git-dir=' + paths.repo, 'update-ref', 'refs/gskills/approved/' + sel + '/' + n, commit, '']);
    if (r.status !== 0) throw cacheError(source, new Error('git update-ref failed: ' + r.stderr));
    return n;
  } finally { release(); }
}

function approvedRefs(repo, sel) {
  const dir = path.join(repo, 'refs', 'gskills', 'approved', sel);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /^\d+$/.test(n)); } catch {}
  const packed = readOrNull(path.join(repo, 'packed-refs')) ?? '';
  const out = names.map((n) => ({ n: Number(n), commit: fs.readFileSync(path.join(dir, n), 'utf8').trim() }));
  for (const m of packed.matchAll(/^([0-9a-f]{40,64}) refs\/gskills\/approved\/([0-9a-f]+)\/(\d+)$/gm)) if (m[2] === sel && !out.some((r) => r.n === Number(m[3]))) out.push({ n: Number(m[3]), commit: m[1] });
  return out.sort((a, b) => a.n - b.n);
}

// How a new commit relates to the approved one: advanced (it descends from
// it), diverged (its history doesn't hold it), or unknown (the approved commit
// is missing, or the new commit's history stops at a shallow boundary the
// approved commit doesn't descend from, so the answer lies beyond it).
export async function ancestry(git, repo, from, to) {
  if (from === to) return 'same';
  const g = (args) => git.run(['--git-dir=' + repo, ...args]);
  if ((await g(['cat-file', '-e', from + '^{commit}'])).status !== 0) return 'unknown';
  const r = await g(['merge-base', '--is-ancestor', from, to]);
  if (r.status === 0) return 'advanced';
  if (r.status !== 1) return 'unknown';
  for (const s of (readOrNull(path.join(repo, 'shallow')) ?? '').split('\n').filter(Boolean)) {
    if ((await g(['merge-base', '--is-ancestor', s, to])).status === 1) continue;
    if ((await g(['merge-base', '--is-ancestor', s, from])).status !== 0) return 'unknown';
  }
  return 'diverged';
}

function readOrNull(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } }

function listFiles(repo) {
  const out = new Set();
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out.add(p); } };
  walk(repo);
  return out;
}

// A fetch that stopped leaves no part of itself: every object file it added
// (packs and temporary packs) is removed, its incoming ref and git's lock
// files go, and the shallow list is put back. Approved refs are never touched.
function discardNew(repo, before, shallow) {
  for (const p of listFiles(path.join(repo, 'objects'))) if (!before.has(p)) fs.rmSync(p, { force: true });
  clearLeftovers(repo);
  const sp = path.join(repo, 'shallow');
  if (shallow === null) fs.rmSync(sp, { force: true }); else fs.writeFileSync(sp, shallow);
}

function clearLeftovers(repo) {
  const pack = path.join(repo, 'objects', 'pack');
  for (const n of fs.existsSync(pack) ? fs.readdirSync(pack) : []) if (n.startsWith('tmp_')) fs.rmSync(path.join(pack, n), { force: true });
  for (const n of ['shallow.lock', 'packed-refs.lock', 'config.lock', 'index.lock']) fs.rmSync(path.join(repo, n), { force: true });
  for (const n of ['incoming', 'incoming.lock']) fs.rmSync(path.join(repo, 'refs', 'gskills', n), { force: true });
}
