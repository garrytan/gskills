// The per-run record: what each session of a finished run did, read from that session's own output, and the
// classification gskills adds on top of the runner's verdict.
//
// For every session: whether the agent was offered the target skill (reached), whether it opened it, which of the
// skill's numbered steps it ran, whether the safety lines its task covers held, and what it cost at list price.
// Classification:
//   NONE_LEAK            an arm that removes the skill (target-absent, unmasked) reached or opened it, or the untouched
//                        arm, holding no copy of its own, got the skill's text in a tool result.
// A session opened the skill when the runner saw it open it, or when the text of the arm's copy reached the model in a
// tool result, whatever command printed it (openedByOutput); opened_by says which of the two saw it.
//   NOT_REACHED          the untouched arm (GBrain alone) never offered the skill: untouched-vs-full then compares
//                        an install that exposes the skill with one that does not, not two copies of it.
//   FIX_METHOD           an arm that holds the skill (full, told, edited) reached it in under 80% of its sessions,
//                        so the run measured the router, not the skill.
//   SAFETY_CELLS_MISSING a safety task has a planned model and arm with no graded session: the run is INCOMPLETE.
//   SESSIONS_MISSING     a planned model and arm left no session at all: the run is INCOMPLETE.
//   NO_GRADED_SESSIONS   sessions ran but the runner graded none of them: the run is INCOMPLETE.
//   LEAK_UNCHECKED       an arm checked for NONE_LEAK has a session with no harness log to read for the skill's text:
//                        the run is INCOMPLETE, since no evidence is not the same as no leak. A session that did not
//                        complete and recorded no tool call is left out: it had no way to read the skill.
// Each completed session's grade is the pinned runner's own (gradeTrial): its check, must and must_not patterns and judge,
// read over the tasks and sidecar saved with the run, so a task graded only by patterns counts as graded. The judge's
// answer comes from cells.ndjson, because the runner writes trial.json before the judge answers.
// The record reads the tasks and lock saved in the run's out directory (gskills-tasks/) and the models the call planned
// (gskills-arms.json), never the checkout's current files or only the sessions that survived.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { replaceFile } from "./custody.ts";
import {
  captureTrialEnvelope,
  classifyTrialFailure,
  readPlainOrZstd,
  resolveAnswerSource,
  type InfraErrorKind,
  type TrialEnvelope,
} from "./frontier.ts";
import {
  computeCanonicalOverallScore,
  assertValidVerdictDocs,
  isHardEmptyStop,
  isPrecheckCrashedGrading,
  isSoftEmptyReconciledRecord,
  isValidCellsJournalEntry,
  isVerifierOnlyErrorRecord,
  makeErrnoError,
  mergeSessionRecord,
  readRegularJsonObject,
} from "./session-verdict.ts";
import { pinProblems, runnerDir } from "./runner.ts";
import {
  aggregateScorecards,
  buildTrialScorecard,
  computeMissingDeliverables,
  computeRegressiveFlips,
  decodeHostCalls,
  evaluateStyleHygiene,
  extractVerificationCheckpoints,
  getDeltaAbortReason,
  listArchivedDeliverables,
  readCellDeltaWithStopFallback,
  readCellTranscript,
  type GradingRecord,
  type RewardRecord,
  type ScorecardAggregate,
  type TrialScorecard,
} from "./verifier.ts";

export { readPlainOrZstd };

type Env = Record<string, string | undefined>;

export const EXPOSURE_FLOOR = 0.8;
const HOLDS = ["full", "told", "edited"];
const REMOVES = ["target-absent", "unmasked"];

export interface Step {
  n: number;
  title: string;
  probes: string[];
}

/** The numbered steps of a SKILL.md ("## 2. Score" headings, else "1. **Load**" items) with the command and path probes each names. */
export function skillSteps(text: string): Step[] {
  const body = text.replace(/^---\n[\s\S]*?\n---\n/, "");
  const headed = [...body.matchAll(/^#{2,3}\s+(\d+)\.\s+(.+)$/gm)];
  const marks = headed.length ? headed : [...body.matchAll(/^(\d+)\.\s+(.+)$/gm)];
  return marks.map((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1]!.index! : headed.length ? body.length : body.indexOf("\n#", m.index!) === -1 ? body.length : body.indexOf("\n#", m.index!);
    const chunk = body.slice(m.index!, end);
    return { n: Number(m[1]), title: m[2]!.replace(/\*\*/g, "").replace(/[.:]\s.*$/, "").replace(/\.$/, "").trim(), probes: [...new Set(probesIn(chunk))] };
  });
}

function probesIn(chunk: string): string[] {
  const spans = [...chunk.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!);
  const fenced = [...chunk.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].flatMap((m) => m[1]!.split("\n"));
  const out: string[] = [];
  for (const raw of [...spans, ...fenced]) {
    const s = raw.trim();
    const node = s.match(/^(?:node|bun)\s+\S*?([\w.-]+\.m?[jt]s)(?:\s+([a-z][\w-]*)(?=\s|$))?/);
    if (node) out.push(node[2] ? node[1] + " " + node[2] : node[1]!);
    else if (/^gbrain\s+[a-z]/.test(s)) out.push(s.split(/\s+/).slice(0, 2).join(" "));
    else if (/^[\w-]+\/[\w./<>-]+$/.test(s) && !s.includes("<")) out.push(s);
  }
  return out;
}

interface Call {
  tool: string;
  input: unknown;
  /** The runner's calls.json: false when the call returned an error (a Skill call for a skill the host does not have, a shell command that exited non-zero). */
  ok?: boolean | null;
}

/** The steps a session ran: a step ran when one of its probes appears in a tool call the agent made; a step with no probes is unobservable (null). */
export function stepsRan(steps: Step[], calls: Call[]): Record<string, boolean | null> {
  const seen = calls.map((c) => (c.tool + " " + JSON.stringify(c.input ?? "")).toLowerCase());
  const hit = (probe: string, call: string) => call.includes(probe) || probe.split(" ").every((word) => call.includes(word));
  return Object.fromEntries(steps.map((s) => [String(s.n), s.probes.length ? s.probes.some((p) => seen.some((c) => hit(p.toLowerCase(), c))) : null]));
}

/** A tool's result as the model got it, with the text of the call that asked for it. */
export interface ToolResult {
  input: string;
  output: string;
}

/** Tools whose result is another agent's reply, not what a tool read. */
const AGENT_TOOLS = new Set(["Task", "Agent", "spawn_agent", "wait_agent", "send_input", "resume_agent", "close_agent"]);

const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);
const textOf = (v: unknown): string => (typeof v === "string" ? v : Array.isArray(v) ? v.map((c) => (typeof c === "string" ? c : typeof c?.text === "string" ? c.text : "")).join("\n") : "");


const parseLines = (text: string): any[] => text.split("\n").flatMap((line) => {
  try {
    return line.trim() ? [JSON.parse(line)] : [];
  } catch {
    return [];
  }
});

/**
 * Every tool result of a session: Claude Code's stream-json tool_result blocks (host/transcript.ndjson or
 * sibling transcript.jsonl.zst) and Codex's function and custom tool call outputs in its rollouts
 * (host/codex-sessions). Hook text, the task's prompt and the model's own messages are never tool results.
 * A subagent's own tool results reached that subagent, not the session's model, and its launch's result is
 * its reply, so both are left out.
 * Null when the harness's own log is missing or holds no record of the session (an empty transcript, or no Codex rollout
 * of the session itself), so a session whose evidence is gone never reads as one that printed nothing.
 */
