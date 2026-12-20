import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gskillsStateRoot } from '../core/resolver.js';
import { GskillsError } from './errors.mjs';
import { ensureResolverBundle, verifyResolverBundle } from './resolver.mjs';
import { readJson, run, sha256, shellQuote, which, writeFileAtomic } from './util.mjs';

export const CATALOG = 'gskills-pi-user';
export const EXTENSION_ID = 'gskills-resolver';
export const FLAG_NAME = 'gskills-resolver';
export const FLAG_CLI = '--gskills-resolver';
export const GBRAIN_EXTENSION_ID = 'gbrain-skill-resolver';
export const TESTED_RANGE = '>=1.5.0 <2.0.0';
export const INSTALL_HELP = 'npm install -g @earendil-works/pi-coding-agent';
export const CLI_TIMEOUT_MS = 10_000;
export const EXTENSION_OWNER_HEADER = '// Managed by gskills install --harness pi; a re-run rewrites this file.';
export const PI_NO_EXTENSIONS_NOTE = 'Note: Pi started with extensions off (pi --no-extensions, or an embedder using noExtensions) loads no extension and receives no suggestions. Set GSKILLS_RESOLVER=off to disable gskills suggestions for a session.';

const SEMVER_RE = /\b(\d+\.\d+\.\d+(?:-[\w.+-]+)?)\b/;
const STATE_PATH_RE = /^\s*const\s+STATE_PATH\s*=\s*("(?:\\.|[^"\\])*")\s*;/m;
const MAX_READ_BYTES = 256 * 1024;

function parseVersion(text) {
  const m = String(text ?? '').match(SEMVER_RE);
  return m ? m[1] : null;
}

export function detectPi(env = process.env, { runFn = run } = {}) {
  const bin = which('pi', env);
  if (!bin) return { status: 'missing', version: null, bin: null };
  const r = runFn(bin, ['--version'], { env, timeout: CLI_TIMEOUT_MS });
  if (r.status !== 0) return { status: 'missing', version: null, bin };
  const version = parseVersion((r.stdout || '') + '\n' + (r.stderr || '')) ?? '0.0.0';
  return { status: 'ok', version, bin };
}

export function piVersion(env = process.env, opts = {}) {
  const det = detectPi(env, opts);
  return det.status === 'ok' ? det.version : null;
}

export function piExtensionDir(paths) {
  return path.join(paths.piExtensionsDir, EXTENSION_ID);
}

export function piExtensionIndexPath(paths) {
  return path.join(piExtensionDir(paths), 'index.js');
}

export function gbrainPiExtensionIndexPath(paths) {
  return path.join(paths.piExtensionsDir, GBRAIN_EXTENSION_ID, 'index.js');
}

function readBoundedRegularText(filePath, cap = MAX_READ_BYTES) {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size > cap) return null;
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

export function parseGbrainStatePathFromExtension(extFilePath) {
  const text = readBoundedRegularText(extFilePath);
  if (!text) return null;
  const m = text.match(STATE_PATH_RE);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]);
    return typeof parsed === 'string' && parsed.trim() ? parsed.trim() : null;
  } catch {
    return null;
  }
}

export function detectGbrainPiCoexistence(paths) {
  const extFile = gbrainPiExtensionIndexPath(paths);
  const extSt = fs.lstatSync(extFile, { throwIfNoEntry: false });
  if (!extSt || extSt.isSymbolicLink() || !extSt.isFile()) {
    return { status: 'none', extension_file: extFile, state_path: null, mode: null };
  }
  const parsedStatePath = parseGbrainStatePathFromExtension(extFile);
  const statePath = parsedStatePath ?? path.join(paths.gbrainDir, 'pi-skill-resolver.json');
  const rawState = readBoundedRegularText(statePath);
  if (!rawState) {
    return { status: 'gbrain-pi-inactive', extension_file: extFile, state_path: statePath, mode: null };
  }
  try {
    const doc = JSON.parse(rawState);
    if (doc && typeof doc === 'object' && doc.mode === 'live') {
      return { status: 'gbrain-pi-present', extension_file: extFile, state_path: statePath, mode: 'live' };
    }
    return { status: 'gbrain-pi-inactive', extension_file: extFile, state_path: statePath, mode: typeof doc?.mode === 'string' ? doc.mode : null };
  } catch {
    return { status: 'gbrain-pi-inactive', extension_file: extFile, state_path: statePath, mode: null };
  }
}

