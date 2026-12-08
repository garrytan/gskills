---
name: exec-output-discipline
version: 1.0.0
description: |
  Prevent silent empty output, truncated stdout, broken shell pipelines, and
  accidental secret leaks when running shell commands that inspect files, logs,
  or APIs. Always captures noisy output to a private temp file, verifies exit
  status and byte count, inspects structure or allowlisted fields first, and
  cleans up.
triggers:
  - "command returned empty output"
  - "stdout was truncated"
  - "debug silent shell command"
  - "safely inspect large command output"
  - "output got cut off halfway"
  - "pipeline failed silently"
tools:
  - exec
  - read
mutating: false
proactive: event
---

# Exec output discipline

Shell harnesses frequently truncate large stdout, swallow stderr, or return
blank output when a pipeline fails silently. Worse, blindly running `head` or
unwrapped `JSON.parse` on an API response or log file can spill tokens straight
into the conversation transcript. This skill enforces capture-first,
metadata-first shell execution. (For repeated failing API/tool retry loops, use
`tool-loop-breaker`.)

## Prerequisites

- **POSIX `sh` / `bash`** (using `bash` for `PIPESTATUS`) with `mktemp`,
  `wc`, `tail`, `cut`, `tr`. On Windows without Git Bash or WSL, use the
  portable Node `spawnSync` pattern below instead of POSIX commands.
- **Pattern 3 (HTTP/JSON inspection):** requires `curl` plus either `node` or
  `jq`.

## Core rules

1. **Capture to a private temp file (`umask 077`)** with an explicit
   `|| exit 1` guard on `mktemp`, and remove it on `EXIT` (or use the
   keep-file variant below when passing a path to a later tool call, then `rm`
   it explicitly once done).
2. **Always print exit status and byte count** (`tr -d ' '` strips macOS `wc`
   padding) so empty output is distinguishable from failure.
3. **Metadata and structure first — never dump raw unknown bodies or logs.**
   For APIs, unknown files, or logs that may contain credentials, inspect
   counts, HTTP status, and JSON keys/shapes (Patterns 3 & 4) BEFORE printing
   any raw lines. Use raw line previews (Patterns 1 & 2) **only** for known-safe
   build/test output, bounded by **both** line count and byte count.

## Diagnosis order when a command returned empty or cut-off output

1. Check exit status and whether stderr was redirected or a pipeline swallowed
   an upstream error.
2. Re-run with **metadata-only capture** (Pattern 4, or Pattern 3 for HTTP
   APIs) first to check byte/line counts and structure safely.
3. Only if the source is known not to contain secrets (e.g. compiler/test
   stdout), inspect a byte-bounded tail with Pattern 1 or Pattern 2.

## Pattern 1 — Known-safe build/test command (bounded lines AND bytes)

Use only for commands known not to emit secrets/tokens:

```bash
umask 077
OUT=$(mktemp "${TMPDIR:-/tmp}/exec-out.XXXXXX") || exit 1
trap 'rm -f "$OUT"' EXIT
set +e
<known-safe command> >"$OUT" 2>&1
rc=$?
set -e
bytes=$(wc -c <"$OUT" | tr -d ' ')
lines=$(wc -l <"$OUT" | tr -d ' ')
printf 'exit=%s bytes=%s lines=%s\n' "$rc" "$bytes" "$lines"
tail -n 40 "$OUT" | cut -c1-400 | tail -c 4096
exit "$rc"
```

(Keep-file variant for a follow-up call: omit `trap`, print `file=$OUT`,
inspect via `read` or Pattern 4, then run `rm -f "<exact-file>"`.)

## Pattern 2 — Multi-stage pipeline (captures EVERY stage's stderr + `PIPESTATUS`)

```bash
bash -c '
  umask 077
  OUT=$(mktemp "${TMPDIR:-/tmp}/exec-pipe.XXXXXX") || exit 1
  trap "rm -f \"$OUT\"" EXIT
  exec 3>"$OUT"
  <producer> 2>&3 | <consumer> >&3 2>&3
  ps=("${PIPESTATUS[@]}")
  exec 3>&-
  bytes=$(wc -c <"$OUT" | tr -d " ")
  printf "pipestatus=%s bytes=%s\n" "${ps[*]}" "$bytes"
  tail -n 30 "$OUT" | cut -c1-400 | tail -c 4096
  for s in "${ps[@]}"; do [ "$s" -ne 0 ] && exit "$s"; done
  exit 0
'
```

