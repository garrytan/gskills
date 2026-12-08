import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const HERMES_ALLOWLIST_MAX_BYTES = 1024 * 1024;

export type HermesAllowlistErrorCode =
  | 'GSKILLS_HERMES_LOCK_BUSY'
  | 'GSKILLS_HERMES_ALLOWLIST_REFUSED';

export class HermesAllowlistError extends Error {
  readonly code: HermesAllowlistErrorCode;
  readonly details: Record<string, unknown>;
  constructor(code: HermesAllowlistErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'HermesAllowlistError';
    this.code = code;
    this.details = details;
  }
}

export interface HermesApprovalRecord {
  event: string;
  command: string;
  approved_at?: string;
  script_mtime_at_approval?: string | null;
  [k: string]: unknown;
}

export interface HermesApprovalTuple {
  event: string;
  command: string;
}

export interface HermesAllowlistInspection {
  exists: boolean;
  valid: boolean;
  error?: { code: HermesAllowlistErrorCode; message: string };
  approvals: HermesApprovalRecord[];
}

export interface HermesAllowlistUpdateOps {
  mode: 'approve' | 'revoke';
  /** Tuples to ensure approved (mode='approve'). */
  approvals?: readonly HermesApprovalTuple[];
  /** Previously gskills-owned tuples: used on upgrade to detect user revocation & refresh mtime. */
  priorOwned?: readonly HermesApprovalTuple[];
  /** Stale gskills commands to prune during upgrade/approve. */
  pruneApprovals?: readonly HermesApprovalTuple[];
  /** Tuples to revoke (mode='revoke'). */
  removeApprovals?: readonly HermesApprovalTuple[];
  /** True on upgrade so user-revoked hooks are respected instead of silently re-approved. */
  isUpgrade?: boolean;
  /** Explicit user consent to re-approve a previously revoked hook. */
  forceApprove?: boolean;
  /** Rollback helper: if any of these tuples are missing inside the held lock, treat that event as user-revoked and do not re-approve it. */
  respectLiveRevocationsOf?: readonly HermesApprovalTuple[];
  /** Preview without mutating disk. */
  dryRun?: boolean;
}

export interface HermesAllowlistUpdateResult {
  changed: boolean;
  added: HermesApprovalTuple[];
  alreadyPresent: HermesApprovalTuple[];
  refreshed: HermesApprovalTuple[];
  revokedByUser: HermesApprovalTuple[];
  pruned: HermesApprovalTuple[];
  removed: HermesApprovalTuple[];
}

function findOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  const raw = env.PATH || '';
  for (const dir of raw.split(':')) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      const st = lstatSync(candidate);
      if (st.isFile() || st.isSymbolicLink()) return candidate;
    } catch { /* next */ }
  }
  return null;
}

/**
 * Resolve the Python 3 interpreter to use for POSIX fcntl.flock parity with Hermes:
 * prefers the interpreter beside the resolved hermes binary (or its shebang), else python3 on PATH.
 */
export function resolveHermesPython(hermesBin?: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  if (hermesBin) {
    try {
      const real = realpathSync(hermesBin);
      const binDir = dirname(real);
      for (const name of ['python3', 'python']) {
        const sibling = join(binDir, name);
        if (existsSync(sibling)) return sibling;
      }
      // Check shebang line of hermes launcher script (only accept Python interpreters)
      const head = readFileSync(real, 'utf8').slice(0, 256);
      const shebang = /^#!\s*([^\r\n]+)/.exec(head)?.[1]?.trim();
      const interp = shebang && !shebang.includes('env ') ? shebang.split(/\s+/)[0] : null;
      if (interp && /(?:^|[\\/])python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(interp) && existsSync(interp)) {
        return interp;
      }
    } catch { /* fall through */ }
  }
  return findOnPath('python3', env) ?? findOnPath('python', env);
}

const SCRIPT_EXTS = ['.sh', '.bash', '.zsh', '.fish', '.py', '.pyw', '.rb', '.pl', '.lua', '.js', '.mjs', '.cjs', '.ts'];

