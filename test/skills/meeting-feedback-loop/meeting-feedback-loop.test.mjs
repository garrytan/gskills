import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { card, rollup, main, scoresPath , checkScore } from "../../../skills/meeting-feedback-loop/scripts/scorecard.mjs";
import { toMarkdown } from "../../../skills/transcribe/scripts/transcribe.mjs";

const PAGE = `---
type: meeting
start: 2026-03-09T15:00:00Z
end: 2026-03-09T15:45:00Z
---
# Supplier sync

## Key Decisions
- Move delivery to Tuesdays
- Drop the second supplier

## Action Items
- [ ] Alex sends the new schedule

## Transcript
**Alex Example** (00:00:05): one two three four five six seven eight
**Jordan Example** (00:05:00): one two
`;

const MONOLOGUE = "# Weekly update\n\n## Transcript\n**Alex Example** (00:00:05): " + "word ".repeat(90) + "\n**Riley Example** (00:24:00): " + "word ".repeat(10) + "\n";

describe("meeting-feedback-loop scorecard", () => {
  test("counts minutes, talk share, decisions and action items", () => {
    const r = card(PAGE, { speaker: "Alex Example" });
    expect(r).toMatchObject({ minutes: 45, user_talk_share: 0.8, decisions: 2, actions: 1, decisions_per_30_min: 1.3 });
    expect(r.speakers).toEqual([{ name: "Alex Example", words: 8, share: 0.8 }, { name: "Jordan Example", words: 2, share: 0.2 }]);
  });

  test("flags a monologue and a meeting that produced nothing", () => {
    const r = card(MONOLOGUE, { speaker: "alex" });
    expect(r.minutes).toBe(24);
    expect(r.flags).toEqual([expect.stringContaining("monologue"), expect.stringContaining("low yield")]);
  });

  test("no speaker name means no talk share, never a guess", () => {
    expect(card(PAGE, {}).user_talk_share).toBe(null);
  });

  test("reads a stated duration in hours and minutes", () => {
    expect(card("# x\n\n**Duration:** 1h 5m\n").minutes).toBe(65);
    expect(card("# x\n\n**Duration:** 45 min\n").minutes).toBe(45);
  });

  test("rolls up by meeting date and kind, skips personal meetings, and counts advice once per meeting", () => {
    const scores = {
      "meetings/a": { slug: "meetings/a", date: "2026-03-03", kind: "status update", minutes: 30, leverage: 1, async: "could-be-async", advice: ["Write the weekly numbers down", "write the weekly numbers down!"] },
      "meetings/b": { slug: "meetings/b", date: "2026-03-05", kind: "status update", minutes: 30, leverage: 2, async: "could-be-async", advice: ["write the weekly numbers down"] },
      "meetings/c": { slug: "meetings/c", date: "2026-03-06", kind: "customer call", minutes: 45, leverage: 5, async: "live-required" },
      "meetings/d": { slug: "meetings/d", date: "2026-03-06", skip: true },
      "meetings/old": { slug: "meetings/old", date: "2026-02-01", kind: "status update", minutes: 60, leverage: 1, async: "could-be-async" },
    };
    const r = rollup(scores, "2026-03-02");
    expect(r).toMatchObject({ scored: 3, skipped: 1, minutes: 105, async_minutes: 60 });
    expect(r.by_kind).toEqual([{ kind: "status update", meetings: 2, minutes: 60, avg_leverage: 1.5, could_be_async: 2 }, { kind: "customer call", meetings: 1, minutes: 45, avg_leverage: 5, could_be_async: 0 }]);
    expect(r.repeated_advice).toEqual([{ advice: "Write the weekly numbers down", meetings: ["meetings/a", "meetings/b"] }]);
    expect(rollup({ a: { ...scores["meetings/a"], slug: "a" } }, "2026-03-02").repeated_advice).toEqual([]);
  });

  test("save keeps scores in a local file, outside the brain, and refuses bad input", () => {
    const env = { GSKILLS_HOME: mkdtempSync(join(tmpdir(), "gskills-")) };
    const calls = [];
    const run = (c, a) => { calls.push(a[0]); return { code: 0, out: JSON.stringify([{ slug: "calendar/2026/03/x" }, { slug: "meetings/a" }, { slug: "meetings/b" }]) }; };
    const save = (obj) => main(["save"], { env, run, write: () => {}, readStdin: () => JSON.stringify(obj) });
    expect(save({ slug: "meetings/a", date: "2026-03-09", kind: "1:1", async: "mixed", leverage: 4, minutes: 30, extra: "dropped" })).toBe(0);
    expect(save({ slug: "meetings/x", date: "March 9", kind: "1:1", async: "maybe", leverage: 9 })).toBe(2);
    expect(JSON.parse(readFileSync(scoresPath(env), "utf8"))).toEqual({ "meetings/a": { slug: "meetings/a", date: "2026-03-09", kind: "1:1", async: "mixed", leverage: 4, minutes: 30 } });
    expect(statSync(scoresPath(env)).mode & 0o777).toBe(0o600);
    const out = [];
    expect(main(["rollup", "--since", "2026-03-02"], { env, run, write: (s) => out.push(s) })).toBe(0);
    expect(JSON.parse(out[0])).toMatchObject({ scored: 1, minutes: 30, unscored: ["meetings/b"] });
    expect(calls.every((v) => v === "list")).toBe(true);
    writeFileSync(scoresPath(env), "{broken");
    expect(save({ slug: "meetings/b", date: "2026-03-09", skip: true })).toBe(1);
    expect(readFileSync(scoresPath(env), "utf8")).toBe("{broken");
  });

  test("a page whose transcript lives on its linked transcript page is scored from that page", () => {
    const page = "---\ntype: meeting\n---\n# Sync — 2026-03-09\n\n**Duration:** 45m\n\n## Key Decisions\n- Ship it\n\nTranscript: [[sources/meetings/2026-03-09-sync-transcript]]\n";
    const sidecar = "---\ntype: source\n---\nAlex Example: one two three four\nSam Example: five six\n";
    const run = (cmd, a) => ({ code: 0, out: a[1].startsWith("sources/") ? sidecar : page });
    const out = [];
    expect(main(["card", "meetings/2026-03-09-sync", "--speaker", "Alex Example"], { run, env: {}, write: (s) => out.push(s) })).toBe(0);
    const r = JSON.parse(out[0]);
    expect(r.minutes).toBe(45);
    expect(r.user_talk_share).toBe(0.67);

    const transcribeSidecar = toMarkdown(
      [
        { start: 0, end: 10, speaker: "Alex Example", text: "one two three four" },
        { start: 65, end: 80, speaker: "Sam Example", text: "five six" },
      ],
      { title: "Sync", source: "sync.mp3", engine: "assemblyai", minutes: 45 },
    );
    const runTranscribe = (cmd, a) => ({ code: 0, out: a[1].startsWith("sources/") ? transcribeSidecar : page });
    const out2 = [];
    expect(main(["card", "meetings/2026-03-09-sync", "--speaker", "Alex Example"], { run: runTranscribe, env: {}, write: (s) => out2.push(s) })).toBe(0);
    const r2 = JSON.parse(out2[0]);
    expect(r2.speakers).toEqual([
      { name: "Alex Example", words: 4, share: 0.67 },
      { name: "Sam Example", words: 2, share: 0.33 },
    ]);
    expect(r2.user_talk_share).toBe(0.67);
    expect(r2.flags).toEqual([]);
  });
});