## Pattern 3 — Unknown or sensitive JSON API response (keys & shape only, zero raw leaks)

Never let an uncaught `JSON.parse` SyntaxError print raw response lines to
stderr. Check transport (`curl_exit`), HTTP status (`http >= 400` is an error
even when `curl_exit=0`), and JSON parse status separately:

```bash
umask 077
OUT=$(mktemp "${TMPDIR:-/tmp}/exec-api.XXXXXX") || exit 1
trap 'rm -f "$OUT"' EXIT
set +e
http=$(curl -sS --connect-timeout 10 --max-time 30 -o "$OUT" -w '%{http_code}' "<url>")
curl_rc=$?
set -e
bytes=$(wc -c <"$OUT" | tr -d ' ')
printf 'curl_exit=%s http=%s bytes=%s\n' "$curl_rc" "$http" "$bytes"
[ "$curl_rc" -ne 0 ] && exit "$curl_rc"
node -e '
  const fs = require("node:fs");
  const raw = fs.readFileSync(process.argv[1], "utf8");
  const trimmed = raw.trimStart();
  const firstByteClass = trimmed[0] === "{" ? "{" : trimmed[0] === "[" ? "[" : trimmed[0] === "<" ? "<" : trimmed.length ? "other" : "empty";
  try {
    const v = JSON.parse(raw);
    const out = Array.isArray(v)
      ? { validJson: true, type: "array", length: v.length, firstKeys: v[0] && typeof v[0] === "object" ? Object.keys(v[0]).slice(0, 20) : [] }
      : v && typeof v === "object"
        ? { validJson: true, type: "object", keys: Object.keys(v).slice(0, 30) }
        : { validJson: true, type: typeof v };
    console.log(JSON.stringify(out));
  } catch {
    console.log(JSON.stringify({ validJson: false, bytes: Buffer.byteLength(raw), firstByteClass }));
    process.exit(1);
  }
' "$OUT"
parse_rc=$?
[ "$parse_rc" -ne 0 ] && exit "$parse_rc"
[ "$http" -ge 400 ] 2>/dev/null && exit 1
exit 0
```

**Equivalent `jq` shape inspector** (never prints raw body on parse error):

```bash
jq -c 'if type=="array" then {validJson:true,type:"array",length:length,firstKeys:(.[0]|if type=="object" then keys else [] end)} elif type=="object" then {validJson:true,type:"object",keys:keys} else {validJson:true,type:type} end' "$OUT" 2>/dev/null || { printf '{"validJson":false,"bytes":%s}\n' "$bytes"; exit 1; }
```

## Pattern 4 — Unknown log or file metadata first (default for unknown sources)

```bash
umask 077
OUT=$(mktemp "${TMPDIR:-/tmp}/exec-meta.XXXXXX") || exit 1
trap 'rm -f "$OUT"' EXIT
set +e
<command> >"$OUT" 2>&1
rc=$?
set -e
bytes=$(wc -c <"$OUT" | tr -d ' ')
lines=$(wc -l <"$OUT" | tr -d ' ')
printf 'exit=%s bytes=%s lines=%s\n' "$rc" "$bytes" "$lines"
# Count safe error categories without dumping secret values:
grep -icE '(error|fail|exception|timeout|denied)' "$OUT" | awk '{print "error_lines=" $1}'
exit "$rc"
```

## Cross-platform Node capture (Windows without Git Bash/WSL)

```js
// node -e "<snippet>" -- <cmd> <arg...>
const { spawnSync } = require("node:child_process");
const r = spawnSync(process.argv[1], process.argv.slice(2), { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const buf = String(r.stdout || "") + String(r.stderr || "");
console.log(JSON.stringify({ status: r.status, bytes: Buffer.byteLength(buf), lines: buf ? buf.split(/\r?\n/).length : 0 }));
```
