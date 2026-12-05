import { describe, expect, test } from "bun:test";
import { scan, turns, main } from "../../../skills/meeting-signal-pass/scripts/scan.mjs";

const PAGE = `---
type: meeting
title: Partnership check-in
---
# Partnership check-in

**Date:** 2026-03-09 15:00 UTC
**Attendees:** Alex Example, Jordan Example

## Key Decisions
- Pilot runs in April with two stores

## Action Items
- [ ] Jordan sends the store list

## Transcript

**Alex Example** (00:00:05): Thanks for making time.
**Jordan Example** (00:00:20): Could you send the pricing sheet before Friday?
**Alex Example** (00:00:41): Yes, I'll send it tomorrow, and I can intro you to our ops lead.
**Jordan Example** (00:01:02): Great. We'll share the store list.
**Alex Example** (00:01:30): We should think about a second region at some point.
`;

describe("meeting-signal-pass scan", () => {
  test("finds the user's commitments (not a passing \"we should\"), what others asked of them, decisions and action items", () => {
    const r = scan(PAGE, { speaker: "Alex Example" });
    expect(r.user_spoke).toBe(true);
    expect(r.speakers).toEqual([{ name: "Alex Example", turns: 3 }, { name: "Jordan Example", turns: 2 }]);
    expect(r.commitments.map((c) => [c.line, c.has_date ?? false])).toEqual([[20, true]]);
    expect(r.asked_of_user.map((c) => c.line)).toEqual([19]);
    expect(r.decisions).toEqual([{ line: 11, text: "Pilot runs in April with two stores", done: false }]);
    expect(r.action_items).toEqual([{ line: 14, text: "Jordan sends the store list", done: false }]);
  });

  test("a first name matches the full speaker label", () => {
    expect(scan(PAGE, { speaker: "alex" }).commitments).toHaveLength(1);
  });

  test("plain 'Name: text' lines count only inside the transcript section", () => {
    const t = turns("Summary: a fine meeting\n\n## Transcript\n[00:10] Sam Example: I'll draft it\nSpeaker 2: can you check?\n");
    expect(t.map((x) => [x.speaker, x.at])).toEqual([["Sam Example", "00:10"], ["Speaker 2", null]]);
  });

  test("without a speaker name it says so and finds no commitments", () => {
    const out = [];
    expect(main(["--file", "/nonexistent-file"], { env: {}, write: (s) => out.push(s) })).toBe(1);
    const r = scan(PAGE, {});
    expect(r.user_spoke).toBe(null);
    expect(r.commitments).toEqual([]);
  });

  test("reads a slug through GBrain and takes the speaker from the environment", () => {
    const out = [];
    const calls = [];
    expect(main(["meetings/2026-03-09-partnership"], { env: { GSKILLS_SPEAKER_NAME: "Alex Example" }, run: (c, a) => { calls.push([c, ...a]); return { code: 0, out: PAGE }; }, write: (s) => out.push(s) })).toBe(0);
    expect(calls).toEqual([["gbrain", "get", "meetings/2026-03-09-partnership"]]);
    expect(JSON.parse(out[0]).commitments).toHaveLength(1);
  });

  test("two speakers sharing a first name are never guessed", () => {
    const r = scan(PAGE + "**Alex Other** (00:02:00): I'll handle the budget.\n", { speaker: "alex" });
    expect(r.speaker_ambiguous).toEqual(["Alex Example", "Alex Other"]);
    expect(r.commitments).toEqual([]);
    expect(r.user_spoke).toBe(null);
  });

  test("follows the transcript sidecar when the page itself has no transcript", () => {
    const page = "---\ntype: meeting\n---\n# Sync\n\nTranscript: [[sources/meetings/2026-03-09-sync-transcript]]\n";
    const side = "---\ntype: source\n---\n**Alex Example** (00:00:05): I'll send the notes tonight.\n";
    const out = [];
    const run = (c, a) => ({ code: 0, out: a[1].startsWith("sources/") ? side : page });
    expect(main(["meetings/2026-03-09-sync", "--speaker", "Alex Example"], { env: {}, run, write: (s) => out.push(s) })).toBe(0);
    expect(JSON.parse(out[0]).commitments.map((c) => c.text)).toEqual(["I'll send the notes tonight."]);
  });
});