function assertNoSymlinkSegments(paths) {
  const checks = [
    [paths.piAgentDir, 'Pi agent directory'],
    [paths.piExtensionsDir, 'Pi extensions directory'],
    [piExtensionDir(paths), 'Pi extension directory'],
  ];
  for (const [p, label] of checks) {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new GskillsError(
        'GSKILLS_PLUGIN_CONFLICT',
        label + ' at ' + p + ' is a symbolic link or non-directory; refusing to write Pi extension there.',
        {
          side: 'none',
          fix: 'Move it aside and re-run: mv ' + shellQuote(p) + ' ' + shellQuote(p + '.bak') + ' && install.mjs --harness pi',
          context: { path: p },
        },
      );
    }
  }
  const indexFile = piExtensionIndexPath(paths);
  const idxSt = fs.lstatSync(indexFile, { throwIfNoEntry: false });
  if (idxSt && (idxSt.isSymbolicLink() || !idxSt.isFile())) {
    throw new GskillsError(
      'GSKILLS_PLUGIN_CONFLICT',
      'Pi extension file ' + indexFile + ' is a symbolic link or non-regular file; refusing to overwrite it.',
      {
        side: 'none',
        fix: 'Move it aside and re-run: mv ' + shellQuote(piExtensionDir(paths)) + ' ' + shellQuote(piExtensionDir(paths) + '.bak') + ' && install.mjs --harness pi',
        context: { extension_dir: piExtensionDir(paths), path: indexFile },
      },
    );
  }
}

export function assertSafePiExtensionTarget(paths, priorRecord = null) {
  assertNoSymlinkSegments(paths);
  const extDir = piExtensionDir(paths);
  const extSt = fs.lstatSync(extDir, { throwIfNoEntry: false });
  if (!extSt) return;
  const entries = fs.readdirSync(extDir);
  if (entries.length === 0) return;

  const indexFile = piExtensionIndexPath(paths);
  const indexText = readBoundedRegularText(indexFile);
  const expectedHomeLine = 'const GSKILLS_HOME = ' + JSON.stringify(path.resolve(paths.gskills)) + ';';
  const hasOwnedHeader = Boolean(indexText && indexText.startsWith(EXTENSION_OWNER_HEADER) && indexText.includes(expectedHomeLine));
  const priorDigest = priorRecord?.extension_digests?.['index.js'] ?? null;
  const matchesPriorDigest = Boolean(indexText !== null && priorDigest && sha256(Buffer.from(indexText, 'utf8')) === priorDigest);
  const allowedEntries = new Set(Array.isArray(priorRecord?.managed_files) && priorRecord.managed_files.length ? priorRecord.managed_files : ['index.js']);
  const foreignEntries = entries.filter((name) => !allowedEntries.has(name));

  if ((!hasOwnedHeader && !matchesPriorDigest) || foreignEntries.length > 0) {
    throw new GskillsError(
      'GSKILLS_PLUGIN_CONFLICT',
      'Refusing to overwrite foreign Pi extension directory at ' + extDir + (foreignEntries.length ? ' (unexpected file(s): ' + foreignEntries.join(', ') + ')' : '') + '.',
      {
        side: 'none',
        fix: 'Move it aside and re-run: mv ' + shellQuote(extDir) + ' ' + shellQuote(extDir + '.bak') + ' && install.mjs --harness pi',
        context: { extension_dir: extDir, foreign_entries: foreignEntries },
      },
    );
  }
}