function splitShellWordsSimple(command: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (quote === '"' && ch === '\\' && i + 1 < command.length) { cur += command[++i]!; continue; }
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '\\' && i + 1 < command.length) { cur += command[++i]!; continue; }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out.length ? out : [command];
}

function commandScriptPath(command: string): string {
  const parts = splitShellWordsSimple(command);
  for (const p of parts) {
    const lo = p.toLowerCase();
    if (SCRIPT_EXTS.some((ext) => lo.endsWith(ext))) return p;
  }
  for (const p of parts) {
    if (p.includes('/') || p.startsWith('~')) return p;
  }
  return parts[0] ?? command;
}

/**
 * Passively check whether a recorded approval's script_mtime_at_approval still matches disk.
 * Returns true if fresh (or no recorded mtime / non-file command), false if the target script changed on disk.
 */
export function isHermesApprovalMtimeFresh(entry: HermesApprovalRecord | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!entry || !entry.script_mtime_at_approval) return true;
  const recordedMs = Date.parse(String(entry.script_mtime_at_approval));
  if (!Number.isFinite(recordedMs)) return false;
  let p = commandScriptPath(entry.command);
  if (!p) return true;
  if (p.startsWith('~/')) p = join(env.HOME || homedir(), p.slice(2));
  try {
    const st = statSync(p);
    // Python stores microsecond ISO timestamps while JS Date.parse rounds to milliseconds (allow 2ms tolerance)
    return Math.abs(st.mtimeMs - recordedMs) <= 2;
  } catch {
    return false;
  }
}

/** Read-only inspection of shell-hooks-allowlist.json. Does not invent or require a top-level version key. */
export function inspectHermesAllowlist(allowlistPath: string): HermesAllowlistInspection {
  let st;
  try {
    st = lstatSync(allowlistPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, valid: true, approvals: [] };
    }
    return {
      exists: true,
      valid: false,
      error: { code: 'GSKILLS_HERMES_ALLOWLIST_REFUSED', message: `Cannot stat ${allowlistPath}: ${(e as Error).message}` },
      approvals: [],
    };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      exists: true,
      valid: false,
      error: { code: 'GSKILLS_HERMES_ALLOWLIST_REFUSED', message: `${allowlistPath} is a symbolic link or non-regular file.` },
      approvals: [],
    };
  }
  if (st.size > HERMES_ALLOWLIST_MAX_BYTES) {
    return {
      exists: true,
      valid: false,
      error: { code: 'GSKILLS_HERMES_ALLOWLIST_REFUSED', message: `${allowlistPath} exceeds the 1 MiB safety limit.` },
      approvals: [],
    };
  }
  try {
    const raw = readFileSync(allowlistPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        exists: true,
        valid: false,
        error: { code: 'GSKILLS_HERMES_ALLOWLIST_REFUSED', message: `${allowlistPath} must contain a JSON object.` },
        approvals: [],
      };
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.approvals !== undefined && !Array.isArray(obj.approvals)) {
      return {
        exists: true,
        valid: false,
        error: { code: 'GSKILLS_HERMES_ALLOWLIST_REFUSED', message: `${allowlistPath} "approvals" field must be an array.` },
        approvals: [],
      };
    }
    const approvals = (Array.isArray(obj.approvals) ? obj.approvals : []).filter(
      (e): e is HermesApprovalRecord => Boolean(e && typeof e === 'object' && !Array.isArray(e) && typeof (e as Record<string, unknown>).event === 'string' && typeof (e as Record<string, unknown>).command === 'string'),
    );
    return { exists: true, valid: true, approvals };
  } catch (e) {
    return {
      exists: true,
      valid: false,
      error: { code: 'GSKILLS_HERMES_ALLOWLIST_REFUSED', message: `Malformed JSON in ${allowlistPath}: ${(e as Error).message}` },
      approvals: [],
    };
  }
}

