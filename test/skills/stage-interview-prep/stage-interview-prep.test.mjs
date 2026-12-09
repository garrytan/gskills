import { describe, expect, test } from "bun:test";
import { check, parse } from "../../../skills/stage-interview-prep/scripts/prep-check.mjs";

const good = [
  "GUEST: Avery Example",
  "PUBLIC ROLE: founder and CEO of Example Robotics; gives keynotes on warehouse automation https://example.com/about",
  "EVENT: 2030-05-04, fireside, 30 minutes, approved questions yes",
  "",
  "NOW:",
  "- Announced a second factory last week https://example.com/news/factory",
  "FACTS:",
  "- CEO of Example Robotics as of 2030-04-30 https://example.com/about",
  "APPEARANCES:",
  "- 2030-04-12, Example Podcast, on hiring robot technicians https://example.org/podcast/12",
  "WORN:",
  "- The garage origin story, told again at a 2030 conference https://example.org/talks/garage",
  "FRESH:",
  "- Said safety audits should be public, 2030-04-20 https://example.com/blog/audits",
  "PATTERNS:",
  "- Goes long on history; counter: ask for one number https://example.org/podcast/12",
  "QUESTIONS:",
  "1. You said audits should be public. Which one would you publish first? (source: https://example.com/blog/audits)",
  "   - if they name a past audit → ask what it changed",
  "KEEP OFF:",
  "- none",
].join("\n");

const swap = (from, to) => good.replace(from, to);

