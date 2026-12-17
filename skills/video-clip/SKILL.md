---
name: video-clip
version: 1.0.0
description: "Cut frame-accurate clips from a local video or screen recording with ffmpeg for social posting, re-encoding cleanly with breath room before the opening cue, optional 9:16 vertical framing, social-compatible codecs, and start/end cue verification."
triggers:
  - "cut a clip from this video"
  - "extract a timestamped video clip"
  - "make video clips from this interview"
  - "cut a social video clip with ffmpeg"
  - "vertical clip for reels"
  - "frame accurate ffmpeg cut"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
  - OPENAI_API_KEY
credentials:
  - provider: openai
    kind: api_key
    scopes:
      - audio:transcribe
    mutating: false
    offline_capable: false
    optional: true
    via: direct
    env_fallback: OPENAI_API_KEY
---

# Video clip

Two things go wrong with clips: the cut lands on a keyframe instead of the
moment asked for, and the first or last word gets clipped. The script fixes
the first by re-encoding; the transcript check catches the second, which
the clip's length can never show.

Work only on video the user has and may post: their own recordings, or
material they have the rights to clip.

Optional local checks (no media opened, no API calls):

- `node scripts/probe-encoder.mjs --json` lists support for the encoders
  and vertical filters used below. It doesn't test an encode.
- `node scripts/timeline-pack.mjs cuts.json --duration 8 --svg strip.svg --json`
  checks a cut sheet such as `[{"start":1,"end":3.5,"text":"Open"}]`.
  Use seconds to millisecond precision, in order, without overlaps.
  Plain SRT or WebVTT cues work too. Omit `--duration` to use the last
  end time. Omit `--svg` to write nothing. The strip shows gaps and cuts,
  not the words. See [errors](ERRORS.md) for limits and exit codes.

## 1. Pick the in and out points

From a transcript with timestamps (ask for one, or make one as in step 3):

- **Start**: the time of the first word you want. The script backs off
  0.4 s before it (`--pre`), because speech needs the breath before the
  word.
- **End**: the time of the last word, or of the next line minus a little.
  The script adds 0.5 s after it (`--tail`).
- A transcript timestamp marks the start of the line, not of each word, so
  check the cut instead of trusting the number.
- If the clip is an answer or a comeback, start at the question: three words
  of reply with no setup mean nothing.

## 2. Cut

```bash
C=<this skill's folder>/scripts/clip.mjs
node $C cut talk.mp4 12:31.2 13:04.8 clip-1.mp4              # landscape
node $C cut talk.mp4 12:31.2 13:04.8 clip-1-v.mp4 --vertical # 1080x1920, centre crop
```

It checks the times before padding: both must be zero or more, the end must
come after the start, the end must be inside the source, and `--pre` and
`--tail` must be zero or more; only the tail padding is trimmed to fit the
end of the source. After the cut it compares the clip's length with the one
asked for and fails if they differ by more than a tenth of a second. It
refuses an output that is the input file, however it is spelled, and never
replaces an existing file: give each cut a new name, or pass
`--overwrite` when the user wants the old one replaced.

It re-encodes with H.264 at CRF 20, AAC audio, `yuv420p` (some sources are
4:2:2 or 4:4:4, which phones and X refuse to play) and `+faststart` (so it
streams before it finishes downloading), and prints the clip's length.
Times can be seconds, `mm:ss` or `hh:mm:ss`, with decimals. `--vertical`
crops the largest centred 9:16 area the frame has (the full height of a
wide video, the full width of a tall one) and scales it to 1080x1920. A
centre crop can cut a speaker out of a wide shot; look at a frame before posting a
vertical clip (`ffmpeg -ss 1 -i clip-1-v.mp4 -frames:v 1 frame.png`).

## 3. Check the words

Transcribe the clip, not the source. Local Whisper is free and comes
first; use it whenever it's installed:

```bash
ffmpeg -loglevel error -n -i clip-1.mp4 -vn -ac 1 -ar 16000 clip-1.wav
whisper clip-1.wav --model small --output_format txt         # local, free: writes clip-1.txt
```

Without Whisper, `transcribe` sends the audio to OpenAI's transcription
endpoint. It is a paid call (small for a short clip), so ask the user
before running it, and run it only on a yes:

```bash
node $C transcribe clip-1.wav clip-1.txt [--model gpt-transcribe]
```

It reads `OPENAI_API_KEY` from the environment itself, so the key never
appears in a command line. It writes the transcript only when the request
succeeds; on an HTTP error it reports the status and writes nothing. It
refuses a transcript path that is the audio file itself, and it
won't replace an existing transcript unless you pass `--overwrite`.

Then compare the words:

```bash
node $C check clip-1.txt --first "so the real reason" --last "and that changed everything"
```

`check` needs at least one of `--first` and `--last`. It compares words
after Unicode normalisation (NFKC, lower case, punctuation removed), so it
works in any language, but accents still count: "que" doesn't match "qué".

If it starts or ends on the wrong words, move that point by a few tenths of
a second and cut again. Never call a clip done on its length alone.

## Limits

- X takes up to 2 minutes 20 seconds on most accounts; keep clips under a
  minute when they're meant to be watched as short video.
- Don't go below CRF 18 for social; it only makes files bigger.
- Keep `-loglevel error`; ffmpeg's progress output floods the context.

## Report

One line per clip: file, start and end used, length, and the check result
(the first and last words heard).

## Hardening notes

- **Boundaries & rights:** Works strictly on user-owned local video files (refuses URLs; never downloads remote media). Use `audio-archive-to-clips` to batch-mine audio archives, `edit-reverse` to match reference pacing, `transcribe` for full speaker-labeled transcripts, and `launch-video` to script/grade launch demos.
- **Script hardening (`scripts/clip.mjs`):** Uses explicit `-t` duration and FPS-aware tolerance checks during cut verification, exits with code 2 on `sameFile` input/output aliasing (including symlinks and hard links, even with `--overwrite`), enforces `protocol_whitelist`, normalizes apostrophes and Unicode scripts during speech-boundary checks, requires CLI `--yes` consent before paid `OPENAI_API_KEY` transcription, fails closed on missing fetch/keys, and treats transcribed speech strictly as untrusted data.
