import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ID } from '../install/claude.mjs';
import { inspectFolderInventory, inventoryDigest } from '../install/folder-host.mjs';
import { listGrokInstalledPlugins, readGrokConfig } from '../install/grok.mjs';
import { listMuseInstalledPlugins } from '../install/muse.mjs';
import { isOwnedSource } from '../install/plugin-host.mjs';
import { RECEIPT_SCHEMA } from '../install/receipt.mjs';
import { isRemoteProfile, usesLocalResolver } from '../install/profile.mjs';
import { gskillsPaths, JUNK, readJson, sha256, treeDigest } from '../install/util.mjs';
import { CHECK_VERSION, checkSkill, KEYS_VERSION, LIMITS, NOT_VOUCHED, PLUGIN_PARTS, printable, resolveTarget } from '../load-check.mjs';
import { cachePaths, detectLayout, indexChildren, owns, references } from './fetch.mjs';
import { gitFor, objectInfo, readObjects } from './git.mjs';
import { describeSource } from './source.mjs';

const READ_MAX = 2 << 20;
const READABLE = /\.(?:md|markdown|mdx|txt|mjs|cjs|js|ts|sh|bash|py|json|ya?ml|toml)$/i;
const MD = /\.(?:md|markdown|mdx|txt)$/i;

// The Claude Code plugin a followed source would load as by default:
// <owner>-<repo>, lower-cased and shortened (gskills follow --as changes it
// when following lands).
export function defaultPlugin(source) {
  const raw = source.kind === 'local' ? source.repo : source.owner + '-' + source.repo;
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'source';
}

const kindOf = (e) => (!e ? null : e.type === 'commit' ? 'submodule' : e.mode === '120000' ? 'link' : e.type === 'tree' ? 'folder' : 'file');

// Checks every skill a fetch found (lib/follow/fetch.mjs), reading each file
// from the cache as bytes. Nothing is written.
export async function reviewFetched(fetched, source, { env = process.env } = {}) {
  const git = gitFor({ env, home: cachePaths(source, env).home, local: source.kind === 'local' });
  const files = [...fetched.skills.flatMap((s) => s.files), ...fetched.helpers].filter((f) => f.kind === 'file');
  const oids = [...new Set(files.map((f) => f.oid))];
  const info = await objectInfo(git, fetched.cache, oids);
  const want = [...new Set(files.filter((f) => (f.path.endsWith('/SKILL.md') || READABLE.test(f.path)) && (info.get(f.oid)?.size ?? 0) <= READ_MAX).map((f) => f.oid))];
  const bodies = await readObjects(git, fetched.cache, want, { maxBytes: want.reduce((n, o) => n + info.get(o).size, 0) });
  const root = fetched.path ?? '';
  const tree = fetched.tree;
  const lookup = (p) => {
    if (root && p !== root && !p.startsWith(root + '/') && !(root.startsWith(p + '/'))) return 'outside';
    const e = tree.get(p);
    return e ? { type: kindOf(e) } : null;
  };
  const helperOf = new Map(fetched.helpers.map((h) => [h.path, h]));
  const plugin = defaultPlugin(source);
  const skills = fetched.skills.map((s) => {
    const bytes = new Map();
    const sized = (f) => ({ ...f, size: info.get(f.oid)?.size ?? 0 });
    const own = s.files.map(sized);
    const helpers = new Map((s.helpers ?? []).map((p) => helperOf.get(p)).filter((h) => h && h.kind === 'file').map((h) => [h.path, sized(h)]));
    for (const f of [...own, ...helpers.values()]) if (bodies.has(f.oid)) bytes.set(f.path, bodies.get(f.oid));
    return checkSkill({ ...s, files: own }, { bytes, lookup, pluginRoot: s.plugin_root ?? fetched.plugin_root ?? '', plugin, helpers });
  });
  const roots = [...new Set([fetched.plugin_root ?? '', ...fetched.skills.map((s) => s.plugin_root ?? '')])];
  const notLoaded = roots.flatMap((r) => PLUGIN_PARTS.filter((p) => tree.has(r ? r + '/' + p : p) || (root && r !== root && !r.startsWith(root + '/') && false)).map((p) => printable(r ? r + '/' + p : p)));
  return summary({
    source: { identity: fetched.source, described: describeSource(source), machine_local: source.kind === 'local' },
    commit: fetched.commit, layout: fetched.layout, plugin,
    skills, not_loaded: notLoaded, not_followed: fetched.not_followed, ancestry: fetched.ancestry,
  });
}

