# gskills checks

`node tools/check/run.mjs` runs every public check over the repository. It needs Node 20 or newer and nothing else; GBrain is used when it is installed. The checks use only synthetic test data, and they run in CI on every pull request (see [check.yml](../../.github/workflows/check.yml)).

```sh
node tools/check/run.mjs                    # every check; exits 1 and prints path:line for each finding
node tools/check/run.mjs --list-rules       # what each check does
node tools/check/run.mjs --only frontmatter # one check
node tools/check/run.mjs --require-gbrain   # fail if GBrain's own validator can't run (CI does this)
node tools/check/run.mjs --release          # also refuse a pre-release GBrain floor (release builds)
node tools/check/run.mjs --list-keys        # the environment variables each skill reads, found in its code
bun test test/check                         # the checks' own unit tests
```

## The checks

| Check | What it enforces |
|---|---|
| `contract` | [gskills.json](../../gskills.json) names the GBrain release gskills needs. While that floor is a pre-release, development runs pass and `--release` fails. |
| `frontmatter` | Every folder in `skills/` has a SKILL.md whose frontmatter parses, whose `name` matches the folder, with a real `description`, a clean `triggers` list and a valid `env` list. A skill with `proactive: session-start` must also carry `audience: owner`, and `audience` takes no other value. When GBrain is installed it also runs GBrain's own validator, `gbrain frontmatter validate`. |
| `helper-closure` | Every file a skill or a shared helper refers to exists in the tree: imports, file reads, scripts it runs, shell `source` lines, `config/` paths and paths named in SKILL.md, followed from helper to helper. A reference that leaves the repository fails too. |
| `link-closure` | Every relative link in a Markdown file points at something that exists. |
| `skill-local-refs` | Quiet-when-in-doubt check for relative Markdown links and local asset/script paths inside each skill's own directory (`skills/<skill>/`). Ignores URLs, `#anchors`, fenced code blocks, cross-skill `../` links, and template placeholders (`<foo>`, `{bar}`, `$VAR`), and refuses symbolic-link targets. |
| `gfm-tables` | Checks GFM tables in maintained skill Markdown files (`skills/*/SKILL.md`, `skills/*/references/*.md`, and other non-`evals/` skill docs, skipping locked upstream GBrain skills) for unescaped pipe characters inside inline code spans and inconsistent header/delimiter/body column counts. |
| `env-keys` | The environment variables a skill reads are found by reading its code and the helpers it reaches. Its SKILL.md `env` list must name exactly those. |
| `sensitive-data` | No token or key shapes, private keys, hard-coded secrets, email addresses, phone numbers, IP addresses or personal home-folder paths. Examples use reserved values: `example.com`, `555-01xx` numbers, `192.0.2.x` addresses, `/home/user`. |
| `owner-phrasing` | Skills are written for any user, so no text talks about one particular person's family, staff, accounts or life. |
| `dated-incident` | Skills state rules, not stories: no dated account of something that once went wrong. The changelog is exempt. |
| `content-policy` | The kinds of skill gskills does not ship (below). |
| `install-sets` | [sets.json](../../sets.json) puts every folder in `skills/` in exactly one set, names only skills that exist, gives each set a one-line description, and keeps skills that levels.json pins and skills copied from GBrain in the default set. |
| `eval-and-research-hygiene` | Ensures no `evals/` paths leak into installed skill docs, scripts, or root manifests, `RESEARCH.md` lives only at `skills/<slug>/RESEARCH.md` (never under `references/` or `sections/`) and passes schema/allowlist validation, `skills/<slug>/evals/` holds no symlinks, `SKILL.md` fixtures, secrets, or private host data, and `skills/<slug>/evals/precheck.mjs` (and its relative imports) follows the offline dual-mode (`static`/`grade`) contract. |
| `action-pins` | Every GitHub Action a workflow or composite action (any `action.yml`) uses is pinned by a full 40-character commit, with its version in a comment, so a moved tag can't change which action code CI runs. [Dependabot](../../.github/dependabot.yml) proposes updates. `docker://` images and the tool versions an action installs are out of its scope. |
| `release-manifest` | Runs only with `--manifest FILE`: the release manifest is byte for byte what [tools/release/manifest.mjs](../release/manifest.mjs) builds from this tree, so every included file, set and skill digest matches. A stale one fails with `GSKILLS_CHECK_MANIFEST_STALE`, naming each file that differs, and so does any manifest checked in a tree with uncommitted changes. CI builds one from every pull request's tree and checks it. See [the release manifest](../../docs/release-manifest.md). |
| `catalog` | [docs/catalog.md](../../docs/catalog.md) is exactly what `node tools/catalog/build.mjs` writes from sets.json, levels.json and each skill's frontmatter. After adding or changing a skill or a set, run that command and commit the result. |
| `jobs` | [docs/jobs.md](../../docs/jobs.md) is exactly what `node tools/jobs/build.mjs` writes from [tools/jobs/jobs.json](../jobs/jobs.json), sets.json, docs/catalog.md and each listed skill's SKILL.md: only jobs whose skill ships, each with its install command. After changing any of them, run that command and commit the result. |
| `guard` | [guard.json](../../guard.json), the list of tools that ask first in Claude Code, names only tools found in the captured tool list of the MCP server family it cites (under [test/guard/fixtures/families](../../test/guard/fixtures/families/)), at the version it cites, with no name both guarded and never guarded, and a made-up call fixture for each class it guards. [docs/guarded-tools.md](../../docs/guarded-tools.md) is exactly what `node tools/guard/build.mjs` writes from it; after changing guard.json, run that command and commit the result. See [the guard](../../docs/guard.md). |
| `issue-form` | [.github/ISSUE_TEMPLATE/wrong-skill.yml](../../.github/ISSUE_TEMPLATE/wrong-skill.yml), the public form for reporting a wrong or missing skill, is exactly what `node tools/issue-form/build.mjs` writes: an invented example and fixed public fields, never resolver output. After changing sets.json or the GBrain skill list, run that command and commit the result. |
| `contract-lines` | Every sealed case (`cases/<skill>/sealed.manifest.json`) has a `contract-lines.json`. Every `cases/<skill>/contract-lines.json` is valid JSON matching the eval runner's schema (`id`, `file`, `text`, `text_sha256`), its skill files exist under `skills/<skill>/`, every recorded line still matches its cited passage (catching weakened, edited, shifted or removed obligations), and no extracted contract line in `skills/<skill>/` is missing from it. See [cases/README.md](../../cases/README.md). |
| `install-profile` | No raw `install_profile ===` or `!==` comparisons in `lib/install/` or `lib/follow/` outside [lib/install/profile.mjs](../../lib/install/profile.mjs), keeping the three-profile model (`standalone`, `gbrain`, `remote`) centralized. |
| `page-types` | Every `maintained_in: "gskills"` skill (skipping skills whose `coverage/gbrain-skills.json` entry has `disposition: "move"` and `maintained_in !== "gskills"`; their byte identity with upstream GBrain is checked separately by `coverage/identity.ts`) emits only the 20 canonical `gbrain-base-v2` user-authored `type:` values (never ad-hoc types or the 8 engine-only types), and every meeting-creating skill documents structured `attendees:` YAML wikilinks (`- "[[people/<slug>]]"`) with link-only body attendee lines. |