export function renderPiExtensionJs({
  gskillsHome,
  resolverStateRoot = gskillsHome,
  gskillsVersion = '0.0.0',
  bundleDir,
  catalog = CATALOG,
  skillsDir,
  agentDir,
  gbrainExtFile,
  fallbackGbrainStatePath,
}) {
  const absHome = path.resolve(gskillsHome);
  const absResolverRoot = path.resolve(resolverStateRoot || gskillsHome);
  const absBundle = path.resolve(bundleDir);
  const absSkills = path.resolve(skillsDir);
  const absAgent = path.resolve(agentDir);
  const absGbrainExt = path.resolve(gbrainExtFile);
  const absFallbackState = path.resolve(fallbackGbrainStatePath);

  return [
    EXTENSION_OWNER_HEADER,
    '// Direct in-process @gskills/core v4 resolver for Pi (no worker thread, offline: true, router: false).',
    "import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';",
    "import { basename, isAbsolute, join, relative, resolve } from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    '',
    'const GSKILLS_HOME = ' + JSON.stringify(absHome) + ';',
    'const RESOLVER_STATE_ROOT = ' + JSON.stringify(absResolverRoot) + ';',
    'const GSKILLS_VERSION = ' + JSON.stringify(String(gskillsVersion || '0.0.0')) + ';',
    'const BUNDLE_DIR = ' + JSON.stringify(absBundle) + ';',
    'const CATALOG = ' + JSON.stringify(catalog) + ';',
    'const SKILLS_DIR = ' + JSON.stringify(absSkills) + ';',
    'const AGENT_DIR = ' + JSON.stringify(absAgent) + ';',
    'const LOG_DIR = join(RESOLVER_STATE_ROOT, "skill-index", "logs");',
    'const GBRAIN_EXT_FILE = ' + JSON.stringify(absGbrainExt) + ';',
    'const FALLBACK_GBRAIN_STATE_PATH = ' + JSON.stringify(absFallbackState) + ';',
    'const FLAG_NAME = ' + JSON.stringify(FLAG_NAME) + ';',
    'const MESSAGE_TYPE = "gskills-suggestions";',
    'const DAILY_LOG_CAP_BYTES = 512 * 1024;',
    'const DAILY_LOG_KEEP_DAYS = 7;',
    'const STATE_PATH_RE = ' + STATE_PATH_RE.toString() + ';',
    'const MAX_READ_BYTES = 256 * 1024;',
    '',
    'let bundlePromise = null;',
    'let catalogHandle = null;',
    'let gbrainCache = { extMtime: -1, statePath: null, stateMtime: -1, live: false };',
    'const resetNext = new Set();',
    'const sessionSeen = new Set();',
    '',
    'function utcDay(ms) {',
    '  return new Date(ms).toISOString().slice(0, 10);',
    '}',
    '',
    'function appendDailyLog(entry, nowMs = Date.now()) {',
    '  try {',
    '    const dirSt = lstatSync(LOG_DIR, { throwIfNoEntry: false });',
    '    if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) return;',
    '    if (!dirSt) mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });',
    '    const file = join(LOG_DIR, "pi-" + utcDay(nowMs) + ".jsonl");',
    '    const fileSt = lstatSync(file, { throwIfNoEntry: false });',
    '    if (fileSt && (fileSt.isSymbolicLink() || !fileSt.isFile())) return;',
    '    if (fileSt && fileSt.size >= DAILY_LOG_CAP_BYTES) return;',
    '    if (!fileSt) {',
    '      const oldest = utcDay(nowMs - (DAILY_LOG_KEEP_DAYS - 1) * 86_400_000);',
    '      let names = [];',
    '      try { names = readdirSync(LOG_DIR); } catch {}',
    '      for (const n of names) {',
    '        if (!n.startsWith("pi-") || !n.endsWith(".jsonl")) continue;',
    '        const d = n.slice(3, -6);',
    '        if (/^' + '\\d{4}-\\d{2}-\\d{2}$/.test(d) && d < oldest) {',
    '          try { unlinkSync(join(LOG_DIR, n)); } catch {}',
    '        }',
    '      }',
    '    }',
    '    const row = JSON.stringify({ ts: new Date(nowMs).toISOString(), harness: "pi", ...entry }) + ' + JSON.stringify('\n') + ';',
    '    appendFileSync(file, row, { mode: 0o600 });',
    '  } catch {',
    '    // Logging must never fail a Pi turn.',
    '  }',
    '}',
    '',
    'function readBoundedText(filePath) {',
    '  try {',
    '    const st = lstatSync(filePath, { throwIfNoEntry: false });',
    '    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_READ_BYTES) return null;',
    '    return readFileSync(filePath, "utf8");',
    '  } catch {',
    '    return null;',
    '  }',
    '}',
    '',
    'function checkGbrainPiLive() {',
    '  let extSt;',
    '  try { extSt = lstatSync(GBRAIN_EXT_FILE); } catch {',
    '    gbrainCache = { extMtime: -1, statePath: null, stateMtime: -1, live: false };',
    '    return { live: false, statePath: null };',
    '  }',
    '  if (extSt.isSymbolicLink() || !extSt.isFile()) {',
    '    gbrainCache = { extMtime: -1, statePath: null, stateMtime: -1, live: false };',
    '    return { live: false, statePath: null };',
    '  }',
    '  if (extSt.mtimeMs !== gbrainCache.extMtime) {',
    '    const text = readBoundedText(GBRAIN_EXT_FILE);',
    '    let parsedPath = FALLBACK_GBRAIN_STATE_PATH;',
    '    if (text) {',
    '      const m = text.match(STATE_PATH_RE);',
    '      if (m) {',
    '        try {',
    '          const p = JSON.parse(m[1]);',
    '          if (typeof p === "string" && p.trim()) parsedPath = p.trim();',
    '        } catch {}',
    '      }',
    '    }',
    '    gbrainCache = { extMtime: extSt.mtimeMs, statePath: parsedPath, stateMtime: -1, live: false };',
    '  }',
    '  const statePath = gbrainCache.statePath;',
    '  if (!statePath) return { live: false, statePath: null };',
    '  let stateSt;',
    '  try { stateSt = statSync(statePath); } catch {',
    '    gbrainCache.stateMtime = -1;',
    '    gbrainCache.live = false;',
    '    return { live: false, statePath };',
    '  }',
    '  if (stateSt.mtimeMs !== gbrainCache.stateMtime) {',
    '    gbrainCache.stateMtime = stateSt.mtimeMs;',
    '    const raw = readBoundedText(statePath);',
    '    let live = false;',
    '    if (raw) {',
    '      try {',
    '        const doc = JSON.parse(raw);',
    '        live = Boolean(doc && typeof doc === "object" && doc.mode === "live");',
    '      } catch {}',
    '    }',
    '    gbrainCache.live = live;',
    '  }',
    '  return { live: gbrainCache.live, statePath };',
    '}',
    '',
    'function loadBundle() {',
    '  if (!bundlePromise) {',
    '    const resolverUrl = pathToFileURL(join(BUNDLE_DIR, "resolver.js")).href;',
    '    const hooksUrl = pathToFileURL(join(BUNDLE_DIR, "hooks.js")).href;',
    '    bundlePromise = Promise.all([import(resolverUrl), import(hooksUrl)]).then(([resolver, hooks]) => ({ resolver, hooks })).catch((err) => {',
    '      bundlePromise = null;',
    '      throw err;',
    '    });',
    '  }',
    '  return bundlePromise;',
    '}',
    '',
    'function readHiddenSkills() {',
    '  try {',
    '    const raw = readBoundedText(join(GSKILLS_HOME, "state.json"));',
    '    const st = raw ? JSON.parse(raw) : null;',
    '    if (Array.isArray(st?.disabled_skills) && st.disabled_skills.length) return st.disabled_skills;',
    '  } catch {}',
    '  return undefined;',
    '}',
    '',
    'function buildRuntime() {',
    '  const hiddenSkills = readHiddenSkills();',
    '  return {',
    '    hostId: "gskills",',
    '    hostVersion: GSKILLS_VERSION,',
    '    pathRouted: true,',
    '    ...(hiddenSkills ? { hiddenSkills } : {}),',
    '    rebuildCommandPrefix: ["gskills"],',
    '    allowedRebuildPrefixes: ["gskills"],',
    '    paths: {',
    '      stateRoot: RESOLVER_STATE_ROOT,',
    '      configFile: join(RESOLVER_STATE_ROOT, "config.json"),',
    '      claudeUserSettings: "",',
    '      claudeManagedSettings: [],',
    '      claudeUserSkillsDir: "",',
    '      codexHooksFile: "",',
    '      codexConfigFile: "",',
    '      piExtensionsDir: join(AGENT_DIR, "extensions"),',
    '      piSkillsDir: join(AGENT_DIR, "skills"),',
    '    },',
    '  };',
    '}',
    '',
    'async function ensureHandle() {',
    '  const { resolver } = await loadBundle();',
    '  if (!catalogHandle) {',
    '    catalogHandle = resolver.openCatalog([CATALOG], {',
    '      runtime: buildRuntime(),',
    '      failOpen: true,',
    '      offline: true,',
    '      router: false,',
    '      pathRouted: true,',
    '    });',
    '  }',
    '  return catalogHandle;',
    '}',
    '',
    'function sessionKeyOf(ctx) {',
    '  try {',
    '    const id = ctx?.sessionManager?.getSessionId?.() ?? ctx?.sessionId;',
    '    if (typeof id === "string" && id.trim()) return id.trim();',
    '  } catch {}',
    '  return "pi-default";',
    '}',
    '',
    'function isCandidateSkillRead(rawPath, cwd) {',
    '  if (typeof rawPath !== "string" || !rawPath.trim()) return false;',
    '  const trimmed = rawPath.trim();',
    '  const resolved = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd || process.cwd(), trimmed);',
    '  if (basename(resolved).toLowerCase() === "skill.md") return true;',
    '  const rel = relative(SKILLS_DIR, resolved);',
    '  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));',
    '}',
    '',
    'async function handleBeforeAgentStart(event, ctx) {',
    '  if (process.env.GSKILLS_RESOLVER === "off") return undefined;',
    '  if (!event || event.messageType === "custom") return undefined;',
    '  const prompt = typeof event.prompt === "string" ? event.prompt.trim() : "";',
    '  if (!prompt) return undefined;',
    '  const gbrain = checkGbrainPiLive();',
    '  if (gbrain.live) {',
    '    appendDailyLog({ outcome: "skipped_gbrain_active", reason: "gbrain-pi-present", gbrain_state_path: gbrain.statePath });',
    '    return undefined;',
    '  }',
    '  const sessionId = sessionKeyOf(ctx);',
    '  const reset = resetNext.delete(sessionId);',
    '  try {',
    '    const { resolver } = await loadBundle();',
    '    const handle = await ensureHandle();',
    '    const callerScope = resolver.resolveCallerScopeForWorkspace(RESOLVER_STATE_ROOT, typeof ctx?.cwd === "string" ? ctx.cwd : "", { env: process.env, hostMediated: false }).scope;',
    '    const appEnv = typeof resolver.pickApplicabilityEnv === "function" ? resolver.pickApplicabilityEnv(process.env) : undefined;',
    '    const res = await handle.resolve(',
    '      { message: prompt, session_id: sessionId, harness: "pi", ...(reset ? { reset_session: true } : {}) },',
    '      { offline: true, router: false, pathRouted: true, failOpen: true, callerScope, ...(appEnv ? { env: appEnv } : {}) },',
    '    );',
    '    if (res?.output?.error) {',
    '      if (reset) resetNext.add(sessionId);',
    '      appendDailyLog({ outcome: "error", error_code: res.output.error.code || "skill_resolve_error", error: res.output.error.message || "resolve failed" });',
    '      return undefined;',
    '    }',
    '    const block = typeof res?.output?.block === "string" ? res.output.block : "";',
    '    const names = Array.isArray(res?.output?.suggestions) ? res.output.suggestions.map((s) => s.id) : [];',
    '    await res?.commit?.();',
    '    appendDailyLog({',
    '      outcome: block ? "suggested" : (res?.output?.no_skill_reason || "no_match"),',
    '      suggested: names,',
    '    });',
    '    if (!block) return undefined;',
    '    return {',
    '      message: {',
    '        customType: MESSAGE_TYPE,',
    '        content: block,',
    '        display: false,',
    '      },',
    '    };',
    '  } catch (err) {',
    '    if (reset) resetNext.add(sessionId);',
    '    appendDailyLog({ outcome: "error", error_code: err?.code || "pi_extension_error", error: String(err?.message || err) });',
    '    return undefined;',
    '  }',
    '}',
    '',
    'async function handleToolResult(event, ctx) {',
    '  try {',
    '    if (!event || event.isError) return;',
    '    if (String(event.toolName || "").toLowerCase() !== "read") return;',
    '    const input = event.input && typeof event.input === "object" ? event.input : {};',
    '    const rawPath = input.path || input.file_path || input.absolute_path;',
    '    const cwd = typeof ctx?.cwd === "string" && ctx.cwd.trim() ? ctx.cwd.trim() : process.cwd();',
    '    if (!isCandidateSkillRead(rawPath, cwd)) return;',
    '    const { hooks } = await loadBundle();',
    '    const sessionId = sessionKeyOf(ctx);',
    '    const hiddenSkills = readHiddenSkills();',
    '    await hooks.recordPathSkillActivation(',
    '      RESOLVER_STATE_ROOT,',
    '      "pi",',
    '      [CATALOG],',
    '      { toolName: "read", filePath: String(rawPath), cwd, isError: false, sessionId },',
    '      { sessionSeen, ...(hiddenSkills ? { hiddenIds: new Set(hiddenSkills) } : {}) },',
    '    );',
    '  } catch (err) {',
    '    appendDailyLog({ outcome: "error", error_code: err?.code || "pi_tool_result_error", error: String(err?.message || err) });',
    '  }',
    '}',
    '',
    'export default function gskillsResolver(pi) {',
    '  pi.registerFlag(FLAG_NAME, {',
    '    description: "gskills offline skill resolver is loaded (managed by gskills install --harness pi)",',
    '    type: "boolean",',
    '    default: false,',
    '  });',
    '  pi.on("before_agent_start", async (event, ctx) => handleBeforeAgentStart(event, ctx));',
    '  pi.on("tool_result", async (event, ctx) => handleToolResult(event, ctx));',
    '  pi.on("session_compact", (_event, ctx) => {',
    '    try {',
    '      const sid = sessionKeyOf(ctx);',
    '      resetNext.add(sid);',
    '      const prefix = sid + ' + JSON.stringify('\0') + ';',
    '      for (const k of [...sessionSeen]) {',
    '        if (k.startsWith(prefix)) sessionSeen.delete(k);',
    '      }',
    '    } catch {}',
    '  });',
    '  pi.on("session_shutdown", () => {',
    '    try { catalogHandle?.close?.(); } catch {}',
    '    catalogHandle = null;',
    '  });',
    '}',
    '',
    'export async function selfTest(message = "make a QR code") {',
    '  try {',
    '    const { resolver } = await loadBundle();',
    '    const handle = resolver.openCatalog([CATALOG], {',
    '      runtime: buildRuntime(),',
    '      failOpen: false,',
    '      offline: true,',
    '      router: false,',
    '      pathRouted: true,',
    '    });',
    '    try {',
    '      const res = await handle.resolve(',
    '        { message, harness: "pi", shadow: true },',
    '        { offline: true, router: false, pathRouted: true, failOpen: false },',
    '      );',
    '      const out = res.shadowOutput || res.output;',
    '      const suggested = Array.isArray(out?.suggestions) ? out.suggestions.map((s) => s.id) : [];',
    '      return { ok: true, suggested, block: out?.block || "" };',
    '    } finally {',
    '      handle.close();',
    '    }',
    '  } catch (err) {',
    '    return { ok: false, error: String(err?.message || err), code: err?.code || "pi_selftest_error" };',
    '  }',
    '}',
    '',
  ].join('\n');
}