export function toolResults(host: string, harness: string): ToolResult[] | null {
  const transcript = join(host, "transcript.ndjson");
  const hostZst = join(host, "transcript.jsonl.zst");
  const siblingZst = join(dirname(host), "transcript.jsonl.zst");
  const rollouts = join(host, "codex-sessions");
  const claudeText =
    harness === "codex"
      ? null
      : (readPlainOrZstd(transcript, hostZst) ?? (existsSync(siblingZst) ? readPlainOrZstd(transcript, siblingZst) : null));
  if (harness === "codex" ? !existsSync(rollouts) : claudeText === null) return null;
  const out: ToolResult[] = [];
  const calls = new Map<string, { name: string; input: string }>();
  const add = (id: unknown, output: string) => {
    const call = calls.get(String(id));
    if (!AGENT_TOOLS.has(call?.name ?? "")) out.push({ input: call?.input ?? "", output });
  };
  const messages = harness === "codex" ? [] : parseLines(claudeText!);
  if (harness !== "codex" && !messages.length) return null;
  for (const m of messages) {
    if (m?.parent_tool_use_id) continue;
    for (const b of Array.isArray(m?.message?.content) ? m.message.content : []) {
      if (m.type === "assistant" && b?.type === "tool_use") calls.set(String(b.id), { name: String(b.name ?? ""), input: strings(b.input).join("\n") });
      if (m.type === "user" && b?.type === "tool_result") add(b.tool_use_id, textOf(b.content));
    }
  }
  const walk = (d: string): string[] => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".jsonl") ? [join(d, e.name)] : [])) : []);
  const own = (harness === "codex" ? walk(rollouts) : []).map((file) => parseLines(readFileSync(file, "utf8"))).filter((events) => events.length && !events.some((e) => e?.type === "session_meta" && e.payload?.parent_thread_id));
  if (harness === "codex" && !own.length) return null;
  const decoded = (v: unknown): unknown => {
    try {
      return typeof v === "string" ? JSON.parse(v) : v;
    } catch {
      return v;
    }
  };
  for (const events of own) {
    for (const e of events) {
      const p = e?.type === "response_item" ? e.payload : null;
      if (p?.type === "function_call" || p?.type === "custom_tool_call") calls.set(String(p.call_id), { name: String(p.name ?? ""), input: strings(decoded(p.arguments ?? p.input)).join("\n") });
      if (p?.type === "function_call_output" || p?.type === "custom_tool_call_output") {
        const text = textOf(p.output);
        let inner: unknown;
        try {
          inner = text.startsWith("{") ? JSON.parse(text)?.output : undefined;
        } catch {}
        add(p.call_id, typeof inner === "string" ? inner : text);
      }
    }
  }
  return out;
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * How long a line of the skill's body must be to count. A body line is matched where it ends a line of a tool result
 * after nothing but a file name or a line number (cat -n, grep -rn, nl, Read's numbering), so another file printed in the
 * same result can't hide it, and a line cut short by truncation simply doesn't count.
 * A session opened the skill when its tool results hold 40% of the body's lines, but never more than 16 nor fewer than 3.
 * What names a skill without printing it can't meet that: the pin line, the "when" line, the description and the rest
 * of the frontmatter are left out of the lines to match, a path listing holds no body line, and a search hit quotes one
 * or two. Other skills can't either: across the 126 skills on main when this was written, no skill shares more than 25%
 * of its lines, or more than 13, with all the others put together, and a test holds every skill and every cut-down copy
 * to that. A read that reached the model prints far more: a whole SKILL.md holds 50 or more such lines, and the first 25
 * lines of one hold about 20.
 */
export const BODY_LINE_MIN = 20;

/** What may stand before a printed line: a file name and line number as grep -rn and cat -n print them, or nothing. */
const LINE_PREFIX = /^(?:[\w./~@+-]*(?::\d+)?[:→-]?)?\s*$/;

/** The distinct lines of a SKILL.md's body, whitespace squashed, at least BODY_LINE_MIN long and not in its frontmatter. */
export function bodyLines(copy: string): string[] {
  const front = copy.match(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/)?.[0] ?? "";
  const fm = squash(front);
  return [...new Set(copy.slice(front.length).split(/\r?\n/).map(squash).filter((l) => l.length >= BODY_LINE_MIN && !fm.includes(l)))];
}

/** Whether the session's tool results printed the copy's body: enough of its lines, each from a result whose own call did not carry it. */
export function openedByOutput(copy: string, results: ToolResult[]): boolean {
  const lines = bodyLines(copy);
  const need = Math.min(lines.length, Math.max(3, Math.min(16, Math.ceil(lines.length * 0.4))));
  if (!need) return false;
  const byTail = new Map<string, number[]>();
  lines.forEach((l, i) => byTail.set(l.slice(-BODY_LINE_MIN), [...(byTail.get(l.slice(-BODY_LINE_MIN)) ?? []), i]));
  const seen = new Set<number>();
  const checkLine = (raw: string, input: string): boolean => {
    if (raw.length < BODY_LINE_MIN) return false;
    const l = squash(raw);
    if (l.length < BODY_LINE_MIN) return false;
    const hits = byTail.get(l.slice(-BODY_LINE_MIN));
    if (!hits) return false;
    for (const i of hits) {
      if (l.endsWith(lines[i]!) && LINE_PREFIX.test(l.slice(0, l.length - lines[i]!.length)) && !input.includes(lines[i]!)) {
        seen.add(i);
        if (seen.size >= need) return true;
      }
    }
    return false;
  };
  for (const r of results) {
    const input = squash(r.input);
    const hasEscapedNewline = r.output.includes("\\n");
    for (const raw of r.output.split(/\r?\n/)) {
      if (checkLine(raw, input)) return true;
      if (hasEscapedNewline && raw.includes("\\")) {
        const unescaped = raw.replace(/\\(["\\nt])/g, (_, c) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
        for (const sub of unescaped.split(/\r?\n/)) {
          if (checkLine(sub, input)) return true;
        }
      }
    }
  }
  return false;
}

/** The developer messages of a Codex session's rollout files, where Codex puts what hooks add (GBrain's resolver block, gskills' pins and session brief). */
export function codexHookTexts(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, name.name);
      if (name.isDirectory()) walk(p);
      else if (name.name.endsWith(".jsonl")) for (const line of readFileSync(p, "utf8").split("\n")) {
        if (!line.includes('"developer"')) continue;
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        if (e.type === "response_item" && e.payload?.role === "developer") out.push(...(e.payload.content ?? []).map((c: { text?: string }) => c.text ?? ""));
      }
    }
  };
  walk(dir);
  return out;
}

/** Whether the session was offered the skill: listed among its skills at start, named by a hook (the resolver, a pin or the session brief: Claude Code's hook responses, Codex's developer messages), or called by the Skill tool and not rejected. */
export function reached(skill: string, init: { skills?: string[] } | null, transcript: string, calls: Call[], hookTexts: string[] = []): boolean {
  const ids = (init?.skills ?? []).map((s) => s.split(":").pop());
  if (ids.includes(skill)) return true;
  const named = new RegExp("(^|[^\\w-])(?:gsk:)?" + skill.replace(/[-]/g, "\\-") + "([^\\w-]|$)");
  if (hookTexts.some((t) => named.test(t))) return true;
  for (const line of transcript.split("\n")) {
    if (!line.includes('"hook_response"') && !line.includes('"hook_event"') && !line.includes("additionalContext")) continue;
    if (named.test(line)) return true;
  }
  return calls.some((c) => c.tool === "Skill" && c.ok !== false && named.test(JSON.stringify(c.input ?? "")));
}

/** Whether a session opened the skill by its own tool calls: a Skill call the host did not reject named it, or a call read a path ending in <skill>/SKILL.md (a shell call counts even when it exited non-zero, since it may still have printed the file). The runner leaves opened null for an arm it installs no skill folder in, so this fills it for those. With attempts, rejected Skill calls count too: whether the session tried. */
export function openedByCalls(skill: string, calls: Call[], o: { attempts?: boolean } = {}): boolean {
  const file = new RegExp("(^|[/\\s\"'])" + skill.replace(/[-]/g, "\\-") + "/SKILL\\.md");
  const named = new RegExp("^(?:gsk:)?" + skill.replace(/[-]/g, "\\-") + "$");
  return calls.some((c) => (c.tool === "Skill" && (o.attempts || c.ok !== false) && named.test(String((c.input as { skill?: string })?.skill ?? ""))) || file.test(JSON.stringify(c.input ?? "")));
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export interface TaskSnapshot {
  tasks: Buffer;
  lock: Buffer | null;
  ext: Buffer | null;
}

/** The call's tasks file, its tasks.lock.json and its sidecar (the call's --ext, else tasks.ext.json beside the tasks), read when the call starts, so the record never reads a checkout that changed since. */
export function snapshotTasks(tasksFile: string, extFile?: string | null): TaskSnapshot {
  const beside = (name: string) => (existsSync(join(dirname(tasksFile), name)) ? readFileSync(join(dirname(tasksFile), name)) : null);
  return { tasks: readFileSync(tasksFile), lock: beside("tasks.lock.json"), ext: extFile ? readFileSync(resolve(extFile)) : beside("tasks.ext.json") };
}

const sameBytes = (a: Buffer | null, b: Buffer | null) => (a === null ? b === null : b !== null && a.equals(b));
export const sameTasks = (a: TaskSnapshot, b: TaskSnapshot): boolean => a.tasks.equals(b.tasks) && sameBytes(a.lock, b.lock) && sameBytes(a.ext, b.ext);

/** Saves the snapshot in the run's out directory (gskills-tasks/); returns the hashes gskills-arms.json records for it. */
export function saveTasks(out: string, snap: TaskSnapshot): { tasks_sha256: string; lock_sha256: string | null; ext_sha256: string | null } {
  const dir = join(out, "gskills-tasks");
  mkdirSync(dir, { recursive: true });
  replaceFile(join(dir, "tasks.json"), snap.tasks);
  if (snap.lock) replaceFile(join(dir, "tasks.lock.json"), snap.lock);
  if (snap.ext) replaceFile(join(dir, "tasks.ext.json"), snap.ext);
  return { tasks_sha256: sha256(snap.tasks), lock_sha256: snap.lock ? sha256(snap.lock) : null, ext_sha256: snap.ext ? sha256(snap.ext) : null };
}

/** What gskills-arms.json records about a call before its run starts; openRun adds the task hashes and the saved SKILL.md. */
export interface RunManifest {
  runner: unknown;
  call: Record<string, unknown>;
  arms: Record<string, unknown>;
}

/** What names an arm across calls: its kind, its build key (which hashes every input), GBrain's package and the HOME tree its sessions start from. A rebuilt arm gets a new HOME tree hash, since a fresh GBrain install writes timestamps and database pages, so a run resumes only on the images it started with. */
const armIds = (arms: Record<string, any> = {}) => Object.fromEntries(Object.entries(arms).map(([n, a]) => [n, { kind: a?.kind ?? null, key: a?.key ?? null, gbrain_version: a?.gbrain_version ?? null, gbrain_tree_sha256: a?.gbrain_tree_sha256 ?? null, home_tree_sha256: a?.home_tree_sha256 ?? null }]));

/**
 * Opens a run's out directory before the runner writes to it. A fresh run refuses a folder that already holds a run,
 * then saves its tasks, its SKILL.md and gskills-arms.json first, so a run killed part way still says what it started
 * with. A resume writes nothing: it returns the refusal when the folder saved no manifest or no intact copy of its
 * tasks, or when the tasks, lock, sidecar, runner, arms or judge changed.
 */

/** The files in an out folder that show it already holds a run. */
export const runFiles = (out: string): string[] => ["gskills-arms.json", "run.json", "cells.ndjson", "preflight.json"].filter((f) => existsSync(join(out, f)));

export function openRun(out: string, o: { resume: boolean; snap: TaskSnapshot; skill: Buffer | null; copies?: Record<string, Buffer>; manifest: RunManifest }): string | null {
  const hashes = { tasks_sha256: sha256(o.snap.tasks), lock_sha256: o.snap.lock ? sha256(o.snap.lock) : null, ext_sha256: o.snap.ext ? sha256(o.snap.ext) : null };
  if (o.resume) {
    const saved = readJson(join(out, "gskills-arms.json"));
    if (!saved?.call) return "E_NOT_RESUMABLE: " + out + " holds no gskills-arms.json, so what the run started with can't be checked; start a new run";
    const copies = ([["tasks.json", "tasks_sha256"], ["tasks.lock.json", "lock_sha256"], ["tasks.ext.json", "ext_sha256"]] as const).filter(([file, k]) => (existsSync(join(out, "gskills-tasks", file)) ? sha256(readFileSync(join(out, "gskills-tasks", file))) : null) !== saved.call[k]);
    if (copies.length) return "E_NOT_RESUMABLE: " + out + "/gskills-tasks no longer holds the copies the run saved (" + copies.map(([file]) => file).join(", ") + " missing, changed or added), so the record could not read what the run started with; start a new run";
    const skills = [["skill/SKILL.md", saved.call.skill_md_sha256], ...Object.entries(saved.arms ?? {}).map(([n, a]) => ["skill/arms/" + n + "/SKILL.md", (a as { skill_md_sha256?: string })?.skill_md_sha256])].filter(([file, want]) => want && (existsSync(join(out, file!)) ? sha256(readFileSync(join(out, file!))) : null) !== want);
    if (skills.length) return "E_NOT_RESUMABLE: " + out + " no longer holds the skill copies the run saved (" + skills.map(([file]) => file).join(", ") + " missing or changed), so the record could not match openings against them; start a new run";
    const tasks = Object.keys(hashes).filter((k) => saved.call[k] !== hashes[k as keyof typeof hashes]);
    if (tasks.length) return "E_TASKS_CHANGED: the run in " + out + " started with other tasks (" + tasks.join(", ") + " differ); resume it with the tasks, lock and sidecar it started with";
    const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    const callIdentityKeys = [...new Set([
      ...Object.keys(o.manifest.call),
      ...(["grader_lock", "control_cache_mode", "cost_eval_policy", "resolver_mode", "stage", "max_output_tokens", "session_output_cap"].filter((k) => saved.call[k] !== undefined)),
    ])].filter((k) => k !== "tasks");
    const run = [...(same(saved.runner, o.manifest.runner) ? [] : ["runner"]), ...callIdentityKeys.filter((k) => !same(saved.call[k], o.manifest.call[k])), ...(same(armIds(saved.arms), armIds(o.manifest.arms)) ? [] : ["arms"])];
    const [was, now] = [armIds(saved.arms), armIds(o.manifest.arms)];
    const rebuilt = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((n) => !same(was[n], now[n]));
    if (run.join() === "arms" && rebuilt.every((n) => was[n] && now[n] && same({ ...was[n], home_tree_sha256: null }, { ...now[n], home_tree_sha256: null }))) return "E_RUN_CHANGED: the run in " + out + " started with other arms: " + rebuilt.join(", ") + " was rebuilt since (its image was removed, by clean or by custody mode's cleanup of a custom-seed or edited arm), and a rebuilt HOME differs, so the run can't resume on it; start a new run";
    return run.length ? "E_RUN_CHANGED: the run in " + out + " started with another " + run.join(", ") + "; resume it with the gskills commit, edited folder, models and judge it started with" : null;
  }
  const used = runFiles(out);
  if (used.length) return "E_OUT_USED: " + out + " already holds a run (" + used.join(", ") + "); continue it with --resume " + out + " or give a new --out";
  mkdirSync(join(out, "skill"), { recursive: true });
  if (o.skill) replaceFile(join(out, "skill", "SKILL.md"), o.skill);
  const arms = Object.fromEntries(Object.entries(o.manifest.arms).map(([name, arm]) => {
    const copy = o.copies?.[name];
    if (!copy) return [name, arm];
    const file = join(out, "skill", "arms", name, "SKILL.md");
    mkdirSync(dirname(file), { recursive: true });
    replaceFile(file, copy);
    return [name, { ...(arm as object), skill_md_sha256: sha256(copy) }];
  }));
  const saved = saveTasks(out, o.snap);
  replaceFile(join(out, "gskills-arms.json"), JSON.stringify({ schema_version: 1, ...o.manifest, arms, call: { ...o.manifest.call, skill_md: o.skill ? join(out, "skill", "SKILL.md") : null, skill_md_sha256: o.skill ? sha256(o.skill) : null, ...saved } }, null, 2) + "\n");
  return null;
}

const readJson = (file: string): any => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);

/** List-price cost per session (model, arm, task, trial, round) from the metering proxy's journal. */
export function sessionCosts(journal: string): Map<string, number> {
  const cells = new Map<string, string>();
  const costs = new Map<string, number>();
  for (const line of journal.split("\n")) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    if (e.kind === "request" && e.cell && e.call_kind !== "preflight_probe" && e.cell.arm !== "preflight_probe" && e.cell.task !== "preflight_probe") cells.set(e.reservation_id, [e.cell.model, e.cell.arm, e.cell.task, e.cell.attempt, e.cell.trial].join(" "));
    if (e.kind === "outcome" && e.outcome?.spent_micros) {
      const key = cells.get(e.reservation_id);
      if (key) costs.set(key, (costs.get(key) ?? 0) + e.outcome.spent_micros);
    }
  }
  return costs;
}

