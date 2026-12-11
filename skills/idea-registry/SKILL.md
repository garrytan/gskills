---
name: idea-registry
version: 1.0.0
description: "Maintain an IDEA_REGISTRY.md per project: numbered, dated, sourced feature ideas moving from idea to specced, in progress, shipped or rejected, reconciled against releases."
triggers:
  - "idea registry"
  - "idea_registry"
  - "feature idea list"
  - "log a feature idea"
  - "which ideas shipped"
mutating: true
writes_pages: true
writes_to:
  - projects/
proactive: on-request
hardening_docs:
  - hardening.md
---

# Idea registry

Feature ideas arrive in conversations, issues, posts and meetings, and most are forgotten by the next week. A registry per project keeps them in one place, with where each came from and what became of it.

## Where registries live

- `$BRAIN_DIR/projects/<project>/IDEA_REGISTRY.md` for every project tracked in the notes.
- `IDEA_REGISTRY.md` at the root of an active repository, when the user wants it there too. Keep the two in step; the notes copy is the main one. A repository copy may be read by others: before writing to it, show the rows you will add and leave out links to private meetings or conversations.

## Saving

Saving to the brain can cost money. GBrain's fact extraction is on by default: when GBrain has a key for a chat model (Anthropic, OpenAI or a provider you set up), each page you write or change can start a paid model call that reads the new text. `gbrain config set facts.extraction_enabled false` turns it off for the whole brain. So before the first save in a session, tell the user that and ask once; after a yes, save without asking again. A yes that starts a routine (a scheduled job or a standing request) covers that routine's saves. Otherwise, when nobody is there to answer, don't save: list what you would have saved in your report. To add to a page that already exists, append to it (`append_page`) instead of replacing it, unless this skill says otherwise.

## Template

```markdown
# Idea registry: <Project>

> Feature ideas, requests and inspiration, captured before they get lost.
> Status: idea | specced | in progress | shipped | rejected

## Active
| # | Idea | Source | Date | Status | Notes |
|---|------|--------|------|--------|-------|
| 1 | Export a week of notes as one PDF | conversation | YYYY-MM-DD | idea | |

## Shipped
| # | Idea | Source | Shipped in | Date |
|---|------|--------|-----------|------|

## Rejected or deferred
| # | Idea | Source | Reason | Date |
|---|------|--------|--------|------|
```

## Adding an idea

1. Search the registry first; if the idea is already there, add the new source to its notes instead of a duplicate row.
2. Give it the next number (numbers are never reused).
3. Write it as something a developer could act on, in one line.
4. Cite the source: a conversation date, an issue or pull request link, a meeting page.
5. Status `idea` unless the user says otherwise.

When the user mentions an idea in passing ("it would be nice if ..."), offer to log it; when they say "add that", just do it.

## Moving ideas along

- `idea` to `specced`: a spec exists (for example a page from the `brain-plan` skill); link it in Notes.
- `specced` to `in progress`: someone started; link the branch or pull request.
- Shipped: move the row to Shipped with the version or pull request.
- Rejected or deferred: move it with a one-line reason (deferred means "not now", rejected means "no"). Keep its number and source. Rejected ideas stay, so they are not re-proposed without new arguments.

## Reconciling with what was built

On request, or after a release: read the project's README, changelog, release notes and recent `git log`, and compare. Move anything that shipped; add shipped features that were never registered to Shipped, marked "not registered beforehand". Report what moved in a few lines.

See [hardening.md](hardening.md).
