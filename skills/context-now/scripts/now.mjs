#!/usr/bin/env node
// Prints the current time where the user is and (unless --clock-only) their
// next and last meetings read from GBrain's calendar pages. Never guesses: an
// unreadable calendar is reported as unreadable, not as an empty day.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  classifyRunResult,
  formatUnavailableStderr,
  makeScriptRunner,
  readGskillsState,
  SKILL_EXIT_UNAVAILABLE,
} from "../../../lib/gbrain-bin.mjs";

const DAY = 86_400_000;
const CLI_TIMEOUT_MS = 30_000;
const CARRY_IN_DAYS = 7;

function json(r) {
  if (r.code !== 0) return null;
  try { return JSON.parse(r.out); } catch { return null; }
}

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

function addDays(ymd, delta) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function sanitizeLocation(raw) {
  const s = String(raw || "").replace(/[\r\n\t]+/g, " ").trim();
  if (!s) return "";
  // Strip query strings/fragments from meeting URLs (e.g. Zoom ?pwd= / Meet passcodes).
  return s.replace(/https?:\/\/[^\s]+/gi, (m) => {
    try {
      const u = new URL(m);
      return u.origin + u.pathname;
    } catch {
      return m.split(/[?#]/)[0];
    }
  });
}

function sanitizeTitle(raw) {
  return String(raw || "(untitled)").replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 160) || "(untitled)";
}

// Calendar pages live at calendar/YYYY/MM/YYYY-MM-DD-<title>-<id>, dated in UTC.
export function readCalendar(fromMs, toMs, run, { env = process.env } = {}) {
  const exec = run ?? makeScriptRunner({ env, timeoutMs: CLI_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  const probe = exec("gbrain", ["find", "calendar/", "--type", "meeting", "--source-id", "__all__", "--limit", "1", "--json"]);
  const any = json(probe);
  if (!any || !Array.isArray(any.pages)) {
    const refusal = classifyRunResult(probe);
    if (refusal.unavailable) {
      return { status: "unreadable", reason: refusal.message, ...(refusal.fixLine ? { fix: refusal.fixLine } : {}), refusal, events: [] };
    }
    return { status: "unreadable", reason: "gbrain find failed or GBrain CLI is not installed", events: [] };
  }
  if (!any.pages?.length) {
    const st = readGskillsState(env);
    const isRemote = st?.install_profile === "remote" || Boolean(probe.resolved?.connection);
    return {
      status: "none",
      reason: isRemote
        ? "no calendar pages in the remote brain; ask the host admin to connect a calendar on the GBrain host (gbrain google setup)"
        : "no calendar pages in the brain; connect a calendar with: gbrain google setup",
      events: [],
    };
  }
  const events = [];
  const seenSlugs = new Set();
  const minDay = utcDay(fromMs - DAY);
  const maxDay = utcDay(toMs + DAY);
  const scanStartDay = addDays(utcDay(fromMs), -CARRY_IN_DAYS);
  let partial = false;
  let readPages = 0;
  let firstAuthRefusal = null;
  for (let d = scanStartDay; d <= maxDay; d = addDays(d, 1)) {
    const foundRes = exec("gbrain", ["find", "calendar/" + d.slice(0, 4) + "/" + d.slice(5, 7) + "/" + d, "--type", "meeting", "--source-id", "__all__", "--limit", "200", "--json"]);
    const found = json(foundRes);
    if (!found || !Array.isArray(found.pages)) {
      const refusal = classifyRunResult(foundRes);
      if (refusal.unavailable) {
        return { status: "unreadable", reason: refusal.message, ...(refusal.fixLine ? { fix: refusal.fixLine } : {}), refusal, events: [] };
      }
      partial = true;
      continue;
    }
    if (found.complete === false) partial = true;
    for (const p of found.pages ?? []) {
      if (!p || typeof p.slug !== "string" || seenSlugs.has(p.slug)) continue;
      seenSlugs.add(p.slug);
      const pageRes = exec("gbrain", ["get", p.slug, "--json"]);
      const page = json(pageRes);
      if (!page) {
        const refusal = classifyRunResult(pageRes);
        if (refusal.unavailable) {
          if (refusal.kind === "auth") {
            if (!firstAuthRefusal) firstAuthRefusal = refusal;
            partial = true;
            continue;
          }
          return { status: "unreadable", reason: refusal.message, ...(refusal.fixLine ? { fix: refusal.fixLine } : {}), refusal, events: [] };
        }
        partial = true;
        continue;
      }
      readPages++;
      const fm = page.frontmatter ?? {};
      const allDay = fm.all_day === true || fm.all_day === "true";
      const start = Date.parse(fm.start), end = Date.parse(fm.end || fm.start);
      if (Number.isNaN(start)) { partial = true; continue; }
      const startDay = String(fm.start).slice(0, 10);
      const endDay = String(fm.end || fm.start).slice(0, 10);
      if (allDay) {
        if (endDay < minDay || startDay > maxDay) continue;
      } else if (end < fromMs || start > toMs) {
        continue;
      }
      const loc = fm.location ? sanitizeLocation(fm.location) : "";
      events.push({
        slug: p.slug,
        title: sanitizeTitle(page.title || fm.title || p.title || "(untitled)"),
        start: allDay ? startDay : new Date(start).toISOString(),
        end: allDay ? endDay : new Date(Number.isNaN(end) ? start : end).toISOString(),
        all_day: allDay,
        ...(allDay ? { start_day: startDay, end_day: endDay } : {}),
        ...(loc ? { location: loc } : {}),
        attendees: Array.isArray(fm.attendees) ? fm.attendees.length : 0,
      });
    }
  }
  if (readPages === 0 && firstAuthRefusal) {
    return { status: "unreadable", reason: firstAuthRefusal.message, ...(firstAuthRefusal.fixLine ? { fix: firstAuthRefusal.fixLine } : {}), refusal: firstAuthRefusal, events: [] };
  }
  events.sort((a, b) => a.start.localeCompare(b.start));
  return {
    status: partial ? "partial" : "read",
    ...(partial ? { reason: "some calendar days could not be read; do not treat a missing meeting as no meeting" } : {}),
    events,
  };
}

export function localParts(ms, timeZone) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" });
  const parts = Object.fromEntries(f.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return {
    weekday: parts.weekday,
    date: parts.year + "-" + parts.month + "-" + parts.day,
    time: parts.hour + ":" + parts.minute,
    zone: parts.timeZoneName,
  };
}

export function span(minutes) {
  const abs = Math.abs(Math.round(minutes));
  const h = Math.floor(abs / 60), m = abs % 60;
  return h ? (m ? h + " h " + m + " min" : h + " h") : m + " min";
}

function allDayMatches(e, localDateStr) {
  const s = e.start_day ?? String(e.start).slice(0, 10);
  const end = e.end_day ?? String(e.end || e.start).slice(0, 10);
  return end === s ? s === localDateStr : s <= localDateStr && end > localDateStr;
}

export function now({ nowMs = Date.now(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, run, env = process.env, aheadHours = 24, backHours = 6, clockOnly = false } = {}) {
  const local = localParts(nowMs, timeZone);
  if (clockOnly) {
    return { now: new Date(nowMs).toISOString(), time_zone: timeZone, local, calendar: "skipped", in_progress: [], upcoming: [], upcoming_total: 0, recent: [], ahead_hours: aheadHours, all_day_today: [], all_day_upcoming: [] };
  }
  const cal = readCalendar(nowMs - backHours * 3_600_000, nowMs + aheadHours * 3_600_000, run, { env });
  const timed = cal.events.filter((e) => !e.all_day);
  const at = (e) => {
    const lp = localParts(Date.parse(e.start), timeZone);
    return {
      ...e,
      local_start: lp.time,
      local_date: lp.date,
      local_weekday: lp.weekday,
      minutes_until: Math.round((Date.parse(e.start) - nowMs) / 60_000),
    };
  };
  const allUpcoming = timed.filter((e) => Date.parse(e.start) > nowMs).map(at);
  const endLocalDate = localParts(nowMs + aheadHours * 3_600_000, timeZone).date;
  const allDayUpcoming = cal.events
    .filter((e) => e.all_day && !allDayMatches(e, local.date) && (e.start_day ?? e.start) <= endLocalDate && (e.end_day ?? e.end) > local.date)
    .map((e) => ({ title: e.title, start_day: e.start_day ?? e.start, end_day: e.end_day ?? e.end }));
  const result = {
    now: new Date(nowMs).toISOString(),
    time_zone: timeZone,
    local,
    calendar: cal.status,
    carry_in_lookback_days: CARRY_IN_DAYS,
    ...(cal.reason ? { calendar_note: cal.reason } : {}),
    ...(cal.fix ? { calendar_fix: cal.fix } : {}),
    in_progress: timed.filter((e) => Date.parse(e.start) <= nowMs && Date.parse(e.end) > nowMs).map(at),
    upcoming: allUpcoming,
    upcoming_total: allUpcoming.length,
    recent: timed.filter((e) => Date.parse(e.end) <= nowMs).sort((a, b) => b.end.localeCompare(a.end)).slice(0, 3).map(at),
    ahead_hours: aheadHours,
    all_day_today: cal.events.filter((e) => e.all_day && allDayMatches(e, local.date)).map((e) => e.title),
    all_day_upcoming: allDayUpcoming,
  };
  if (cal.refusal?.unavailable) {
    Object.defineProperty(result, "_refusal", { value: cal.refusal, enumerable: false });
  }
  return result;
}

export function oneLine(r) {
  const head = r.local.weekday + " " + r.local.date + ", " + r.local.time + " " + r.local.zone + " (" + r.time_zone + ").";
  if (r.calendar === "skipped") return head;
  if (r.calendar === "unreadable" || r.calendar === "none") return head + " Calendar: " + r.calendar + ".";
  const parts = [];
  if (Array.isArray(r.all_day_today) && r.all_day_today.length > 0) parts.push("All day: " + r.all_day_today.map(sanitizeTitle).join(", "));
  for (const e of r.in_progress) parts.push("Now: " + sanitizeTitle(e.title) + " (ends " + localParts(Date.parse(e.end), r.time_zone).time + ")");
  const next = r.upcoming[0];
  if (next) {
    const when = next.local_date && next.local_date !== r.local.date ? next.local_weekday + " " + next.local_date + " " + next.local_start : next.local_start;
    parts.push("Next: " + sanitizeTitle(next.title) + " in " + span(next.minutes_until) + " (" + when + ")");
  } else {
    parts.push(r.calendar === "partial" ? "No timed meeting found in the next " + r.ahead_hours + " h, but the calendar was only partly readable" : "No timed meetings in the synced calendar in the next " + r.ahead_hours + " h");
  }
  return head + " " + parts.join(". ") + "." + (r.calendar === "partial" && next ? " (calendar partly unreadable)" : "");
}

export function main(argv = process.argv.slice(2), { run, env = process.env, nowMs = Date.now(), write = (s) => process.stdout.write(s + "\n"), writeErr = (s) => process.stderr.write(s + "\n") } = {}) {
  const opt = { line: false, clockOnly: false, tz: undefined, ahead: 24 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--line") opt.line = true;
    else if (a === "--clock-only" || a === "--no-calendar") opt.clockOnly = true;
    else if (a === "--tz") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) { writeErr("not a time zone: " + (val ?? "")); return 2; }
      opt.tz = val;
    } else if (a === "--ahead") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) { writeErr("--ahead must be between 1 and 336 hours"); return 2; }
      opt.ahead = Number(val);
    } else if (a === "-h" || a === "--help") {
      write("usage: now.mjs [--line] [--clock-only|--no-calendar] [--tz <IANA zone>] [--ahead <hours>]");
      return 0;
    } else {
      writeErr("unknown option: " + a);
      return 2;
    }
  }
  if (opt.tz) { try { new Intl.DateTimeFormat("en-US", { timeZone: opt.tz }); } catch { writeErr("not a time zone: " + opt.tz); return 2; } }
  if (!(Number.isFinite(opt.ahead) && opt.ahead >= 1 && opt.ahead <= 24 * 14)) { writeErr("--ahead must be between 1 and 336 hours"); return 2; }
  const r = now({ nowMs, run, env, aheadHours: opt.ahead, clockOnly: opt.clockOnly, ...(opt.tz ? { timeZone: opt.tz } : {}) });
  write(opt.line ? oneLine(r) : JSON.stringify(r, null, 2));
  if (!opt.clockOnly && r._refusal?.unavailable && r._refusal.code !== "GSKILLS_GBRAIN_MISSING") {
    writeErr(formatUnavailableStderr(r._refusal));
    return SKILL_EXIT_UNAVAILABLE;
  }
  return 0;
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isMain()) process.exitCode = main();
