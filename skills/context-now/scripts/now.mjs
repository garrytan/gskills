#!/usr/bin/env node
// Prints the current time where the user is and their next and last meetings,
// read from the calendar pages GBrain keeps. Never guesses: an unreadable
// calendar is reported as unreadable, not as an empty day.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const DAY = 86_400_000;

function defaultRun(cmd, args) {
  try { return { code: 0, out: execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 }) }; }
  catch (e) { return { code: e.code === "ENOENT" ? 127 : typeof e.status === "number" ? e.status : 1, out: String(e.stdout || "") }; }
}

function json(r) {
  if (r.code !== 0) return null;
  try { return JSON.parse(r.out); } catch { return null; }
}

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

// Calendar pages live at calendar/YYYY/MM/YYYY-MM-DD-<title>-<id>, dated in UTC.
export function readCalendar(fromMs, toMs, run = defaultRun) {
  const any = json(run("gbrain", ["find", "calendar/", "--type", "meeting", "--source-id", "__all__", "--limit", "1", "--json"]));
  if (!any || !Array.isArray(any.pages)) return { status: "unreadable", reason: "gbrain find failed or GBrain is not installed", events: [] };
  if (!any.pages?.length) return { status: "none", reason: "no calendar pages in the brain; connect a calendar with: gbrain google setup", events: [] };
  const events = [];
  let partial = false;
  for (let t = fromMs - DAY; t <= toMs + DAY; t += DAY) {
    const d = utcDay(t);
    const found = json(run("gbrain", ["find", "calendar/" + d.slice(0, 4) + "/" + d.slice(5, 7) + "/" + d, "--type", "meeting", "--source-id", "__all__", "--limit", "200", "--json"]));
    if (!found || !Array.isArray(found.pages)) { partial = true; continue; }
    if (found.complete === false) partial = true;
    for (const p of found.pages ?? []) {
      const page = json(run("gbrain", ["get", p.slug, "--json"]));
      if (!page) { partial = true; continue; }
      const fm = page.frontmatter ?? {};
      const start = Date.parse(fm.start), end = Date.parse(fm.end || fm.start);
      if (Number.isNaN(start)) { partial = true; continue; }
      if (end < fromMs || start > toMs) continue;
      events.push({ slug: p.slug, title: page.title || fm.title || p.title || "(untitled)", start: new Date(start).toISOString(), end: new Date(Number.isNaN(end) ? start : end).toISOString(), all_day: fm.all_day === true || fm.all_day === "true", ...(fm.location ? { location: String(fm.location) } : {}), attendees: Array.isArray(fm.attendees) ? fm.attendees.length : 0 });
    }
  }
  const seen = new Set();
  const unique = events.filter((e) => (seen.has(e.slug) ? false : seen.add(e.slug))).sort((a, b) => a.start.localeCompare(b.start));
  return { status: partial ? "partial" : "read", ...(partial ? { reason: "some calendar days could not be read; do not treat a missing meeting as no meeting" } : {}), events: unique };
}

export function localParts(ms, timeZone) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" });
  const parts = Object.fromEntries(f.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return { date: parts.year + "-" + parts.month + "-" + parts.day, time: parts.hour + ":" + parts.minute, weekday: parts.weekday, zone: parts.timeZoneName };
}

function span(minutes) {
  const m = Math.abs(Math.round(minutes));
  if (m < 60) return m + " min";
  const h = Math.floor(m / 60), r = m % 60;
  return h + " h" + (r ? " " + r + " min" : "");
}

export function now({ nowMs = Date.now(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, aheadHours = 24, backHours = 12, run = defaultRun } = {}) {
  const cal = readCalendar(nowMs - backHours * 3_600_000, nowMs + aheadHours * 3_600_000, run);
  const timed = cal.events.filter((e) => !e.all_day);
  const at = (e) => ({ ...e, local_start: localParts(Date.parse(e.start), timeZone).time, minutes_until: Math.round((Date.parse(e.start) - nowMs) / 60_000) });
  return {
    now: new Date(nowMs).toISOString(),
    time_zone: timeZone,
    local: localParts(nowMs, timeZone),
    calendar: cal.status,
    ...(cal.reason ? { calendar_note: cal.reason } : {}),
    in_progress: timed.filter((e) => Date.parse(e.start) <= nowMs && Date.parse(e.end) > nowMs).map(at),
    upcoming: timed.filter((e) => Date.parse(e.start) > nowMs).slice(0, 5).map(at),
    recent: timed.filter((e) => Date.parse(e.end) <= nowMs).sort((a, b) => b.end.localeCompare(a.end)).slice(0, 3).map(at),
    ahead_hours: aheadHours,
    all_day_today: cal.events.filter((e) => { const today = localParts(nowMs, timeZone).date; return e.all_day && e.start.slice(0, 10) <= today && (e.end.slice(0, 10) > today || e.end === e.start); }).map((e) => e.title),
  };
}

export function oneLine(r) {
  const head = r.local.weekday + " " + r.local.date + ", " + r.local.time + " " + r.local.zone + " (" + r.time_zone + ").";
  if (r.calendar === "unreadable" || r.calendar === "none") return head + " Calendar: " + r.calendar + ".";
  const parts = [];
  for (const e of r.in_progress) parts.push("Now: " + e.title + " (ends " + localParts(Date.parse(e.end), r.time_zone).time + ")");
  const next = r.upcoming[0];
  if (next) parts.push("Next: " + next.title + " in " + span(next.minutes_until) + " (" + next.local_start + ")");
  else parts.push(r.calendar === "partial" ? "No meeting found in the next " + r.ahead_hours + " h, but the calendar was only partly readable" : "Nothing else in the synced calendar in the next " + r.ahead_hours + " h");
  return head + " " + parts.join(". ") + "." + (r.calendar === "partial" && next ? " (calendar partly unreadable)" : "");
}

export function main(argv = process.argv.slice(2), { run = defaultRun, nowMs = Date.now(), write = (s) => process.stdout.write(s + "\n") } = {}) {
  const opt = { line: false, tz: undefined, ahead: 24 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--line") opt.line = true;
    else if (a === "--tz") opt.tz = argv[++i];
    else if (a === "--ahead") opt.ahead = Number(argv[++i]);
    else if (a === "-h" || a === "--help") { write("usage: now.mjs [--line] [--tz <IANA zone>] [--ahead <hours>]"); return 0; }
    else { write("unknown option: " + a); return 2; }
  }
  if (opt.tz) { try { new Intl.DateTimeFormat("en-US", { timeZone: opt.tz }); } catch { write("not a time zone: " + opt.tz); return 2; } }
  if (!(opt.ahead > 0 && opt.ahead <= 24 * 14)) { write("--ahead must be between 1 and 336 hours"); return 2; }
  const r = now({ nowMs, run, aheadHours: opt.ahead, ...(opt.tz ? { timeZone: opt.tz } : {}) });
  write(opt.line ? oneLine(r) : JSON.stringify(r, null, 2));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = main();
