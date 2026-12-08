---
name: exec-output-discipline
version: 1.0.0
description: |
  Keep big command output out of the tool result. Send anything that could
  run past a screen (loops, tables, logs, API responses, find, du, git log)
  to a file and read a bounded slice. When a long command comes back empty or
  cut off while short ones work, the output was truncated: the shell is fine,
  so don't blame it, don't retry the same command, and don't report the task
  as blocked.
triggers:
  - "the command returned nothing"
  - "output got cut off"
  - "exec output is truncated"
  - "the shell seems broken"
  - "long command came back empty"
  - "too much output"
tools:
  - exec
  - read
mutating: false
proactive: event
---

# Exec output discipline: write it to a file, read a slice

Tool results have a size budget. When a command prints more than that, the
result is cut short, and a cut-short result can look empty or failed. That
invites the wrong diagnosis: "the shell is dead", "the restart broke it",
"the process crashed". A dead shell doesn't kill only the long commands.

Apply this to your own commands without being asked.

## The signature of truncation

- `echo ok` works.
- Loops, tables and long pipelines come back empty or with a "truncated"
  notice.
- It looks intermittent: short commands always work, long ones never do.

That is a size limit, not a broken tool.

## The rule

Never print large output into the tool result. Write it to a file, then read
what you need.

```bash
OUT=$(mktemp "${TMPDIR:-/tmp}/out.XXXXXX")
some-command > "$OUT" 2>&1; echo "exit=$? bytes=$(wc -c < "$OUT")"; tail -40 "$OUT" | cut -c1-300
```

`mktemp` makes a new private file each time, so you never overwrite earlier
output or write through someone else's link. `cut -c1-300` caps each line, so
one enormous line (minified JSON, a base64 blob) can't flood the result.
Output can contain secrets (a token in a config dump, a key in an error):
read what you need and don't repeat a secret to the user.

It applies to anything that could pass a screen of text: loops over more than
a handful of items, per-day or per-item counts, `ps`, `du`, `find` and
`git log` without limits, scripts that print tables, and API responses.

## Patterns

```bash
# A loop: write to a file, then read the end
for f in data/*.csv; do wc -l "$f"; done > "$OUT" 2>&1; tail -40 "$OUT"

# A pipeline: keep the first command's exit status
set -o pipefail; producer | consumer > "$OUT" 2>&1; echo "exit=$?"

# Counts: summarise in code, print only the summary
python3 -c "import json; d = json.load(open('big.json')); print(len(d['items']))"

# An API response: cap the bytes
curl -s "https://api.example.com/items" | head -c 2000

# Search the file instead of reading all of it
grep -n "ERROR" "$OUT" | head -20
```

For a command that runs a long time, use your harness's background mode and
read its log file in slices; don't wait on it in the foreground.

## When a result comes back empty

Go in order and stop at the first step that explains it:

1. Look at what you already have: the exit status, any truncation notice, and
   the output file if the command wrote one. Often the answer is there.
2. Run `echo ok`. If it works, the tool is fine and the problem is size.
3. Only for a command that just reads (a listing, a count, a search, a
   status): run it again into a file and check the file's size with
   `wc -c`. A big file behind an empty tool result settles it. Don't rerun a
   command that writes, sends, deletes or charges to diagnose it; read its
   log or the end state instead.
4. Only then look at permissions, the process or the machine.

## Don't

- Diagnose "the tool is broken" after a long command came back empty.
- Blame something that happened recently (a restart, a deploy) without
  evidence linking it to the symptom.
- Retry the same oversized command and hope.
- Tell the user a task is blocked when it was one `tail -40` away from done.
- Miss that an earlier run already succeeded because its result was long.

## Hardening notes

- **Private capture and pipeline status:** Set `umask 077` before `mktemp` so captured command output is owner-readable only (`0600`) and trap cleanup on exit. Capture both producer and consumer stderr and preserve every stage's exit code via `PIPESTATUS` (`ps=("${PIPESTATUS[@]}")`).
- **Byte bounds, secret safety, and Windows portability:** Cap slices by bytes (e.g., `tail -c 4096`) as well as lines so minified blobs cannot flood context; inspect malformed JSON by byte count and first character class without printing raw secret bodies. On Windows or non-POSIX shells, use Node `spawnSync` with bounded file capture instead of bash redirection.