export function verifyPiFlagHelp(env = process.env, { piBin = null, timeoutMs = CLI_TIMEOUT_MS, runFn = run } = {}) {
  const bin = piBin ?? which('pi', env);
  if (!bin) return { checked: false, ok: true, piBin: null, output: '', timedOut: false };
  const r = runFn(bin, ['--help'], { env, timeout: timeoutMs });
  const combined = (r.stdout || '') + '\n' + (r.stderr || '');
  const timedOut = Boolean(r.error && r.error.code === 'ETIMEDOUT');
  const ok = r.status === 0 && combined.includes(FLAG_CLI);
  return { checked: true, ok, piBin: bin, output: combined, timedOut, status: r.status };
}

export async function runPiExtensionSelfTest(extensionIndexPath, message = 'make a QR code') {
  try {
    const url = pathToFileURL(path.resolve(extensionIndexPath)).href + '?t=' + Date.now();
    const mod = await import(url);
    if (typeof mod?.selfTest !== 'function') {
      return { ok: false, code: 'pi_selftest_missing', error: 'Extension does not export selfTest().' };
    }
    return await mod.selfTest(message);
  } catch (err) {
    return { ok: false, code: err?.code ?? 'pi_selftest_import_error', error: String(err?.message ?? err) };
  }
}

