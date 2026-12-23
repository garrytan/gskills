import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { SHARED } from './gbrain.mjs';
import { digestAt, keepUnless, replaceWhole } from './install-run.mjs';
import { hashTree, notJunk, readJson, sha256, treeDigest, writeJson } from './util.mjs';

export const PLUGIN = 'gsk';
export const PLUGIN_DOCS = ['LICENSE', 'THIRD_PARTY_NOTICES.md'];
export const EXCLUDED_MATERIALIZE_TOP_ENTRIES = new Set(['.git']);

function skillCopyFilter(rootDir) {
  const absRoot = path.resolve(rootDir);
  return (src) => {
    if (!notJunk(src)) return false;
    const rel = path.relative(absRoot, path.resolve(src)).replace(/\\/g, '/');
    if (!rel || rel === '.' || rel.startsWith('..')) return true;
    const first = rel.split('/')[0];
    return !EXCLUDED_MATERIALIZE_TOP_ENTRIES.has(first);
  };
}

export function realPathOrResolve(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

export function isInsideRoot(target, root) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

// Per-host staging directory. Claude Code uses ~/.gskills/claude-marketplace/plugins/gsk;
// Grok Build and Muse Code always build into ~/.gskills/plugins/<harness>/gsk directly
// from paths.skills so they never read Claude's live-editable marketplace folder.
export function stageDirFor(paths, harness, plugin = PLUGIN) {
  const dir = harness === 'claude-code' ? path.join(paths.marketplace, 'plugins', plugin) : path.join(paths.plugins, harness, plugin);
  const root = path.resolve(paths.gskills);
  if (!isInsideRoot(path.resolve(dir), root)) throw new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'Plugin staging folder is outside ' + root);
  for (let p = path.resolve(dir); p !== root; p = path.dirname(p)) {
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'Refusing symbolic link in plugin staging path: ' + p);
    }
  }
  return dir;
}

// Allowed roots when dereferencing symlinks inside paths.skills for copied plugin bundles:
// gskills home/skills/mine plus any active linked source root recorded in private/sources.json.
export function allowedBundleRoots(paths) {
  const roots = [paths.gskills, paths.skills, paths.mine].filter(Boolean).map(realPathOrResolve);
  const privFile = path.join(paths.gskills, 'private', 'sources.json');
  try {
    const doc = readJson(privFile, null);
    for (const s of Object.values(doc?.sources ?? {})) {
      if (s?.kind === 'linked' && !s.untracked && typeof s.path === 'string' && s.path) {
        roots.push(realPathOrResolve(s.path));
      }
    }
  } catch {}
  return [...new Set(roots)];
}

// Walks a skill folder and verifies that every symbolic link (including the
// skill folder itself, e.g. from gskills mine link --load) resolves to an
// existing path inside allowedRoots without looping.
export function validateSkillSymlinks(skillDir, allowedRoots, skillName, harness, { excludeTopEntries = null } = {}) {
  const roots = allowedRoots.map(realPathOrResolve);
  const refuse = (linkPath, target, why) => {
    throw new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'Refusing to stage skill "' + skillName + '" for ' + harness + ': symbolic link ' + linkPath + ' ' + why + '.', {
      side: 'none',
      retries: 0,
      fix: 'Replace the symbolic link with a regular copy inside ' + skillDir + ' (or link its source with "gskills mine link <folder> --load"), then run the command again.',
      context: { harness, skill: skillName, link: linkPath, target: target ?? null },
    });
  };
  const checkLink = (linkPath) => {
    let raw = null;
    try { raw = fs.readlinkSync(linkPath); } catch {}
    let real;
    try { real = fs.realpathSync(linkPath); } catch {
      refuse(linkPath, raw, 'is broken or unreadable');
    }
    if (!roots.some((r) => isInsideRoot(real, r))) {
      refuse(linkPath, real, 'points outside allowed gskills roots (' + real + ')');
    }
    return real;
  };
  const walk = (dir, seen, isRoot = true) => {
    const lst = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!lst) return;
    let realDir;
    if (lst.isSymbolicLink()) realDir = checkLink(dir);
    else realDir = realPathOrResolve(dir);
    if (seen.has(realDir)) refuse(dir, realDir, 'forms a directory loop');
    const nextSeen = new Set([...seen, realDir]);
    const st = fs.statSync(dir, { throwIfNoEntry: false });
    if (!st?.isDirectory()) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (isRoot && excludeTopEntries?.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        const target = checkLink(full);
        const tst = fs.statSync(target, { throwIfNoEntry: false });
        if (tst?.isDirectory()) walk(full, nextSeen, false);
      } else if (e.isDirectory()) {
        walk(full, nextSeen, false);
      }
    }
  };
  walk(skillDir, new Set(), true);
}

