---
name: brain-storage
version: 1.0.0
description: |
  Choose the storage tier for a file (git, database-only, or an S3-compatible
  bucket fetched on demand) and upload, fetch, link and cache-evict through one
  script. Scoped to GBrain notes and attachments; not for general cloud-app
  bucket administration, off-machine cold backups (use archive-data), or
  rewriting git history (use git-history-scrub).
triggers:
  - "brain storage tier"
  - "storage tier for my brain"
  - "notes repo too big"
  - "gbrain db-only tier"
  - "restore-only brain pages"
  - "upload brain media to bucket"
  - "evict brain storage cache"
tools:
  - exec
  - read
  - edit_page
mutating: true
writes_pages: true
env:
  - GSKILLS_MEDIA_BASE_URL
  - GSKILLS_STORAGE_ACCESS_KEY_ID
  - GSKILLS_STORAGE_BUCKET
  - GSKILLS_STORAGE_CACHE
  - GSKILLS_STORAGE_ENDPOINT
  - GSKILLS_STORAGE_REGION
  - GSKILLS_STORAGE_SECRET_ACCESS_KEY
  - GSKILLS_STORAGE_SESSION_TOKEN
  - GSKILLS_STORAGE_VIRTUAL_HOST
proactive: on-request
credentials:
  - provider: s3_storage_access_key
    kind: api_key
    scopes:
      - storage:rw
    mutating: true
    offline_capable: false
    via: direct
    env_fallback: GSKILLS_STORAGE_ACCESS_KEY_ID
  - provider: s3_storage_secret_key
    kind: api_key
    scopes:
      - storage:rw
    mutating: true
    offline_capable: false
    via: direct
    env_fallback: GSKILLS_STORAGE_SECRET_ACCESS_KEY
  - provider: s3_storage_session_token
    kind: bearer
    scopes:
      - storage:rw
    mutating: true
    offline_capable: false
    optional: true
    via: direct
    env_fallback: GSKILLS_STORAGE_SESSION_TOKEN
---

# Brain storage: three tiers

Not everything in a personal knowledge base belongs in git. Put editable notes in git, bulk machine-generated pages in GBrain's database-only tier, and large media binaries in a private S3-compatible bucket so the notes repository stays fast.

## What it needs

- Node.js 20.11+ and the intact skill layout (`<this skill's folder>/scripts/store.mjs` imports `lib/env.mjs` and `lib/storage.mjs`).
- Linked GBrain via MCP (`edit_page`) or local `gbrain` CLI (`BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"`). Note that `scripts/store.mjs` itself needs only Node and bucket environment variables (and `link` needs only `GSKILLS_MEDIA_BASE_URL` when configured).
- **Size limit:** `store.mjs` buffers a single HTTP PUT/GET in memory and enforces a **256 MiB** single-file ceiling on `put` (avoid `get` on multi-GB objects uploaded by other clients). For multi-GB video/audio folders or cold backups, use `archive-data` (restic) or a multipart S3 CLI (`aws s3 cp`).

## The tiers

| Tier | What lives there | In git? | On disk? | Get it back with |
|---|---|---|---|---|
| **Notes repository** | pages edited over time: people, companies, concepts, projects, decisions | yes | always | `gbrain get <slug>`, git history |
| **Database only** | bulk machine-written pages: saved posts, transcripts, raw exports | no (declared in `gbrain.yml`) | as a cache | `gbrain export --restore-only` |
| **Bucket** | large binaries (1 MB to 256 MiB via `store.mjs`): audio clips, PDFs, design files, image sets | never | fetched on demand | `node "<this skill's folder>/scripts/store.mjs" get <key> --sha256 <hash>` |

Small images under ~1 MB that belong on a page sit in the repository under `attachments/<page-slug>/`; see `brain-image-embed`.

## Notes repository and database-only pages

