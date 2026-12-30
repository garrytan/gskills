import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeRemoteConnectionId,
  deriveGbrainRootFromBin,
  isExecutableFile,
  readHarnessConnection,
  redactSecretText,
  resolveGbrainBin,
  sanitizeLauncherValue,
} from '../gbrain-bin.mjs';
import { GskillsError } from './errors.mjs';
import { isRemoteProfile } from './profile.mjs';
import { bunInstall, cleanVersion, compareVersions, gbrainCwd, gbrainEnv, gskillsPaths, readJson, run, runGbrain, which } from './util.mjs';

export const BUN_INSTALL = 'curl -fsSL https://bun.sh/install | bash';
export const GBRAIN_INSTALL = 'bun install -g github:garrytan/gbrain#stable';
export const GBRAIN_INIT = 'gbrain init --pglite --no-embedding';
export const REMOTE_PROBE_TIMEOUT_MS = 5_000;
const CAPABILITIES_OPS_CHUNK_MAX = 50;

function trimSnippet(s, max = 280) {
  const clean = String(s ?? '').trim().replace(/\s+/g, ' ');
  return clean.length > max ? clean.slice(0, max - 3) + '...' : clean;
}

function safeRealpath(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function isExecutable(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
}

export function envWithLeadingBin(env = process.env, binDir) {
  if (!binDir) return env;
  const resolved = path.resolve(binDir);
  const parts = String(env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const filtered = parts.filter((d) => path.resolve(d) !== resolved);
  return { ...env, PATH: [binDir, ...filtered].join(path.delimiter) };
}

export function probeBunBinary(binPath, env = process.env, source = 'path') {
  if (!binPath || !isExecutable(binPath)) {
    return { source, found: false, path: binPath ?? null, realpath: null, ok: false, version: null, exit_code: null, signal: null, error: null, stderr: '' };
  }
  const realpath = safeRealpath(binPath);
  const r = run(binPath, ['--version'], { env, timeout: 15_000 });
  const version = r.status === 0 ? cleanVersion(r.stdout || r.stderr) : null;
  return {
    source,
    found: true,
    path: binPath,
    realpath,
    ok: r.status === 0 && Boolean(version),
    version,
    exit_code: r.status ?? null,
    signal: r.signal ?? null,
    error: r.error ? (r.error.code || r.error.message || String(r.error)) : null,
    stderr: trimSnippet(r.stderr),
  };
}

export function bunNotice(runtime) {
  const version = runtime.selected?.version;
  return version && compareVersions(version, '1.2.19') < 0 ? 'Update Bun: gskills needs 1.2.19 or newer. Run `bun upgrade`.' : null;
}

export function resolveBunRuntime(paths, env = process.env) {
  const pathBin = which('bun', env);
  const homeBin = paths?.bunBin ? path.join(paths.bunBin, 'bun') : null;
  const pathProbe = pathBin ? probeBunBinary(pathBin, env, 'path') : null;
  const homeExists = Boolean(homeBin && isExecutable(homeBin));
  const sameReal = Boolean(pathProbe?.found && homeExists && safeRealpath(homeBin) === pathProbe.realpath);
  const homeProbe = homeExists
    ? (sameReal ? { ...pathProbe, source: 'bun_home', path: homeBin, same_as_path: true } : probeBunBinary(homeBin, env, 'bun_home'))
    : null;

  const candidates = [];
  if (pathProbe) candidates.push(pathProbe);
  if (homeProbe && !sameReal) candidates.push(homeProbe);

  const shadowedByOlderPath = Boolean(
    pathProbe?.ok &&
    homeProbe?.ok &&
    !sameReal &&
    compareVersions(homeProbe.version, pathProbe.version) > 0,
  );

  let selected = null;
  if (shadowedByOlderPath) selected = homeProbe;
  else if (!pathProbe?.ok && homeProbe?.ok) selected = homeProbe;
  else if (pathProbe?.ok) selected = pathProbe;
  else if (homeProbe?.ok) selected = homeProbe;
  else if (process.versions.bun && isExecutable(process.execPath)) {
    selected = probeBunBinary(process.execPath, env, 'current');
  }

  return {
    selected,
    path_bun: pathProbe,
    home_bun: homeProbe,
    candidates,
    shadowed_by_older_path: shadowedByOlderPath,
  };
}

// Every install leaves a gskills command that runs on Bun, and most leave hooks
// that do. Running on Bun already proves there is one.
export function requireBun(paths, env = process.env) {
  if (process.versions.bun) return;
  const { selected, candidates } = resolveBunRuntime(paths, env);
  if (selected) return;
  const ignored = env.BUN_INSTALL && !bunInstall(env) ? ' BUN_INSTALL must be a full path, so the one you set was ignored.' : '';
  throw new GskillsError('GSKILLS_BUN_MISSING', (candidates.length
    ? 'Bun is at ' + candidates.map((c) => c.path).join(' and ') + ' but does not start. gskills runs on Bun.'
    : 'Bun is not installed: it is not on PATH or in ' + paths.bunBin + '. gskills runs on Bun.') + ignored, { fix: BUN_INSTALL + '   (then open a new terminal)' });
}

function runGbrainVersionProbe(bin, env, bunProbe) {
  const r = runGbrain(bin, ['--version'], { env, timeout: 60_000 });
  const version = r.status === 0 ? cleanVersion(r.stdout) : null;
  const stderr = trimSnippet(r.stderr);
  const stdout = trimSnippet(r.stdout);
  const ok = r.status === 0 && Boolean(version);
  let reason = null;
  if (!ok) {
    if (r.error) reason = 'spawn error (' + (r.error.code || r.error.message || String(r.error)) + ')';
    else if (r.signal) reason = 'killed by signal ' + r.signal;
    else if (r.status !== 0) reason = 'exited with code ' + r.status + (stderr ? ': ' + stderr : stdout ? ': ' + stdout : '');
    else reason = 'returned no parseable version' + (stdout ? ' (stdout: ' + stdout + ')' : '') + (stderr ? ' (stderr: ' + stderr + ')' : '');
  }
  return {
    ok,
    version,
    exit_code: r.status ?? null,
    signal: r.signal ?? null,
    error: r.error ? (r.error.code || r.error.message || String(r.error)) : null,
    stderr,
    stdout,
    reason,
    bun: bunProbe ? { source: bunProbe.source, path: bunProbe.path, version: bunProbe.version } : null,
  };
}

export function probeGbrain(bin, paths, env = process.env) {
  const bunRuntime = resolveBunRuntime(paths, env);
  if (!bin) {
    return {
      ok: false,
      found: false,
      runtime_error: false,
      bin: null,
      version: null,
      selected_bun: bunRuntime.selected,
      selected_env: env,
      fallback_used: false,
      initial_failure: null,
      final_failure: null,
      attempts: [],
      bun_runtime: bunRuntime,
    };
  }

  const firstAttempt = runGbrainVersionProbe(bin, env, bunRuntime.path_bun);
  const attempts = [firstAttempt];

  const canTryHomeBun = Boolean(
    bunRuntime.home_bun?.ok &&
    (!bunRuntime.path_bun?.found || bunRuntime.home_bun.realpath !== bunRuntime.path_bun.realpath),
  );

  if (!firstAttempt.ok && canTryHomeBun) {
    const altEnv = envWithLeadingBin(env, path.dirname(bunRuntime.home_bun.path));
    const secondAttempt = runGbrainVersionProbe(bin, altEnv, bunRuntime.home_bun);
    attempts.push(secondAttempt);
    if (secondAttempt.ok) {
      return {
        ok: true,
        found: true,
        runtime_error: false,
        bin,
        version: secondAttempt.version,
        selected_bun: bunRuntime.home_bun,
        selected_env: altEnv,
        fallback_used: true,
        initial_failure: firstAttempt,
        final_failure: null,
        attempts,
        bun_runtime: bunRuntime,
      };
    }
    return {
      ok: false,
      found: true,
      runtime_error: true,
      bin,
      version: null,
      selected_bun: bunRuntime.home_bun,
      selected_env: altEnv,
      fallback_used: true,
      initial_failure: firstAttempt,
      final_failure: secondAttempt,
      attempts,
      bun_runtime: bunRuntime,
    };
  }

  if (firstAttempt.ok) {
    // Prefer newer ~/.bun/bin/bun when PATH bun is older and ~/.bun/bin/bun also succeeds.
    if (bunRuntime.shadowed_by_older_path && canTryHomeBun) {
      const altEnv = envWithLeadingBin(env, path.dirname(bunRuntime.home_bun.path));
      const altAttempt = runGbrainVersionProbe(bin, altEnv, bunRuntime.home_bun);
      if (altAttempt.ok) {
        attempts.push(altAttempt);
        return {
          ok: true,
          found: true,
          runtime_error: false,
          bin,
          version: altAttempt.version,
          selected_bun: bunRuntime.home_bun,
          selected_env: altEnv,
          fallback_used: false,
          preferred_newer_home_bun: true,
          initial_failure: null,
          final_failure: null,
          attempts,
          bun_runtime: bunRuntime,
        };
      }
    }
    return {
      ok: true,
      found: true,
      runtime_error: false,
      bin,
      version: firstAttempt.version,
      selected_bun: bunRuntime.path_bun ?? bunRuntime.selected,
      selected_env: env,
      fallback_used: false,
      initial_failure: null,
      final_failure: null,
      attempts,
      bun_runtime: bunRuntime,
    };
  }

  return {
    ok: false,
    found: true,
    runtime_error: true,
    bin,
    version: null,
    selected_bun: bunRuntime.path_bun ?? bunRuntime.selected,
    selected_env: env,
    fallback_used: false,
    initial_failure: firstAttempt,
    final_failure: firstAttempt,
    attempts,
    bun_runtime: bunRuntime,
  };
}

export function formatBunCandidates(bunRuntime) {
  if (!bunRuntime?.candidates?.length) return 'none found';
  return bunRuntime.candidates
    .map((c) => c.source + '=' + c.path + ' (' + (c.version ?? ('error: ' + (c.error || ('exit ' + c.exit_code)))) + ')')
    .join(', ');
}

export function readManifest(srcDir) {
  const file = path.join(srcDir, 'gskills.json');
  let m;
  try { m = readJson(file); } catch (e) {
    throw new GskillsError('GSKILLS_UNEXPECTED', 'Cannot read ' + file + '.', { cause: e, fix: 'Run the installer from a complete gskills checkout.' });
  }
  const req = m?.requires?.gbrain;
  const floor = cleanVersion(typeof req === 'object' && req !== null ? req.version : req);
  if (!floor) throw new GskillsError('GSKILLS_UNEXPECTED', file + ' has no requires.gbrain version.', { fix: 'Run the installer from a complete gskills checkout.' });
  return { file, floor, tag: (typeof req === 'object' && req?.tag) || 'v' + floor, version: cleanVersion(m.version) ?? '0.0.0', raw: m };
}

export function findGbrain(paths, env = process.env) {
  const envBin = typeof env?.GBRAIN_BIN === 'string' ? env.GBRAIN_BIN.trim() : '';
  if (envBin) {
    const resolvedEnvBin = path.resolve(envBin);
    if (isExecutableFile(resolvedEnvBin)) {
      const root = deriveGbrainRootFromBin(resolvedEnvBin);
      const conn = root ? readHarnessConnection(root) : null;
      if (conn?.status !== 'installed') return resolvedEnvBin;
    }
  }
  const onPath = which('gbrain', env);
  if (onPath) return onPath;
  const p = path.join(paths.bunBin, 'gbrain');
  return fs.existsSync(p) ? p : null;
}

export function resolveLauncher(paths, { gbrainBin = null, gbrainRoot = null, state = null, allowMissingRootEnv = false } = {}, env = process.env) {
  const res = resolveGbrainBin({
    gbrainBin,
    gbrainRoot,
    state,
    env,
    bunBin: paths?.bunBin ?? null,
  });
  if (!res.ok) {
    if (res.source === 'none') return res;
    if (allowMissingRootEnv && res.source === 'root-env') return res;
    throw new GskillsError(res.code, res.reason, {
      fix: res.fix,
      context: {
        ...(res.missingPath ? { gbrain_bin: sanitizeLauncherValue(res.missingPath) } : {}),
        ...(res.gbrainRoot ? { gbrain_root: res.gbrainRoot } : {}),
        source: res.source,
      },
    });
  }
  return res;
}

export function collectNeededRemoteOps(modes) {
  const ops = new Set();
  if (!modes || typeof modes !== 'object') return [];
  for (const entry of Object.values(modes)) {
    const req = entry?.remote_mcp?.required_ops;
    if (Array.isArray(req)) {
      for (const op of req) if (typeof op === 'string' && op.trim()) ops.add(op.trim());
    }
  }
  return [...ops].sort();
}

export function scrubProbeEnv(env = process.env) {
  const next = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (v === undefined) continue;
    if (k === 'DATABASE_URL' || k === 'GBRAIN_DATABASE_URL' || k === 'GBRAIN_DIRECT_DATABASE_URL') continue;
    next[k] = v;
  }
  return next;
}

export function writeRedactedTrace(traceDir, label, payload) {
  if (!traceDir) return null;
  try {
    fs.mkdirSync(traceDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(traceDir, label + '-' + stamp + '.txt');
    const body = redactSecretText(typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)).slice(0, 16_384);
    fs.writeFileSync(file, body + '\n', { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

function redactUrlHost(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol + '//' + u.host + u.pathname;
  } catch {
    return sanitizeLauncherValue(raw);
  }
}

function normalizeUrlForCompare(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    return (u.protocol + '//' + u.host + pathname + u.search).toLowerCase();
  } catch {
    return raw.trim().replace(/\/+$/, '').toLowerCase();
  }
}

function tryParseJsonStrict(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const AUTH_FAILURE_RE = /(?:http(?:\s+status)?\s*[:/]?\s*|status(?:\s+code)?\s*[:=]?\s*)(?:401|403)\b|\b(?:401\s+unauthorized|403\s+forbidden|unauthorized|invalid_token|invalid_grant|token_expired|auth(?:entication)?\s+failed|auth_failed|forbidden)\b/i;
const UNREACHABLE_FAILURE_RE = /(?:http(?:\s+status)?\s*[:/]?\s*|status(?:\s+code)?\s*[:=]?\s*)(?:502|503|504)\b|\b(?:econnrefused|enotfound|ehostunreach|econnreset|etimedout|fetch failed|unreachable|502\s+bad\s+gateway|503\s+service|504\s+gateway|network\s+(?:error|unreachable|timeout|failure))\b/i;
const UNSUPPORTED_CMD_RE = /unknown\s+(?:command|subcommand)|unrecognized|not\s+supported/i;

function probeCapabilitiesFallback(bin, neededOps, { env, timeoutMs, root = null, traceDir = null, redactedHost = null }) {
  const unique = [...new Set((neededOps ?? []).filter((op) => typeof op === 'string' && op.trim()))].sort();
  if (!unique.length) return { ok: false, available_operations: null };
  const callable = new Set();
  for (let i = 0; i < unique.length; i += CAPABILITIES_OPS_CHUNK_MAX) {
    const chunk = unique.slice(i, i + CAPABILITIES_OPS_CHUNK_MAX);
    const r = spawnSync(bin, ['capabilities', '--ops', chunk.join(','), '--json'], {
      env: gbrainEnv(env),
      cwd: gbrainCwd(),
      encoding: 'utf8',
      timeout: timeoutMs,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const errCode = r.error?.code ?? null;
    if (errCode === 'ENOENT' || errCode === 'EACCES' || errCode === 'ENOEXEC' || errCode === 'EPERM' || r.status === 126 || r.status === 127) {
      throw new GskillsError(
        'GSKILLS_REMOTE_LAUNCHER_BROKEN',
        'Remote GBrain launcher could not be executed during capabilities probe: ' + sanitizeLauncherValue(bin) + '.',
        {
          fix: 'Re-install the thin-client launcher with gbrain connect ... --root ' + (root || '<GBRAIN_ROOT>') + ' --install, then run gskills link-brain --gbrain-bin <launcher>',
          cause: r.error,
          context: { gbrain_bin: sanitizeLauncherValue(bin) },
        },
      );
    }
    if (errCode === 'ETIMEDOUT') {
      throw new GskillsError(
        'GSKILLS_REMOTE_UNREACHABLE',
        'Remote GBrain capabilities probe timed out after ' + timeoutMs + 'ms.',
        {
          fix: 'Check remote GBrain host reachability and retry.',
          cause: r.error,
          context: { gbrain_bin: sanitizeLauncherValue(bin), ...(redactedHost ? { host: redactedHost } : {}) },
        },
      );
    }
    if (r.error || (r.status === null && r.signal)) {
      throw new GskillsError(
        'GSKILLS_REMOTE_LAUNCHER_BROKEN',
        'Remote GBrain launcher failed during capabilities probe (' + sanitizeLauncherValue(errCode || r.signal || r.error?.message || 'spawn error') + ').',
        {
          fix: 'Verify the launcher wrapper and re-run gbrain connect ... --install.',
          cause: r.error,
          context: { gbrain_bin: sanitizeLauncherValue(bin) },
        },
      );
    }
    const stdout = String(r.stdout ?? '');
    const stderr = String(r.stderr ?? '');
    const rawCombined = [stderr, stdout].filter(Boolean).join('\n');
    const combined = redactSecretText(rawCombined);
    if (r.status !== 0) {
      if (/gbrain runtime is missing/i.test(rawCombined)) {
        const trace = writeRedactedTrace(traceDir, 'remote-launcher-broken', {
          command: [sanitizeLauncherValue(bin), 'capabilities', '--ops', '...', '--json'],
          status: r.status,
          stderr: redactSecretText(stderr).slice(0, 2000),
        });
        throw new GskillsError(
          'GSKILLS_REMOTE_LAUNCHER_BROKEN',
          'Remote GBrain launcher failed during capabilities probe because the GBrain CLI runtime is missing.',
          {
            fix: 'Install the GBrain CLI runtime outside --root and re-run gbrain connect ... --root ' + (root || '<GBRAIN_ROOT>') + ' --install',
            context: { gbrain_bin: sanitizeLauncherValue(bin), ...(trace ? { trace } : {}) },
          },
        );
      }
      if (AUTH_FAILURE_RE.test(rawCombined)) {
        throw new GskillsError(
          'GSKILLS_REMOTE_AUTH_FAILED',
          'Remote GBrain authentication failed during capabilities probe.',
          {
            fix: 'Re-run gbrain connect ... --root ' + (root || '<GBRAIN_ROOT>') + ' --install (or --replace for a new principal) with fresh credentials from the host admin.',
            context: {
              gbrain_bin: sanitizeLauncherValue(bin),
              ...(redactedHost ? { host: redactedHost } : {}),
              cause: combined.split('\n')[0]?.slice(0, 200),
            },
          },
        );
      }
      if (UNREACHABLE_FAILURE_RE.test(rawCombined)) {
        throw new GskillsError(
          'GSKILLS_REMOTE_UNREACHABLE',
          'Remote GBrain host is unreachable during capabilities probe.',
          {
            fix: 'Check remote GBrain host reachability and retry.',
            context: {
              gbrain_bin: sanitizeLauncherValue(bin),
              ...(redactedHost ? { host: redactedHost } : {}),
              cause: combined.split('\n')[0]?.slice(0, 200),
            },
          },
        );
      }
      if (UNSUPPORTED_CMD_RE.test(rawCombined)) {
        return { ok: false, available_operations: null };
      }
      const trace = writeRedactedTrace(traceDir, 'remote-capabilities-failed', {
        command: [sanitizeLauncherValue(bin), 'capabilities', '--ops', '...', '--json'],
        status: r.status,
        stderr: redactSecretText(stderr).slice(0, 2000),
      });
      throw new GskillsError(
        'GSKILLS_REMOTE_UNREACHABLE',
        'Remote GBrain capabilities probe exited with status ' + r.status + '.',
        {
          fix: 'Check remote GBrain host reachability and retry, or upgrade GBrain CLI.',
          context: {
            gbrain_bin: sanitizeLauncherValue(bin),
            ...(redactedHost ? { host: redactedHost } : {}),
            ...(trace ? { trace } : {}),
          },
        },
      );
    }
    const doc = tryParseJsonStrict(stdout);
    if (!doc || !Array.isArray(doc.ops)) return { ok: false, available_operations: null };
    for (const entry of doc.ops) {
      if (entry && typeof entry.op === 'string' && entry.callable === true) {
        callable.add(entry.op);
      }
    }
  }
  return { ok: true, available_operations: [...callable].sort() };
}

export function probeGbrainCapabilities(
  bin,
  {
    env = process.env,
    gbrainRoot = null,
    connection = null,
    neededOps = [],
    timeoutMs = REMOTE_PROBE_TIMEOUT_MS,
    traceDir = null,
    expectedUrl = null,
    expectedPrincipal = null,
    allowOfflineReceipt = false,
  } = {},
) {
  const root = gbrainRoot ?? deriveGbrainRootFromBin(bin);
  const conn = connection ?? (root ? readHarnessConnection(root) : null);

  if (allowOfflineReceipt && conn?.status === 'installed') {
    const receiptUrl = conn.mcp_url ?? conn.url ?? conn.endpoint ?? null;
    if (expectedUrl && receiptUrl && normalizeUrlForCompare(receiptUrl) !== normalizeUrlForCompare(expectedUrl)) {
      throw new GskillsError(
        'GSKILLS_REMOTE_AUTH_FAILED',
        'Remote GBrain URL mismatch: expected ' + redactUrlHost(expectedUrl) + ', got ' + redactUrlHost(receiptUrl) + '.',
        {
          fix: 'Re-link to the intended brain with gbrain connect ... --replace, then re-run install.',
          context: { gbrain_bin: sanitizeLauncherValue(bin), expected_url: redactUrlHost(expectedUrl), actual_url: redactUrlHost(receiptUrl) },
        },
      );
    }
    const receiptPrincipal = conn.principal ?? conn.client_id ?? conn.agent ?? conn.subject ?? null;
    if (expectedPrincipal && receiptPrincipal && String(receiptPrincipal).trim() !== String(expectedPrincipal).trim()) {
      throw new GskillsError(
        'GSKILLS_REMOTE_AUTH_FAILED',
        'Remote GBrain principal mismatch: expected "' + sanitizeLauncherValue(expectedPrincipal) + '", got "' + sanitizeLauncherValue(receiptPrincipal) + '".',
        {
          fix: 'Re-link with gbrain connect ... --replace using credentials for the intended principal.',
          context: { gbrain_bin: sanitizeLauncherValue(bin) },
        },
      );
    }
    // Explicit identity assertions (--expected-url / --expected-principal) require a live
    // whoami verification rather than trusting an unverified offline receipt.
    if (!expectedUrl && !expectedPrincipal) {
      const rawReceiptTransport = typeof conn.transport === 'string' ? conn.transport.trim() : '';
      if (rawReceiptTransport && rawReceiptTransport !== 'oauth' && rawReceiptTransport !== 'legacy') {
        throw new GskillsError(
          'GSKILLS_REMOTE_UNSUPPORTED',
          'Remote GBrain offline receipt reported unsupported transport: ' + sanitizeLauncherValue(rawReceiptTransport) + '.',
          {
            fix: 'Connect over HTTPS OAuth/legacy transport using gbrain connect "https://<BRAIN_HOST>/mcp" --harness "<GBRAIN_HARNESS_ID>" --credentials-file "<HANDOFF_FILE>" --root "<GBRAIN_ROOT>" --install.',
            context: { gbrain_bin: sanitizeLauncherValue(bin), transport: sanitizeLauncherValue(rawReceiptTransport) },
          },
        );
      }
      const connId = computeRemoteConnectionId({
        mcpUrl: receiptUrl,
        clientId: conn.client_id ?? conn.principal ?? conn.agent ?? conn.subject,
      });
      const transport = rawReceiptTransport === 'legacy' ? 'legacy' : 'oauth';
      return {
        profile: 'remote',
        transport,
        probe: 'unverified',
        gbrain_bin: bin,
        gbrain_root: root,
        remote_connection_id: connId,
        remote_receipt_id: connId,
        capabilities: {
          transport,
          scopes: [],
          profile: typeof conn.profile === 'string' ? conn.profile : null,
          surface: typeof conn.surface === 'string' ? conn.surface : null,
          write_source: null,
          read_sources: [],
          read_shared: false,
          direct_write: { prefixes: null },
          available_operations: null,
          shared_skills: null,
          capabilities_status: 'unverified',
          capabilities_source: 'offline-receipt',
        },
        raw: null,
      };
    }
  }

  const probeEnv = scrubProbeEnv(env);
  const scrubbedEnvBin = env?.GBRAIN_BIN ? sanitizeLauncherValue(env.GBRAIN_BIN) : undefined;
  const redactedHost = redactUrlHost(conn?.mcp_url ?? conn?.url ?? null);

  const r = spawnSync(bin, ['whoami', '--json'], {
    env: gbrainEnv(probeEnv),
    cwd: gbrainCwd(),
    encoding: 'utf8',
    timeout: timeoutMs,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (r.error?.code === 'ENOENT' || r.error?.code === 'EACCES' || r.error?.code === 'ENOEXEC' || r.error?.code === 'EPERM' || r.status === 126 || r.status === 127) {
    throw new GskillsError(
      'GSKILLS_REMOTE_LAUNCHER_BROKEN',
      'Remote GBrain launcher could not be executed: ' + sanitizeLauncherValue(bin) + '.',
      {
        fix: 'Re-install the thin-client launcher with gbrain connect ... --root ' + (root || '<GBRAIN_ROOT>') + ' --install, then run gskills link-brain --gbrain-bin <launcher>',
        cause: r.error,
        context: { gbrain_bin: sanitizeLauncherValue(bin), ...(scrubbedEnvBin ? { env_gbrain_bin: scrubbedEnvBin } : {}) },
      },
    );
  }

  if (r.error?.code === 'ETIMEDOUT') {
    throw new GskillsError(
      'GSKILLS_REMOTE_UNREACHABLE',
      'Remote GBrain capability probe timed out after ' + timeoutMs + 'ms.',
      {
        fix: 'Check remote GBrain host reachability and retry.',
        cause: r.error,
        context: { gbrain_bin: sanitizeLauncherValue(bin), ...(redactedHost ? { host: redactedHost } : {}) },
      },
    );
  }

  if (r.error || (r.status === null && r.signal)) {
    throw new GskillsError(
      'GSKILLS_REMOTE_LAUNCHER_BROKEN',
      'Remote GBrain launcher failed during whoami --json probe (' + sanitizeLauncherValue(r.error?.code || r.signal || r.error?.message || 'spawn error') + ').',
      {
        fix: 'Re-install the thin-client launcher with gbrain connect ... --root ' + (root || '<GBRAIN_ROOT>') + ' --install, then run gskills link-brain --gbrain-bin <launcher>',
        cause: r.error,
        context: { gbrain_bin: sanitizeLauncherValue(bin), ...(scrubbedEnvBin ? { env_gbrain_bin: scrubbedEnvBin } : {}) },
      },
    );
  }

  const stdout = String(r.stdout ?? '');
  const stderr = String(r.stderr ?? '');
  const rawCombined = [stderr, stdout].filter(Boolean).join('\n');
  const combined = redactSecretText(rawCombined);

  if (r.status !== 0) {
    if (/gbrain runtime is missing/i.test(rawCombined)) {
      const trace = writeRedactedTrace(traceDir, 'remote-launcher-broken', {
        command: [sanitizeLauncherValue(bin), 'whoami', '--json'],
        status: r.status,
        stderr: redactSecretText(stderr).slice(0, 2000),
      });
      throw new GskillsError(
        'GSKILLS_REMOTE_LAUNCHER_BROKEN',
        'Remote GBrain launcher failed because the GBrain CLI runtime is missing.',
        {
          fix: 'Install the GBrain CLI runtime outside --root and re-run gbrain connect ... --root ' + (root || '<GBRAIN_ROOT>') + ' --install',
          context: {
            gbrain_bin: sanitizeLauncherValue(bin),
            ...(scrubbedEnvBin ? { env_gbrain_bin: scrubbedEnvBin } : {}),
            ...(trace ? { trace } : {}),
          },
        },
      );
    }
    if (AUTH_FAILURE_RE.test(rawCombined)) {
      throw new GskillsError(
        'GSKILLS_REMOTE_AUTH_FAILED',
        'Remote GBrain authentication failed during whoami --json probe.',
        {
          fix: 'Re-run gbrain connect ... --root ' + (root || '<GBRAIN_ROOT>') + ' --install (or --replace for a new principal) with fresh credentials from the host admin.',
          context: {
            gbrain_bin: sanitizeLauncherValue(bin),
            ...(scrubbedEnvBin ? { env_gbrain_bin: scrubbedEnvBin } : {}),
            ...(redactedHost ? { host: redactedHost } : {}),
            cause: combined.split('\n')[0]?.slice(0, 200),
          },
        },
      );
    }
    if (UNREACHABLE_FAILURE_RE.test(rawCombined)) {
      throw new GskillsError(
        'GSKILLS_REMOTE_UNREACHABLE',
        'Remote GBrain host is unreachable during whoami --json probe.',
        {
          fix: 'Check remote GBrain host reachability and retry.',
          context: {
            gbrain_bin: sanitizeLauncherValue(bin),
            ...(redactedHost ? { host: redactedHost } : {}),
            cause: combined.split('\n')[0]?.slice(0, 200),
          },
        },
      );
    }
    if (UNSUPPORTED_CMD_RE.test(rawCombined)) {
      throw new GskillsError(
        'GSKILLS_REMOTE_UNSUPPORTED',
        'GBrain CLI at ' + sanitizeLauncherValue(bin) + ' does not support whoami --json thin-client probing.',
        {
          fix: 'Upgrade GBrain CLI and connect with gbrain connect ... --install.',
          context: { gbrain_bin: sanitizeLauncherValue(bin) },
        },
      );
    }
    const trace = writeRedactedTrace(traceDir, 'remote-launcher-broken', {
      command: [sanitizeLauncherValue(bin), 'whoami', '--json'],
      status: r.status,
      stderr: redactSecretText(stderr).slice(0, 2000),
      stdout_preview: redactSecretText(stdout).slice(0, 500),
    });
    throw new GskillsError(
      'GSKILLS_REMOTE_LAUNCHER_BROKEN',
      'Remote GBrain launcher exited ' + r.status + ' without a valid whoami JSON response.',
      {
        fix: 'Verify the launcher runtime and re-run gbrain connect ... --root ' + (root || '<GBRAIN_ROOT>') + ' --install',
        context: {
          gbrain_bin: sanitizeLauncherValue(bin),
          ...(scrubbedEnvBin ? { env_gbrain_bin: scrubbedEnvBin } : {}),
          ...(trace ? { trace } : {}),
        },
      },
    );
  }

  const doc = tryParseJsonStrict(stdout);
  if (!doc) {
    const trace = writeRedactedTrace(traceDir, 'remote-launcher-broken', {
      command: [sanitizeLauncherValue(bin), 'whoami', '--json'],
      status: 0,
      reason: 'malformed_json_stdout',
      stdout_preview: redactSecretText(stdout).slice(0, 500),
    });
    throw new GskillsError(
      'GSKILLS_REMOTE_LAUNCHER_BROKEN',
      'Remote GBrain launcher returned malformed JSON from whoami --json.',
      {
        fix: 'Verify the launcher wrapper prints clean JSON and re-run gbrain connect ... --install.',
        context: {
          gbrain_bin: sanitizeLauncherValue(bin),
          ...(trace ? { trace } : {}),
        },
      },
    );
  }

  const transport = typeof doc.transport === 'string' ? doc.transport.trim() : '';
  if (transport === 'local') {
    if (expectedUrl || expectedPrincipal) {
      throw new GskillsError(
        'GSKILLS_REMOTE_AUTH_FAILED',
        'GBrain launcher reported local transport while explicit remote identity assertion (--expected-url / --expected-principal) was requested.',
        {
          fix: 'Connect a remote brain with gbrain connect ... --install and pass --gbrain-bin <launcher>.',
          context: { gbrain_bin: sanitizeLauncherValue(bin), transport },
        },
      );
    }
    return {
      profile: 'gbrain',
      transport: 'local',
      probe: 'verified',
      gbrain_bin: bin,
      gbrain_root: root,
      remote_connection_id: null,
      capabilities: null,
      raw: doc,
    };
  }

  if (transport === 'stdio') {
    throw new GskillsError(
      'GSKILLS_REMOTE_UNSUPPORTED',
      'GBrain reported transport "stdio", which never grants local host authority and is unsupported for remote install.',
      {
        fix: 'Connect over HTTPS OAuth/legacy transport using gbrain connect "https://<BRAIN_HOST>/mcp" --harness "<GBRAIN_HARNESS_ID>" --credentials-file "<HANDOFF_FILE>" --root "<GBRAIN_ROOT>" --install.',
        context: { gbrain_bin: sanitizeLauncherValue(bin), transport },
      },
    );
  }

  if (transport !== 'oauth' && transport !== 'legacy') {
    const trace = writeRedactedTrace(traceDir, 'remote-unsupported', {
      command: [sanitizeLauncherValue(bin), 'whoami', '--json'],
      transport: transport || null,
    });
    throw new GskillsError(
      'GSKILLS_REMOTE_UNSUPPORTED',
      'GBrain whoami --json reported an unsupported transport: ' + (transport || '(missing)') + '.',
      {
        fix: 'Upgrade GBrain CLI and connect with gbrain connect ... --install.',
        context: { gbrain_bin: sanitizeLauncherValue(bin), ...(trace ? { trace } : {}) },
      },
    );
  }

  // Optional programmatic identity/URL assertions require live whoami verification.
  const liveUrl = doc.mcp_url ?? doc.url ?? null;
  if (expectedUrl) {
    if (!liveUrl || normalizeUrlForCompare(liveUrl) !== normalizeUrlForCompare(expectedUrl)) {
      throw new GskillsError(
        'GSKILLS_REMOTE_AUTH_FAILED',
        'Remote GBrain URL mismatch: expected ' + redactUrlHost(expectedUrl) + ', got ' + (redactUrlHost(liveUrl) ?? '(unknown)') + '.',
        {
          fix: 'Re-link to the intended brain with gbrain connect ... --replace, then re-run install.',
          context: { gbrain_bin: sanitizeLauncherValue(bin), expected_url: redactUrlHost(expectedUrl), actual_url: redactUrlHost(liveUrl) },
        },
      );
    }
  }
  const livePrincipal = doc.principal ?? doc.client_id ?? doc.agent ?? doc.subject ?? null;
  if (expectedPrincipal) {
    if (!livePrincipal || String(livePrincipal).trim() !== String(expectedPrincipal).trim()) {
      throw new GskillsError(
        'GSKILLS_REMOTE_AUTH_FAILED',
        'Remote GBrain principal mismatch: expected "' + sanitizeLauncherValue(expectedPrincipal) + '", got "' + sanitizeLauncherValue(livePrincipal ?? '(unknown)') + '".',
        {
          fix: 'Re-link with gbrain connect ... --replace using credentials for the intended principal.',
          context: { gbrain_bin: sanitizeLauncherValue(bin) },
        },
      );
    }
  }

  let availableOperations = null;
  let capabilitiesStatus = 'unknown';
  let capabilitiesSource = 'unavailable';

  if (Array.isArray(doc.available_operations)) {
    availableOperations = [...new Set(doc.available_operations.map(String))].sort();
    capabilitiesStatus = 'verified';
    capabilitiesSource = 'whoami';
  } else {
    const fb = probeCapabilitiesFallback(bin, neededOps, { env: probeEnv, timeoutMs, root, traceDir, redactedHost });
    if (fb.ok) {
      availableOperations = fb.available_operations;
      capabilitiesStatus = 'verified';
      capabilitiesSource = 'capabilities-fallback';
    } else {
      availableOperations = null;
      capabilitiesStatus = 'unknown';
      capabilitiesSource = 'unavailable';
    }
  }

  const connId = computeRemoteConnectionId({
    mcpUrl: liveUrl ?? conn?.mcp_url ?? conn?.url ?? conn?.endpoint ?? null,
    clientId: doc.client_id ?? doc.principal ?? doc.agent ?? doc.subject ?? conn?.client_id ?? conn?.principal ?? conn?.agent ?? conn?.subject ?? null,
  });
  const receiptId = conn
    ? computeRemoteConnectionId({
        mcpUrl: conn.mcp_url ?? conn.url ?? conn.endpoint ?? null,
        clientId: conn.client_id ?? conn.principal ?? conn.agent ?? conn.subject ?? null,
      })
    : null;

  const directWrite = doc.direct_write && typeof doc.direct_write === 'object'
    ? { prefixes: Array.isArray(doc.direct_write.prefixes) ? doc.direct_write.prefixes.map(String) : null }
    : { prefixes: null };

  return {
    profile: 'remote',
    transport,
    probe: 'verified',
    gbrain_bin: bin,
    gbrain_root: root,
    remote_connection_id: connId,
    remote_receipt_id: receiptId,
    capabilities: {
      transport,
      scopes: Array.isArray(doc.scopes) ? doc.scopes.map(String) : [],
      profile: typeof doc.profile === 'string' ? doc.profile : null,
      surface: typeof doc.surface === 'string' ? doc.surface : null,
      write_source: doc.write_source ?? null,
      read_sources: Array.isArray(doc.read_sources) ? doc.read_sources.map(String) : [],
      read_shared: Boolean(doc.read_shared),
      direct_write: directWrite,
      available_operations: availableOperations,
      shared_skills: doc.shared_skills && typeof doc.shared_skills === 'object' ? doc.shared_skills : null,
      capabilities_status: capabilitiesStatus,
      capabilities_source: capabilitiesSource,
    },
    raw: doc,
  };
}

export function canReuseCachedRemote(state, { bin, connection } = {}) {
  if (!isRemoteProfile(state) || !state.remote_capabilities) return false;
  if (!bin) return false;
  const sameBin = !state.gbrain_bin || safeRealpath(bin) === safeRealpath(state.gbrain_bin);
  if (!sameBin) return false;
  const nextConnId = connection
    ? computeRemoteConnectionId({
        mcpUrl: connection.mcp_url ?? connection.url ?? connection.endpoint ?? null,
        clientId: connection.client_id ?? connection.principal ?? connection.agent ?? connection.subject ?? null,
      })
    : null;
  const expectedId = Object.hasOwn(state, 'remote_receipt_id')
    ? (state.remote_receipt_id ?? null)
    : (state.remote_connection_id ?? null);
  if (expectedId) {
    return Boolean(nextConnId && nextConnId === expectedId);
  }
  return !nextConnId;
}

export function reprobeRemoteForSync(paths, state, env = process.env, { srcDir = null, scheduled = false, log = () => {} } = {}) {
  if (!isRemoteProfile(state)) return { ok: true, skipped: true };
  const modesPath = path.join(srcDir ?? paths.app, 'brain-modes.json');
  const modes = fs.existsSync(modesPath) ? readJson(modesPath, null)?.skills ?? null : null;
  const neededOps = collectNeededRemoteOps(modes);
  const resolved = resolveGbrainBin({
    state,
    env,
    bunBin: paths.bunBin,
  });
  if (!resolved.ok) {
    throw new GskillsError(resolved.code, resolved.reason, { fix: resolved.fix });
  }
  try {
    const probeResult = probeGbrainCapabilities(resolved.bin, {
      env,
      gbrainRoot: resolved.gbrainRoot,
      connection: resolved.connection,
      neededOps,
      traceDir: paths.traces,
    });
    if (probeResult.profile !== 'remote') {
      throw new GskillsError(
        'GSKILLS_REMOTE_UNSUPPORTED',
        'Remote launcher at ' + sanitizeLauncherValue(resolved.bin) + ' reported transport "' + probeResult.transport + '" instead of oauth/legacy.',
        { fix: 'Run gskills link-brain to update the install profile.' },
      );
    }
    return {
      ok: true,
      reused_cached: false,
      wasUnverified: state.remote_probe === 'unverified',
      probeResult,
    };
  } catch (err) {
    const isTransient = err instanceof GskillsError && err.code === 'GSKILLS_REMOTE_UNREACHABLE';
    if (isTransient && scheduled && canReuseCachedRemote(state, { bin: resolved.bin, connection: resolved.connection })) {
      log('Warning: remote GBrain host unreachable during scheduled sync; reusing recorded remote capability snapshot.');
      return { ok: false, reused_cached: true, warning: err.message };
    }
    throw err;
  }
}

// GBrain's shared files beside its skill folders: the conventions folder and
// the brain filing rules, which skills carried from GBrain link to from their
// own folders. Each install places them beside gskills' skills: gskills' own copies, which match
// the GBrain release gskills.json names, and the rest of GBrain's conventions
// folder from the installed GBrain.
export const SHARED = ['conventions', '_brain-filing-rules.md'];

// The installed GBrain's conventions folder, or null when gbrain is a
// single-file build with no source beside it.
export function gbrainConventions(bin) {
  let dir;
  try { dir = path.dirname(fs.realpathSync(bin)); } catch { return null; }
  for (; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (readJson(path.join(dir, 'package.json'), {})?.name !== 'gbrain') continue;
    const conventions = path.join(dir, 'skills', 'conventions');
    return fs.existsSync(conventions) ? conventions : null;
  }
  return null;
}

export function gbrainVersion(bin, env) {
  const r = runGbrain(bin, ['--version'], { env, timeout: 60_000 });
  return r.status === 0 ? cleanVersion(r.stdout) : null;
}

export function belowFloor(version, floor) {
  return !version || compareVersions(version, floor) < 0;
}

// Whether gbrain setup connected this harness for the user, by its own record.
function setupRecorded(harness, env) {
  const paths = gskillsPaths(env);
  const dir = { 'claude-code': path.dirname(paths.claudeJson), codex: paths.codex }[harness];
  if (!dir) return false;
  let names = [];
  try { names = fs.readdirSync(dir); } catch {}
  return names.filter((n) => n.startsWith('.gbrain-connection-' + harness + '-') && n.endsWith('.json')).some((n) => {
    let r = null;
    try { r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch {}
    return r?.status === 'installed' && r.connection === 'local-stdio' && r.scope !== 'project' && path.resolve(String(r.gbrain_home)) === path.resolve(paths.gbrainDir);
  });
}

// The error document of a gbrain command run with --json, or null. It can be on
// either stream, with a notice such as "UPGRADE_AVAILABLE" on lines before it.
function gbrainError(r) {
  for (const text of [r.stdout, r.stderr]) {
    const s = String(text ?? '');
    for (const m of s.matchAll(/^\{/gm)) {
      const doc = tryParseJsonStrict(s.slice(m.index, s.lastIndexOf('}') + 1));
      if (typeof doc?.code === 'string') return doc;
    }
  }
  return null;
}

export class Gbrain {
  constructor(bin, env) { this.bin = bin; this.env = env; }

  run(args, opts = {}) { return runGbrain(this.bin, args, { env: this.env, ...opts }); }

  configGet(key) {
    const r = this.run(['config', 'get', key]);
    if (r.status !== 0) return undefined;
    const t = r.stdout.trim();
    try { return JSON.parse(t); } catch { return t; }
  }

  // The value of a key, or undefined when GBrain says it isn't set. Any other
  // failure throws, so a caller never writes over a value it couldn't read.
  configRead(key) {
    const r = this.run(['config', 'get', key]);
    if (r.status !== 0 && /config key not found/i.test(r.stderr)) return undefined;
    if (r.status !== 0) throw new Error(('gbrain config get ' + key + ' failed: ' + r.stderr + r.stdout).trim());
    const t = r.stdout.trim();
    try { return JSON.parse(t); } catch { return t; }
  }

  configSet(key, value) {
    const r = this.run(['config', 'set', key, value]);
    if (r.status !== 0) throw new Error(('gbrain config set ' + key + ' failed: ' + r.stderr + r.stdout).trim());
  }

  // Where gbrain setup has already connected the harness, only the skill resolver
  // is touched: a full setup without the person's own flags would change theirs,
  // such as hooks they declined with --no-hooks or a source they named. The same
  // goes for a harness that reaches GBrain over HTTP: that connection has no such
  // record, and GBrain refuses the full setup before it writes anything.
  setup(harness) {
    const attempt = (only) => this.run(['setup', harness, ...only, '--skill-loading', 'resolve', '--json'], { env: { ...this.env, GSKILLS_INSTALLING: '1' }, timeout: 600_000 });
    let only = setupRecorded(harness, this.env) ? ['--skills-index-only'] : [];
    let r = attempt(only);
    if (!only.length && r.status !== 0 && gbrainError(r)?.code === 'setup_hosted_connection') {
      only = ['--skills-index-only'];
      r = attempt(only);
    }
    let doc = null;
    try { doc = JSON.parse(r.stdout); } catch {}
    const status = doc?.skill_resolver?.status;
    const ok = r.status === 0 && doc && doc.skill_resolver?.mode === 'on' && status && !doc.skill_resolver?.error;
    if (!ok) {
      const command = ['gbrain setup', harness, ...only, '--skill-loading resolve'].join(' ');
      const err = gbrainError(r);
      const tail = err?.message
        ? [err.code + ': ' + err.message, err.suggestion].filter(Boolean).join(' ')
        : (r.stderr || r.stdout || '').trim().split('\n').slice(-6).join(' | ');
      throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', '"' + command + '" did not turn the skill resolver on.', {
        fix: command + ' --dry-run   (to see why), then run the installer again',
        cause: new Error(tail || 'exit ' + r.status),
      });
    }
    return doc;
  }

  pinAdd(id, catalog, line, cls, brief) {
    const args = ['skills', 'pin', 'add', id, '--catalog', catalog];
    if (cls) args.push('--class', cls);
    if (brief) args.push('--brief');
    if (line) args.push('--line', line);
    const r = this.run(args);
    if (r.status !== 0) throw new Error(('gbrain skills pin add ' + id + ' --catalog ' + catalog + ': ' + r.stderr + r.stdout).trim());
  }

  pinRemove(id, catalog) {
    return this.run(['skills', 'pin', 'remove', id, '--catalog', catalog]).status === 0;
  }

  // A catalog's pins as GBrain lists them, with the ones its token cap leaves
  // out of the pinned block (cut).
  pinList(catalog) {
    const r = this.run(['skills', 'pin', 'list', '--catalog', catalog, '--json']);
    let doc = null;
    try { doc = JSON.parse(r.stdout); } catch {}
    if (r.status !== 0 || !Array.isArray(doc?.pins)) throw new Error(('gbrain skills pin list --catalog ' + catalog + ' --json: ' + (r.stderr || r.stdout)).trim() || 'exit ' + r.status);
    return { pins: doc.pins.filter((p) => typeof p?.name === 'string'), cut: Array.isArray(doc.cut) ? doc.cut : [] };
  }
}
