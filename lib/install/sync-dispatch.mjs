// Strictly proposal-only, confined Stage-2 dispatch engine for `gskills sync --dispatch`.
// Holds ONLY sync.lock during child LLM execution (never install.lock), isolates each
// attempt into a whole-file privacy-screened disposable directory under
// ~/.gskills/sync/attempts/<attempt_id>/, snapshots live skill folders before/after
// exit, validates proposed merges deterministically (merge-core check + auditLayer1 +
// yours_digest recheck), and stages verified candidates (B1 default) or delegates to
// deterministic apply (--auto-apply-merges).

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as claude from './claude.mjs';
import { GskillsError } from './errors.mjs';
import { homeCommand } from './main.mjs';
import { folderDigest, gskillsTreeDigest, validSkillName, validateMergedCandidate } from './merge-core.mjs';
import { buildSyncContextPacket, CONTEXT_MAX_SKILLS, redactText, screenDirForSecrets } from './sync-context.mjs';
import { acquireSyncLock, isValidSyncId, readSyncState, syncPaths, updateSyncState } from './sync-state.mjs';
import { usesLocalResolver } from './profile.mjs';
import { readJson, which, writeJson } from './util.mjs';

export const DEFAULT_DISPATCH_TIMEOUT_MS = 180_000;
export const MAX_ITEM_ATTEMPTS = 2;
const MERGE_DISPATCH_KINDS = new Set(['merge_clash', 'merge_base_unknown']);
const APPROVAL_STALL_RE = /(?:approve this|allow tool|do you want to proceed|\[y\/n\]|permission required|waiting for approval|confirm execution|press enter to approve)/i;

const rmForce = (p) => fs.rmSync(p, { recursive: true, force: true });
const copyDir = (src, dst) => fs.cpSync(src, dst, { recursive: true });

function utcDateKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function snapshotLiveSkillDirs(paths, state, skills) {
  const snap = new Map();
  const ocWs = usesLocalResolver(state) ? state?.harnesses?.openclaw?.standalone_workspace : null;
  const claudeRoot = state?.harnesses?.['claude-code'] ? claude.pluginSkills(paths) : null;
  const gbDir = state?.harnesses?.['grok-bot']?.workflows_dir ?? null;
  const gbInstalled = state?.harnesses?.['grok-bot']?.installed ?? null;
  for (const skill of skills) {
    const dirs = [path.join(paths.skills, skill)];
    if (claudeRoot) dirs.push(path.join(claudeRoot, skill));
    if (ocWs) dirs.push(path.join(ocWs, 'skills', skill));
    if (gbDir && gbInstalled?.[skill]) dirs.push(path.join(gbDir, skill));
    for (const d of dirs) {
      const lst = fs.lstatSync(d, { throwIfNoEntry: false });
      if (!lst) snap.set(d, 'ABSENT');
      else if (lst.isSymbolicLink()) snap.set(d, 'LINK:' + fs.readlinkSync(d));
      else if (lst.isDirectory()) snap.set(d, 'DIR:' + gskillsTreeDigest(d) + ':' + folderDigest(d));
      else snap.set(d, 'OTHER:' + lst.size);
    }
  }
  return snap;
}

function diffLiveSnapshots(before, after) {
  const changed = [];
  for (const [d, val] of before.entries()) {
    if (after.get(d) !== val) changed.push(d);
  }
  return changed;
}

