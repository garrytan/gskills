#!/usr/bin/env node
// Reads the user's task list (the ops/tasks page that daily-task-manager keeps)
// and lists what needs a look: overdue, past a deferral date, stuck at the top
// of the list, old in the backlog, duplicated, or missing an id. It never
// changes the list; the agent proposes changes and makes them on the user's word.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  classifyRunResult,
  formatUnavailableStderr,
  makeScriptRunner,
  redactSecretText,
  SKILL_EXIT_UNAVAILABLE,
} from "../../../lib/gbrain-bin.mjs";

const DAY = 86_400_000;
const TASK = /^\s*(?:[-*+]|\d+[.)])\s+\[( |x|X)\]\s+(.*)$/;

export function isValidDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const rawField = (text, name) => {
  const m = new RegExp("\\(" + name + ":\\s*([^);]+)", "i").exec(text);
  return m ? m[1].trim() : null;
};
const field = (text, name) => {
  const v = rawField(text, name);
  return v && isValidDate(v) ? v : null;
};
const days = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / DAY);
const norm = (s) => s.toLowerCase().replace(/\((?:due|deferred until|completed|reason):[^)]*\)/gi, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function parseTasks(markdown) {
  const tasks = [];
  let section = null;
  let activePriority = null;
  let fence = null;
  const cleanMd = String(markdown).replace(/\r\n?/g, "\n");
  const body = cleanMd.replace(/^---\n[\s\S]*?\n---\n?/, (m) => "\n".repeat(m.split("\n").length - 1));
  body.split("\n").forEach((raw, i) => {
    const f = /^\s*(`{3,}|~{3,})/.exec(raw);
    if (f) {
      if (!fence) fence = { ch: f[1][0], len: f[1].length };
      else if (f[1][0] === fence.ch && f[1].length >= fence.len && /^\s*(?:`{3,}|~{3,})\s*$/.test(raw)) fence = null;
      return;
    }
    if (fence) return;
    const h = /^(#{2,6})\s+(.*)$/.exec(raw);
    if (h) {
      const level = h[1].length;
      const heading = h[2].trim();
      if (level === 2) {
        section = heading;
        activePriority = /^(P[0-3])\b/.exec(heading)?.[1] ?? null;
      } else if (/^(P[0-3]|Deferred|Completed)\b/i.test(heading)) {
        section = heading;
        activePriority = /^(P[0-3])\b/.exec(heading)?.[1] ?? null;
      }
      return;
    }
    const m = TASK.exec(raw);
    if (!m) return;
    const rest = m[2];
    const id = /<!--\s*id:\s*([\w-]+)\s*-->/.exec(rest)?.[1] ?? null;
    const text = rest.replace(/<!--.*?-->/g, "").trim();
    const createdM = /^t-(\d{4})(\d{2})(\d{2})-\d+$/.exec(id ?? "");
    const createdStr = createdM ? createdM[1] + "-" + createdM[2] + "-" + createdM[3] : null;
    const rawDue = rawField(text, "due");
    const rawDef = rawField(text, "deferred until");
    const rawComp = rawField(text, "completed");
    tasks.push({
      line: i + 1,
      id,
      section,
      priority: activePriority,
      done: m[1].toLowerCase() === "x",
      text,
      due: field(text, "due"),
      invalid_due: rawDue && !isValidDate(rawDue) ? rawDue : null,
      deferred_until: field(text, "deferred until"),
      invalid_deferred: rawDef && !isValidDate(rawDef) ? rawDef : null,
      completed: field(text, "completed"),
      invalid_completed: rawComp && !isValidDate(rawComp) ? rawComp : null,
      created: createdStr && isValidDate(createdStr) ? createdStr : null,
    });
  });
  return tasks;
}

export function audit(markdown, { today, stuckDays = 7, weekDays = 14, backlogDays = 30 } = {}) {
  if (!isValidDate(today)) throw new Error("today must be a valid YYYY-MM-DD calendar date");
  const tasks = parseTasks(markdown);
  const open = tasks.filter((t) => !t.done);
  // Resume-on convention: a task deferred until YYYY-MM-DD is actively deferred
  // only while YYYY-MM-DD is strictly in the future; on YYYY-MM-DD it resumes.
  const isActivelyDeferred = (t) => Boolean(t.deferred_until && t.deferred_until > today);
  const flag = (t, reason) => ({ line: t.line, id: t.id, text: t.text, reason });
  const flags = [];
  for (const t of open) {
    if (/^completed\b/i.test(t.section ?? "")) {
      flags.push(flag(t, "unchecked task under Completed"));
    }
    const activelyDeferred = isActivelyDeferred(t);
    if (t.invalid_due) flags.push(flag(t, "invalid due date " + t.invalid_due));
    if (t.invalid_deferred) flags.push(flag(t, "invalid deferred date " + t.invalid_deferred));
    if (/^deferred\b/i.test(t.section ?? "") && !t.deferred_until && !t.invalid_deferred) {
      flags.push(flag(t, "deferred task missing resume date (add deferred until: YYYY-MM-DD)"));
    }
    if (!activelyDeferred && t.due && t.due < today) flags.push(flag(t, "overdue by " + days(today, t.due) + " days"));
    if (t.deferred_until && t.deferred_until <= today) flags.push(flag(t, "deferral ended " + t.deferred_until));
    const age = t.created ? days(today, t.created) : null;
    if ((t.priority === "P0" || t.priority === "P1") && age > stuckDays) flags.push(flag(t, t.priority + " task added " + age + " days ago"));
    if (t.priority === "P2" && age > weekDays) flags.push(flag(t, "this-week task added " + age + " days ago"));
    if (t.priority === "P3" && age > backlogDays) flags.push(flag(t, "backlog task added " + age + " days ago"));
  }
  for (const t of tasks) {
    if (!t.id) flags.push(flag(t, "has no id"));
    if (t.invalid_completed) flags.push(flag(t, "invalid completion date " + t.invalid_completed));
  }
  const byText = new Map();
  for (const t of open) {
    const k = norm(t.text);
    if (!k) continue;
    if (byText.has(k)) flags.push(flag(t, "duplicate of line " + byText.get(k).line));
    else byText.set(k, t);
  }
  for (const t of tasks.filter((x) => x.done && !x.completed)) flags.push(flag(t, "done with no completion date"));
  const ids = new Map();
  for (const t of tasks.filter((x) => x.id)) {
    if (ids.has(t.id)) flags.push(flag(t, "id also used on line " + ids.get(t.id)));
    else ids.set(t.id, t.line);
  }
  return {
    today,
    counts: { open: open.length, done: tasks.length - open.length, by_priority: Object.fromEntries(["P0", "P1", "P2", "P3"].map((p) => [p, open.filter((t) => t.priority === p).length])) },
    flags: flags.sort((a, b) => a.line - b.line),
    open: open.map(({ line, id, priority, section, text, due, deferred_until }) => ({
      line,
      id,
      priority: priority ?? section,
      text,
      due,
      ...(isActivelyDeferred({ section, deferred_until }) ? { deferred: true } : {}),
    })),
  };
}

