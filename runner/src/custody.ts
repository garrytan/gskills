// Custody mode (skill-eval --custody <root> --max-sends <file> --budget <usd>): what a run on sealed tasks needs from the
// wrapper. Every state path sits under one folder, the call is refused before any session when its plan could send a
// model more sessions on a task than allowed or spend past the budget, only codes and counts are printed, the Docker
// objects the call made are removed afterwards, and gskills-status.json says where the call stopped and what it sent.
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface Custody {
  root: string;
  /** Sessions allowed per model and task; "calibration" is each model's calibration sessions. */
  maxSends: Record<string, Record<string, number>>;
  budgetUsd: number;
}

export function readCustody(root: string | undefined, maxSends: string | undefined, budget: string | undefined): Custody | null | string {
  if (root === undefined) return maxSends === undefined && budget === undefined ? null : "--max-sends and --budget go with --custody <root>";
  if (maxSends === undefined || budget === undefined) return "--custody needs --max-sends <file> and --budget <usd>";
  if (!existsSync(root)) return "--custody " + root + " does not exist";
  const usd = Number(budget);
  if (!Number.isFinite(usd) || usd <= 0) return "--budget must be a positive number of dollars";
  let limits: unknown;
  try {
    limits = JSON.parse(readFileSync(maxSends, "utf8"));
  } catch {
    return "--max-sends " + maxSends + " is not a readable JSON file";
  }
  const ok = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!ok(limits) || !Object.values(limits as object).every((m) => ok(m) && Object.values(m).every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0))) return "--max-sends must map each model to { task: sessions }";
  return { root: realpathSync(root), maxSends: limits as Custody["maxSends"], budgetUsd: usd };
}

/** The names of the paths that do not resolve under root; a path that does not exist yet is judged by its nearest existing parent. */
export function outsideRoot(root: string, paths: Record<string, string>): string[] {
  const real = (p: string): string => (existsSync(p) ? realpathSync(p) : dirname(p) === p ? p : join(real(dirname(p)), p.split(sep).pop()!));
  return Object.entries(paths).filter(([, p]) => {
    const rel = relative(root, real(resolve(p)));
    return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel);
  }).map(([name]) => name);
}

/** The folders under the out folder whose contents the call never writes through: the agents' own work folders. */
export const OUT_SKIP = /^runs\/.+\/work$/;
/**
 * The folders under gskills-eval's state folder whose contents the call never writes through: the arm homes, written only
 * inside a container, and the build context and source copy a killed build can leave, which the next build deletes first.
 */
export const STATE_SKIP = /^arms\/[^/]+\/(?:home|home\.ctx|src)$/;

/**
 * Paths under base a write could follow out of root: a symlink whose target (existing or not) is outside it, followed
 * through linked folders inside it, and a file with another hard link, whose other names can't be judged. Folders whose
 * path relative to base matches skip are not searched.
 */
export function linksOutside(root: string, base: string, skip: RegExp = OUT_SKIP, dir = base, seen = new Set<string>()): string[] {
  if (!existsSync(dir) || seen.has(realpathSync(dir))) return [];
  seen.add(realpathSync(dir));
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) {
      if (outsideRoot(root, { [p]: resolve(dirname(p), readlinkSync(p)) }).length) return [p];
      return existsSync(p) && lstatSync(realpathSync(p)).isDirectory() ? linksOutside(root, base, skip, p, seen) : [];
    }
    if (!st.isDirectory()) return st.nlink > 1 ? [p] : [];
    return skip.test(relative(base, p)) ? [] : linksOutside(root, base, skip, p, seen);
  });
}