export function resolveDispatchAdapter({ requested = 'auto', dispatchCmd = null, syncConfig = null, env = process.env, allowUnmeteredBudget = false, remainingUsd = null }) {
  const custom = dispatchCmd ?? syncConfig?.dispatch_cmd ?? null;
  if (custom && (requested === 'auto' || requested === 'custom')) {
    return { ok: true, id: 'custom', metered: true, cmd: custom };
  }
  const norm = String(requested || 'auto').trim().toLowerCase();
  const want = norm === 'claude' ? 'claude-code' : norm;
  const dailyCapUsd = Number(syncConfig?.daily_cap_usd ?? 1.5);
  const rawBound = remainingUsd !== null && Number.isFinite(remainingUsd)
    ? Math.min(0.5, Math.max(0, remainingUsd))
    : Math.min(0.5, dailyCapUsd > 0 ? dailyCapUsd : 0.5);
  const perRunUsd = Math.max(0.01, Math.floor(rawBound * 100) / 100);

  if (['hermes', 'grok', 'muse', 'openclaw', 'grok-bot'].includes(want)) {
    return {
      ok: false,
      code: 'GSKILLS_SYNC_NO_ADAPTER',
      reason: 'Harness "' + want + '" does not have a verified restricted-flag headless dispatch adapter; use gskills sync --context or --dispatch-cmd.',
    };
  }

  const claudeBin = which('claude', env);
  const codexBin = which('codex', env);

  if (want === 'claude-code' || (want === 'auto' && claudeBin)) {
    if (!claudeBin) return { ok: false, code: 'GSKILLS_SYNC_NO_ADAPTER', reason: 'claude CLI not found on PATH.' };
    return {
      ok: true,
      id: 'claude-code',
      metered: true,
      bin: claudeBin,
      args: ['-p', '--no-session-persistence', '--output-format', 'stream-json', '--verbose', '--max-turns', '8', '--max-budget-usd', String(perRunUsd.toFixed(2)), '--allowedTools', 'Read,Edit,Write', '--disallowedTools', 'Bash,WebFetch,WebSearch'],
      perRunUsd,
    };
  }

  if (want === 'codex' || (want === 'auto' && codexBin)) {
    if (!codexBin) return { ok: false, code: 'GSKILLS_SYNC_NO_ADAPTER', reason: 'codex CLI not found on PATH.' };
    if (dailyCapUsd > 0 && !allowUnmeteredBudget) {
      return {
        ok: false,
        code: 'GSKILLS_SYNC_NO_ADAPTER',
        unmetered_refused: true,
        reason: 'Codex CLI does not support a native hard USD budget cap (configured daily_cap_usd=' + dailyCapUsd + '); pass --allow-unmetered-budget or configure --dispatch-cmd.',
      };
    }
    return {
      ok: true,
      id: 'codex',
      metered: false,
      bin: codexBin,
      args: ['exec', '--json', '--skip-git-repo-check', '-s', 'workspace-write', '-C', '__WORKDIR__', '-'],
      perRunUsd: 0,
    };
  }

  return {
    ok: false,
    code: 'GSKILLS_SYNC_NO_ADAPTER',
    reason: 'No supported headless dispatch adapter found (configure --dispatch-cmd or install claude/codex CLI).',
  };
}

function collectBinRoBindDirs(binPath, homeDir, env) {
  const dirs = new Set();
  const normHome = homeDir ? path.resolve(homeDir) : null;
  const sysCovered = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt'];
  const sensitiveHome = normHome ? ['.ssh', '.aws', '.gnupg', '.kube'].map((s) => path.join(normHome, s)) : [];
  const canAdd = (d) => {
    if (!d) return false;
    const r = path.resolve(d);
    if (r === '/' || (normHome && r === normHome)) return false;
    if (sysCovered.some((s) => r === s || r.startsWith(s + '/'))) return false;
    if (sensitiveHome.some((s) => r === s || r.startsWith(s + '/'))) return false;
    return true;
  };
  const addBinaryTree = (candidate, depth = 0) => {
    if (!candidate) return;
    const abs = path.resolve(candidate);
    const absDir = path.dirname(abs);
    if (canAdd(absDir)) dirs.add(absDir);
    let real = abs;
    try { real = fs.realpathSync(abs); } catch {}
    const realDir = path.dirname(real);
    if (canAdd(realDir)) dirs.add(realDir);
    // Include package/version root when binary lives under bin/, versions/, or node_modules/.
    const parts = real.split(path.sep);
    const rootMarkers = new Set(['node_modules', 'versions', '.nvm', '.fnm', '.volta', '.bun', '.asdf', '.mise', '.npm-global', 'Cellar']);
    for (let i = parts.length - 2; i >= 1; i--) {
      if (rootMarkers.has(parts[i])) {
        const rootDir = parts.slice(0, i + 1).join(path.sep) || '/';
        if (canAdd(rootDir)) dirs.add(rootDir);
        break;
      }
    }
    const parentOfRealDir = path.dirname(realDir);
    if (path.basename(realDir) === 'bin' && canAdd(parentOfRealDir)) {
      dirs.add(parentOfRealDir);
    }
    // If real binary is a shebang script, also bind the interpreter binary read-only.
    if (depth === 0) {
      try {
        const fd = fs.openSync(real, 'r');
        const buf = Buffer.alloc(160);
        const n = fs.readSync(fd, buf, 0, 160, 0);
        fs.closeSync(fd);
        const firstLine = buf.subarray(0, n).toString('utf8').split(/\r?\n/)[0] ?? '';
        if (firstLine.startsWith('#!')) {
          const tokens = firstLine.slice(2).trim().split(/\s+/);
          let interp = tokens[0] ?? '';
          if (path.basename(interp) === 'env' && tokens[1]) {
            interp = which(tokens[1], env) ?? '';
          }
          if (interp && path.isAbsolute(interp)) addBinaryTree(interp, 1);
        }
      } catch {}
    }
  };
  addBinaryTree(binPath, 0);
  return [...dirs];
}

