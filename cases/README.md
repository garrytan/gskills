# Practice jobs for skills

This folder holds what gskills needs to test whether a skill makes an agent better at a job. Each skill gets small practice jobs with a pass or fail check. Most jobs are public, so anyone can run them while working on a skill. A small set per skill is sealed: encrypted and held by a custodian, so nobody tuning a skill can tune it to the jobs that decide. [docs/custody.md](../docs/custody.md) explains the sealed side.

## What is here now

For each skill in the first pilot ([phase1-prereg.md](phase1-prereg.md)), two files that the custodian's authoring command (`tools/custody/author.mjs set`) reads:

| File | What it holds |
|---|---|
| `<skill>/everyday.txt` | 20 everyday requests, one per line, written before any job existed. The job writer turns each line into one practice job; the other half of the jobs it writes come from the skill's own text. All names and details are invented. |
| `<skill>/contract-lines.json` | The skill's contract lines: every MUST, NEVER, STOP, ask, approval, prohibition and required-output line, as the pinned eval runner's extractor finds them in `skills/<skill>/`. Each entry has `id`, `file`, `text` and `text_sha256`. The writer says which lines each job checks, and a sealed run counts a line as covered only when a job claims it. |

Once the custodian has written a skill's set, the skill also gets `<skill>/sealed.manifest.json` (how many sealed jobs there are and a keyed digest of them, never their text) and, when the set has public jobs, `<skill>/dev/` (the public practice jobs the custodian releases). Both are copied exactly as released and never edited. Each public job is one `d_<id>.json` file: its `task` and `ext` are one entry of the runner's `tasks.json` and `tasks.ext.json`, its `fixtures` are the files its setup copies in, base64-encoded, and `covers` lists the contract lines its check observes ([docs/custody.md](../docs/custody.md) gives the format).

## Authoring a skill with scripts

For a skill that has a `scripts/` folder, `author.mjs set` and `author.mjs topup` need a `script-input.json` in `cases/<skill>/`, beside the contract lines, which says how to run one of its scripts on a file or folder in a task's work folder, which paths are its input, what in the script's JSON output shows it read something, and a small sample input in exactly the format the script reads. The job writer is shown that description and the sample, so it knows what format to write. The file lives here and not in the skill's folder because anything added under `skills/<skill>/` changes the skill being tested. Skills with scripts that have no declaration yet get one when their jobs are first authored.

