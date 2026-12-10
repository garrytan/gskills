#!/usr/bin/env node
// The facts behind "since you were last here": when the user was last here,
// who is waiting on them, what is on the calendar today and tomorrow, what
// changed in the brain since then, and whether the weekly look-back is due.
// It only reads GBrain. The one thing it writes is its own small state file.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyRunResult,
  cursorKeyForConnection,
  formatUnavailableStderr,
  makeScriptRunner,
  redactSecretText,
  SKILL_EXIT_UNAVAILABLE,
} from "../../../lib/gbrain-bin.mjs";

const DAY = 86_400_000;
const CLOCK_SKEW_MS = 60_000;
const CLI_TIMEOUT_MS = 30_000;
const SYNCED = ["calendar/", "emails/", "slack/"];
const STRICT_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

const isFailedStatus = (s) => s === "unreadable" || s === "refused";

function json(r) {
  if (!r.out) return null;
  try { return JSON.parse(r.out); } catch { return null; }
}

export function gskillsHome(env = process.env) {
  const val = (env === process.env ? process.env.GSKILLS_HOME : env?.GSKILLS_HOME)?.trim();
  return val || join(homedir(), ".gskills");
}

export function catchUpStatePath(env = process.env) {
  return join(gskillsHome(env), "skill-state", cursorKeyForConnection("catch-up.json", null, env));
}

