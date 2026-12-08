import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from '../install/errors.mjs';
import { saveLocal } from '../install/mine.mjs';
import { readJson, shellQuote, writeJson } from '../install/util.mjs';
import { isDir, MARKET } from './follows.mjs';

// Edits to followed copies (decision H). gskills records, for every build of a
// followed source, the git tree id of each skill folder it wrote and of the
// files it placed outside them. An edit is a copy whose bytes no longer make
// that tree, in any of the three places a followed skill lives: the Codex
// folder, the folder Claude Code loads in the gskills-follows marketplace,
// and Claude Code's cached copy of the plugin, which counts only while it is
// the cache of the version gskills built (the stale-copy rule: an older cache
// left behind is never read as the person's edit). An edit is saved before
// anything replaces it, into the history of the person's skills as a
// followed-edit on a ref of its own that is kept on this machine for good:
// never on main, never the person's own skill, never synced, shared,
// published or proposed (lib/install/mine.mjs, saveLocal).

export const SHARED = '_shared';
const PLUGIN_JSON = '.claude-plugin/plugin.json';
export const PLACES = { codex: 'the copy Codex loads', hermes: 'the copy Hermes Agent loads', 'claude-code': 'the copy Claude Code loads', cache: 'Claude Code\'s cached copy' };
const MAX_FILES = 2000;
const MAX_BYTES = 64 << 20;

const sha1 = (...parts) => { const h = crypto.createHash('sha1'); for (const p of parts) h.update(p); return h.digest('hex'); };
export const blobId = (data) => sha1('blob ' + data.length + '\0', data);

// The git tree id of [path, mode, blob id] entries, as git itself would write it.
export function treeId(entries) {
  const root = new Map();
  for (const [p, mode, oid] of entries) {
    const parts = p.split('/');
    let node = root;
    for (const d of parts.slice(0, -1)) {
      if (!(node.get(d) instanceof Map)) node.set(d, new Map());
      node = node.get(d);
    }
    node.set(parts.at(-1), { mode, oid });
  }
  const build = (node) => {
    const items = [...node].map(([name, v]) => (v instanceof Map ? { name, mode: '40000', oid: build(v), key: Buffer.from(name + '/') } : { name, mode: v.mode, oid: v.oid, key: Buffer.from(name) }));
    items.sort((a, b) => Buffer.compare(a.key, b.key));
    const body = Buffer.concat(items.flatMap((i) => [Buffer.from(i.mode + ' ' + i.name + '\0'), Buffer.from(i.oid, 'hex')]));
    return sha1('tree ' + body.length + '\0', body);
  };
  return build(root);
}

// What one build of a record wrote, by unit: each skill's folder, and the
// files placed outside every skill folder (SHARED, with their places).
export function approvedUnits(r) {
  const groups = new Map();
  const shared = [];
  for (const [place, mode, oid] of r.files) {
    const s = r.skills.find((k) => place.startsWith('skills/' + k.name + '/'));
    const unit = s ? s.name : SHARED;
    if (!s) shared.push(place);
    if (!groups.has(unit)) groups.set(unit, []);
    groups.get(unit).push([s ? place.slice(('skills/' + s.name + '/').length) : place, mode, oid]);
  }
  const plugin = (groups.get(SHARED) ?? []).filter(([p]) => p !== PLUGIN_JSON);
  return { units: Object.fromEntries([...groups].map(([u, e]) => [u, treeId(e)])), shared: shared.sort(), plugin: plugin.length ? treeId(plugin) : null, version: r.version };
}

