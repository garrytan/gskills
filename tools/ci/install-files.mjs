#!/usr/bin/env node
// Names the install test files each kind of CI machine runs, one per line. Files
// are found on disk each run with the names bun test itself picks up, in any
// subfolder, so a new test file always runs; tools/ci/run-tests.mjs divides them.
//
//   node tools/ci/install-files.mjs stable    the files that use GBrain (also floor, floor-small, newest)
//   node tools/ci/install-files.mjs none      the files that don't, run once with no GBrain installed
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discover as find } from "./run-tests.mjs";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const TEST_DIR = "test/install";
export const discover = (root = REPO) => find([TEST_DIR], root);

// These files never use an installed GBrain, so they run once, on a machine without
// it. One that starts using GBrain fails there; take it off the list then.
export const WITHOUT_GBRAIN = [
  "availability",
  "bun-missing",
  "claude-floor",
  "claude-plugin-materialize",
  "codex-migration-and-setup",
  "compose-cli-closure",
  "doctor-git",
  "errors",
  "evals-isolation",
  "follow",
  "follow-fetch",
  "follow-updates",
  "from-gbrain",
  "gemini",
  "grok",
  "grok-bot",
  "guard-check-run",
  "harnesses",
  "hermes",
  "hook",
  "http-gbrain",
  "late-edits",
  "lesson-ops",
  "lesson-vet",
  "mine-host-cli",
  "mine-host-restore",
  "mine-lint",
  "mine-local-reindex",
  "muse",
  "openclaw",
  "openclaw-ask",
  "openclaw-plugin-ownership",
  "openclaw-resolver-plugin",
  "openclaw-suggest",
  "openclaw-sync-stopped",
  "outbound-firewall",
  "own-command",
  "pi",
  "pin-lines",
  "propose",
  "proxy",
  "reconcile-status",
  "refused",
  "remote-profile-matrix",
  "resolver-only-claude-muse",
  "resolver-only-foundation",
  "schedule",
  "skill-alias",
  "skills-off-on",
  "sync",
  "sync-context",
  "sync-discovery",
  "telemetry",
  "telemetry-first",
  "uninstall-edits",
  "update-mode",
].map((name) => TEST_DIR + "/" + name + ".test.mjs");

export const GBRAIN = ["floor", "floor-small", "stable", "newest", "none"];

// The tests of each file that a change leaves out with the oldest GBrain.
// tools/ci/README.md says how they were chosen.
export const LEFT_OUT = path.join(REPO, "tools", "ci", "floor-leaves-out.json");
export const leavesOut = (gbrain) => (gbrain === "floor-small" ? JSON.parse(fs.readFileSync(LEFT_OUT, "utf8")) : {});

export function filesFor(gbrain, files = discover()) {
  if (!GBRAIN.includes(gbrain)) throw new Error("name one of " + GBRAIN.join(", ") + ", got " + gbrain);
  return files.filter((f) => WITHOUT_GBRAIN.includes(f) === (gbrain === "none"));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(filesFor(process.argv[2]).join("\n"));
  } catch (e) {
    console.error("install-files: " + e.message);
    process.exitCode = 1;
  }
}