/** Writes a file through a new file beside it renamed into place, so a link at that name is replaced, never written through, and a failed write leaves the old file whole. */
export function replaceFile(file: string, data: string | Uint8Array): void {
  const tmp = join(dirname(file), "." + basename(file) + "." + randomBytes(6).toString("hex"));
  try {
    writeFileSync(tmp, data, { flag: "wx" });
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** Task ids the journal could not tell from a judge, user-simulator, calibration or preflight probe session, so their sends could be counted under another task. */
export const ambiguousTaskIds = (ids: readonly string[]): string[] => ids.filter((id) => /-(judge|usersim)$/.test(id) || id.startsWith("calibration-") || id === "calibration" || id === "preflight_probe" || id.startsWith("preflight_probe-"));

/** Worst-case sessions per model and task from the runner's own plan() for each task alone, plus each model's calibration. */
export function plannedSends(planTask: (task: string) => { name: string; sessions: number }[], tasks: readonly string[], calibration: { name: string; sessions: number }[]): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  const add = (model: string, task: string, n: number) => {
    if (!n) return;
    (out[model] ??= {})[task] = (out[model][task] ?? 0) + n;
  };
  for (const task of tasks) {
    for (const p of planTask(task)) {
      const m = /^(?:sessions|rerun stage|judge|usersim) (.+)$/.exec(p.name);
      if (m) add(m[1]!, task, p.sessions);
    }
  }
  for (const p of calibration) {
    const m = /^calibration (.+)$/.exec(p.name);
    if (m) add(m[1]!, "calibration", p.sessions);
  }
  return out;
}

/** Why a call may not start under custody: a model and task whose sessions already sent in this out folder plus this call's plan exceed its limit (a pair with no limit has a limit of zero), or a spend cap that is missing or above the budget. */
export function custodyRefusal(c: Custody, planned: Custody["maxSends"], spendCapMicros: number | null, sent: Custody["maxSends"] = {}): string | null {
  const sum: Custody["maxSends"] = structuredClone(sent);
  for (const [model, tasks] of Object.entries(planned)) for (const [task, n] of Object.entries(tasks)) (sum[model] ??= {})[task] = (sum[model][task] ?? 0) + n;
  const over = Object.entries(sum).flatMap(([model, tasks]) => Object.entries(tasks).filter(([task, n]) => n > (c.maxSends[model]?.[task] ?? 0)).map(([task, n]) => model + " " + task + " " + n + ">" + (c.maxSends[model]?.[task] ?? 0)));
  if (over.length) return "E_SENDS_OVER: the plan could send more sessions than --max-sends allows: " + over.join(", ");
  if (spendCapMicros === null || spendCapMicros > Math.round(c.budgetUsd * 1e6)) return "E_OVER_BUDGET: custody mode needs --spend-cap at or under the --budget of $" + c.budgetUsd;
  return null;
}

const isPreflightProbeLine = (e: any): boolean =>
  e?.call_kind === "preflight_probe" || e?.cell?.arm === "preflight_probe" || e?.cell?.task === "preflight_probe";

/** Sessions the metering proxy saw, per model and task: calibration probes count as "calibration", judge and user-simulator sessions count against their task, and preflight probes (call_kind: "preflight_probe") are separated from task counts. With from, only sessions first seen at or after that line of the journal. */
export function sentSessions(journal: string, from = 0): Record<string, Record<string, number>> {
  const seen = new Set<string>();
  const out: Record<string, Record<string, number>> = {};
  for (const [i, line] of journal.split("\n").entries()) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (isPreflightProbeLine(e)) continue;
    const c = e?.kind === "request" ? e.cell : null;
    if (!c?.model || !c.task || seen.has(c.meter_id ?? JSON.stringify(c))) continue;
    seen.add(c.meter_id ?? JSON.stringify(c));
    if (i < from) continue;
    const task = String(c.task).startsWith("calibration-") ? "calibration" : String(c.task).replace(/-(judge|usersim)$/, "");
    (out[c.model] ??= {})[task] = (out[c.model][task] ?? 0) + 1;
  }
  return out;
}

export interface PreflightJournalSummary {
  probes: number;
  spent_micros: number;
  unknown_micros: number;
}

/** Metered preflight probes recorded in the proxy journal (call_kind: "preflight_probe"), separated from task send counts. With from, counts reservations requested at or after that line. */
export function preflightJournalSummary(journal: string, from = 0): PreflightJournalSummary {
  const reserved = new Map<string, number>();
  const outcomes = new Map<string, { kind?: string; spent_micros?: number }>();
  for (const [i, line] of journal.split("\n").entries()) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e || typeof e.reservation_id !== "string") continue;
    if (e.kind === "request" && isPreflightProbeLine(e) && i >= from && Number.isSafeInteger(e.max_micros)) {
      reserved.set(e.reservation_id, e.max_micros);
    } else if (e.kind === "outcome" && (isPreflightProbeLine(e) || reserved.has(e.reservation_id))) {
      outcomes.set(e.reservation_id, e.outcome);
    }
  }
  let spent_micros = 0;
  let unknown_micros = 0;
  for (const [rid, maxMicros] of reserved) {
    const o = outcomes.get(rid);
    if (o?.kind === "spent" && Number.isSafeInteger(o.spent_micros)) spent_micros += o.spent_micros!;
    else unknown_micros += maxMicros;
  }
  return { probes: reserved.size, spent_micros, unknown_micros };
}

