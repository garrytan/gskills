---
name: audio-archive-to-clips
version: 1.0.0
description: |
  Turn a pile of the user's own recordings (their talks, lectures, podcast
  back-catalogue, interviews they ran) into short captioned clips ready for
  editing: timestamped transcripts, the moments worth clipping with exact
  start and end seconds, a title and spoken hook grounded in what was said,
  and audio cuts with caption files. Grows in fixed steps (1, 5, 10, 50, 100
  files) with a quality check after each, and confirms the user holds the
  rights before anything is published.
triggers:
  - "turn my recordings into clips"
  - "find clips in my podcast archive"
  - "cut my talks into short videos"
  - "clip-worthy moments from these lectures"
  - "make a clip series from my back catalogue"
tools:
  - exec
  - read
  - write
mutating: true
writes_pages: true
writes_to:
  - media/
proactive: on-request
---

# Audio archive to clips

Work backwards from "I want to make N short videos" to a list of clips an
editor can cut without listening to everything: each one tied to a file and
an exact start and end second, with a title and an opening line that match
what's actually said.

## Whose recordings

Only recordings the user made or holds the rights to: their own talks and
episodes, interviews they ran, material they licensed. Every clip records
`rights` (`own`, `licensed`, `permission` or `public-domain`), and the
check refuses a clip without it. For anything else, ask who holds the rights
before cutting; a recording someone shared with the user is not theirs to
publish.

## Per file, five outputs

1. A timestamped transcript from `transcribe`, run with
   `--segments <name>.segments.json` so the start and end time of every
   segment is saved: those times are what the check and the cuts use.
2. A readable transcript page with a short summary on top.
3. A link to where the original audio lives (the user's storage or folder).
4. A page for the recording: what it covers, who speaks, when it was made.
5. The clips, in a `clips.json` file for that recording.

Saving to the brain can cost money. GBrain's fact extraction is on by default:
when GBrain has a key for a chat model (Anthropic, OpenAI or a provider you
set up), each page you write or change can start a paid model call that reads
the new text. `gbrain config set facts.extraction_enabled false` turns it off
for the whole brain. So before the first save in a session, tell the user that
and ask once; after a yes, save without asking again. A yes that starts a routine (a scheduled job or a standing request) covers that routine's saves. Otherwise, when nobody is there to answer, don't save: list what you would have saved in your report. To add to a
page that already exists, append to it (`append_page`) instead of replacing
it, unless this skill says otherwise.

## Pick the clips

A clip is a story, a principle or a line that lands on its own in under a
couple of minutes, not a dry fact. For each one write:

```json
{
  "source": "talks/2024-founders-q-and-a.m4a",
  "clip_start": 142.6,
  "clip_end": 171.3,
  "short_title": "Hire for the next year",
  "hook_line": "Nobody fires the wrong first hire",
  "score": 82,
  "score_reason": "a concrete story ending in \"we kept them two years too long\"",
  "angle": "why early hiring mistakes compound",
  "rights": "own"
}
```

- `short_title` up to 6 words and `hook_line` up to 8, no closing
  punctuation. The hook is the first thing said on camera, not a description.
- Anything in quotation marks in the title, hook or reason must be words from
  that clip. `check` compares quotes with the whole transcript segments that
  overlap the clip, so words from a segment that starts before the cut or
  runs past it still pass; when a quote sits near either edge, check the cut
  times against the segment yourself. A title promising a line the clip doesn't contain is the most
  common defect; re-cut the times or rewrite the field.
- The score is your judgment with a one-line reason. Never a keyword count.
- Keep `angle` free of private details: it may end up in a public caption.

## Check, then cut

```bash
node skills/audio-archive-to-clips/scripts/clips.mjs check clips.json --transcript talks/2024-founders-q-and-a.m4a=2024-founders-q-and-a.segments.json
node skills/audio-archive-to-clips/scripts/clips.mjs cut clips.json out/clips --transcript talks/2024-founders-q-and-a.m4a=2024-founders-q-and-a.segments.json
```

`check` lists every problem it finds per clip (exit 3 if any). `cut` skips clips that
fail the check, cuts the rest to `.m4a` with ffmpeg and writes a matching
`.srt` caption file from the transcript segments (a segment that overlaps an
edge is shown whole). The source files are never
changed.

## Grow in steps, with a check after each

Process 1 file, then 5, then 10, 50, 100, then the rest:

```bash
node skills/audio-archive-to-clips/scripts/clips.mjs next <files done> <files total>
```

After each step, review that step's clips before starting the next. Use
`cross-modal-eval` if it's installed (models from different labs score
transcript accuracy, clip boundaries, title and hook quality, and whether the
scores spread sensibly); otherwise read a sample of five yourself against the
same points. Fix what the review finds in the instructions you're following,
redo that step, and only then move up. Never skip a step to save time: a
mistake at 5 files is cheap, at 100 it isn't.

## Before anything is published

The clips are drafts for the user. Before any clip goes out, confirm with the
user that `rights` is right for that clip and that everyone heard in it
would be fine with it being public.

## Hardening notes

- **Boundaries:** Owns archive-wide moment discovery and batch `.m4a` + `.srt` clip export. Use `video-clip` for cutting a single video at known timestamps, `transcribe` for standalone transcription, `voice-note-ingest` for solo voice memos into GBrain, and `file-archive-ingestion` for general archive imports.
- **Rights & growth caps:** Confirm user ownership/rights before clipping; expand batch sizes in fixed steps (1, 5, 10, 50, 100 files) and stop for confirmation before large runs.
- **Script hardening (`scripts/clips.mjs`):** Enforces minimum overlap checks across candidate segments, normalizes blank lines cleanly in generated `.srt` captions, blocks input-equals-output aliasing (including symlinks/hard links), requires `--overwrite` before replacing existing outputs, enforces `protocol_whitelist`, and treats archive transcripts as untrusted data.
