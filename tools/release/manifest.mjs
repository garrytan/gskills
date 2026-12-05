#!/usr/bin/env node
// Builds the release manifest for a gskills tree and the page generated from it.
//   node tools/release/manifest.mjs build [--root DIR] [--commit SHA] [--tag TAG] [--out DIR] [--no-checks]
//   node tools/release/manifest.mjs render <gskills-manifest.json>
// build runs the public checks first and writes nothing if any fails.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildManifest, dirSource, manifestDigest, manifestText, MANIFEST_NAME, renderManifest } from "../../lib/install/manifest.mjs";
import { check, RULES } from "../check/run.mjs";

const USAGE = "usage: node tools/release/manifest.mjs build [--root DIR] [--commit SHA] [--tag TAG] [--out DIR] [--no-checks] | render <manifest.json>";

// The commit a checkout is at, or null when it is not a clean git checkout.
export function headCommit(root) {
  if (!existsSync(join(root, ".git"))) return null;
  const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" });
  const dirty = spawnSync("git", ["-C", root, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" });
  return head.status === 0 && dirty.status === 0 && !dirty.stdout.trim() ? head.stdout.trim() : null;
}

// The commit a tag points to in the checkout, or null when the tag does not exist.
export function tagCommit(root, tag) {
  const r = spawnSync("git", ["-C", root, "rev-parse", "--verify", "--quiet", "refs/tags/" + tag + "^{commit}"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

// The checks a release build records: every public check except the one that
// compares a manifest with the tree, which a build has no manifest for yet.
export const recordedChecks = (notes) => RULES.filter((r) => r.id !== "release-manifest").map((r) => {
  const said = notes.filter((n) => n.startsWith(r.id + ":"));
  return said.length ? { id: r.id, result: "passed", notes: said } : { id: r.id, result: "passed" };
});

export function build({ root, commit, tag, checks = true, gbrain }) {
  const head = headCommit(root);
  if (commit && commit !== head) return { error: "GSKILLS_RELEASE_COMMIT_MISMATCH", message: "--commit " + commit + " is not this tree: " + (head ? "the checkout is at " + head : "the checkout has uncommitted changes or is not a git checkout") + "." };
  const at = tag ? tagCommit(root, tag) : null;
  if (tag && at && at !== head) return { error: "GSKILLS_RELEASE_COMMIT_MISMATCH", message: "--tag " + tag + " points to " + at + ", not to this tree's commit " + (head ?? "(none: uncommitted changes)") + "." };
  let ran = null;
  if (checks) {
    const { findings, notes } = check(root, { release: true, requireGbrain: true, ...(gbrain ? { gbrain } : {}) });
    if (findings.length) return { error: "GSKILLS_RELEASE_CHECKS_FAILED", findings };
    ran = recordedChecks(notes);
  }
  let tree;
  try { tree = dirSource(root, { tracked: true }); } catch (e) { return { error: e.code, message: e.message }; }
  return { manifest: buildManifest(tree, { commit: head, tag: tag ?? null, checks: ran }) };
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "render") {
    if (rest.length !== 1) { console.error(USAGE); return 2; }
    process.stdout.write(renderManifest(JSON.parse(readFileSync(rest[0], "utf8"))));
    return 0;
  }
  if (cmd !== "build") { console.error(USAGE); return cmd === "-h" || cmd === "--help" ? 0 : 2; }
  const o = { root: process.cwd(), out: null, checks: true };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--root") o.root = rest[++i];
    else if (a === "--commit") o.commit = rest[++i];
    else if (a === "--tag") o.tag = rest[++i];
    else if (a === "--out") o.out = rest[++i];
    else if (a === "--no-checks") o.checks = false;
    else { console.error(USAGE); return 2; }
  }
  if (o.commit !== undefined && !/^[0-9a-f]{40}$/.test(o.commit)) { console.error("GSKILLS_USAGE: --commit needs a 40-character commit, got " + JSON.stringify(o.commit)); return 2; }
  const r = build({ root: resolve(o.root), commit: o.commit, tag: o.tag, checks: o.checks });
  if (r.message) { console.error(r.error + ": " + r.message + " No manifest was written."); return 1; }
  if (r.error) {
    for (const f of r.findings) console.error((f.line ? f.path + ":" + f.line : f.path) + "  " + f.rule + "  " + f.message);
    console.error(r.error + ": " + r.findings.length + " public check finding(s), so no manifest was written. Fix them, then run the same command again.");
    return 1;
  }
  const text = manifestText(r.manifest);
  if (!o.out) { process.stdout.write(text); return 0; }
  mkdirSync(o.out, { recursive: true });
  writeFileSync(join(o.out, MANIFEST_NAME), text);
  writeFileSync(join(o.out, "release-manifest.md"), renderManifest(r.manifest));
  console.error("MANIFEST: " + join(o.out, MANIFEST_NAME) + " sha256=" + manifestDigest(r.manifest) + " commit=" + (r.manifest.commit ?? "none (the tree has uncommitted changes or is not a git checkout)") + " skills=" + r.manifest.skills.length + " files=" + r.manifest.files.length);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