export function wrapBuiltinWithSandbox(bin, args, { attemptDir, env = process.env, platform = process.platform, adapterId = null } = {}) {
  const homeDir = env?.HOME || os.homedir();
  const harnessStateDirs = [];
  if (adapterId === 'claude-code' || !adapterId) {
    const cDir = env?.CLAUDE_CONFIG_DIR || (homeDir ? path.join(homeDir, '.claude') : null);
    if (cDir && fs.existsSync(cDir)) harnessStateDirs.push(cDir);
    const cJson = homeDir ? path.join(homeDir, '.claude.json') : null;
    if (cJson && fs.existsSync(cJson)) harnessStateDirs.push(cJson);
  }
  if (adapterId === 'codex' || !adapterId) {
    const xDir = env?.CODEX_HOME || (homeDir ? path.join(homeDir, '.codex') : null);
    if (xDir && fs.existsSync(xDir)) harnessStateDirs.push(xDir);
  }

  if (platform === 'linux' && which('bwrap', env)) {
    const bwrapArgs = [
      '--unshare-pid',
      '--unshare-ipc',
      '--unshare-uts',
      '--new-session',
      '--die-with-parent',
      '--dev', '/dev',
      '--proc', '/proc',
      '--tmpfs', '/tmp',
    ];
    for (const sysDir of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt']) {
      bwrapArgs.push('--ro-bind-try', sysDir, sysDir);
    }
    // Preserve DNS resolution on systemd-resolved hosts where /etc/resolv.conf symlinks into /run/systemd/resolve, without exposing host sockets in /run.
    const dnsRoDirs = new Set(['/run/systemd/resolve']);
    try {
      const realResolv = fs.realpathSync('/etc/resolv.conf');
      const resolvDir = path.dirname(realResolv);
      if (resolvDir.startsWith('/run/') || resolvDir.startsWith('/var/run/')) {
        dnsRoDirs.add(resolvDir);
      }
    } catch {}
    for (const dnsDir of dnsRoDirs) {
      bwrapArgs.push('--ro-bind-try', dnsDir, dnsDir);
    }
    for (const binRoDir of collectBinRoBindDirs(bin, homeDir, env)) {
      bwrapArgs.push('--ro-bind-try', binRoDir, binRoDir);
    }
    // Mount harness config/auth state strictly read-only so a prompt-injected child cannot persist config/hook tampering.
    for (const stDir of harnessStateDirs) {
      bwrapArgs.push('--ro-bind-try', stDir, stDir);
    }
    // Mount attemptDir AFTER --tmpfs /tmp so attempt dirs under /tmp remain visible and writable!
    bwrapArgs.push('--bind', attemptDir, attemptDir, '--', bin, ...args);
    return {
      sandboxed: true,
      sandboxKind: 'bwrap',
      cmd: which('bwrap', env),
      cmdArgs: bwrapArgs,
    };
  }
  if (platform === 'darwin' && which('sandbox-exec', env)) {
    const escStr = (p) => String(p).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const allowWrites = [
      '(subpath "' + escStr(attemptDir) + '")',
      '(literal "/dev/null")',
    ];
    const allowedReadTargets = [
      attemptDir,
      ...harnessStateDirs,
      ...collectBinRoBindDirs(bin, homeDir, env),
    ];
    const allowHomeReads = allowedReadTargets.map((d) => '(subpath "' + escStr(d) + '")');
    // Allow file-read-metadata along every ancestor chain from homeDir to each allowed subpath so stat/realpath lookups succeed under Seatbelt.
    const ancestorMeta = new Set();
    if (homeDir) {
      const normHome = path.resolve(homeDir);
      ancestorMeta.add(normHome);
      for (const target of allowedReadTargets) {
        let cur = path.dirname(path.resolve(target));
        while (cur && cur.startsWith(normHome + path.sep)) {
          ancestorMeta.add(cur);
          const next = path.dirname(cur);
          if (next === cur) break;
          cur = next;
        }
      }
    }
    const allowMetaLiterals = [...ancestorMeta].map((d) => '(literal "' + escStr(d) + '")').join(' ');
    const homeReadPolicy = homeDir
      ? '(deny file-read* (subpath "' + escStr(homeDir) + '"))' +
        '(allow file-read-metadata ' + allowMetaLiterals + ')' +
        '(allow file-read* ' + allowHomeReads.join(' ') + ')'
      : '';
    const profile = '(version 1)(allow default)' +
      homeReadPolicy +
      '(deny file-write*)(allow file-write* ' + allowWrites.join(' ') + ')';
    return {
      sandboxed: true,
      sandboxKind: 'sandbox-exec',
      cmd: which('sandbox-exec', env),
      cmdArgs: ['-p', profile, bin, ...args],
    };
  }
  return { sandboxed: false, sandboxKind: null, cmd: bin, cmdArgs: args };
}

