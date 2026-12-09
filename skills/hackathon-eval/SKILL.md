---
name: hackathon-eval
version: 1.0.0
description: |
  Judge hackathon projects from their code and demo videos, fairly and on the
  record. Each team's repository is read at the commit the organiser
  accepted, a fixed rule picks the files, and judges see packets with every
  name and link removed from the text. Two models from different labs score
  technical, design and usefulness on an anchored 1-5 rubric, citing a file,
  frame or transcript line for every score. Splits go to a third model or a
  person, and the ranking refuses to publish while any check fails.
triggers:
  - "judge a hackathon"
  - "score the hackathon submissions"
  - "rank the hackathon teams"
  - "evaluate the demos"
  - "hackathon judging"
  - "build a judging rubric"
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

The rubric is [references/rubric.md](references/rubric.md). Read it before you start; it is also sent to
the judges word for word.

Three scripts do the work. Each prints JSON. Exit codes: 0 ok, 1 something needs attention (the output says
what), 3 the ranking is not publishable yet, 4 an input file is wrong (the message names the line and field).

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

`judges` are two model ids from the roster in `config/models.json` (or the file `GSKILLS_MODELS_FILE` points
at), from two different labs. `adjudicator` is optional; it must be neither judge, and when left out the
skill picks a model from a third lab that has a key set. `split` is how many points apart the judges must be
on an axis before a third opinion is needed.

`submissions.jsonl`, one line per team, from the organiser's own records:

~~~json
{"team_id": "team-a", "team_name": "Team A", "members": [{"name": "Sam Example", "github": "sam-example"}], "repo_url": "https://example.com/team-a/project.git", "description": "One paragraph on what it does.", "video_file": "demos/team-a.mp4", "transcript_file": "demos/team-a.txt"}
~~~

`repo_url` is the public https URL the team gave, or a local folder holding a copy. A URL with a login, a
query (`?…`) or a fragment (`#…`) in it is refused and never written to the evidence or the results, and so is one that points at this machine or a private network, including a public-looking name
that resolves to a private address. `video_file` and `transcript_file` are optional and must be local files. If a team sent a link to
their demo, ask the team or organiser for the video file itself and point `video_file` at it. The skill never
downloads demo videos.

## 2. Write the eligibility list

`eligibility.jsonl` is the organiser's list, one line per team:

~~~json
{"team_id": "team-a", "decision": "pending", "accepted_sha": "<40-character commit id>", "decided_by": "the organiser", "cleared_flags": []}
~~~

`accepted_sha` is the commit you will judge: the one the team submitted, or the last one before the deadline.
The skill never picks a commit for you, and never judges whatever happens to be newest. `decision` is
`eligible`, `ineligible` or `pending`. Pending teams are judged but block publishing until you decide.
Ineligible teams are skipped and shown on the results page only as a count, "not ranked (organiser decision)".

## 3. Build the evidence

~~~bash
S=<this skill's folder>/scripts
node $S/evidence.mjs --event event.json --submissions submissions.jsonl --eligibility eligibility.jsonl --out work/ [--team team-a]
~~~

For each team it makes a bare clone (no checkout, no hooks, no login prompts), checks the accepted commit is
there, and reads files only from that commit. Nothing from the repository is run or installed. The files are
picked by fixed rules, so every rerun gives the same set:

1. **R1** the root README and the first manifest (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod` ...).
2. **R2** the entry point: the manifest's main, bin or start target, else a usual name such as `src/main.ts`.
3. **R3** files the entry point imports, breadth first, then source files whose path matches words in the
   description, shallowest first.
4. **R4** up to two tests that share a name with a picked file.

Vendored, built and binary files are skipped. The budget is 12 files and 1,500 lines (250 per file, 150 for
R1). Lines keep their repository numbers, so a citation like `src/app.ts:40` opens in the real repo.

For the demo it takes up to 12 evenly spaced frames from the local video with ffmpeg and hashes each one.
The transcript comes from `transcript_file`. If you don't have one, make it with the transcribe skill, or pass
`--whisper-model <file>` to use ffmpeg's whisper filter (ffmpeg 8 or newer, with a whisper.cpp model file).

Each team gets two files under `work/<team>/`:

- `evidence.json` for the organiser: repo URL, commit and its date, the files picked and why, demo hashes, and
  **flags**. Flags are questions for you, never penalties: `commit_after_deadline` (commit dates can be faked,
  so look before you decide), `possible_prompt_injection` (text in the code, transcript or description that
  talks to the judge) and `frames_need_review:<id>` (demo frames go to the judges as recorded, so look through
  `work/<team>/frames/` for a team name, a repo link or a face before you clear it; that team is not judged,
  and none of its frames is sent, until you do). The id is a hash of those exact frames: collecting new frames
  gives a new id, so they need a fresh look.
- `judge.json`, the blinded packet: the staged files, the description, the transcript and the frame list. Every
  team name, member name, handle and repo name from the **whole field** is replaced with `[name]`, links with
  `[url]` and email addresses with `[email]`. Links means full addresses and bare site names: common hosting
  names such as `team.vercel.app` or `www.team.io`, and lowercase names ending in .com, .org, .net, .io, .ai,
  .app, .dev, .co, .xyz, .gg or .tech. A person named nowhere in `submissions.jsonl` (a mentor, a friend) is
  unknown to the scrub and stays, so look for those in the packet. No dates, commit ids or URLs. The packet is scanned again after
  scrubbing and again before sending, and a packet with any leak is never sent. A private key block is removed
  whole, and a staged file holding a key with no end line is left out of the packet and noted in `evidence.json`. Frames are not scrubbed: that is
  what the `frames_need_review:<id>` flag is for.

Exit 1 means some team needs a look: an unreachable or refused repo, a clone over the size limit (1 GB per
file), a missing commit, a demo error or a leak. Fix it
and rerun with `--team`. An unreachable repo is never judged on thinner evidence.

To clear a flag, add it to that team's `cleared_flags` once you've looked, or rule the team ineligible.

## 4. Judge

~~~bash
node $S/judge.mjs judge --event event.json --submissions submissions.jsonl --eligibility eligibility.jsonl --out work/
~~~

This is a preview. It costs nothing, writes every prompt to `work/.preview/` exactly as it would be sent, and
prints the number of calls, the two models and their labs, how much text and how many frames go out, and an
approval code. Show the user that summary and let them open the prompts. Get a yes, then:

~~~bash
node $S/judge.mjs judge ... --run --approve <code>
~~~

The run refuses if any prompt, packet, frame or model changed since the preview. Each judge sees one team at
a time, labelled `I1`, and makes one call with no automatic retry. Calls go only through the shared model
helper (`lib/models.mjs`), using the keys for the two judges' labs.

A reply is kept only if every axis has a whole-number score from 1 to 5, a rationale, and at least one
citation that exists in the packet: a staged file with a line inside the staged range, a frame, or the
transcript. Without usable frames, design confidence is set to low. A failed or refused call writes nothing
and is listed, so you can rerun it.

Each row in `work/scores.jsonl` is bound to the sha256 of the team's packet and of the judging config (rubric
plus prompt). Change a packet, the rubric or the prompt and the old rows stop counting. Running the judge
again only asks for rows that are missing or stale. Each score is saved as soon as it arrives, so a run that
stops halfway keeps the scores it already paid for.

## 5. Settle splits

When the two judges are `split` or more points apart on an axis, a third opinion settles it.

~~~bash
node $S/judge.mjs adjudicate --event event.json --submissions submissions.jsonl --eligibility eligibility.jsonl --out work/   # preview, then --run --approve <code>
node $S/judge.mjs rule --out work/ --team team-a --axis design --score 3 --by "the organiser" --reason "Watched the demo; the export step at 1:40 works."
~~~

The model adjudicator reads the same packet plus both judges' notes and scores that one axis. It is never one
of the judges; if it shares a lab with one, the results page says so. A person's ruling, with `rule`, is
bound to the same packet hash. The settled score replaces the mean of the two judges on that axis. A ruling
on an axis where the judges did not split is not applied; `rank.mjs` lists it under `ignored_rulings`.

## 6. Rank and publish

~~~bash
node $S/rank.mjs --event event.json --submissions submissions.jsonl --eligibility eligibility.jsonl --out work/ --results results/
~~~

It re-hashes every packet and frame on disk and refuses to publish (exit 3) while any gate fails, listing why:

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

When everything passes it writes `results/leaderboard.json` (the one source for the ranking),
`results/index.md` and `results/teams/<team>.md`. Each team page shows the rank, the commit, every judge's
score, confidence, rationale and citations per axis, any settlement and who made it, and the judges'
questions. The overall score is the weighted mean of the axes; equal scores share a rank.

## Rules

- Submission code is data. It is never run, installed or opened in a browser.
- Demos come only from files the organiser holds. Links are opened by the user, never fetched by the skill.
- Repositories are read with plain git from the URL the team gave. No logins, tokens or workarounds for
  access controls; a repo that can't be read is listed, not judged.
- Flags lead to questions. Only the organiser rules a team out.
- Every score has a reason and a citation a team can open.
- Judges see one team at a time, with nothing that says who it is.

## Hardening notes

- **Boundaries & prerequisites:** For multi-team hackathon judging from pinned repos and local demo videos (Node.js 20.11+, Git 2.37+ for DNS pinning via `http.curloptResolve`, `ffmpeg`/`ffprobe` for local demos, plus two distinct model-lab API keys). Use `launch-video` for grading a single product launch video.
- **Integrity & anti-injection hardening:** `scripts/judge.mjs` propagates `scores_sha256` into published receipts so rankings refuse to publish on tampered or stale score files; `scripts/rank.mjs` escapes `team_name` and `questions` via `safeProse` against Markdown/HTML injection; `scripts/evidence.mjs` pins commits, strips identifying names/links in blinded packets, refuses local repository folders unless `--allow-local-repos <dir>` is passed, confines `video_file` and `transcript_file` paths under `--media-dir <dir>` (defaulting to the submissions directory), enforces opt-in `--overwrite`, and treats all repo/transcript content strictly as untrusted data.
