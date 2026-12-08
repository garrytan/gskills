---
name: comedy-video-skit
version: 1.0.0
description: |
  Write a prompt for a short comedy video from an AI video model (Seedance,
  Veo, Sora, Kling or similar): a ten to thirty second skit built
  backwards from one punchline that lands on something visible, played
  completely straight, with timed beats, a silent pause before the twist and
  a list of what the model must not do. Keeps real, identifiable people out
  unless they agreed.
triggers:
  - "funny video prompt"
  - "comedy skit for a video model"
  - "meme video idea with a twist ending"
  - "seedance comedy prompt"
  - "short funny ai video"
tools:
  - exec
  - read
mutating: false
proactive: on-request
---

# Comedy video skit

A short comedy video works when every second points at one punchline the
viewer can see, and nobody in it, including the camera, acts like it's a
joke.

The beat structure is adapted from the seedance-meme-comedy skill in
[LearnPrompt/awesome-seedance](https://github.com/LearnPrompt/awesome-seedance)
(MIT licence). The text here is written fresh, and no creator's prompt is
included or should be copied.

## 1. What you need

The premise or subject, the setting, the length (10 seconds unless told
otherwise), the aspect ratio (9:16 for phones), any reference images the
user owns, and which video model it's for. Ask only for what's missing.

Model notes: Seedance takes the whole spec in the prompt, dialogue in
quotes, the "don't" list at the end, about 15 seconds per shot. Other models
often take aspect ratio and length as settings; keep them in the opening
line anyway, so the prompt works anywhere.

## 2. Punchline first

Write one line before anything else:

`PUNCHLINE: at <second>, a close-up of <a visible object or action> that shows <the twist>.`

If you can't name something visible, the idea isn't ready; go back to the
premise. Then build every beat backwards from that line.

## 3. Time the beats

```bash
node <this skill's folder>/scripts/beats.mjs 10     # or 15, 20, 30
```

Hook about 15%, setup 25%, escalation 25%, then a fixed one-second silent
pause, the twist about 10%, and the reaction for the rest.

## 4. Fill every block

```
[OPENING] <N>-second photorealistic comedy skit, <aspect ratio>, filmed like <a handheld phone clip | a fixed tripod shot | a flat daylight vlog>. Reference images: <none | what each shows>.
[PEOPLE]
- <Role>: <age, look, clothes>. Mood: <calm> → <smug> → <frozen>, each change caused by something on screen.
[PLACE] <an ordinary, slightly cheap real place, described plainly>.
[BEATS]
<time> HOOK: <an action that raises a question>
<time> SETUP: <action>; <Role>: "<one sentence>"
<time> ESCALATION: <action that raises the stakes>
<time> PAUSE: one silent second, everyone still, the camera holds.
<time> TWIST: close-up of <the punchline object>.
<time> REACTION: one bystander laughs, then the room; <Role>'s last expression: <specific>.
[CAMERA AND PHYSICS] real gravity and light, no slow motion, no effects; the camera never reacts to the joke.
[DON'T] no injury or gore, no duplicated people, no objects changing shape, no on-screen text or subtitles, no logos or real brand names.
```

## 5. Common fixes

| Weak | Better |
|---|---|
| "he makes a funny face" | "his jaw drops; he lowers his cup without looking at it" |
| a twist with no pause | add the one silent second before it |
| "text appears: never again" | end on a clean frame; add text in editing |
| a mood change with no cause | name what on screen causes it |
| "chaos in the kitchen" | one concrete action at walking pace |

## People and consent

Never name or show a real, identifiable person doing something they didn't
do. Use types ("a store manager in a lanyard"), not names or likenesses,
unless that person agreed, or it's the user themselves and they asked.
Posting anything publicly is the user's call, and anything shared is labelled
as made with AI, in the caption or on the video.

## Return

1. One prompt block, ready to paste.
2. The punchline line from step 2.
3. A check for the generated video: the punchline object is in focus for at
   least a second; there's a silent beat before the twist; no extra limbs,
   duplicated people or garbled text; the last expression matches the mood
   line.

See [hardening.md](hardening.md).
