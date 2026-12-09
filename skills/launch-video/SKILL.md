---
name: launch-video
version: 1.0.0
description: |
  Write or grade a short product launch video. Make mode turns a product
  into a script and shot list that opens on the result, shows the product
  working and ends on one ask. Grade mode scores a script, or a finished
  video's transcript and frames, against a ten-point checklist on two models
  from different labs, takes the lower score, and fails any video whose
  first three seconds or proof don't hold up.
triggers:
  - "write a launch video script"
  - "grade my launch video"
  - "is my launch video good"
  - "shot list for a product launch video"
  - "feedback on this demo video"
  - "make a launch video for x"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - ANTHROPIC_API_KEY
  - OPENAI_API_KEY
  - GEMINI_API_KEY
  - XAI_API_KEY
  - GSKILLS_MODELS_FILE
credentials:
  - provider: anthropic
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    any_of_min: 2
    env_fallback: ANTHROPIC_API_KEY
  - provider: openai
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    any_of_min: 2
    env_fallback: OPENAI_API_KEY
  - provider: google_gemini
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    any_of_min: 2
    env_fallback: GEMINI_API_KEY
  - provider: xai
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    any_of_min: 2
    env_fallback: XAI_API_KEY
---

# Launch video

Most launch videos lose people in the first three seconds, on a logo or an
introduction. The rule under everything here: open on the result, show the
product doing it for real, and cut every shot that doesn't make the viewer
want the next one.

## The checklist

1. **Hook**: the payoff is on screen within three seconds, shown rather than
   said. No logo, name or "hi, I'm".
2. **Shown**: the product is seen working, not narrated over slides.
3. **Change**: it says what changes for the viewer, not what the product has.
4. **Earned**: every shot pulls you to the next; nothing could be cut.
5. **Curious**: it leaves people wanting more instead of covering every
   feature.
6. **Order**: hook, the problem, the product, proof, the ask.
7. **Proof**: something real (a live demo, a real user, the maker on
   camera), not only polish.
8. **Want**: the aim is "I want to try this", not "nice editing".
9. **Ask**: one specific ask at the end, earned by what came before.
10. **Turn**: one change of pace or tone that re-grabs attention.

Hook and proof are floors: a video that fails either one fails, whatever
the rest scores. This is a strong habit from watching what works, not a law,
and a good video still needs somewhere to be seen.

## Make mode

Ask for: what the product does in one line, the single biggest result it
gives someone, one real proof (a screen recording, a user, the maker), who
it's for and where it will be posted.

1. **Three hooks**: for each, the literal opening frame, 0:00 to 0:03, as a
   picture ("a messy spreadsheet becomes a clean dashboard"), not a slogan.
2. **The spine**: one or two beats each for hook, problem, product, proof,
   ask, with seconds per beat; 20 to 45 seconds in total for X.
3. **Shot list**: per beat, what's on screen, the text overlay, and what
   makes the viewer want the next shot. Mark the proof beat (it must be
   real) and where the change of pace goes, about a third of the way in.
4. **The close**: one specific ask.
5. **Self-check** against the checklist and flag any point you'd score
   under 7.

If the user has a positioning line already (the launch-positioning-coach
skill writes one), build the video on it.

## Grade mode

For a script or storyboard, save it to a file. For a finished video, build
the evidence first, because the models judge what you give them:

```bash
F=$(mktemp -d)                                                                       # a fresh folder, so no old frames go along
ffmpeg -loglevel error -i launch.mp4 -t 3 -vf "fps=1,scale='if(gt(iw,ih),min(1280,iw),-2)':'if(gt(iw,ih),-2,min(1280,ih))'" -q:v 3 $F/a_%02d.jpg    # the first 3 seconds
ffmpeg -loglevel error -i launch.mp4 -ss 3 -vf "fps=1/5,scale='if(gt(iw,ih),min(1280,iw),-2)':'if(gt(iw,ih),-2,min(1280,ih))'" -q:v 3 $F/b_%02d.jpg # then one frame every 5 s
```

Then write `evidence.md`: the transcript with timestamps (the video-clip
skill shows how to transcribe), every on-screen text line with its time,
and one line per shot. Up to 8 frames go to the models as images: all of
the first three seconds, then the rest spread evenly to the last frame, so
the opening, the demo and the closing ask are all seen. The commands above
scale each frame so its longer side is at most 1280 pixels. A frame over
3.5 MB, or frames adding up to more than 13 MB, are refused before any
call, because some providers reject images or requests that large.

```bash
G=<this skill's folder>/scripts/grade.mjs
node $G --evidence evidence.md [--frames $F]                         # preview: the exact prompt, the two models, what is sent and an approval code; no cost
node $G --evidence evidence.md [--frames $F] --run --approve <code>  # two paid calls, after the user says yes to that preview
```

The preview names the two providers, the frame files and how much text goes
to them. Before `--run`, show the user that list, take out anything they
don't want sent (customer names, unreleased numbers, private screens), and
get a yes. The run needs the preview's approval code and refuses if the
prompt, the models or any frame changed since that preview, so nothing the
user didn't see is sent. It makes exactly two calls, with no automatic retry, so a
timeout is reported rather than paid for twice.

It picks two models from different labs in the roster
(`config/models.json`) that have keys set (it refuses a roster with a role
named the same as one of those models, since the call would go elsewhere), asks each to score all ten
points with quoted evidence, then keeps the lower score per point and flags
points where they differ by 3 or more. A point with no evidence scores 0,
whatever score the model gave, and each point's evidence is kept in the
result. A reply with a score that isn't a number from 0 to 10 is thrown out,
and with fewer than two usable replies there is no verdict.
The verdict is FAIL if hook or proof is under 6, PASS at an average of 7 or
more, REWORK otherwise. Watch for the gap between words and picture: a voice
that claims "saves twelve hours" over footage that never shows it is the
commonest weak spot.

## Report

```
Verdict: PASS | REWORK | FAIL (average <n>; floors: <hook n, proof n>)
Models: <two ids>
Weakest points: <rule: score, evidence>
Words vs picture: <mismatches>
Disagreements: <rules the two models split on>
The one fix: <most useful change>
```

## Hardening notes

- **Boundaries & prerequisites:** Owns scripting or grading a single short product launch/demo video (Make mode needs no API keys; Grade mode needs Node.js 20+ and two distinct model-lab API keys). Use `hackathon-eval` for multi-team hackathon judging, `comedy-video-skit` for comedy skits, and `video-clip` for cutting existing recordings.
- **Script hardening (`scripts/grade.mjs`):** Preserves deterministic ordered frame labels, fails explicitly with a clear error when two selected models come from the same lab, guards against broken symlinks and unsafe paths before reading media/transcripts, requires `--overwrite` before replacing existing outputs, and asks before making paid model calls.
