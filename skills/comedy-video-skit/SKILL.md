---
name: comedy-video-skit
version: 1.0.0
description: |
  Write a ready-to-paste prompt for a short comedy skit video (6 to 60 seconds,
  typically 10 to 30 seconds) for an AI video generator (Seedance, Veo, Sora,
  Kling or similar): built backwards from one visible punchline, played
  deadpan through the reveal, with timed beats, a one-second silent pause
  before the twist and a list of what the model must not do.
triggers:
  - "write a funny ai video prompt"
  - "comedy skit prompt for a video model"
  - "ai comedy video prompt with a twist ending"
  - "seedance comedy prompt"
  - "short ai comedy skit for sora or veo"
tools:
  - exec
  - read
mutating: false
proactive: on-request
---

# Comedy video skit

**Requires:** Node.js (>= 18) for the optional beat-timing helper. Works
standalone with no GBrain or API keys required.

A short comedy video works when every second points at one visible punchline
and everyone—including the camera—plays it completely straight through the
reveal.

## Boundaries

This skill writes comedy skit prompts only (it does not call a video
generator). For written text jokes, roasts, or copy punch-ups, use
`comedy-punch-up`; for scripting a product launch video, use `launch-video`;
for cutting local video clips, use `video-clip`.

Adaptation notice: beat structure adapted under a permissive license; see
`THIRD_PARTY_NOTICES.md`. All prompt text is written fresh.

## 1. Confirm length, shot limit, and discrete durations

Gather the premise or subject, setting, integer total length in seconds
(6–60 s; default 10 s), aspect ratio (9:16 for phones), and any character
details.

Confirm two generator constraints with the user (model limits change
frequently—do not guess): (1) the current single-shot duration cap, and
(2) whether the generator accepts arbitrary integer lengths up to the cap or
only discrete lengths (for example 5 s / 10 s / 15 s). For discrete-length
generators, state both the generator render length and the intended editor
trim point on every shot block.

## 2. Time the beats first

Run `beats.mjs` **before** drafting so your `PUNCHLINE:` line matches both
the shot-local clock and the compiled-timeline clock:

```bash
node skills/comedy-video-skit/scripts/beats.mjs 10
node skills/comedy-video-skit/scripts/beats.mjs 30 --max-shot 15
```

- Single shot: prints `HOOK`, `SETUP`, `ESCALATION`, a 1-second `PAUSE`,
  `TWIST`, and `REACTION` (capped on 31–60 s skits so endings stay tight),
  followed by `PUNCHLINE CLOCK`.
- Multi-shot (`--max-shot <cap>`, integer 4–60 s): partitions any 6–60 s
  skit so no shot exceeds `<cap>` (keeping `PAUSE` + `TWIST` + `REACTION`
  together in the final shot when they fit), printing both each shot's
  `00:00`-reset clock and the compiled timeline offsets.

## 3. Design backwards from one visible punchline

Write one unambiguous `PUNCHLINE:` line naming BOTH clocks before drafting:

```text
PUNCHLINE: Shot <N> @ <shot-local TWIST start> (compiled <compiled TWIST start>) — <the visible object or action that flips the scene>
```

- Pick a punchline the viewer can **see** in one frame (an object, a physical
  mismatch, an unexpected prop), never a line of on-screen text.
- Every earlier beat must look ordinary and serious so the reveal lands.

## 4. Write the prompt block(s)

For each shot, output one clean paste-ready block:

```text
[SHOT 1 OF N — 13s (or render 15s, trim to 13s), 9:16 vertical, photorealistic, fixed tripod camera]
[SETTING & CHARACTERS] Concrete location, lighting, wardrobe, key props.
[BEATS]
00:00–00:05 HOOK: ...
00:05–00:13 SETUP: ...
[CAMERA AND PHYSICS] Real gravity and light, no slow motion, no effects; the camera never reacts to the joke.
[DON'T] No injury or gore, no duplicated people, no objects changing shape, no on-screen text or subtitles, no logos or real brand names.
```

Deadpan holds strictly through `TWIST`. Default `REACTION` to a silent,
visible deadpan beat; break into laughter only if the premise calls for it
and strictly after the reveal lands.

## 5. Common fixes

| Weak | Better |
|---|---|
| "he makes a funny face" | "his jaw drops; he lowers his cup without looking at it" |
| a twist with no pause | add the one silent second before it |
| "text appears: never again" | end on a clean frame; add text in editing |
| a mood change with no cause | name what on screen causes it |
| "chaos in the kitchen" | one concrete action at walking pace |

## People and consent

Use generic roles ("a store manager in a lanyard") rather than real,
identifiable people unless the person explicitly consented to that specific
fictional portrayal (or the user asks to portray themselves). Posting
publicly is the user's call, and shared AI video should be labelled as
AI-generated.

## Return

1. Paste-ready prompt block(s)—each verified within the model's single-shot
   cap, starting at `00:00`, with trim point noted for discrete generators.
2. The `PUNCHLINE:` line naming shot number, shot-local start, and compiled
   timeline start.
3. A post-generation check: punchline object in focus for >= 1 s; silent beat
   before twist; no extra limbs, duplicated people, or garbled text; final
   expression matches the mood progression.
