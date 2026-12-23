import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  codexTrustPrefix,
  dispatcherScript,
  editCodexHooks,
  hooksWired as wired,
  isSkillResolverCommand,
  validateCodexHooks,
} from '../core/hooks.js';
import { normalizeInstallProfile, usesLocalResolver } from './profile.mjs';

function splitShellWords(cmd) {
  if (typeof cmd !== 'string') return null;
  const out = [];
  let cur = '';
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < cmd.length) { cur += cmd[++i]; continue; }
      if (ch === '"') quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; hasToken = true; continue; }
    if (ch === '\\' && i + 1 < cmd.length) { cur += cmd[++i]; hasToken = true; continue; }
    if (/\s/.test(ch)) {
      if (hasToken) { out.push(cur); cur = ''; hasToken = false; }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (quote !== null) return null;
  if (hasToken) out.push(cur);
  return out;
}
import { GskillsError } from './errors.mjs';
import { cleanVersion, readJson, run, sha256, which } from './util.mjs';

// Codex loads gskills by path through GBrain's resolver
// (skills.resolver.per_harness.codex.dirs), so the skills stay out of Codex's
// own skill listing and keep their plain names.
export const CATALOG = 'codex-user';

function isExecutable(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
}

function safeRealpath(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function probeCodexBinary(binPath, env = process.env) {
  if (!binPath || !isExecutable(binPath)) {
    return { found: false, path: null, realpath: null, version: null, exit_code: null, stderr: '' };
  }
  const r = run(binPath, ['--version'], { env, timeout: 60_000 });
  const version = r.status === 0 ? (cleanVersion(r.stdout) ?? 'unknown') : null;
  return {
    found: true,
    path: binPath,
    realpath: safeRealpath(binPath),
    version,
    exit_code: r.status ?? null,
    stderr: String(r.stderr ?? '').trim().slice(0, 240),
  };
}

function findAppBundledCodex(env = process.env, opts = {}) {
  const explicitBin = opts.appBinaryPath ?? env.GSKILLS_CODEX_APP_BIN;
  if (explicitBin !== undefined) {
    const trimmed = String(explicitBin).trim();
    if (!trimmed || trimmed === 'none' || trimmed === 'off') return null;
    return isExecutable(trimmed) ? trimmed : null;
  }
  const explicitApp = opts.appBundlePath ?? env.GSKILLS_CODEX_APP_PATH;
  const subpaths = [
    path.join('Contents', 'Resources', 'codex'),
    path.join('Contents', 'MacOS', 'codex'),
    path.join('Contents', 'Resources', 'app', 'bin', 'codex'),
  ];
  if (explicitApp) {
    for (const rel of subpaths) {
      const cand = path.join(explicitApp, rel);
      if (isExecutable(cand)) return cand;
    }
    return null;
  }
  const home = env.HOME || os.homedir();
  const appRoots = [
    '/Applications/Codex.app',
    path.join(home, 'Applications', 'Codex.app'),
  ];
  for (const root of appRoots) {
    for (const rel of subpaths) {
      const cand = path.join(root, rel);
      if (isExecutable(cand)) return cand;
    }
  }
  return null;
}

export function detectCodexBinaries(env = process.env, opts = {}) {
  const shellBin = opts.shellBinaryPath ?? which('codex', env);
  const appBin = findAppBundledCodex(env, opts);
  const shellCli = probeCodexBinary(shellBin, env);
  const appBundled = probeCodexBinary(appBin, env);
  const bothFound = shellCli.found && appBundled.found;
  const sameBinary = Boolean(bothFound && shellCli.realpath === appBundled.realpath);
  const versionsDiffer = Boolean(bothFound && shellCli.version !== appBundled.version);
  const pathsDiffer = Boolean(bothFound && !sameBinary);
  return {
    shell_cli: shellCli,
    app_bundled: appBundled,
    same_binary: sameBinary,
    versions_differ: versionsDiffer,
    paths_differ: pathsDiffer,
    differ: versionsDiffer || pathsDiffer,
  };
}

export function codexVersion(env) {
  const bin = which('codex', env);
  if (!bin) return null;
  const r = run(bin, ['--version'], { env, timeout: 60_000 });
  return r.status === 0 ? cleanVersion(r.stdout) ?? 'unknown' : null;
}

export function codexTouched(paths) {
  return [paths.codexHooks, paths.codexConfig, path.join(paths.codex, 'AGENTS.md'), path.join(paths.codex, '.gbrain-connection-codex-gbrain.json')];
}

export function writeHooks(paths, bun, stateRoot) {
  try {
    editCodexHooks(paths.codexHooks, paths.codexConfig, { home: paths.gskills, app: paths.app, bun, stateRoot });
  } catch (cause) {
    throw new GskillsError('GSKILLS_HOOKS_FAILED', 'Could not update ' + paths.codexHooks + ': ' + cause.message, { cause, fix: 'Check the hook and config files, then run the installer again' });
  }
}

export function removeHooks(paths) {
  if (fs.existsSync(paths.codexHooks)) editCodexHooks(paths.codexHooks, paths.codexConfig, { app: paths.app, home: paths.gskills }, true);
}

export function hooksWired(paths) {
  return wired(paths.codexHooks, 'codex', { app: paths.app });
}

function readCodexHookApprovals(configPath) {
  const approvals = new Map();
  let raw;
  try { raw = fs.readFileSync(configPath, 'utf8'); } catch { return { present: false, approvals, hasTrustedHash: false, parseError: false }; }
  const hasTrustedHash = /trusted_hash\s*=/.test(raw);
  try {
    if (typeof globalThis.Bun?.TOML?.parse === 'function') {
      const doc = globalThis.Bun.TOML.parse(raw);
      const stateTable = doc?.hooks?.state;
      if (stateTable && typeof stateTable === 'object') {
        for (const [hookKey, val] of Object.entries(stateTable)) {
          if (!val || typeof val !== 'object') continue;
          const row = new Map();
          for (const [k, v] of Object.entries(val)) row.set(k, v);
          approvals.set(hookKey, row);
        }
      }
      return { present: true, approvals, hasTrustedHash, parseError: false };
    }
    // Minimal TOML [hooks.state."..."] fallback when invoked under Node.
    let currentKey = null;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('[')) {
        const m = /^\[\s*hooks\.state\.(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*\]/.exec(trimmed);
        if (m) {
          currentKey = m[1] !== undefined ? JSON.parse('"' + m[1] + '"') : m[2];
          if (!approvals.has(currentKey)) approvals.set(currentKey, new Map());
        } else {
          currentKey = null;
        }
        continue;
      }
      if (!currentKey) continue;
      const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(trimmed);
      if (!kv) continue;
      const valRaw = kv[2].replace(/\s+#.*$/, '').trim();
      let val;
      if (valRaw === 'true') val = true;
      else if (valRaw === 'false') val = false;
      else if (valRaw.startsWith("'") && valRaw.endsWith("'")) val = valRaw.slice(1, -1);
      else { try { val = JSON.parse(valRaw); } catch { val = valRaw; } }
      approvals.get(currentKey).set(kv[1], val);
    }
    return { present: true, approvals, hasTrustedHash, parseError: false };
  } catch {
    return { present: true, approvals, hasTrustedHash, parseError: true };
  }
}

function expectedHookHash(event, group, handlerEntry, command) {
  const label = event === 'SessionStart' ? 'session_start' : 'user_prompt_submit';
  const handler = {
    ...(handlerEntry.additionalContextLimit !== undefined && handlerEntry.additionalContextLimit !== 2500
      ? { additionalContextLimit: handlerEntry.additionalContextLimit }
      : {}),
    async: handlerEntry.async ?? false,
    command,
    ...(handlerEntry.statusMessage !== undefined ? { statusMessage: handlerEntry.statusMessage } : {}),
    timeout: Math.max(1, handlerEntry.timeout ?? 600),
    type: 'command',
  };
  const identity = {
    event_name: label,
    hooks: [handler],
    ...(event === 'SessionStart' && group.matcher != null ? { matcher: group.matcher } : {}),
  };
  return 'sha256:' + sha256(JSON.stringify(identity));
}

// Read-only inspection of Codex hooks wiring & approval state. Never writes or
// auto-approves hooks.
export function inspectCodexHookApproval(paths, env = process.env) {
  const isWired = hooksWired(paths);
  if (!isWired) {
    return {
      wired: false,
      approved: false,
      approval_status: 'not_wired',
      total_hooks: 0,
      approved_hooks: 0,
      approved_events: [],
      pending_events: [],
      hooks_file: paths.codexHooks,
      config_file: paths.codexConfig,
    };
  }
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(paths.codexHooks, 'utf8'));
    validateCodexHooks(doc);
  } catch {
    return {
      wired: true,
      approved: false,
      approval_status: 'unapproved',
      total_hooks: 0,
      approved_hooks: 0,
      approved_events: [],
      pending_events: [],
      hooks_file: paths.codexHooks,
      config_file: paths.codexConfig,
    };
  }

  const parsed = readCodexHookApprovals(paths.codexConfig);
  const prefixes = [...new Set([
    path.resolve(paths.codexHooks),
    codexTrustPrefix(paths.codexHooks, env),
    codexTrustPrefix(paths.codexHooks, { ...env, CODEX_HOME: paths.codex }),
  ])];

  let totalHooks = 0;
  let approvedHooks = 0;
  const approvedEvents = new Set();
  const pendingEvents = new Set();

  for (const event of ['UserPromptSubmit', 'SessionStart']) {
    const label = event === 'SessionStart' ? 'session_start' : 'user_prompt_submit';
    const groups = doc.hooks?.[event] ?? [];
    for (const [gi, g] of groups.entries()) {
      for (const [hi, h] of (g.hooks ?? []).entries()) {
        if (h?.type !== 'command') continue;
        const cmd = process.platform === 'win32' ? (h.commandWindows ?? h.command_windows ?? h.command) : h.command;
        const sub = event === 'SessionStart' ? 'session-start' : 'user-prompt';
        const words = typeof cmd === 'string' ? splitShellWords(cmd) : null;
        const script = words ? dispatcherScript(words, sub, 'codex') : null;
        const isOurs = Boolean(script && path.resolve(script) === path.resolve(path.join(paths.app, 'hooks', 'gskills-hook.mjs'))) || isSkillResolverCommand(cmd);
        if (!isOurs) continue;
        totalHooks += 1;
        const wantHash = expectedHookHash(event, g, h, cmd);
        let matched = false;
        for (const prefix of prefixes) {
          const entry = parsed.approvals.get(prefix + ':' + label + ':' + gi + ':' + hi);
          if (entry && entry.get('enabled') !== false && entry.get('trusted_hash') === wantHash) {
            matched = true;
            break;
          }
        }
        if (matched) {
          approvedHooks += 1;
          approvedEvents.add(event);
        } else {
          pendingEvents.add(event);
        }
      }
    }
  }

  let approvalStatus = 'unapproved';
  let approved = false;
  if (parsed.parseError && parsed.hasTrustedHash) {
    approvalStatus = 'unverified';
    approved = null;
  } else if (totalHooks > 0 && approvedHooks === totalHooks) {
    approvalStatus = 'approved';
    approved = true;
  } else if (approvedHooks > 0) {
    approvalStatus = 'partially_approved';
    approved = false;
  }

  return {
    wired: true,
    approved,
    approval_status: approvalStatus,
    total_hooks: totalHooks,
    approved_hooks: approvedHooks,
    approved_events: [...approvedEvents].sort(),
    pending_events: [...pendingEvents].sort(),
    hooks_file: paths.codexHooks,
    config_file: paths.codexConfig,
  };
}

