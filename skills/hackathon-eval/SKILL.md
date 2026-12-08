---
name: hackathon-eval
version: 1.0.0
description: |
  Judge a multi-team hackathon from submitted repositories and local demo videos,
  fairly and on the record. Each team's repository is read at the commit the
  organiser accepted, a fixed rule picks the files, and judges see blinded
  packets with every name and link removed from the text. Two models from
  different labs score technical, design and usefulness on an anchored 1-5
  rubric, citing a file line, frame or transcript timestamp for every score.
  Splits go to a third model or a person, and the ranking refuses to publish
  while any check fails.
triggers:
  - "judge a hackathon"
  - "score the hackathon submissions"
  - "rank the hackathon teams"
  - "evaluate hackathon demo submissions"
  - "hackathon judging"
  - "blind-judge hackathon repos"
tools:
  - exec
  - read
  - write
mutating: true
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

# Hackathon eval

The goal is a ranking that holds up when a team asks "why did we place here?" Every team gets the same
evidence depth, the same rubric, the same two judges and one pinned commit. Evidence comes first and is
built by rules, not by a model. Judging comes second, on blinded packets. Publishing comes last, and only
when every check passes.

Use this skill for multi-team hackathon judging from repos and local demo videos. For feedback on a single
product demo or launch video, use `launch-video`. For non-hackathon grading rubrics (such as hiring or essays),
do not load this skill.

## Prerequisites

- **Node.js 20.11+** and **Git 2.37+** on `PATH` (DNS pinning via `http.curloptResolve` requires Git 2.37+), run from an installed checkout that includes `lib/models.mjs`
  and `config/models.json` (or set `GSKILLS_MODELS_FILE`).
- **ffmpeg** and **ffprobe** when submissions include local demo videos.
- **API keys for two different model labs** (from `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`,
  `XAI_API_KEY`) for step 4 judging; a third lab's key is optional for model adjudication.
- **Read the rubric first:** [references/rubric.md](references/rubric.md) is sent to the judges word for word.

Three scripts do the work. Normal runs (exit 0, 1 or 3) print JSON to stdout; exit 4 (invalid input file or
missing CLI flag) prints a plain-text message naming the line and field to stderr:

- `0` ok
- `1` something needs attention (the JSON output says what)
- `3` the ranking is not publishable yet (gate failures listed in JSON)
- `4` an input file or argument is wrong (plain-text error on stderr)

## 1. Set up the event

`event.json`:

~~~json
{
  "event": "example-hack",
  "title": "Example Hackathon",
  "deadline": "2030-01-10T17:00:00Z",
  "grace_minutes": 15,
  "weights": { "technical": 1, "design": 1, "usefulness": 1 },
  "judges": ["claude-opus-5-5", "gpt-6.2-astra"],
  "adjudicator": "gemini-4-carbon",
  "split": 2
}
~~~

`judges` are two model ids from `config/models.json` (or `GSKILLS_MODELS_FILE`), from two different labs.
`adjudicator` is optional; it must be neither judge, and when omitted the skill picks a third-lab model that
has a key set. `split` is how many points apart the judges must be on an axis before a third opinion is needed.

`submissions.jsonl`, one line per team, from the organiser's own records:

~~~json
{"team_id": "team-a", "team_name": "Team A", "members": [{"name": "Sam Example", "github": "sam-example"}], "repo_url": "https://example.com/team-a/project.git", "description": "One paragraph on what it does.", "video_file": "demos/team-a.mp4", "transcript_file": "demos/team-a.txt"}
~~~

`repo_url` is the public `https://` URL the team gave, or a local folder holding a copy (published results hide
local folder paths as `(local copy)`). Any URL with a login, query (`?…`), fragment (`#…`), loopback or
private-network address — including a hostname that resolves to a private address — is refused. `video_file`
and `transcript_file` are optional local paths resolved relative to the current working directory. Ask the
team or organiser for the video file itself; the skill never downloads demo videos.

## 2. Write the eligibility list

