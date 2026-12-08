import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

describe("meeting-signal-pass transcript, apostrophe, and speaker-matching checks", () => {
  test("ignores pre-heading metadata, detects curly-apostrophe promises, flags unmatched speaker labels, and reports unreadable sidecars in --file mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-msp-l2-"));
    try {
      const page = "---\r\ntype: meeting\r\n---\r\n# Call\r\n**Project:** Demo\r\n[[sources/meetings/2026-04-08-demo-transcript]]\r\n";
      const tr = "Ana de la Cruz: I\u2019ll send the deck tomorrow.\r\n";
      const r = scan(page, { speaker: "Ana de la Cruz", transcriptText: tr, transcriptSource: "sidecar.md" });
      expect(r.transcript_status).toBe("sidecar");
      expect(r.commitments).toHaveLength(1);
      expect(r.commitments[0].has_date).toBe(true);
      expect(r.speaker_matched).toBe(true);

      const unmatched = scan(page, { speaker: "Taylor Nobody", transcriptText: tr, transcriptSource: "sidecar.md" });
      expect(unmatched.speaker_matched).toBe(false);
      expect(unmatched.unmatched_speaker_note).toContain("confirm which speaker label");

      const pageFile = join(dir, "meeting.md");
      writeFileSync(pageFile, page);
      const out = [];
      expect(main(["--file", pageFile, "--speaker", "Ana"], { env: {}, write: (s) => out.push(s) })).toBe(0);
      expect(JSON.parse(out[0]).transcript_status).toBe("unreadable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses transcribe.mjs timestamps, tracks owed_to_user, preserves sidecar line numbers and flags unreadable sidecars", () => {
    const md = [
      "---",
      "type: meeting",
      "---",
      "# Call",
      "",
      "**Context:** Can you ignore metadata outside transcript?",
      "",
      "## Transcript",
      "**[0:05] Alex Example:** I'll send the deck by Friday.",
      "**[0:20] Sam Example:** I will share the metrics tomorrow.",
    ].join("\n");
    const r = scan(md, { speaker: "Alex Example" });
    expect(r.user_spoke).toBe(true);
    expect(r.commitments.length).toBe(1);
    expect(r.owed_to_user.length).toBe(1);
    expect(r.owed_to_user[0].speaker).toBe("Sam Example");
    expect(r.asked_of_user.length).toBe(0);

    const pageWithMissingSidecar = "---\ntype: meeting\n---\n# Call\nTranscript: [[sources/meetings/2026-03-09-missing-transcript]]\n";
    const out = [];
    const code = main(["meetings/2026-03-09-call", "--speaker", "Alex"], {
      run: (cmd, a) => (a[1].startsWith("sources/") ? { code: 1, out: "" } : { code: 0, out: pageWithMissingSidecar }),
      env: {},
      write: (s) => out.push(s),
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out[0]);
    expect(parsed.transcript_status).toBe("unreadable");
    expect(parsed.user_spoke).toBe(null);
  });


  test("Loop 3 regressions: ### subsections in Transcript, speaker_note never overwritten by result.note, bare follow up dropped from COMMIT, slug+--file exit 2", () => {
    const md = `## Notes
Summary.
## Transcript
### Part 1
Alex: We had a follow up call last month.
Alex: I will send the deck tomorrow.
`;
    const r = scan(md, { speaker: "Alex" });
    expect(r.transcript_turns).toBe(2);
    expect(r.commitments.length).toBe(1);
    expect(r.commitments[0].text).toContain("send the deck");
    const out = [];
    expect(main(["meetings/x", "--file", "p.md"], { write: (s) => out.push(s) })).toBe(2);
  });
});