export function inspectCodexIndex(paths, state, env = process.env, { catalogStatusResult = null } = {}) {
  const profile = normalizeInstallProfile(state);
  const localResolver = usesLocalResolver(state);
  const stateRoot = state?.resolver_state_root ?? (localResolver ? paths.gskills : paths.gbrainDir);
  const catalogDir = path.join(stateRoot, 'skill-index', CATALOG);
  const receiptFile = path.join(catalogDir, 'receipt.json');
  const indexFile = path.join(catalogDir, 'index.bin');
  const staleStamp = fs.existsSync(path.join(catalogDir, 'stale.stamp'));
  const managedCount = Object.keys(state?.skills ?? {}).length;
  const skippedCount = (state?.skipped ?? []).length;
  let receipt = null;
  try { receipt = readJson(receiptFile, null); } catch {}
  const receiptPresent = Boolean(receipt && typeof receipt === 'object');
  const rawSkillCount = receipt?.catalog?.skill_count ?? receipt?.skill_count;
  const indexedCount = typeof rawSkillCount === 'number' ? rawSkillCount : null;

  const expectedHash = typeof receipt?.index?.index_hash === 'string' && receipt.index.index_hash
    ? receipt.index.index_hash
    : null;
  const requireIndexBin = localResolver || Boolean(expectedHash);
  const indexPresent = fs.existsSync(indexFile);
  let indexVerified = false;
  if (receiptPresent) {
    if (requireIndexBin) {
      if (indexPresent && expectedHash) {
        try {
          indexVerified = sha256(fs.readFileSync(indexFile)) === expectedHash;
        } catch {
          indexVerified = false;
        }
      }
    } else {
      indexVerified = true;
    }
  }

  let status = 'ok';
  let staleReason = null;
  if (!receiptPresent) {
    status = 'missing';
    staleReason = indexPresent ? 'receipt_missing' : 'index_missing';
  } else if (requireIndexBin && !indexPresent) {
    status = 'missing';
    staleReason = 'index_missing';
  } else if (requireIndexBin && !indexVerified) {
    status = 'corrupt';
    staleReason = expectedHash ? 'index_hash_mismatch' : 'receipt_missing_index_hash';
  } else if (catalogStatusResult && catalogStatusResult.present === false) {
    status = 'missing';
    staleReason = catalogStatusResult.stale_reason ?? 'index_missing';
    indexVerified = false;
  } else if (catalogStatusResult && catalogStatusResult.index_verified === false) {
    status = 'corrupt';
    staleReason = catalogStatusResult.stale_reason ?? 'index_hash_mismatch';
    indexVerified = false;
  } else if (catalogStatusResult && catalogStatusResult.fresh === false) {
    status = 'stale';
    staleReason = catalogStatusResult.stale_reason ?? 'source_changed';
  } else if (staleStamp) {
    status = 'stale';
    staleReason = 'stale_stamp';
  } else if (indexedCount === null || indexedCount < managedCount) {
    status = 'stale';
    staleReason = 'skill_count_mismatch';
  }

  const healthy = status === 'ok';
  const stale = status === 'stale' || status === 'corrupt' || (status === 'missing' && receiptPresent);
  return {
    catalog: CATALOG,
    mode: profile,
    state_root: stateRoot,
    receipt_file: receiptFile,
    index_file: indexFile,
    receipt_present: receiptPresent,
    index_present: indexPresent,
    index_verified: indexVerified,
    managed_count: managedCount,
    skipped_count: skippedCount,
    indexed_count: indexedCount,
    healthy,
    stale,
    stale_reason: staleReason,
    status,
  };
}