// The files of a copy as git would see them: plain files and links, with
// bytes, leaving out what skip names. null when the copy isn't there; problem
// when it is too large to keep.
function readCopy(root, places = null, skip = () => false) {
  const files = [];
  let bytes = 0;
  let seen = 0;
  const add = (rel, full) => {
    const st = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!st || (rel && skip(rel))) return;
    if (!st.isDirectory()) seen++;
    if (st.isSymbolicLink()) files.push({ path: rel, mode: '120000', data: Buffer.from(fs.readlinkSync(full)) });
    else if (st.isFile()) { bytes += st.size; if (bytes <= MAX_BYTES) files.push({ path: rel, mode: st.mode & 0o100 ? '100755' : '100644', data: fs.readFileSync(full) }); }
    else if (st.isDirectory() && !places) for (const n of fs.readdirSync(full).sort()) { if (files.length > MAX_FILES) return; add(rel ? rel + '/' + n : n, path.join(full, n)); }
  };
  if (places) for (const p of places) add(p, path.join(root, ...p.split('/')));
  else { if (!isDir(root)) return null; add('', root); }
  if (!seen) return null;
  const problem = files.length > MAX_FILES ? 'it holds more than ' + MAX_FILES + ' files' : bytes > MAX_BYTES ? 'it holds more than 64 MB' : null;
  return { files, problem, tree: problem ? null : treeId(files.map((f) => [f.path, f.mode, blobId(f.data)])) };
}

// Claude Code's cached copy of a followed plugin, when it is the cache of the
// version gskills built.
function cacheRoot(fp, r, version) {
  try {
    const raw = readJson(path.join(fp.claudePlugins, 'installed_plugins.json')).plugins?.[r.plugin + '@' + MARKET];
    const inst = (Array.isArray(raw) ? raw : [raw]).find((x) => x && (x.scope ?? 'user') === 'user');
    return inst && inst.version === version && typeof inst.installPath === 'string' && isDir(inst.installPath) ? inst.installPath : null;
  } catch { return null; }
}

// Every edited copy of the given sources' skills, in every place, against the
// build that wrote the copy. A copy gskills never recorded building is not read.
export function findEdits(fp, records, keys = Object.keys(records.sources)) {
  const out = [];
  for (const key of keys) {
    const r = records.sources[key];
    const b = records.built?.[key];
    if (!r || !b) continue;
    const ap = b.units ? b : { ...approvedUnits(r), version: r.version };
    const roots = [];
    if (r.harnesses.includes('codex') && b.codex) roots.push(['codex', fp.followed]);
    if (r.harnesses.includes('hermes') && b.hermes) roots.push(['hermes', fp.hermesFollowed]);
    if (r.harnesses.includes('claude-code') && b.claude) {
      roots.push(['claude-code', path.join(fp.market, 'plugins', r.plugin)]);
      const cache = cacheRoot(fp, r, ap.version);
      if (cache) roots.push(['cache', cache]);
    }
    for (const [place, root] of roots) for (const [unit, tree] of [...Object.entries(ap.units).filter(([u]) => u !== SHARED), [SHARED, ap.units[SHARED] ?? null]]) {
      const dir = unit === SHARED ? root : path.join(root, 'skills', unit);
      const whole = place === 'claude-code' && unit === SHARED;
      const copy = whole ? readCopy(root, null, (rel) => rel === PLUGIN_JSON || r.skills.some((s) => rel === 'skills/' + s.name)) : unit === SHARED ? (tree ? readCopy(root, ap.shared) : null) : readCopy(dir);
      if (!copy || copy.tree === (whole ? ap.plugin : tree)) continue;
      out.push({ key, identity: r.identity, machine_local: Boolean(r.machine_local), plugin: r.plugin, unit, place, dir, approved: tree, tree: copy.tree, files: copy.files, problem: copy.problem });
    }
  }
  return out;
}

const label = (e) => (e.unit === SHARED ? 'the files ' + e.identity + '\'s skills share in ' + e.dir : e.dir);