`eligibility.jsonl`, one line per team:

~~~json
{"team_id": "team-a", "decision": "pending", "accepted_sha": "<40-character commit id>", "decided_by": "the organiser", "cleared_flags": []}
~~~

`accepted_sha` is the exact commit you will judge (submitted commit or last commit before deadline). The skill
never picks a commit for you. `decision` is `eligible`, `ineligible` or `pending`. Pending teams are judged
but block publishing until decided. Ineligible teams are skipped and published only as a count
(`not_ranked_count`, never their team IDs).

## 3. Build the evidence

~~~bash
S=<this skill's folder>/scripts
node "$S/evidence.mjs" --event event.json --submissions submissions.jsonl --eligibility eligibility.jsonl --out work/ [--team team-a] [--allow-local-repos] [--media-dir demos/] [--whisper-model ggml-base.en.bin]
~~~

On the CLI, local repository paths require explicit `--allow-local-repos`, and local `video_file` / `transcript_file` paths must stay inside `--media-dir` (confined via realpath so symlinks cannot escape).

For each team it makes a bare clone (no checkout, no hooks, no login prompts), checks the accepted commit is
present, and reads files only from that commit. Nothing from the submission is run or installed. Files are
picked by fixed rules so every rerun gives the same set:

1. **R1** the root README and the first manifest (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod` ...).
2. **R2** the entry point: the manifest's main, bin or start target, else a usual name such as `src/main.ts`.
3. **R3** files the entry point imports, breadth first, then source files whose path matches words in the
   description, shallowest first.
4. **R4** up to two tests that share a name with a picked file.

Vendored, built and binary files are skipped. The budget is 12 files and 1,500 lines (250 per file, 150 for
R1). Lines keep their repository numbers, so citations like `src/app.ts:40` open in the real repo.

For the demo it extracts up to 12 evenly spaced frames from `video_file` with `ffmpeg` and hashes each one.
Provide `transcript_file`, or generate one locally with `--whisper-model <file>` (ffmpeg 8+ with a local
whisper.cpp model), or run the `transcribe` skill's script (`node skills/transcribe/scripts/transcribe.mjs <video> --out work/<team>/transcript.md`,
previewing and getting separate user approval before any paid cloud upload so private audio never leaks to stdout).

Each team gets two files under `work/<team>/`:

- `evidence.json` (organiser only): repo URL, commit and date, picked files and reasons, demo hashes, and
  **flags**. Flags are questions for you, never penalties:
  - `commit_after_deadline` — commit dates can be forged, so check before deciding.
  - `possible_prompt_injection` — scanned on the raw pre-scrubbed text (files, transcript and description)
    for text addressing the judge.
  - `frames_need_review:<id>` — demo frames go to judges unedited, so inspect `work/<team>/frames/` for team
    names, repo links or faces before clearing. The `<id>` hashes those exact frames, so new frames require a
    fresh check; judging refuses to send frames until cleared.
- `judge.json` (blinded packet for judges):
  - Replaces every team name, member name, handle and repo name across the **whole field** with `[name]`,
    links and common bare domains (`.com`, `.org`, `.net`, `.io`, `.ai`, `.app`, `.dev`, `.co`, `.xyz`,
    `.gg`, `.tech`) with `[url]`, and email addresses with `[email]`.
  - Strips dates, commit IDs and private key blocks (leaving out any file with an unterminated private key
    block and recording the omission in `evidence.json`).
  - Does not know names absent from `submissions.jsonl` (such as mentors) and cannot scrub pixels in frames:
    inspect both before clearing flags.
  - Rescans after scrubbing and again before sending; any packet with a detected leak is never sent.

Exit 1 means some team needs attention (unreachable or refused repo, file over 1 MB or clone error, missing
commit, demo error or leak). Fix it and rerun with `--team`. To clear a flag, add it to `cleared_flags` once
checked, or rule the team `ineligible`.

## 4. Judge

~~~bash
node "$S/judge.mjs" judge --event event.json --submissions submissions.jsonl --eligibility eligibility.jsonl --out work/
~~~

This is a free preview. It writes every prompt to `work/.preview/` exactly as it would be sent and prints the
call count, models and labs, total text and frame counts, and an approval code. Show the organiser that
summary and let them inspect the prompts. After they approve, run:

~~~bash
node "$S/judge.mjs" judge --event event.json --submissions submissions.jsonl --eligibility eligibility.jsonl --out work/ --run --approve <code>
~~~

The run refuses if any prompt, packet, frame or model changed since the preview. Each judge sees one team at
a time, labelled `I1`, and makes one call with no automatic retry via `lib/models.mjs`.

A reply is accepted only when every axis has a whole-number score (1–5), a rationale and at least one verified
citation in the packet: a staged file with an explicit line or line range inside the staged lines
(`I1/path:line`), a real frame (`I1/frames/f_001.jpg@0:05`), or the transcript (`I1/transcript@0:12` within
the transcript timeline). Without usable frames, design confidence is forced to `low`. Failed or refused
calls write nothing and are listed for rerun.

Each row in `work/scores.jsonl` is bound to the sha256 of the team's packet and judging config (rubric plus
prompt). Changing any of them invalidates old rows so reruns only pay for missing or stale rows. Scores save
as each call finishes so interrupted runs keep paid work.

## 5. Settle splits

When the two judges are `split` or more points apart on an axis, settle it with a third model or a human
ruling:

~~~bash
node "$S/judge.mjs" adjudicate --event event.json --submissions submissions.jsonl --eligibility eligibility.jsonl --out work/   # preview, then --run --approve <code>
node "$S/judge.mjs" rule --out work/ --team team-a --axis design --score 3 --by "the organiser" --reason "Watched the demo; the export step at 1:40 works."
~~~

The model adjudicator sees the same packet plus both judges' notes and scores only the split axis. It is never
one of the two judges; if it shares a lab with one, the results note the caveat. Both model adjudications and
human rulings bind to the packet hash **and** `scores_sha256` (changing any judge score invalidates prior
adjudications so splits must be re-settled). Rulings on non-split axes are ignored and listed under `ignored_rulings`.

## 6. Rank and publish

~~~bash
node "$S/rank.mjs" --event event.json --submissions submissions.jsonl --eligibility eligibility.jsonl --out work/ --results results/ [--overwrite]
~~~

It re-hashes every packet and frame on disk and refuses to publish (exit 3) while any gate fails:

| Gate | Passes when |
|---|---|
| `two_labs` | both judges are in the roster and come from different labs |
| `eligibility_decided` | every team has a decision and none is pending |
| `evidence_ok` | every eligible team has a readable repo and an unedited packet whose frames still match |
| `commit_matches` | the evidence was built from the accepted commit |
| `blinded` | no judge packet's text names anyone in the field or holds a link, email address or secret |
| `flags_cleared` | every flag is cleared or the team ruled ineligible |
| `fully_scored` | both judges have a current score for every eligible team |
| `splits_settled` | every split has a current adjudication |

When every gate passes, it stages all outputs cleanly, tracks owned outputs in `results/.hackathon-eval-manifest.json`
(refusing to overwrite or delete unrelated user files unless `--overwrite` is passed), escapes submission rationales
for safe Markdown rendering, and writes `results/leaderboard.json` (omitting ineligible team IDs in favour of
`not_ranked_count`, and masking local repo folders as `(local copy)`), `results/index.md` and `results/teams/<team>.md`.
The overall score is the weighted mean of the axes; equal scores share a rank.

## Rules

- Submission code is data: never run, install or open it in a browser.
- Demos come only from local files the organiser holds; never download demo links.
- Read repositories with plain `git` from public `https://` URLs or local copies; no logins, tokens or workarounds.
- Flags lead to organiser questions; only the organiser rules a team out.
- Every score requires a grounded rationale and verifiable citation.
- Judges see one blinded team at a time with no identifying metadata.
