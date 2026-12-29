# What a release holds: the release manifest

Every gskills release comes with a manifest, `gskills-manifest.json`: one JSON file that says exactly what the release holds. It lists every file with its sha256, the optional linked GBrain version floor, its sets and, for each skill, two digests. The same tree always gives the same bytes, so the manifest's own sha256 names the release.

The manifest is how you can tell what you have. `install.mjs --release <tag>` fetches a release and checks every file against its manifest before it changes anything. When the folder you install from ships a `gskills-manifest.json`, the installer first checks that its skills, sets and settings are the ones that manifest lists (`GSKILLS_RELEASE_MANIFEST_MISMATCH` if not, before anything is changed), then copies it unchanged to `~/.gskills/release-manifest.json`, so its sha256 still names the release. A plain checkout ships none, so the installer writes a manifest of what it installed instead: the same identity, sets and skill distribution digests, with no file list, no checks and no evaluated-input digests, and its sha256 names only that install. The receipt says which one you have (`manifest_origin`: `release` or `derived`). `gskills doctor` compares every installed skill with it (see [Install and upgrade](install.md#check-it)).

## Build one

```bash
node tools/release/manifest.mjs build --out dist/
```

This runs the public checks first, GBrain's frontmatter validator included (so `gbrain` must be on your PATH), and writes nothing if any of them fails (`GSKILLS_RELEASE_CHECKS_FAILED`). Otherwise it writes `dist/gskills-manifest.json` and `dist/release-manifest.md`, a page generated from the manifest that lists the same things in tables. It lists the files git tracks, so build from a clean checkout. Where git can't list them (a folder that is not a checkout, or git missing), it stops with `GSKILLS_RELEASE_NOT_A_CHECKOUT` instead of listing every file on disk, because that would include files git ignores, such as `.env`. A tracked symlink or submodule stops it too (`GSKILLS_RELEASE_LINKED_FILE`), because the installer refuses a release that holds one. The commit is recorded only when the checkout has no uncommitted changes. `--commit <sha>` refuses to build unless it is the checkout's commit, and `--tag <tag>` refuses unless the tag, when it exists, points there (`GSKILLS_RELEASE_COMMIT_MISMATCH`). The manifest records each check the release passed; the `release-manifest` check itself is left out, since there is no manifest yet for it to compare. `node tools/release/manifest.mjs render dist/gskills-manifest.json` prints the page again from a manifest.

## Check one

```bash
node tools/check/run.mjs --manifest dist/gskills-manifest.json
```

This runs every public check and rebuilds the manifest from the tree you run it in. It passes only when the file is byte for byte what the tree builds, its commit is the checkout's commit, its tag points to that commit, and the checks it records are the ones that just passed. A tree with uncommitted changes always fails, even with a manifest that names no commit, because no release can be built from it. CI builds a manifest from every pull request's tree and runs this check on it. With `--only release-manifest` it can't vouch for the recorded checks, so a manifest that records any fails there.

## Publish one

A release is two tags in the gskills repository: the release tag (`v1.0.0`) on the release commit, and `manifest/v1.0.0`, which points at the manifest's bytes (a git blob). The manifest names the release commit, so it can't be stored inside that commit:

```bash
git tag -a v1.0.0 -m v1.0.0
node tools/release/manifest.mjs build --tag v1.0.0 --out dist/
git tag manifest/v1.0.0 "$(git hash-object -w dist/gskills-manifest.json)"
git push origin v1.0.0 manifest/v1.0.0
sha256sum dist/gskills-manifest.json
```

Put the commit and that sha256 in the release notes. Then `install.mjs --release v1.0.0 --expect-commit <commit> --expect-manifest <sha256>` installs exactly that release (see [Install a named release](install.md#install-a-named-release)). The `stable` tag marks the release `gskills updates` compares an install with.

## The install archive

The release run also puts `gskills-install-<tag>.tar.gz` on the release's GitHub page, with its sha256 in a file beside it. It holds only what an install needs (the skills, the installer and the manifest), about 6 MB, for a program that installs gskills without cloning the repository. Unpack it with its file modes. A release that is already out can be packed again from its checkout and its manifest, and gives the same archive:

```bash
node tools/release/archive.mjs --manifest dist/gskills-manifest.json --out dist/
```

GBrain unpacks it and calls `install.mjs --from-gbrain` ([the call and its answers](../lib/install/ERRORS.md#exit-codes-when-gbrain-starts-the-install)). Before anything is installed, that call compares every unpacked file with the manifest.

## gskills_check_manifest_stale

The manifest does not describe this tree: a file was added, removed, changed or had its executable bit changed after it was built; its sets, skill digests or formatting differ; its commit, tag or recorded checks are not this checkout's; or the tree has uncommitted changes or is not a git checkout. The finding names each file that differs, with the sha256 the manifest lists and the one the tree has (up to 20 files), and each identity field that differs. Fix: build it again from this tree with `node tools/release/manifest.mjs build --out <dir>`.

## Fields

| Field | What it holds |
| --- | --- |
| `schema_version` | The manifest format, 1 today. |
| `name` | `gskills`. |
| `version` | The release version from `gskills.json`, or null when it has none. |
| `commit`, `tag` | The commit and tag the release was built from, or null when not recorded. |
| `requires.gbrain` | The optional linked GBrain version floor and tag used when linking GBrain or running `--require-gbrain` frontmatter checks. Standalone installs of the 148 `brain_mode: "none"` and `brain_mode: "optional"` skills do not require GBrain. |
| `installer_min` | The oldest installer format an installer must support to install this release: `1` (base), `2` (adds `guard.json`), `3` (adds `brain-modes.json` for standalone vs. linked-GBrain selection), or `4` (isolates co-located `skills/<name>/evals/` from installed copies, `distribution_digest`, and `payload_digest` while keeping it in `files` and `evaluated_digest`). Releases without `skills/*/evals/` remain format **3** (or lower) byte for byte. The current installer supports format **4**. An older installer refuses a newer release with `GSKILLS_RELEASE_INCOMPATIBLE` and asks you to update your checkout. |
| `payload_digest` | One digest over what an install copies from the release: `skills/` (excluding non-distributed `skills/<name>/evals/`), `sets.json`, `levels.json`, `gskills.json`, `guard.json` and `brain-modes.json`. |
| `runtime_digest` | One digest over the installer and what it runs: `install.mjs`, `bin/`, `hooks/`, `lib/` and `config/`. |
| `sets` | Each set with its description and its skills. |
| `skills` | Each skill with its set, its version, a distribution digest and an evaluated-input digest. |
| `files` | Every included file with its sha256, size and whether it is executable. Nothing else ships. Files an operating system drops into folders (`.DS_Store`, `Thumbs.db`) are never listed, copied or counted in a digest. |
| `checks` | The public checks the release passed when it was built, or null when they were not run. |

The distribution digest covers the skill's folder exactly as the installer copies it (including `RESEARCH.md` when present, and excluding non-distributed `skills/<name>/evals/`), so it is what `gskills doctor` compares an installed skill with. User-created files inside `~/.gskills/skills/<name>/` are still hashed unfiltered on upgrade so local edits are never discarded. The evaluated-input digest covers the skill's distributed folder, the runtime, the GBrain version it needs, its test cases under `test/skills/<name>/`, and any co-located `skills/<name>/evals/` when present. When it changes, an earlier result about that skill no longer describes this release. It does not cover benchmark rows or the other skills in the catalog, so a routing result that depends on those can change while it stays the same.

## Upgrading across manifest formats

When an older installer encounters a release whose `installer_min` is newer than the format it supports, it stops before changing anything with `GSKILLS_RELEASE_INCOMPATIBLE`. Update your checkout first, then re-run the release install **preserving every pin you passed** (`--origin`, `--expect-commit`, and `--expect-manifest`):

```bash
git fetch origin refs/tags/stable && git merge --ff-only FETCH_HEAD
node install.mjs --release <tag> --origin <origin> --expect-commit <commit> --expect-manifest <sha256>
```

Current installers include the resolved `--origin` and all supplied pin flags directly in the `GSKILLS_RELEASE_INCOMPATIBLE` recovery hint (preventing `GSKILLS_ORIGIN` overrides from silently switching origins); if you hit that error on an older unpatched format-3 client before upgrading to a format-4 release, keep your original `--origin`, `--expect-commit`, and `--expect-manifest` flags when re-running after updating your checkout.

One file is never listed: `gskills-manifest.json` itself, since it cannot hold its own digest. The generated page is written next to it, outside the tree, so it is not listed either.

## The install receipt

Each install also writes `~/.gskills/install-receipt.json`. It records the install's id, where it came from (the checkout folder, its commit, whether anything it installs from had uncommitted or untracked changes, the sha256 of the manifest and whether that manifest came with the release or was written by the installer, and for a release its tag and commit; for a release installed with `--release`, its origin instead of a folder), the GBrain version, the harnesses, the level, the sets and, for each skill, its set, whether it was installed, kept with your edits or skipped (and why), the release's digest and the digest of what is on disk. The receipt ends with its own sha256, so `gskills doctor` can tell when it was changed after the installer wrote it. `uninstall.mjs` removes both.
