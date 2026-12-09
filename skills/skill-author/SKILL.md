---
name: skill-author
version: 1.0.0
description: |
  Author and factor composable agent skills cleanly. Separates reusable
  domain-law leaf skills from workflow and generator parent skills, wires
  canonical composes: frontmatter with verified section anchors, avoids
  normative rule duplication, and validates the dependency graph with the
  bundled offline checker plus gskills mine lint, skills tree, and skills resolve.
triggers:
  - "author a composable skill"
  - "factor this skill into composable skills"
  - "split this skill into base standard and workflow"
  - "add composes frontmatter to this skill"
  - "design a domain-law skill and generator skill"
  - "write a reusable domain-law skill"
tools:
  - read
  - write
  - edit
  - exec
mutating: true
proactive: on-request
---

# Author and factor composable skills

Design, split, and verify composable agent skills so shared domain rules live
in one authoritative leaf skill and workflow or generator skills compose them
without copy-pasting rules. Works standalone on Claude Code, Codex, Hermes,
OpenClaw, Grok Build, and Muse Code with Node.js 20.11+ or Bun 1.4+.

Resolve the bundled offline validator relative to this skill's installed folder
(never assume a repository checkout):

```bash
V="<this-skill-dir>/scripts/validate-compose.mjs"
node "$V" --help
```

## Where it stops

- Never split a skill purely for symmetry. Keep rules inline when they are
  under 300 tokens, used by only one workflow, and never queried standalone.
- Never copy-paste normative tables, tolerances, or checklists from a composed
  leaf skill back into a parent workflow skill.
- Never use the deprecated `uses:` frontmatter key; always declare canonical
  `composes:`.
- Never write credentials, API keys, tokens, or real personal contact data into
  skills, specs, or test fixtures (use synthetic `example.com`, `555-01xx`,
  and `192.0.2.x` placeholders).
- Never bypass a failing closure check by weakening `audience: owner`,
  `mutating:`, set boundaries, or `brain_mode` constraints.

## Phase 1: Decide whether to factor or keep inline

Apply this split threshold before creating a second skill folder:

| Signal | Keep as one skill | Factor into Leaf + Parent |
|---|---|---|
| Shared rule volume | < 300 tokens | >= 300 tokens of normative rules, tables, or formulas |
| Reuse surface | Used by 1 workflow only | Used by >= 2 workflows OR queried directly for standalone audits/Q&A |
| Change cadence | Rules and script change together | Domain standard evolves independently of rendering or pipeline scripts |
| Mutation boundary | Single read/write lifecycle | Read-only rules (`mutating: false`) separated from writing/generating pipeline (`mutating: true`) |

If the work is turning a user's ad-hoc recurring routine (apps, triggers,
idempotency locks, dry-run staging) into an event-driven automation, use
`automate-workflow` instead of `skill-author`.

## Phase 2: Structure the two skill roles

### 1. Domain-Law Leaf Skill (reusable standard)

- Set `mutating: false` and `tools: [read]` (unless it ships a read-only
  checker script needing `exec`).
- Write calibrated standalone `description` and `triggers` for direct
  domain audits, reviews, and Q&A so the leaf routes on its own without loading
  any parent generator.
- Use numbered ATX headings (`## §1 ...`, `## §2 ...`, ...) outside fenced
  code blocks so parents can pin stable section anchors.
- Add a `## Composability Contract` section stating:
  1. What normative rules this leaf owns.
  2. Which sections callers should pin in `composes[].sections`.
  3. That callers must not duplicate its tables or rules.
  4. That the leaf operates standalone on direct domain queries.

### 2. Workflow / Generator Parent Skill

- Own pipeline orchestration, scripts, input/output schemas, deterministic
  linters, and visual or functional verification loops.
- Declare `composes:` in YAML frontmatter using either form:

```yaml
# Compact slug shorthand (defaults to mode: required)
composes:
  - open-drafting-standard
```

```yaml
# Structured dependency contract (recommended for domain-law standards)
composes:
  - skill: open-drafting-standard
    mode: required
    sections:
      - "§1"
      - "§4"
    role: "normative drafting and tolerance rules"
```

- Add a short `## Composed Skills` section in the body naming every
  `mode: required` dependency and its pinned sections. This keeps hookless
  harnesses (Grok Build, Muse Code) explicit and satisfies
  `composes/prose-drift`.
- Keep parent prose strictly focused on pipeline steps and verification.
  Duplication checks reject `>= 15%` 5-gram overlap or `>= 3` shared
  normative lines against any composed child.

## Phase 3: Enforce graph, closure, and routing invariants

Check every invariant before validating:

1. **Schema & limits:** Up to 8 direct entries in `composes:`, valid kebab-case
   slugs (or `namespace:slug`), no duplicate targets (including `gsk:`
   aliases), and acyclic DAG only (zero self, 2-node, or cross-edge cycles).