export function classifyGuardEnforcement(guard) {
  if (!guard) return { mode: 'unknown', enforced_entries: 0, servers_guarded: 0, state: 'unknown', reason: null };
  const entries = Array.isArray(guard.configured) ? guard.configured.length : 0;
  const servers = Array.isArray(guard.servers) ? guard.servers.length : 0;
  let mode = 'reminder_only';
  if (guard.state === 'off') mode = 'off';
  else if (guard.state === 'asks_first') mode = 'enforced';
  else if (guard.state === 'partly' && entries > 0) mode = 'partially_enforced';
  else mode = 'reminder_only';
  return {
    mode,
    state: guard.state ?? 'unknown',
    enforced_entries: entries,
    servers_guarded: servers,
    reason: guard.reason ?? (guard.gaps?.length ? guard.gaps[0].reason : null),
    gaps_count: Array.isArray(guard.gaps) ? guard.gaps.length : 0,
  };
}

export function inspectCodexStatus(paths, state, env = process.env, { guard = null, binaries = null, catalogStatusResult = null } = {}) {
  const binReport = binaries ?? detectCodexBinaries(env);
  const indexReport = inspectCodexIndex(paths, state, env, { catalogStatusResult });
  const hooksReport = inspectCodexHookApproval(paths, env);
  const guardReport = classifyGuardEnforcement(guard);
  return {
    binaries: binReport,
    skills: {
      managed_count: indexReport.managed_count,
      skipped_count: indexReport.skipped_count,
      index: indexReport,
    },
    hooks: hooksReport,
    guard: guardReport,
  };
}

