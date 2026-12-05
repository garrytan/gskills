#!/usr/bin/env node
// Reads the user's task list (the ops/tasks page that daily-task-manager keeps)
// and lists what needs a look: overdue, past a deferral date, stuck at the top
// of the list, old in the backlog, duplicated, or missing an id. It never
// changes the list; the agent proposes changes and makes them on the user's word.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DAY = 86_400_000;
const TASK = /^\s*[-*]\s+\[( |x|X)\]\s+(.*)$/;

function defaultRun(cmd, args) {
  try { return { code: 0, out: execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 }) }; }
  catch (e) { return { code: e.code === "ENOENT" ? 127 : typeof e.status === "number" ? e.status : 1, out: String(e.stdout || "") }; }
}

const field = (text, name) => new RegExp("\\(" + name + ":\\s*(\\d{4}-\\d{2}-\\d{2})", "i").exec(text)?.[1] ?? null;
const days = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / DAY);
const norm = (s) => s.toLowerCase().replace(/\(([a-z ]+):[^)]*\)/g, "").replace(/[^a-z0-9]+/g, " ").trim();

export function parseTasks(markdown) {
  const tasks = [];
  let section = null;
  const body = markdown.replace(/^---\n[\s\S]*?\n---\n?/, (m) => "\n".repeat(m.split("\n").length - 1));
  body.split("\n").forEach((raw, i) => {
    const h = /^#{2,3}\s+(.*)$/.exec(raw);
    if (h) { section = h[1].trim(); return; }
    const m = TASK.exec(raw);
    if (!m) return;
    const rest = m[2];
    const id = /<!--\s*id:\s*([\w-]+)\s*-->/.exec(rest)?.[1] ?? null;
    const text = rest.replace(/<!--.*?-->/g, "").trim();
    const created = /^t-(\d{4})(\d{2})(\d{2})-\d+$/.exec(id ?? "");
    tasks.push({
      line: i + 1,
      id,
      section,
      priority: /^(P[0-3])\b/.exec(section ?? "")?.[1] ?? null,
      done: m[1].toLowerCase() === "x",
      text,
      due: field(text, "due"),
      deferred_until: field(text, "deferred until"),
      completed: field(text, "completed"),
      created: created ? created[1] + "-" + created[2] + "-" + created[3] : null,
    });
  });
  return tasks;
}

export function audit(markdown, { today, stuckDays = 7, weekDays = 14, backlogDays = 30 } = {}) {
  const tasks = parseTasks(markdown);
  const open = tasks.filter((t) => !t.done);
  const flag = (t, reason) => ({ line: t.line, id: t.id, text: t.text, reason });
  const flags = [];
  for (const t of open) {
    if (t.due && t.due < today) flags.push(flag(t, "overdue by " + days(today, t.due) + " days"));
    if (t.deferred_until && t.deferred_until < today) flags.push(flag(t, "deferral ended " + t.deferred_until));
    const age = t.created ? days(today, t.created) : null;
    if ((t.priority === "P0" || t.priority === "P1") && age > stuckDays) flags.push(flag(t, t.priority + " task added " + age + " days ago"));
    if (t.priority === "P2" && age > weekDays) flags.push(flag(t, "this-week task added " + age + " days ago"));
    if (t.priority === "P3" && age > backlogDays) flags.push(flag(t, "backlog task added " + age + " days ago"));
    if (!t.id) flags.push(flag(t, "has no id"));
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
    open: open.map(({ line, id, priority, section, text, due }) => ({ line, id, priority: priority ?? section, text, due })),
  };
}

export function main(argv = process.argv.slice(2), { run = defaultRun, write = (s) => process.stdout.write(s + "\n"), todayDefault } = {}) {
  const opt = { file: null, today: todayDefault ?? new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()) };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--file") opt.file = argv[++i];
    else if (a === "--today") opt.today = argv[++i];
    else if (a === "-h" || a === "--help") { write("usage: audit.mjs [--file <tasks.md>] [--today YYYY-MM-DD]   (default: the ops/tasks page in GBrain)"); return 0; }
    else { write("unknown option: " + a); return 2; }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opt.today ?? "")) { write("--today must be YYYY-MM-DD"); return 2; }
  let markdown;
  if (opt.file) {
    try { markdown = readFileSync(opt.file, "utf8"); } catch { write(JSON.stringify({ ok: false, problem: "could not read the task file" })); return 1; }
  } else {
    const r = run("gbrain", ["get", "ops/tasks"]);
    if (r.code !== 0) { write(JSON.stringify({ ok: false, problem: r.code === 127 ? "GBrain is not installed" : "the ops/tasks page could not be read; it may not exist yet (daily-task-manager creates it)" })); return 1; }
    markdown = r.out;
  }
  write(JSON.stringify({ ok: true, ...audit(markdown, { today: opt.today }) }, null, 2));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = main();