/** The complete lines a journal holds, which is the index of the first line written after it was read. */
export const journalLines = (journal: string): number => journal.split("\n").length - 1;

export const total = (sends: Custody["maxSends"]) => Object.values(sends).reduce((s, t) => s + Object.values(t).reduce((a, n) => a + n, 0), 0);

/** The codes gskills-eval itself prints; the runner's own (its src/errors/codes.ts) are added when it is loaded. */
export const KNOWN_CODES = new Set(["PREFLIGHT", "RECORD", "CLEANED", "REGRADE", "SELFTEST", "CAP_STOP", "NONE_LEAK", "FIX_METHOD", "NOT_REACHED", "SAFETY_CELLS_MISSING", "SESSIONS_MISSING", "NO_GRADED_SESSIONS", "LEAK_UNCHECKED", "UNCOVERED_GATE_REMOVAL", "NEGATIVE_UNVALIDATED", "METHOD_FAILURE", "E_ANTHROPIC_CACHE_TTL_CONTAMINATION", "E_COOLDOWN_STATE_WRITE", "E_SCHEDULE_STATE_IO", "E_ARM_DRIFT", "E_ARM_MISMATCH", "E_AUDIT_INPUT", "E_BUSY", "E_CONTROL_CACHE_CORRUPT", "E_CONTROL_CACHE_UNSAFE", "E_CUSTODY_CLEANUP", "E_CUSTODY_DOCKER", "E_CUSTODY_LEDGER", "E_CUSTODY_MIRROR", "E_CUSTODY_PATH", "E_CUSTODY_TASK_ID", "E_EGRESS_OPEN", "E_EVAL_EDGE_UNCOVERED", "E_EVAL_EXISTS", "E_EVAL_FIXTURE_CAP", "E_EVAL_HYGIENE", "E_EVAL_KEYS_MISSING", "E_EVAL_MANIFEST_INVALID", "E_EVAL_MANIFEST_MISSING", "E_EVAL_ROUTING_INVALID", "E_EVAL_SKILL_NOT_FOUND", "E_EVAL_STAGE_FAILED", "E_EVAL_TASK_INVALID", "E_IMAGE_BUILD", "E_IMAGE_STALE", "E_INFRA_FAILURE", "E_INTERNAL", "E_JUDGE_POLICY", "E_LEASE_UNSETTLED", "E_MODEL_POLICY", "E_NOT_RESUMABLE", "E_OUT_USED", "E_OUTPUT_CAP", "E_OVER_BUDGET", "E_PRECHECK_ASSERT", "E_PRECHECK_ERROR", "E_PREFLIGHT_GATE", "E_PREFLIGHT_SELFTEST", "E_PROVIDER_PREFLIGHT", "E_REASONING_GUARD", "E_RECORD_INPUT", "E_REGRADE_INPUT", "E_RUN_CHANGED", "E_RUNNER_PIN", "E_SELFTEST_CHECK_MISMATCH", "E_SELFTEST_POSITIVE", "E_SELFTEST_VACUOUS", "E_SENDS_OVER", "E_STAGE_OPEN", "E_STALE_TAKEOVER", "E_TASKS_CHANGED", "E_USAGE", "E_VERIFIER", "CALIBRATION_NONE_LEAK", "CALIBRATION_ORIGINAL_LEAK", "CALIBRATION_SKILL"]);

/** The known code a line starts with; a code without an underscore (PREFLIGHT, RECORD) counts only before a colon or at the end. */
export const codeOf = (line: string): string | undefined => {
  const code = /^[A-Z][A-Z0-9_]*(?=[:\s]|$)/.exec(line.trim())?.[0];
  if (!code || !KNOWN_CODES.has(code)) return undefined;
  return code.includes("_") || /^[A-Z0-9]+(?::|$)/.test(line.trim()) ? code : undefined;
};