// Deterministic bundle version string from paths.skills, paths.lib, paths.config,
// shared conventions, and notices. Matches Claude Code's marketplace version formula.
export function computeBundleVersion(paths, names, baseVersion, sources = new Map()) {
  const sorted = [...names].sort();
  const trees = Object.fromEntries(sorted.map((n) => [n, treeDigest(hashTree(sources.get(n) ?? path.join(paths.skills, n)))]));
  trees['../lib'] = treeDigest(hashTree(paths.lib));
  trees['../config'] = treeDigest(hashTree(paths.config));
  for (const doc of PLUGIN_DOCS) {
    const p = path.join(paths.app, doc);
    if (fs.existsSync(p)) trees['../' + doc] = sha256(fs.readFileSync(p));
  }
  for (const n of SHARED) {
    const p = path.join(paths.skills, n);
    if (fs.existsSync(p)) trees[n] = fs.statSync(p).isDirectory() ? treeDigest(hashTree(p)) : sha256(fs.readFileSync(p));
  }
  return baseVersion + '-' + treeDigest(trees).slice(0, 12);
}

export function installedPackageDigest(dir) {
  if (!dir || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  const out = Object.create(null);
  function walk(rel) {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const key = path.join(rel, e.name);
      const p = path.join(dir, key);
      if (e.isDirectory()) { out[key] = 'directory'; walk(key); }
      else if (e.isFile()) out[key] = sha256(fs.readFileSync(p));
      else out[key] = e.isSymbolicLink() ? 'link:' + fs.readlinkSync(p) : 'special';
    }
  }
  walk('');
  return treeDigest(out);
}

export function skillFolderDigest(dir, { excludeTopEntries = EXCLUDED_MATERIALIZE_TOP_ENTRIES } = {}) {
  const st = fs.statSync(dir, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isDirectory()) return 'not-a-folder:' + sha256(st.isFile() ? fs.readFileSync(dir) : '');
  const hashed = hashTree(dir, excludeTopEntries ? { excludeTopDirs: excludeTopEntries } : {});
  if (excludeTopEntries) {
    for (const name of excludeTopEntries) delete hashed[name];
  }
  return treeDigest(hashed);
}

// Non-following lstat-based digest of a plugin skills directory for change detection
// before taking locks. Never traverses symbolic links (so escaping or unreadable
// link targets cannot crash or stall remediation) and skips transient staging folders.
export function nonFollowingTreeStamp(dir) {
  try {
    const top = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!top) return 'none';
    if (top.isSymbolicLink()) {
      let target = '';
      try { target = fs.readlinkSync(dir); } catch {}
      return 'root-link:' + sha256(target);
    }
    if (!top.isDirectory()) return 'not-dir:' + (top.mode & 0o170000);
    const out = Object.create(null);
    const walk = (d, rel) => {
      let entries;
      try {
        entries = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch (e) {
        out[(rel || '.') + '::err'] = e?.code ?? 'ERR';
        return;
      }
      for (const e of entries) {
        if (!rel && (e.name.startsWith('.gskills-stage-') || e.name.startsWith('.gskills-prev-') || e.name.startsWith('.gskills-rb-'))) continue;
        const full = path.join(d, e.name);
        const key = rel ? rel + '/' + e.name : e.name;
        if (e.isSymbolicLink()) {
          let target = '';
          try { target = fs.readlinkSync(full); } catch (err) { target = 'err:' + (err?.code ?? 'ERR'); }
          out[key] = 'link:' + target;
        } else if (e.isDirectory()) {
          out[key] = 'dir';
          walk(full, key);
        } else if (e.isFile()) {
          try { out[key] = sha256(fs.readFileSync(full)); } catch (err) { out[key] = 'err:' + (err?.code ?? 'ERR'); }
        } else {
          out[key] = 'special';
        }
      }
    };
    walk(dir, '');
    return treeDigest(out);
  } catch (e) {
    return 'unreadable:' + (e?.code ?? 'ERR') + ':' + crypto.randomBytes(4).toString('hex');
  }
}

