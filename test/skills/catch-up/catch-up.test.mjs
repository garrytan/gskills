import { afterAll, describe, expect, test } from "bun:test";
const _cleanupDirs = [];
const trackedTempDir = (prefix) => { const d = mkdtempSync(join(tmpdir(), prefix)); _cleanupDirs.push(d); return d; };
afterAll(() => { for (const d of _cleanupDirs) rmSync(d, { recursive: true, force: true }); });
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, statSync, symlinkSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { since, main, isoWeek } from "../../../skills/catch-up/scripts/since.mjs";

const NOW = Date.parse("2026-03-10T14:00:00Z");

function brain({ waiting, list, calendar = [], fail = new Set() } = {}) {
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd !== "gbrain" || fail.has(args[0])) return { code: 127, out: "" };
    if (args[0] === "waiting") return { code: waiting?.ok === false ? 1 : 0, out: JSON.stringify(waiting ?? { ok: true, groups: [], count: 0, no_google_sources: true }) };
    if (args[0] === "list") return { code: 0, out: JSON.stringify(list ?? []) };
    if (args[0] === "find") {
      const hits = calendar.filter((p) => p.slug.startsWith(args[1]));
      return { code: 0, out: JSON.stringify({ pages: args[1] === "calendar/" ? hits.slice(0, 1) : hits, complete: true }) };
    }
    if (args[0] === "get") {
      const p = calendar.find((x) => x.slug === args[1]);
      return p ? { code: 0, out: JSON.stringify({ title: p.title, frontmatter: p.fm }) } : { code: 1, out: "" };
    }
    return { code: 1, out: "" };
  };
  return { run, calls };
}

function home(state, install) {
  const dir = trackedTempDir("gskills-");
  if (install) writeFileSync(join(dir, "state.json"), JSON.stringify(install));
  if (state) { mkdirSync(join(dir, "skill-state")); writeFileSync(join(dir, "skill-state", "catch-up.json"), JSON.stringify(state)); }
  return dir;
}

const WAITING = {
  ok: true, count: 2, completeness: "complete", groups: [
    { counterparty: "Sam Example", loop_count: 1, nearest_due_at: "2026-03-11T00:00:00Z", loops: [{ id: 7, loop_type: "unanswered_inbound", summary: "asked for the venue list", due_at: null, deep_link: "https://mail.example.com/t/1", page_slug: "emails/x", quote: "long quote" }], context: { summary: "big" } },
  ],
};

const cal = (day, title, start, end) => ({ slug: "calendar/" + day.slice(0, 4) + "/" + day.slice(5, 7) + "/" + day + "-" + title + "-abcd", title, fm: { start, end, attendees: ["a@example.com"] } });