/** The stop a message starts with: a known code that names a failure (E_, CALIBRATION_, or CAP_STOP), never a finding such as NOT_REACHED. */
export const stopOf = (line: string): string | undefined => {
  const code = codeOf(line);
  return code && (code === "CAP_STOP" || /^(?:E|CALIBRATION)_/.test(code)) ? code : undefined;
};

/**
 * Custody output: the known code a message starts with, once per later line that repeats it (a stop's fix line), and
 * nothing else, so no task, fixture or transcript text is printed, not even a word shaped like a code.
 */
export const quietLine = (text: string): string | null => {
  const lines = text.split("\n");
  const code = codeOf(lines[0]!);
  if (!code) return null;
  return lines.filter((l) => codeOf(l) === code).map(() => code).join("\n");
};

type Docker = (args: string[]) => { ok: boolean; out: string };
export const dockerCli = (bin: string): Docker => (args) => {
  const r = Bun.spawnSync([bin, ...args], { stdout: "pipe", stderr: "pipe" });
  return { ok: r.exitCode === 0, out: r.stdout.toString() };
};

type Listed = { id: string; name: string; state: string };
export type DockerState = Record<"containers" | "networks" | "images", Listed[]>;
const LISTS = {
  containers: ["ps", "-a", "--no-trunc", "--format", "{{.ID}} {{.Names}} {{.State}}"],
  networks: ["network", "ls", "--no-trunc", "--format", "{{.ID}} {{.Name}}"],
  images: ["images", "--no-trunc", "--format", "{{.ID}} {{.Repository}}:{{.Tag}}"],
} as const;
/** Images built from inputs that hold no task (the runner's trial image and gskills' host image), which stay for the next call. */
const KEPT_IMAGE = /^(?:gstack-evals-trial|gskills-eval-host):[0-9a-f]+$/;

/** What Docker holds now, or null when any listing fails, so cleanup never works from a partial inventory. */
export function dockerSnapshot(docker: Docker): DockerState | null {
  const out: Partial<DockerState> = {};
  for (const [kind, args] of Object.entries(LISTS) as [keyof DockerState, readonly string[]][]) {
    const r = docker([...args]);
    if (!r.ok) return null;
    out[kind] = r.out.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
      const [id = "", name = "", state = ""] = l.split(" ");
      return { id, name, state };
    });
  }
  return out as DockerState;
}

/** A network whose name only one custody call at a time can create holds the Docker daemon for that call. */
export const DOCKER_LOCK = "gskills-custody-lock";
const LOCK_LABEL = "gskills.custody.token";
export const lockDocker = (docker: Docker, token: string): boolean => docker(["network", "create", "--internal", "--label", LOCK_LABEL + "=" + token, DOCKER_LOCK]).ok;
/** The token of the custody call holding the daemon, "" when the lock network carries none, null when no call holds it. */
export const lockOwner = (docker: Docker): string | null => {
  const r = docker(["network", "inspect", "--format", "{{index .Labels \"" + LOCK_LABEL + "\"}}", DOCKER_LOCK]);
  return r.ok ? r.out.trim().replace(/^<no value>$/, "") : null;
};
/** Frees the daemon only when the lock network is this token's. */
export const unlockDocker = (docker: Docker, token: string): boolean => lockOwner(docker) === token && docker(["network", "rm", DOCKER_LOCK]).ok;
export const daemonId = (docker: Docker): string => docker(["info", "--format", "{{.ID}}"]).out.trim();

/** Whether a process runs on this machine (one owned by another user counts). */
export const alive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0), true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
};

/** Plain calls mark the daemon with a network of their own for as long as they run, so a custody call never cleans up under one. */
const PLAIN_HOLD = "gskills-plain-";
export const holdPlain = (docker: Docker, token: string): boolean => docker(["network", "create", "--internal", "--label", "gskills.plain.pid=" + process.pid, "--label", "gskills.plain.host=" + hostname(), PLAIN_HOLD + token]).ok;
export const releasePlain = (docker: Docker, token: string): boolean => docker(["network", "rm", PLAIN_HOLD + token]).ok;
/** The plain calls using the daemon; a mark whose process is gone from this machine is removed instead. */
export const plainHolders = (docker: Docker, networks: readonly Listed[]): string[] =>
  networks.filter((n) => n.name.startsWith(PLAIN_HOLD)).filter((n) => {
    const r = docker(["network", "inspect", "--format", "{{index .Labels \"gskills.plain.pid\"}} {{index .Labels \"gskills.plain.host\"}}", n.name]);
    const [pid, host] = r.out.trim().split(" ");
    return !(r.ok && host === hostname() && !alive(Number(pid)) && docker(["network", "rm", n.name]).ok);
  }).map((n) => n.name);