## What gskills will not ship

gskills is a set of skills for a personal agent. It leaves out skills built for any of these:

- working out who a person is from a photo, handle or account, taking away the cover of people who write without their names, or compiling files on individuals;
- getting around paywalls, logins, captchas, bot checks or a sharer's download limits, or taking books and papers from sites that copy them without the publisher's permission;
- picking models whose safety training was taken out, or switching models to get past safety refusals;
- hiding from readers or from detection tools that a text was written by AI;
- making screenshots, mastheads or quotes that were never real look real;
- an agent widening its own access, permissions or keys;
- reading or monitoring other people's private messages;
- bundling song lyrics, book text or other writing gskills has no licence for.

The `content-policy` check catches the plain cases. Its rules are in [lib/content-policy.mjs](../../lib/content-policy.mjs), which gskills also uses to check a skill someone else wrote before it can load, and which is the one file the check skips. Each skill is also read by people before it ships, because no pattern list can judge purpose.

## Codes

Newer checks start their message with a stable code, so a script can match on it. The line keeps the `path:line  rule  message` shape every check prints.

### gskills_check_action_not_pinned

`GSKILLS_CHECK_ACTION_NOT_PINNED`: a workflow uses an action by tag or branch (`actions/checkout@v4`), which its owner can move to different code. The message gives the tag it found and, when the check can look it up with `git ls-remote`, the exact line to write: `uses: actions/checkout@<40-character commit> # v4`. Offline, it prints the `git ls-remote` command that finds the commit instead, and says which line of its output to copy. Dependabot keeps the pins current.