describe("catch-up since.mjs", () => {
  test("first run looks back a day, reads the level and marks the weekly look-back due", () => {
    const dir = home(null, { level: 3 });
    const { run, calls } = brain({ waiting: WAITING, list: [{ slug: "people/sam-example", title: "Sam Example", type: "person" }, { slug: "emails/2026/03/a", title: "Re: venue", type: "email" }] });
    const r = since({ nowMs: NOW, timeZone: "America/New_York", env: { GSKILLS_HOME: dir }, run });
    expect(r).toMatchObject({ level: 3, first_run: true, last_seen: null, weekly_due: true, week: "2026-W11" });
    expect(r.waiting.groups[0]).toEqual({ counterparty: "Sam Example", loop_count: 1, nearest_due_at: "2026-03-11T00:00:00Z", loops: [{ id: 7, loop_type: "unanswered_inbound", summary: "asked for the venue list", due_at: null, deep_link: "https://mail.example.com/t/1", page_slug: "emails/x" }], context: "big" });
    expect(r.changed).toEqual({ status: "read", synced: { emails: 1 }, pages: [{ slug: "people/sam-example", title: "Sam Example", type: "person" }], other_pages: 0 });
    expect(calls.find((c) => c[1] === "list")).toContain("2026-03-09T14:00:00.000Z");
  });

  test("main records the visit atomically and the next run measures the gap from it", () => {
    const dir = home(null, null);
    const out = [];
    expect(main([], { run: brain().run, nowMs: NOW, env: { GSKILLS_HOME: dir }, write: (s) => out.push(s) })).toBe(0);
    const path = join(dir, "skill-state", "catch-up.json");
    expect(JSON.parse(readFileSync(path, "utf8")).last_seen).toBe("2026-03-10T14:00:00.000Z");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const later = since({ nowMs: NOW + 5 * 3_600_000, timeZone: "UTC", env: { GSKILLS_HOME: dir }, run: brain().run });
    expect(later).toMatchObject({ first_run: false, away_hours: 5, level: null });
  });

  test("--peek leaves the state alone, --weekly-done records the week", () => {
    const dir = home({ last_seen: "2026-03-09T10:00:00.000Z" }, null);
    const path = join(dir, "skill-state", "catch-up.json");
    main(["--peek"], { run: brain().run, nowMs: NOW, env: { GSKILLS_HOME: dir }, write: () => {} });
    expect(JSON.parse(readFileSync(path, "utf8")).last_seen).toBe("2026-03-09T10:00:00.000Z");
    main(["--weekly-done", "--tz", "UTC"], { run: brain().run, nowMs: NOW, env: { GSKILLS_HOME: dir }, write: () => {} });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ last_seen: "2026-03-09T10:00:00.000Z", last_weekly_week: "2026-W11" });
    expect(since({ nowMs: NOW, timeZone: "UTC", env: { GSKILLS_HOME: dir }, run: brain().run }).weekly_due).toBe(false);
  });

  test("calendar days follow the user's time zone", () => {
    const calendar = [cal("2026-03-10", "lunch", "2026-03-10T16:00:00Z", "2026-03-10T17:00:00Z"), cal("2026-03-11", "early", "2026-03-11T03:00:00Z", "2026-03-11T03:30:00Z"), cal("2026-03-11", "board", "2026-03-11T15:00:00Z", "2026-03-11T16:00:00Z")];
    const r = since({ nowMs: NOW, timeZone: "America/New_York", env: { GSKILLS_HOME: home() }, run: brain({ calendar }).run });
    expect(r.calendar.status).toBe("read");
    expect(r.calendar.today.map((e) => [e.title, e.minutes_until])).toEqual([["lunch", 120], ["early", 780]]);
    expect(r.calendar.tomorrow.map((e) => e.title)).toEqual(["board"]);
  });

  test("failures are reported as unreadable or refused, never as empty", () => {
    const dir = home();
    const down = since({ nowMs: NOW, timeZone: "UTC", env: { GSKILLS_HOME: dir }, run: brain({ fail: new Set(["waiting", "list", "find"]) }).run });
    expect(down.waiting.status).toBe("unreadable");
    expect(down.changed.status).toBe("unreadable");
    expect(down.calendar.status).toBe("unreadable");
    const stale = since({ nowMs: NOW, timeZone: "UTC", env: { GSKILLS_HOME: dir }, run: brain({ waiting: { ok: false, error: { problem: "no sync in 24h", fix: "gbrain sync --source gmail" } } }).run });
    expect(stale.waiting).toEqual({ status: "refused", problem: "no sync in 24h", fix: "gbrain sync --source gmail" });
    expect(since({ nowMs: NOW, timeZone: "UTC", env: { GSKILLS_HOME: dir }, run: brain().run }).waiting.status).toBe("not-connected");
  });

  test("only reads GBrain", () => {
    const { run, calls } = brain({ waiting: WAITING, calendar: [cal("2026-03-10", "x", "2026-03-10T16:00:00Z", "2026-03-10T17:00:00Z")] });
    since({ nowMs: NOW, timeZone: "UTC", env: { GSKILLS_HOME: home() }, run });
    expect(new Set(calls.map((c) => c[1]))).toEqual(new Set(["waiting", "list", "find", "get"]));
  });

  test("ISO weeks", () => {
    expect(isoWeek(Date.parse("2026-01-01T12:00:00Z"), "UTC")).toBe("2026-W01");
    expect(isoWeek(Date.parse("2027-01-01T12:00:00Z"), "UTC")).toBe("2026-W53");
  });

  test("held mail makes the inbox partial, and an unreadable change list leaves the visit unrecorded", () => {
    const dir = home();
    const held = since({ nowMs: NOW, timeZone: "UTC", env: { GSKILLS_HOME: dir }, run: brain({ waiting: { ...WAITING, held: [{ source_id: "gmail", key: "k", retry_command: "x" }] } }).run });
    expect(held.waiting.status).toBe("partial");
    main([], { run: brain({ fail: new Set(["list"]) }).run, nowMs: NOW, env: { GSKILLS_HOME: dir }, write: () => {} });
    expect(since({ nowMs: NOW, timeZone: "UTC", env: { GSKILLS_HOME: dir }, run: brain().run }).first_run).toBe(true);
  });

  test("today includes earlier meetings and tomorrow is the next calendar day across a clock change", () => {
    const before = Date.parse("2026-03-08T04:30:00Z");
    const calendar = [cal("2026-03-07", "early", "2026-03-07T14:00:00Z", "2026-03-07T15:00:00Z"), cal("2026-03-08", "sunday", "2026-03-08T16:00:00Z", "2026-03-08T17:00:00Z")];
    const r = since({ nowMs: before, timeZone: "America/New_York", env: { GSKILLS_HOME: home() }, run: brain({ calendar }).run });
    expect(r.calendar.today.map((e) => [e.title, e.minutes_until])).toEqual([["early", -870]]);
    expect(r.calendar.tomorrow.map((e) => e.title)).toEqual(["sunday"]);
  });

  test("a calendar read that fails with an error envelope is partial or unreadable, never a free day", () => {
    const dir = home();
    const envelope = { code: 1, out: JSON.stringify({ ok: false, error: { problem: "database is locked" } }) };
    const { run: base } = brain({ calendar: [cal("2026-03-10", "standup", "2026-03-10T15:00:00Z", "2026-03-10T15:15:00Z")] });
    const dayFails = (cmd, args) => (args[0] === "find" && args[1] !== "calendar/" ? envelope : base(cmd, args));
    expect(since({ nowMs: NOW, timeZone: "UTC", env: { GSKILLS_HOME: dir }, run: dayFails }).calendar.status).toBe("partial");
    const firstFails = (cmd, args) => (args[0] === "find" ? envelope : base(cmd, args));
    expect(since({ nowMs: NOW, timeZone: "UTC", env: { GSKILLS_HOME: dir }, run: firstFails }).calendar.status).toBe("unreadable");
  });

  test("--mark-seen records the visit explicitly, --tz requires a value, and missing gbrain CLI exits 4", () => {
    const dir = home();
    const out = [];
    const err = [];
    expect(main(["--tz"], { run: brain().run, nowMs: NOW, env: { GSKILLS_HOME: dir }, write: (s) => out.push(s), writeErr: (s) => err.push(s) })).toBe(2);
    expect(main(["--mark-seen"], { run: brain().run, nowMs: NOW, env: { GSKILLS_HOME: dir }, write: (s) => out.push(s), writeErr: (s) => err.push(s) })).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "skill-state", "catch-up.json"), "utf8")).last_seen).toBe("2026-03-10T14:00:00.000Z");
    const missingCode = main(["--peek"], { run: brain({ fail: new Set(["waiting", "list", "find"]) }).run, nowMs: NOW, env: { GSKILLS_HOME: dir }, write: (s) => out.push(s), writeErr: (s) => err.push(s) });
    expect(missingCode).toBe(4);
    expect(JSON.parse(out.at(-1)).gbrain).toBe("not-installed");
    expect(err.at(-1)).toContain("GSKILLS_CATCHUP_NO_READS");
  });

  test("100 rows stays read while 500-row cap reports more, and multi-day all-day events span today and tomorrow", () => {
    const dir = home();
    const list100 = Array.from({ length: 100 }, (_, i) => ({ slug: "notes/p" + i, title: "P" + i, type: "note" }));
    const list500 = Array.from({ length: 500 }, (_, i) => ({ slug: "notes/p" + i, title: "P" + i, type: "note" }));
    const multiDay = { slug: "calendar/2026/03/2026-03-09-conf-abcd", title: "Conf", fm: { start: "2026-03-09", end: "2026-03-12", all_day: true } };
    const r100 = since({ nowMs: NOW, timeZone: "UTC", env: { GSKILLS_HOME: dir }, run: brain({ list: list100, calendar: [multiDay] }).run });
    expect(r100.changed.status).toBe("read");
    expect(r100.changed.returned).toBeUndefined();
    expect(r100.calendar.today.map((e) => e.title)).toEqual(["Conf"]);
    expect(r100.calendar.today[0].minutes_until).toBeNull();
    expect(r100.calendar.tomorrow.map((e) => e.title)).toEqual(["Conf"]);
    const r500 = since({ nowMs: NOW, timeZone: "UTC", env: { GSKILLS_HOME: dir }, run: brain({ list: list500 }).run });
    expect(r500.changed.status).toBe("more");
    expect(r500.changed.returned).toBe(500);
  });

  test("yesterday same-day all-day events do not leak into today, overnight timed events stay visible, and --mark-seen --at validates watermarks", () => {
    const dir = home();
    const yestAllDay = { slug: "calendar/2026/03/2026-03-09-yest-abcd", title: "Yesterday", fm: { start: "2026-03-09", all_day: true } };
    const overnight = cal("2026-03-09", "Overnight deploy", "2026-03-09T23:00:00Z", "2026-03-10T02:00:00Z");
    const r = since({ nowMs: NOW, timeZone: "UTC", env: { GSKILLS_HOME: dir }, run: brain({ calendar: [yestAllDay, overnight] }).run });
    expect(r.calendar.today.map((e) => e.title)).toEqual(["Overnight deploy"]);
    expect(r.calendar.tomorrow).toEqual([]);
    expect(r.mark_seen_at).toBe("2026-03-10T14:00:00.000Z");

    const err = [];
    const out = [];
    expect(main(["--mark-seen", "--at", "2026-03-10T13:55:00.000Z"], { run: brain().run, nowMs: NOW, env: { GSKILLS_HOME: dir }, write: (s) => out.push(s), writeErr: (s) => err.push(s) })).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "skill-state", "catch-up.json"), "utf8")).last_seen).toBe("2026-03-10T13:55:00.000Z");
    expect(main(["--mark-seen", "--at", "2026-03-10T15:00:00.000Z"], { run: brain().run, nowMs: NOW, env: { GSKILLS_HOME: dir }, write: (s) => out.push(s), writeErr: (s) => err.push(s) })).toBe(2);
    expect(err.at(-1)).toContain("invalid or future");
  });

  test("running since.mjs through a symlink invokes the CLI", () => {
    const dir = trackedTempDir("gskills-sym-");
    try {
      const link = join(dir, "since.mjs");
      symlinkSync(resolve(import.meta.dir, "../../../skills/catch-up/scripts/since.mjs"), link);
      const out = execFileSync(process.execPath, [link, "--help"], { encoding: "utf8" });
      expect(out).toContain("usage: since.mjs");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Loop 3 regressions: --tz support, multi-day carry-in, waiting refused/non-array, changed status more, conflicting flags", () => {
    const dir = trackedTempDir("gskills-cu-l3-");
    const err = [];
    const out = [];
    // Conflicting mode flags exit 2
    expect(main(["--peek", "--mark-seen"], { run: brain().run, nowMs: NOW, env: { GSKILLS_HOME: dir }, write: (s) => out.push(s), writeErr: (s) => err.push(s) })).toBe(2);
    // Invalid --tz exits 2
    expect(main(["--peek", "--tz", "Mars/Olympus"], { run: brain().run, nowMs: NOW, env: { GSKILLS_HOME: dir }, write: (s) => out.push(s), writeErr: (s) => err.push(s) })).toBe(2);
    // --at with --peek exits 2
    expect(main(["--peek", "--at", "2026-03-10T12:00:00Z"], { run: brain().run, nowMs: NOW, env: { GSKILLS_HOME: dir }, write: (s) => out.push(s), writeErr: (s) => err.push(s) })).toBe(2);
    // 500-row cap sets changed.status = "more" and mark_seen_at = null
    const manyPages = Array.from({ length: 500 }, (_, i) => ({ slug: "notes/p" + i, title: "P" + i, updated_at: "2026-03-10T13:00:00Z" }));
    const b500 = brain({
      waiting: { ok: false, error: { problem: "index locked", fix: "retry later" } },
      list: manyPages,
    });
    const r = since({ run: b500.run, nowMs: NOW, env: { GSKILLS_HOME: dir }, peek: true, timeZone: "America/Los_Angeles" });
    expect(r.time_zone).toBe("America/Los_Angeles");
    expect(r.waiting.status).toBe("refused");
    expect(r.waiting.problem).toBe("index locked");
    expect(r.changed.status).toBe("more");
    expect(r.mark_seen_at).toBe(new Date(NOW).toISOString());
    // Carry-in multi-day event spanning NOW
    const bCarry = brain({
      waiting: { ok: true, groups: [] },
      list: [],
      calendar: [
        cal("2026-03-08", "Board Retreat", "2026-03-08T09:00:00Z", "2026-03-11T17:00:00Z"),
      ],
    });
    const rc = since({ run: bCarry.run, nowMs: NOW, env: { GSKILLS_HOME: dir }, peek: true, timeZone: "UTC" });
    expect(rc.calendar.carry_in_lookback_days).toBe(7);
    expect(rc.calendar.today.some((e) => e.title === "Board Retreat" && e.in_progress === true)).toBe(true);
  });

  test("review fix: --mark-seen advances across 500-row 'more' cycles, holds back on 'unreadable', and never lets a clean peek drop another session's null receipt", () => {
    const dir = trackedTempDir("gskills-cu-r1-");
    const stateFile = join(dir, "skill-state", "catch-up.json");
    const err = [];
    const out = [];
    const manyPages = Array.from({ length: 500 }, (_, i) => ({ slug: "notes/p" + i, title: "P" + i, updated_at: "2026-03-10T13:00:00Z" }));
    // Two consecutive 500-row ('more') peek -> --mark-seen cycles advance cleanly without wedging
    expect(main(["--peek"], { run: brain({ list: manyPages }).run, nowMs: NOW, env: { GSKILLS_HOME: dir }, write: (s) => out.push(s), writeErr: (s) => err.push(s) })).toBe(0);
    expect(main(["--mark-seen"], { run: brain({ list: manyPages }).run, nowMs: NOW + 60_000, env: { GSKILLS_HOME: dir }, write: (s) => out.push(s), writeErr: (s) => err.push(s) })).toBe(0);
    expect(JSON.parse(readFileSync(stateFile, "utf8")).last_seen).toBe("2026-03-10T14:00:00.000Z");
    expect(main(["--peek"], { run: brain({ list: manyPages }).run, nowMs: NOW + 86_400_000, env: { GSKILLS_HOME: dir }, write: (s) => out.push(s), writeErr: (s) => err.push(s) })).toBe(0);
    expect(main(["--mark-seen"], { run: brain({ list: manyPages }).run, nowMs: NOW + 86_460_000, env: { GSKILLS_HOME: dir }, write: (s) => out.push(s), writeErr: (s) => err.push(s) })).toBe(0);
    expect(JSON.parse(readFileSync(stateFile, "utf8")).last_seen).toBe("2026-03-11T14:00:00.000Z");

    // Unreadable change list -> mark_seen_at is null -> --mark-seen refuses (exit 1)
    const dirU = trackedTempDir("gskills-cu-unr-");
    const outU = [], errU = [];
    const badListRun = (cmd, args) => args[0] === "list" ? { code: 1, out: "", err: "boom" } : brain().run(cmd, args);
    expect(main(["--peek"], { run: badListRun, nowMs: NOW, env: { GSKILLS_HOME: dirU }, write: (s) => outU.push(s), writeErr: (s) => errU.push(s) })).toBe(0);
    const tokBad = JSON.parse(outU.at(-1)).peek_token;
    expect(main(["--mark-seen"], { run: brain().run, nowMs: NOW + 60_000, env: { GSKILLS_HOME: dirU }, write: (s) => outU.push(s), writeErr: (s) => errU.push(s) })).toBe(1);
    expect(errU.at(-1)).toContain("refusing to advance watermark");
    // Session B runs a clean peek while Session A's unreadable receipt still exists -> tokenless --mark-seen refuses as ambiguous instead of consuming B's receipt
    expect(main(["--peek"], { run: brain().run, nowMs: NOW + 120_000, env: { GSKILLS_HOME: dirU }, write: (s) => outU.push(s), writeErr: (s) => errU.push(s) })).toBe(0);
    const tokGood = JSON.parse(outU.at(-1)).peek_token;
    expect(main(["--mark-seen"], { run: brain().run, nowMs: NOW + 180_000, env: { GSKILLS_HOME: dirU }, write: (s) => outU.push(s), writeErr: (s) => errU.push(s) })).toBe(1);
    expect(errU.at(-1)).toContain("ambiguous tokenless --mark-seen");
    // Session A's own token still refuses; Session B's own token succeeds
    expect(main(["--mark-seen", "--peek-token", tokBad], { run: brain().run, nowMs: NOW + 180_000, env: { GSKILLS_HOME: dirU }, write: (s) => outU.push(s), writeErr: (s) => errU.push(s) })).toBe(1);
    expect(main(["--mark-seen", "--peek-token", tokGood], { run: brain().run, nowMs: NOW + 180_000, env: { GSKILLS_HOME: dirU }, write: (s) => outU.push(s), writeErr: (s) => errU.push(s) })).toBe(0);
    expect(JSON.parse(readFileSync(join(dirU, "skill-state", "catch-up.json"), "utf8")).last_seen).toBe("2026-03-10T14:02:00.000Z");

    // Fix #5: concurrent peeks — session A peeks at T1, session B peeks at T2 > T1; A acknowledging does NOT commit B's newer T2 or drop B's token
    const dir2 = trackedTempDir("gskills-cu-conc-");
    const stateFile2 = join(dir2, "skill-state", "catch-up.json");
    const out2 = [], err2 = [];
    expect(main(["--peek"], { run: brain().run, nowMs: NOW, env: { GSKILLS_HOME: dir2 }, write: (s) => out2.push(s), writeErr: (s) => err2.push(s) })).toBe(0);
    const tokA = JSON.parse(out2.at(-1)).peek_token;
    expect(main(["--peek"], { run: brain().run, nowMs: NOW + 600_000, env: { GSKILLS_HOME: dir2 }, write: (s) => out2.push(s), writeErr: (s) => err2.push(s) })).toBe(0);
    const tokB = JSON.parse(out2.at(-1)).peek_token;
    expect(tokA).not.toBe(tokB);
    expect(main(["--mark-seen", "--peek-token", tokA], { run: brain().run, nowMs: NOW + 700_000, env: { GSKILLS_HOME: dir2 }, write: (s) => out2.push(s), writeErr: (s) => err2.push(s) })).toBe(0);
    expect(JSON.parse(readFileSync(stateFile2, "utf8")).last_seen).toBe("2026-03-10T14:00:00.000Z");
    // Session B's token still succeeds monotonically
    expect(main(["--mark-seen", "--peek-token", tokB], { run: brain().run, nowMs: NOW + 800_000, env: { GSKILLS_HOME: dir2 }, write: (s) => out2.push(s), writeErr: (s) => err2.push(s) })).toBe(0);
    expect(JSON.parse(readFileSync(stateFile2, "utf8")).last_seen).toBe("2026-03-10T14:10:00.000Z");
  });
});