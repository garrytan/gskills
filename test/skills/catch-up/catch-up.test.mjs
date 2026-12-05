import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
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
  const dir = mkdtempSync(join(tmpdir(), "gskills-"));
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
    expect(r.waiting.groups[0]).toEqual({ counterparty: "Sam Example", loop_count: 1, nearest_due_at: "2026-03-11T00:00:00Z", loops: [{ id: 7, loop_type: "unanswered_inbound", summary: "asked for the venue list", due_at: null, deep_link: "https://mail.example.com/t/1" }], context: "big" });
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
});