// Walks rootDir without following symbolic links and lists every symbolic link found.
export function findSymlinksInTree(rootDir) {
  const out = [];
  const top = fs.lstatSync(rootDir, { throwIfNoEntry: false });
  if (!top) return out;
  if (top.isSymbolicLink()) {
    let target = null;
    try { target = fs.readlinkSync(rootDir); } catch {}
    out.push({ path: rootDir, relative: '.', target });
    return out;
  }
  if (!top.isDirectory()) return out;
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        let target = null;
        try { target = fs.readlinkSync(full); } catch {}
        out.push({ path: full, relative: path.relative(rootDir, full), target });
      } else if (e.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(rootDir);
  return out.sort((a, b) => a.relative.localeCompare(b.relative));
}

// Scans a plugin directory for any symbolic link that is broken or resolves outside
// the plugin root (which Claude Code 2.1.337+ rejects with "Path escapes plugin directory").
export function findEscapingPluginSymlinks(pluginRoot) {
  const out = [];
  const top = fs.lstatSync(pluginRoot, { throwIfNoEntry: false });
  if (!top) return out;
  const resolvedRoot = path.resolve(pluginRoot);
  const realRoot = realPathOrResolve(pluginRoot);
  const checkEntry = (full, rel) => {
    let rawTarget = null;
    try { rawTarget = fs.readlinkSync(full); } catch {}
    let resolved = null;
    let broken = false;
    try {
      resolved = fs.realpathSync(full);
    } catch {
      broken = true;
      resolved = rawTarget ? path.resolve(path.dirname(full), rawTarget) : null;
    }
    const escapes = broken || !resolved || !isInsideRoot(resolved, realRoot);
    if (escapes) out.push({ path: full, relative: rel, target: rawTarget, resolved, broken });
  };
  if (top.isSymbolicLink()) {
    let rawTarget = null;
    try { rawTarget = fs.readlinkSync(pluginRoot); } catch {}
    let broken = false;
    let resolved = null;
    try { resolved = fs.realpathSync(pluginRoot); } catch { broken = true; }
    const realParent = realPathOrResolve(path.dirname(resolvedRoot));
    if (broken || !resolved || !isInsideRoot(resolved, realParent)) {
      out.push({ path: pluginRoot, relative: '.', target: rawTarget, resolved, broken });
      return out;
    }
    const targetStat = fs.statSync(resolved, { throwIfNoEntry: false });
    if (targetStat?.isDirectory()) {
      for (const sym of findSymlinksInTree(resolved)) {
        checkEntry(sym.path, sym.relative);
      }
    }
    return out.sort((a, b) => a.relative.localeCompare(b.relative));
  }
  if (!top.isDirectory()) return out;
  for (const sym of findSymlinksInTree(pluginRoot)) {
    checkEntry(sym.path, sym.relative);
  }
  return out.sort((a, b) => a.relative.localeCompare(b.relative));
}

