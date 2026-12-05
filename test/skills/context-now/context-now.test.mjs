import { describe, expect, test } from "bun:test";
import { now, oneLine, readCalendar, main } from "../../../skills/context-now/scripts/now.mjs";

const NOW = Date.parse("2026-03-10T14:00:00Z");

function fakeBrain(pages, { failFind = false, failDay = null } = {}) {
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd !== "gbrain") return { code: 127, out: "" };
    if (args[0] === "find") {
      if (failFind) return { code: 127, out: "" };
      const prefix = args[1];
      if (failDay && prefix.endsWith(failDay)) return { code: 1, out: "" };
      const hits = pages.filter((p) => p.slug.startsWith(prefix)).map((p) => ({ slug: p.slug, title: p.title, type: "meeting" }));
      return { code: 0, out: JSON.stringify({ pages: prefix === "calendar/" ? hits.slice(0, 1) : hits, complete: true }) };
    }
    if (args[0] === "get") {
      const p = pages.find((x) => x.slug === args[1]);
      return p ? { code: 0, out: JSON.stringify({ slug: p.slug, title: p.title, frontmatter: p.fm }) } : { code: 1, out: "" };
    }
    return { code: 1, out: "" };
  };
  return { run, calls };
}

const page = (day, title, start, end, extra = {}) => ({ slug: "calendar/" + day.slice(0, 4) + "/" + day.slice(5, 7) + "/" + day + "-" + title.toLowerCase().replace(/\W+/g, "-") + "-0000abcd", title, fm: { type: "meeting", start, end, ...extra } });

const PAGES = [
  page("2026-03-10", "Design review", "2026-03-10T15:30:00Z", "2026-03-10T16:00:00Z", { attendees: ["a@example.com", "b@example.com"], location: "Room 2" }),
  page("2026-03-10", "Standup", "2026-03-10T13:45:00Z", "2026-03-10T14:15:00Z"),
  page("2026-03-10", "Breakfast", "2026-03-10T08:00:00Z", "2026-03-10T09:00:00Z"),
  page("2026-03-11", "Planning", "2026-03-11T10:00:00Z", "2026-03-11T11:00:00Z"),
  page("2026-03-12", "Far away", "2026-03-12T18:00:00Z", "2026-03-12T19:00:00Z"),
  page("2026-03-10", "Holiday", "2026-03-10", "2026-03-11", { all_day: true }),
];

describe("context-now", () => {
  test("splits events into in progress, upcoming and recent with minutes from the clock", () => {
    const { run } = fakeBrain(PAGES);
    const r = now({ nowMs: NOW, timeZone: "America/New_York", run });
    expect(r.calendar).toBe("read");
    expect(r.local).toEqual({ date: "2026-03-10", time: "10:00", weekday: "Tuesday", zone: "EDT" });
    expect(r.in_progress.map((e) => e.title)).toEqual(["Standup"]);
    expect(r.upcoming.map((e) => [e.title, e.minutes_until, e.local_start])).toEqual([["Design review", 90, "11:30"], ["Planning", 1200, "06:00"]]);
    expect(r.upcoming[0]).toMatchObject({ location: "Room 2", attendees: 2 });
    expect(r.recent.map((e) => e.title)).toEqual(["Breakfast"]);
    expect(r.all_day_today).toEqual(["Holiday"]);
  });

  test("the one-line form names the next meeting and what is on now", () => {
    const { run } = fakeBrain(PAGES);
    const line = oneLine(now({ nowMs: NOW, timeZone: "America/New_York", run }));
    expect(line).toBe("Tuesday 2026-03-10, 10:00 EDT (America/New_York). Now: Standup (ends 10:15). Next: Design review in 1 h 30 min (11:30).");
  });

  test("a brain with no calendar pages says none, not free", () => {
    const { run } = fakeBrain([]);
    const r = now({ nowMs: NOW, timeZone: "UTC", run });
    expect(r.calendar).toBe("none");
    expect(oneLine(r)).toContain("Calendar: none.");
    expect(oneLine(r)).not.toContain("Nothing else");
  });

  test("GBrain missing is unreadable", () => {
    const { run } = fakeBrain(PAGES, { failFind: true });
    expect(now({ nowMs: NOW, timeZone: "UTC", run }).calendar).toBe("unreadable");
  });

  test("a day that fails to read marks the calendar partial", () => {
    const { run } = fakeBrain(PAGES, { failDay: "2026-03-11" });
    const r = readCalendar(NOW, NOW + 86_400_000, run);
    expect(r.status).toBe("partial");
    expect(r.events.map((e) => e.title)).not.toContain("Planning");
  });

  test("only reads: every GBrain call is find or get", () => {
    const { run, calls } = fakeBrain(PAGES);
    now({ nowMs: NOW, timeZone: "UTC", run });
    expect(calls.every(([cmd, verb]) => cmd === "gbrain" && (verb === "find" || verb === "get"))).toBe(true);
  });

  test("refuses a bad time zone and a bad window", () => {
    const out = [];
    expect(main(["--tz", "Mars/Olympus"], { run: fakeBrain(PAGES).run, nowMs: NOW, write: (s) => out.push(s) })).toBe(2);
    expect(main(["--ahead", "0"], { run: fakeBrain(PAGES).run, nowMs: NOW, write: (s) => out.push(s) })).toBe(2);
    expect(main(["--line", "--tz", "UTC"], { run: fakeBrain(PAGES).run, nowMs: NOW, write: (s) => out.push(s) })).toBe(0);
    expect(out.at(-1)).toContain("Next: Design review in 1 h 30 min (15:30)");
  });
});