export function main(argv = process.argv.slice(2), { run, env = process.env, write = (s) => process.stdout.write(s + "\n"), writeErr = (s) => process.stderr.write(s + "\n"), todayDefault, readStdin = () => readFileSync(0, "utf8") } = {}) {
  const exec = run ?? makeScriptRunner({ env, maxBuffer: 16 * 1024 * 1024 });
  const opt = { file: null, stdin: false, sourceLabel: null, today: todayDefault ?? new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()) };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--file") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) { write("--file requires a path"); return 2; }
      opt.file = val;
    } else if (a === "--stdin") {
      opt.stdin = true;
    } else if (a === "--source-label") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) { write("--source-label requires a label (e.g. ops/tasks)"); return 2; }
      opt.sourceLabel = val;
    } else if (a === "--today") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) { write("--today requires YYYY-MM-DD"); return 2; }
      opt.today = val;
    } else if (a === "-h" || a === "--help") {
      write("usage: audit.mjs [--file <tasks.md> | --stdin] [--source-label <label>] [--today YYYY-MM-DD]   (default: the ops/tasks page in GBrain)");
      return 0;
    } else {
      write("unknown option: " + a);
      return 2;
    }
  }
  if (opt.file && opt.stdin) { write("use either --file or --stdin, not both"); return 2; }
  if (!isValidDate(opt.today)) { write("--today must be a valid YYYY-MM-DD calendar date"); return 2; }
  let markdown;
  let sourceKind = "gbrain";
  let sourceLocator = "ops/tasks";
  if (opt.file) {
    sourceKind = "file";
    sourceLocator = opt.file;
    try { markdown = readFileSync(opt.file, "utf8"); } catch { write(JSON.stringify({ ok: false, problem: "could not read the task file" })); return 1; }
  } else if (opt.stdin) {
    sourceKind = "stdin";
    sourceLocator = "stdin";
    try { markdown = readStdin(); } catch { write(JSON.stringify({ ok: false, problem: "could not read tasks from stdin" })); return 1; }
  } else {
    const r = exec("gbrain", ["get", "ops/tasks"]);
    if (r.code !== 0) {
      const errLine = redactSecretText(String(r.err || "")).trim().split("\n")[0];
      const refusal = classifyRunResult(r);
      if (refusal.unavailable) {
        const problem = r.code === 127 && (refusal.code === "launcher_missing" || refusal.code === "GSKILLS_GBRAIN_MISSING")
          ? "GBrain is not installed"
          : (errLine && refusal.kind === "auth"
            ? "gbrain get ops/tasks failed (exit " + r.code + ": " + errLine + "); " + refusal.message
            : refusal.message);
        write(JSON.stringify({ ok: false, exit_code: r.code, code: refusal.code, kind: refusal.kind, problem, ...(refusal.fixLine ? { fix: refusal.fixLine } : {}) }));
        writeErr(formatUnavailableStderr(refusal));
        return SKILL_EXIT_UNAVAILABLE;
      }
      const notFound = /not found|no such page|does not exist/i.test(errLine);
      const problem = notFound
        ? "ops/tasks was not found in GBrain; it may not exist yet (daily-task-manager creates it)"
        : "gbrain get ops/tasks failed (exit " + r.code + (errLine ? ": " + errLine : "") + "); do not assume the page is missing";
      write(JSON.stringify({ ok: false, exit_code: r.code, problem }));
      return 1;
    }
    markdown = r.out;
  }
  const source = opt.sourceLabel ?? sourceLocator;
  write(JSON.stringify({ ok: true, source, source_kind: sourceKind, source_locator: sourceLocator, ...(opt.sourceLabel ? { source_label: opt.sourceLabel } : {}), ...audit(markdown, { today: opt.today }) }, null, 2));
  return 0;
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isMain()) process.exitCode = main();