describe("saving while another save runs", () => {
  test("waits for the other save instead of writing over it", () => {
    const env = { GSKILLS_HOME: mkdtempSync(join(tmpdir(), "gskills-lock-")) };
    const ok = { slug: "meetings/a", date: "2026-03-09", kind: "1:1", async: "mixed", leverage: 4 };
    expect(main(["save"], { env, write: () => {}, readStdin: () => JSON.stringify(ok) })).toBe(0);
    writeFileSync(scoresPath(env) + ".lock", String(process.pid));
    const out = [];
    expect(main(["save"], { env, write: (s) => out.push(s), readStdin: () => JSON.stringify({ ...ok, slug: "meetings/b" }) })).toBe(1);
    expect(out.join("")).toContain("another save");
    expect(Object.keys(JSON.parse(readFileSync(scoresPath(env), "utf8")))).toEqual(["meetings/a"]);
  });

  test("a lock left by a save that crashed over a minute ago is reported, not taken over", () => {
    const env = { GSKILLS_HOME: mkdtempSync(join(tmpdir(), "gskills-stale-")) };
    const ok = { slug: "meetings/a", date: "2026-03-09", kind: "1:1", async: "mixed", leverage: 4 };
    expect(main(["save"], { env, write: () => {}, readStdin: () => JSON.stringify(ok) })).toBe(0);
    const lock = scoresPath(env) + ".lock";
    writeFileSync(lock, "1");
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    const out = [];
    expect(main(["save"], { env, write: (s) => out.push(s), readStdin: () => JSON.stringify({ ...ok, slug: "meetings/b" }) })).toBe(1);
    expect(JSON.parse(out[0]).path).toBe(lock);
    expect(out[0]).toContain("delete the lock file");
    expect(existsSync(lock)).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(scoresPath(env), "utf8")))).toEqual(["meetings/a"]);
  });
});

