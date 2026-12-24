import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SKILL_EXIT_UNAVAILABLE = 4;

const RELINK_TEMPLATE = 'gbrain connect "https://<BRAIN_HOST>/mcp" --harness "<GBRAIN_HARNESS_ID>" --credentials-file "<HANDOFF_FILE>" --root "<GBRAIN_ROOT>" --install';

export function redactSecretText(input) {
  let s = String(input ?? '');
  s = s.replace(/((?:https?|wss?|postgres(?:ql)?|redis|rediss|amqps?|mongodb(?:\+srv)?):\/\/)([^\s/?#]+)@/gi, '$1[REDACTED]@');
  s = s.replace(/([?&](?:token|access_token|refresh_token|id_token|client_secret|secret|api_key|key|password|auth|code)=)[^&\s"'\)]+/gi, '$1[REDACTED]');
  s = s.replace(/\b(Bearer|Basic|Token)\s+(?!(?:authentication|unauthorized|forbidden|expired|revoked|missing|invalid(?:_token|_grant)?|token_expired|failed|error|required|denied|refused|verification)\b)[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  s = s.replace(/(["']?(?:authorization|x-api-key|client_secret|access_token|refresh_token|id_token|api_key|password|token|secret|[a-z0-9_]+_(?:token|secret))["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic|Token)\s+)?)[^\s"',;\}]+/gi, '$1[REDACTED]');
  s = s.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]');
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat|sk|pk|rk|xoxb|xoxp|xoxa|xoxr|xapp|glpat|npm|pypi)[_-][A-Za-z0-9_-]{12,}\b/g, '[REDACTED]');
  return s;
}

export function sanitizeLauncherValue(raw) {
  const cleaned = redactSecretText(String(raw ?? '')).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return cleaned.length > 200 ? cleaned.slice(0, 197) + '...' : cleaned;
}

export function isExecutableFile(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readJsonSafe(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const doc = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return doc && typeof doc === 'object' ? doc : null;
  } catch {
    return null;
  }
}

export function readHarnessConnection(gbrainRoot) {
  if (typeof gbrainRoot !== 'string' || !gbrainRoot.trim()) return null;
  return readJsonSafe(path.join(gbrainRoot, '.gbrain', 'harness-connection.json'));
}

export function deriveGbrainRootFromBin(binPath) {
  if (typeof binPath !== 'string' || !binPath.trim()) return null;
  const candidates = [];
  const abs = path.resolve(binPath);
  candidates.push(abs);
  try {
    const real = fs.realpathSync(abs);
    if (real !== abs) candidates.push(real);
  } catch {}
  for (const cand of candidates) {
    const parent = path.dirname(cand);
    if (path.basename(parent) !== 'bin') continue;
    const root = path.dirname(parent);
    if (
      fs.existsSync(path.join(root, '.gbrain', 'harness-connection.json')) ||
      fs.existsSync(path.join(root, '.gbrain', 'config.json'))
    ) {
      return root;
    }
  }
  return null;
}

export function computeRemoteConnectionId({ mcpUrl, clientId } = {}) {
  const url = typeof mcpUrl === 'string' ? mcpUrl.trim() : '';
  const client = typeof clientId === 'string' ? clientId.trim() : '';
  if (!url || !client) return null;
  return createHash('sha256').update(url + '|' + client).digest('hex');
}

export function readGskillsState(env = process.env) {
  const home = env.HOME || os.homedir();
  const gskillsHome = env.GSKILLS_HOME || path.join(home, '.gskills');
  return readJsonSafe(path.join(gskillsHome, 'state.json'));
}

function connectionIdFromRoot(root) {
  const conn = root ? readHarnessConnection(root) : null;
  if (!conn) return null;
  return computeRemoteConnectionId({
    mcpUrl: conn.mcp_url ?? conn.url ?? conn.endpoint,
    clientId: conn.client_id ?? conn.principal ?? conn.agent ?? conn.subject,
  });
}

function samePath(a, b) {
  if (!a || !b) return false;
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  if (pa === pb) return true;
  try {
    return fs.realpathSync(pa) === fs.realpathSync(pb);
  } catch {
    return false;
  }
}

function persistedOrRotatedId(st, root) {
  const diskId = root ? connectionIdFromRoot(root) : null;
  const persisted = typeof st?.remote_connection_id === 'string' && st.remote_connection_id.trim()
    ? st.remote_connection_id.trim()
    : null;
  if (persisted) {
    const hasReceiptField = Boolean(st && Object.hasOwn(st, 'remote_receipt_id'));
    const expectedReceipt = hasReceiptField ? (st.remote_receipt_id ?? null) : persisted;
    if (diskId && diskId !== expectedReceipt) return diskId;
    return persisted;
  }
  return diskId;
}

export function connectionIdFromState(state = null, env = process.env) {
  const st = state ?? readGskillsState(env);
  const envBin = typeof env?.GBRAIN_BIN === 'string' && env.GBRAIN_BIN.trim() ? path.resolve(env.GBRAIN_BIN.trim()) : null;
  const envRoot = typeof env?.GBRAIN_ROOT === 'string' && env.GBRAIN_ROOT.trim() ? path.resolve(env.GBRAIN_ROOT.trim()) : null;
  const stateBin = typeof st?.gbrain_bin === 'string' && st.gbrain_bin.trim() ? path.resolve(st.gbrain_bin.trim()) : null;
  const stateRoot = typeof st?.gbrain_root === 'string' && st.gbrain_root.trim()
    ? path.resolve(st.gbrain_root.trim())
    : (stateBin ? deriveGbrainRootFromBin(stateBin) : null);

  // Precedence mirrors resolveGbrainBin(): GBRAIN_BIN -> remote state.json -> GBRAIN_ROOT -> PATH / bunBin
  if (envBin) {
    const activeRoot = envRoot || deriveGbrainRootFromBin(envBin);
    const binMatches = stateBin
      ? samePath(envBin, stateBin)
      : (stateRoot ? samePath(envBin, path.join(stateRoot, 'bin', 'gbrain')) : false);
    const rootExplicitlyDifferent = Boolean(envRoot && (!stateRoot || !samePath(envRoot, stateRoot)));
    const rootMatchesBound = Boolean(stateRoot && activeRoot && samePath(activeRoot, stateRoot));
    if (rootExplicitlyDifferent) return connectionIdFromRoot(envRoot);
    if (binMatches || rootMatchesBound) return persistedOrRotatedId(st, activeRoot || stateRoot);
    return activeRoot ? connectionIdFromRoot(activeRoot) : null;
  }

  if (st?.install_profile === 'remote' || (typeof st?.remote_connection_id === 'string' && st.remote_connection_id.trim())) {
    return persistedOrRotatedId(st, stateRoot);
  }

  if (envRoot) return connectionIdFromRoot(envRoot);

  const fallback = resolveGbrainBin({ state: st, env });
  return fallback.ok && fallback.gbrainRoot ? connectionIdFromRoot(fallback.gbrainRoot) : null;
}

export function cursorKeyForConnection(baseKey, state = null, env = process.env) {
  const id = connectionIdFromState(state, env);
  if (!id) return baseKey;
  const suffix = id.slice(0, 16);
  const ext = path.extname(baseKey);
  if (!ext) return baseKey + '.' + suffix;
  return baseKey.slice(0, -ext.length) + '.' + suffix + ext;
}

function whichGbrain(env = process.env) {
  const raw = env.PATH || '';
  for (const dir of raw.split(path.delimiter)) {
    if (!dir) continue;
    const p = path.resolve(dir, 'gbrain');
    if (isExecutableFile(p)) return p;
  }
  return null;
}

function defaultBunBin(env = process.env) {
  const home = env.HOME || os.homedir();
  // A relative BUN_INSTALL names a different folder in every directory, so it counts as not set.
  return path.isAbsolute(env.BUN_INSTALL ?? '') ? path.join(env.BUN_INSTALL, 'bin') : path.join(home, '.bun', 'bin');
}

function relinkFix(rootHint) {
  const root = rootHint || '<GBRAIN_ROOT>';
  return RELINK_TEMPLATE.replace('<GBRAIN_ROOT>', () => root);
}

export function resolveGbrainBin({
  gbrainBin = null,
  gbrainRoot = null,
  state = undefined,
  env = process.env,
  bunBin = null,
} = {}) {
  const explicitBin = typeof gbrainBin === 'string' ? gbrainBin.trim() : '';
  const explicitRoot = typeof gbrainRoot === 'string' ? gbrainRoot.trim() : '';

  // 1. Explicit --gbrain-bin flag (highest precedence; fail closed if non-executable).
  if (explicitBin) {
    const resolved = path.resolve(explicitBin);
    if (!isExecutableFile(resolved)) {
      const safe = sanitizeLauncherValue(explicitBin);
      return {
        ok: false,
        bin: null,
        source: 'flag',
        code: 'GSKILLS_USAGE',
        exitCode: SKILL_EXIT_UNAVAILABLE,
        missingPath: safe,
        reason: '--gbrain-bin=' + safe + ' is not an executable file.',
        fix: 'Pass an executable gbrain launcher with --gbrain-bin <path> or re-run: ' + relinkFix(explicitRoot || deriveGbrainRootFromBin(resolved)),
      };
    }
    const root = explicitRoot ? path.resolve(explicitRoot) : deriveGbrainRootFromBin(resolved);
    return {
      ok: true,
      bin: resolved,
      source: 'flag',
      gbrainRoot: root,
      connection: root ? readHarnessConnection(root) : null,
    };
  }

  // 2. Explicit --gbrain-root flag (before persisted state.gbrain_bin so re-link recovers cleanly).
  if (explicitRoot) {
    const root = path.resolve(explicitRoot);
    const candidate = path.join(root, 'bin', 'gbrain');
    if (!isExecutableFile(candidate)) {
      return {
        ok: false,
        bin: null,
        source: 'root-flag',
        code: 'GSKILLS_REMOTE_NOT_CONFIGURED',
        exitCode: SKILL_EXIT_UNAVAILABLE,
        missingPath: candidate,
        gbrainRoot: root,
        reason: 'Remote GBrain launcher not found or not executable at ' + candidate + '.',
        fix: relinkFix(root),
      };
    }
    return {
      ok: true,
      bin: candidate,
      source: 'root-flag',
      gbrainRoot: root,
      connection: readHarnessConnection(root),
    };
  }

  // 3. Explicit GBRAIN_BIN env var (fail closed if non-executable; never fall through to PATH).
  const envBin = typeof env.GBRAIN_BIN === 'string' ? env.GBRAIN_BIN.trim() : '';
  if (envBin) {
    const resolved = path.resolve(envBin);
    if (!isExecutableFile(resolved)) {
      const safe = sanitizeLauncherValue(envBin);
      return {
        ok: false,
        bin: null,
        source: 'env',
        code: 'GSKILLS_USAGE',
        exitCode: SKILL_EXIT_UNAVAILABLE,
        missingPath: safe,
        reason: 'GBRAIN_BIN=' + safe + ' is not executable.',
        fix: 'Set GBRAIN_BIN to a valid executable launcher or unset GBRAIN_BIN and re-run: ' + relinkFix(env.GBRAIN_ROOT),
      };
    }
    const root = (typeof env.GBRAIN_ROOT === 'string' && env.GBRAIN_ROOT.trim())
      ? path.resolve(env.GBRAIN_ROOT.trim())
      : deriveGbrainRootFromBin(resolved);
    return {
      ok: true,
      bin: resolved,
      source: 'env',
      gbrainRoot: root,
      connection: root ? readHarnessConnection(root) : null,
    };
  }

  // 4. Persisted remote binding in state.json (fail closed if missing; never switch to PATH).
  const st = state === undefined ? readGskillsState(env) : state;
  if (st?.install_profile === 'remote' && typeof st.gbrain_bin === 'string' && st.gbrain_bin.trim()) {
    const recorded = path.resolve(st.gbrain_bin.trim());
    const root = (typeof st.gbrain_root === 'string' && st.gbrain_root.trim())
      ? path.resolve(st.gbrain_root.trim())
      : deriveGbrainRootFromBin(recorded);
    if (!isExecutableFile(recorded)) {
      return {
        ok: false,
        bin: null,
        source: 'state',
        code: 'GSKILLS_REMOTE_LAUNCHER_BROKEN',
        exitCode: SKILL_EXIT_UNAVAILABLE,
        missingPath: recorded,
        gbrainRoot: root,
        reason: 'Recorded remote GBrain launcher is missing or not executable: ' + recorded + '.',
        fix: relinkFix(root) + '   (then gskills link-brain --gbrain-bin ' + recorded + ')',
      };
    }
    return {
      ok: true,
      bin: recorded,
      source: 'state',
      gbrainRoot: root,
      connection: root ? readHarnessConnection(root) : null,
    };
  }

  // 5. GBRAIN_ROOT env var.
  const envRoot = typeof env.GBRAIN_ROOT === 'string' ? env.GBRAIN_ROOT.trim() : '';
  if (envRoot) {
    const root = path.resolve(envRoot);
    const candidate = path.join(root, 'bin', 'gbrain');
    if (!isExecutableFile(candidate)) {
      return {
        ok: false,
        bin: null,
        source: 'root-env',
        code: 'GSKILLS_REMOTE_NOT_CONFIGURED',
        exitCode: SKILL_EXIT_UNAVAILABLE,
        missingPath: candidate,
        gbrainRoot: root,
        reason: 'Remote GBrain launcher not found or not executable at ' + candidate + '.',
        fix: relinkFix(root),
      };
    }
    return {
      ok: true,
      bin: candidate,
      source: 'root-env',
      gbrainRoot: root,
      connection: readHarnessConnection(root),
    };
  }

  // 6. PATH fallback -> bunBin/gbrain fallback (only when no explicit override or remote binding exists).
  const onPath = whichGbrain(env);
  if (onPath) {
    const root = deriveGbrainRootFromBin(onPath);
    return {
      ok: true,
      bin: onPath,
      source: 'path',
      gbrainRoot: root,
      connection: root ? readHarnessConnection(root) : null,
    };
  }

  const bunCandidate = path.resolve(bunBin || defaultBunBin(env), 'gbrain');
  if (isExecutableFile(bunCandidate)) {
    const root = deriveGbrainRootFromBin(bunCandidate);
    return {
      ok: true,
      bin: bunCandidate,
      source: 'bun-bin',
      gbrainRoot: root,
      connection: root ? readHarnessConnection(root) : null,
    };
  }

  return {
    ok: false,
    bin: null,
    source: 'none',
    code: 'GSKILLS_GBRAIN_MISSING',
    exitCode: SKILL_EXIT_UNAVAILABLE,
    missingPath: null,
    gbrainRoot: null,
    reason: 'No executable gbrain binary found on PATH or in Bun bin.',
    fix: 'Install GBrain or connect a remote brain: ' + relinkFix(),
  };
}

function tryParseJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const t = line.trim();
      if (t.startsWith('{') && t.endsWith('}')) {
        try { return JSON.parse(t); } catch {}
      }
    }
    return null;
  }
}

function extractFixLine(doc) {
  const fix = doc?.fix ?? doc?.error?.fix ?? null;
  if (typeof fix === 'string' && fix.trim()) return redactSecretText(fix.trim());
  if (fix && typeof fix === 'object') {
    const parts = [];
    if (Array.isArray(fix.argv) && fix.argv.length) parts.push(fix.argv.map(String).join(' '));
    else if (typeof fix.command === 'string' && fix.command.trim()) parts.push(fix.command.trim());
    if (typeof fix.message === 'string' && fix.message.trim()) parts.push(fix.message.trim());
    if (fix.actor === 'host_admin' && !parts.length) parts.push('Ask the host admin to run this operation on the GBrain host.');
    if (parts.length) return redactSecretText(parts.join(' — '));
  }
  const nextCmd = doc?.next_action?.command ?? doc?.next_action?.message ?? null;
  if (typeof nextCmd === 'string' && nextCmd.trim()) return redactSecretText(nextCmd.trim());
  return null;
}

export function classifyGbrainRefusal({ status = null, stdout = '', stderr = '', error = null, signal = null } = {}) {
  const errCode = error?.code ?? null;
  if (errCode === 'ENOENT' || status === 127) {
    return {
      unavailable: true,
      exitCode: SKILL_EXIT_UNAVAILABLE,
      kind: 'launcher_broken',
      code: 'launcher_missing',
      actor: 'user',
      next: 'relink',
      message: 'GBrain launcher executable was not found.',
      fixLine: relinkFix(),
    };
  }
  if (errCode === 'EACCES' || errCode === 'ENOEXEC' || errCode === 'EPERM' || status === 126) {
    return {
      unavailable: true,
      exitCode: SKILL_EXIT_UNAVAILABLE,
      kind: 'launcher_broken',
      code: 'launcher_unexecutable',
      actor: 'user',
      next: 'relink',
      message: 'GBrain launcher could not be executed (' + (errCode || ('exit ' + status)) + ').',
      fixLine: relinkFix(),
    };
  }
  if (errCode === 'ETIMEDOUT' || status === 124) {
    return {
      unavailable: true,
      exitCode: SKILL_EXIT_UNAVAILABLE,
      kind: 'unreachable',
      code: 'timeout',
      actor: 'user',
      next: 'retry',
      message: 'GBrain remote probe or command timed out.',
      fixLine: 'Check remote GBrain host reachability and retry.',
    };
  }
  if (error || (status === null && signal)) {
    return {
      unavailable: true,
      exitCode: SKILL_EXIT_UNAVAILABLE,
      kind: 'launcher_broken',
      code: errCode || (signal ? 'signal_' + String(signal).toLowerCase() : 'spawn_error'),
      actor: 'user',
      next: 'relink',
      message: signal
        ? 'GBrain launcher terminated by signal ' + sanitizeLauncherValue(signal) + '.'
        : 'GBrain launcher failed to start (' + sanitizeLauncherValue(errCode || error?.message || 'spawn error') + ').',
      fixLine: relinkFix(),
    };
  }

  const parsed = tryParseJson(stdout) ?? tryParseJson(stderr);
  const rawCode = String(parsed?.code ?? parsed?.error?.code ?? '').trim().toLowerCase();
  const rawCombined = [stderr, stdout].filter(Boolean).join('\n');
  const combined = redactSecretText(rawCombined);

  const nonRefusalCodes = new Set([
    'page_not_found',
    'not_found',
    'invalid_argument',
    'invalid_arguments',
    'validation_error',
    'bad_request',
  ]);
  if (rawCode && nonRefusalCodes.has(rawCode)) {
    return {
      unavailable: false,
      exitCode: typeof status === 'number' ? status : (error || signal ? 1 : 0),
      kind: null,
      code: rawCode,
      actor: null,
      next: null,
      message: null,
      fixLine: null,
    };
  }

  if (parsed && parsed.ok === false && String(parsed.status ?? '').toLowerCase() === 'stale') {
    return {
      unavailable: true,
      exitCode: SKILL_EXIT_UNAVAILABLE,
      kind: 'stale',
      code: 'waiting_stale',
      actor: parsed?.fix?.actor ?? 'host_admin',
      next: parsed?.fix?.next ?? 'tell_user_to_run',
      message: redactSecretText(parsed.message ?? parsed.text ?? 'Remote GBrain waiting index is stale.'),
      fixLine: extractFixLine(parsed) ?? 'Ask the host admin to refresh the GBrain index.',
    };
  }

  if (
    ((status !== 0 || parsed?.ok === false) && rawCode === 'requires_local_engine') ||
    (status !== 0 && /\brequires_local_engine\b/i.test(rawCombined))
  ) {
    const fix = parsed?.fix ?? parsed?.error?.fix ?? {};
    return {
      unavailable: true,
      exitCode: SKILL_EXIT_UNAVAILABLE,
      kind: 'requires_local_engine',
      code: 'requires_local_engine',
      actor: typeof fix?.actor === 'string' ? fix.actor : 'host_admin',
      next: typeof fix?.next === 'string' ? fix.next : 'tell_user_to_run',
      message: redactSecretText(parsed?.message ?? parsed?.error?.message ?? parsed?.error?.problem ?? 'This operation requires a local GBrain host engine.'),
      fixLine: extractFixLine(parsed) ?? 'Ask the host admin to run this command on the GBrain host.',
    };
  }

  if (status !== 0 && /gbrain runtime is missing/i.test(rawCombined)) {
    return {
      unavailable: true,
      exitCode: SKILL_EXIT_UNAVAILABLE,
      kind: 'launcher_broken',
      code: 'runtime_missing',
      actor: 'user',
      next: 'relink',
      message: 'GBrain CLI runtime referenced by the launcher is missing.',
      fixLine: 'Install the GBrain runtime outside --root and re-run: ' + relinkFix(),
    };
  }

  if (
    status !== 0 &&
    !rawCode &&
    /\b(?:page\b[^\n]*\bnot found|not found:\s*\S+|no such page)\b/i.test(rawCombined) &&
    !/(?:http(?:\s+status)?\s*[:/]?\s*|status(?:\s+code)?\s*[:=]?\s*)(?:401|403|502|503|504)\b/i.test(rawCombined)
  ) {
    return {
      unavailable: false,
      exitCode: typeof status === 'number' ? status : 1,
      kind: null,
      code: null,
      actor: null,
      next: null,
      message: null,
      fixLine: null,
    };
  }

  if (
    status !== 0 &&
    (rawCode === 'auth_failed' || rawCode === 'unauthorized' || rawCode === 'invalid_token' || rawCode === 'forbidden' ||
      /(?:http(?:\s+status)?\s*[:/]?\s*|status(?:\s+code)?\s*[:=]?\s*)(?:401|403)\b|\b(?:401\s+unauthorized|403\s+forbidden|unauthorized|invalid_token|invalid_grant|token_expired|auth(?:entication)?\s+failed)\b/i.test(rawCombined))
  ) {
    return {
      unavailable: true,
      exitCode: SKILL_EXIT_UNAVAILABLE,
      kind: 'auth',
      code: rawCode || 'auth_failed',
      actor: 'user',
      next: 'relink',
      message: redactSecretText(parsed?.message ?? parsed?.error?.message ?? 'Remote GBrain authentication failed.'),
      fixLine: extractFixLine(parsed) ?? relinkFix(),
    };
  }

  if (
    status !== 0 &&
    (rawCode === 'unreachable' || rawCode === 'network_error' || rawCode === 'timeout' ||
      /(?:http(?:\s+status)?\s*[:/]?\s*|status(?:\s+code)?\s*[:=]?\s*)(?:502|503|504)\b|\b(?:econnrefused|enotfound|ehostunreach|econnreset|etimedout|fetch failed|unreachable|502\s+bad\s+gateway|503\s+service|504\s+gateway)\b/i.test(rawCombined))
  ) {
    return {
      unavailable: true,
      exitCode: SKILL_EXIT_UNAVAILABLE,
      kind: 'unreachable',
      code: rawCode || 'unreachable',
      actor: 'user',
      next: 'retry',
      message: redactSecretText(parsed?.message ?? parsed?.error?.message ?? 'Remote GBrain host is unreachable.'),
      fixLine: extractFixLine(parsed) ?? 'Check remote GBrain host reachability and retry.',
    };
  }

  return {
    unavailable: false,
    exitCode: typeof status === 'number' ? status : (error || signal ? 1 : 0),
    kind: null,
    code: rawCode || null,
    actor: null,
    next: null,
    message: null,
    fixLine: null,
  };
}

export function formatUnavailableStderr(refusal) {
  if (!refusal?.unavailable) return '';
  const parts = [refusal.message || 'Remote GBrain operation unavailable.'];
  if (refusal.fixLine) parts.push('Fix: ' + refusal.fixLine);
  return redactSecretText(parts.join(' '));
}

export function scrubRemoteEnv(env = process.env) {
  const next = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (v === undefined) continue;
    if (k === 'DATABASE_URL' || k === 'GBRAIN_DATABASE_URL' || k === 'GBRAIN_DIRECT_DATABASE_URL') continue;
    next[k] = v;
  }
  return next;
}

const FILE_UPLOAD_VERBS = new Set(['put', 'append', 'edit']);

export function normalizeGbrainFileArgs(args, cwd = process.cwd()) {
  const list = Array.isArray(args) ? [...args] : [];
  if (!list.length || !FILE_UPLOAD_VERBS.has(String(list[0]))) return list;
  const baseDir = cwd || process.cwd();
  for (let i = 1; i < list.length; i++) {
    const a = String(list[i]);
    if (a === '--file' || a === '--edits-file') {
      const next = list[i + 1];
      if (typeof next === 'string' && next.trim() && next !== '-') {
        list[i + 1] = path.resolve(baseDir, next);
      }
      i++;
    } else if (a.startsWith('--file=') || a.startsWith('--edits-file=')) {
      const eq = a.indexOf('=');
      const val = a.slice(eq + 1);
      if (val.trim() && val !== '-') {
        list[i] = a.slice(0, eq + 1) + path.resolve(baseDir, val);
      }
    }
  }
  return list;
}

export function classifyRunResult(r) {
  if (r?.refusal && typeof r.refusal === 'object') return r.refusal;
  return classifyGbrainRefusal({
    status: typeof r?.code === 'number' ? r.code : null,
    stdout: r?.out ?? '',
    stderr: r?.err ?? '',
    error: r?.error ?? null,
    signal: r?.signal ?? null,
  });
}

export function runGbrainCommand(args, {
  env = process.env,
  cwd = undefined,
  timeoutMs = 30_000,
  maxBuffer = 32 * 1024 * 1024,
  gbrainBin = null,
  gbrainRoot = null,
  state = undefined,
} = {}) {
  const st = state === undefined ? readGskillsState(env) : state;
  const resolved = resolveGbrainBin({ gbrainBin, gbrainRoot, state: st, env });
  if (!resolved.ok) {
    const refusal = {
      unavailable: true,
      exitCode: SKILL_EXIT_UNAVAILABLE,
      kind: resolved.code === 'GSKILLS_GBRAIN_MISSING' ? 'launcher_missing' : 'launcher_broken',
      code: resolved.code,
      actor: 'user',
      next: 'relink',
      message: redactSecretText(resolved.reason),
      fixLine: redactSecretText(resolved.fix),
    };
    return {
      code: 127,
      out: '',
      err: formatUnavailableStderr(refusal),
      refusal,
      bin: null,
      resolved,
    };
  }
  const boundMatch = st?.install_profile === 'remote' && (
    resolved.source === 'state'
    || (resolved.source === 'env' && (
      samePath(resolved.bin, st?.gbrain_bin)
      || (st?.gbrain_root && resolved.gbrainRoot && samePath(resolved.gbrainRoot, st.gbrain_root))
    ))
  );
  const isRemote = boundMatch || Boolean(resolved.connection) || resolved.source === 'root-env' || resolved.source === 'root-flag';
  const childEnv = isRemote ? scrubRemoteEnv(env) : env;
  const finalArgs = normalizeGbrainFileArgs(args, cwd || process.cwd());
  const res = spawnSync(resolved.bin, finalArgs, {
    cwd,
    env: childEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer,
    timeout: timeoutMs,
    shell: false,
  });
  const code = res.error?.code === 'ENOENT'
    ? 127
    : res.error?.code === 'ETIMEDOUT'
      ? 124
      : typeof res.status === 'number'
        ? res.status
        : 1;
  const stdout = String(res.stdout ?? '');
  const stderr = String(res.stderr ?? '');
  const refusal = classifyGbrainRefusal({
    status: res.status,
    stdout,
    stderr,
    error: res.error ?? null,
    signal: res.signal ?? null,
  });
  return {
    code,
    out: stdout,
    err: redactSecretText(stderr),
    refusal,
    bin: resolved.bin,
    resolved,
  };
}

export function makeScriptRunner({
  env = process.env,
  timeoutMs = 30_000,
  maxBuffer = 32 * 1024 * 1024,
} = {}) {
  return (cmd, args, cwd) => {
    if (cmd === 'gbrain') return runGbrainCommand(args, { env, cwd, timeoutMs, maxBuffer });
    const res = spawnSync(cmd, args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer,
      timeout: timeoutMs,
      shell: false,
    });
    const code = res.error?.code === 'ENOENT'
      ? 127
      : res.error?.code === 'ETIMEDOUT'
        ? 124
        : typeof res.status === 'number'
          ? res.status
          : 1;
    return {
      code,
      out: String(res.stdout ?? ''),
      err: redactSecretText(String(res.stderr ?? '')),
    };
  };
}
