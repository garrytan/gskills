---
name: edit-reverse
version: 1.0.0
description: |
  Learn the pacing of a video edit the user likes and use it on their own
  footage. Measures a reference video file the user has (every cut, shot
  lengths, cuts per minute, where it speeds up and where it holds, silences
  and caption timing) as numbers, writes those down as a recipe, then
  builds a new video cut from the user's own clips and checks it against
  the recipe. Takes technique only; nothing from the reference ends up in
  the new video.
triggers:
  - "match the pacing of this edit"
  - "analyze the cuts in this video"
  - "make my footage cut like this reference"
  - "shot length breakdown of a video"
  - "edit my video clips with this reference's cuts and pacing"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
---

# Edit reverse

Pacing is measurable: how long shots last, how often it cuts, where it
slows down for a moment that matters, where the sound drops out. Measure
that from a reference, then cut the user's own footage to the same numbers.
The recipe is what carries over; the reference's pictures, words, music and
captions never do.

## What it works on

- **The reference** is a video file the user already has on this machine.
  This skill doesn't download anything; if they only have a link, they
  provide the file.
- **The new cut** uses only footage, music and text the user owns or has a
  licence for. Never put a frame, sound or line from the reference into it.
- Don't make a video that shows a real person doing or saying something
  they didn't.

## 1. Measure the reference

```bash
E=<this skill's folder>/scripts/edit.mjs
node $E analyze reference.mp4 ref [--threshold 0.3] [--frames]
```

It finds hard cuts with ffmpeg's scene score and quiet stretches with
`silencedetect`, creates the folder `ref` and writes `ref/shots.tsv`
(every shot's start, end and length), `ref/stats.json` (shot count, cuts
per minute, mean and median shot, median per third of the video, long holds
at twice the median or more, a length histogram, the number of silences, or
`null` when the video has no audio) and, with `--frames`, one small frame
per shot to look at. If `ref` already exists it stops; pick a new folder,
or pass `--overwrite` to write into it. If ffprobe or any ffmpeg step
fails it prints the error and exits non-zero rather than writing partial
numbers.

Threshold 0.3 suits ordinary footage. Use 0.2 for dark or low-contrast
video, and 0.4 when handheld movement creates false cuts. Dissolves read as
a run of very short shots; count them as one transition.

## 2. Write the recipe

Look at the frames and, if there's speech, a transcript (the video-clip
skill shows how). Write `recipe.md` as numbers and patterns only:

- **Shape**: how long before the first cut, where the turn comes (as a share
  of the running time), how it ends.
- **Rhythm**: median shot per third; where it speeds up; where the long
  holds sit and how long they are.
- **Cut logic**: on a word, on a beat, on a look, on movement; whether the
  sound leads or trails the picture.
- **Captions**: words per card, seconds on screen, position, when they
  appear relative to the cut.
- **Sound**: where the music drops out and for how long.

## 3. Build from the user's footage

Write an edit list, one shot per line, tab-separated:
`source<TAB>in seconds<TAB>out seconds<TAB>optional caption`. Fill the
recipe's slots first, then choose moments from the user's clips that fit
each slot, then trim each one to the recipe's lengths.

```bash
node $E build edit.tsv cut-1.mp4 [--size 1080x1920] [--music my-bed.mp3]
node $E analyze cut-1.mp4 cut-1
node $E compare ref/stats.json cut-1/stats.json
```

The build takes files on this machine only, refuses an empty edit list and
an output that is one of its clips or the music, and checks every shot
against its clip's length, stopping on a shot that runs past the end rather
than holding a frozen frame. It makes
hard cuts, fills the frame by scaling and cropping and burns in captions
near the bottom, exactly as written (a `%` stays a `%`). Each clip keeps its own sound, trimmed
or padded to the exact length of its picture; a clip with no audio stream
gets silence of the same length. With `--music`, the track is laid under
that sound as a separate bed at a quarter of its volume and fades out over
the last second. It won't replace an existing file: give each round a new
name (`cut-2.mp4`, `cut-2`) or pass `--overwrite`.
`compare` checks cuts per minute, the median shot and the median per third
against the reference within 15%; adjust the edit list until they match.
Then watch it: numbers that match don't make a good cut on their own.

## Report

The reference's key numbers, the recipe in a few lines, the new cut's file,
and the compare result.

See [hardening.md](hardening.md).