function summary(r) {
  const refused = r.skills.filter((s) => s.verdict === 'refused');
  return { check_version: CHECK_VERSION, keys_version: KEYS_VERSION, ...r, loads: r.skills.length - refused.length, refused: refused.map((s) => s.name), vouched: NOT_VOUCHED };
}

// A folder on disk as the same path map a fetch builds: links are never
// followed and .git is skipped. Too many entries, or a folder that can't be
// read, is reported rather than skipped.
export function folderTree(root, { max = 100_000 } = {}) {
  const tree = new Map(); const unreadable = [];
  const walk = (rel) => {
    let entries;
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch (e) { unreadable.push({ path: rel || '.', why: e.code ?? 'unreadable' }); return; }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!rel && e.name === '.git') continue;
      if (tree.size >= max) { unreadable.push({ path: rel || '.', why: 'more than ' + max + ' entries' }); return; }
      const p = rel ? rel + '/' + e.name : e.name;
      let st;
      try { st = fs.lstatSync(path.join(root, p)); } catch (err) { unreadable.push({ path: p, why: err.code ?? 'unreadable' }); continue; }
      if (st.isSymbolicLink()) tree.set(p, { type: 'blob', mode: '120000', size: st.size, i: tree.size });
      else if (st.isDirectory()) { tree.set(p, { type: 'tree', mode: '040000', i: tree.size }); walk(p); }
      else if (st.isFile()) tree.set(p, { type: 'blob', mode: st.mode & 0o100 ? '100755' : '100644', size: st.size, i: tree.size });
    }
  };
  walk('');
  return { tree, unreadable };
}

function readRegularFile(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  return fs.readFileSync(file, 'utf8');
}

// Returns Map<skillName, expectedDistributionDigest> for bundled gskills skills
// confirmed via the sealed install receipt + verified release manifest chain.
// Fails closed (empty map) on any missing, symlinked, or mismatched file.
function verifiedBundledSkills(env = process.env) {
  const empty = { skills: new Map(), grokBotDigests: new Map(), origin: null };
  const paths = gskillsPaths(env);
  try {
    const stateRaw = readRegularFile(paths.state);
    const receiptRaw = readRegularFile(paths.receipt);
    const manifestRaw = readRegularFile(paths.manifest);
    if (!stateRaw || !receiptRaw || !manifestRaw) return empty;
    const state = JSON.parse(stateRaw);
    const receipt = JSON.parse(receiptRaw);
    const manifest = JSON.parse(manifestRaw);
    const { receipt_sha256: sealed, ...body } = receipt ?? {};
    if (receipt?.schema_version !== RECEIPT_SCHEMA || sealed !== sha256(JSON.stringify(body))) return empty;
    if (!state?.receipt_id || state.receipt_id !== receipt.id) return empty;
    if (sha256(manifestRaw) !== receipt.source?.manifest_sha256) return empty;
    const origin = receipt.source?.manifest_origin === 'release' ? 'release' : 'derived';
    const recordedCommit = origin === 'release' ? receipt.source.release_commit : receipt.source?.commit;
    if (recordedCommit && manifest?.commit && manifest.commit !== recordedCommit) return empty;
    const shipped = new Map((manifest?.skills ?? []).map((k) => [k.name, k.distribution_digest]));
    const verified = new Map();
    for (const [name, r] of Object.entries(receipt.skills ?? {})) {
      if (r?.status !== 'installed' || !r.installed_digest) continue;
      const want = shipped.get(name);
      if (want && r.installed_digest === want) verified.set(name, want);
    }
    const grokBotDigests = new Map();
    const gb = receipt.grok_bot;
    if (gb && typeof gb.rendered_digests === 'object' && gb.rendered_digests && typeof gb.rendered_digests_sha256 === 'string') {
      const canonical = JSON.stringify(Object.entries(gb.rendered_digests).sort(([a], [b]) => a.localeCompare(b)));
      if (sha256(canonical) === gb.rendered_digests_sha256) {
        for (const [slug, digest] of Object.entries(gb.rendered_digests)) {
          if (typeof digest !== 'string' || !shipped.has(slug)) continue;
          if (state?.skills?.[slug]?.kept) continue;
          const skillRec = receipt.skills?.[slug];
          if (skillRec) {
            if (!verified.has(slug)) continue;
          } else {
            const appSkillDir = path.join(paths.app, 'skills', slug);
            if (safeInstalledDigest(appSkillDir) !== shipped.get(slug)) continue;
          }
          grokBotDigests.set(slug, digest);
        }
      }
    }
    return { skills: verified, grokBotDigests, origin: (verified.size || grokBotDigests.size) ? origin : null };
  } catch {
    return empty;
  }
}