/**
 * Python RMW script executing the ENTIRE read-modify-write inside a single held
 * POSIX fcntl.flock(LOCK_EX | LOCK_NB) critical section on <allowlistPath>.lock.
 * Computes script_mtime_at_approval with Hermes's exact agent/shell_hooks.py:script_mtime_iso() logic.
 */
const PYTHON_FLOCK_RMW = `
import datetime, errno, fcntl, json, os, shlex, stat, sys, tempfile, time

SCRIPT_EXTS = (".sh", ".bash", ".zsh", ".fish", ".py", ".pyw", ".rb", ".pl", ".lua", ".js", ".mjs", ".cjs", ".ts")
MAX_BYTES = 1024 * 1024

def command_script_path(command):
    try:
        parts = shlex.split(command) or [command]
    except ValueError:
        return command
    for p in parts:
        if p.lower().endswith(SCRIPT_EXTS):
            return p
    for p in parts:
        if "/" in p or p.startswith("~"):
            return p
    return parts[0]

def script_mtime_iso(command):
    p = command_script_path(command)
    try:
        mtime = os.path.getmtime(os.path.expanduser(p)) if p else None
    except OSError:
        return None
    if mtime is None:
        return None
    return datetime.datetime.fromtimestamp(mtime, tz=datetime.timezone.utc).isoformat().replace("+00:00", "Z")

def utc_now_iso():
    return datetime.datetime.now(tz=datetime.timezone.utc).isoformat().replace("+00:00", "Z")

def fail(code, msg):
    sys.stdout.write(json.dumps({"ok": False, "code": code, "message": msg}))
    sys.exit(0)

req = json.loads(sys.stdin.read())
allowlist_path = req["allowlistPath"]
lock_path = allowlist_path + ".lock"
timeout_ms = int(req.get("timeoutMs", 3000))
mode = req["mode"]
dry_run = bool(req.get("dryRun", False))
is_upgrade = bool(req.get("isUpgrade", False))
force_approve = bool(req.get("forceApprove", False))

parent = os.path.dirname(allowlist_path)
if parent and not dry_run:
    os.makedirs(parent, mode=0o700, exist_ok=True)

for target in (allowlist_path, lock_path):
    try:
        st = os.lstat(target)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            fail("ALLOWLIST_REFUSED", f"{target} is a symbolic link or non-regular file.")
    except FileNotFoundError:
        pass

lock_fd = None
if not dry_run:
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    try:
        lock_fd = os.open(lock_path, flags, 0o600)
    except OSError as exc:
        fail("ALLOWLIST_REFUSED", f"Cannot open lockfile {lock_path}: {exc}")

    deadline = time.monotonic() + (timeout_ms / 1000.0)
    locked = False
    while True:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            locked = True
            break
        except OSError as exc:
            if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK):
                os.close(lock_fd)
                fail("LOCK_BUSY", f"flock failed on {lock_path}: {exc}")
            if time.monotonic() >= deadline:
                os.close(lock_fd)
                fail("LOCK_BUSY", f"Timed out waiting {timeout_ms}ms for Hermes allowlist lock {lock_path}.")
            time.sleep(0.025)

try:
    existed = os.path.exists(allowlist_path)
    if existed:
        st = os.lstat(allowlist_path)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            fail("ALLOWLIST_REFUSED", f"{allowlist_path} is a symbolic link or non-regular file.")
        if st.st_size > MAX_BYTES:
            fail("ALLOWLIST_REFUSED", f"{allowlist_path} exceeds 1 MiB safety limit.")
        with open(allowlist_path, "r", encoding="utf-8-sig") as fh:
            raw_text = fh.read()
        try:
            data = json.loads(raw_text)
        except Exception as exc:
            fail("ALLOWLIST_REFUSED", f"Malformed JSON in {allowlist_path}: {exc}")
        if not isinstance(data, dict):
            fail("ALLOWLIST_REFUSED", f"{allowlist_path} must contain a JSON object.")
        if "approvals" in data and not isinstance(data["approvals"], list):
            fail("ALLOWLIST_REFUSED", f"{allowlist_path} approvals field must be a JSON array.")
        if "approvals" not in data:
            data["approvals"] = []
    else:
        data = {"approvals": []}

    before_json = json.dumps(data, sort_keys=True, indent=2) + "\\n"
    approvals = list(data.get("approvals", []))

    def matches(entry, ev, cmd):
        return isinstance(entry, dict) and entry.get("event") == ev and entry.get("command") == cmd

    added = []
    already_present = []
    refreshed = []
    revoked_by_user = []
    pruned = []
    removed = []

    if mode == "approve":
        initial_approvals = list(approvals)
        prior_owned = {(t["event"], t["command"]) for t in req.get("priorOwned", [])}
        prune_set = {(t["event"], t["command"]) for t in req.get("pruneApprovals", [])}
        want_list = req.get("approvals", [])
        want_set = {(t["event"], t["command"]) for t in want_list}
        respect_live = req.get("respectLiveRevocationsOf") or []
        revoked_after_events = set()
        for rt in respect_live:
            rev, rcmd = rt["event"], rt["command"]
            if not any(matches(e, rev, rcmd) for e in initial_approvals):
                revoked_after_events.add(rev)

        # Prune stale gskills approvals that are no longer desired
        if prune_set:
            kept = []
            for e in approvals:
                pair = (e.get("event"), e.get("command")) if isinstance(e, dict) else (None, None)
                if pair in prune_set and pair not in want_set:
                    pruned.append({"event": pair[0], "command": pair[1]})
                    continue
                kept.append(e)
            approvals = kept

        now_iso = utc_now_iso()
        for t in want_list:
            ev, cmd = t["event"], t["command"]
            if ev in revoked_after_events:
                revoked_by_user.append({"event": ev, "command": cmd})
                continue
            idx = next((i for i, e in enumerate(approvals) if matches(e, ev, cmd)), None)
            mtime_now = script_mtime_iso(cmd)
            if idx is not None:
                entry = dict(approvals[idx])
                if (ev, cmd) in prior_owned or force_approve:
                    if mtime_now and entry.get("script_mtime_at_approval") != mtime_now:
                        entry["script_mtime_at_approval"] = mtime_now
                        approvals[idx] = entry
                        refreshed.append({"event": ev, "command": cmd})
                already_present.append({"event": ev, "command": cmd})
            else:
                # Respect prior user revocation on upgrade unless explicitly forced!
                # If gskills owned a hook for this event before, and none of the prior owned
                # tuples for this event remain in the allowlist, the user revoked it.
                prior_for_event = [p for p in prior_owned if p[0] == ev]
                any_prior_still_present = any(
                    any(matches(e, pe, pc) for e in initial_approvals) for (pe, pc) in prior_for_event
                )
                if is_upgrade and prior_for_event and not any_prior_still_present and not force_approve:
                    revoked_by_user.append({"event": ev, "command": cmd})
                    continue
                approvals.append({
                    "event": ev,
                    "command": cmd,
                    "approved_at": now_iso,
                    "script_mtime_at_approval": mtime_now,
                })
                added.append({"event": ev, "command": cmd})
    elif mode == "revoke":
        rem_set = {(t["event"], t["command"]) for t in req.get("removeApprovals", [])}
        kept = []
        for e in approvals:
            pair = (e.get("event"), e.get("command")) if isinstance(e, dict) else (None, None)
            if pair in rem_set:
                removed.append({"event": pair[0], "command": pair[1]})
                continue
            kept.append(e)
        approvals = kept

    data["approvals"] = approvals
    after_json = json.dumps(data, sort_keys=True, indent=2) + "\\n"
    changed = (not existed and bool(added)) or (existed and after_json != before_json)

    if changed and not dry_run:
        fd, tmp_path = tempfile.mkstemp(prefix=".shell-hooks-allowlist.", suffix=".tmp", dir=parent or ".")
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(after_json)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_path, allowlist_path)
            try:
                os.chmod(allowlist_path, 0o600)
            except OSError:
                pass
        except Exception:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise

    sys.stdout.write(json.dumps({
        "ok": True,
        "changed": changed,
        "added": added,
        "alreadyPresent": already_present,
        "refreshed": refreshed,
        "revokedByUser": revoked_by_user,
        "pruned": pruned,
        "removed": removed,
    }))
finally:
    if lock_fd is not None:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        except OSError:
            pass
        try:
            os.close(lock_fd)
        except OSError:
            pass
`;

