import { describe, expect, test } from "bun:test";
import { lint, sections } from "../../../skills/interview-prep/scripts/brief-lint.mjs";

const GOOD = `CRUX: Alex Example, host of a weekly tech show · booked for the AI tooling episode · land the two product points
ASK: "an hour on how small teams use agents" (email, 2026-01-05)
DO: open with the customer story; offer the demo link afterwards
WHEN: Tue 10:00-11:00 ET · video link in invite · producer present · booked via a mutual intro
PEOPLE:
- Alex Example, host: ran a 50-episode series on developer tools (2025) → which episode drew the most mail?
NOW: show passed 100k subscribers (Dec 2025)
QUESTIONS:
1. What do your listeners ask most about agents?
TAKE: friendly but probes numbers; have dated metrics ready.`;

describe("interview-prep brief lint", () => {
  test("a complete brief passes", () => {
    expect(lint(GOOD)).toEqual({ ok: true, problems: [] });
  });

  test("splits sections with line numbers", () => {
    expect(sections(GOOD).PEOPLE.lines).toHaveLength(1);
    expect(sections(GOOD).QUESTIONS.lines).toEqual([{ n: 9, text: "1. What do your listeners ask most about agents?" }]);
  });

  test("flags a missing crux, empty sections, people without questions and undated numbers", () => {
    const r = lint("Alex is a podcast host.\nASK:\nPEOPLE:\n- Alex, host: big audience →\nNOW: 100k subscribers (as of now)");
    expect(r.ok).toBe(false);
    expect(r.problems).toContain("line 1: the first line must be CRUX: who · why now · the one thing");
    expect(r.problems).toContain("ASK is missing or empty (write none if there is nothing)");
    expect(r.problems).toContain("line 4: a person in PEOPLE has no question");
    expect(r.problems).toContain("line 5: a number in NOW has no date");
  });

  test("a crux needs three filled parts", () => {
    expect(lint(GOOD.replace(/·.*$/m, "")).problems).toContain("line 1: CRUX needs three filled parts separated by ·");
    expect(lint(GOOD.replace(/^CRUX: .*$/m, "CRUX: a ·  · c")).problems[0]).toContain("three filled parts");
  });

  test("problems never quote the brief", () => {
    const r = lint("CRUX: secret thing\nNOW: $5M raised");
    expect(r.problems.join(" ")).not.toContain("secret");
    expect(r.problems.join(" ")).not.toContain("$5M");
  });

  test("catches undated percentages, non-question arrows, wrapped PEOPLE bullets, uppercase prefixes, and leading frontmatter", () => {
    expect(lint(GOOD.replace("100k subscribers (Dec 2025)", "grew 40%")).ok).toBe(false);
    expect(lint(GOOD.replace("100k subscribers (Dec 2025)", "grew 40% (2025)")).ok).toBe(true);
    expect(lint(GOOD.replace("→ which episode drew the most mail?", "→ No question here")).ok).toBe(false);
    const wrapped = GOOD.replace("→ which episode drew the most mail?", "\n  → which episode drew the most mail?");
    expect(lint(wrapped)).toEqual({ ok: true, problems: [] });
    const withPrefix = GOOD.replace("NOW: show passed 100k subscribers (Dec 2025)", "NOW:\nARR: $5M (2025)");
    expect(lint(withPrefix)).toEqual({ ok: true, problems: [] });
    const withFm = "---\ntype: analysis\nsubtype: prep\n---\n\n" + GOOD;
    expect(lint(withFm)).toEqual({ ok: true, problems: [] });
    const trailingProse = GOOD.replace("→ which episode drew the most mail?", "→ which episode drew the most mail? Also check sponsor notes.");
    expect(lint(trailingProse).ok).toBe(false);
  });

  test("CLI supports --stdin, --help exit 0, and usage errors exit 2", async () => {
    const { main } = await import("../../../skills/interview-prep/scripts/brief-lint.mjs");
    const out = [], err = [];
    expect(main(["--help"], { write: (s) => out.push(s), writeErr: (s) => err.push(s) })).toBe(0);
    expect(out[0]).toContain("--stdin");
    expect(main([], { write: (s) => out.push(s), writeErr: (s) => err.push(s) })).toBe(2);
    expect(main(["--stdin"], { readStdin: () => GOOD, write: (s) => out.push(s), writeErr: (s) => err.push(s) })).toBe(0);
    expect(JSON.parse(out.at(-1))).toEqual({ ok: true, problems: [] });
  });

  test("Loop 3 regressions: catches undated headcount/multiplier/rank, rejects fake slash dates, requires same-sentence date, rejects empty CRUX", () => {
    const undatedEmployees = GOOD.replace("100k subscribers (Dec 2025)", "500 employees");
    expect(lint(undatedEmployees).ok).toBe(false);
    const fakeSlashDate = GOOD.replace("100k subscribers (Dec 2025)", "$42M ARR 24/7/365");
    expect(lint(fakeSlashDate).ok).toBe(false);
    const otherSentenceDate = GOOD.replace("100k subscribers (Dec 2025)", "Closed a round in Nov 2025. Revenue reached $42M");
    expect(lint(otherSentenceDate).ok).toBe(false);
    const emptyCruxPart = GOOD.replace("land the two product points", " ");
    expect(lint(emptyCruxPart).ok).toBe(false);
  });
});