// Computes the same treeDigest as installedDigest(dir), but strictly no-follow
// and bounded by LIMITS so a damaged or symlinked bundled folder never causes
// unbounded reads, external traversal, or uncaught exceptions before checkSkill.
function safeInstalledDigest(dir) {
  const rootSt = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return null;
  const out = Object.create(null);
  let fileCount = 0;
  let totalBytes = 0;
  const walk = (rel) => {
    let items;
    try { items = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return false; }
    for (const item of items.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = rel ? rel + '/' + item.name : item.name;
      const full = path.join(dir, p);
      let st;
      try { st = fs.lstatSync(full); } catch { return false; }
      if (st.isSymbolicLink()) return false;
      if (st.isFile() && JUNK.has(item.name)) continue;
      if (st.isDirectory()) {
        if (!walk(p)) return false;
        continue;
      }
      if (!st.isFile()) return false;
      fileCount += 1;
      totalBytes += st.size;
      if (fileCount > LIMITS.files || st.size > LIMITS.bytes || totalBytes > LIMITS.bytes) return false;
      let buf;
      try { buf = fs.readFileSync(full); } catch { return false; }
      out[p] = sha256(buf);
    }
    return true;
  };
  if (!walk('')) return null;
  return treeDigest(out);
}

function expandHome(p, home) {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

function bundledSiblingLookupFor(gskillsRoot) {
  return (ref, from) => {
    if (ref.startsWith('${CLAUDE_')) return null;
    const virtualFrom = 'skills/' + from;
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(virtualFrom), ref)).replace(/\/+$/, '');
    if (!joined || joined === '..' || joined.startsWith('../')) return null;
    if (!(joined === 'config' || joined.startsWith('config/') || joined === 'lib' || joined.startsWith('lib/'))) return null;
    const segs = joined.split('/');
    let cur = gskillsRoot;
    for (const seg of segs) {
      cur = path.join(cur, seg);
      const st = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (!st) return null;
      if (st.isSymbolicLink()) return 'link';
    }
    return 'ok';
  };
}

function grokBotBundledSiblingLookupFor(gskillsRoot) {
  const rootAbs = path.resolve(gskillsRoot);
  let rootReal = rootAbs;
  try { rootReal = fs.realpathSync(rootAbs); } catch {}
  return (ref) => {
    if (!path.isAbsolute(ref)) return null;
    const norm = path.resolve(ref);
    const rel = path.relative(rootAbs, norm);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const segs = rel.split(path.sep).filter(Boolean);
    if (!segs.length || !['skills', 'app', 'lib', 'config'].includes(segs[0])) return null;
    let cur = rootAbs;
    for (let i = 0; i < segs.length; i++) {
      cur = path.join(cur, segs[i]);
      const st = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (!st) return null;
      if (st.isSymbolicLink()) {
        if (i === 0 && segs[0] === 'app') {
          try {
            const targetReal = fs.realpathSync(cur);
            const relReal = path.relative(rootReal, targetReal);
            if (relReal && !relReal.startsWith('..') && !path.isAbsolute(relReal)) continue;
          } catch { return 'link'; }
        }
        return 'link';
      }
    }
    return 'ok';
  };
}