function spawnBoundedProcess(cmd, args, { cwd, env, stdinText, timeoutMs }) {
  return new Promise((resolve) => {
    const detached = process.platform !== 'win32';
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached });
    } catch (err) {
      resolve({ status: null, signal: null, timedOut: false, stdout: '', stderr: String(err?.message ?? err), error: err });
      return;
    }
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const MAX_CAPTURE = 512 * 1024;
    let timedOut = false;
    let settled = false;
    let streamLineCarry = '';
    let streamReportedUsd = 0;

    const scanCostLine = (line) => {
      const t = line.trim();
      if (!t.startsWith('{')) return;
      try {
        const obj = JSON.parse(t);
        if (typeof obj.total_cost_usd === 'number' && Number.isFinite(obj.total_cost_usd)) {
          streamReportedUsd = Math.max(streamReportedUsd, obj.total_cost_usd);
        } else if (typeof obj.cost_usd === 'number' && Number.isFinite(obj.cost_usd)) {
          streamReportedUsd = Math.max(streamReportedUsd, obj.cost_usd);
        }
      } catch {}
    };

    const killTree = (sig) => {
      if (!child.pid) return;
      try {
        if (detached) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try { child.kill(sig); } catch {}
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree('SIGTERM');
      setTimeout(() => { if (!settled) killTree('SIGKILL'); }, 2000).unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk) => {
      if (stdoutBytes < MAX_CAPTURE) { stdoutChunks.push(chunk); stdoutBytes += chunk.length; }
      const text = streamLineCarry + chunk.toString('utf8');
      const lines = text.split(/\r?\n/);
      streamLineCarry = lines.pop() ?? '';
      if (streamLineCarry.length > 65536) streamLineCarry = '';
      for (const l of lines) scanCostLine(l);
    });
    child.stderr?.on('data', (chunk) => {
      if (stderrBytes < MAX_CAPTURE) { stderrChunks.push(chunk); stderrBytes += chunk.length; }
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (streamLineCarry) scanCostLine(streamLineCarry);
      resolve({
        status: null,
        signal: null,
        timedOut,
        reportedUsd: streamReportedUsd,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8') || String(err?.message ?? err),
        error: err,
      });
    });
    child.on('close', (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (streamLineCarry) scanCostLine(streamLineCarry);
      resolve({
        status,
        signal,
        timedOut,
        reportedUsd: streamReportedUsd,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        error: null,
      });
    });
    try {
      if (stdinText) child.stdin.write(stdinText);
      child.stdin.end();
    } catch {}
  });
}

function parseReportedUsd(stdout) {
  // Best-effort cost extraction from Claude stream-json output (0 if absent).
  let total = 0;
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);
      if (typeof obj.total_cost_usd === 'number' && Number.isFinite(obj.total_cost_usd)) total = Math.max(total, obj.total_cost_usd);
      else if (typeof obj.cost_usd === 'number' && Number.isFinite(obj.cost_usd)) total = Math.max(total, obj.cost_usd);
    } catch {}
  }
  return total;
}

function stageValidatedCandidate(sp, syncId, skill, mergedDir, evidence, validation) {
  const stageParent = path.join(sp.stagedDir, syncId);
  const stageDir = path.join(stageParent, skill);
  const tmpStage = path.join(stageParent, '.' + skill + '.stage-' + process.pid + '-' + randomBytes(4).toString('hex'));
  const prevStage = path.join(stageParent, '.' + skill + '.prev-' + process.pid + '-' + randomBytes(4).toString('hex'));
  fs.mkdirSync(stageParent, { recursive: true, mode: 0o700 });
  try {
    copyDir(mergedDir, tmpStage);
    const hadPrev = Boolean(fs.lstatSync(stageDir, { throwIfNoEntry: false }));
    if (hadPrev) fs.renameSync(stageDir, prevStage);
    try {
      fs.renameSync(tmpStage, stageDir);
    } catch (e) {
      if (hadPrev && fs.existsSync(prevStage) && !fs.existsSync(stageDir)) {
        try { fs.renameSync(prevStage, stageDir); } catch {}
      }
      throw e;
    }
    rmForce(prevStage);
    const meta = {
      schema_version: 1,
      sync_id: syncId,
      skill,
      staged_at: new Date().toISOString(),
      merged_tree_digest: validation.merged_tree_digest,
      merged_mode_digest: validation.merged_mode_digest,
      yours_tree_digest: evidence.yours_sha256 ?? evidence.yours_tree_digest ?? null,
      yours_mode_digest: evidence.yours_mode_sha256 ?? evidence.yours_mode_digest ?? null,
      theirs_tree_digest: evidence.theirs_sha256 ?? evidence.theirs_tree_digest ?? null,
      theirs_mode_digest: evidence.theirs_mode_sha256 ?? evidence.theirs_mode_digest ?? null,
    };
    writeJson(path.join(stageParent, skill + '.meta.json'), meta, 0o600);
    return meta;
  } finally {
    rmForce(tmpStage);
  }
}