2. **Budgets:** Keep transitive depth `<= 2` (OpenClaw `<= 1`), unique
   transitive dependencies `<= 6` (OpenClaw `<= 2`), and required closure
   token estimate `<= 6,000` tokens.
3. **Section anchors:** Every entry in `sections:` (`"§1"`, `"section-1"`,
   or heading slug) must match an actual ATX heading outside code fences in the
   target `SKILL.md`.
4. **Closure boundaries (for `mode: required`):**
   - **Set closure:** Both skills live in the same optional set, or the child
     lives in `default`. A `default` skill may only require `default`
     skills. Use `mode: optional` across unrelated optional sets.
   - **Brain mode:** A standalone-eligible parent (`brain_mode: "none"` or
     `"optional"`) cannot require a `brain_mode: "required"` child.
   - **Audience:** A general-audience parent cannot require an
     `audience: owner` child.
   - **Mutation:** A read-only parent (`mutating: false`) cannot require a
     `mutating: true` child.
5. **BM25F routing-prefix invariance (when editing an existing skill):**
   Keep an existing skill's calibrated `description`, `triggers`, and first
   4,096 UTF-8 bytes of body text byte-identical when appending `composes:`
   factoring guidance, unless you are intentionally running a counted routing
   recalibration.

## Phase 4: Validate deterministically

Run the bundled offline validator first, then run the installed `gskills`
inspection commands:

```bash
# 1. Validate a single skill against sibling/installed targets (or an entire folder)
node "$V" ./path/to/my-parent --skills-root ./path/to/skills --json

# 2. When authoring inside a gskills catalog repo, pass sets.json and brain-modes.json
node "$V" <repo>/skills/my-parent --skills-root <repo>/skills \
  --sets <repo>/sets.json --brain-modes <repo>/brain-modes.json --strict-alias --json

# 3. Run canonical skill folder lint (if gskills CLI is installed)
gskills mine lint ./path/to/my-parent

# 4. Inspect the resolved DAG and token budget (strictly read-only)
gskills skills tree my-parent --dir ./path/to/skills --json
gskills skills resolve my-parent --dir ./path/to/skills --json

# 5. Verify standalone leaf routing vs composed parent routing
gskills skills resolve --text "<direct domain query>" --dir ./path/to/skills --json
gskills skills resolve --text "<parent generator query>" --dir ./path/to/skills --json
```

Confirm **0 errors** and **0 warnings** before shipping. Verify that direct
domain queries activate the leaf skill alone without pulling in the parent
generator, and parent workflow queries expand the required leaf automatically.

## Hardening notes

- **Scope & anti-triggers:** Standalone (Node.js 20.11+ / Bun 1.4+). Use when
  authoring, splitting, or validating composable `composes:` skills. Not for
  scaffolding event-driven personal workflow automations with claim locks and
  precheck scripts (`automate-workflow`), auditing missing promised scripts
  across existing skills (`skill-promise-audit`), or managing scheduled cron
  jobs (`cronify`).
- **Honest fallback:** `scripts/validate-compose.mjs` dynamically loads
  `lib/compose-check.mjs` when inside a `gskills` checkout or installation.
  If invoked outside a `gskills` install, it runs a bounded portable subset
  and reports `canonical_engine: "unavailable"` explicitly rather than
  claiming canonical parity.

## Deep-Dive Provenance Trigger

When authoring or factoring a normative leaf skill distilled from verified source atoms or technical handbooks (such as personal skills emitted by `book-to-skills`), keep routine rules compact (`40–100` lines) and include a `## Deep-Dive Provenance Trigger` section that defines exact three-tier escalation:

1. **Tier 1 (Shallow rule — 0 extra hops):** Answer routine in-envelope checks directly from the numbered `§1..§N` rules and stated operating conditions in `SKILL.md`.
2. **Tier 2 (Digest escalation):** Escalate to the recorded `digest_slug` (e.g. `media/books/<shelf>/<slug>` or standalone `digests/`) when the task crosses multiple chapters, weighs competing trade-offs, or approaches the rule's stated envelope boundary.
3. **Tier 3 (Verbatim source trace):** Escalate via `book-queue --trace <atom-json>` (or the linked knowledge store's page reader + `original_source_ref` / `source_offset`) whenever the user asks *"why?"*, surfaces a contradiction between rules, or needs the exact derivation or source wording.

Store atom-to-rule provenance links inside a co-located inert `provenance.json` manifest under the distilled skill's references folder (carrying `original_source_sha256`, `normalized_sha256`, `atoms_verified`, and `source_atoms`) rather than inventing unadmitted YAML frontmatter keys in `SKILL.md`.