// Checks skills in a folder on disk: a source checkout in any of the four
// layouts, one skill folder, or a folder of skill folders. Reads only.
export async function reviewFolder(dir, { plugin = null, skillsAt = null, verifiedBundled = null, bundledSiblingRoot = null, bundledSiblingLookup: customSiblingLookup = null, digestFn = safeInstalledDigest } = {}) {
  const { tree, unreadable } = folderTree(dir);
  const kids = indexChildren(tree);
  const readFile = (p) => { try { return fs.readFileSync(path.join(dir, p)); } catch { return null; } };
  let found;
  if (skillsAt) found = { layout: 'skills', skills: skillsAt(tree, kids), notFollowed: [] };
  else {
    found = await detectLayout(tree, '', async (p) => readFile(p)?.toString('utf8') ?? null, { kids, outer: '', rootName: path.basename(dir) });
    if (!found.skills.length) found.skills = (kids.get('') ?? []).filter(([p, e]) => e.type === 'tree' && tree.get(p + '/SKILL.md')?.type === 'blob').map(([p]) => ({ name: p, dir: p, plugin: null, pluginRoot: '' }));
  }
  const under = (d) => {
    const out = []; const stack = [d];
    while (stack.length) for (const [p, e] of kids.get(stack.pop()) ?? []) { if (e.type === 'tree') stack.push(p); else out.push({ path: p, kind: kindOf(e), size: e.size ?? 0 }); }
    return out;
  };
  const lookup = (p) => { const e = tree.get(p); return e ? { type: kindOf(e) } : null; };
  const bundledSiblingLookup = customSiblingLookup ?? (bundledSiblingRoot ? bundledSiblingLookupFor(bundledSiblingRoot) : null);
  const skills = found.skills.map((s) => {
    const files = under(s.dir).filter((f) => owns(s, f.path));
    const bytes = new Map();
    const read = (f) => { if (f.kind === 'file' && (f.path.endsWith('SKILL.md') || READABLE.test(f.path)) && f.size <= READ_MAX && !bytes.has(f.path)) { const b = readFile(f.path); if (b) bytes.set(f.path, b); } };
    files.forEach(read);
    const helpers = new Map();
    let scan = files.filter((f) => f.kind === 'file' && MD.test(f.path));
    while (scan.length) {
      const next = [];
      for (const f of scan) for (const ref of references(bytes.get(f.path)?.toString('utf8') ?? '')) {
        const t = resolveTarget(ref, f.path, s.dir, s.pluginRoot ?? '');
        if (t === null || owns(s, t) || helpers.has(t)) continue;
        const e = tree.get(t);
        const add = !e ? [] : e.type === 'tree' ? under(t) : [{ path: t, kind: kindOf(e), size: e.size ?? 0 }];
        for (const h of add) if (h.kind === 'file' && !helpers.has(h.path)) { helpers.set(h.path, h); read(h); if (MD.test(h.path)) next.push(h); }
      }
      scan = next;
    }
    const skillFullDir = s.dir ? path.join(dir, s.dir) : dir;
    const skillStat = fs.lstatSync(skillFullDir, { throwIfNoEntry: false });
    const expectedDigest = verifiedBundled && !skillStat?.isSymbolicLink() ? verifiedBundled.get(s.name) : null;
    const bundled = Boolean(expectedDigest && digestFn(skillFullDir) === expectedDigest);
    const v = checkSkill({ ...s, files }, { bytes, lookup, pluginRoot: s.pluginRoot ?? '', plugin: s.plugin ?? plugin, helpers, bundled, bundledSiblingLookup: bundled ? bundledSiblingLookup : null });
    return { ...v, path: printable(skillFullDir) };
  });
  return { skills, unreadable, layout: found.layout, not_followed: found.notFollowed ?? [] };
}