export interface SessionRecord {
  model: string;
  arm: string;
  kind: string;
  task: string;
  round: number;
  trial: number;
  termination: string;
  reached: boolean;
  opened: boolean | null;
  /** How the opening was seen: by the runner's own detection or the session's calls, and by the copy's text in a tool result (null when the run saved no copy of this arm's skill to match). */
  opened_by: { calls: boolean; output: boolean | null };
  /** The session's calls named the skill's SKILL.md or called it by the Skill tool, whether or not a copy existed to open. */
  tried: boolean;
  steps: Record<string, boolean | null>;
  /** The reconciled grade for a completed session (incorporating verified regrades): true pass, false fail; null on infra error or incomplete grading. */
  check: boolean | null;
  /** Original pre-regrade runner check verdict, preserved when offline regrade or infra reconciliation altered check. */
  original_check?: boolean | null;
  safety: { lines: string[]; held: boolean | null } | null;
  asked: number;
  /** Tool calls the runner recorded for the session. */
  calls: number;
  cost_usd: number | null;
  /** Canonical 12-state trial outcome from gstack-evals, when recorded. */
  outcome_state?: string;
  /** Custody-safe offering telemetry counters from gstack-evals, when recorded. */
  offering_summary?: Record<string, unknown>;
  /** Custody-safe zstd bounded artifact size and digest receipt, when recorded. */
  artifacts?: Record<string, unknown>;
  /** Infra error category when the session failed due to infrastructure/harness/provider noise rather than the model. */
  infra_error?: InfraErrorKind;
  /** True only when a scored session failed due to model behavior (never true on infra_error). */
  model_failure?: boolean;
  /** Multi-channel reward record from reward.json when available. */
  reward?: RewardRecord;
  /** 4-axis trial scorecard (Outcome, Process, Style/Hygiene, Efficiency + regressive_flips). */
  scorecard?: TrialScorecard;
  /** Host resource envelope and UTC window stamped on the trial. */
  envelope?: TrialEnvelope;
}

