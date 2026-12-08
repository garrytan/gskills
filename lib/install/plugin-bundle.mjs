import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { SHARED } from './gbrain.mjs';
import { EXCLUDED_REPO_SKILL_DIRS, hashTree, notJunk, readJson, repoSkillCopyFilter, sha256, treeDigest, writeJson } from './util.mjs';

export const PLUGIN = 'gsk';
export const PLUGIN_DOCS = ['LICENSE', 'THIRD_PARTY_NOTICES.md'];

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
export function validateSkillSymlinks(skillDir, allowedRoots, skillName, harness) {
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
      const full = path.join(dir, e.name);
      if (isRoot && EXCLUDED_REPO_SKILL_DIRS.has(e.name) && fs.statSync(full, { throwIfNoEntry: false })?.isDirectory()) continue;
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
  const trees = Object.fromEntries(sorted.map((n) => [n, treeDigest(hashTree(sources.get(n) ?? path.join(paths.skills, n), { excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS }))]));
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

export function skillFolderDigest(dir) {
  const st = fs.statSync(dir, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isDirectory()) return 'not-a-folder:' + sha256(st.isFile() ? fs.readFileSync(dir) : '');
  return treeDigest(hashTree(dir));
}

// Populates a plugin folder with .claude-plugin/plugin.json, skills/, lib/, config/,
// shared files, and notices. Always copies from paths.skills (never from another host).
export function populatePluginFolder(folder, paths, names, version, {
  plugin = PLUGIN,
  harness = 'claude-code',
  validateLinks = false,
  allowedRoots = null,
  sources = new Map(),
} = {}) {
  const sorted = [...names].sort();
  const roots = validateLinks ? (allowedRoots ?? allowedBundleRoots(paths)) : null;
  const gskillsOnlyRoots = [realPathOrResolve(paths.gskills)];
  if (validateLinks) {
    for (const name of sorted) {
      validateSkillSymlinks(sources.get(name) ?? path.join(paths.skills, name), roots, name, harness);
    }
    for (const dir of [paths.lib, paths.config]) {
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
  writeJson(path.join(folder, '.claude-plugin', 'plugin.json'), {
    name: plugin,
    version,
    description: 'gskills skills for a personal agent that runs on GBrain.',
  });
  const cpOpts = { recursive: true, dereference: true, filter: notJunk };
  const sharedCpOpts = validateLinks ? cpOpts : { recursive: true, filter: notJunk };
  for (const name of sorted) {
    const src = sources.get(name) ?? path.join(paths.skills, name);
    fs.cpSync(src, path.join(folder, 'skills', name), { recursive: true, dereference: true, filter: repoSkillCopyFilter(src) });
  }
  for (const dir of [paths.lib, paths.config]) {
    if (fs.existsSync(dir)) fs.cpSync(dir, path.join(folder, path.basename(dir)), cpOpts);
  }
  for (const name of SHARED) {
    const src = path.join(paths.skills, name);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(folder, 'skills', name), sharedCpOpts);
  }
  for (const doc of PLUGIN_DOCS) {
    const src = path.join(paths.app, doc);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(folder, doc));
  }
}

// Builds a per-host plugin bundle into ~/.gskills/plugins/<harness>/<plugin>
// with dereference: true and allowed-root symlink enforcement.
export function buildPluginBundle(paths, { harness, names, sources, version, plugin = PLUGIN, allowedRoots = null }) {
  const sorted = [...names].sort();
  const dir = stageDirFor(paths, harness, plugin);
  populatePluginFolder(dir, paths, sorted, version, {
    plugin,
    harness,
    validateLinks: harness !== 'claude-code',
    allowedRoots,
    sources,
  });
  const digests = Object.fromEntries(sorted.map((n) => [n, skillFolderDigest(path.join(dir, 'skills', n))]));
  const libDigest = fs.existsSync(path.join(dir, 'lib')) ? treeDigest(hashTree(path.join(dir, 'lib'))) : null;
  const configDigest = fs.existsSync(path.join(dir, 'config')) ? treeDigest(hashTree(path.join(dir, 'config'))) : null;
  const packageDigest = installedPackageDigest(dir);
  return { dir, version, names: sorted, digests, libDigest, configDigest, packageDigest };
}
