#!/usr/bin/env node
// Decides from a commit's CI check runs whether a release may be cut from it.
//
//   gh api ".../commits/<sha>/check-runs?per_page=100" --paginate --jq '.check_runs[]' | node tools/release/main-checks.mjs <sha>
//
// Every CI job is listed here once, as safety or information. A red or unlisted job blocks unless it is information.
// Exits 0 when the release may go on, 1 when something blocks, and 75 when a safety job is unfinished or hasn't started.
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Must be present and green. All of them run on every push to main.
export const REQUIRED = [
  "checks (GBrain floor)",
  "checks (GBrain stable)",
  /^core \(Node 22, Bun [\d.]+\)$/,
  /^core \(Node 24, Bun [\d.]+\)$/,
  /^GBrain floor \(v[\d.]+\)$/,
  "GBrain stable",
  "archived bench results are unchanged",
  /^hermes wire proof \(pinned .+\)$/,
  "plan install tests",
  "install tests",
  "skill tests",
];

// Run only when their files change, so they may be absent. When present they must be green.
export const CONDITIONAL = [
  /^install tests \(GBrain (?!newest,).+, shard .+\)$/,
  "release needs a stable GBrain floor",
  "shared helper tests",
  "safety gate tests",
  "brain-backup real-restic drill",
  "practice-job input tests",
  "custody tests",
  "custody dry run on Docker",
  "eval runner wrapper tests",
  "research tooling tests",
  "eval harness tests",
  "critical-violation release gate",
  "gskills on Windows",
  "usage counts tests",
];

export const INFORMATION = [
  /\(advisory\)$/,
  "checks (GBrain newest)",
  /^install tests \(GBrain newest, shard .+\)$/,
  "baseline telemetry (1k cases + 100/1k/10k scale)",
  "monthly research freshness audit",
  "Dependabot",
];

// This workflow's own jobs, which are still running while they read the list. The
// last two are its publish jobs up to v1.1.4: repairing one of those reads them.
export const OWN = ["verify candidate release", "publish release", "publish payload-only release", "publish runtime-changing release (approval gated)"];

const matches = (rule, name) => (typeof rule === "string" ? rule === name : rule.test(name));
const label = (rule) => (typeof rule === "string" ? rule : rule.source);

export function groupOf(name) {
  for (const [group, rules] of Object.entries({ own: OWN, required: REQUIRED, conditional: CONDITIONAL, information: INFORMATION })) {
    if (rules.some((r) => matches(r, name))) return group;
  }
  return "unlisted";
}

export function judge(runs) {
  const latest = new Map();
  for (const r of runs) if (r?.name && (!latest.has(r.name) || Number(r.id) > Number(latest.get(r.name).id))) latest.set(r.name, r);
  const blocking = [], waiting = [], warnings = [];
  for (const [name, r] of latest) {
    const group = groupOf(name);
    if (group === "own") continue;
    const state = `${name}: ${r.status}/${r.conclusion}`;
    const green = r.status === "completed" && (r.conclusion === "success" || (group !== "required" && ["neutral", "skipped"].includes(r.conclusion)));
    if (group === "unlisted") blocking.push(`${state} (not listed in tools/release/main-checks.mjs as safety or information)`);
    else if (!green) (group === "information" ? warnings : r.status === "completed" ? blocking : waiting).push(state);
  }
  for (const rule of REQUIRED) if (![...latest.keys()].some((name) => matches(rule, name))) waiting.push(`${label(rule)}: not started`);
  return { blocking, waiting, warnings, checked: latest.size };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const sha = process.argv[2];
  const runs = readFileSync(0, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const { blocking, waiting, warnings, checked } = judge(runs);
  if (!blocking.length && waiting.length) {
    console.log(`Waiting for CI checks on ${sha}: ${waiting.join(", ")}`);
    process.exit(75);
  }
  for (const w of warnings) console.log(`::warning::Reported, does not stop the release: ${w}`);
  for (const b of blocking) console.log(`::error::Commit ${sha}: ${b}`);
  console.log(`${checked} CI job(s) on ${sha}: ${blocking.length} blocking, ${warnings.length} reported.`);
  process.exit(blocking.length ? 1 : 0);
}
