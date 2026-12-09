---
name: transcribe
version: 1.0.0
description: |
  Transcribe an audio or video file the user has (a call, an interview, a
  lecture, a podcast episode they saved) into timestamped Markdown with
  speaker labels. AssemblyAI by default, Deepgram or Groq Whisper as options.
  Checks the length first, caps each run, and uploads nothing until the user
  agrees to send that file to that service. Never downloads anyone's media.
triggers:
  - "transcribe this recording"
  - "transcribe the audio"
  - "speaker labels"
  - "who said what in this recording"
  - "diarize"
  - "turn this interview into text"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - ASSEMBLYAI_API_KEY
  - DEEPGRAM_API_KEY
  - GROQ_API_KEY
credentials:
  - provider: assemblyai
    kind: api_key
    scopes:
      - audio:transcribe
    mutating: false
    offline_capable: true
    via: direct
    any_of_group: transcription
    env_fallback: ASSEMBLYAI_API_KEY
  - provider: deepgram
    kind: api_key
    scopes:
      - audio:transcribe
    mutating: false
    offline_capable: true
    via: direct
    any_of_group: transcription
    env_fallback: DEEPGRAM_API_KEY
  - provider: groq
    kind: api_key
    scopes:
      - audio:transcribe
    mutating: false
    offline_capable: true
    via: direct
    any_of_group: transcription
    env_fallback: GROQ_API_KEY
---

# Transcribe a recording

Turn a recording the user already has into text they can search, quote and
file. For a quick voice note to file as-is, `voice-note-ingest` already does
the whole job; use this skill for longer recordings, several speakers, or
when the user wants the transcript itself.

## Before anything is uploaded

Transcription sends the recording to an outside service. Two checks come
first, every time:

1. **Is it theirs to send?** The user's own calls, meetings they were in and
   media they saved are fine. Ask before uploading anything private (a
   medical, legal or money conversation, a private one-to-one, anything marked
   private) and say which service it would go to. If the user says no, stop.
2. **Is it a file?** The script takes a file on this computer. It does not
   take links and does not download from YouTube, social sites or anywhere
   else; if the user has only a link, ask them for the file.

## Run it

```bash
node skills/transcribe/scripts/transcribe.mjs interview.m4a --speakers 2
node skills/transcribe/scripts/transcribe.mjs interview.m4a --speakers 2 --yes --title "Interview with the supplier" --out transcripts/supplier-interview.md
```

The first run uploads nothing. It reads the length with `ffprobe` and prints
the plan (service, minutes, file) with exit 4. Show the plan to the user, and
rerun with `--yes` once they agree. A paid call is never retried.

| Option | Meaning |
|---|---|
| `--engine` | `assemblyai` (default: speaker labels, long files), `deepgram` (speaker labels, good for two-person calls), `groq` (Whisper; cleanest single-speaker text, no speaker labels) |
| `--speakers N` | how many people talk; the single biggest help for correct labels |
| `--title`, `--out` | page title and output file (otherwise Markdown goes to standard output) |
| `--segments` | also save every segment with its start and end time as JSON, for `audio-archive-to-clips` |
| `--language` | language code such as `en` or `es`; otherwise detected |
| `--max-minutes` | refuse longer recordings (default 180); raise only when the user agrees |

Files that aren't compact audio, or are over 24 MB, are converted to mono
16 kHz MP3 with `ffmpeg` first, in a temporary folder that is removed after.

Exit codes: 0 done; 3 done with a warning to read; 4 waiting for the user's
yes; 1 failed; 2 usage.

## Check the speaker labels

The output looks like:

```markdown
**[0:00] Speaker A:** Thanks for making the time.

**[0:04] Speaker B:** Happy to. Where do you want to start?
```

Before quoting anyone:

- If the run warns that it found fewer speakers than expected, the labels are
  merged. Don't attribute quotes from it; rerun with the right `--speakers`,
  or say the attribution is uncertain.
- Map "Speaker A" to a name only from evidence in the recording: someone
  introduces themself, the host is the one asking the questions, a name is
  said in reply. Write the mapping at the top of the page and say how you
  know. If you can't tell, leave the letters.
- Names of people and places are where speech recognition fails most. Check
  proper nouns against what the user knows, and run `phonetic-name-guard`
  before making a page for anyone named only in the transcript.

## After transcription

Keep the full timestamped transcript as a local file by default — `--yes`
approved sending the audio to the transcription service, not filing the
transcript into a knowledge base or triggering downstream extraction. Never
write the raw transcript out of the local folder unless the user explicitly
asks to file it.

- **Meeting transcripts:** if the user asks to file a meeting transcript, hand
  the local file to `meeting-ingestion` — it obtains save consent, redacts
  spoken credentials and PII before retention, stores the raw transcript
  sidecar as canonical `type: source`, `subtype: transcript` with
  `facts_backstop: false` at `sources/meetings/YYYY-MM-DD-<slug>-transcript`,
  and builds the synthesized meeting page as `type: meeting` with `attendees:`
  YAML wikilinks (`- "[[people/alice-example]]"`) and link-only
  `## Attendees` bullets (`- [[people/alice-example]]`) or an inline
  `**Attendees:** [[people/alice-example]], [[people/bob-example]]` line.
- **Podcasts, talks, lectures, and public interviews:** hand the transcript to
  `media-enrichment` (`type: media`) for a page worth reading.

## Hardening notes

- **Boundaries & upload consent:** For standalone local audio/video transcription (`.mp3`, `.m4a`, `.wav`, `.mp4`, `.mov`) with timestamps and speaker diarization (AssemblyAI default, Deepgram, or Groq Whisper). Use `voice-note-ingest` to capture quick voice memos straight into GBrain, `video-clip` to cut clips, and `audio-archive-to-clips` to mine archive folders. Always show the dry-run duration/cost/provider host plan and ask before uploading sensitive or private recordings (refuses remote URLs).
- **Script hardening (`scripts/transcribe.mjs`):** Runs `sameFile` aliasing checks BEFORE `--resume` so output can never clobber the source file, uses `ffprobe` visual-stream detection to strip video/cover streams prior to upload, normalizes input paths via `resolve(file)`, writes transcript outputs with `0600` permissions, requires `--overwrite` before replacing existing files, and enforces `protocol_whitelist`.
