#!/usr/bin/env node
// The facts behind "since you were last here": when the user was last here,
// who is waiting on them, what is on the calendar today and tomorrow, what
// changed in the brain since then, and whether the weekly look-back is due.
// It only reads GBrain. The one thing it writes is its own small state file.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DAY = 86_400_000;
const CLOCK_SKEW_MS = 60_000;
const CLI_TIMEOUT_MS = 30_000;
const SYNCED = ["calendar/", "emails/", "slack/"];
const STRICT_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

function defaultRun(cmd, args) {
  try { return { code: 0, out: execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024, timeout: CLI_TIMEOUT_MS }) }; }
  catch (e) { return { code: e.code === "ENOENT" ? 127 : e.code === "ETIMEDOUT" ? 124 : typeof e.status === "number" ? e.status : 1, out: String(e.stdout || "") }; }
}

function json(r) {
  if (!r.out) return null;
  try { return JSON.parse(r.out); } catch { return null; }
}

export function gskillsHome(env = process.env) {
  const val = (env === process.env ? process.env.GSKILLS_HOME : env?.GSKILLS_HOME)?.trim();
  return val || join(homedir(), ".gskills");
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

export function writeState(path, data) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp";
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
}

function withStateLock(path, writeErr, fn) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = path + ".lock";
  let held = false;
  for (let i = 0; i < 40 && !held; i++) {
    try { writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 }); held = true; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let stale = false;
      try { stale = Date.now() - statSync(lock).mtimeMs > 60_000; } catch {}
      if (stale) { writeErr("stale catch-up state lock (" + lock + "); remove it if no catch-up process is running"); return 1; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  if (!held) { writeErr("another catch-up process holds " + lock + "; try again"); return 1; }
  try { return fn(); } finally { rmSync(lock, { force: true }); }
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

function addDays(ymd, delta) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function calendar(today, tomorrow, fromMs, toMs, nowMs, timeZone, run) {
  const probe = run("gbrain", ["find", "calendar/", "--type", "meeting", "--source-id", "__all__", "--limit", "1", "--json"]);
  const any = read(probe);
  if (!any || !Array.isArray(any.pages)) return { status: "unreadable", code: probe.code, events: [] };
  if (!any.pages?.length) return { status: "none", events: [] };
  const events = [], seen = new Set();
  let partial = false;
  // Scan 7 days back so ongoing multi-day conferences/PTO overlapping today are found.
  const daysToScan = [];
  for (let delta = -7; delta <= 2; delta++) daysToScan.push(addDays(today, delta));
  for (const d of daysToScan) {
    const found = read(run("gbrain", ["find", "calendar/" + d.slice(0, 4) + "/" + d.slice(5, 7) + "/" + d, "--type", "meeting", "--source-id", "__all__", "--limit", "200", "--json"]));
    if (!found || !Array.isArray(found.pages)) { partial = true; continue; }
    if (found.complete === false) partial = true;
    for (const p of found.pages) {
      if (!p || typeof p.slug !== "string" || seen.has(p.slug)) continue;
      seen.add(p.slug);
      const page = read(run("gbrain", ["get", p.slug, "--json"]));
      if (!page) { partial = true; continue; }
      const fm = page.frontmatter ?? {};
      const allDay = fm.all_day === true || fm.all_day === "true";
      const start = Date.parse(fm.start), end = Date.parse(fm.end || fm.start);
      if (Number.isNaN(start)) { partial = true; continue; }
      const endMs = Number.isNaN(end) ? start : end;
      if (allDay) {
        const startDay = String(fm.start).slice(0, 10);
        const endDay = String(fm.end || fm.start).slice(0, 10);
        if (endDay < today || startDay > tomorrow) continue;
        events.push({ slug: p.slug, title: page.title || fm.title || "(untitled)", start: startDay, end: endDay, day: startDay, end_day: endDay, all_day: true, attendees: Array.isArray(fm.attendees) ? fm.attendees.length : 0 });
      } else {
        if (endMs < fromMs || start > toMs) continue;
        const startDay = localDate(start, timeZone);
        const endDay = localDate(Math.max(start, endMs - 1), timeZone);
        events.push({
          slug: p.slug,
          title: page.title || fm.title || "(untitled)",
          start: new Date(start).toISOString(),
          end: new Date(endMs).toISOString(),
          in_progress: start <= nowMs && endMs > nowMs,
          day: startDay,
          end_day: endDay,
          all_day: false,
          attendees: Array.isArray(fm.attendees) ? fm.attendees.length : 0,
        });
      }
    }
  }
  events.sort((a, b) => a.start.localeCompare(b.start));
  return { status: partial ? "partial" : "read", events };
}

function waiting(run, top) {
  const r = run("gbrain", ["waiting", "--top", String(top), "--json"]);
  const w = json(r);
  if (w && typeof w === "object" && !Array.isArray(w) && w.ok === false) {
    return { status: "refused", problem: w.error?.problem ?? w.text ?? "gbrain waiting refused", fix: w.error?.fix ?? w.next_action?.command ?? null };
  }
  if (r.code !== 0 || !w || typeof w !== "object" || Array.isArray(w)) return { status: "unreadable", code: r.code };
  if (w.no_google_sources) return { status: "not-connected" };
  if (w.groups !== undefined && !Array.isArray(w.groups)) return { status: "unreadable", code: r.code };
  return {
    status: w.completeness === "partial" || (Array.isArray(w.held) && w.held.length) ? "partial" : "read",
    count: w.count ?? 0,
    groups: (w.groups ?? []).filter((g) => g && typeof g === "object").map((g) => ({
      counterparty: g.counterparty,
      loop_count: g.loop_count,
      nearest_due_at: g.nearest_due_at ?? null,
      loops: (Array.isArray(g.loops) ? g.loops : []).slice(0, 3).filter((l) => l && typeof l === "object").map((l) => ({
        id: l.id,
        loop_type: l.loop_type,
        summary: l.summary,
        due_at: l.due_at ?? null,
        ...(l.deep_link ? { deep_link: l.deep_link } : {}),
        ...(l.page_slug ? { page_slug: l.page_slug } : {}),
      })),
      ...(g.context?.summary ? { context: String(g.context.summary).slice(0, 240) } : {}),
      ...(g.context?.last_touched?.last_timeline_date ? { last_touched: g.context.last_touched.last_timeline_date } : {}),
    })),
    ...(Array.isArray(w.held) && w.held.length ? { held: w.held.length } : {}),
    ...(w.withheld_noise ? { withheld_noise: w.withheld_noise.loop_count } : {}),
  };
}

const CHANGES_LIMIT = 500;

function changes(sinceIso, run) {
  const r = run("gbrain", ["list", "--updated-after", sinceIso, "--sort", "updated_desc", "--limit", String(CHANGES_LIMIT), "--json"]);
  const rows = read(r);
  if (!Array.isArray(rows)) return { status: "unreadable", code: r.code };
  const synced = {}, pages = [];
  for (const p of rows) {
    if (!p || typeof p.slug !== "string") continue;
    const s = SYNCED.find((x) => p.slug.startsWith(x));
    if (s) synced[s.slice(0, -1)] = (synced[s.slice(0, -1)] ?? 0) + 1;
    else pages.push({ slug: p.slug, title: p.title, type: p.type });
  }
  const more = rows.length >= CHANGES_LIMIT;
  return {
    status: more ? "more" : "read",
    ...(more ? { returned: rows.length } : {}),
    synced,
    pages: pages.slice(0, 15),
    other_pages: Math.max(0, pages.length - 15),
  };
}

function onLocalDay(e, targetDay) {
  if (!e.all_day) return e.day <= targetDay && e.end_day >= targetDay;
  return e.end_day === e.day ? e.day === targetDay : e.day <= targetDay && e.end_day > targetDay;
}

export function since({ nowMs = Date.now(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, env = process.env, run = defaultRun, top = 5 } = {}) {
  const home = gskillsHome(env);
  const prev = readJson(join(home, "skill-state", "catch-up.json")) ?? {};
  const install = readJson(join(home, "state.json"));
  const lastMs = Date.parse(prev.last_seen ?? "");
  const firstRun = Number.isNaN(lastMs);
  const fromMs = firstRun ? nowMs - DAY : lastMs;
  const today = localDate(nowMs, timeZone);
  const tomorrow = addDays(today, 1);
  const cal = calendar(today, tomorrow, nowMs - DAY, nowMs + 2 * DAY, nowMs, timeZone, run);
  const w = waiting(run, top);
  const ch = changes(new Date(fromMs).toISOString(), run);
  const weekNow = isoWeek(nowMs, timeZone);
  const missingCli = w.code === 127 && cal.code === 127 && ch.code === 127;
  const allUnreadable = w.status === "unreadable" && cal.status === "unreadable" && ch.status === "unreadable";
  const stripCode = ({ code, ...rest }) => rest;
  const nowIso = new Date(nowMs).toISOString();
  return {
    now: nowIso,
    time_zone: timeZone,
    ...(missingCli ? { gbrain: "not-installed" } : {}),
    ...(allUnreadable && !missingCli ? { all_unreadable: true } : {}),
    level: typeof install?.level === "number" ? install.level : null,
    first_run: firstRun,
    last_seen: firstRun ? null : new Date(lastMs).toISOString(),
    away_hours: firstRun ? null : Math.round((nowMs - lastMs) / 360_000) / 10,
    waiting: stripCode(w),
    calendar: {
      status: cal.status,
      carry_in_lookback_days: 7,
      today: cal.events.filter((e) => onLocalDay(e, today)).map(({ day, end_day, ...e }) => ({ ...e, minutes_until: e.all_day ? null : Math.round((Date.parse(e.start) - nowMs) / 60_000) })),
      tomorrow: cal.events.filter((e) => onLocalDay(e, tomorrow)).map(({ day, end_day, ...e }) => e),
    },
    changed: stripCode(ch),
    // Never advance the seen watermark when the change list was unreadable or capped at 500 ("more").
    mark_seen_at: !missingCli && ch.status === "read" ? nowIso : null,
    weekly_due: prev.last_weekly_week !== weekNow,
    week: weekNow,
  };
}

export function main(argv = process.argv.slice(2), { run = defaultRun, nowMs = Date.now(), env = process.env, write = (s) => process.stdout.write(s + "\n"), writeErr = (s) => process.stderr.write(s + "\n") } = {}) {
  const opt = { peek: false, weeklyDone: false, markSeen: false, at: null, peekToken: null, tz: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--peek") opt.peek = true;
    else if (a === "--weekly-done") opt.weeklyDone = true;
    else if (a === "--mark-seen") opt.markSeen = true;
    else if (a === "--at") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) { writeErr("missing value for --at"); return 2; }
      opt.at = val;
    } else if (a === "--peek-token") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) { writeErr("missing value for --peek-token"); return 2; }
      opt.peekToken = val;
    } else if (a === "--tz") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) { writeErr("missing value for --tz"); return 2; }
      opt.tz = val;
    } else if (a === "-h" || a === "--help") {
      write("usage: since.mjs [--peek] [--tz <IANA zone>] | since.mjs --mark-seen [--peek-token <token> | --at <ISO-8601>] | since.mjs --weekly-done [--tz <IANA zone>]");
      return 0;
    } else {
      writeErr("unknown option: " + a);
      return 2;
    }
  }
  const modes = [opt.peek, opt.markSeen, opt.weeklyDone].filter(Boolean).length;
  if (modes > 1) { writeErr("conflicting mode flags: use at most one of --peek, --mark-seen, --weekly-done"); return 2; }
  if (opt.at !== null && !opt.markSeen) { writeErr("--at requires --mark-seen"); return 2; }
  if (opt.peekToken !== null && !opt.markSeen) { writeErr("--peek-token requires --mark-seen"); return 2; }
  if (opt.at !== null && opt.peekToken !== null) { writeErr("conflicting flags: use either --at or --peek-token, not both"); return 2; }
  const timeZone = opt.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try { new Intl.DateTimeFormat("en-US", { timeZone }); } catch { writeErr("not a time zone: " + opt.tz); return 2; }
  const path = join(gskillsHome(env), "skill-state", "catch-up.json");
  const peekPath = join(gskillsHome(env), "skill-state", "catch-up.peeks.json");
  const readPeeks = () => {
    const raw = readJson(peekPath);
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  };
  if (opt.weeklyDone) {
    return withStateLock(path, writeErr, () => {
      const prev = readJson(path) ?? {};
      try { writeState(path, { ...prev, last_weekly_week: isoWeek(nowMs, timeZone) }); }
      catch (e) { writeErr("could not write state: " + e.message); return 1; }
      write("weekly look-back recorded for " + isoWeek(nowMs, timeZone));
      return 0;
    });
  }
  if (opt.markSeen) {
    if (opt.at !== null) {
      if (!STRICT_ISO.test(opt.at)) { writeErr("invalid or future --at timestamp (expected ISO-8601): " + opt.at); return 2; }
      const ms = Date.parse(opt.at);
      if (Number.isNaN(ms) || ms > nowMs + CLOCK_SKEW_MS) { writeErr("invalid or future --at timestamp: " + opt.at); return 2; }
      const stamp = new Date(ms).toISOString();
      return withStateLock(path, writeErr, () => {
        const prev = readJson(path) ?? {};
        try {
          writeState(path, { ...prev, last_seen: stamp });
          rmSync(peekPath, { force: true });
        } catch (e) { writeErr("could not write state: " + e.message); return 1; }
        write("visit recorded at " + stamp);
        return 0;
      });
    }
    return withStateLock(path, writeErr, () => {
      const prev = readJson(path) ?? {};
      const peeks = readPeeks();
      let stamp = null;
      if (opt.peekToken !== null) {
        const rec = peeks[opt.peekToken];
        if (!rec || typeof rec !== "object") {
          writeErr("unknown or already-acknowledged --peek-token: " + opt.peekToken);
          return 1;
        }
        if (typeof rec.mark_seen_at !== "string" || !STRICT_ISO.test(rec.mark_seen_at) || Number.isNaN(Date.parse(rec.mark_seen_at))) {
          writeErr("refusing to advance watermark: peek " + opt.peekToken + " had changed.status=" + (rec.changed_status || "unreadable") + " (mark_seen_at is null); pass --at <ISO-8601> to override explicitly");
          return 1;
        }
        stamp = new Date(Date.parse(rec.mark_seen_at)).toISOString();
        delete peeks[opt.peekToken];
      } else {
        const entries = Object.entries(peeks).filter(([, v]) => v && typeof v === "object");
        if (entries.length > 0) {
          const sorted = entries.sort(([, a], [, b]) => (Date.parse(a.peeked_at || "") || 0) - (Date.parse(b.peeked_at || "") || 0));
          const latest = sorted[sorted.length - 1][1];
          if (typeof latest.mark_seen_at !== "string" || !STRICT_ISO.test(latest.mark_seen_at) || Number.isNaN(Date.parse(latest.mark_seen_at))) {
            writeErr("refusing to advance watermark: last --peek had changed.status=" + (latest.changed_status || "unreadable") + " (mark_seen_at is null); pass --at <ISO-8601> to override explicitly");
            return 1;
          }
          // Under concurrent peeks without --peek-token, acknowledge only the earliest valid pending peek so a newer undelivered session is never skipped.
          const [chosenKey, chosenRec] = sorted.find(([, v]) => typeof v.mark_seen_at === "string" && STRICT_ISO.test(v.mark_seen_at) && !Number.isNaN(Date.parse(v.mark_seen_at)));
          stamp = new Date(Date.parse(chosenRec.mark_seen_at)).toISOString();
          delete peeks[chosenKey];
        } else {
          const lastMs = Date.parse(prev.last_seen ?? "");
          const fromMs = Number.isNaN(lastMs) ? nowMs - DAY : lastMs;
          const ch = changes(new Date(fromMs).toISOString(), run);
          if (ch.status !== "read") {
            writeErr("refusing to advance watermark: change list is " + ch.status + "; pass --at <ISO-8601> to override explicitly");
            return 1;
          }
          stamp = new Date(nowMs).toISOString();
        }
      }
      const prevMs = Date.parse(prev.last_seen ?? "");
      const finalStamp = !Number.isNaN(prevMs) && prevMs > Date.parse(stamp) ? new Date(prevMs).toISOString() : stamp;
      try {
        writeState(path, { ...prev, last_seen: finalStamp });
        if (Object.keys(peeks).length > 0) writeState(peekPath, peeks);
        else rmSync(peekPath, { force: true });
      } catch (e) { writeErr("could not write state: " + e.message); return 1; }
      write("visit recorded at " + finalStamp);
      return 0;
    });
  }
  const r = since({ nowMs, timeZone, env, run });
  if (opt.peek) {
    const peekToken = randomBytes(8).toString("hex");
    const out = { ...r, peek_token: peekToken };
    const lockRc = withStateLock(path, writeErr, () => {
      const peeks = readPeeks();
      if (r.mark_seen_at) {
        // A clean peek supersedes older failed/capped null receipts.
        for (const [k, v] of Object.entries(peeks)) if (!v || v.mark_seen_at == null) delete peeks[k];
      }
      peeks[peekToken] = { mark_seen_at: r.mark_seen_at, changed_status: r.changed.status, peeked_at: r.now };
      const keys = Object.keys(peeks);
      if (keys.length > 16) {
        keys.sort((a, b) => (Date.parse(peeks[a]?.peeked_at || "") || 0) - (Date.parse(peeks[b]?.peeked_at || "") || 0));
        for (const k of keys.slice(0, keys.length - 16)) delete peeks[k];
      }
      try { writeState(peekPath, peeks); } catch (e) { writeErr("could not record peek receipt: " + e.message); return 1; }
      return 0;
    });
    write(JSON.stringify(out, null, 2));
    if (lockRc !== 0) return lockRc;
    return r.gbrain === "not-installed" || r.all_unreadable ? 1 : 0;
  }
  write(JSON.stringify(r, null, 2));
  if (r.mark_seen_at) {
    const lockRc = withStateLock(path, writeErr, () => {
      const prev = readJson(path) ?? {};
      const prevMs = Date.parse(prev.last_seen ?? "");
      const finalStamp = !Number.isNaN(prevMs) && prevMs > Date.parse(r.mark_seen_at) ? new Date(prevMs).toISOString() : r.mark_seen_at;
      try {
        writeState(path, { ...prev, last_seen: finalStamp });
        rmSync(peekPath, { force: true });
      } catch (e) { writeErr("could not write state: " + e.message); return 1; }
      return 0;
    });
    if (lockRc !== 0) return lockRc;
  }
  return r.gbrain === "not-installed" || r.all_unreadable ? 1 : 0;
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isMain()) process.exitCode = main();
