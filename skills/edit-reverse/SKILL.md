---
name: edit-reverse
version: 1.0.0
description: |
  Reverse-engineer the pacing of a reference video edit the user already has
  and optionally apply that pacing recipe to the user's own footage. Measures
  detected hard cuts, shot lengths, cuts per minute, long holds, and silences
  as numbers, observes caption style from extracted frames, writes a pacing
  recipe, and can build and verify a new cut from the user's own clips.
triggers:
  - "match the pacing of this edit"
  - "analyze the cuts and pacing in this video"
  - "make my footage cut like this reference"
  - "shot length breakdown of a reference video"
  - "edit my video clips with this reference's cuts and pacing"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
---

# Edit reverse

Pacing is measurable: how long shots last, how often it cuts, where it holds,
and where audio drops out. Measure those numbers from a local reference
video, write a recipe, and—when the user wants a new edit—cut their own
footage to match and check it against the recipe.

## Boundaries

Use this skill for reference pacing analysis and building a multi-shot cut
matched to those numbers. To cut a single clip from one video at known
timestamps, use `video-clip`; to script a product launch video, use
`launch-video`.

## Prerequisites & safety

- **Required:** Node.js (>= 18), `ffmpeg` and `ffprobe` on `PATH` (with H.264
  encoding for building cuts and `drawtext` when burning captions; pass
  `--font <file.ttf>` on builds without `fontconfig`). Works standalone with
  no GBrain required.
- **Reference video:** Must already exist on this machine. Never download
  from a URL; ask the user for the local file.
- **User footage only:** Pass `--reference reference.mp4` (repeatable) to
  `build` so the script mechanically rejects any EDL source or `--music`
  resolving to the reference file.
- **No clobbering:** Never pass `--overwrite` unless the user explicitly
  confirmed replacing an existing file or folder. Use fresh output folders
  (`ref-1`, `cut-1`, `cut-2`) on reruns; `analyze --overwrite` replaces only
  its own generated report files and numbered `frames/NNN.jpg` files without
  deleting unrelated user files (and refuses `.` or non-directories).

## 1. Measure the reference

```bash
node skills/edit-reverse/scripts/edit.mjs analyze reference.mp4 ref-1 --frames
```

This runs scene-change detection (`--threshold 0.3` by default; lower to
`0.15–0.2` for soft cuts or raise to `0.45` for high motion), persists
`threshold` in `ref-1/stats.json`, runs silence detection (skipped
automatically if the reference has no audio), and writes `ref-1/shots.tsv`,
`ref-1/silences.json`, `ref-1/stats.json`, and (with `--frames`) mid-shot
JPEGs under `ref-1/frames/`.

## 2. Write the pacing recipe (`recipe.md`)

Combine the numbers from `ref-1/stats.json` with visual inspection of
`ref-1/frames/*.jpg`:

- **Tempo:** cuts per minute, median shot length, and median by third
  (opening / middle / close).
- **Holds & structure:** where `long_holds` land (`at_share`) and what is on
  screen in those frames.
- **Captions & framing:** position, line length, colour/border style observed
  from extracted frames.
- **Optional speech timing:** skip if not needed, or run local Whisper
  (`whisper reference.mp4 --model small --output_format srt`) to see whether
  cuts follow sentences. Do **not** upload reference footage to a cloud
  transcription service unless the user confirms both upload rights and paid
  transfer first—and always pass BOTH `--out` and `--segments` so transcript
  text stays in local files rather than session logs:
  ```bash
  node skills/transcribe/scripts/transcribe.mjs reference.mp4 --out ref-1.transcript.md --segments ref-1.segments.json
  node skills/transcribe/scripts/transcribe.mjs reference.mp4 --out ref-1.transcript.md --segments ref-1.segments.json --yes
  ```
- **Sound:** music/audio drop timestamps and durations from `ref-1/silences.json`.

**Analyze-only stopping point:** If the user only asked to analyze a
reference video or produce a shot breakdown/recipe, stop here and report
`ref-1/stats.json`, `ref-1/silences.json` highlights, and `recipe.md`.

## 3. Build from the user's footage (when requested)

Write an edit list (`edit.tsv`), one shot per line, tab-separated:
`source<TAB>in seconds<TAB>out seconds<TAB>optional caption` (finite
non-negative start, end > start, shot length >= `0.05` s).

```bash
node skills/edit-reverse/scripts/edit.mjs build edit.tsv cut-1.mp4 --reference reference.mp4 --size 1080x1920 --music my-bed.mp3
node skills/edit-reverse/scripts/edit.mjs analyze cut-1.mp4 cut-1 --threshold 0.3
node skills/edit-reverse/scripts/edit.mjs compare ref-1/stats.json cut-1/stats.json
```

Match `--threshold` on `cut-1` to the `threshold` recorded in
`ref-1/stats.json` so `compare` measures on the same cut-detection scale.

Optional `build` flags:
- `--reference <file>` (repeatable): rejects any EDL source or `--music`
  matching the reference video.
- `--size <WxH>`: positive even integers; default is `1920x1080` (pass
  `--size 1080x1920` for vertical 9:16).
- `--music <file>`: mixes a local audio bed at 25% volume with a 1-second
  fade-out.
- `--font <file.ttf>`: explicit TrueType/OpenType font file for burned-in
  captions on builds without `fontconfig`.
- `--overwrite`: only with explicit user confirmation (encodes to a sibling
  temp file and publishes atomically).

`compare` validates finite non-negative metrics in both `stats.json` files
and checks cuts per minute, median shot, and median per third within
`--tolerance` (default `0.15`, i.e. 15%). If `compare` exits `1`, adjust
shots in `edit.tsv`, rebuild as `cut-2.mp4`, re-analyze into `cut-2`, and
re-compare. Watch the finished cut—matching numbers alone do not guarantee a
good edit.

Exit codes: `0` clean/within tolerance; `1` processing error or `compare` out
of tolerance; `2` usage error, unknown option, bad EDL, or invalid stats JSON.

## Report

- **Analyze-only:** key numbers from `ref-1/stats.json`, `ref-1/silences.json`
  summary, and `recipe.md`.
- **Analyze + build:** the above plus the output cut path and `compare`
  pass/fail breakdown.
