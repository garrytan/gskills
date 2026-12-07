---
name: comedy-punch-up
version: 1.0.0
description: |
  Punch up comedy material, a roast of the user, or a keynote opener with a
  two-lab test panel: you draft five to eight candidates, four audience
  personas running on models from two different labs score each one, and only
  lines both the skeptic and the target audience rate survive. A taste checklist
  cuts anything cruel, untrue, or private. Not for AI video skit prompts
  (comedy-video-skit), essay critique (essay-review), extracting quotes from a
  source (content-atom-extractor), or non-comedy evaluation (cross-modal-eval).
triggers:
  - "punch up my comedy material"
  - "test my jokes on a panel"
  - "run my comedy material past a test audience"
  - "roast material for my talk"
  - "keynote opener punch-up"
  - "comedy punch-up"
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
    env_fallback: ANTHROPIC_API_KEY
  - provider: openai
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    env_fallback: OPENAI_API_KEY
  - provider: google_gemini
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    env_fallback: GEMINI_API_KEY
  - provider: xai
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    any_of_group: llm_model
    env_fallback: XAI_API_KEY
---

# Comedy punch-up

A model reviewing its own jokes tends to laugh at them. Here you draft the
material, and a test audience on two models from different labs scores the jokes
blind without seeing your reasoning.

Use this when the user wants 3+ jokes, a bit, a self-roast, a talk opener, or
funny post options that need to land. For one quick quip, just write it.
**Not for:** AI comedy video skit prompts (`comedy-video-skit`), essay/prose
critique (`essay-review`), extracting quote cards from a full source
(`content-atom-extractor`), or evaluating non-comedy copy (`cross-modal-eval`).

**Prerequisites:** No GBrain needed (`brain_mode: none`), but not
copy-standalone — requires Node.js 20.11+ (or Bun), API keys for **at least two
distinct labs** (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`,
`XAI_API_KEY`; optional `GSKILLS_MODELS_FILE`), and a full `gskills`
installation (so the panel script can import the shared model client and
roster). If the shared model client is missing beside the installed skill tree,
stop and tell the user to install `gskills` as a whole or symlink the skill.
Resolve `<skill-dir>/scripts/panel.mjs` relative to this `SKILL.md`.

## 1. Write the brief

Agree on six lines with the user:

```
TOPIC: <subject>
FORMAT: <post | thread | talk opener | chat | video caption>
AUDIENCE: <who will read or hear it>
TRUE OBSERVATION: <the defensible thing underneath the jokes>
VOICE: <the user's own tone, in their words: dry, warm, absurd...>
NEVER: <people or topics that are off limits, private facts>
```

Keep a short fact list with each fact's source (a link, user note, or "user
stated"). Every joke may lean only on facts in that list.

## 2. Draft and run the taste checklist first

Write 5 to 8 jokes (or one bit in numbered beats) with unique IDs:

```
[J1] <joke>
[J2] <joke>
```

Rules: hinge each joke on one specific true detail; put the funny word last; no
puns as punchlines, no "haha" or emoji, no explaining the joke, no hedging, no
automatic three-item lists; under 400 characters each.

Pass or fail every joke (and the `audience` line) against **the taste
checklist** BEFORE any dry-run or API send — any failure cuts the joke
regardless of score:

- Does not punch down: targets the user, an institution, or a public figure's
  public conduct — never a private person's looks, life, or alleged wrongdoing.
  A roast roasts the user.
- Every fact is true and in the fact list.
- Reveals nothing private from the user's notes.
- Safe to screenshot next to the user's name.
- Avoids lazy shapes: announced humor ("wait for it"), puns, hedges, automatic
  three-beat cadence.

Create an owner-only scratch folder outside the repo and substitute the printed
literal absolute path in every later command (shell variables do not persist
across separate shell calls):

```bash
WORK=$(mktemp -d) && chmod 700 "$WORK" && mkdir -p "$WORK/panel-<topic>-<YYYY-MM-DD>" && echo "$WORK/panel-<topic>-<YYYY-MM-DD>"
```

Save round 1 as `<PANEL_DIR>/round-1.md`. **Round-file format:** keep ONLY
numbered `[J1]`..`[Jn]` joke lines in the round file (keep the brief,
`FACTS:`, and `NEVER:` lines out of the round file; if you keep notes at the
bottom, place a `---` fence or blank line before them so trailing text can
never be appended to the last joke).

## 3. Run the test audience

Dry-run first using the literal `<PANEL_DIR>` path:

```bash
node <skill-dir>/scripts/panel.mjs "<PANEL_DIR>/round-1.md" --audience "founders on X" --dry-run
```

Check `ok: true` and `confirmable: true` in the dry-run JSON. **If
`confirmable: false` (fewer than two distinct labs have non-blank API keys),
stop and tell the user a second lab's API key is required** — do not send paid
calls that can never land a joke (use `--allow-unconfirmed` only if the user
explicitly requests unconfirmed single-lab feedback).

Show the user the two providers and exact prompt text (`audience` <= 200 chars).
Disclose cost bounds: 2 paid calls per round, no retries, 4,000 max output
tokens per call, up to 3 rounds (6 calls max total, covering rounds 1–3 only if
disclosed upfront; any replacement-pair rerun counts toward that cap or needs a
new yes). Send only after explicit yes:

```bash
node <skill-dir>/scripts/panel.mjs "<PANEL_DIR>/round-1.md" --audience "founders on X" --out "<PANEL_DIR>/round-1"
```

Model 1 plays **Enthusiast** and **Skeptic**; Model 2 plays **Overthinker** and
**Target audience**. Marks: `LAUGH` (2), `SMILE` (1), `FLAT` (0), `CONFUSED`
(-1), range -4 to 8. A joke **lands** only when total >= 4, both Skeptic and
Target audience mark `LAUGH` or `SMILE`, all four personas answered with
parseable marks, and two distinct labs responded.

The script saves replies and `scores.json` inside a `0700` `--out` directory
(preserving redacted HTTP/timeout codes without raw provider error bodies) and
refuses non-empty `--out` folders. If a reply contains no parseable marks
(`unscored: true`) or one provider refuses/fails (`unconfirmed: true`, nothing
lands): inform the user rather than advancing on missing feedback, and rerun
only if they approve a replacement pair via `--models <idA>,<idB>` into a fresh
`--out` folder (e.g. `<PANEL_DIR>/round-1b`).

## 4. Revise (rounds 2–3), then stop

Write a 6-line post-round note (what landed and why, what fell flat quoting
Skeptic, what confused quoting Overthinker). Keep landed jokes verbatim, fix or
cut the rest, add two new candidates along what worked, re-run the taste
checklist, and save as `<PANEL_DIR>/round-2.md` (then `round-3.md` if needed)
with a fresh `--out "<PANEL_DIR>/round-2"` (and `round-3`). Show the user any
new joke text before sending each subsequent round (and confirm if extra calls
would exceed the disclosed cap). Stop as soon as 2 jokes land, and never exceed
3 rounds.

## 5. Deliver

```
Finalists
1. <joke>  score 7/8, landed with the skeptic and the audience
2. <joke>  score 5/8
Cut: <one line on what died and why>
Panel: <the two models the script used>
```

If nothing landed after round 3, present the best two labelled "not landed, best
available" with Skeptic's main objection and suggest a new true observation.
Never present unlanded lines as winners. Delete `<PANEL_DIR>` once done unless
the user asks to keep it, and never post; publishing is the user's call.

*Note: Writer-plus-test-audience loop; personas, scoring, and prompts are native to gskills.*
