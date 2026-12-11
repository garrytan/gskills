import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
export { hasBrainAccess, hasLocalGbrain, INSTALL_PROFILES, isRemoteProfile, isStandaloneProfile, normalizeInstallProfile, usesLocalResolver, VALID_INSTALL_PROFILES } from './profile.mjs';

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export function gskillsPaths(env = process.env) {
  const home = env.HOME || os.homedir();
  const gskills = env.GSKILLS_HOME || path.join(home, '.gskills');
  const claude = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const codex = env.CODEX_HOME || path.join(home, '.codex');
  const hermes = env.HERMES_HOME || path.join(home, '.hermes');
  const grok = env.GROK_HOME || path.join(home, '.grok');
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(home, '.config');
  const xdgData = env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  const museConfig = path.join(xdgConfig, 'muse');
  const museData = path.join(xdgData, 'muse');
  const rawGeminiHome = typeof env.GEMINI_CLI_HOME === 'string' ? env.GEMINI_CLI_HOME.trim() : '';
  const geminiHome = rawGeminiHome
    ? (rawGeminiHome === '~' ? home : rawGeminiHome.startsWith('~/') || rawGeminiHome.startsWith('~\\') ? path.join(home, rawGeminiHome.slice(2)) : path.resolve(rawGeminiHome))
    : home;
  const geminiDir = path.join(geminiHome, '.gemini');
  const rawPiDir = typeof env.PI_CODING_AGENT_DIR === 'string' ? env.PI_CODING_AGENT_DIR.trim() : '';
  const piAgentDir = rawPiDir
    ? (rawPiDir === '~' ? home : rawPiDir.startsWith('~/') || rawPiDir.startsWith('~\\') ? path.join(home, rawPiDir.slice(2)) : path.resolve(rawPiDir))
    : path.join(home, '.pi', 'agent');
  const gbrainHome = env.GBRAIN_HOME || home;
  return {
    home,
    gskills,
    app: path.join(gskills, 'app'),
    skills: path.join(gskills, 'skills'),
    lib: path.join(gskills, 'lib'),
    libBundles: path.join(gskills, 'lib-bundles'),
    config: path.join(gskills, 'config'),
    state: path.join(gskills, 'state.json'),
    journal: path.join(gskills, 'install-journal.json'),
    receipt: path.join(gskills, 'install-receipt.json'),
    manifest: path.join(gskills, 'release-manifest.json'),
    journalDir: path.join(gskills, 'journal'),
    diffs: path.join(gskills, 'upgrade-diffs'),
    traces: path.join(gskills, 'traces'),
    stagedStamps: path.join(gskills, 'staged-stamps'),
    marketplace: path.join(gskills, 'claude-marketplace'),
    plugins: path.join(gskills, 'plugins'),
    mine: path.join(gskills, 'mine'),
    held: path.join(gskills, 'held'),
    launcher: path.join(gskills, 'bin', 'gskills-mine-save'),
    claude,
    claudeSettings: path.join(claude, 'settings.json'),
    claudePlugins: path.join(claude, 'plugins'),
    claudeJson: env.CLAUDE_CONFIG_DIR ? path.join(claude, '.claude.json') : path.join(home, '.claude.json'),
    claudeManagedSettings: process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode/managed-settings.json' : '/etc/claude-code/managed-settings.json',
    codex,
    codexHooks: path.join(codex, 'hooks.json'),
    codexConfig: path.join(codex, 'config.toml'),
    hermes,
    hermesConfig: path.join(hermes, 'config.yaml'),
    hermesAllowlist: path.join(hermes, 'shell-hooks-allowlist.json'),
    hermesSkills: path.join(hermes, 'skills'),
    grok,
    grokConfig: path.join(grok, 'config.toml'),
    grokSkills: path.join(grok, 'skills'),
    grokPlugins: path.join(grok, 'installed-plugins'),
    grokPluginRegistry: path.join(grok, 'installed-plugins', 'registry.json'),
    museConfig,
    museSettings: path.join(museConfig, 'settings.json'),
    museSkills: path.join(museConfig, 'skills'),
    museData,
    musePlugins: path.join(museData, 'plugins'),
    museInstalled: path.join(museData, 'plugins', 'installed.json'),
    geminiHome,
    geminiDir,
    geminiSettings: path.join(geminiDir, 'settings.json'),
    geminiSkills: path.join(geminiDir, 'skills'),
    piAgentDir,
    piExtensionsDir: path.join(piAgentDir, 'extensions'),
    piSkills: path.join(piAgentDir, 'skills'),
    gbrainHome,
    gbrainDir: path.join(gbrainHome, '.gbrain'),
    gbrainConfig: path.join(gbrainHome, '.gbrain', 'config.json'),
    bunBin: path.join(env.BUN_INSTALL || path.join(home, '.bun'), 'bin'),
  };
}