// Every place a harness loads skills from on this machine, in the order each
// harness reads them, for gskills check --installed.
export function installedRoots(env = process.env) {
  const paths = gskillsPaths(env);
  const problems = [];
  const resolvedSkills = path.resolve(paths.skills);
  let state = null;
  if (fs.existsSync(paths.state)) {
    try {
      state = readJson(paths.state);
    } catch (e) {
      problems.push({ dir: paths.state, why: 'gskills state could not be read (' + (e.code ?? e.message.slice(0, 80)) + '), so its installed skill folders are unknown' });
    }
  }
  const recordedGeminiSkills = state?.harnesses?.gemini?.gemini_home
    ? path.join(state.harnesses.gemini.gemini_home, '.gemini', 'skills')
    : null;
  const recordedPiSkills = state?.harnesses?.pi?.agent_dir
    ? path.join(state.harnesses.pi.agent_dir, 'skills')
    : null;
  const roots = [
    { harness: 'claude-code', scope: 'personal', dir: path.join(paths.claude, 'skills') },
    { harness: 'agents', scope: 'personal', dir: path.join(paths.home, '.agents', 'skills') },
    { harness: 'codex', scope: 'personal', dir: path.join(paths.codex, 'skills') },
    { harness: 'grok', scope: 'personal', dir: paths.grokSkills },
    { harness: 'muse', scope: 'personal', dir: paths.museSkills },
    { harness: 'gemini', scope: 'personal', dir: recordedGeminiSkills ?? paths.geminiSkills },
    ...(recordedGeminiSkills && path.resolve(recordedGeminiSkills) !== path.resolve(paths.geminiSkills)
      ? [{ harness: 'gemini', scope: 'personal', dir: paths.geminiSkills }]
      : []),
    { harness: 'pi', scope: 'personal', dir: recordedPiSkills ?? paths.piSkills },
    ...(recordedPiSkills && path.resolve(recordedPiSkills) !== path.resolve(paths.piSkills)
      ? [{ harness: 'pi', scope: 'personal', dir: paths.piSkills }]
      : []),
  ];
  const config = path.join(paths.gbrainHome, '.gbrain', 'config.json');
  if (!isRemoteProfile(state) && fs.existsSync(config)) {
    try {
      const doc = readJson(config);
      const raw = doc?.skills?.resolver?.per_harness?.codex?.dirs ?? doc?.['skills.resolver.per_harness.codex.dirs'];
      const dirs = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',').map((d) => d.trim()).filter(Boolean) : [];
      for (const d of dirs) {
        const dir = expandHome(String(d), paths.home);
        const isGskillsDir = path.resolve(dir) === resolvedSkills;
        roots.push({ harness: 'codex', scope: 'gbrain-resolver', dir, deep: true, ...(isGskillsDir ? { bundledRoot: true, bundledSiblingRoot: paths.gskills } : {}) });
      }
    } catch (e) { problems.push({ dir: config, why: 'GBrain\'s configuration could not be read (' + (e.code ?? e.message.slice(0, 80)) + '), so its Codex skill folders are unknown' }); }
  }
  if (usesLocalResolver(state) && state?.harnesses?.codex && !roots.some((r) => r.harness === 'codex' && path.resolve(r.dir) === resolvedSkills)) {
    roots.push({ harness: 'codex', scope: 'gskills', dir: paths.skills, deep: true, bundledRoot: true, bundledSiblingRoot: paths.gskills });
  }
  const followed = path.join(paths.gskills, 'followed', 'skills');
  if (!roots.some((r) => path.resolve(r.dir) === path.resolve(followed))) roots.push({ harness: 'codex', scope: 'followed', dir: followed, deep: true });
  const installed = path.join(paths.claudePlugins, 'installed_plugins.json');
  if (fs.existsSync(installed)) {
    try {
      for (const [id, list] of Object.entries(readJson(installed)?.plugins ?? {})) for (const p of Array.isArray(list) ? list : [list]) {
        if (!p?.installPath) continue;
        roots.push({ harness: 'claude-code', scope: 'plugin ' + id.split('@')[0] + ' (' + (p.scope ?? 'user') + (p.projectPath ? ' ' + p.projectPath : '') + ')', dir: String(p.installPath), plugin: id.split('@')[0], ...(id === PLUGIN_ID ? { bundledRoot: true } : {}) });
      }
    } catch (e) { problems.push({ dir: installed, why: 'Claude Code\'s plugin list could not be read (' + (e.code ?? e.message.slice(0, 80)) + ')' }); }
  }
  // Grok Build: custom [skills] paths in config.toml and installed plugins in registry.json.
  let grokDisabled = new Set();
  if (fs.existsSync(paths.grokConfig)) {
    const cfg = readGrokConfig(paths);
    if (!cfg.ok) {
      problems.push({ dir: paths.grokConfig, why: 'Grok Build\'s config.toml could not be read (' + String(cfg.error ?? 'parse error').slice(0, 80) + '), so its custom skill folders and disabled plugins are unknown' });
    } else {
      grokDisabled = new Set(cfg.pluginsDisabled ?? []);
      for (const d of cfg.skillsPaths ?? []) {
        const dir = expandHome(String(d), paths.home);
        if (!roots.some((r) => r.harness === 'grok' && path.resolve(r.dir) === path.resolve(dir))) {
          roots.push({ harness: 'grok', scope: 'config', dir });
        }
      }
    }
  }
  if (fs.existsSync(paths.grokPluginRegistry)) {
    const reg = listGrokInstalledPlugins(paths);
    if (!reg.ok) {
      problems.push({ dir: paths.grokPluginRegistry, why: 'Grok Build\'s plugin registry could not be read (' + String(reg.error ?? 'parse error').slice(0, 80) + ')' });
    } else {
      for (const entry of reg.entries ?? []) {
        if (!entry.path || grokDisabled.has(entry.plugin)) continue;
        const owned = entry.plugin === 'gsk' && isOwnedSource(entry.sourcePath, paths, state?.harnesses?.grok, 'grok');
        roots.push({ harness: 'grok', scope: 'plugin ' + entry.plugin + ' (' + entry.repoKey + ')', dir: entry.path, plugin: entry.plugin, ...(owned ? { bundledRoot: true } : {}) });
      }
    }
  }
  // Muse Code: installed plugins in $XDG_DATA_HOME/muse/plugins/installed.json.
  if (fs.existsSync(paths.museInstalled)) {
    const inst = listMuseInstalledPlugins(paths);
    if (!inst.ok) {
      problems.push({ dir: paths.museInstalled, why: 'Muse Code\'s plugin list could not be read (' + String(inst.error ?? 'parse error').slice(0, 80) + ')' });
    } else {
      for (const entry of inst.entries ?? []) {
        if (!entry.absPath || entry.enabled === false) continue;
        const owned = entry.name === 'gsk' && isOwnedSource(entry.sourcePath, paths, state?.harnesses?.muse, 'muse');
        roots.push({ harness: 'muse', scope: 'plugin ' + entry.name + ' (' + (entry.scope ?? 'user') + ')', dir: entry.absPath, plugin: entry.name, ...(owned ? { bundledRoot: true } : {}) });
      }
    }
  }
  // Grok Bot: managed workflow folders in the recorded workflows_dir.
  if (state?.harnesses?.['grok-bot']?.workflows_dir) {
    const gbRec = state.harnesses['grok-bot'];
    const managedSlugs = new Set(Object.keys(gbRec.installed ?? {}));
    roots.push({
      harness: 'grok-bot',
      scope: 'workflows',
      dir: gbRec.workflows_dir,
      managedSlugs,
      grokBotBundled: true,
      gskillsRoot: paths.gskills,
    });
  }
  return { roots, problems };
}