describe("meeting-feedback-loop edge cases and validation", () => {
  test("ignores pre-heading metadata as speakers, handles CRLF and --transcript, validates score_skip, and uses inclusive 7-day rollup", () => {
    const crlf = "---\r\ntype: meeting\r\n---\r\n**Project:** Acme\r\n**Goal:** Renewal\r\nTranscript: [[sources/meetings/2026-04-08-sync-transcript]]\r\n";
    const transcript = "Ana de la Cruz (labelled Speaker 1): We decided to ship.\r\nAlex: Great, agreed.\r\n";
    expect(card(crlf).speakers).toEqual([]);
    const withTr = card(crlf, { speaker: "Ana de la Cruz", transcriptText: transcript });
    expect(withTr.speakers.map((s) => s.name)).toEqual(["Ana de la Cruz", "Alex"]);
    expect(withTr.user_talk_share).toBeGreaterThan(0);

    const env = { GSKILLS_HOME: mkdtempSync(join(tmpdir(), "gskills-mfl-l2-")) };
    try {
      const out = [];
      expect(main(["save"], { env, write: (s) => out.push(s), readStdin: () => JSON.stringify({ slug: "m/1", date: "2026-04-08", skip: false, score_skip: true }) })).toBe(2);
      expect(main(["rollup", "--since"], { env, write: (s) => out.push(s) })).toBe(2);
      // Inclusive 7 calendar days ending 2026-04-08 => 2026-04-02 .. 2026-04-08
      const rollOut = [];
      const fakeList = JSON.stringify([{ slug: "meetings/2026-04-01-old" }, { slug: "meetings/2026-04-02-in" }, { slug: "meetings/2027-01-01-future" }]);
      expect(main(["rollup"], { env, nowMs: Date.parse("2026-04-08T12:00:00Z"), run: () => ({ code: 0, out: fakeList }), write: (s) => rollOut.push(s) })).toBe(0);
      const r = JSON.parse(rollOut[0]);
      expect(r.since).toBe("2026-04-02");
      expect(r.until).toBe("2026-04-08");
      expect(r.unscored).toEqual(["meetings/2026-04-02-in"]);
    } finally {
      rmSync(env.GSKILLS_HOME, { recursive: true, force: true });
    }
  });

  test("ignores placeholder none bullets, handles colon-inside-bold and ambiguous/unmatched speakers", () => {
    const md = [
      "---",
      "type: meeting",
      "---",
      "**Duration:** 30m",
      "## Key Decisions",
      "- none",
      "## Action Items",
      "- [ ] _none_",
      "## Transcript",
      "**Alex Example:** we talked for a long time without deciding anything",
      "**Alex Other:** yes we really did",
    ].join("\n");
    const amb = card(md, { speaker: "Alex" });
    expect(amb.decisions).toBe(0);
    expect(amb.actions).toBe(0);
    expect(amb.user_talk_share).toBe(null);
    expect(amb.speaker_ambiguous).toEqual(["Alex Example", "Alex Other"]);
    expect(amb.flags.some((f) => f.includes("low yield"))).toBe(true);
    expect(amb.flags.some((f) => f.includes("monologue"))).toBe(false);

    const missing = card(md, { speaker: "Taylor Nobody" });
    expect(missing.user_talk_share).toBe(null);
    expect(missing.speaker_matched).toBe(false);
  });

  test("save accepts user_talk_share and score_skip aliases; rollup returns highest_leverage and respects --until", () => {
    const env = { GSKILLS_HOME: mkdtempSync(join(tmpdir(), "gskills-mfl-l1-")) };
    const save = (o) => main(["save"], { env, write: () => {}, readStdin: () => JSON.stringify(o) });
    expect(save({ slug: "meetings/2026-03-08-a", date: "2026-03-08", kind: "1:1", async: "live-required", leverage: 5, minutes: 30, user_talk_share: 0.4 })).toBe(0);
    expect(save({ slug: "meetings/2026-03-12-b", date: "2026-03-12", kind: "status", async: "could-be-async", leverage: 2, minutes: 45 })).toBe(0);
    expect(save({ slug: "meetings/2026-03-09-c", date: "2026-03-09", score_skip: true })).toBe(0);
    const out = [];
    expect(main(["rollup", "--since", "2026-03-01", "--until", "2026-03-10"], { env, run: () => ({ code: 0, out: "[]" }), write: (s) => out.push(s) })).toBe(0);
    const r = JSON.parse(out[0]);
    expect(r.scored).toBe(1);
    expect(r.skipped).toBe(1);
    expect(r.highest_leverage).toMatchObject({ slug: "meetings/2026-03-08-a", leverage: 5 });
    rmSync(env.GSKILLS_HOME, { recursive: true, force: true });
  });


  test("Loop 3 regressions: ### subsections, wrapped continuations + Unicode speaker, calendar date/range/proto validation, malformed rollup guard, since > until exit 2", () => {
    const md = `---
date: 2026-04-10
---
## Transcript
### Part 1
Alex: one two
three four
Zoë: five six
`;
    const c = card(md, { speaker: "Alex" });
    expect(c.speakers.find((s) => s.name === "Alex")?.words).toBe(4);
    expect(c.speakers.find((s) => s.name === "Zoë")?.words).toBe(2);
    expect(c.user_talk_share).toBe(0.67);
    // checkScore calendar date, range, and reserved slug validation
    expect(checkScore({ slug: "__proto__", date: "2026-04-10", kind: "1:1", async: "mixed", leverage: 3 }).length).toBeGreaterThan(0);
    expect(checkScore({ slug: "meetings/x", date: "2026-02-30", kind: "1:1", async: "mixed", leverage: 3 }).length).toBeGreaterThan(0);
    expect(checkScore({ slug: "meetings/x", date: "2026-04-10", kind: "1:1", async: "mixed", leverage: 3, talk_share: 1.5 }).length).toBeGreaterThan(0);
    expect(checkScore({ slug: "meetings/x", date: "2026-04-10", kind: "1:1", async: "mixed", leverage: 3, minutes: -5 }).length).toBeGreaterThan(0);
    // rollup ignores null/malformed rows
    expect(rollup({ bad: null, good: { slug: "m/1", date: "2026-04-10", kind: "1:1", async: "mixed", leverage: 4, minutes: 30 } }, "2026-04-01").scored).toBe(1);
    // since > until exits 2
    const out = [];
    expect(main(["rollup", "--since", "2026-04-15", "--until", "2026-04-10"], { write: (s) => out.push(s) })).toBe(2);
  });
});