export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', env: opts.env ?? process.env, input: opts.input, timeout: opts.timeout ?? 300_000, cwd: opts.cwd });
  return { status: r.error ? -1 : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error, signal: r.signal ?? null };
}

export function which(name, env = process.env) {
  for (const dir of (env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.resolve(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch {}
  }
  return null;
}

export const shellQuote = (s) => (/^[\w./@:=+-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'");

// The program a hook command runs (the word after GSKILLS_HOME=...), so status can
// say when it no longer exists.
export function commandProgram(command) {
  const m = String(command).match(/^env\s+(?:'(?:[^']|'\\'')*'|\S+)\s+('(?:[^']|'\\'')*'|\S+)/);
  if (!m) return null;
  return m[1].startsWith("'") ? m[1].slice(1, -1).replace(/'\\''/g, "'") : m[1];
}

export function readJson(p, fallback = undefined) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw e;
  }
}

export function writeFileAtomic(p, text, mode) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.gskills-tmp-' + process.pid + '-' + randomBytes(6).toString('hex');
  let targetMode = mode;
  if (targetMode === undefined) {
    try { targetMode = fs.statSync(p).mode & 0o777; } catch {}
  }
  try {
    fs.writeFileSync(tmp, text, targetMode !== undefined ? { flag: 'wx', mode: targetMode } : { flag: 'wx' });
    if (targetMode !== undefined) try { fs.chmodSync(tmp, targetMode); } catch {}
    fs.renameSync(tmp, p);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export const writeJson = (p, value, mode) => writeFileAtomic(p, JSON.stringify(value, null, 2) + '\n', mode);

// Files an operating system drops into folders it shows (Finder, Explorer).
// Digests, manifests and skill copies leave them out; a folder with one of
// these names is kept.
export const JUNK = new Set(['.DS_Store', 'Thumbs.db']);
export const notJunk = (p) => !JUNK.has(path.basename(p)) || !fs.statSync(p, { throwIfNoEntry: false })?.isFile();

// Top-level directories inside a repository skill folder (skills/<slug>/<dir>/)
// that belong to development/evaluation tooling and are never distributed to
// user installs, runtime copies, plugin bundles, or distribution digests.
// User-side installed folders (~/.gskills/skills/<slug>/) are never filtered by
// this set so local user edits and folders are always hashed and preserved.
export const EXCLUDED_REPO_SKILL_DIRS = new Set(['evals']);

// True when a path relative to a single skill directory (e.g. "evals" or
// "evals/precheck.mjs") sits inside a non-distributed repo skill directory.
export function isNonDistributedSkillEntry(relPath) {
  if (typeof relPath !== 'string' || !relPath) return false;
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const first = norm.split('/')[0];
  return EXCLUDED_REPO_SKILL_DIRS.has(first);
}

// True when a repo-relative file path (e.g. "skills/<slug>/evals/precheck.mjs")
// sits inside a non-distributed subdirectory of a skill folder.
export function isNonDistributedSkillPath(repoRelPath) {
  if (typeof repoRelPath !== 'string' || !repoRelPath) return false;
  const norm = repoRelPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const parts = norm.split('/');
  return parts.length >= 4 && parts[0] === 'skills' && parts[1] !== 'conventions' && EXCLUDED_REPO_SKILL_DIRS.has(parts[2]);
}

// fs.cpSync filter for copying a single repository skill directory: skips OS
// junk files and top-level non-distributed skill directories (such as evals/).
export function repoSkillCopyFilter(skillDir) {
  const root = path.resolve(skillDir);
  return (src) => {
    if (!notJunk(src)) return false;
    const rel = path.relative(root, path.resolve(src)).replace(/\\/g, '/');
    if (!rel || rel === '.' || rel.startsWith('..')) return true;
    const parts = rel.split('/');
    if (EXCLUDED_REPO_SKILL_DIRS.has(parts[0])) {
      if (parts.length > 1) return false;
      const lst = fs.lstatSync(src, { throwIfNoEntry: false });
      return !(lst && (lst.isSymbolicLink() || lst.isDirectory()));
    }
    return true;
  };
}

// fs.cpSync filter for copying a repository skills/ tree: skips OS junk files
// and skills/<slug>/evals/** while preserving every distributed skill file
// (including skills/<slug>/RESEARCH.md and skills/conventions/).
export function repoSkillsTreeCopyFilter(skillsRoot) {
  const root = path.resolve(skillsRoot);
  return (src) => {
    if (!notJunk(src)) return false;
    const rel = path.relative(root, path.resolve(src)).replace(/\\/g, '/');
    if (!rel || rel === '.' || rel.startsWith('..')) return true;
    const parts = rel.split('/');
    if (parts.length >= 2 && parts[0] !== 'conventions' && EXCLUDED_REPO_SKILL_DIRS.has(parts[1])) {
      if (parts.length > 2) return false;
      const lst = fs.lstatSync(src, { throwIfNoEntry: false });
      return !(lst && (lst.isSymbolicLink() || lst.isDirectory()));
    }
    return true;
  };
}

// Symlinks are followed, the way the installer copies them, so a change behind
// a link changes the digest; a link that loops back into the walk is skipped.
// excludeTopDirs skips matching top-level subdirectories only (used for
// repo-side skill trees; user-side installs stay unfiltered).
export function hashTree(dir, { markLinks = false, excludeTopDirs = null } = {}) {
  const out = {};
  const walk = (d, rel, seen) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      let st = null;
      try { st = fs.statSync(full); } catch {}
      if (st?.isFile() && JUNK.has(e.name)) continue;
      if (!rel && excludeTopDirs?.has(e.name) && (e.isSymbolicLink() || e.isDirectory())) continue;
      if (markLinks && e.isSymbolicLink()) out['\0link:' + r] = fs.readlinkSync(full);
      if (!st) continue;
      if (st.isFile()) { out[r] = sha256(fs.readFileSync(full)); continue; }
      if (!st.isDirectory()) continue;
      const real = fs.realpathSync(full);
      if (!seen.has(real)) walk(full, r, new Set([...seen, real]));
    }
  };
  if (fs.existsSync(dir)) walk(dir, '', new Set([fs.realpathSync(dir)]));
  return out;
}