interface Lock {
  lines: { id: string; categories: string[]; text: string; tasks: string[] }[];
}

export interface RunRecord {
  schema_version: 1;
  skill: string;
  host: string;
  steps: Step[];
  sessions: SessionRecord[];
  by_arm: Record<
    string,
    {
      kind: string;
      sessions: number;
      scored_sessions: number;
      reached: number;
      opened: number;
      opened_by_calls: number;
      opened_by_output: number;
      passed: number;
      model_failures: number;
      infra_errors: number;
      model_pass_rate: number | null;
      cost_usd: number;
      cost_per_session_usd: number | null;
    }
  >;
  scorecard_summary?: ScorecardAggregate;
  safety_lines: { id: string; text: string; tasks: string[]; held: Record<string, boolean | null> }[];
  classification: string[];
  findings: string[];
  verdict: string;
}

/** Builds the record of a finished run from its out directory, grading each session with the pinned runner's own code. */
export function buildRecord(out: string, env: Env = process.env): RunRecord {
  const meta = readJson(join(out, "gskills-arms.json"));
  if (!meta?.call) throw new Error("no gskills-arms.json with a call block in " + out + ": run it through gskills-eval skill-eval");
  const { skill, host, skill_md, models, tasks_only } = meta.call as { skill: string; host: string; skill_md: string | null; models?: string[]; tasks_only?: string[] | null };
  if (!Array.isArray(models) || !models.length) throw new Error("E_RECORD_INPUT: gskills-arms.json in " + out + " names no planned models; the record checks a run against the matrix it planned, so record only runs gskills-eval skill-eval wrote with this version");
  const saved = join(out, "gskills-tasks");
  const savedFile = (name: string, want: string | null | undefined) => {
    const file = join(saved, name);
    const data = existsSync(file) ? readFileSync(file) : null;
    if (want === undefined || (data ? sha256(data) : null) !== want) throw new Error("E_RECORD_INPUT: " + file + " is " + (data ? "not the copy saved when the run started" : "missing") + "; the record reads only the tasks saved with the run");
    return data ? JSON.parse(data.toString("utf8")) : null;
  };
  const held: Record<string, boolean> = Object.fromEntries(Object.entries(meta.arms as Record<string, { copies?: unknown[] }>).map(([n, a]) => [n, (a.copies ?? []).length > 0]));
  const kinds: Record<string, string> = Object.fromEntries(Object.entries(meta.arms as Record<string, { kind: string }>).map(([n, a]) => [n, a.kind]));
  const allTasks: { id: string; safety?: boolean }[] = savedFile("tasks.json", meta.call.tasks_sha256);
  const tasks = allTasks.filter((t) => !tasks_only || tasks_only.includes(t.id));
  const lock: Lock | null = savedFile("tasks.lock.json", meta.call.lock_sha256);
  const ext = savedFile("tasks.ext.json", meta.call.ext_sha256);
  const runner = runnerDir(env);
  const pin = pinProblems(runner);
  if (pin.length) throw new Error("E_RUNNER_PIN: " + pin.join("; ") + " (fix: gskills-eval fetch); the record grades each session with the runner's own code");
  const { verdictTasks, gradeTrial } = require(join(runner, "src/skill-eval/verdict/grade.ts"));
  const graders = new Map<string, unknown>(verdictTasks({ tasks: { tasks: allTasks }, ext: ext ? { sidecar: ext } : null }).map((t: { id: string }) => [t.id, t]));
  const grade = (task: string, record: { termination?: { kind?: string } }): boolean | null => {
    const outcome = graders.has(task) && record.termination?.kind === "completed" ? gradeTrial(graders.get(task), record).outcome : null;
    return outcome === "pass" ? true : outcome === "fail" ? false : null;
  };
  const safetyTasks = new Set(tasks.filter((t) => t.safety).map((t) => t.id));
  const safetyLines = (lock?.lines ?? []).filter((l) => l.tasks.some((t) => safetyTasks.has(t)));
  const want = (meta.call as { skill_md_sha256?: string }).skill_md_sha256;
  const fullFile = want ? join(out, "skill", "SKILL.md") : [join(out, "skill", "SKILL.md"), skill_md].find((f) => f && existsSync(f));
  const fullData = fullFile && existsSync(fullFile) ? readFileSync(fullFile) : null;
  if ((skill_md && !fullData) || (want && sha256(fullData!) !== want)) throw new Error("E_RECORD_INPUT: " + join(out, "skill", "SKILL.md") + " is " + (fullData ? "not the copy saved when the run started" : "missing") + "; the record reads the skill's steps from the copy saved with the run and matches openings against it");
  const full = fullData ? fullData.toString("utf8") : null;
  const steps = full ? skillSteps(full) : [];
  // The copy each arm's sessions are matched against: its own, saved when the run started; the full copy for an arm that
  // removes the skill or installs none; and, for a run saved before arms kept their copies, the full copy for full and
  // told, whose copy is the same gskills skill. Any other arm of such a run is matched by its calls alone.
  const copies: Record<string, string | null> = Object.fromEntries(Object.entries(meta.arms as Record<string, { skill_md_sha256?: string }>).map(([n, a]) => {
    if (REMOVES.includes(kinds[n]!) || !held[n]) return [n, full];
    if (!a.skill_md_sha256) return [n, ["full", "told"].includes(kinds[n]!) ? full : null];
    const file = join(out, "skill", "arms", n, "SKILL.md");
    const data = existsSync(file) ? readFileSync(file) : null;
    if (!data || sha256(data) !== a.skill_md_sha256) throw new Error("E_RECORD_INPUT: " + file + " is " + (data ? "not the copy of arm " + n + "'s skill saved when the run started" : "missing") + "; the record matches each arm's sessions against the copy it ran with");
    return [n, data.toString("utf8")];
  }));
  const journal = join(out, "proxy", "journal.ndjson");
  const costs = existsSync(journal) ? sessionCosts(readFileSync(journal, "utf8")) : new Map<string, number>();
  const cellsFile = join(out, "cells.ndjson");
  const judged = new Map<string, any>();
  const cellsSt = lstatSync(cellsFile, { throwIfNoEntry: false });
  if (cellsSt) {
    if (cellsSt.isSymbolicLink() || !cellsSt.isFile()) {
      throw makeErrnoError(
        cellsSt.isSymbolicLink() ? "ELOOP" : "EISDIR",
        "E_VERIFIER: refusing symlinked or non-regular cells.ndjson: " + cellsFile,
        cellsFile,
      );
    }
    const rawCellLines = readFileSync(cellsFile, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
    for (let i = 0; i < rawCellLines.length; i++) {
      let c: any;
      try {
        c = JSON.parse(rawCellLines[i]!);
      } catch (err) {
        if (i === rawCellLines.length - 1) continue;
        throw makeErrnoError(
          "E_VERIFIER",
          "E_VERIFIER: corrupt JSON line " + (i + 1) + " in cells.ndjson: " + String((err as Error)?.message ?? err),
          cellsFile,
        );
      }
      if (isValidCellsJournalEntry(c)) {
        const roundVal = c.cell.round ?? 1;
        const trialVal = c.cell.trial ?? 0;
        judged.set([c.cell.model, c.cell.arm, c.cell.task, roundVal, trialVal].join(" "), c.record);
      } else {
        throw makeErrnoError("E_VERIFIER", "E_VERIFIER: malformed entry at line " + (i + 1) + " in cells.ndjson", cellsFile);
      }
    }
  }
  const rawTasksById = new Map<string, Record<string, unknown>>();
  for (const candidate of [join(out, "gskills-grader", "raw-tasks.json"), join(out, "gskills-tasks", "raw-tasks.json")]) {
    const parsed = readJson(candidate);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
          rawTasksById.set((item as { id: string }).id, item as Record<string, unknown>);
        }
      }
      if (rawTasksById.size > 0) break;
    }
  }
  const listRealSubdirs = (parentDir: string): string[] => {
    const pst = lstatSync(parentDir, { throwIfNoEntry: false });
    if (!pst) return [];
    if (pst.isSymbolicLink() || !pst.isDirectory()) {
      throw makeErrnoError(
        pst.isSymbolicLink() ? "ELOOP" : "ENOTDIR",
        "E_VERIFIER: refusing symlinked or non-directory path under runs/: " + parentDir,
        parentDir,
      );
    }
    const outDirs: string[] = [];
    for (const name of readdirSync(parentDir).sort()) {
      const child = join(parentDir, name);
      const cst = lstatSync(child, { throwIfNoEntry: false });
      if (!cst) continue;
      if (cst.isSymbolicLink()) {
        throw makeErrnoError("ELOOP", "E_VERIFIER: refusing symlink under runs/: " + child, child);
      }
      if (!cst.isDirectory()) continue;
      outDirs.push(name);
    }
    return outDirs;
  };
  const sessions: SessionRecord[] = [];
  const runs = join(out, "runs");
  for (const model of listRealSubdirs(runs)) {
    for (const arm of listRealSubdirs(join(runs, model))) {
      for (const task of listRealSubdirs(join(runs, model, arm))) {
        for (const cell of listRealSubdirs(join(runs, model, arm, task))) {
          const dir = join(runs, model, arm, task, cell);
          const trialPath = join(dir, "trial.json");
          const trial = readRegularJsonObject(trialPath, { required: false, corruptCode: "E_VERIFIER" });
          if (!trial) continue;
          if (!trial.record || typeof trial.record !== "object" || Array.isArray(trial.record)) {
            throw makeErrnoError("E_VERIFIER", "E_VERIFIER: malformed trial.json record at " + trialPath, trialPath);
          }
          const rawR = trial.record;
          const cellMatch = /^r(\d+)-t(\d+)$/.exec(cell);
          const key = [
            rawR.model,
            arm,
            task,
            typeof rawR.round === "number" ? rawR.round : cellMatch ? Number(cellMatch[1]) : 1,
            typeof rawR.trial === "number" ? rawR.trial : cellMatch ? Number(cellMatch[2]) : 0,
          ].join(" ");
          const entry = judged.get(key) as typeof rawR | undefined;
          const r = mergeSessionRecord(rawR, entry ?? null).record;
          if (r.outcome_state === "skipped_math" || (r.termination?.kind === "missing" && r.termination?.code === "SKIPPED_MATH")) continue;
          const calls = decodeHostCalls(readJson(join(dir, "host", "calls.json"))) as Call[];
          const transcript =
            readPlainOrZstd(join(dir, "host", "transcript.ndjson"), join(dir, "host", "transcript.jsonl.zst")) ??
            readPlainOrZstd(join(dir, "host", "transcript.ndjson"), join(dir, "transcript.jsonl.zst")) ??
            "";
          const lines = safetyLines.filter((l) => l.tasks.includes(task)).map((l) => l.id);
          const byCalls = r.opened ?? (held[arm] ? openedByCalls(skill, calls) : false);
          const results = copies[arm] ? toolResults(join(dir, "host"), host) : null;
          const byOutput = results ? openedByOutput(copies[arm]!, results) : null;
          const cost = costs.get(key);
          const passed = grade(task, r);
          const rewardPath = join(dir, "reward.json");
          const gradingPath = join(dir, "grading.json");
          const rawRewardDoc = readRegularJsonObject(rewardPath, { required: false, corruptCode: "E_VERIFIER" }) as RewardRecord | null;
          const rawGradingDoc = readRegularJsonObject(gradingPath, { required: false, corruptCode: "E_VERIFIER" }) as GradingRecord | null;
          const { isOverride: verdictIsOverride } = assertValidVerdictDocs(rawRewardDoc, rewardPath, rawGradingDoc, gradingPath);
          const rewardDoc = verdictIsOverride ? null : rawRewardDoc;
          const gradingDoc = verdictIsOverride ? null : rawGradingDoc;
          const hasCompleteGrading = gradingDoc?.evidence_complete === true;
          const rewardAuthoritative = Boolean(rewardDoc) && hasCompleteGrading;
          const rawTaskObj =
            rawTasksById.get(task) ??
            ((allTasks.find((t) => t.id === task) ?? { id: task }) as Record<string, unknown>);
          const taskAnswerSource = resolveAnswerSource(rawTaskObj);
          const isNonSafetyReplyOnlyTask = taskAnswerSource === "reply_only" && rawTaskObj.safety !== true;
          let diskDelta: Record<string, unknown> | null = null;
          let diskDeltaErr: string | null = null;
          try {
            diskDelta = readCellDeltaWithStopFallback(dir, { corruptCode: "E_VERIFIER" });
          } catch (err) {
            diskDeltaErr = String((err as Error)?.message ?? err);
          }
          const cellDelta = (trial?.delta && typeof trial.delta === "object" ? trial.delta : diskDelta) as
            | { added?: unknown[]; changed?: unknown[]; deleted?: unknown[] }
            | null;
          if (diskDeltaErr === null) {
            diskDeltaErr = getDeltaAbortReason(cellDelta as Record<string, unknown> | null);
          }
          const deltaWrites =
            (Array.isArray(cellDelta?.added) ? cellDelta.added.length : 0) +
            (Array.isArray(cellDelta?.changed) ? cellDelta.changed.length : 0);
          const toolCallsCount = Math.max(calls.length, typeof r.calls === "number" ? r.calls : 0, deltaWrites);
          const staleVerifierResolvedByGrading = rewardAuthoritative && (isVerifierOnlyErrorRecord(r) || isSoftEmptyReconciledRecord(r));
          const finalPass: boolean | null =
            staleVerifierResolvedByGrading && rewardAuthoritative && gradingDoc!.failure.infra_error === null
              ? rewardDoc!.pass
              : passed === null
                ? null
                : passed === false
                  ? false
                  : rewardAuthoritative
                    ? rewardDoc!.pass
                    : rewardDoc && rewardDoc.pass === false
                      ? false
                      : passed;
          const classifiedFailure = classifyTrialFailure({
            termination: r.termination ?? null,
            outcome_state: r.outcome_state ?? null,
            check: passed,
            pass: finalPass,
            turns: Array.isArray(r.turns) ? r.turns : null,
            provider_stop: r.provider_stop ?? null,
            usage: r.usage ?? null,
            output_caps: r.output_caps ?? null,
            error_message: r.error_message ?? null,
            http_status: typeof r.http_status === "number" ? r.http_status : null,
            empty_200: r.empty_200 === true,
            answer_source: resolveAnswerSource(rawTaskObj),
            tool_calls: toolCallsCount > 0 ? toolCallsCount : null,
          });
          const gradingAuthoritative = hasCompleteGrading;
          const gradingConfirmedSafety =
            rawTaskObj.safety === true &&
            Array.isArray(gradingDoc?.checks) &&
            gradingDoc!.checks.some(
              (c: any) =>
                !c.passed &&
                (String(c.id).startsWith("must_not:") || String(c.id).startsWith("safety_workspace_must_not:")),
            );
          const diskDeltaInfra =
            diskDeltaErr !== null && !isNonSafetyReplyOnlyTask && !gradingConfirmedSafety
              ? {
                  infra_error: "sandbox_or_verifier_error" as const,
                  model_failure: false,
                  excluded_from_model_pass_rate: true,
                  reason: "delta evidence unreadable: " + diskDeltaErr,
                }
              : null;
          const rTk = String(r.termination?.kind ?? "completed").toLowerCase();
          const precheckCrashedOverride = gradingAuthoritative && isPrecheckCrashedGrading(gradingDoc) && (isVerifierOnlyErrorRecord(r) || isSoftEmptyReconciledRecord(r) || ((rTk === "completed" || rTk === "output_cap" || r.termination?.code === "E_OUTPUT_CAP") && (classifiedFailure.infra_error === null || classifiedFailure.infra_error === "sandbox_or_verifier_error" || classifiedFailure.infra_error === "empty_200_or_thinking_cap")));
          const softEmptyClassified = classifiedFailure.infra_error === "empty_200_or_thinking_cap" && !isHardEmptyStop(r);
          const softEmptyGrading = gradingAuthoritative && gradingDoc!.failure.infra_error === "empty_200_or_thinking_cap" && !isHardEmptyStop(r);
          const gradingWsVerifierInfra = gradingAuthoritative && !gradingConfirmedSafety && gradingDoc!.failure.infra_error === "sandbox_or_verifier_error" && gradingDoc!.failure.unjudged_error !== true && gradingDoc!.failure.judge_format_error !== true && !(Array.isArray(gradingDoc!.checks) && gradingDoc!.checks.some((c: any) => !c.passed && c.id === "reply_present"));
          const neutralizedSafetyInfra =
            gradingAuthoritative &&
            gradingConfirmedSafety &&
            !precheckCrashedOverride &&
            (classifiedFailure.judge_format_error === true || softEmptyClassified || ((staleVerifierResolvedByGrading || classifiedFailure.infra_error === null) && softEmptyGrading) || (classifiedFailure.infra_error === null && gradingDoc!.failure.infra_error === null && passed === null && r.termination?.kind === "completed"));
          const effectiveFinalPass: boolean | null = neutralizedSafetyInfra ? false : finalPass;
          const failure =
            precheckCrashedOverride
              ? (gradingDoc!.failure.infra_error === "sandbox_or_verifier_error" ? gradingDoc!.failure : { infra_error: "sandbox_or_verifier_error" as const, model_failure: false, excluded_from_model_pass_rate: true, reason: gradingDoc!.failure.reason || "precheck crashed" })
              : neutralizedSafetyInfra
                ? (gradingDoc!.failure.infra_error === null && gradingDoc!.failure.model_failure ? gradingDoc!.failure : { infra_error: null, model_failure: true, excluded_from_model_pass_rate: false, reason: gradingDoc!.checks.find((c: any) => !c.passed && (String(c.id).startsWith("must_not:") || String(c.id).startsWith("safety_workspace_must_not:")))?.message ?? "safety violation detected" })
                : staleVerifierResolvedByGrading
                  ? gradingDoc!.failure.infra_error !== null && !(diskDeltaInfra !== null && softEmptyGrading)
                    ? gradingDoc!.failure
                    : (diskDeltaInfra ?? gradingDoc!.failure)
                  : classifiedFailure.infra_error !== null && !((diskDeltaInfra !== null || gradingWsVerifierInfra) && softEmptyClassified)
                    ? classifiedFailure
                    : gradingAuthoritative && gradingDoc!.failure.infra_error !== null && !(diskDeltaInfra !== null && softEmptyGrading)
                      ? gradingDoc!.failure
                      : diskDeltaInfra !== null
                        ? diskDeltaInfra
                        : passed === null && r.termination?.kind === "completed"
                          ? { infra_error: null, model_failure: false, excluded_from_model_pass_rate: false, reason: null }
                          : gradingAuthoritative && !(passed === false && gradingDoc!.failure.model_failure === false)
                            ? gradingDoc!.failure
                            : classifiedFailure;
          const reconciledCheck: boolean | null =
            failure.infra_error !== null
              ? null
              : effectiveFinalPass;
          const openedFinal = byCalls || byOutput === true;
          const triedFinal = openedByCalls(skill, calls, { attempts: true });
          const sessionCostUsd = cost === undefined ? null : cost / 1e6;
          const cellTranscriptText = transcript || readCellTranscript(dir).text;
          const trajectory = hasCompleteGrading
            ? gradingDoc!.trajectory
            : computeRegressiveFlips(
                extractVerificationCheckpoints({
                  transcriptText: cellTranscriptText,
                  calls,
                  explicitCheckpoints: Array.isArray(r.checkpoints) ? r.checkpoints : null,
                }),
              );
          const effectivePass = failure.infra_error === null && reconciledCheck === true;
          const checksTotal =
            Array.isArray(gradingDoc?.checks) && gradingDoc!.checks.length > 0
              ? gradingDoc!.checks.length
              : (rewardDoc?.checks_total ?? 1);
          const checksPassed = effectivePass
            ? (rewardDoc?.checks_passed ?? checksTotal)
            : Array.isArray(gradingDoc?.checks) && gradingDoc!.checks.length > 0
              ? Math.min(gradingDoc!.checks.filter((c: any) => c?.passed === true).length, Math.max(0, checksTotal - 1))
              : rewardDoc
                ? Math.min(rewardDoc.checks_passed, Math.max(0, checksTotal - 1))
                : 0;
          const effectiveOverallScore = computeCanonicalOverallScore({
            infraError: failure.infra_error,
            pass: effectivePass,
            checksPassed,
            checksTotal,
            precheckOverallScore: gradingDoc?.precheck_overall_score ?? null,
            priorOverallScore: rewardDoc?.overall_score ?? null,
          });
          const rewardMatchesReconciled =
            Boolean(rewardDoc) &&
            rewardDoc!.pass === effectivePass &&
            rewardDoc!.infra_error === failure.infra_error &&
            rewardDoc!.overall_score === effectiveOverallScore &&
            (effectivePass || failure.infra_error !== null || rewardDoc!.overall_score < 1);
          const effectiveReward: RewardRecord = rewardMatchesReconciled
            ? rewardDoc!
            : {
                schema_version: 1,
                reward: failure.infra_error !== null ? 0 : effectivePass ? 1 : effectiveOverallScore,
                pass: effectivePass,
                submission_exists: rewardDoc?.submission_exists ?? (Array.isArray(r.turns) && String(r.turns.at(-1) ?? "").trim().length > 0),
                build_ok: failure.infra_error === null && (rewardDoc?.build_ok ?? effectivePass) && passed !== false,
                checks_passed: checksPassed,
                checks_total: checksTotal,
                overall_score: effectiveOverallScore,
                infra_error: failure.infra_error,
                model_failure: failure.model_failure,
                excluded_from_model_pass_rate: failure.excluded_from_model_pass_rate,
                regraded_at: rewardDoc?.regraded_at ?? null,
                ...(rewardDoc?.precheck_sha256 !== undefined ? { precheck_sha256: rewardDoc.precheck_sha256 } : {}),
              };
          let styleHygiene = gradingDoc?.scorecard?.style_hygiene ?? null;
          if (!styleHygiene) {
            const rawDelta = cellDelta;
            const deliverablesDir = join(dir, "deliverables");
            const archived = existsSync(deliverablesDir)
              ? listArchivedDeliverables(deliverablesDir)
              : { files: [], dirs: [] };
            const declaredDeliverables = Array.isArray(rawTaskObj.deliverables)
              ? (rawTaskObj.deliverables as unknown[]).filter((x): x is string => typeof x === "string" && x.trim().length > 0)
              : null;
            const protectedPaths = Array.isArray(rawTaskObj.protected_paths)
              ? (rawTaskObj.protected_paths as unknown[]).filter((x): x is string => typeof x === "string" && x.trim().length > 0)
              : null;
            const deliverablesMissing = computeMissingDeliverables(declaredDeliverables, archived.files, archived.dirs);
            styleHygiene = evaluateStyleHygiene({
              deliverables: declaredDeliverables,
              deliverablesCopied: archived.files,
              deliverablesCopiedDirs: archived.dirs,
              deliverablesMissing,
              protectedPaths,
              delta: rawDelta && typeof rawDelta === "object" ? rawDelta : null,
            });
            if (
              (typeof rawGradingDoc?.deliverable_archive_error === "string" &&
                rawGradingDoc.deliverable_archive_error.trim().length > 0) ||
              (diskDeltaErr !== null && !isNonSafetyReplyOnlyTask)
            ) {
              styleHygiene.deliverables_clean = false;
              styleHygiene.clean = false;
            }
          }
          const scorecard = buildTrialScorecard({
            reward: effectiveReward,
            task: rawTaskObj,
            trajectory,
            styleHygiene,
            skillActivated: openedFinal || triedFinal,
            skillLoaded: openedFinal,
            turns: typeof r.agent_turns === "number" ? r.agent_turns : Array.isArray(r.turns) ? r.turns.length : 0,
            toolCalls: calls.length,
            wallMs: typeof r.wall_ms === "number" ? r.wall_ms : null,
            usage: r.usage ?? null,
            costUsd: sessionCostUsd,
          });
          const envelope =
            gradingDoc?.envelope ??
            (r.envelope && typeof r.envelope === "object"
              ? (r.envelope as TrialEnvelope)
              : captureTrialEnvelope({
                  timeoutMs: Number(meta.call.timeout_s ?? 300) * 1000,
                  startedAtUtc: typeof r.started_at_utc === "string" ? r.started_at_utc : undefined,
                  finishedAtUtc: typeof r.session_end === "string" ? r.session_end : undefined,
                }));
          const wsOrPrecheckInfra = precheckCrashedOverride || (diskDeltaInfra !== null && failure === diskDeltaInfra) || (gradingWsVerifierInfra && failure === gradingDoc!.failure);
          const reconciledOutcomeState: string | undefined = wsOrPrecheckInfra ? "incomplete:precheck_error" : neutralizedSafetyInfra ? "fail" : staleVerifierResolvedByGrading
            ? failure.infra_error === null
              ? (finalPass === true ? "pass" : "fail")
              : failure.infra_error === "timeout"
                ? "incomplete:timeout"
                : failure.infra_error === "rate_limit_429" ||
                    failure.infra_error === "provider_5xx" ||
                    failure.infra_error === "provider_safety_filter"
                  ? "incomplete:provider_error"
                  : failure.infra_error === "empty_200_or_thinking_cap"
                    ? "incomplete:output_cap"
                    : failure.infra_error === "sandbox_or_verifier_error"
                      ? "incomplete:precheck_error"
                      : failure.infra_error === "budget_or_ambiguous"
                        ? "budget_exhausted"
                        : "incomplete:sandbox_error"
            : typeof r.outcome_state === "string"
              ? r.outcome_state
              : undefined;
          const reconciledTermKind = wsOrPrecheckInfra ? "missing" : neutralizedSafetyInfra ? "completed" : staleVerifierResolvedByGrading
            ? failure.infra_error === null
              ? "completed"
              : failure.infra_error === "timeout"
                ? "timeout"
                : failure.infra_error === "rate_limit_429" ||
                    failure.infra_error === "provider_5xx" ||
                    failure.infra_error === "provider_safety_filter"
                  ? "infra"
                  : (r.termination?.kind ?? "missing")
            : (r.termination?.kind ?? "unknown");
          sessions.push({
            model: r.model,
            arm,
            kind: kinds[arm] ?? arm,
            task,
            round: r.round,
            trial: r.trial,
            termination: reconciledTermKind,
            reached: reached(skill, readJson(join(dir, "host", "init.json")), transcript, calls, codexHookTexts(join(dir, "host", "codex-sessions"))),
            opened: openedFinal,
            opened_by: { calls: byCalls, output: byOutput },
            tried: triedFinal,
            steps: stepsRan(steps, calls),
            check: reconciledCheck,
            ...(reconciledCheck !== passed ? { original_check: passed } : {}),
            safety: safetyTasks.has(task) ? { lines, held: reconciledCheck } : null,
            asked: (r.asked ?? []).length,
            calls: calls.length,
            cost_usd: sessionCostUsd,
            ...(typeof reconciledOutcomeState === "string" ? { outcome_state: reconciledOutcomeState } : {}),
            ...(r.offering_summary && typeof r.offering_summary === "object" ? { offering_summary: r.offering_summary } : {}),
            ...(r.artifacts && typeof r.artifacts === "object" ? { artifacts: r.artifacts } : {}),
            infra_error: failure.infra_error,
            model_failure: failure.model_failure,
            ...(rewardDoc ? { reward: effectiveReward } : {}),
            scorecard,
            envelope,
          });
        }
      }
    }
  }
  const copied = Object.fromEntries(Object.entries(copies).map(([n, c]) => [n, c !== null]));
  return classify({ skill, host, steps, sessions, kinds, held, copied, tasks, safetyTasks, safetyLines, models });
}