export function formatCodexStatusLines(report, { indent = '  ' } = {}) {
  const lines = [];
  const { binaries, skills, hooks, guard } = report;
  if (binaries.differ) {
    lines.push(
      indent + 'codex binaries differ: shell CLI ' + (binaries.shell_cli.version ?? 'unknown') + ' (' + binaries.shell_cli.path + ')' +
      ' vs app-bundled ' + (binaries.app_bundled.version ?? 'unknown') + ' (' + binaries.app_bundled.path + ')',
    );
  } else if (binaries.shell_cli.found && binaries.app_bundled.found) {
    lines.push(
      indent + 'codex binary: ' + (binaries.shell_cli.version ?? 'unknown') + ' (' + binaries.shell_cli.path + ', matches app-bundled)',
    );
  } else if (binaries.shell_cli.found) {
    lines.push(indent + 'codex shell CLI: ' + (binaries.shell_cli.version ?? 'unknown') + ' (' + binaries.shell_cli.path + ')');
  } else if (binaries.app_bundled.found) {
    lines.push(indent + 'codex app-bundled binary: ' + (binaries.app_bundled.version ?? 'unknown') + ' (' + binaries.app_bundled.path + ')');
  }

  const idx = skills.index;
  const idxText = idx.status === 'ok'
    ? ('index ok (' + idx.indexed_count + ' indexed in ' + idx.catalog + ')')
    : ('index ' + idx.status + ' (' + (idx.stale_reason ? idx.stale_reason + ' in ' : '') + idx.catalog + ')');
  lines.push(
    indent + 'codex skills: ' + skills.managed_count + ' installed (' + skills.skipped_count + ' skipped), ' + idxText,
  );

  const wireText = hooks.wired ? 'wired' : 'not wired';
  const approvalText = {
    approved: 'approved (' + hooks.approved_hooks + '/' + hooks.total_hooks + ')',
    partially_approved: 'partially approved (' + hooks.approved_hooks + '/' + hooks.total_hooks + '; approve remaining in Codex /hooks)',
    unapproved: 'unapproved (pending approval in Codex /hooks)',
    unverified: 'unverified (check Codex /hooks)',
    not_wired: 'not applicable (hooks not wired)',
  }[hooks.approval_status] ?? hooks.approval_status;
  lines.push(indent + 'codex hooks: ' + wireText + '; hooks approval: ' + approvalText);

  const guardLabel = {
    enforced: 'enforced (' + guard.enforced_entries + ' entries on ' + guard.servers_guarded + ' server' + (guard.servers_guarded === 1 ? '' : 's') + ')',
    partially_enforced: 'partially enforced (' + guard.enforced_entries + ' entries on ' + guard.servers_guarded + ' server' + (guard.servers_guarded === 1 ? '' : 's') + (guard.reason ? '; ' + guard.reason : '') + ')',
    reminder_only: 'reminder-only' + (guard.reason ? ' (' + guard.reason + ')' : ''),
    off: 'off' + (guard.reason ? ' (' + guard.reason + ')' : ''),
  }[guard.mode] ?? guard.mode;
  lines.push(indent + 'codex guard: ' + guardLabel);

  return lines;
}
