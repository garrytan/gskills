---
name: launch-video
version: 1.0.0
description: |
  Write or grade a single short product launch video. Make mode turns a product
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
  - "feedback on my product demo video"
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

Use this skill for writing or critiquing a single product launch or demo video.
For judging a batch of hackathon teams, use `hackathon-eval`; for short comedy
skits, use `comedy-video-skit`; for cutting clips from a longer recording, use
`video-clip`.

## Prerequisites

- **Make mode:** none (pure writing and structure).
- **Grade mode:** **Node.js 20+**, run from an installed checkout that includes
  `lib/models.mjs` and `config/models.json` (or `GSKILLS_MODELS_FILE`), plus
  API keys for **two different model labs** (`ANTHROPIC_API_KEY`,
  `OPENAI_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY`).
- **Finished video grading:** **ffmpeg** on `PATH` to extract frames (plus
  local transcription or the `transcribe` skill if you do not already have a
  timestamped transcript).

## The checklist

1. **Hook**: the payoff is on screen within three seconds, shown rather than said. No logo, name or "hi, I'm".
2. **Shown**: the product is seen working, not narrated over slides.
3. **Change**: it says what changes for the viewer, not what the product has.
4. **Earned**: every shot pulls you to the next; nothing could be cut.
5. **Curious**: it leaves people wanting more instead of covering every feature.
6. **Order**: hook, the problem, the product, proof, the ask.
7. **Proof**: something real (a live demo, a real user, the maker on camera), not only polish.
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

1. **Three hooks**: for each, the literal opening frame, 0:00 to 0:03, as a picture ("a messy spreadsheet becomes a clean dashboard"), not a slogan.
2. **The spine**: one or two beats each for hook, problem, product, proof, ask, with seconds per beat; 20 to 45 seconds in total for X.
3. **Shot list**: per beat, what's on screen, the text overlay, and what makes the viewer want the next shot. Mark the proof beat (it must be real) and where the change of pace goes, about a third of the way in.
4. **The close**: one specific ask.
5. **Self-check** against the checklist and flag any point you'd score under 7.

If the user already has a positioning line (for example from
`launch-positioning-coach`), build the video on it.

## Grade mode

For a script or storyboard, save it to a file (under 20,000 characters). For a
finished video, build the local evidence first so the models grade what is
actually on screen:

1. **Extract frames into a fresh folder** (`a_*` for the opening 3 seconds,
   `b_*` for the rest; `grade.mjs` keeps all `a_*` frames first and spreads
   the remaining slots across `b_*` up to 8 frames total):

```bash
F=$(mktemp -d)
ffmpeg -loglevel error -i launch.mp4 -t 3 -vf "fps=1,scale='if(gt(iw,ih),min(1280,iw),-2)':'if(gt(iw,ih),-2,min(1280,ih))'" -q:v 3 "$F/a_%02d.jpg"
ffmpeg -loglevel error -i launch.mp4 -ss 3 -vf "fps=1/5,scale='if(gt(iw,ih),min(1280,iw),-2)':'if(gt(iw,ih),-2,min(1280,ih))'" -q:v 3 "$F/b_%02d.jpg"
```

   Each frame must be <= 3.5 MB and the selected frames together <= 13 MB, or
   `grade.mjs` refuses before any API call.

2. **Prepare `evidence.md`** containing:
   - the timestamped transcript (use local transcription if available, or run
     `node <repo>/skills/transcribe/scripts/transcribe.mjs launch.mp4 --out "$F/transcript.md"` —
     previewing first and getting separate user approval before any paid cloud
     audio upload so private scripts stay in local files);
   - every on-screen text line with its timestamp;
   - one brief line per shot describing what is shown.

3. **Preview first (free), get user approval, then run:**

```bash
G=<this skill's folder>/scripts/grade.mjs
node "$G" --evidence evidence.md [--frames "$F"] [--models id1,id2]                         # free preview + approval code
node "$G" --evidence evidence.md [--frames "$F"] [--models id1,id2] --run --approve <code>  # two paid calls after approval
```

`--models` optionally overrides the default pair with two comma-separated model IDs from two different labs in `config/models.json`.
The preview prints JSON naming the two providers, model IDs, frame file paths,
text character count, full prompt and a 12-character `approval` code (exit 0
on success, exit 2 on bad CLI arguments/unknown flags, exit 1 on runtime error).
Frame symlinks escaping `--frames` are rejected. Before running `--run`, show the user that
preview, remove any confidential details they do not want uploaded (customer
names, unreleased metrics, private screens), and get an explicit yes.

`--run` requires that exact `approval` code and refuses if the prompt,
models or any frame bytes changed since the preview. It neutralizes delimiter
markers inside untrusted evidence, makes exactly two paid calls (one per lab,
no automatic retries), and prints JSON.

Scoring rules enforced by `grade.mjs`:
- Keeps the **lower** of the two scores on each rule and flags splits >= 3.
- Any rule with no quoted evidence (or `"no evidence"`) scores `0`.
- A reply missing valid JSON, omitting any of the 10 checklist rules, or giving an out-of-range score is rejected and
  reported under `failed`; fewer than two usable replies returns `ok: false`.
- Verdict: `FAIL` if `hook` or `proof` is under 6, `PASS` if average >= 7,
  otherwise `REWORK`. Watch closely for word-vs-picture gaps (voice claims
  something the footage never shows).

## Report

```
Verdict: PASS | REWORK | FAIL (average <n>; floors: <hook n, proof n>)
Models: <two ids>
Weakest points: <rule: score, evidence>
Words vs picture: <mismatches>
Disagreements: <rules the two models split on>
The one fix: <most useful change>
```
