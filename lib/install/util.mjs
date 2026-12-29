import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
export { hasBrainAccess, hasLocalGbrain, INSTALL_PROFILES, isRemoteProfile, isStandaloneProfile, normalizeInstallProfile, usesLocalResolver, VALID_INSTALL_PROFILES } from './profile.mjs';

// On Windows, look for helper programs on PATH only, as on Linux.
if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// A relative BUN_INSTALL names a different folder in every directory, so it counts as not set.
export const bunInstall = (env) => (path.isAbsolute(env.BUN_INSTALL ?? '') ? env.BUN_INSTALL : null);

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
    unfinished: path.join(gskills, 'install-unfinished.json'),
    journal: path.join(gskills, 'install-journal.json'),
    receipt: path.join(gskills, 'install-receipt.json'),
    manifest: path.join(gskills, 'release-manifest.json'),
    journalDir: path.join(gskills, 'journal'),
    diffs: path.join(gskills, 'upgrade-diffs'),
    traces: path.join(gskills, 'traces'),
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
    bunBin: path.resolve(bunInstall(env) ?? path.join(home, '.bun'), 'bin'),
    bunInstallIgnored: Boolean(env.BUN_INSTALL) && !bunInstall(env),
  };
}

export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', env: opts.env ?? process.env, input: opts.input, timeout: opts.timeout ?? 300_000, cwd: opts.cwd });
  return { status: r.error ? -1 : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error, signal: r.signal ?? null };
}

// Where gskills starts GBrain's command, and git to compare two folders: the top of the disk. GBrain sets aside
// settings that are also in the .env file of the folder it starts in, and the
// home folder can have one.
export const gbrainCwd = () => path.parse(os.homedir()).root;

const DOTENV_FILES = ['.env', '.env.local', '.env.development', '.env.production', '.env.test', '.env.development.local', '.env.production.local', '.env.test.local'];
const inDotenv = (key, value) => DOTENV_FILES.some((name) => {
  let text;
  try {
    const st = fs.statSync(name);
    if (!st.isFile() || st.size > 2 << 20) return false;
    text = fs.readFileSync(name, 'utf8');
  } catch { return false; }
  return text.split(/\r\n|\r|\n/).some((line) => {
    const m = line.trim().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m?.[1] !== key) return false;
    const raw = m[2].trim();
    return (/^(["']).*\1$/.test(raw) && raw.length > 1 ? raw.slice(1, -1) : raw.split(' #')[0].trim()) === value;
  });
});

// GBrain also ignores a DATABASE_URL that is in the current folder's .env file.
// It can only tell from inside that folder, so gskills leaves it out itself.
export function gbrainEnv(env = process.env) {
  const out = { ...env };
  if (out.DATABASE_URL && inDotenv('DATABASE_URL', out.DATABASE_URL)) delete out.DATABASE_URL;
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'HERMES_HOME', 'OPENCLAW_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH']) {
    const dir = out[key]?.trim();
    if (dir && !path.isAbsolute(dir) && !dir.startsWith('~')) out[key] = path.resolve(dir);
  }
  return out;
}
export const runGbrain = (bin, args, opts = {}) => run(bin, args, { cwd: gbrainCwd(), ...opts, env: gbrainEnv(opts.env) });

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

const OPEN_NOFOLLOW_NONBLOCK = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