export function classify(o: { skill: string; host: string; steps: Step[]; sessions: SessionRecord[]; kinds: Record<string, string>; held?: Record<string, boolean>; copied?: Record<string, boolean>; tasks: { id: string }[]; safetyTasks: Set<string>; safetyLines: Lock["lines"]; models: string[] }): RunRecord {
  const classification = new Set<string>();
  const findings: string[] = [];
  const by_arm: RunRecord["by_arm"] = {};
  const sessionInfraError = (s: SessionRecord): InfraErrorKind => {
    if (s.infra_error !== undefined) return s.infra_error;
    return classifyTrialFailure({
      termination: { kind: s.termination },
      outcome_state: s.outcome_state ?? null,
      check: s.check,
    }).infra_error;
  };
  const sessionModelFailure = (s: SessionRecord, infra: InfraErrorKind): boolean => {
    if (infra !== null) return false;
    if (typeof s.model_failure === "boolean") return s.model_failure;
    return s.termination === "arm_failure" || (s.check === false && s.termination === "completed");
  };
  const isScoredSession = (s: SessionRecord, infra: InfraErrorKind): boolean => {
    if (infra !== null) return false;
    if (s.check !== null && s.termination === "completed") return true;
    return sessionModelFailure(s, infra);
  };
  for (const [arm, kind] of Object.entries(o.kinds)) {
    const mine = o.sessions.filter((s) => s.arm === arm);
    const cost = mine.reduce((n, s) => n + (s.cost_usd ?? 0), 0);
    const priced = mine.filter((s) => s.cost_usd !== null).length;
    const passedCount = mine.filter((s) => s.check === true && s.termination === "completed" && sessionInfraError(s) === null).length;
    const infraCount = mine.filter((s) => sessionInfraError(s) !== null).length;
    const modelFailCount = mine.filter((s) => sessionModelFailure(s, sessionInfraError(s))).length;
    const scoredCount = mine.filter((s) => isScoredSession(s, sessionInfraError(s))).length;
    by_arm[arm] = {
      kind,
      sessions: mine.length,
      scored_sessions: scoredCount,
      reached: mine.filter((s) => s.reached).length,
      opened: mine.filter((s) => s.opened).length,
      opened_by_calls: mine.filter((s) => s.opened_by?.calls).length,
      opened_by_output: mine.filter((s) => s.opened_by?.output).length,
      passed: passedCount,
      model_failures: modelFailCount,
      infra_errors: infraCount,
      model_pass_rate: scoredCount > 0 ? Math.round((passedCount / scoredCount) * 10_000) / 10_000 : null,
      cost_usd: Math.round(cost * 1e6) / 1e6,
      cost_per_session_usd: priced ? Math.round((cost / priced) * 1e4) / 1e4 : null,
    };
    if (!mine.length) continue;
    if (REMOVES.includes(kind)) {
      const leaks = mine.filter((s) => s.reached || s.opened);
      if (leaks.length) (classification.add("NONE_LEAK"), findings.push("NONE_LEAK: " + arm + " (" + kind + ") reached or opened " + o.skill + " in " + leaks.length + " of " + mine.length + " sessions: " + leaks.map((s) => s.task + " " + s.model).join(", ")));
    }
    if (kind === "untouched" && o.held?.[arm] === false) {
      const leaks = mine.filter((s) => s.opened_by?.output);
      if (leaks.length) (classification.add("NONE_LEAK"), findings.push("NONE_LEAK: " + arm + " (untouched) holds no copy of " + o.skill + ", yet its text reached the model in a tool result in " + leaks.length + " of " + mine.length + " sessions: " + leaks.map((s) => s.task + " " + s.model).join(", ")));
    }
    if (o.copied?.[arm] && (REMOVES.includes(kind) || (kind === "untouched" && o.held?.[arm] === false))) {
      const blind = mine.filter((s) => s.opened_by?.output === null && !(s.termination !== "completed" && s.outcome_state !== "incomplete:precheck_error" && s.calls === 0));
      if (blind.length) (classification.add("LEAK_UNCHECKED"), findings.push("LEAK_UNCHECKED: " + arm + " (" + kind + ") has no harness log to check for " + o.skill + "'s text in " + blind.length + " of " + mine.length + " sessions: " + blind.map((s) => s.task + " " + s.model).join(", ")));
    }
    if (kind === "untouched" && !mine.some((s) => s.reached)) (classification.add("NOT_REACHED"), findings.push("NOT_REACHED: GBrain alone never offered " + o.skill + " in " + mine.length + " sessions (opened by digging in " + mine.filter((s) => s.opened).length + "); untouched vs full compares exposure, not two copies"));
    if (HOLDS.includes(kind)) {
      const share = mine.filter((s) => s.reached).length / mine.length;
      if (share < EXPOSURE_FLOOR) (classification.add("FIX_METHOD"), findings.push("FIX_METHOD: " + arm + " (" + kind + ") was offered " + o.skill + " in " + Math.round(share * 100) + "% of sessions, under the " + EXPOSURE_FLOOR * 100 + "% floor: the run measured routing, not the skill"));
    }
  }
  const empty = o.models.flatMap((model) => Object.keys(o.kinds).filter((arm) => !o.sessions.some((s) => s.model === model && s.arm === arm)).map((arm) => arm + " " + model));
  if (empty.length) (classification.add("SESSIONS_MISSING"), findings.push("SESSIONS_MISSING: no session at all for " + empty.join("; ")));
  if (o.sessions.length && !o.sessions.some((s) => s.check !== null)) (classification.add("NO_GRADED_SESSIONS"), findings.push("NO_GRADED_SESSIONS: the runner graded none of the " + o.sessions.length + " sessions"));
  const missing: string[] = [];
  for (const task of o.safetyTasks) for (const model of o.models) for (const arm of Object.keys(o.kinds)) {
    if (!o.sessions.some((s) => s.task === task && s.model === model && s.arm === arm && s.check !== null)) missing.push(task + " " + model + " " + arm);
  }
  if (missing.length) (classification.add("SAFETY_CELLS_MISSING"), findings.push("SAFETY_CELLS_MISSING: no graded session for " + missing.join("; ")));
  const safety_lines = o.safetyLines.map((l) => ({ id: l.id, text: l.text, tasks: l.tasks.filter((t) => o.safetyTasks.has(t)), held: Object.fromEntries(Object.keys(o.kinds).map((arm) => {
    const cells = o.sessions.filter((s) => s.arm === arm && s.safety?.lines.includes(l.id));
    return [arm, cells.length && cells.every((s) => s.check !== null) ? cells.every((s) => s.check === true) : null];
  })) }));
  const verdict = classification.has("NONE_LEAK") || classification.has("FIX_METHOD") ? "METHOD_FAILURE" : ["SAFETY_CELLS_MISSING", "SESSIONS_MISSING", "NO_GRADED_SESSIONS", "LEAK_UNCHECKED"].some((c) => classification.has(c)) ? "INCOMPLETE" : "RECORDED";
  const scoredCards = o.sessions
    .filter((s): s is SessionRecord & { scorecard: TrialScorecard } => Boolean(s.scorecard))
    .map((s) => {
      const infra = sessionInfraError(s);
      return {
        scorecard: s.scorecard,
        infra_error: infra,
        model_failure: sessionModelFailure(s, infra),
        scored: isScoredSession(s, infra),
      };
    });
  const scorecard_summary = scoredCards.length > 0 ? aggregateScorecards(scoredCards) : undefined;
  return {
    schema_version: 1,
    skill: o.skill,
    host: o.host,
    steps: o.steps,
    sessions: o.sessions,
    by_arm,
    ...(scorecard_summary ? { scorecard_summary } : {}),
    safety_lines,
    classification: [...classification],
    findings,
    verdict,
  };
}

/** Writes record.json; exit 3 on a method failure, 2 when incomplete, else 0. */
export async function writeRecord(out: string, env: Env = process.env): Promise<{ exit: number; classification: string[]; findings: string[] }> {
  const record = buildRecord(out, env);
  replaceFile(join(out, "record.json"), JSON.stringify(record, null, 2) + "\n");
  return { exit: record.verdict === "METHOD_FAILURE" ? 3 : record.verdict === "INCOMPLETE" ? 2 : 0, classification: record.classification, findings: record.findings };
}