export const treeDigest = (tree) => sha256(JSON.stringify(Object.entries(tree).sort()));

export function pathDigest(p) {
  if (!fs.existsSync(p)) return null;
  return fs.statSync(p).isDirectory() ? treeDigest(hashTree(p)) : sha256(fs.readFileSync(p));
}

// Top-level keys of a SKILL.md's YAML frontmatter as strings. A block scalar
// (`key: |` literal or `key: >` folded, with an optional chomping or
// indentation indicator) reads its indented lines; other nested values are skipped.
export function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const out = {};
  if (!m) return out;
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    let v = kv[2].trim();
    const block = v.match(/^([|>])([+-]?)([1-9]?)([+-]?)(?:\s+#.*)?$/);
    if (block) {
      const body = [];
      while (i + 1 < lines.length && /^(\s|$)/.test(lines[i + 1])) body.push(lines[++i]);
      const filled = body.filter((l) => l.trim());
      const indent = block[3] ? Number(block[3]) : Math.min(...filled.map((l) => l.match(/^ */)[0].length));
      const rows = body.map((l) => (l.trim() ? l.slice(indent) : ''));
      const trailing = rows.length - 1 - rows.findLastIndex((r) => r !== '');
      const content = rows.slice(0, rows.length - trailing);
      let value = '';
      if (block[1] === '|') value = content.join('\n');
      else {
        let prev = null, blanks = 0;
        for (const row of content) {
          if (row === '') { blanks++; continue; }
          const kind = /^\s/.test(row) ? 'more' : 'text';
          const joined = prev === 'text' && kind === 'text';
          if (prev !== null) value += blanks ? '\n'.repeat(joined ? blanks : blanks + 1) : joined ? ' ' : '\n';
          value += row;
          prev = kind;
          blanks = 0;
        }
      }
      const chomp = block[2] || block[4];
      out[kv[1]] = !filled.length || chomp === '-' ? value : value + '\n'.repeat(chomp === '+' ? trailing + 1 : 1);
      continue;
    }
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
      try { v = JSON.parse(v); } catch { v = v.slice(1, -1); }
    } else if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) {
      v = v.slice(1, -1).replace(/''/g, "'");
    }
    out[kv[1]] = v;
  }
  return out;
}

export function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

export function cleanVersion(v) {
  const m = String(v ?? '').match(/(\d+(?:\.\d+){1,3})/);
  return m ? m[1] : null;
}

export function inTestedRange(version, range) {
  if (!range) return true;
  const v = cleanVersion(version);
  if (!v) return false;
  for (const clause of String(range).trim().split(/\s+/)) {
    const m = clause.match(/^(>=|<=|>|<|=)?(\d+(?:\.\d+){1,3})$/);
    if (!m) continue;
    const cmp = compareVersions(v, m[2]);
    const op = m[1] || '=';
    if (op === '>=' && cmp < 0) return false;
    if (op === '<=' && cmp > 0) return false;
    if (op === '>' && cmp <= 0) return false;
    if (op === '<' && cmp >= 0) return false;
    if (op === '=' && cmp !== 0) return false;
  }
  return true;
}

export const isTTY = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

export async function ask(question) {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(question)).trim(); } finally { rl.close(); }
}