export async function runStage2Dispatch(paths, env = process.env, {
  appDir = null,
  adapter: requestedAdapter = 'auto',
  dispatchCmd = null,
  autoApplyMerges = false,
  timeoutMs = DEFAULT_DISPATCH_TIMEOUT_MS,
  maxSkills = CONTEXT_MAX_SKILLS,
  allowUnmeteredBudget = false,
  scheduled = false,
  existingLockToken = null,
  applyFn = null,
  now = Date.now(),
} = {}) {
  const syncLock = acquireSyncLock(paths, env, {
    mode: 'dispatch',
    allowToken: existingLockToken,
    homeCmd: (sub) => homeCommand(paths, env, sub),
  });
  let attemptDir = null;
  try {
    const st = readJson(paths.state, null);
    if (!st) {
      throw new GskillsError('GSKILLS_NOT_INSTALLED', 'gskills is not installed in ' + paths.gskills + '.', { fix: 'install.mjs' });
    }
    const syncState = readSyncState(paths, env);
    const sp = syncPaths(paths, env);
    const queue = Array.isArray(syncState.pending_queue) ? syncState.pending_queue : [];
    const hasStagedMeta = (q) => Boolean(
      isValidSyncId(q?.sync_id) && validSkillName(q?.skill) &&
      fs.existsSync(path.join(sp.stagedDir, q.sync_id, q.skill + '.meta.json')) &&
      fs.existsSync(path.join(sp.stagedDir, q.sync_id, q.skill))
    );
    const candidates = queue.filter((q) =>
      MERGE_DISPATCH_KINDS.has(q.kind) &&
      !q.human_only &&
      !q.local_only_redacted &&
      q.status !== 'staged' &&
      !hasStagedMeta(q) &&
      (q.attempts ?? 0) < MAX_ITEM_ATTEMPTS &&
      q.work_dir &&
      fs.existsSync(q.work_dir) &&
      isValidSyncId(q.sync_id) &&
      validSkillName(q.skill)
    ).slice(0, Math.min(CONTEXT_MAX_SKILLS, Math.max(1, Number(maxSkills) || CONTEXT_MAX_SKILLS)));

    if (!candidates.length) {
      const humanOnly = queue.filter((q) => q.human_only).length;
      const stagedCount = queue.filter((q) => q.status === 'staged').length;
      const nonMergeAgent = queue.filter((q) => !q.human_only && !MERGE_DISPATCH_KINDS.has(q.kind)).length;
      return {
        ok: true,
        dispatched: false,
        status: stagedCount > 0 ? 'already_staged' : nonMergeAgent > 0 ? 'non_merge_pending' : humanOnly > 0 ? 'human_only' : 'clean',
        staged: [],
        failed: [],
        redacted: [],
        skipped_reason: 'no eligible merge items',
      };
    }

    // Check daily dispatch attempt & USD caps.
    const today = utcDateKey(now);
    const daily = syncState.daily_dispatch?.date === today
      ? { date: today, attempts: Number(syncState.daily_dispatch.attempts) || 0, usd: Number(syncState.daily_dispatch.usd) || 0 }
      : { date: today, attempts: 0, usd: 0 };
    const rawCapAttempts = Number(syncState.config?.daily_cap_attempts ?? 3);
    const capAttempts = Number.isFinite(rawCapAttempts) ? rawCapAttempts : 3;
    const rawCapUsd = Number(syncState.config?.daily_cap_usd ?? 1.5);
    const capUsd = Number.isFinite(rawCapUsd) ? rawCapUsd : 1.5;
    if (capAttempts <= 0 || daily.attempts >= capAttempts) {
      return {
        ok: true,
        dispatched: false,
        status: 'daily_cap_reached',
        staged: [],
        failed: [],
        redacted: [],
        skipped_reason: capAttempts <= 0 ? 'daily dispatch attempts disabled (daily_cap_attempts=0)' : 'daily dispatch attempt cap reached (' + daily.attempts + '/' + capAttempts + ')',
      };
    }
    const remainingUsd = capUsd <= 0 ? 0 : Math.max(0, capUsd - daily.usd);
    if (capUsd <= 0 || daily.usd >= capUsd || remainingUsd < 0.01) {
      return {
        ok: true,
        dispatched: false,
        status: 'daily_cap_reached',
        staged: [],
        failed: [],
        redacted: [],
        skipped_reason: capUsd <= 0 ? 'daily dispatch USD budget disabled (daily_cap_usd=0)' : 'daily dispatch USD cap reached ($' + daily.usd.toFixed(2) + '/$' + capUsd.toFixed(2) + ')',
      };
    }

    const adapter = resolveDispatchAdapter({
      requested: requestedAdapter,
      dispatchCmd,
      syncConfig: syncState.config,
      env,
      allowUnmeteredBudget,
      remainingUsd,
    });
    if (!adapter.ok) {
      if (scheduled) {
        return {
          ok: true,
          dispatched: false,
          status: 'no_adapter',
          staged: [],
          failed: [],
          redacted: [],
          skipped_reason: adapter.reason,
        };
      }
      throw new GskillsError(adapter.code, adapter.reason, {
        fix: homeCommand(paths, env, 'sync --context'),
        context: { adapter: requestedAdapter },
      });
    }

    // Copy candidates into a private disposable attempt directory FIRST (filtering
    // out .git and symlinks), then screen the exact private snapshot that the child
    // will see (zero TOCTOU, zero unscreened .git exposure).
    const copyPrivateSnapshot = (src, dst) => {
      fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
      for (const e of fs.readdirSync(src, { withFileTypes: true })) {
        if (e.name === '.git') continue;
        const from = path.join(src, e.name);
        const to = path.join(dst, e.name);
        const lst = fs.lstatSync(from, { throwIfNoEntry: false });
        if (!lst) continue;
        if (lst.isSymbolicLink()) {
          // Preserve a marker so screenDirForSecrets fails closed on symlinks!
          fs.symlinkSync(fs.readlinkSync(from), to);
          continue;
        }
        if (lst.isDirectory()) copyPrivateSnapshot(from, to);
        else if (lst.isFile()) fs.copyFileSync(from, to);
      }
    };

    const attemptId = 'att-' + new Date(now).toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex');
    attemptDir = path.join(sp.attemptsDir, attemptId);
    fs.mkdirSync(attemptDir, { recursive: true, mode: 0o700 });

    const screened = [];
    const newlyRedacted = [];
    for (const item of candidates) {
      const dst = path.join(attemptDir, item.skill);
      try {
        copyPrivateSnapshot(item.work_dir, dst);
      } catch (copyErr) {
        rmForce(dst);
        newlyRedacted.push({ skill: item.skill, sync_id: item.sync_id, findings: [{ file: '.', line: 0, kind: 'snapshot_copy_failed' }] });
        continue;
      }
      const screen = screenDirForSecrets(dst);
      if (!screen.clean) {
        rmForce(dst);
        newlyRedacted.push({ skill: item.skill, sync_id: item.sync_id, findings: screen.findings.slice(0, 10) });
      } else {
        screened.push(item);
      }
    }
    if (newlyRedacted.length) {
      const redSet = new Set(newlyRedacted.map((r) => r.skill));
      updateSyncState(paths, env, (s) => {
        for (const q of s.pending_queue) {
          if (redSet.has(q.skill) && MERGE_DISPATCH_KINDS.has(q.kind)) {
            q.original_kind = q.original_kind ?? q.kind;
            q.kind = 'local_only_redacted';
            q.human_only = true;
            q.local_only_redacted = true;
          }
        }
        return s;
      });
    }
    if (!screened.length) {
      return {
        ok: true,
        dispatched: false,
        status: 'human_only',
        staged: [],
        failed: [],
        redacted: newlyRedacted,
        skipped_reason: 'all merge items contained private/secret literals and were withheld from LLM dispatch',
      };
    }

    // Build redacted, nonce-delimited <= 16 KB context packet strictly from
    // screened items ONLY, with Workdir lines pointing to attemptDir/<skill>.
    const packet = buildSyncContextPacket(paths, env, {
      appDir,
      page: 1,
      maxSkills: screened.length,
      itemsOverride: screened,
      workdirResolver: (item) => path.join(attemptDir, item.skill),
      now,
    });
    const childPrompt = packet.markdown +
      '\nProposal instructions: You are confined to ' + attemptDir + '. For each eligible skill (' + screened.map((i) => i.skill).join(', ') + '), edit ONLY <skill>/merged/ files inside ' + attemptDir + ' to resolve all conflict markers cleanly while preserving both upstream fixes and user customizations. Never touch files outside ' + attemptDir + '.\n';

    // Determine command & OS sandbox wrapping.
    let spawnCmd;
    let spawnArgs;
    let sandboxed = false;
    if (adapter.id === 'custom') {
      spawnCmd = '/bin/sh';
      spawnArgs = ['-c', adapter.cmd];
    } else {
      const resolvedArgs = adapter.args.map((a) => (a === '__WORKDIR__' ? attemptDir : a));
      const wrapped = wrapBuiltinWithSandbox(adapter.bin, resolvedArgs, { attemptDir, env, adapterId: adapter.id });
      sandboxed = wrapped.sandboxed;
      if (scheduled && !sandboxed) {
        return {
          ok: true,
          dispatched: false,
          status: 'sandbox_unavailable_fallback',
          staged: [],
          failed: [],
          redacted: newlyRedacted,
          skipped_reason: 'OS filesystem sandbox (bwrap/sandbox-exec) unavailable for unattended built-in dispatch; fell back to context notice',
        };
      }
      spawnCmd = wrapped.cmd;
      spawnArgs = wrapped.cmdArgs;
    }

    const childTmpDir = path.join(attemptDir, '.tmp');
    fs.mkdirSync(childTmpDir, { recursive: true, mode: 0o700 });
    const childEnv = {
      ...env,
      TMPDIR: childTmpDir,
      GSKILLS_SYNC_CHILD: '1',
      GSKILLS_SYNC_WORKDIR: attemptDir,
      GSKILLS_SYNC_ID: screened[0].sync_id,
      GSKILLS_SYNC_MAX_BUDGET_USD: String(remainingUsd.toFixed(2)),
    };

    // Durably reserve the attempt and metered spend bound BEFORE spawning so an abrupt parent kill cannot leak unmetered runs.
    const reservedUsd = adapter.id === 'claude-code' ? Number(adapter.perRunUsd ?? 0) : 0;
    const adjustDaily = (extraAttempts, deltaUsd) => {
      updateSyncState(paths, env, (s) => {
        const prev = s.daily_dispatch?.date === today ? s.daily_dispatch : { date: today, attempts: 0, usd: 0 };
        s.daily_dispatch = {
          date: today,
          attempts: Math.max(0, (Number(prev.attempts) || 0) + extraAttempts),
          usd: Math.max(0, Math.round(((Number(prev.usd) || 0) + (Number(deltaUsd) || 0)) * 10000) / 10000),
        };
        return s;
      });
    };
    adjustDaily(1, reservedUsd);

    const skillNames = screened.map((i) => i.skill);
    const liveBefore = snapshotLiveSkillDirs(paths, st, skillNames);
    const proc = await spawnBoundedProcess(spawnCmd, spawnArgs, {
      cwd: attemptDir,
      env: childEnv,
      stdinText: childPrompt,
      timeoutMs: Math.max(1000, Number(timeoutMs) || DEFAULT_DISPATCH_TIMEOUT_MS),
    });
    const liveAfter = snapshotLiveSkillDirs(paths, st, skillNames);
    const tamperedLive = diffLiveSnapshots(liveBefore, liveAfter);
    const rawReportedUsd = Math.max(Number(proc.reportedUsd) || 0, parseReportedUsd(proc.stdout));
    const reportedUsd = rawReportedUsd > 0
      ? rawReportedUsd
      : ((proc.timedOut || proc.status !== 0) && adapter.id === 'claude-code' ? Number(adapter.perRunUsd ?? 0) : 0);
    const combinedOut = (proc.stderr + '\n' + proc.stdout).slice(-4000);
    const safeStderrTail = redactText(String(proc.stderr || '').trim().slice(-600), 'dispatch-stderr').text;

    // Reconcile reserved bound to actual reported cost.
    const usdDelta = reportedUsd - reservedUsd;
    if (Math.abs(usdDelta) > 1e-6) adjustDaily(0, usdDelta);

    const markItemsFailed = (failedSkills, { stall = false } = {}) => {
      const failSet = new Set(failedSkills);
      updateSyncState(paths, env, (s) => {
        for (const q of s.pending_queue) {
          if (!failSet.has(q.skill) || !MERGE_DISPATCH_KINDS.has(q.kind)) continue;
          q.attempts = (Number(q.attempts) || 0) + 1;
          if (stall) {
            q.original_kind = q.original_kind ?? q.kind;
            q.human_only = true;
            q.approval_stalled = true;
          } else if (q.attempts >= MAX_ITEM_ATTEMPTS) {
            q.original_kind = q.original_kind ?? q.kind;
            q.kind = 'max_attempts_exceeded';
            q.human_only = true;
          }
        }
        return s;
      });
    };

    if (tamperedLive.length) {
      markItemsFailed(skillNames);
      throw new GskillsError(
        'GSKILLS_SYNC_DISPATCH_FAILED',
        'Confined Stage-2 child modified live skill folder(s) outside the staging workdir (' + tamperedLive.join(', ') + '); candidate discarded.',
        { fix: homeCommand(paths, env, 'sync --verify'), context: { tampered: tamperedLive } },
      );
    }

    if (APPROVAL_STALL_RE.test(combinedOut) && (proc.timedOut || proc.status !== 0)) {
      markItemsFailed(skillNames, { stall: true });
      throw new GskillsError(
        'GSKILLS_SYNC_DISPATCH_APPROVAL_STALL',
        'Stage-2 dispatch adapter (' + adapter.id + ') stalled waiting for interactive approval; marked affected item(s) human_only.',
        { fix: homeCommand(paths, env, 'sync --context'), context: { adapter: adapter.id, stderr_tail: safeStderrTail } },
      );
    }

    if (proc.timedOut || proc.error || proc.status !== 0) {
      markItemsFailed(skillNames);
      throw new GskillsError(
        'GSKILLS_SYNC_DISPATCH_FAILED',
        'Stage-2 dispatch (' + adapter.id + ') ' + (proc.timedOut ? 'timed out after ' + timeoutMs + 'ms' : 'exited with status ' + (proc.status ?? 'signal')) + (safeStderrTail ? ': ' + safeStderrTail : ''),
        { fix: homeCommand(paths, env, 'sync --context'), context: { adapter: adapter.id, timed_out: proc.timedOut, exit_code: proc.status, stderr_tail: safeStderrTail } },
      );
    }

    // Trusted parent validation of every proposed skill under attemptDir/<skill>/merged/.
    const staged = [];
    const failed = [];
    for (const item of screened) {
      const mergedDir = path.join(attemptDir, item.skill, 'merged');
      const lst = fs.lstatSync(mergedDir, { throwIfNoEntry: false });
      if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) {
        failed.push({ skill: item.skill, reason: 'no valid merged/ directory produced' });
        continue;
      }
      const evidence = readJson(path.join(sp.evidenceDir, item.sync_id, item.skill, 'evidence.json'), null);
      if (!evidence) {
        failed.push({ skill: item.skill, reason: 'missing immutable evidence.json' });
        continue;
      }
      const liveDir = path.join(paths.skills, item.skill);
      const validation = validateMergedCandidate({
        liveDir,
        mergedDir,
        expectedYoursTreeDigest: evidence.yours_sha256 ?? evidence.yours_tree_digest ?? null,
        expectedYoursModeDigest: evidence.yours_mode_sha256 ?? evidence.yours_mode_digest ?? null,
      });
      if (!validation.ok) {
        failed.push({ skill: item.skill, code: validation.code ?? 'GSKILLS_SYNC_VERIFY_FAILED', reason: validation.error ?? validation.message ?? (validation.problems?.join('; ') || 'validation failed') });
        continue;
      }
      const meta = stageValidatedCandidate(sp, item.sync_id, item.skill, mergedDir, evidence, validation);
      staged.push({ skill: item.skill, sync_id: item.sync_id, meta });
    }

    if (staged.length) {
      const stagedMap = new Map(staged.map((s) => [s.sync_id + '\0' + s.skill, s.meta]));
      updateSyncState(paths, env, (s) => {
        for (const q of s.pending_queue) {
          if (!MERGE_DISPATCH_KINDS.has(q.kind)) continue;
          const m = stagedMap.get((q.sync_id ?? '') + '\0' + q.skill);
          if (!m) continue;
          q.status = 'staged';
          q.staged_at = m.staged_at;
          q.merged_tree_digest = m.merged_tree_digest;
          q.merged_mode_digest = m.merged_mode_digest;
        }
        return s;
      });
    }

    if (failed.length) {
      markItemsFailed(failed.map((f) => f.skill));
    }

    let autoApplied = null;
    if (autoApplyMerges && staged.length && typeof applyFn === 'function') {
      // Release syncLock only if we own it before applyFn acquires it, or pass existing token.
      const bySyncId = new Map();
      for (const s of staged) {
        if (!bySyncId.has(s.sync_id)) bySyncId.set(s.sync_id, []);
        bySyncId.get(s.sync_id).push(s.skill);
      }
      autoApplied = [];
      for (const [sid, skillsList] of bySyncId.entries()) {
        const applyExit = await applyFn(sid, skillsList, syncLock.token);
        autoApplied.push({ sync_id: sid, skills: skillsList, exit_code: applyExit });
      }
    }

    return {
      ok: failed.length === 0,
      dispatched: true,
      adapter: adapter.id,
      sandboxed,
      status: autoApplied ? 'auto_applied' : staged.length > 0 ? 'staged' : 'dispatch_failed',
      staged,
      failed,
      redacted: newlyRedacted,
      auto_applied: autoApplied,
      reported_usd: reportedUsd,
      apply_command: staged.length ? homeCommand(paths, env, 'sync apply ' + staged[0].sync_id + ' --skill ' + staged[0].skill) : null,
    };
  } finally {
    if (attemptDir) rmForce(attemptDir);
    syncLock.release();
  }
}