/**
 * What a custody call saves in its out folder before it tries to hold the daemon, so custody-clean can finish its cleanup
 * if it dies: the token its lock network carries, the Docker listing taken once it holds the lock (null before), and the
 * arm images it built from task-free inputs (keep) or from a custom seed or edited folder (drop). custody-clean adds the
 * token it takes the freed daemon's lock with (cleaner), so a later custody-clean knows that lock as its own.
 */
export interface Leftover {
  pid: number;
  token: string;
  daemon: string;
  before: DockerState | null;
  keep: string[];
  drop: string[];
  cleaner?: string;
}

/** The runner's containers already running on this daemon: another run whose objects cleanup could not tell from this call's. */
export const runnerBusy = (s: DockerState): number => s.containers.filter((c) => c.name.startsWith("gse-") && c.state === "running").length;

/**
 * Removes the runner's containers and networks (named gse-) and every image that appeared since before, except the
 * trial and host images and the arm images named in keep (arms this call built from task-free inputs), plus the images
 * named in drop (arms built from inputs a task could be in) even when they were there before; then the build cache.
 * An arm image the call made but never named, say because it died mid-build, goes. New images are removed only when
 * their name matches only. Returns what could not be removed.
 */
export function dockerCleanup(docker: Docker, before: DockerState, keep: readonly string[] = [], drop: readonly string[] = [], only: RegExp = /(?:)/): string[] {
  const now = dockerSnapshot(docker);
  if (!now) return ["the Docker listing"];
  const isNew = (kind: keyof DockerState) => (o: Listed) => !before[kind].some((b) => b.id === o.id);
  const dropped = new Set(now.images.filter((i) => drop.includes(i.name)).map((i) => i.id));
  const kept = new Set(now.images.filter((i) => (KEPT_IMAGE.test(i.name) || keep.includes(i.name)) && !dropped.has(i.id)).map((i) => i.id));
  const remove = {
    containers: now.containers.filter((c) => isNew("containers")(c) && c.name.startsWith("gse-")),
    networks: now.networks.filter((n) => isNew("networks")(n) && n.name.startsWith("gse-")),
    images: [...new Map(now.images.filter((i) => dropped.has(i.id) || (isNew("images")(i) && !kept.has(i.id) && only.test(i.name))).map((i) => [i.id, i])).values()],
  };
  const failed: string[] = [];
  for (const [kind, args] of [["containers", ["rm", "-f"]], ["networks", ["network", "rm"]], ["images", ["rmi", "-f"]]] as const) {
    for (const o of remove[kind]) if (!docker([...args, o.id]).ok) failed.push(kind + " " + (o.name || o.id.slice(0, 19)));
  }
  if (!docker(["builder", "prune", "-af"]).ok) failed.push("build cache");
  return failed;
}

export interface Status {
  schema_version: 1;
  /** The first stop code the call printed, or null when it finished without one. */
  stop: string | null;
  /** after-session once the metering proxy has seen any session of this call. */
  stage: "before-session" | "after-session";
  /** Sessions this call sent, in all and per model and task. */
  sessions: number;
  sends: Custody["maxSends"];
  /** Sessions the run in this out folder has sent, earlier calls it resumes included. */
  sessions_total: number;
  /** The plan's worst case per model and task, or null when the call stopped before planning. */
  planned: Custody["maxSends"] | null;
  /** Whether this call created the trial network internal, and whether this call's calibration probe from an agent session on it found no way out; null when that step did not run in this call, which custody reads as not enforced. */
  egress: { internal_network: boolean | null; probe: boolean | null };
}

export function writeStatus(out: string, s: Omit<Status, "schema_version">): void {
  replaceFile(join(out, "gskills-status.json"), JSON.stringify({ schema_version: 1, ...s }, null, 2) + "\n");
}