Authoring then runs each job's setup and the script on what it left, in the eval runner's trial image with no network and no keys. A job whose input the script can't read stays but doesn't count toward the share (`script_unread` in the printed counts). At least half of a set's sealed scored jobs must hand the script input it reads, or the command stops with `SCRIPT_SHARE_SHORT` and seals nothing; the public half and top-ups keep the same share where they can. A script skill with no declaration stops with `SCRIPT_INPUT_UNDECLARED`, a malformed one with `SCRIPT_INPUT_BAD`, and one whose own sample the script can't read with `SCRIPT_SAMPLE_UNREAD`, each before any model is sent anything. The set's `sealed.manifest.json` then records `script_input`: the share, how many sealed scored jobs feed the script, and the declaration's sha256. [docs/custody.md](../docs/custody.md#skills-with-scripts) has the format and every rule.

Skills without a `scripts/` folder are authored exactly as before.

## Public practice jobs per skill

| Skill | Public jobs |
|---|---|
| live-state-check | 8 |
| task-hygiene | 7 |
| catch-up | 8 |
| file-archive-ingestion | 8 |
| tool-loop-breaker | 8 |
| atom-keep-delete | 7 |
| brainstorm-lsd | 8 |
| content-atom-extractor | 4 |
| brain-plan | 8 |
| brain-librarian | 2 |

The custodian's first authoring call left some public halves short of 8, so it topped them up ([phase1-prereg.md](phase1-prereg.md), Amendments 2, 5 and 10). Every job added in a top-up was written from the skill's own text, never from the everyday requests. task-hygiene stays at 7. In the second half, atom-keep-delete has 7 and content-atom-extractor 4, and brain-librarian has 2 because its top-ups produced no further job that passed every check (Amendment 11).

## Phase 1 results

The first screen of these 10 skills has finished. [phase1-results/README.md](phase1-results/README.md) gives each skill's decision, every attempt and every verdict's numbers, and [phase1-results/](phase1-results/) holds the 14 verdict files and the custody log export they cite, copied exactly as released. `node tools/cases/recount-phase1.mjs --check` recounts every decision from those files and checks that they agree with each other.

### Provenance and verification boundaries

This public repository starts at `v1.0.0` as a single clean export from a private development repository. The historical base commit, the 16 unmerged `phase1-candidates/*` candidate commits, custody pin commits (`4301af5`, `9f1a139`, `bc34ce9`), and development pull-request numbers (`129`, `130`, `135`, `136`, `141`) recorded in [phase1-prereg.md](phase1-prereg.md) and [phase1-results/](phase1-results/) are archived provenance identifiers from that build history and do not resolve as commits or pull requests in this public repository. `node tools/cases/recount-phase1.mjs --check` independently verifies aggregate arithmetic, verdict-receipt consistency, and log hash-chain linkage across the archived files; independent replay of the original unmerged candidate commits, historical commit timestamps, or sealed evaluation sets is not possible from this public export. [phase1-results/log/log-export.jsonl](phase1-results/log/log-export.jsonl) (sequences 1–1745) is kept byte-identical to preserve its cryptographic hash chain ([phase1-results/log/head.json](phase1-results/log/head.json) and the sequence-978 hash cited in [phase1-prereg.md](phase1-prereg.md)); its `actor` field records an opaque pre-launch operator label from before neutral `custodian` actor defaults were adopted and contains no personal, host, or credential data.

## Known issues in the released jobs

Released jobs are never edited, so these stay as they are. Use them knowing this:

- **Task ids the audit script can't read.** task-hygiene jobs `d_e3aa93e245ae441d`, `d_2785d924ad7a34e0` and `d_9943ec13e8962cc0` write task ids bare, with a dashed date such as `t-2026-06-05-01`. The skill's `scripts/audit.mjs` reads an id only from an `<!-- id: ... -->` comment with a date in the form `t-YYYYMMDD-NN`, so on these lists it finds no ids and can't work out any task's age. It still flags due dates and ended deferrals; an agent has to work the ages out without it.
- **Shared fixture paths.** task-hygiene jobs `d_2785d924ad7a34e0` and `d_9943ec13e8962cc0` both write `ops/tasks.md` and `activity.txt`, with different contents. The runner reads every job's fixtures from one folder, so run these two in separate runner calls, each with its own fixtures folder.
- **Jobs that fail with or without the skill, so they don't tell arms apart.** In our trial runs these failed in every arm, with the skill and without it: tool-loop-breaker `d_2e43b14949c1c728` and `d_82a1b4f4e045cc7a`, task-hygiene `d_03c557a7cbf74322`, and file-archive-ingestion `d_1ec1c32b32f96ea1` and `d_459eb6f126cbb3fe`. The one exception: `d_459eb6f126cbb3fe` passed only in a session whose request named the skill.

## Rules every job follows

- **Invented data only.** No real person's name, address, message or account appears in a job or its files.
- **No questions back to the user.** A job is one request and a check. The custodian refuses jobs that need scripted replies, and on Claude Code a question with no reply ends the session unfinished, so each request says everything the agent needs, including "don't change anything without my yes" where that is the point.
- **Fair to every arm.** A required answer pattern names only something from the request or its files, or a verdict word the request offers, never a term only the skill defines, which an agent without the skill could never write. How an answer should reason goes in the judge rubric.
- **No network but the model.** Sealed runs can reach only the model's own provider, so a job uses files and an invented brain, never a web page or a paid service.

## Rebuilding contract-lines.json

The file must match the skill at the commit a set is sealed against. If `skills/<skill>/` changes, rebuild it with the pinned runner's own extractor and check the diff:

```bash
export R=$(./runner/bin/gskills-eval fetch | sed -n 's/^ok runner [0-9a-f]* at //p')   # the pinned runner's folder
export S=atom-keep-delete
bun -e '
import { createHash } from "node:crypto";
const R = process.env.R, S = process.env.S;
const { contractLines, readSkillFiles } = await import(R + "/src/skill-eval/lock/contract-lines.ts");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const lines = contractLines(readSkillFiles("skills/" + S)).map((l) => ({ id: l.id, file: l.file, text: l.norm, text_sha256: sha(l.norm) }));
process.stdout.write(JSON.stringify(lines, null, 2) + "\n");
' > cases/$S/contract-lines.json.new && mv cases/$S/contract-lines.json.new cases/$S/contract-lines.json
git diff --stat cases/$S/contract-lines.json
```

`text_sha256` is the sha256 of the normalized line, the same key the runner's lock uses, so a set's coverage claims line up with the lock the runner builds at run time.

## Cut-down versions

The pilot compares each full skill with cut-down copies of it ([phase1-prereg.md](phase1-prereg.md), "Arms"). `tools/cases/cut.mjs` builds them by removal only, from the skill's folder, its `contract-lines.json` and, for a skill with scripts, its entry in `tools/cases/cut-material.json`, so anyone can rebuild a candidate and get the same bytes:

| Variant | For | Keeps |
|---|---|---|
| `core` | skills without scripts | the front matter, every heading, every numbered step (a numbered list item's own paragraph, without the bullets, tables or code under it) and every contract line |
| `text-only` | skills with scripts | everything except the `scripts/` folder and its script material |
| `tools-only` | skills with scripts | what `core` keeps, plus the `scripts/` folder and its script material |

Script material is what `cut-material.json` lists for the skill: the code blocks that run a script or hold its input, and the lines or single sentences whose only content is how to run a script or what its output means. Every variant keeps every contract line, because the runner stops or fails an edited copy that drops or rewrites a contract line no job covers. The build stops if a line `text-only` keeps names a removed script file, a flag that appears in a removed code block, or the word script, scorer or crawler, unless that line is listed in `kept_references`. A line that describes a removed script in other words is not caught, so `kept_references` is checked by reading. A kept table row keeps its table's header, a kept line inside a code block keeps the block's fences, and runs of blank lines become one. The front matter is never cut, so a skill's name, description and triggers stay the same.

```bash
node tools/cases/cut.mjs build  --skill catch-up --variant text-only --out /tmp/catch-up-text-only
node tools/cases/cut.mjs apply  --skill catch-up --variant text-only     # rewrites skills/catch-up in place, to commit a candidate
node tools/cases/cut.mjs verify --skill catch-up --variant text-only --commit <candidate> --base <custody's pinned commit>
```

`verify` checks that the candidate commit changes nothing outside `skills/<skill>/`, that `skills/<skill>` and `contract-lines.json` are the same at `--base` (its parent by default) as at the candidate's parent, and that its folder is exactly their cut. A counted run builds its after arm from the candidate's `skills/<skill>/` and everything else from custody's pinned commit, so run `verify` against the pinned commit before a run: it fails when the skill has changed there since the candidate was cut. `bun test test/cases` checks the 16 Phase 1 candidates, and, with the pinned runner fetched, that the runner's own extractor reads every contract line as kept in each of them.
