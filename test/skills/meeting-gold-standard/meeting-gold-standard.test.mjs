import { describe, expect, test } from "bun:test";
import { audit, main } from "../../../skills/meeting-gold-standard/scripts/audit.mjs";
import { toMarkdown } from "../../../skills/transcribe/scripts/transcribe.mjs";

const GOOD = `---
type: meeting
title: Venue walk-through
date: 2026-03-09
attendees:
  - Alex Example
  - Sam Example
---
# Venue walk-through

Agreed the hall works for the April meetup; [Alex Example](people/alex-example.md) and [Sam Example](people/sam-example.md) walked it.

## Key Decisions
- Book the main hall for April 18

## Action Items
- [ ] Alex sends the deposit by Friday

## Transcript
**Alex Example** (00:00:05): The main hall fits a hundred people easily.
**Sam Example** (00:00:30): Let's book it for the eighteenth then.
`;

describe("meeting-gold-standard audit", () => {
  test("a complete page passes with full marks", () => {
    expect(audit(GOOD)).toEqual({ score: 100, passed: true, blocking: [], warnings: [] });
  });

  test("a quote that is not in the transcript blocks", () => {
    const r = audit(GOOD.replace("Agreed the hall works", 'Sam said "the main hall is far too small for us" and agreed the hall works'));
    expect(r.passed).toBe(false);
    expect(r.blocking).toEqual([{ code: "quote_not_in_transcript", line: 11, detail: expect.stringContaining("does not appear in the transcript") }]);
  });

  test("a real quote passes even with different punctuation", () => {
    const r = audit(GOOD.replace("Agreed the hall works", 'Alex: "the main hall fits a hundred people, easily." Agreed the hall works'));
    expect(r.blocking).toEqual([]);
  });

  test("a speaker who was not in the meeting blocks", () => {
    const r = audit(GOOD.replace("**Sam Example** (00:00:30)", "**Riley Example** (00:00:30)"));
    expect(r.blocking.map((b) => b.code)).toEqual(["speaker_not_an_attendee"]);
    expect(r.blocking[0].detail).toContain("Riley Example");
  });

  test("missing frontmatter facts block; missing sections and links only warn", () => {
    const r = audit("---\ntitle: Sync\n---\n# Sync\n\nWe talked.\n");
    expect(r.blocking.map((b) => b.code)).toEqual(["frontmatter_type", "frontmatter_date"]);
    expect(r.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(["no_attendees", "no_decisions_section", "no_action_items_section", "no_transcript"]));
    const unlinked = audit(GOOD.replace("[Sam Example](people/sam-example.md)", "Sam Example"));
    expect(unlinked.passed).toBe(true);
    expect(unlinked.warnings).toEqual([{ code: "attendee_unlinked", line: 1, detail: "attendee has no link to a people page: Sam Example" }]);
  });

  test("exit code 3 when the page does not pass, and it only reads", () => {
    const calls = [];
    const run = (c, a) => { calls.push([c, ...a]); return { code: 0, out: "---\ntitle: x\n---\n" }; };
    expect(main(["meetings/x"], { run, write: () => {} })).toBe(3);
    expect(calls).toEqual([["gbrain", "get", "meetings/x"]]);
  });

  test("a page in GBrain's meeting-ingestion shape passes, checked against its linked transcript", () => {
    const page = `---
type: meeting
attendees: [people/alex-example, people/sam-example]
facts_backstop: false
---

# Venue walk-through — 2026-03-09

Attendees: [Alex Example](people/alex-example.md), [Sam Example](people/sam-example.md)
**Date:** 2026-03-09

## Summary
- The hall works for April

## Key Decisions
- Book the main hall for April 18

## Action Items
- [ ] Alex sends the deposit by Friday

## Notable Quotes
> The main hall fits a hundred people easily. — Alex Example

Transcript: [[sources/meetings/2026-03-09-venue-walk-through-transcript]]
`;
    const sidecar = "---\ntype: source\n---\nAlex Example: The main hall fits a hundred people easily.\nSam Example: Let's book it for the eighteenth then.\n";
    const calls = [];
    const run = (cmd, a) => { calls.push(a[1]); return { code: 0, out: a[1].startsWith("sources/") ? sidecar : page }; };
    const out = [];
    expect(main(["meetings/2026-03-09-venue-walk-through"], { run, write: (s) => out.push(s) })).toBe(0);
    expect(calls).toEqual(["meetings/2026-03-09-venue-walk-through", "sources/meetings/2026-03-09-venue-walk-through-transcript"]);
    expect(JSON.parse(out[0])).toMatchObject({ score: 100, passed: true, blocking: [], warnings: [] });
    const made = audit(page.replace("fits a hundred people easily.", "is far too small for the April meetup."), { transcriptText: sidecar });
    expect(made.blocking.map((b) => b.code)).toEqual(["quote_not_in_transcript"]);
    const stranger = audit(page, { transcriptText: sidecar.replace("Sam Example:", "Riley Example:") });
    expect(stranger.blocking[0].detail).toContain("in the linked transcript: ");
    expect(audit(page).warnings.map((w) => w.code)).toEqual(["transcript_unreadable", "quote_unverifiable"]);
  });

  test("prose and metadata lines in a transcript are not read as speakers", () => {
    const r = audit(GOOD.replace("**Sam Example** (00:00:30): Let's book it for the eighteenth then.", "**Sam Example** (00:00:30): Let's book it for the eighteenth then.\nThe real problem: nobody owns the rollout.\nSource: the venue recording"));
    expect(r.blocking).toEqual([]);
    for (const label of ["Riley McDonald", "RILEY", "R. Example"]) {
      const odd = audit(GOOD.replace("**Sam Example** (00:00:30): Let's book it", label + ": Let's book it"));
      expect(odd.blocking.map((b) => b.code)).toEqual(["speaker_not_an_attendee"]);
    }
  });

  test("structured YAML wikilinks, ## Attendees bullets, and inline **Attendees:** pass cleanly", () => {
    const goldBullets = `---
type: meeting
subtype: transcript
title: Quarterly roadmap review
date: 2026-04-02
attendees:
  - "[[people/alice-example]]"
  - "[[people/bob-example]]"
---
# Quarterly roadmap review

## Attendees
- [[people/alice-example]]
- [[people/bob-example]]

## Summary
- Aligned on Q2 release dates.

## Key Decisions
- Ship v2 on May 1.

## Action Items
- [ ] Alice publishes the release checklist by Friday

## Transcript
**Alice Example** (00:00:05): Let's ship v2 on May 1.
**Bob Example** (00:00:18): Agreed, send over the checklist by Friday.
`;
    expect(audit(goldBullets)).toEqual({ score: 100, passed: true, blocking: [], warnings: [] });

    const inlineOnly = goldBullets.replace("## Attendees\n- [[people/alice-example]]\n- [[people/bob-example]]", "**Attendees:** [[people/alice-example]], [[people/bob-example]]");
    expect(audit(inlineOnly)).toEqual({ score: 100, passed: true, blocking: [], warnings: [] });

    const frontmatterOnly = goldBullets.replace("## Attendees\n- [[people/alice-example]]\n- [[people/bob-example]]\n\n", "");
    expect(audit(frontmatterOnly)).toEqual({ score: 100, passed: true, blocking: [], warnings: [] });

    const dirtyBullet = goldBullets.replace("- [[people/alice-example]]", "- [[people/alice-example]] (VP Engineering)");
    expect(audit(dirtyBullet).warnings.map((w) => w.code)).toContain("attendee_line_trailing_text");

    const dirtyInline = inlineOnly.replace("**Attendees:** [[people/alice-example]], [[people/bob-example]]", "**Attendees:** [[people/alice-example]] (Host), [[people/bob-example]]");
    expect(audit(dirtyInline).warnings.map((w) => w.code)).toContain("attendee_line_trailing_text");
  });

  test("blocks contradictory frontmatter vs body attendees, validates complete YAML items and aliases, and handles bold bullets cleanly", () => {
    const base = `---
type: meeting
title: Quarterly roadmap review
date: 2026-04-02
attendees:
  - "[[people/alice-example]]"
  - "[[people/bob-example]]"
---
# Quarterly roadmap review

## Attendees
- [[people/alice-example]]
- [[people/bob-example]]

## Summary
- Aligned on Q2 release dates.

## Key Decisions
- Ship v2 on May 1.

## Action Items
- [ ] Alice publishes the release checklist by Friday

## Transcript
**Alice Example** (00:00:05): Let's ship v2 on May 1.
**Bob Example** (00:00:18): Agreed, send over the checklist by Friday.
`;

    // Contradictory FM vs body roster blocks.
    const contradicted = base.replace('- "[[people/bob-example]]"', '- "[[people/charlie-example]]"');
    const cRes = audit(contradicted);
    expect(cRes.passed).toBe(false);
    expect(cRes.blocking.map((b) => b.code)).toContain("attendees_mismatch");

    // Frontmatter-only with trailing text is flagged and not treated as cleanly linked.
    const fmOnly = base.replace("## Attendees\n- [[people/alice-example]]\n- [[people/bob-example]]\n\n", "");
    const dirtyFm = fmOnly
      .replace('- "[[people/alice-example]]"', '- "[[people/alice-example]] (host)"')
      .replace('- "[[people/bob-example]]"', '- "[[people/bob-example]] (guest)"');
    const dRes = audit(dirtyFm);
    expect(dRes.score).toBeLessThan(100);
    expect(dRes.warnings.map((w) => w.code)).toContain("attendee_line_trailing_text");
    expect(dRes.warnings.map((w) => w.code)).toContain("attendee_unlinked");

    // Valid aliased wikilinks in frontmatter-only pass with 100 and match speakers.
    const aliasedFm = fmOnly
      .replace('- "[[people/alice-example]]"', '- "[[people/ae|Alice Example]]"')
      .replace('- "[[people/bob-example]]"', '- "[[people/be|Bob Example]]"');
    expect(audit(aliasedFm)).toEqual({ score: 100, passed: true, blocking: [], warnings: [] });

    // Bold unlinked bullets and indented sub-bullets do not cause false speaker failures or ghost attendees.
    const boldBullets = base
      .replace('attendees:\n  - "[[people/alice-example]]"\n  - "[[people/bob-example]]"\n', "")
      .replace("- [[people/alice-example]]\n- [[people/bob-example]]", "- **Alice Example** — CEO\n  - role: executive\n- Dr. Bob Example (CTO)");
    const bRes = audit(boldBullets);
    expect(bRes.blocking).toEqual([]);
    expect(bRes.warnings.filter((w) => w.code === "attendee_unlinked")).toHaveLength(2);

    // Flush-left YAML sequence dashes still parse and catch frontmatter/body mismatches.
    const flushLeftMismatch = base
      .replace('  - "[[people/alice-example]]"\n  - "[[people/bob-example]]"', '- "[[people/alice-example]]"\n- "[[people/charlie-example]]"');
    const flRes = audit(flushLeftMismatch);
    expect(flRes.passed).toBe(false);
    expect(flRes.blocking.map((b) => b.code)).toContain("attendees_mismatch");

    // Deduplicated attendee keeps both alias and slug-derived name for speaker matching.
    const aliasedAndSlug = base.replace('- "[[people/alice-example]]"', '- "[[people/alice-example|AE]]"');
    expect(audit(aliasedAndSlug)).toEqual({ score: 100, passed: true, blocking: [], warnings: [] });

    // Email-only body items, commas inside parenthesized roles, quoted flow aliases with commas, and transcript headers do not false-block.
    const withEmailAndTranscriptHeader = base
      .replace("## Attendees\n- [[people/alice-example]]\n- [[people/bob-example]]", "**Attendees:** [[people/alice-example]], bob@example.com, [[people/bob-example]]")
      .replace("**Alice Example** (00:00:05):", "Attendees: Carol Example, Dan Example\n**Alice Example** (00:00:05):");
    expect(audit(withEmailAndTranscriptHeader).blocking).toEqual([]);

    const parenCommaRole = base
      .replace("## Attendees\n- [[people/alice-example]]\n- [[people/bob-example]]", "**Attendees:** Alice Example (CEO, Acme), Bob Example");
    expect(audit(parenCommaRole).blocking).toEqual([]);

    const quotedFlowComma = base
      .replace('attendees:\n  - "[[people/alice-example]]"\n  - "[[people/bob-example]]"', 'attendees: ["[[people/alice-example|Example, Alice]]", "[[people/bob-example]]"] # inline comment');
    expect(audit(quotedFlowComma)).toEqual({ score: 100, passed: true, blocking: [], warnings: [] });

    // End-to-end handoff with transcribe's toMarkdown() speaker syntax (**[0:00] Name:**).
    const linkedPage = base
      .replace(/## Transcript[\s\S]*$/, "Transcript: [[sources/meetings/2026-04-02-roadmap-transcript]]\n");
    const goodTranscribeSidecar = toMarkdown(
      [
        { start: 5, end: 12, speaker: "Alice Example", text: "Let's ship v2 on May 1." },
        { start: 18, end: 25, speaker: "Bob Example", text: "Agreed, send over the checklist by Friday." },
      ],
      { title: "Roadmap", source: "call.mp3", engine: "assemblyai", minutes: 5 },
    );
    expect(audit(linkedPage, { transcriptText: goodTranscribeSidecar.replace(/^---\n[\s\S]*?\n---\n/, "") })).toEqual({ score: 100, passed: true, blocking: [], warnings: [] });

    const strangerSidecar = toMarkdown(
      [
        { start: 5, end: 12, speaker: "Alice Example", text: "Let's ship v2 on May 1." },
        { start: 18, end: 25, speaker: "Riley Example", text: "Agreed, send over the checklist by Friday." },
      ],
      { title: "Roadmap", source: "call.mp3", engine: "assemblyai", minutes: 5 },
    );
    const strangerRes = audit(linkedPage, { transcriptText: strangerSidecar.replace(/^---\n[\s\S]*?\n---\n/, "") });
    expect(strangerRes.passed).toBe(false);
    expect(strangerRes.blocking.map((b) => b.code)).toContain("speaker_not_an_attendee");
  });
});