export function installPi(
  paths,
  {
    version = '0.0.0',
    gskillsVersion = '0.0.0',
    coreDir = path.join(paths.app, 'lib', 'core'),
    priorRecord = null,
    journal = null,
    dryRun = false,
    configPlan = false,
    env = process.env,
    log = () => {},
    runFn = run,
  } = {},
) {
  assertSafePiExtensionTarget(paths, priorRecord);
  const extDir = piExtensionDir(paths);
  const extIndex = piExtensionIndexPath(paths);
  const coex = detectGbrainPiCoexistence(paths);

  if (dryRun || configPlan) {
    const plan = {
      harness: 'pi',
      mode: 'resolver-only',
      catalog: CATALOG,
      agent_dir: paths.piAgentDir,
      extension_dir: extDir,
      extension_file: extIndex,
      gbrain_coexistence: coex.status,
      ...(coex.state_path ? { gbrain_state_path: coex.state_path } : {}),
    };
    if (coex.status === 'gbrain-pi-present') {
      log('Note: GBrain Pi skill resolver is active (' + coex.state_path + '); gskills-resolver will yield while GBrain is live (gbrain_coexistence: gbrain-pi-present).');
    }
    return {
      record: {
        version,
        resolver_only: true,
        catalog: CATALOG,
        agent_dir: paths.piAgentDir,
        extension_dir: extDir,
        managed_files: ['index.js'],
        gbrain_coexistence: coex.status,
        ...(coex.state_path ? { gbrain_state_path: coex.state_path } : {}),
      },
      coexistence: coex,
      flagCheck: { checked: false, ok: true },
      notes: [PI_NO_EXTENSIONS_NOTE],
      plan,
    };
  }

  const bundle = ensureResolverBundle(paths, { coreDir });
  const resolverStateRoot = gskillsStateRoot(env, paths.home);
  const code = renderPiExtensionJs({
    gskillsHome: paths.gskills,
    resolverStateRoot,
    gskillsVersion,
    bundleDir: bundle.dir,
    catalog: CATALOG,
    skillsDir: paths.skills,
    agentDir: paths.piAgentDir,
    gbrainExtFile: gbrainPiExtensionIndexPath(paths),
    fallbackGbrainStatePath: path.join(paths.gbrainDir, 'pi-skill-resolver.json'),
  });
  const codeDigest = sha256(Buffer.from(code, 'utf8'));
  const beforeRaw = fs.existsSync(extIndex) ? fs.readFileSync(extIndex, 'utf8') : null;

  const opId = journal?.recordOp({
    id: 'pi_extension:pi',
    kind: 'pi_extension',
    harness: 'pi',
    target: extIndex,
    before: beforeRaw,
    meta: { extension_dir: extDir, bundle_sha256: bundle.sha256 },
  });

  fs.mkdirSync(extDir, { recursive: true, mode: 0o755 });
  writeFileAtomic(extIndex, code, 0o644);
  if (opId) {
    journal.commitOp(opId, {
      applied: 'pi-extension',
      digest: codeDigest,
      meta: { extension_dir: extDir, bundle_sha256: bundle.sha256 },
    });
  }

  const flagCheck = verifyPiFlagHelp(env, { runFn });
  if (flagCheck.checked && !flagCheck.ok) {
    const detail = flagCheck.timedOut
      ? 'timed out after ' + CLI_TIMEOUT_MS + 'ms'
      : (flagCheck.output.trim().split('\n').pop() || 'exit ' + flagCheck.status);
    throw new GskillsError(
      'GSKILLS_PLUGIN_INSTALL_FAILED',
      'Staged Pi extension at ' + extIndex + ', but "' + flagCheck.piBin + ' --help" did not list ' + FLAG_CLI + ' (' + detail + ').',
      {
        side: 'partial',
        fix: 'Verify PI_CODING_AGENT_DIR matches Pi (' + paths.piAgentDir + ') and run install.mjs --resume or install.mjs --rollback.',
        context: { extension_dir: extDir, agent_dir: paths.piAgentDir, pi_bin: flagCheck.piBin, timed_out: flagCheck.timedOut },
      },
    );
  }

  const notes = [PI_NO_EXTENSIONS_NOTE];
  if (coex.status === 'gbrain-pi-present') {
    notes.push('GBrain Pi resolver is live (' + coex.state_path + '); gskills-resolver will yield until GBrain Pi skill loading is turned off (gbrain_coexistence: gbrain-pi-present).');
  }

  const prevBundle = priorRecord?.bundle_sha256 && priorRecord.bundle_sha256 !== bundle.sha256 ? priorRecord.bundle_sha256 : null;
  return {
    record: {
      version,
      resolver_only: true,
      catalog: CATALOG,
      agent_dir: paths.piAgentDir,
      extension_dir: extDir,
      bundle_sha256: bundle.sha256,
      ...(prevBundle ? { previous_bundle_sha256: prevBundle } : {}),
      managed_files: ['index.js'],
      extension_digests: { 'index.js': codeDigest },
      gbrain_coexistence: coex.status,
      ...(coex.state_path ? { gbrain_state_path: coex.state_path } : {}),
    },
    coexistence: coex,
    flagCheck,
    notes,
  };
}

