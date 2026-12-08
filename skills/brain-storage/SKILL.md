---
name: brain-storage
version: 1.0.0
description: |
  Choose the storage tier for a file (git, database-only, or an S3-compatible
  bucket fetched on demand) and upload, fetch, link and cache-evict through one
  script.
triggers:
  - "storage tier"
  - "s3 bucket"
  - "large binaries"
  - "git repo too big"
  - "restore-only"
  - "lazy fetch"
  - "bucket upload"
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

Not everything in a personal knowledge base deserves the same home. Version control is right for pages people edit over time and wrong for a hundred thousand machine-written transcripts or a folder of video. Put each kind of file in the tier that suits it, and record where it went, so nothing is lost and the notes repository stays fast.

## The tiers

| Tier | What lives there | In git? | On disk? | Get it back with |
|---|---|---|---|---|
| **Notes repository** | pages people or agents edit over time: people, companies, concepts, projects, decisions | yes | always | `gbrain get <slug>`, the file, git history |
| **Database only** | bulk pages a script writes once: saved posts, article captures, transcripts, raw exports | no (ignored) | as a cache | `gbrain export --restore-only` |
| **Bucket** | large binaries: recordings, video, big PDFs, design files, image sets | never | fetched when needed | `node skills/brain-storage/scripts/store.mjs get <key>` |

Rules of thumb:
- Would you want to see who changed it and when? Notes repository.
- Will a script produce a thousand of these? Database only.
- Over about 1 MB and needed only when processing it? Bucket.

Small images that belong on a page (under about 1 MB) can sit in the repository next to the page; see `brain-image-embed`.

## Notes repository and database-only pages

Database-only folders are declared under `storage: db_only:` in the notes repository's `gbrain.yml` (see GBrain's `docs/storage-tiering.md`). `gbrain sync` then keeps them out of git through `.gitignore` and keeps the database copy as the real one; a folder that is only listed in `.gitignore`, without the declaration, is not a storage tier and its pages can go missing. `gbrain storage status` reports page counts and disk use per tier and lists database pages whose file is missing on disk. After a fresh clone or a wiped disk, `gbrain export --restore-only --repo "$BRAIN_DIR" --dir "$BRAIN_DIR"` writes the missing database-only files back (output goes to `--dir`, which defaults to `./export`; add `--source <id>` on a brain with several sources). `gbrain sources status` shows sync lag and failures per source.

When the repository gets slow (tens of thousands of files, slow `git status`), look for bulk folders that should move to database only. Moving a folder out of git is a change to the user's setup: show the folders, file counts and the `gbrain.yml` lines you would add, confirm every page in them is in the database (`gbrain storage status`), and wait for a yes. Untrack with `gbrain git commit-push --untrack -m "<message>" -- <dir>`, which keeps the files on disk.

## The bucket

Any storage service that speaks the S3 protocol works (Amazon S3, Cloudflare R2, Supabase Storage, MinIO and others). Set `GSKILLS_STORAGE_ENDPOINT`, `GSKILLS_STORAGE_BUCKET`, `GSKILLS_STORAGE_ACCESS_KEY_ID` and `GSKILLS_STORAGE_SECRET_ACCESS_KEY` (and `GSKILLS_STORAGE_REGION`, `GSKILLS_STORAGE_SESSION_TOKEN` or `GSKILLS_STORAGE_VIRTUAL_HOST=1` if your service needs them). Keep the bucket private.

```bash
node skills/brain-storage/scripts/store.mjs put ~/Downloads/board-call.m4a recordings/2026/board-call.m4a   # refuses to replace an existing key without --replace
node skills/brain-storage/scripts/store.mjs get recordings/2026/board-call.m4a     # downloads once, then serves the cached copy
node skills/brain-storage/scripts/store.mjs link recordings/2026/board-call.m4a --expires 3600
node skills/brain-storage/scripts/store.mjs evict --max-mb 5000                  # trim the cache, oldest first
```

- **Keys** are relative paths: `<category>/<page-slug>/<file>`. Use the page's `storage_prefix` frontmatter when it has one.
- **Links.** `put` prints only the key. If you run a file proxy or CDN in front of the bucket that checks access, set `GSKILLS_MEDIA_BASE_URL` and `link` gives a stable link. Otherwise `link` gives a signed link that works for anyone holding it until it expires (one hour by default, at most 7 days): hand it only to the user, never paste it into a page, and make a fresh one when needed.
- **Cache.** Downloads go to `GSKILLS_STORAGE_CACHE` (default `~/.cache/gskills/storage`). `evict` deletes the oldest downloads in the cache's own folders and leaves any other file there alone; so does `put`, which drops only the cache's own copies of the key it replaced. Delete a file when you are done processing it, or run `evict`.

## Record where it went

Every file moved to the bucket gets a line on the page that uses it:

```yaml
storage_path: recordings/2026/board-call.m4a
storage_sha256: <hash of the original>
```

For archives and backups, register a card on GBrain's storage shelf as its `storage-manifest` skill describes, so a later restore can find it.

## What it does on its own, and what it asks

Saving to the brain can cost money. GBrain's fact extraction is on by default: when GBrain has a key for a chat model (Anthropic, OpenAI or a provider you set up), each page you write or change can start a paid model call that reads the new text. `gbrain config set facts.extraction_enabled false` turns it off for the whole brain. So before the first save in a session, tell the user that and ask once; after a yes, save without asking again. A yes that starts a routine (a scheduled job or a standing request) covers that routine's saves. Otherwise, when nobody is there to answer, don't save: list what you would have saved in your report. To add to a page that already exists, append to it (`append_page`) instead of replacing it, unless this skill says otherwise.

- **On its own:** choose the tier for new files, fetch files the user already stored, and clean the cache.
- **Asks once, then keeps doing it:** uploading new files to the user's own bucket. Confirm the bucket the first time; after that, uploads to it are part of the user's setup.
- **Asks first:** moving existing folders between tiers, replacing or deleting anything in the bucket, and making any object public.
- **Never:** prints the storage credentials, or puts a long-lived signed link in a page that other people can read.

## Hardening notes

- **Added flags:** `scripts/store.mjs` supports `--sha256`, `--help`, and verified upload and download checks with atomic temp-file writes so interrupted transfers never leave partial objects or corrupted manifests.
- **Credential and concurrency safety:** Keep storage credentials (`GSKILLS_STORAGE_ACCESS_KEY_ID`, `GSKILLS_STORAGE_SECRET_ACCESS_KEY`, optional `GSKILLS_STORAGE_SESSION_TOKEN`) strictly in environment variables (never in URLs, CLI args, or logs), handle SQLite or index contention cleanly without destructive rollback, and sync with `--no-pull --no-embed` when only metadata pointers changed.