/**
 * Atomically update Hermes's shell-hooks-allowlist.json holding Hermes's exact kernel flock.
 * Fails closed with GSKILLS_HERMES_LOCK_BUSY or GSKILLS_HERMES_ALLOWLIST_REFUSED.
 */
export function updateHermesAllowlist(
  allowlistPath: string,
  ops: HermesAllowlistUpdateOps,
  opts: { hermesBin?: string | null; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): HermesAllowlistUpdateResult {
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? 3000;
  const python = resolveHermesPython(opts.hermesBin, env);
  if (!python) {
    throw new HermesAllowlistError(
      'GSKILLS_HERMES_ALLOWLIST_REFUSED',
      'Cannot update Hermes allowlist: python3 was not found beside hermes or on PATH. Install Python 3 or put Hermes venv on PATH.',
      { allowlistPath, missingPython: true },
    );
  }

  const payload = JSON.stringify({
    allowlistPath,
    timeoutMs,
    mode: ops.mode,
    approvals: ops.approvals ?? [],
    priorOwned: ops.priorOwned ?? [],
    pruneApprovals: ops.pruneApprovals ?? [],
    removeApprovals: ops.removeApprovals ?? [],
    isUpgrade: Boolean(ops.isUpgrade),
    forceApprove: Boolean(ops.forceApprove),
    respectLiveRevocationsOf: ops.respectLiveRevocationsOf ?? [],
    dryRun: Boolean(ops.dryRun),
  });

  const parentDir = dirname(allowlistPath);
  const safeCwd = existsSync(parentDir) ? parentDir : undefined;
  const r = spawnSync(python, ['-I', '-c', PYTHON_FLOCK_RMW], {
    input: payload,
    encoding: 'utf8',
    env,
    ...(safeCwd ? { cwd: safeCwd } : {}),
    timeout: Math.max(10_000, timeoutMs + 5_000),
  });

  if (r.error || r.status !== 0) {
    const detail = (r.stderr || r.error?.message || `exit ${r.status}`).trim();
    throw new HermesAllowlistError(
      'GSKILLS_HERMES_ALLOWLIST_REFUSED',
      `Failed to update Hermes allowlist ${allowlistPath}: ${detail}`,
      { allowlistPath, stderr: detail },
    );
  }

  let out: Record<string, unknown>;
  try {
    out = JSON.parse(r.stdout.trim()) as Record<string, unknown>;
  } catch (e) {
    throw new HermesAllowlistError(
      'GSKILLS_HERMES_ALLOWLIST_REFUSED',
      `Unexpected allowlist helper output: ${(e as Error).message}`,
      { allowlistPath, stdout: r.stdout.slice(0, 300) },
    );
  }

  if (!out.ok) {
    const code: HermesAllowlistErrorCode = out.code === 'LOCK_BUSY'
      ? 'GSKILLS_HERMES_LOCK_BUSY'
      : 'GSKILLS_HERMES_ALLOWLIST_REFUSED';
    throw new HermesAllowlistError(code, String(out.message || 'Hermes allowlist update refused.'), { allowlistPath });
  }

  return {
    changed: Boolean(out.changed),
    added: (out.added as HermesApprovalTuple[]) ?? [],
    alreadyPresent: (out.alreadyPresent as HermesApprovalTuple[]) ?? [],
    refreshed: (out.refreshed as HermesApprovalTuple[]) ?? [],
    revokedByUser: (out.revokedByUser as HermesApprovalTuple[]) ?? [],
    pruned: (out.pruned as HermesApprovalTuple[]) ?? [],
    removed: (out.removed as HermesApprovalTuple[]) ?? [],
  };
}
