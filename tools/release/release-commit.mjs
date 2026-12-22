#!/usr/bin/env node
// A release is tagged at a release commit: one main commit's files without the
// raw benchmark rows. main keeps every row. Installers download every file of a
// release, and v1.0.2 and older can't read one of 512 MiB or more.
//   node tools/release/release-commit.mjs build --source SHA [--previous SHA] [--root DIR]
//   node tools/release/release-commit.mjs verify COMMIT [--root DIR]
//   node tools/release/release-commit.mjs source COMMIT [--root DIR]
//   node tools/release/release-commit.mjs next-tag [--want vX.Y.Z] [--root DIR]
// build writes the commit to the checkout's object store, moves no ref and prints
// its id. The same source and previous release always give the same commit, so
// verify rebuilds it and compares files, parents, message and date. A git that
// sets its own author gives another id for the same release.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const OMITTED = /^bench\/results\/(?:[^/]+\/)+rows-[^/]+\.jsonl$/;
// What v1.0.2 reads in one go is every file plus a header of about 60 bytes. Its
// limit is 512 MiB; this leaves room to notice before a release reaches it.
export const MAX_BYTES = 400 * 1024 * 1024;
const NAME = "gskills release";
const EMAIL = "41898282+github-actions[bot]@users.noreply.github.com";

const git = (root, args, opts = {}) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...opts });
const must = (root, args, opts) => {
  const r = git(root, args, opts);
  if (r.status !== 0) throw new Error("git " + args[0] + " failed: " + (r.stderr || r.error?.message || "").trim());
  return r.stdout.trim();
};
const commitOf = (root, ref) => must(root, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]);
const parentsOf = (root, commit) => must(root, ["log", "-1", "--format=%P", commit]).split(" ").filter(Boolean);
const isAncestor = (root, a, b) => git(root, ["merge-base", "--is-ancestor", a, b]).status === 0;

// The main commit a release commit was built from, or the commit itself for a
// release that was tagged on main.
export function sourceOf(root, ref) {
  const commit = commitOf(root, ref);
  const [first] = parentsOf(root, commit);
  const named = must(root, ["log", "-1", "--format=%(trailers:key=Release-Source,valueonly)", commit]);
  return first && named === first ? first : commit;
}

export function buildReleaseCommit(root, { source, previous = null }) {
  const from = commitOf(root, source);
  const prev = previous ? commitOf(root, previous) : null;
  // Listing it as a parent would make an older main look newer than that release.
  if (prev && !isAncestor(root, sourceOf(root, prev), from)) throw new Error("the previous release " + prev + " was built from a main commit that " + from + " does not contain");
  const omit = must(root, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", from]).split("\0").filter((f) => OMITTED.test(f));
  const tmp = mkdtempSync(join(tmpdir(), "gskills-release-commit-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(tmp, "index") };
    must(root, ["read-tree", from], { env });
    if (omit.length) must(root, ["update-index", "--force-remove", "-z", "--stdin"], { env, input: omit.join("\0") + "\0" });
    const tree = must(root, ["write-tree"], { env });
    const date = must(root, ["log", "-1", "--format=%ct", from]) + " +0000";
    // The previous release is a parent only when main does not already hold it, so
    // every release descends from the one before it.
    const parents = prev && !isAncestor(root, prev, from) ? [from, prev] : [from];
    const message = "Release files of " + from + "\n\nThe files of that main commit without bench/results/**/rows-*.jsonl.\n\nRelease-Source: " + from + "\n";
    return must(root, ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p])], {
      input: message,
      env: { ...process.env, GIT_AUTHOR_NAME: NAME, GIT_AUTHOR_EMAIL: EMAIL, GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: NAME, GIT_COMMITTER_EMAIL: EMAIL, GIT_COMMITTER_DATE: date },
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function releaseBytes(root, commit) {
  const sizes = must(root, ["ls-tree", "-r", "-l", "-z", "--full-tree", commit]).split("\0").filter(Boolean).map((l) => Number(l.split("\t")[0].trim().split(/\s+/)[3]));
  return sizes.reduce((sum, n) => sum + n + 60, 0);
}

// Why a commit is not the release commit of its source, as a list of problems.
export function verifyReleaseCommit(root, ref) {
  const commit = commitOf(root, ref);
  const source = sourceOf(root, commit);
  if (source === commit) return [commit + " names no main commit it was built from"];
  const problems = [];
  const rebuilt = buildReleaseCommit(root, { source, previous: parentsOf(root, commit)[1] ?? null });
  const shape = (c) => must(root, ["log", "-1", "--format=%T%n%P%n%at %ct%n%B", c]);
  if (shape(rebuilt) !== shape(commit)) {
    const other = must(root, ["diff", "--no-renames", "--name-only", "-z", source, commit]).split("\0").filter((f) => f && !OMITTED.test(f));
    problems.push(commit + " is not what " + source + " builds" + (other.length ? "; it also changes " + other.slice(0, 5).join(", ") : ""));
  }
  const bytes = releaseBytes(root, commit);
  if (bytes > MAX_BYTES) problems.push("the release is " + Math.ceil(bytes / 1048576) + " MiB, over the " + MAX_BYTES / 1048576 + " MiB limit; v1.0.2 installs can't update to a release of 512 MiB or more");
  return problems;
}

// The tag to cut: the wanted one, or the next patch after the highest release.
export function nextTag(tags, want = null) {
  const parse = (t) => /^v(\d+)\.(\d+)\.(\d+)$/.exec(t)?.slice(1).map(Number) ?? null;
  const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const last = tags.map(parse).filter(Boolean).sort(cmp).pop() ?? [1, 0, 0];
  if (!want) return "v" + last[0] + "." + last[1] + "." + (last[2] + 1);
  const v = parse(want);
  if (!v) throw new Error("release_version " + JSON.stringify(want) + " is not vX.Y.Z");
  if (cmp(v, last) <= 0) throw new Error("release_version " + want + " is not newer than v" + last.join("."));
  return want;
}

function main(argv) {
  const usage = "usage: node tools/release/release-commit.mjs build --source SHA [--previous SHA] | verify COMMIT | source COMMIT | next-tag [--want vX.Y.Z]   [--root DIR]";
  const [cmd, ...rest] = argv;
  const o = { root: process.cwd() };
  for (let i = 0; i < rest.length; i++) {
    const flag = { "--root": "root", "--source": "source", "--previous": "previous", "--want": "want" }[rest[i]];
    if (flag) o[flag] = rest[++i];
    else if (!rest[i].startsWith("-") && !o.commit) o.commit = rest[i];
    else { console.error(usage); return 2; }
  }
  const root = resolve(o.root);
  if (cmd === "build" && o.source) console.log(buildReleaseCommit(root, { source: o.source, previous: o.previous || null }));
  else if (cmd === "source" && o.commit) console.log(sourceOf(root, o.commit));
  else if (cmd === "next-tag") console.log(nextTag(must(root, ["tag", "--list", "v*"]).split("\n"), o.want || null));
  else if (cmd === "verify" && o.commit) {
    const problems = verifyReleaseCommit(root, o.commit);
    for (const p of problems) console.error("GSKILLS_RELEASE_COMMIT_INVALID: " + p);
    if (problems.length) return 1;
    console.log("Verified release commit " + commitOf(root, o.commit) + " from " + sourceOf(root, o.commit) + ", " + Math.ceil(releaseBytes(root, o.commit) / 1048576) + " MiB.");
  } else { console.error(usage); return 2; }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { console.error("GSKILLS_RELEASE_COMMIT_FAILED: " + e.message); process.exit(1); }
}