export function catchUpPeeksPath(env = process.env) {
  return join(gskillsHome(env), "skill-state", cursorKeyForConnection("catch-up.peeks.json", null, env));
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
  if (!any || !Array.isArray(any.pages)) {
    const refusal = classifyRunResult(probe);
    return { status: "unreadable", code: probe.code, ...(refusal.unavailable ? { _refusal: refusal } : {}), events: [] };
  }
  if (!any.pages?.length) return { status: "none", events: [] };
  const events = [], seen = new Set();
  let partial = false;
  let readPages = 0;
  let firstAuthRefusal = null;
  let firstAuthCode = 1;
  // Scan 7 days back so ongoing multi-day conferences/PTO overlapping today are found.
  const daysToScan = [];
  for (let delta = -7; delta <= 2; delta++) daysToScan.push(addDays(today, delta));
  for (const d of daysToScan) {
    const foundRes = run("gbrain", ["find", "calendar/" + d.slice(0, 4) + "/" + d.slice(5, 7) + "/" + d, "--type", "meeting", "--source-id", "__all__", "--limit", "200", "--json"]);
    const found = read(foundRes);
    if (!found || !Array.isArray(found.pages)) {
      const refusal = classifyRunResult(foundRes);
      if (refusal.unavailable) return { status: "unreadable", code: foundRes.code, _refusal: refusal, events: [] };
      partial = true;
      continue;
    }
    if (found.complete === false) partial = true;
    for (const p of found.pages) {
      if (!p || typeof p.slug !== "string" || seen.has(p.slug)) continue;
      seen.add(p.slug);
      const pageRes = run("gbrain", ["get", p.slug, "--json"]);
      const page = read(pageRes);
      if (!page) {
        const refusal = classifyRunResult(pageRes);
        if (refusal.unavailable) {
          if (refusal.kind === "auth") {
            if (!firstAuthRefusal) { firstAuthRefusal = refusal; firstAuthCode = pageRes.code; }
            partial = true;
            continue;
          }
          return { status: "unreadable", code: pageRes.code, _refusal: refusal, events: [] };
        }
        partial = true;
        continue;
      }
      readPages++;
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
  if (readPages === 0 && firstAuthRefusal) {
    return { status: "unreadable", code: firstAuthCode, _refusal: firstAuthRefusal, events: [] };
  }
  events.sort((a, b) => a.start.localeCompare(b.start));
  return { status: partial ? "partial" : "read", events };
}

function waiting(run, top) {
  const r = run("gbrain", ["waiting", "--top", String(top), "--json"]);
  const w = json(r);
  const refusal = classifyRunResult(r);
  if (w && typeof w === "object" && !Array.isArray(w) && w.ok === false) {
    const rawFix = w.error?.fix ?? w.next_action?.command ?? refusal.fixLine ?? null;
    const fix = typeof rawFix === "string" ? redactSecretText(rawFix) : (refusal.fixLine ?? null);
    return {
      status: "refused",
      problem: redactSecretText(w.error?.problem ?? w.error?.message ?? w.message ?? w.text ?? refusal.message ?? "gbrain waiting refused"),
      fix,
      code: r.code,
      ...(refusal.unavailable ? { _refusal: refusal } : {}),
    };
  }
  if (r.code !== 0 || !w || typeof w !== "object" || Array.isArray(w)) {
    if (refusal.unavailable && (refusal.kind === "requires_local_engine" || refusal.kind === "stale")) {
      return { status: "refused", problem: refusal.message, fix: refusal.fixLine, code: r.code, _refusal: refusal };
    }
    return { status: "unreadable", code: r.code, ...(refusal.unavailable ? { _refusal: refusal } : {}) };
  }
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
  if (!Array.isArray(rows)) {
    const refusal = classifyRunResult(r);
    return { status: "unreadable", code: r.code, ...(refusal.unavailable ? { _refusal: refusal } : {}) };
  }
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

function formatNoReadsStderr(w, cal, ch) {
  const refusal = w._refusal ?? cal._refusal ?? ch._refusal ?? null;
  const waitReason = w.status === "refused"
    ? (w.problem || refusal?.message || "refused")
    : (refusal?.message || "unreadable");
  const fixLine = (typeof w.fix === "string" && w.fix.trim())
    ? w.fix.trim()
    : (refusal?.fixLine || null);
  return redactSecretText(
    "GSKILLS_CATCHUP_NO_READS: waiting " + waitReason +
    "; calendar and changes unreadable; no watermark advanced." +
    (fixLine ? " Fix: " + fixLine : ""),
  );
}

export function since({ nowMs = Date.now(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, env = process.env, run, top = 5 } = {}) {
  const exec = run ?? makeScriptRunner({ env, timeoutMs: CLI_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 });
  const home = gskillsHome(env);
  const prev = readJson(catchUpStatePath(env)) ?? {};
  const install = readJson(join(home, "state.json"));
  const lastMs = Date.parse(prev.last_seen ?? "");
  const firstRun = Number.isNaN(lastMs);
  const fromMs = firstRun ? nowMs - DAY : lastMs;
  const today = localDate(nowMs, timeZone);
  const tomorrow = addDays(today, 1);
  const cal = calendar(today, tomorrow, nowMs - DAY, nowMs + 2 * DAY, nowMs, timeZone, exec);
  const w = waiting(exec, top);
  const ch = changes(new Date(fromMs).toISOString(), exec);
  const weekNow = isoWeek(nowMs, timeZone);
  const missingCli = w.code === 127 && cal.code === 127 && ch.code === 127;
  const allUnreadable = w.status === "unreadable" && cal.status === "unreadable" && ch.status === "unreadable";
  const allFailed = isFailedStatus(w.status) && isFailedStatus(cal.status) && isFailedStatus(ch.status);
  const stripInternal = ({ code, _refusal, ...rest }) => rest;
  const nowIso = new Date(nowMs).toISOString();
  const result = {
    now: nowIso,
    time_zone: timeZone,
    ...(missingCli ? { gbrain: "not-installed" } : {}),
    ...(allUnreadable && !missingCli ? { all_unreadable: true } : {}),
    ...(allFailed && !allUnreadable && !missingCli ? { all_failed: true } : {}),
    level: typeof install?.level === "number" ? install.level : null,
    first_run: firstRun,
    last_seen: firstRun ? null : new Date(lastMs).toISOString(),
    away_hours: firstRun ? null : Math.round((nowMs - lastMs) / 360_000) / 10,
    waiting: stripInternal(w),
    calendar: {
      status: cal.status,
      ...(cal._refusal?.unavailable ? { problem: cal._refusal.message, ...(cal._refusal.fixLine ? { fix: cal._refusal.fixLine } : {}) } : {}),
      carry_in_lookback_days: 7,
      today: cal.events.filter((e) => onLocalDay(e, today)).map(({ day, end_day, ...e }) => ({ ...e, minutes_until: e.all_day ? null : Math.round((Date.parse(e.start) - nowMs) / 60_000) })),
      tomorrow: cal.events.filter((e) => onLocalDay(e, tomorrow)).map(({ day, end_day, ...e }) => e),
    },
    changed: {
      ...stripInternal(ch),
      ...(ch._refusal?.unavailable ? { problem: ch._refusal.message, ...(ch._refusal.fixLine ? { fix: ch._refusal.fixLine } : {}) } : {}),
    },
    // Hold the seen watermark back when GBrain is missing, all sources failed, or the change list failed (advance on "read" and "more" to prevent permanent >=500-row deadlocks).
    mark_seen_at: !missingCli && !allFailed && !isFailedStatus(ch.status) ? nowIso : null,
    weekly_due: prev.last_weekly_week !== weekNow,
    week: weekNow,
  };
  if (missingCli || allFailed) {
    Object.defineProperty(result, "_noReadsStderr", { value: formatNoReadsStderr(w, cal, ch), enumerable: false });
  }
  return result;
}

export function main(argv = process.argv.slice(2), { run, nowMs = Date.now(), env = process.env, write = (s) => process.stdout.write(s + "\n"), writeErr = (s) => process.stderr.write(s + "\n") } = {}) {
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
  const exec = run ?? makeScriptRunner({ env, timeoutMs: CLI_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 });
  const path = catchUpStatePath(env);
  const peekPath = catchUpPeeksPath(env);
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
        if (entries.length > 1) {
          writeErr("refusing ambiguous tokenless --mark-seen: " + entries.length + " pending --peek sessions exist; pass --peek-token <token> from your delivered brief or --at <ISO-8601>");
          return 1;
        }
        if (entries.length === 1) {
          const [chosenKey, chosenRec] = entries[0];
          if (typeof chosenRec.mark_seen_at !== "string" || !STRICT_ISO.test(chosenRec.mark_seen_at) || Number.isNaN(Date.parse(chosenRec.mark_seen_at))) {
            writeErr("refusing to advance watermark: last --peek had changed.status=" + (chosenRec.changed_status || "unreadable") + " (mark_seen_at is null); pass --at <ISO-8601> to override explicitly");
            return 1;
          }
          stamp = new Date(Date.parse(chosenRec.mark_seen_at)).toISOString();
          delete peeks[chosenKey];
        } else {
          const lastMs = Date.parse(prev.last_seen ?? "");
          const fromMs = Number.isNaN(lastMs) ? nowMs - DAY : lastMs;
          const ch = changes(new Date(fromMs).toISOString(), exec);
          if (isFailedStatus(ch.status)) {
            if (ch._refusal?.unavailable) {
              writeErr(formatUnavailableStderr(ch._refusal));
              return SKILL_EXIT_UNAVAILABLE;
            }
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
  const r = since({ nowMs, timeZone, env, run: exec });
  const noReads = Boolean(r._noReadsStderr);
  if (opt.peek) {
    const peekToken = randomBytes(8).toString("hex");
    const out = { ...r, peek_token: peekToken };
    const lockRc = withStateLock(path, writeErr, () => {
      const peeks = readPeeks();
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
    if (noReads) writeErr(r._noReadsStderr);
    if (lockRc !== 0) return lockRc;
    return noReads ? SKILL_EXIT_UNAVAILABLE : 0;
  }
  write(JSON.stringify(r, null, 2));
  if (noReads) writeErr(r._noReadsStderr);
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
  return noReads ? SKILL_EXIT_UNAVAILABLE : 0;
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isMain()) process.exitCode = main();