// Atomically materializes (copies with dereference: true, zero remaining symlinks)
// a skill directory into destDir, refusing any symlink inside srcDir that escapes
// allowedRoots (defaulting to srcDir itself) or loops. Safe when replacing either
// a legacy symlink or a previous materialized copy; never modifies srcDir.
export function materializeSkillDir(srcDir, destDir, {
  allowedRoots = null,
  skillName = path.basename(destDir),
  harness = 'claude-code',
  pluginRoot = null,
} = {}) {
  const srcStat = fs.statSync(srcDir, { throwIfNoEntry: false });
  if (!srcStat?.isDirectory()) {
    throw new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'Cannot materialize skill "' + skillName + '" for ' + harness + ': source folder ' + srcDir + ' does not exist or is not a directory.', {
      side: 'none',
      retries: 0,
      fix: 'Check the linked source folder and run the command again.',
      context: { harness, skill: skillName, source: srcDir },
    });
  }
  const realSrc = realPathOrResolve(srcDir);
  const roots = allowedRoots ? allowedRoots.map(realPathOrResolve) : [realSrc];
  validateSkillSymlinks(srcDir, roots, skillName, harness, { excludeTopEntries: EXCLUDED_MATERIALIZE_TOP_ENTRIES });

  const absDest = path.resolve(destDir);
  if (pluginRoot) {
    const absPlugin = path.resolve(pluginRoot);
    if (absDest === absPlugin || !isInsideRoot(absDest, absPlugin)) {
      throw new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'Refusing to materialize skill "' + skillName + '" outside plugin directory ' + absPlugin + '.', {
        side: 'none',
        retries: 0,
        context: { harness, skill: skillName, dest: absDest, plugin_root: absPlugin },
      });
    }
    for (let p = path.dirname(absDest); p !== absPlugin && isInsideRoot(p, absPlugin); p = path.dirname(p)) {
      if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'Refusing symbolic link in plugin destination path: ' + p, {
          side: 'none',
          retries: 0,
          context: { harness, skill: skillName, path: p },
        });
      }
    }
  }
  const destParent = path.dirname(absDest);
  fs.mkdirSync(destParent, { recursive: true });
  const realParent = realPathOrResolve(destParent);
  const realDestCandidate = path.join(realParent, path.basename(absDest));
  if (isInsideRoot(realDestCandidate, realSrc) || isInsideRoot(realSrc, realDestCandidate)) {
    throw new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'Refusing overlapping source and destination for skill "' + skillName + '".', {
      side: 'none',
      retries: 0,
      context: { harness, skill: skillName, source: realSrc, dest: realDestCandidate },
    });
  }

  const safeSlug = String(skillName).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 48) || 'skill';
  const tag = process.pid + '-' + crypto.randomBytes(4).toString('hex');
  const stageDir = path.join(destParent, '.gskills-stage-' + safeSlug + '-' + tag);
  const prevDir = path.join(destParent, '.gskills-prev-' + safeSlug + '-' + tag);

  try {
    fs.cpSync(realSrc, stageDir, { recursive: true, dereference: true, filter: skillCopyFilter(realSrc) });
    const residual = findSymlinksInTree(stageDir);
    if (residual.length) {
      throw new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'Refusing to materialize skill "' + skillName + '" for ' + harness + ': symbolic link remained inside staged copy (' + residual[0].relative + ').', {
        side: 'none',
        retries: 0,
        fix: 'Replace symbolic links inside ' + srcDir + ' with regular files, then run the command again.',
        context: { harness, skill: skillName, link: residual[0].relative },
      });
    }
    const hadDest = Boolean(fs.lstatSync(absDest, { throwIfNoEntry: false }));
    if (hadDest) fs.renameSync(absDest, prevDir);
    try {
      fs.renameSync(stageDir, absDest);
    } catch (swapErr) {
      if (hadDest && fs.lstatSync(prevDir, { throwIfNoEntry: false })) {
        try { fs.renameSync(prevDir, absDest); } catch {}
      }
      throw swapErr;
    }
    if (hadDest) fs.rmSync(prevDir, { recursive: true, force: true });
    return { path: absDest, digest: skillFolderDigest(absDest) };
  } finally {
    if (fs.lstatSync(stageDir, { throwIfNoEntry: false })) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    }
  }
}