// Opens and reads a regular file without following symlinks and without blocking
// on FIFOs/devices, enforcing a strict byte ceiling before and during reads.
export function readRegularFileBounded(filePath, { maxBytes = 2 << 20, encoding = null } = {}) {
  if (!fs.constants.O_NOFOLLOW) {
    try {
      const lst = fs.lstatSync(filePath);
      if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink', code: 'ELOOP' };
    } catch (e) {
      if (e?.code === 'ENOENT') return { ok: false, reason: 'missing', code: 'ENOENT' };
      if (e?.code === 'EACCES' || e?.code === 'EPERM') return { ok: false, reason: 'permission_denied', code: e.code };
      return { ok: false, reason: 'io_error', code: e?.code ?? 'UNKNOWN' };
    }
  }
  let fd;
  try {
    fd = fs.openSync(filePath, OPEN_NOFOLLOW_NONBLOCK);
  } catch (e) {
    if (e?.code === 'ELOOP') return { ok: false, reason: 'symlink', code: 'ELOOP' };
    if (e?.code === 'ENOENT') return { ok: false, reason: 'missing', code: 'ENOENT' };
    if (e?.code === 'EACCES' || e?.code === 'EPERM') return { ok: false, reason: 'permission_denied', code: e.code };
    return { ok: false, reason: 'io_error', code: e?.code ?? 'UNKNOWN' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, reason: st.isFIFO() ? 'fifo' : st.isDirectory() ? 'directory' : 'not_regular_file' };
    }
    if (st.size > maxBytes) return { ok: false, reason: 'too_large', size: st.size };
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(65_536, Math.max(1, maxBytes + 1)));
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { ok: false, reason: 'too_large', size: total };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const buffer = Buffer.concat(chunks, total);
    return encoding
      ? { ok: true, buffer, text: buffer.toString(encoding), size: total, stat: st }
      : { ok: true, buffer, size: total, stat: st };
  } catch (e) {
    if (e?.code === 'EACCES' || e?.code === 'EPERM') return { ok: false, reason: 'permission_denied', code: e.code };
    return { ok: false, reason: 'io_error', code: e?.code ?? 'UNKNOWN' };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

// Verifies targetPath stays inside rootDir and has no symbolic link at any
// intermediate or leaf segment strictly below rootDir (a symlinked rootDir such
// as GSKILLS_HOME -> dotfiles/.gskills is resolved via realpathSync first).
export function assertNoSymlinkSegments(rootDir, targetPath, { makeError } = {}) {
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(targetPath);
  const rel = path.relative(absRoot, absTarget);
  const fail = (info) => {
    if (typeof makeError === 'function') throw makeError(info);
    const err = new Error(info.reason === 'escape' ? 'Path ' + info.target + ' escapes ' + info.root + '.' : 'Refusing symbolic link at ' + info.path + '.');
    err.code = info.reason === 'escape' ? 'ERR_PATH_ESCAPE' : 'ERR_SYMLINK_SEGMENT';
    throw err;
  };
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    fail({ reason: 'escape', root: absRoot, target: absTarget, path: absTarget });
  }
  let walkRoot = absRoot;
  const rootLst = fs.lstatSync(absRoot, { throwIfNoEntry: false });
  if (rootLst?.isSymbolicLink()) {
    try {
      walkRoot = fs.realpathSync(absRoot);
    } catch (e) {
      if (e?.code === 'ENOENT') {
        fail({ reason: 'symlink', root: absRoot, target: absTarget, path: absRoot });
      }
      throw e;
    }
  }
  const segs = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = walkRoot;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      fail({ reason: 'symlink', root: absRoot, target: absTarget, path: cur });
    }
  }
}

function realPathSafe(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

export const CLI_REL_POSIX = path.posix.join('lib', 'install', 'cli.mjs');

export function ownsCommand(paths, wrapper) {
  // With an ignored BUN_INSTALL this is not the folder the user named, so what is already there stays, a broken link too.
  if (paths.bunInstallIgnored) return !fs.lstatSync(wrapper, { throwIfNoEntry: false });
  return runsThisHome(paths, wrapper);
}

export function runsThisHome(paths, wrapper) {
  if (fs.statSync(wrapper, { throwIfNoEntry: false })?.isFIFO()) return false;
  let text;
  try { text = fs.readFileSync(wrapper, 'utf8'); } catch (e) { return e.code === 'ENOENT'; }
  const exec = text.split('\n').find((l) => /^exec\s/.test(l) && l.replaceAll(path.sep, '/').includes(CLI_REL_POSIX));
  if (!exec) return !text.includes(CLI_REL_POSIX);
  const words = [...exec.matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2]));
  const cli = words.find((w) => w.endsWith(path.join('lib', 'install', 'cli.mjs')));
  return Boolean(cli) && realPathSafe(cli) === realPathSafe(path.join(paths.app, 'lib', 'install', 'cli.mjs'));
}