export function inspectPiHealth(paths, rec = null) {
  const extDir = rec?.extension_dir ?? piExtensionDir(paths);
  const extIndex = path.join(extDir, 'index.js');
  const idxSt = fs.lstatSync(extIndex, { throwIfNoEntry: false });
  const recordedDigest = rec?.extension_digests?.['index.js'] ?? null;
  let extensionPresent = Boolean(idxSt && !idxSt.isSymbolicLink() && idxSt.isFile());
  if (extensionPresent && recordedDigest) {
    try {
      extensionPresent = sha256(fs.readFileSync(extIndex)) === recordedDigest;
    } catch {
      extensionPresent = false;
    }
  }
  const bundleSha = rec?.bundle_sha256 ?? null;
  const bundlePresent = Boolean(!bundleSha || verifyResolverBundle(paths, bundleSha, { requiredEntries: ['resolver.js', 'hooks.js', 'inproc-worker.js', 'inproc-entry.js'] }));
  const agentDir = rec?.agent_dir ?? paths.piAgentDir;
  const extParent = rec?.extension_dir ? path.dirname(rec.extension_dir) : (rec?.agent_dir ? path.join(rec.agent_dir, 'extensions') : paths.piExtensionsDir);
  const coex = detectGbrainPiCoexistence({ ...paths, piAgentDir: agentDir, piExtensionsDir: extParent });
  return {
    agent_dir: agentDir,
    extension_dir: extDir,
    extension_present: extensionPresent,
    bundle_sha256: bundleSha,
    bundle_present: bundlePresent,
    gbrain_coexistence: coex.status,
    ...(coex.state_path ? { gbrain_state_path: coex.state_path } : {}),
  };
}

export function formatPiConfigPlan(plan) {
  const lines = [
    'Pi (--harness pi, resolver-only):',
    '  agent dir: ' + plan.agent_dir,
    '  extension: ' + plan.extension_file,
    '  catalog:   ' + plan.catalog + ' (isolated under GSKILLS_HOME)',
    '  gbrain:    ' + plan.gbrain_coexistence + (plan.gbrain_state_path ? ' (' + plan.gbrain_state_path + ')' : ''),
  ];
  return lines;
}

export function proofCommand() {
  return 'gskills skills resolve --text ' + shellQuote('make a QR code') + ' --harness pi --catalog ' + CATALOG;
}