Declare database-only folders under `storage: db_only:` in `$BRAIN_DIR/gbrain.yml` (see GBrain's `docs/storage-tiering.md`). `gbrain sync` keeps them out of git via `.gitignore` while keeping the database copy authoritative; listing a folder only in `.gitignore` without `storage: db_only:` is not a storage tier and risks losing pages. Check counts and missing local files with `gbrain storage status` and `gbrain sources status`. Restore missing database-only files on a fresh clone with:

```bash
BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"
[ -n "$BRAIN_DIR" ] && [ -d "$BRAIN_DIR" ] || { echo "BRAIN_DIR missing" >&2; exit 1; }
gbrain export --restore-only --repo "$BRAIN_DIR" --dir "$BRAIN_DIR"
```

Add `--source <id>` on a multi-source brain. Before moving an existing folder out of git, show the folder, file count, and proposed `gbrain.yml` lines, confirm every page is in the database (`gbrain storage status`), and wait for explicit approval before running `gbrain git commit-push --untrack -m "<message>" -- <dir>`.

## The bucket

Works with any HTTPS S3-compatible storage service (Amazon S3, Cloudflare R2, Supabase Storage, or another private S3-compatible service; plain HTTP endpoints are refused except loopback). Set `GSKILLS_STORAGE_ENDPOINT`, `GSKILLS_STORAGE_BUCKET`, `GSKILLS_STORAGE_ACCESS_KEY_ID`, and `GSKILLS_STORAGE_SECRET_ACCESS_KEY` (plus optional `GSKILLS_STORAGE_REGION`, `GSKILLS_STORAGE_SESSION_TOKEN`, or `GSKILLS_STORAGE_VIRTUAL_HOST=1`). Keep the bucket private.

```bash
S="<this skill's folder>/scripts/store.mjs"
node -e 'const c=require("crypto"),f=require("fs");console.log(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' ~/Downloads/board-call.m4a
node "$S" put ~/Downloads/board-call.m4a recordings/2026/board-call.m4a      # refuses overwrite without --replace
node "$S" get recordings/2026/board-call.m4a --sha256 <recorded-sha256>      # downloads to 0600 cache & verifies SHA-256
node "$S" link recordings/2026/board-call.m4a --expires 3600                 # stable URL if GSKILLS_MEDIA_BASE_URL set, else signed URL
node "$S" evict --max-mb 5000                                                # trim oldest cached downloads
```

- **Keys:** forward-slash relative paths `<category>/<page-slug>/<file>` (backslashes refused; use the page's `storage_prefix` frontmatter if present).
- **Output, Links & Exit codes:** `put` prints `{"ok": true, "key": "<key>"}` (never secrets). `link` validates HTTPS (or loopback `localhost`/`127.0.0.1`/`[::1]`) on `GSKILLS_MEDIA_BASE_URL` and `GSKILLS_STORAGE_ENDPOINT`, using `GSKILLS_MEDIA_BASE_URL` without requiring bucket credentials when set; otherwise it mints a signed URL (default `3600` s, max `604800` s) — hand signed links only to the user and never paste them into a page. Exit codes: `0` success (or `--help`), `1` object already exists (needs `--replace`), transfer failure, or `--sha256` mismatch, `2` usage error, bad key, non-HTTPS endpoint, or missing settings.
- **Cache:** downloads go to `GSKILLS_STORAGE_CACHE` (default `~/.cache/gskills/storage`, dirs `0700`, files `0600`), namespaced by endpoint/bucket/region/key hash. Pass `--sha256 <hash>` to `get` to detect corruption or remote replacement automatically; `evict` deletes only the oldest files inside managed hash folders.

## Record where it went

Saving to the brain can cost money. GBrain's fact extraction is on by default: when GBrain has a key for a chat model (Anthropic, OpenAI, or a provider you set up), each page you write or change can start a paid model call that reads the new text. `gbrain config set facts.extraction_enabled false` turns it off for the whole brain. Before the first save in a session, tell the user that and ask once; after a yes, save without asking again (a yes that starts a routine covers that routine's saves; if nobody is there to answer, don't save and report what you would have saved).

Add the bucket key and SHA-256 hash to the referencing page's YAML frontmatter in place — via MCP `edit_page`, or on CLI-only hosts by editing `$BRAIN_DIR/<page>.md`, committing that file, and running `gbrain sync --no-pull --no-embed`:

```yaml
storage_path: recordings/2026/board-call.m4a
storage_sha256: <64-char sha256 hex of the original>
```

For off-machine folder archives and verified backups, use `archive-data` (and `restore-data` to retrieve them), or follow [../_brain-filing-rules.md](../_brain-filing-rules.md) for `.redirect.yaml` pointers.

## What it does on its own, and what it asks

- **On its own:** recommend tiers for new files, fetch already-stored files (`get --sha256`), and trim the local cache (`evict`).
- **Asks once, then keeps doing it:** uploading new files to the user's configured bucket (confirm the bucket on first use) and the first brain page write in a session.
- **Asks first:** moving existing folders between tiers, overwriting (`--replace`) or deleting anything in the bucket, and making any object public.
- **Never:** prints storage credentials, overwrites an existing key without approval, uses non-HTTPS remote endpoints, or pastes expiring signed links into pages.