// Deterministic bundle version computed directly from a populated plugin folder
// (including any materialized linked skills in skills/), matching computeBundleVersion
// when no linked skills are present and changing whenever any skill is added, edited, or removed.
export function computePopulatedPluginVersion(folder, paths, baseVersion) {
  const skillsDir = path.join(folder, 'skills');
  const trees = {};
  if (fs.existsSync(skillsDir)) {
    const entries = fs.readdirSync(skillsDir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.') && !SHARED.includes(e.name) && (e.isDirectory() || e.isSymbolicLink()))
      .map((e) => e.name)
      .sort();
    for (const n of entries) {
      trees[n] = skillFolderDigest(path.join(skillsDir, n)) ?? 'missing';
    }
  }
  const libDir = fs.existsSync(path.join(folder, 'lib')) ? path.join(folder, 'lib') : paths.lib;
  const cfgDir = fs.existsSync(path.join(folder, 'config')) ? path.join(folder, 'config') : paths.config;
  trees['../lib'] = treeDigest(hashTree(libDir));
  trees['../config'] = treeDigest(hashTree(cfgDir));
  for (const doc of PLUGIN_DOCS) {
    const p = fs.existsSync(path.join(folder, doc)) ? path.join(folder, doc) : path.join(paths.app, doc);
    if (fs.existsSync(p)) trees['../' + doc] = sha256(fs.readFileSync(p));
  }
  for (const n of SHARED) {
    const p = fs.existsSync(path.join(skillsDir, n)) ? path.join(skillsDir, n) : path.join(paths.skills, n);
    if (fs.existsSync(p)) trees[n] = fs.statSync(p).isDirectory() ? treeDigest(hashTree(p)) : sha256(fs.readFileSync(p));
  }
  return baseVersion + '-' + treeDigest(trees).slice(0, 12);
}

// Populates a plugin folder with .claude-plugin/plugin.json, skills/, lib/, config/,
// shared files, and notices. Copies user-side paths.skills / sources unfiltered;
// repo-side evals/ is stripped upstream at the repo boundary (main.mjs / release.mjs),
// so user-created files inside installed or personal skills stay intact across all harnesses.
export function populatePluginFolder(folder, paths, names, version, {
  plugin = PLUGIN,
  harness = 'claude-code',
  validateLinks = true,
  validateConfigLinks = true,
  allowedRoots = null,
  sources = new Map(),
} = {}) {
  const sorted = [...names].sort();
  const roots = validateLinks ? (allowedRoots ?? allowedBundleRoots(paths)) : null;
  const gskillsOnlyRoots = [realPathOrResolve(paths.gskills)];
  if (validateLinks) {
    for (const name of sorted) {
      validateSkillSymlinks(sources.get(name) ?? path.join(paths.skills, name), roots, name, harness, { excludeTopEntries: EXCLUDED_MATERIALIZE_TOP_ENTRIES });
    }
    for (const dir of validateConfigLinks ? [paths.lib, paths.config] : [paths.lib]) {
      if (fs.existsSync(dir)) validateSkillSymlinks(dir, gskillsOnlyRoots, path.basename(dir), harness);
    }
    for (const name of SHARED) {
      const src = path.join(paths.skills, name);
      if (fs.existsSync(src)) validateSkillSymlinks(src, roots, 'skills/' + name, harness);
    }
    for (const doc of PLUGIN_DOCS) {
      const src = path.join(paths.app, doc);
      if (fs.existsSync(src)) validateSkillSymlinks(src, gskillsOnlyRoots, doc, harness);
    }
  }
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(path.join(folder, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(folder, 'skills'), { recursive: true });
  writeJson(path.join(folder, '.claude-plugin', 'plugin.json'), pluginDoc(plugin, version));
  const cpOpts = { recursive: true, dereference: true, filter: notJunk };
  for (const name of sorted) {
    const src = sources.get(name) ?? path.join(paths.skills, name);
    const realSkillSrc = realPathOrResolve(src);
    fs.cpSync(realSkillSrc, path.join(folder, 'skills', name), { recursive: true, dereference: true, filter: skillCopyFilter(realSkillSrc) });
  }
  for (const dir of [paths.lib, paths.config]) {
    if (fs.existsSync(dir)) fs.cpSync(dir, path.join(folder, path.basename(dir)), cpOpts);
  }
  for (const name of SHARED) {
    const src = path.join(paths.skills, name);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(folder, 'skills', name), cpOpts);
  }
  for (const doc of PLUGIN_DOCS) {
    const src = path.join(paths.app, doc);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(folder, doc));
  }
  const escaping = findEscapingPluginSymlinks(folder);
  if (escaping.length) {
    throw new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'Refusing to publish plugin folder for ' + harness + ': symbolic link escapes plugin directory (' + escaping[0].relative + ').', {
      side: 'partial',
      retries: 0,
      fix: 'Replace symbolic links inside the skill source with regular files, then run the command again.',
      context: { harness, escaping: escaping.map((e) => e.relative) },
    });
  }
}

// Whether every file in dir is the same in one of the other folders.
export function onlyCopies(dir, ...others) {
  const trees = others.filter((d) => fs.statSync(d, { throwIfNoEntry: false })?.isDirectory()).map((d) => hashTree(d));
  return Object.entries(hashTree(dir, { markLinks: true })).every(([f, h]) => trees.some((t) => t[f] === h));
}

// The parts of a plugin folder gskills built, or of the marketplace around one,
// each kept or replaced whole: a skill, lib, config, or anything else there.
// Folders a build that stopped left behind are not parts.
const HOLDS_PARTS = /^(plugins\/gsk\/)?(skills|\.claude-plugin)$|^plugins(\/gsk)?$/;
function pluginParts(root, rel = '') {
  if (!fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false })?.isDirectory()) return [];
  return fs.readdirSync(path.join(root, rel)).filter((n) => notJunk(path.join(root, rel, n)) && !/^\..+\.new-\d+$|^\.gskills-(stage|prev|rb)-/.test(n)).flatMap((n) => {
    const part = path.posix.join(rel, n);
    return HOLDS_PARTS.test(part) ? pluginParts(root, part) : [part];
  });
}

