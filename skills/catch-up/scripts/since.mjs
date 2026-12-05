#!/usr/bin/env node
// The facts behind "since you were last here": when the user was last here,
// who is waiting on them, what is on the calendar today and tomorrow, what
// changed in the brain since then, and whether the weekly look-back is due.
// It only reads GBrain. The one thing it writes is its own small state file.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readEnv } from "../../../lib/env.mjs";

const DAY = 86_400_000;
const SYNCED = ["calendar/", "emails/", "slack/"];

function defaultRun(cmd, args) {
  try { return { code: 0, out: execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 }) }; }
  catch (e) { return { code: e.code === "ENOENT" ? 127 : typeof e.status === "number" ? e.status : 1, out: String(e.stdout || "") }; }
}

function json(r) {
  if (!r.out) return null;
  try { return JSON.parse(r.out); } catch { return null; }
}

export function gskillsHome(env = process.env) {
  return readEnv("GSKILLS_HOME", { env }) ?? join(homedir(), ".gskills");
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

export function writeState(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

export function localDate(ms, timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return p.year + "-" + p.month + "-" + p.day;
}

export function isoWeek(ms, timeZone) {
  const [y, m, d] = localDate(ms, timeZone).split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const first = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return t.getUTCFullYear() + "-W" + String(Math.ceil(((t - first) / DAY + 1) / 7)).padStart(2, "0");
}

const read = (r) => (r.code === 0 ? json(r) : null);

function calendar(fromMs, toMs, timeZone, run) {
  const any = read(run("gbrain", ["find", "calendar/", "--type", "meeting", "--source-id", "__all__", "--limit", "1", "--json"]));
  if (!any || !Array.isArray(any.pages)) return { status: "unreadable", events: [] };
  if (!any.pages?.length) return { status: "none", events: [] };
  const events = [], seen = new Set();
  let partial = false;
  for (let t = fromMs - DAY; t <= toMs + DAY; t += DAY) {
    const d = new Date(t).toISOString().slice(0, 10);
    const found = read(run("gbrain", ["find", "calendar/" + d.slice(0, 4) + "/" + d.slice(5, 7) + "/" + d, "--type", "meeting", "--source-id", "__all__", "--limit", "200", "--json"]));
    if (!found || !Array.isArray(found.pages)) { partial = true; continue; }
    if (found.complete === false) partial = true;
    for (const p of found.pages) {
      if (seen.has(p.slug)) continue;
      seen.add(p.slug);
      const page = read(run("gbrain", ["get", p.slug, "--json"]));
      if (!page) { partial = true; continue; }
      const fm = page.frontmatter ?? {};
      const start = Date.parse(fm.start), end = Date.parse(fm.end || fm.start);
      if (Number.isNaN(start) || end < fromMs || start > toMs) continue;
      const allDay = fm.all_day === true || fm.all_day === "true";
      events.push({ slug: p.slug, title: page.title || fm.title || "(untitled)", start: new Date(start).toISOString(), day: allDay ? String(fm.start).slice(0, 10) : localDate(start, timeZone), all_day: allDay, attendees: Array.isArray(fm.attendees) ? fm.attendees.length : 0 });
    }
  }
  events.sort((a, b) => a.start.localeCompare(b.start));
  return { status: partial ? "partial" : "read", events };
}

function waiting(run, top) {
  const r = run("gbrain", ["waiting", "--top", String(top), "--json"]);
  const w = json(r);
  if (!w) return { status: "unreadable" };
  if (w.ok === false) return { status: "refused", problem: w.error?.problem ?? w.text ?? "gbrain waiting refused", fix: w.error?.fix ?? w.next_action?.command ?? null };
  if (w.no_google_sources) return { status: "not-connected" };
  return {
    status: w.completeness === "partial" || w.held?.length ? "partial" : "read",
    count: w.count ?? 0,
    groups: (w.groups ?? []).map((g) => ({ counterparty: g.counterparty, loop_count: g.loop_count, nearest_due_at: g.nearest_due_at ?? null, loops: (g.loops ?? []).slice(0, 3).map((l) => ({ id: l.id, loop_type: l.loop_type, summary: l.summary, due_at: l.due_at ?? null, ...(l.deep_link ? { deep_link: l.deep_link } : {}) })), ...(g.context?.summary ? { context: String(g.context.summary).slice(0, 240) } : {}), ...(g.context?.last_touched?.last_timeline_date ? { last_touched: g.context.last_touched.last_timeline_date } : {}) })),
    ...(w.held?.length ? { held: w.held.length } : {}),
    ...(w.withheld_noise ? { withheld_noise: w.withheld_noise.loop_count } : {}),
  };
}

const CHANGES_LIMIT = 500;

function changes(sinceIso, run) {
  const rows = json(run("gbrain", ["list", "--updated-after", sinceIso, "--sort", "updated_desc", "--limit", String(CHANGES_LIMIT), "--json"]));
  if (!Array.isArray(rows)) return { status: "unreadable" };
  const synced = {}, pages = [];
  for (const p of rows) {
    const s = SYNCED.find((x) => p.slug.startsWith(x));
    if (s) synced[s.slice(0, -1)] = (synced[s.slice(0, -1)] ?? 0) + 1;
    else pages.push({ slug: p.slug, title: p.title, type: p.type });
  }
  return { status: rows.length >= CHANGES_LIMIT || rows.length === 100 ? "more" : "read", synced, pages: pages.slice(0, 15), other_pages: Math.max(0, pages.length - 15) };
}

export function since({ nowMs = Date.now(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, env = process.env, run = defaultRun, top = 5 } = {}) {
  const home = gskillsHome(env);
  const prev = readJson(join(home, "skill-state", "catch-up.json")) ?? {};
  const install = readJson(join(home, "state.json"));
  const lastMs = Date.parse(prev.last_seen ?? "");
  const firstRun = Number.isNaN(lastMs);
  const fromMs = firstRun ? nowMs - DAY : lastMs;
  const today = localDate(nowMs, timeZone);
  const [y, m, d] = today.split("-").map(Number);
  const tomorrow = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  const cal = calendar(nowMs - DAY, nowMs + 2 * DAY, timeZone, run);
  const weekNow = isoWeek(nowMs, timeZone);
  return {
    now: new Date(nowMs).toISOString(),
    time_zone: timeZone,
    level: typeof install?.level === "number" ? install.level : null,
    first_run: firstRun,
    last_seen: firstRun ? null : new Date(lastMs).toISOString(),
    away_hours: firstRun ? null : Math.round((nowMs - lastMs) / 360_000) / 10,
    waiting: waiting(run, top),
    calendar: {
      status: cal.status,
      today: cal.events.filter((e) => e.day === today).map(({ day, ...e }) => ({ ...e, minutes_until: Math.round((Date.parse(e.start) - nowMs) / 60_000) })),
      tomorrow: cal.events.filter((e) => e.day === tomorrow).map(({ day, ...e }) => e),
    },
    changed: changes(new Date(fromMs).toISOString(), run),
    weekly_due: prev.last_weekly_week !== weekNow,
    week: weekNow,
  };
}

export function main(argv = process.argv.slice(2), { run = defaultRun, nowMs = Date.now(), env = process.env, write = (s) => process.stdout.write(s + "\n") } = {}) {
  const opt = { peek: false, weeklyDone: false, tz: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--peek") opt.peek = true;
    else if (a === "--weekly-done") opt.weeklyDone = true;
    else if (a === "--tz") opt.tz = argv[++i];
    else if (a === "-h" || a === "--help") { write("usage: since.mjs [--peek] [--tz <IANA zone>] | since.mjs --weekly-done"); return 0; }
    else { write("unknown option: " + a); return 2; }
  }
  const timeZone = opt.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try { new Intl.DateTimeFormat("en-US", { timeZone }); } catch { write("not a time zone: " + opt.tz); return 2; }
  const path = join(gskillsHome(env), "skill-state", "catch-up.json");
  const prev = readJson(path) ?? {};
  if (opt.weeklyDone) {
    writeState(path, { ...prev, last_weekly_week: isoWeek(nowMs, timeZone) });
    write("weekly look-back recorded for " + isoWeek(nowMs, timeZone));
    return 0;
  }
  const r = since({ nowMs, timeZone, env, run });
  if (!opt.peek && r.changed.status !== "unreadable") writeState(path, { ...prev, last_seen: r.now });
  write(JSON.stringify(r, null, 2));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = main();