// Saves each edited copy into the history of the person's skills, once per
// distinct edit. Returns what was saved (with its commit) and what couldn't be.
export function captureEdits(fp, env, edits) {
  const index = readJson(fp.edits, { schema: 1, edits: {} });
  const saved = []; const failed = [];
  for (const e of edits) {
    const { files, ...rest } = e;
    if (e.problem) { failed.push({ ...rest, why: e.problem }); continue; }
    const id = e.key + '/' + e.unit;
    const had = index.edits[id]?.captures?.find((c) => c.tree === e.tree);
    if (had) { saved.push({ ...rest, commit: had.commit, ref: had.ref }); continue; }
    const ref = 'refs/gskills/local/followed/' + e.key + '/' + e.unit;
    const from = e.machine_local ? 'a folder on this machine' : e.identity;
    try {
      const r = saveLocal(fp, env, ref, files, 'followed-edit: ' + (e.unit === SHARED ? 'shared files' : e.unit) + ' from ' + PLACES[e.place] + '\n\nsource: followed-edit\nkeep-local: yes, never synced, shared, published or proposed\nfollowed: ' + from + '\nplugin: ' + e.plugin + '\napproved-tree: ' + e.approved + '\n');
      index.edits[id] = { plugin: e.plugin, unit: e.unit, keep_local: true, source: 'followed-edit', captures: [...(index.edits[id]?.captures ?? []), { place: e.place, tree: e.tree, commit: r.commit, ref, at: new Date().toISOString() }] };
      saved.push({ ...rest, commit: r.commit, ref });
    } catch (err) { failed.push({ ...rest, why: (err.code ? err.code + ': ' : '') + String(err.message ?? err).slice(0, 300) }); }
  }
  if (saved.length) { fs.mkdirSync(path.dirname(fp.edits), { recursive: true, mode: 0o700 }); writeJson(fp.edits, index, 0o600); }
  return { saved, failed };
}

// The saved edits, by source and unit, for gskills follow list.
export const savedEdits = (fp) => readJson(fp.edits, { edits: {} }).edits ?? {};

// One line per saved copy: where it was, that it is kept, and the exact
// commands that show it and copy it back out.
export function savedLines(fp, saved, what) {
  return saved.map((s) => {
    const short = s.commit.slice(0, 12);
    const out = path.join(fp.home, (s.unit === SHARED ? 'shared-files' : s.unit) + '-edit');
    return 'Saved your edit of ' + label(s) + ' (' + PLACES[s.place] + ', edited) to your history as followed-edit ' + short + ' before ' + what + ', kept on this machine only. See it: git -C ' + shellQuote(fp.mine) + ' show --stat ' + short + '. Copy it out: mkdir -p ' + shellQuote(out) + ' && git -C ' + shellQuote(fp.mine) + ' archive ' + short + ' | tar -x -C ' + shellQuote(out);
  });
}

// The drift notice when an edit couldn't be saved: every affected copy, its
// place and status, and the safe action. Nothing has changed when it is thrown.
export function driftError(failed, what, saved = [], retry = 'the same command') {
  const copies = failed.map((f) => label(f) + ' (' + PLACES[f.place] + ', edited, not saved: ' + f.why + ')');
  const kept = saved.length ? ' The other edits were saved to your history first: ' + saved.map((s) => label(s) + ' as ' + s.commit.slice(0, 12)).join(', ') + '.' : '';
  const f = failed[0];
  return new GskillsError('GSKILLS_FOLLOW_DRIFT', 'You edited ' + (failed.length === 1 ? 'a copy' : failed.length + ' copies') + ' of followed skills that ' + what + ' would replace, and gskills could not save ' + (failed.length === 1 ? 'it' : 'them') + ' to your history: ' + copies.join(', ') + '. Nothing was changed.' + kept, {
    fix: 'Copy your edit somewhere safe (cp -R ' + shellQuote(f.dir) + ' ~/' + (f.unit === SHARED ? 'followed-shared' : f.unit) + '-edit), fix what stopped the save (the reason above), then run ' + retry + ' again; gskills saves the edit to your history first and goes on.',
    context: { copies: failed.map((x) => ({ place: x.place, dir: x.dir })) },
  });
}