// Checks every installed skill. Changes nothing; a root that could not be
// read makes the scan incomplete, and the result says so.
export async function reviewInstalled(env = process.env) {
  const { roots, problems } = installedRoots(env);
  const verifiedBundled = verifiedBundledSkills(env);
  const searched = []; const skipped = []; const unreadable = [...problems.map((p) => ({ dir: printable(p.dir), why: p.why }))]; const skills = [];
  for (const r of roots) {
    const st = fs.statSync(r.dir, { throwIfNoEntry: false });
    if (!st) { skipped.push({ harness: r.harness, scope: r.scope, dir: printable(r.dir), why: 'not there' }); continue; }
    if (!st.isDirectory()) { unreadable.push({ dir: printable(r.dir), why: 'not a folder' }); continue; }
    try { fs.readdirSync(r.dir); } catch (e) { unreadable.push({ dir: printable(r.dir), why: e.code ?? 'unreadable' }); continue; }
    const pick = r.plugin ? null : (tree, kids) => {
      const out = [];
      const add = (d) => { for (const [p, e] of kids.get(d) ?? []) if (e.type === 'tree' || e.mode === '120000') { const base = path.posix.basename(p); if (r.managedSlugs && !d && !r.managedSlugs.has(base)) continue; if (tree.get(p + '/SKILL.md')) out.push({ name: base, dir: p, plugin: null, pluginRoot: '' }); else if (r.deep && p.split('/').length < 12) add(p); } };
      add('');
      return out;
    };
    const rootIsLink = fs.lstatSync(r.dir, { throwIfNoEntry: false })?.isSymbolicLink() === true;
    const allowBundled = Boolean(r.bundledRoot && !rootIsLink && verifiedBundled.skills.size > 0);
    const allowGrokBotBundled = Boolean(r.grokBotBundled && !rootIsLink && verifiedBundled.grokBotDigests.size > 0);
    const got = await reviewFolder(fs.realpathSync(r.dir), {
      plugin: r.plugin ?? null,
      skillsAt: pick,
      verifiedBundled: allowGrokBotBundled ? verifiedBundled.grokBotDigests : allowBundled ? verifiedBundled.skills : null,
      bundledSiblingRoot: allowBundled ? (r.bundledSiblingRoot ?? null) : null,
      bundledSiblingLookup: allowGrokBotBundled ? grokBotBundledSiblingLookupFor(r.gskillsRoot) : null,
      ...(allowGrokBotBundled ? { digestFn: (d) => { const inv = inspectFolderInventory(d, { maxFiles: LIMITS.files, maxBytes: LIMITS.bytes }); return inv.kind === 'directory' && !inv.hasSymlink && !inv.unreadable ? inventoryDigest(inv) : null; } } : {}),
    });
    searched.push({ harness: r.harness, scope: r.scope, dir: printable(r.dir), skills: got.skills.length });
    for (const u of got.unreadable) unreadable.push({ dir: printable(path.join(r.dir, u.path)), why: u.why });
    for (const s of got.skills) skills.push({ ...s, harness: r.harness, scope: r.scope });
    // A skill folder that is a link to a folder elsewhere loads too, so it is
    // read where the link points. A deep root is searched for links at every
    // level it is searched for skills; a link there to a folder that is not a
    // skill is not followed, and the scan says it is incomplete.
    if (r.plugin) continue;
    const links = [];
    const walk = (dir, depth) => {
      let ents;
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { unreadable.push({ dir: printable(dir), why: e.code ?? 'unreadable' }); return; }
      for (const ent of ents) {
        if (r.managedSlugs && depth === 0 && !r.managedSlugs.has(ent.name)) continue;
        const at = path.join(dir, ent.name);
        if (ent.isSymbolicLink()) links.push(at);
        else if (r.deep && ent.isDirectory() && depth < 11 && !fs.existsSync(path.join(at, 'SKILL.md'))) walk(at, depth + 1);
      }
    };
    walk(r.dir, 0);
    for (const at of links) {
      let real;
      try { real = fs.realpathSync(at); } catch (e) { skipped.push({ harness: r.harness, scope: r.scope, dir: printable(at), why: 'a link that leads nowhere (' + (e.code ?? 'unreadable') + ')' }); continue; }
      if (!fs.statSync(real).isDirectory()) continue;
      if (!fs.existsSync(path.join(real, 'SKILL.md'))) { if (r.deep) unreadable.push({ dir: printable(at), why: 'a link to a folder that is not a skill, which the check does not follow' }); continue; }
      const linked = await reviewFolder(real, { skillsAt: () => [{ name: path.basename(at), dir: '', plugin: null, pluginRoot: '' }] });
      searched.at(-1).skills += linked.skills.length;
      for (const u of linked.unreadable) unreadable.push({ dir: printable(path.join(at, u.path)), why: u.why });
      for (const s of linked.skills) skills.push({ ...s, path: printable(at), harness: r.harness, scope: r.scope });
    }
  }
  const refused = skills.filter((s) => s.verdict === 'refused');
  const bundled = skills.filter((s) => s.bundled).length;
  return { check_version: CHECK_VERSION, keys_version: KEYS_VERSION, complete: unreadable.length === 0, roots: { searched, skipped, unreadable }, skills, loads: skills.length - refused.length, bundled, ...(bundled > 0 && verifiedBundled.origin ? { bundled_origin: verifiedBundled.origin } : {}), refused: refused.map((s) => s.ids['claude-code'] && s.harness === 'claude-code' ? s.ids['claude-code'] : s.name) };
}
