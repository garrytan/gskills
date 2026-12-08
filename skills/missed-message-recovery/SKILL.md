---
name: missed-message-recovery
version: 1.0.0
description: |
  When a user says you missed, skipped, or didn't answer their earlier message
  or question, verify the actual conversation history and local session logs
  first before denying it, answer the missed question directly, and disclose
  any source you could not read.
triggers:
  - "you missed my earlier message"
  - "you didn't answer my earlier question"
  - "scroll back you skipped my question"
  - "you ignored what I asked earlier"
  - "check the missed message in our conversation"
  - "answer the question you skipped earlier"
tools:
  - exec
  - read
  - search
mutating: false
proactive: event
---

# Missed message recovery

When a person tells you *"you missed my message"* or *"you didn't answer my
question"*, believe them first and verify against the real record. Never defend
yourself from memory or claim a message does not exist because a single lookup
returned empty.

Out of scope: checking whether an external email/PR/Slack digest item is still
open (`live-state-check`) or running a start-of-session rundown (`catch-up`).

## Prerequisites

- **Step 1 (current conversation / channel history):** works everywhere (owner
  and shared/group threads) using the conversation transcript or platform
  message-read tool.
- **Step 2 (local CLI session logs, optional):** requires `read` / `exec` and
  Node 20.11+ (or Bun) when running in a local CLI harness (e.g. Claude Code
  `~/.claude/projects/*/*.jsonl` or Codex `~/.codex/sessions/**/*.jsonl`).
- **Step 3 (GBrain search, owner-only optional):** uses GBrain `search` MCP or
  `gbrain search` CLI **only in verified owner-only sessions**.

## Step 1 — Check the active conversation and platform history first

1. Re-read the full visible conversation above the user's message carefully —
   check multi-part messages, nested questions, attachments, edits, and
   collapsed quotes.
2. If this conversation runs on a platform with a history tool (Slack thread,
   issue comments, chat log), read the full thread/channel history directly
   (checking pagination) before concluding a message isn't there.

## Step 2 — Check local CLI session transcripts if compacted or split (OWNER-ONLY)

**Privacy boundary:** run Step 2 **only** in a verified owner-only session
(in any shared or group thread, skip both Step 2 and Step 3 (leaving only the two thread-local steps) so unrelated
private conversations on disk are never exposed). Write the search phrase to a
`0600` temp file via your `write` tool (never interpolating user text into
shell double quotes), parse JSONL records to inspect **user-role** entries
only, and delete the temp dir afterward:

```bash
node -e '
  const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
  const needle = fs.readFileSync(process.argv[1], "utf8").trim().toLowerCase();
  if (!needle) { console.log(JSON.stringify({ ok: false, error: "empty search needle file" })); process.exit(2); }
  const roots = [path.join(os.homedir(), ".claude", "projects"), path.join(os.homedir(), ".codex", "sessions")];
  const hits = [];
  const userText = (rec) => {
    const role = rec?.role || rec?.message?.role || rec?.type;
    if (role !== "user") return "";
    const c = rec?.content ?? rec?.message?.content ?? rec?.text ?? "";
    return typeof c === "string" ? c : JSON.stringify(c);
  };
  const walk = (d, depth = 0) => {
    if (depth > 5 || !fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name.endsWith(".jsonl")) {
        try {
          const lines = fs.readFileSync(p, "utf8").split(/\r?\n/);
          lines.forEach((l, idx) => {
            if (!l.trim() || hits.length >= 20) return;
            try {
              const rec = JSON.parse(l);
              const txt = userText(rec);
              if (txt && txt.toLowerCase().includes(needle)) {
                hits.push({ file: p, line: idx + 1, timestamp: rec.timestamp || rec.ts || null, preview: txt.slice(0, 160) });
              }
            } catch {}
          });
        } catch {}
      }
    }
  };
  for (const r of roots) walk(r);
  console.log(JSON.stringify({ ok: true, hits }, null, 2));
' -- "<path-to-needle-file>"
```

## Step 3 — Optional GBrain cross-channel check (OWNER-ONLY)

**Privacy boundary:** run Step 3 **only** in a verified owner-only session. In
any shared or group thread, skip Step 3 completely (never query private GBrain
messages/emails or echo private records into a shared chat).

In an owner-only session where the user may be referring to a message sent on
another synced channel (email/Slack), run `search` via MCP — or via CLI safely
using `spawnSync` with `--` so leading dashes or shell metacharacters are
never executed:

```bash
node -e '
  const { spawnSync } = require("node:child_process");
  const q = require("node:fs").readFileSync(process.argv[1], "utf8").trim();
  if (!q) { console.log(JSON.stringify({ ok: false, error: "empty query" })); process.exit(2); }
  try {
    const r = spawnSync("gbrain", ["search", "--json", "--", q], { encoding: "utf8", timeout: 15000 });
    if (r.error) console.log(JSON.stringify({ ok: false, error: r.error.code === "ENOENT" ? "gbrain CLI not installed" : r.error.message }));
    else console.log(JSON.stringify({ ok: r.status === 0, status: r.status, stdout: (r.stdout || "").slice(0, 4000) }));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: String(e && e.message || e) }));
  }
' -- "<path-to-query-file>"
```

## Step 4 — Answer directly and own any gap

- **Found:** acknowledge briefly in one sentence without excuses, quote or cite
  the missed question, and answer it completely right now.
- **Not found in checked sources:** never say *"you didn't send it."* List the
  exact sources you checked, list any sources you could not access (e.g.
  unreadable logs, unlinked channel, or skipped private search in a shared
  thread), and ask the user to paste or forward the message so you can answer
  immediately.