// Whether plain "gskills" in this environment runs this home.
export function plainCommandIsOurs(paths, env) {
  const found = which('gskills', env);
  return Boolean(found) && (!env.GSKILLS_HOME || realPathSafe(env.GSKILLS_HOME) === realPathSafe(paths.gskills))
    && fs.readFileSync(found, 'utf8').replaceAll(path.sep, '/').includes(CLI_REL_POSIX) && runsThisHome(paths, found);
}

// The command for a hint after work on OpenClaw. Plain "gskills" stays unless it is another home's.
export function openclawHintCommand(paths, env, sub) {
  const another = (file) => {
    try { return fs.readFileSync(file, 'utf8').replaceAll(path.sep, '/').includes(CLI_REL_POSIX) && !runsThisHome(paths, file); } catch { return false; }
  };
  if (![which('gskills', env), path.join(paths.bunBin, 'gskills')].some((file) => file && another(file))) return 'gskills ' + sub;
  return homeCommand(paths, env, sub);
}

// The gskills command an OpenClaw install keeps in its own home, or null.
function commandInHome(paths) {
  const own = path.join(paths.gskills, 'bin', 'gskills');
  return isOurCommand(paths, own) ? own : null;
}

function isOurCommand(paths, file) {
  try { return runsThisHome(paths, file) && fs.readFileSync(file, 'utf8').replaceAll(path.sep, '/').includes(CLI_REL_POSIX); } catch { return false; }
}

// How gskills starts Bun. On Windows only a full path always means the null
// device, so the last two name a drive. The same flags are in bin/gskills, install.mjs,
// runner/bin/gskills-eval, the hooks and packages/core.
export const BUN_SAFE_FLAGS = process.platform === 'win32' ? ['--no-env-file', '--config=NUL', '--tsconfig-override=C:\\NUL', '--env-file=C:\\NUL'] : ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', '--env-file=/dev/null'];
export const bunCommand = (bun, script) => [bun, ...BUN_SAFE_FLAGS, script].map(shellQuote).join(' ');

export function homeCommand(paths, env, sub) {
  if (!paths?.gskills) return 'gskills ' + sub;
  const wrapper = path.join(paths.bunBin, 'gskills');
  const resolvedBin = which('gskills', env);
  const plain = fs.existsSync(wrapper) && ownsCommand(paths, wrapper) && Boolean(resolvedBin) && realPathSafe(resolvedBin) === realPathSafe(wrapper);
  if (plain) return 'gskills ' + sub;
  const command = commandInHome(paths) ?? (isOurCommand(paths, wrapper) ? wrapper : null);
  if (command) return shellQuote(command) + ' ' + sub;
  const own = path.join(paths.app, 'lib', 'install', 'cli.mjs');
  return 'GSKILLS_HOME=' + shellQuote(paths.gskills) + ' ' + (fs.existsSync(own) ? bunCommand(which('bun', env) ?? 'bun', own) : 'gskills') + ' ' + sub;
}

export function checkoutInstallCommand(paths, env, sub = '') {
  const suffix = sub ? ' ' + sub : '';
  if (!paths?.gskills || !paths?.home) return 'install.mjs' + suffix;
  const isCustomHome = realPathSafe(paths.gskills) !== realPathSafe(path.join(paths.home, '.gskills'));
  return (isCustomHome ? 'GSKILLS_HOME=' + shellQuote(paths.gskills) + ' ' : '') + 'install.mjs' + suffix;
}

// "gskills status | head": once the reader has gone, the rest of the output is
// dropped. The command itself still finishes, so an install never stops half way.
export function ignoreClosedPipe() {
  for (const out of [process.stdout, process.stderr]) out.on('error', (e) => { if (e.code !== 'EPIPE') throw e; });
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