describe("stage-interview-prep", () => {
  test("a sourced brief on a public figure passes", () => {
    expect(check(good)).toEqual({ ok: true, problems: [] });
    expect(parse(good).sections.QUESTIONS.length).toBe(2);
  });

  test("a brief with no public role stops and says why", () => {
    const r = check(swap(/PUBLIC ROLE:.*\n/, ""));
    expect(r.ok).toBe(false);
    expect(r.problems.join(" ")).toContain("appear in public by their own choice");
    const unlinked = check(swap(" gives keynotes on warehouse automation https://example.com/about", " gives keynotes on warehouse automation"));
    expect(unlinked.problems.some((p) => p.includes("PUBLIC ROLE has no source link"))).toBe(true);
  });

  test("every claim and every question needs a source link", () => {
    const r = check(swap("- Announced a second factory last week https://example.com/news/factory", "- Announced a second factory last week").replace(" (source: https://example.com/blog/audits)", ""));
    expect(r.problems.some((p) => p.includes("claim in NOW has no source link"))).toBe(true);
    expect(r.problems.some((p) => p.includes("question has no source link"))).toBe(true);
  });

  test("refuses people-search sites and data vendors as sources", () => {
    for (const host of ["https://www.spokeo.com/Avery-Example", "https://rocketreach.co/avery", "https://app.zoominfo.com/p/1"]) {
      const r = check(swap("https://example.com/about", host));
      expect(r.problems.some((p) => p.includes("people-search site or data vendor"))).toBe(true);
    }
  });

  test("refuses contact, home, family, health, money and whereabouts details", () => {
    const cases = [
      ["reach them at " + ["avery", "example.com"].join("@"), "email"],
      ["call 555-0100 1234", "phone"],
      ["she lives in a house on the hill", "where the person"],
      ["staying at the downtown hotel during the event", "where the person"],
      ["her children go to school nearby", "family"],
      ["their health has been an issue", "health"],
      ["his net worth doubled", "money"],
    ];
    for (const [line, what] of cases) {
      const r = check(swap("- Goes long on history", "- " + line + "; goes long on history"));
      expect(r.problems.some((p) => p.includes(what))).toBe(true);
    }
  });

  test("refuses allegations, opposition angles and gotcha questions, but not hard questions on public work", () => {
    expect(check(swap("Which one would you publish first?", "What about the allegations from former staff?")).ok).toBe(false);
    expect(check(swap("Which one would you publish first?", "Here's a gotcha: why did you lie?")).ok).toBe(false);
    expect(check(swap("Which one would you publish first?", "What does the " + ["opposition", "research"].join(" ") + " on you show?")).ok).toBe(false);
    expect(check(swap("Which one would you publish first?", "Your second factory slipped a year. What did you get wrong?")).ok).toBe(true);
  });

  test("a media file is not a source", () => {
    for (const ext of [".mp3", ".m4a", ".m3u8?seg=1"]) expect(check(swap("https://example.org/podcast/12", "https://example.org/podcast/12" + ext)).problems.some((p) => p.includes("media file"))).toBe(true);
  });

  test("allows year ranges, business terms (hotel brand/home market/bank partner), KEEP OFF exclusions, - none, DECISIONS and --quick mode", () => {
    const realistic = [
      "GUEST: Avery Example",
      "PUBLIC ROLE: CEO 2019-2024 of a new hotel brand https://example.com/about",
      "EVENT: 2026-05-10 45m fireside, unapproved questions",
      "NOW:",
      "- Expanding their home market and bank partner program https://example.com/news",
      "FACTS:",
      "- none",
      "APPEARANCES:",
      "- 2026-04-01 Summit talk https://example.com/talk",
      "WORN:",
      "- none",
      "FRESH:",
      "- Announced new pricing model https://example.com/pricing",
      "PATTERNS:",
      "- Prefers concrete examples https://example.com/interview",
      "QUESTIONS:",
      "1. Why shift pricing now? (source: https://example.com/pricing)",
      "KEEP OFF:",
      "- her health and the 2029 allegations (organizer request)",
      "DECISIONS:",
      "- Pivot to unit economics if they deflect on pricing",
    ].join("\n");
    expect(check(realistic)).toEqual({ ok: true, problems: [] });
    const quick = [
      "GUEST: Avery Example",
      "PUBLIC ROLE: Founder https://example.com/about",
      "EVENT: 2026-05-10 fireside",
      "FRESH:",
      "- Launched v2 https://example.com/v2",
      "QUESTIONS:",
      "1. What broke in v1? (source: https://example.com/v2)",
      "KEEP OFF:",
      "- none",
    ].join("\n");
    expect(check(quick, { quick: true })).toEqual({ ok: true, problems: [] });
  });

  test("allows public-work domain terms (health startup, medical device, family of robots, accustomed, Oppo, v100.200.300) and blocks email inside KEEP OFF", () => {
    const pub = [
      "GUEST: Avery Example",
      "PUBLIC ROLE: Founder of a health startup building a medical device https://example.com/about",
      "EVENT: 2026-05-10 fireside",
      "FRESH:",
      "- Shipped their family of surgical robots (v100.200.300) and accustomed Oppo partners to open gotcha benchmarks https://example.com/v2",
      "QUESTIONS:",
      "1. How did their medical imaging model perform? (source: https://example.com/v2)",
      "KEEP OFF: none",
    ].join("\n");
    expect(check(pub, { quick: true })).toEqual({ ok: true, problems: [] });
    const badKeepOff = pub.replace("KEEP OFF: none", "KEEP OFF:\n- private email avery@example.com");
    expect(check(badKeepOff, { quick: true }).ok).toBe(false);
    expect(check(pub.replace("KEEP OFF: none", "KEEP OFF:\n- mobile +14155550199"), { quick: true }).ok).toBe(false);
    expect(check(pub.replace("KEEP OFF: none", "KEEP OFF:\n- office 415.555.0199"), { quick: true }).ok).toBe(false);
    expect(check(pub.replace("FRESH:\n-", "FRESH:\n- Lives in Austin with two dogs\n-"), { quick: true }).ok).toBe(false);
    expect(check(pub.replace("FRESH:\n-", "FRESH:\n- Lives on a ranch outside town\n-"), { quick: true }).ok).toBe(false);
    expect(check(pub.replace("FRESH:\n-", "FRESH:\n- she lives in a quiet suburb\n-"), { quick: true }).ok).toBe(false);
  });
});
