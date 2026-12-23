#!/usr/bin/env node
// Splits the install tests across CI shards so each shard takes about the same
// time. Files are found on disk each run with the names bun test itself picks
// up (x.test.mjs, x_test.ts, x.spec.js and so on, in any subfolder), so a new
// test file always lands in a shard; one with no measured time gets
// DEFAULT_SECONDS until someone measures it.
//
//   node tools/ci/install-shards.mjs --of 8              plan and check every shard
//   node tools/ci/install-shards.mjs --of 8 --shard 2 --gbrain floor
//                                                         shard 2's files that use GBrain, one per line
//   node tools/ci/install-shards.mjs --of 8 --shard 2 --gbrain stable --without-gbrain
//                                                         shard 2's files that don't
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const TEST_DIR = "test/install";
export const DEFAULT_SECONDS = 100;

// Middle time in seconds for each file across 42 passing floor and stable runs on
// GitHub's machines, 2026-12-22 to 2026-12-23. Files added since are from one
// run, and sync-stopped is an estimate. Only the ratios matter.
export const SECONDS = {
  "test/install/mine-install.test.mjs": 640,
  "test/install/run-again.test.mjs": 500,
  "test/install/install-edits.test.mjs": 401,
  "test/install/install.test.mjs": 391,
  "test/install/guard.test.mjs": 322,
  "test/install/plugin-edit.test.mjs": 302,
  "test/install/sync-stopped.test.mjs": 250,
  "test/install/keep-on-existing.test.mjs": 241,
  "test/install/sets.test.mjs": 221,
  "test/install/shared.test.mjs": 197,
  "test/install/mine-host-restore.test.mjs": 192,
  "test/install/guard-codex.test.mjs": 162,
  "test/install/mine-undo.test.mjs": 149,
  "test/install/receipt.test.mjs": 135,
  "test/install/openclaw.test.mjs": 129,
  "test/install/mine-host-cli.test.mjs": 119,
  "test/install/release.test.mjs": 107,
  "test/install/uninstall.test.mjs": 89,
  "test/install/openclaw-resolver-plugin.test.mjs": 76,
  "test/install/availability.test.mjs": 73,
  "test/install/mine-carry.test.mjs": 71,
  "test/install/remote-profile-matrix.test.mjs": 66,
  "test/install/mine-track.test.mjs": 62,
  "test/install/mine.test.mjs": 59,
  "test/install/codex-migration-and-setup.test.mjs": 58,
  "test/install/sync.test.mjs": 56,
  "test/install/grok.test.mjs": 47,
  "test/install/hermes.test.mjs": 42,
  "test/install/harness.test.mjs": 38,
  "test/install/openclaw-sync-stopped.test.mjs": 29,
  "test/install/propose.test.mjs": 28,
  "test/install/grok-bot.test.mjs": 26,
  "test/install/mine-local-reindex.test.mjs": 26,
  "test/install/claude-plugin-materialize.test.mjs": 23,
  "test/install/mine-forget.test.mjs": 22,
  "test/install/compose-cli-closure.test.mjs": 21,
  "test/install/session-save.test.mjs": 21,
  "test/install/resolver-only-claude-muse.test.mjs": 18,
  "test/install/safety-wiring.test.mjs": 17,
  "test/install/sync-dispatch.test.mjs": 15,
  "test/install/skill-alias.test.mjs": 14,
  "test/install/gemini.test.mjs": 12,
  "test/install/muse.test.mjs": 12,
  "test/install/follow-fetch.test.mjs": 11,
  "test/install/follow-updates.test.mjs": 11,
  "test/install/own-command.test.mjs": 10,
  "test/install/hook-notified.test.mjs": 9,
  "test/install/evals-isolation.test.mjs": 8,
  "test/install/load-check.test.mjs": 8,
  "test/install/errors.test.mjs": 7,
  "test/install/follow.test.mjs": 7,
  "test/install/mine-lint.test.mjs": 7,
  "test/install/pi.test.mjs": 7,
  "test/install/lesson-vet.test.mjs": 6,
  "test/install/mine-host.test.mjs": 6,
  "test/install/bun-missing.test.mjs": 5,
  "test/install/sync-discovery.test.mjs": 5,
  "test/install/doctor-git.test.mjs": 5,
  "test/install/reconcile-status.test.mjs": 4,
  "test/install/lesson-ops.test.mjs": 3,
  "test/install/resolver-only-foundation.test.mjs": 3,
  "test/install/router-v4-cli.test.mjs": 3,
  "test/install/schedule.test.mjs": 3,
  "test/install/openclaw-plugin-ownership.test.mjs": 2,
  "test/install/guard-check-run.test.mjs": 1,
  "test/install/harnesses.test.mjs": 1,
  "test/install/hook.test.mjs": 1,
  "test/install/outbound-firewall.test.mjs": 1,
  "test/install/pin-lines.test.mjs": 1,
};

// These files never use an installed GBrain, so they run once, with the stable shards and
// with GBrain removed. One that starts using GBrain fails there; take it off the list then.
export const WITHOUT_GBRAIN = [
  "availability",
  "bun-missing",
  "catalog-rollback",
  "claude-plugin-materialize",
  "codex-migration-and-setup",
  "compose-cli-closure",
  "errors",
  "evals-isolation",
  "follow",
  "follow-fetch",
  "follow-updates",
  "gemini",
  "grok",
  "grok-bot",
  "guard-check-run",
  "harnesses",
  "hook",
  "journal-state-machine",
  "lesson-ops",
  "lesson-vet",
  "mine-host-cli",
  "mine-host-restore",
  "mine-lint",
  "mine-local-reindex",
  "muse",
  "openclaw",
  "openclaw-plugin-rollback",
  "openclaw-resolver-plugin",
  "outbound-firewall",
  "pi",
  "pin-lines",
  "propose",
  "reconcile-status",
  "remote-profile-matrix",
  "resolver-only-claude-muse",
  "resolver-only-foundation",
  "rollback",
  "rollback-options",
  "schedule",
  "skill-alias",
  "sync",
  "sync-discovery",
  "sync-dispatch",
].map((name) => TEST_DIR + "/" + name + ".test.mjs");

export const GBRAIN = ["floor", "stable", "newest"];

// Every file for stable; only the files that use GBrain for the other versions.
export const filesFor = (gbrain, files) => (gbrain === "stable" ? files : files.filter((f) => !WITHOUT_GBRAIN.includes(f)));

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
  const gbrain = arg("--gbrain") ?? "stable";
  if (!GBRAIN.includes(gbrain)) {
    console.error("install-shards: --gbrain must be one of " + GBRAIN.join(", ") + ", got " + gbrain);
    process.exit(1);
  }
  const files = filesFor(gbrain, discover());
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
  const without = argv.includes("--without-gbrain");
  for (const f of shards[shard - 1].files) if (WITHOUT_GBRAIN.includes(f) === without) console.log("./" + f);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