// The two files that describe a plugin and the marketplace around it.
const pluginDoc = (plugin, version) => ({ name: plugin, version, description: 'gskills skills for a personal agent that runs on GBrain.' });
export const marketplaceDoc = (name, plugin) => ({
  name,
  owner: { name: 'gskills' },
  plugins: [{ name: plugin, source: './plugins/' + plugin, description: 'gskills skills, installed from this machine by the gskills installer.' }],
});

// A repository someone made there, which the digest of a skill leaves out.
const hasGit = (p) => fs.existsSync(path.join(p, '.git'));

// Whether gskills put a part there: it is as recorded, or holds only files
// gskills also has where it built the part from. A link holds nothing.
function isOwnPart(paths, root, rel, recorded, homes = [paths.gskills, paths.app]) {
  const p = path.join(root, rel);
  // A save that stopped leaves the copy it was replacing as .<skill>.old-<pid>.
  const part = rel.replace(/^plugins\/gsk\//, '').replace(/^skills\/\.(.+)\.old-\d+$/, 'skills/$1');
  if (fs.lstatSync(p).isSymbolicLink()) return true;
  if (part.startsWith('.claude-plugin/')) {
    let doc = null;
    try { doc = readJson(p); } catch {}
    const own = part.endsWith('/plugin.json') ? /^\d+\.\d+\.\d+-[0-9a-f]{12}$/.test(doc?.version) && pluginDoc(PLUGIN, doc.version) : marketplaceDoc('gsk-local', PLUGIN);
    return JSON.stringify(doc) === JSON.stringify(own);
  }
  const isDir = fs.statSync(p).isDirectory();
  if (hasGit(p)) return false;
  if (isDir && recorded[part] && [treeDigest(hashTree(p, { markLinks: true })), skillFolderDigest(p)].includes(recorded[part])) return true;
  const from = homes.map((home) => path.join(home, part));
  return isDir ? onlyCopies(p, ...from) : from.some((f) => digestAt(f) === digestAt(p));
}

export const foreignParts = (paths, root, recorded = {}) => pluginParts(root).filter((rel) => !isOwnPart(paths, root, rel, recorded));

// What gskills put in a plugin folder, by path and digest, before an install
// replaces the files that tell. ~/.gskills/skills doesn't tell, since it may hold
// the same edit now and another one later. wrote holds what an install that
// stopped knew.
export const ownParts = (paths, root, recorded, wrote = {}) => pluginParts(root)
  .map((rel) => [path.join(root, rel), digestAt(path.join(root, rel)), rel])
  .filter(([p, digest, rel]) => wrote[path.resolve(p)]?.includes(digest) || isOwnPart(paths, root, rel, recorded, [paths.app]))
  .map(([p, digest]) => [p, digest]);

// Copies aside each part of a plugin folder about to be replaced that gskills
// did not put there. known holds parts it knows, by path and digest.
export function keepPluginEdits(paths, root, { recorded = {}, known = new Map(), log = () => {} } = {}) {
  for (const rel of root ? foreignParts(paths, root, recorded) : []) {
    const p = path.join(root, rel);
    keepUnless(paths, p, () => !hasGit(p) && known.get(p) === digestAt(p), log);
  }
}

export const recordedParts = (skills, rec = {}) => ({ ...Object.fromEntries(Object.entries(skills ?? {}).map(([n, d]) => ['skills/' + n, d])), lib: rec.lib_digest, config: rec.config_digest });

// Builds a per-host plugin bundle into ~/.gskills/plugins/<harness>/<plugin>
// with dereference: true and allowed-root symlink enforcement. keepEdits copies out
// what in the old one may be someone's edit.
export function buildPluginBundle(paths, { harness, names, sources, version, plugin = PLUGIN, allowedRoots = null, keepEdits = () => {}, log = () => {} }) {
  const sorted = [...names].sort();
  const dir = stageDirFor(paths, harness, plugin);
  let built = {};
  replaceWhole(paths, dir, keepEdits, (to) => {
    populatePluginFolder(to, paths, sorted, version, { plugin, harness, validateLinks: true, allowedRoots, sources });
    const digestOf = (part) => (fs.existsSync(path.join(to, part)) ? treeDigest(hashTree(path.join(to, part))) : null);
    built = {
      digests: Object.fromEntries(sorted.map((n) => [n, skillFolderDigest(path.join(to, 'skills', n))])),
      libDigest: digestOf('lib'),
      configDigest: digestOf('config'),
      packageDigest: installedPackageDigest(to),
    };
  }, log);
  return { dir, version, names: sorted, ...built };
}
