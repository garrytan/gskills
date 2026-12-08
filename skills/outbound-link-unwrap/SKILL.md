---
name: outbound-link-unwrap
version: 1.0.0
description: |
  Fix a file path that is really a link. When a clickable link, a hyperlink
  or a web URL (GitHub, GitLab, a raw file address, a Markdown link from an
  earlier reply) ended up where a file tool, an editor or the shell expected
  a pathname, turn it back into the real local filesystem path, retry once
  with the plain path, and check the file landed on disk. Refuses a path
  argument that still holds a link, and finds files stranded by a write to a
  garbled path.
triggers:
  - "use the local path not the link"
  - "turn this link into a local file path"
  - "open this github link in my checkout"
  - "the editor got a url instead of a path"
  - "passed a link as the file path"
  - "my edit saved under a weird folder"
  - "file not found with brackets in the path"
tools:
  - exec
  - read
mutating: false
proactive: event
env:
  - GSKILLS_LINK_ROOTS
---

# Outbound link unwrap: links out, paths in

When you show the user a file, you often write it as a link:
`[garden-plan.md](https://github.com/example-org/notes/blob/main/projects/garden-plan.md)`.
That string then sits in the conversation, and the next time you need the
file, it is the nearest thing that looks like its path. Passed to a file tool
it fails in one of three ways:

| Tool | What happens |
|---|---|
| a shell command | a syntax error at the `(` |
| read or edit | "no such file", with `[` and `https:/` inside the path |
| write | **no error**: it creates folders named `[projects`, `garden-plan.md](https:` and so on, writes the file deep inside them and reports success |

`https:/` with one slash is the tell: a web address went through path
handling.

Apply this to your own tool calls without being asked.

## The rule

Never put `[`, `](`, `http` or a backtick in a file path argument or an
unquoted shell word. Before a read, write, edit, `cat`, `grep` or `ls`, the
argument must be a plain local path.

```bash
G=skills/outbound-link-unwrap/scripts/path-guard.mjs
node $G check "<the argument you are about to pass>"   # exit 1 and the reason if it is not a plain path
node $G unwrap "<a link, an address or a path>"        # prints the local path
node $G unwrap "<link>" --json                         # also the repository, line number and whether the file exists
node $G scan-junk ~/notes                              # files stranded under folders named like links
```

`unwrap` takes a `[label](url)` link, a GitHub, GitLab or similar file
address (`.../blob/<branch>/path`, `.../-/blob/...`, raw file addresses), a
`https:/` address with a lost slash, backticks, angle brackets, quotes,
trailing punctuation, `#anchor`, `?query` and `:line` suffixes (the line
number comes back in `--json`). It refuses an address with a login in it and
never repeats one. It finds the local folder for a repository from
`GSKILLS_LINK_ROOTS`
(`github.com/owner/repo=/path/to/checkout;git.example.org/team/repo=/another/path`;
a bare `owner/repo=` key is read as GitHub) or, when you run it inside a
checkout, from that checkout's `origin` remote on the same host. A branch
name with slashes is resolved to the file that exists; when more than one
reading matches a file it refuses and lists them, so give the local path
instead. A link can't resolve to a path outside its checkout, symlinks
included. `--json` also returns the `ref` (branch or commit) the
link named: the file comes from your checkout as it is now, so when your
checkout is on another revision, line numbers may point somewhere else.

Use it inline so the tool never sees the wrapped form:

```bash
F=$(node $G unwrap '<link>') && head -30 -- "$F"
```

## Writes lie

A write to a garbled path reports success. So:

1. A success message is not evidence the file landed. If the path argument
   held `[`, `](` or `http`, treat the call as failed whatever it said.
2. After any write you are about to report, `ls` the real plain path and
   read its first lines before you tell the user it is saved.
3. After any session with a garbled-path error, run `scan-junk` on the
   folders you wrote to. The stranded content is intact. For each file, look
   at its real place (built as below) first: if nothing is there, copy it in
   and check it; if a file is there, compare the two and ask the user which
   to keep before replacing anything. Ask before you delete the junk
   folders too, in case they hold something else.

## When the link keeps coming back

Once a conversation holds several linked forms of a path, typing the bare
path stops working: generation fills the link back in, even right after you
noticed the problem. After the first garbled-path error, stop typing the
path whole. Build it from pieces:

```bash
D="$HOME/notes/projects"
F="$D/garden-plan"
F="$F.md"
ls -la -- "$F" && head -5 -- "$F"
```

Pass it to scripts as an argument (`python3 script.py "$F"`), not inline.

## The retry gate

A garbled argument is not a flaky tool. After one `(` syntax error, one "no
such file" whose path holds `[`, `](` or `http`, or one suspicious write
success: stop, unwrap or rebuild, and call the tool once with the plain path.
If it still fails, `ls` the parent folder; the file may really not be
there. See `tool-loop-breaker` for the general rule.

## Both directions

```
in  (before a tool call):   link or address -> path-guard unwrap -> local path
out (before you reply):     local path -> a link the user can click
```

The two run at opposite ends of a turn. Reaching for a link when you need a
path means you are going the wrong way.

## Hardening notes

- **Flag handling, URI schemes, and CommonMark links:** `scripts/path-guard.mjs` supports `--stdin` for untrusted arguments, rejects non-HTTP(S) schemes, maps GitHub/GitLab/Bitbucket Cloud URLs (including `refs/heads/...`, balanced parentheses, and CommonMark `[label](<path with spaces>)`), preserves `#` in real filenames and Next.js bracket routes, expands `~` roots, and enforces strict root containment without trusting Markdown link labels on non-repo URLs.
