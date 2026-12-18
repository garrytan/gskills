#!/usr/bin/env node
// Splits the install tests across CI shards so each shard takes about the same
// time. Files are found on disk each run with the names bun test itself picks
// up (x.test.mjs, x_test.ts, x.spec.js and so on, in any subfolder), so a new
// test file always lands in a shard; one with no measured time gets
// DEFAULT_SECONDS until someone measures it.
//
//   node tools/ci/install-shards.mjs --of 8              plan and check every shard
//   node tools/ci/install-shards.mjs --of 8 --shard 2    files for shard 2, one per line
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const TEST_DIR = "test/install";
export const DEFAULT_SECONDS = 100;

// Peak seconds each file took across floor, stable and newest GBrain on ubuntu-latest
// in install workflow run 47432312521. Only the ratios matter.
export const SECONDS = {
  "test/install/mine-install.test.mjs": 796,
  "test/install/resume.test.mjs": 659,
  "test/install/install.test.mjs": 525,
  "test/install/plugin-edit.test.mjs": 417,
  "test/install/guard.test.mjs": 408,
  "test/install/keep-on-existing.test.mjs": 388,
  "test/install/shared.test.mjs": 281,
  "test/install/sets.test.mjs": 280,
  "test/install/mine-host-restore.test.mjs": 244,
  "test/install/guard-codex.test.mjs": 210,
  "test/install/receipt.test.mjs": 208,
  "test/install/mine-undo.test.mjs": 180,
  "test/install/release.test.mjs": 132,
  "test/install/uninstall.test.mjs": 129,
  "test/install/openclaw.test.mjs": 123,
  "test/install/mine-host-cli.test.mjs": 109,
  "test/install/mine-carry.test.mjs": 107,
  "test/install/safety-wiring.test.mjs": 78,
  "test/install/harness.test.mjs": 73,
  "test/install/mine.test.mjs": 69,
  "test/install/mine-track.test.mjs": 66,
  "test/install/availability.test.mjs": 57,
  "test/install/session-save.test.mjs": 27,
  "test/install/mine-forget.test.mjs": 25,
  "test/install/follow-updates.test.mjs": 17,
  "test/install/follow-fetch.test.mjs": 13,
  "test/install/follow.test.mjs": 8,
  "test/install/hook-notified.test.mjs": 8,
  "test/install/load-check.test.mjs": 8,
  "test/install/mine-host.test.mjs": 8,
  "test/install/mine-lint.test.mjs": 7,
  "test/install/errors.test.mjs": 2,
  "test/install/reconcile-status.test.mjs": 15,
  "test/install/propose.test.mjs": 15,
  "test/install/outbound-firewall.test.mjs": 5,
  "test/install/journal-state-machine.test.mjs": 3,
  "test/install/catalog-rollback.test.mjs": 3,
  "test/install/openclaw-plugin-rollback.test.mjs": 2,
  "test/install/guard-check-run.test.mjs": 1,
  "test/install/hook.test.mjs": 1,
  "test/install/pin-lines.test.mjs": 1,
  "test/install/rollback.test.mjs": 1,
  "test/install/rollback-options.test.mjs": 1,
};

export const TEST_FILE = /[._](test|spec)\.[cm]?[jt]sx?$/;

export function discover(root = REPO) {
  const out = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      if (e.isDirectory()) walk(rel + "/" + e.name);
      else if (e.isFile() && TEST_FILE.test(e.name)) out.push(rel + "/" + e.name);
    }
  };
  walk(TEST_DIR);
  return out.sort();
}

// Longest file first onto the shard with the least time so far; ties go to the
// file name and then the lowest shard, so every shard computes the same split.
export function partition(files, count, seconds = SECONDS) {
  if (!Number.isInteger(count) || count < 1) throw new Error("shard count must be a whole number of at least 1, got " + count);
  if (files.length < count) throw new Error("only " + files.length + " test files for " + count + " shards; every shard needs at least one");
  const weight = (f) => seconds[f] ?? DEFAULT_SECONDS;
  const shards = Array.from({ length: count }, () => ({ files: [], seconds: 0 }));
  const order = [...new Set(files)].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0));
  for (const file of order) {
    const target = shards.reduce((best, s) => (s.seconds < best.seconds ? s : best), shards[0]);
    target.files.push(file);
    target.seconds += weight(file);
  }
  for (const s of shards) s.files.sort();
  return shards;
}

// Every file in exactly one shard, and no shard empty.
export function verify(files, shards) {
  const problems = [];
  const seen = new Map();
  shards.forEach((s, i) => {
    if (s.files.length === 0) problems.push("shard " + (i + 1) + " has no files");
    for (const f of s.files) {
      if (seen.has(f)) problems.push(f + " is in shards " + (seen.get(f) + 1) + " and " + (i + 1));
      else seen.set(f, i);
    }
  });
  for (const f of files) if (!seen.has(f)) problems.push(f + " is in no shard");
  for (const f of seen.keys()) if (!files.includes(f)) problems.push(f + " is in a shard but not on disk");
  return problems;
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv[i + 1];
  };
  const count = Number(arg("--of"));
  const shard = arg("--shard") === undefined ? undefined : Number(arg("--shard"));
  const files = discover();
  const shards = partition(files, count);
  const problems = verify(files, shards);
  if (problems.length) {
    for (const p of problems) console.error("install-shards: " + p);
    process.exit(1);
  }
  if (shard === undefined) {
    shards.forEach((s, i) => console.log("shard " + (i + 1) + "/" + count + ": ~" + s.seconds + "s  " + s.files.map((f) => f.slice(TEST_DIR.length + 1)).join(" ")));
    console.log(files.length + " files, each in exactly one shard");
    return;
  }
  if (!Number.isInteger(shard) || shard < 1 || shard > count) {
    console.error("install-shards: --shard must be 1 to " + count + ", got " + arg("--shard"));
    process.exit(1);
  }
  for (const f of shards[shard - 1].files) console.log("./" + f);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