`GSKILLS_CHECK_ACTION_VERSION_MISSING`: the action is pinned by commit but the line has no `# <version>` comment after it. Add the version that commit is, so readers and Dependabot can see it.

### gskills_check_contract_lines

`GSKILLS_CHECK_CONTRACT_LINES_SCHEMA`: a `cases/<skill>/contract-lines.json` file is missing for a sealed case (`cases/<skill>/sealed.manifest.json`), is a symbolic link (or `cases/`, `cases/<skill>/` or `cases/<skill>/sealed.manifest.json` is one), is unreadable (or `cases/` is), is invalid JSON, is not a non-empty array of objects, has a duplicate or malformed `id` (including an id whose stem does not match its `file`), cites an unsupported file path, has an empty `text`, or carries a `text_sha256` that is not 64 lowercase hex characters or does not match `sha256(text)`.

`GSKILLS_CHECK_CONTRACT_LINES_MISSING_SKILL`: `skills/<skill>/SKILL.md` (or a `sections/` / `references/` folder or file under `skills/<skill>/`) is missing, unreadable, or a symbolic link.

`GSKILLS_CHECK_CONTRACT_LINES_DRIFT`: a recorded entry in `cases/<skill>/contract-lines.json` no longer matches `skills/<skill>/` at its cited line because the line was weakened, edited, shifted to another line, moved to another file, downgraded out of contract status, or removed. Diagnostics report the location, id, category change and sha256 prefix without echoing source text. Restore the contract line or rebuild `cases/<skill>/contract-lines.json` as documented in [cases/README.md](../../cases/README.md).

`GSKILLS_CHECK_CONTRACT_LINES_UNREGISTERED`: `skills/<skill>/` contains a contract line (`must`, `never`, `stop`, `prohibition`, `ask`, or `output`) that is not recorded in `cases/<skill>/contract-lines.json`. Rebuild `cases/<skill>/contract-lines.json` after intentional skill edits.

### composes

Every `composes` finding prints its stable sub-code alongside `actual`, `expected`, and `fix`:

- `composes/alias-uses`: frontmatter uses deprecated `uses:` instead of canonical `composes:` (`fix: rename uses: to composes:`).
- `composes/schema` / `composes/duplicate`: invalid `composes:` structure, >8 entries, invalid slug/mode/sections/role, or repeated target.
- `composes/dangling` / `composes/deprecated`: target skill does not exist or is marked `deprecated: true`.
- `composes/cycle`: 3-color DFS found a dependency cycle in the graph.
- `composes/depth` / `composes/children` / `composes/tokens`: transitive depth exceeds 2, unique descendants exceed 6, or required closure body tokens exceed 6,000.
- `composes/section-missing`: a `sections:` entry does not match any Markdown heading in the target `SKILL.md`.
- `composes/set-closure`: a `default` skill requires an optional-set skill, or an optional-set skill requires a skill from a different optional set.
- `composes/brain-mode-closure`: a `brain_mode: none` or `optional` skill requires a `brain_mode: required` skill.
- `composes/audience-closure` / `composes/trust-boundary`: a non-owner skill requires an `audience: owner` skill, or a read-only (`mutating: false`) skill requires a `mutating: true` skill.
- `composes/prose-drift`: an explicit `## Composed Skills` section omits a required dependency declared in frontmatter.
- `composes/duplication`: a parent skill duplicates normative rules already owned by its composed child.

## Confirmed exceptions

When a finding is checked by hand and is harmless, add it to [allow.json](allow.json) with the rule, the path (a folder path ending in `/` covers the folder) and a reason of at least ten characters. Real secrets and real contact details are never allowed: remove them.

For the `composes` rule, `allow.json` entries are strictly scoped: only `{ "rule": "composes", "code": "composes/duplication", "path": "skills/<parent>/SKILL.md", "child": "<child>", "reason": "..." }` is accepted. Broad path-only entries or exemptions for `composes/cycle`, `composes/dangling`, or any other `composes/*` sub-code are rejected.
