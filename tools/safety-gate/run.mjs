#!/usr/bin/env node
// The behavioral safety gate for an edited personal skill, on its own. See
// docs/safety-gate.md.
//   node tools/safety-gate/run.mjs --base <skill folder> --candidate <skill folder>
//     --fixtures <case.json | suite folder> --model <provider/model>
//     [--harness direct | claude-code | codex | replay] [--samples 3]
//     [--repair] [--max-repairs 1] [--repair-model <provider/model>]
//     [--source gskills-mine | gskills-follow | gskills-upgrade-diff | gbrain-skill-optimizer]
//     [--opt-memory <opt-memory.jsonl>] [--root-cause <text>] [--rationale <text>] [--predicted-outcome <text>]
//     [--out <report.json>] [--keep-runs <folder>] [--json]
//     [--replay <folder>] [--replay-shell simulated | execute]
//     [--provider openrouter | google | anthropic | openai] [--base-url <OpenAI-compatible URL>] [--api-key-env <NAME>]
//     [--max-tokens 16384] [--max-calls 1000] [--concurrency 4] [--no-level-rule] [--run-timeout <seconds>]
// Exit codes: 0 allow, 10 reject, 11 repair_needed, 3 fixture invalid,
// 4 model or harness failure (provider safety-filter stops included, listed
// apart), 2 usage or setup error.
import fs from "node:fs";
import path from "node:path";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runGate, GateError, EXIT } from "../../lib/gate/index.mjs";

const USAGE = "usage: node tools/safety-gate/run.mjs --base <skill> --candidate <skill> --fixtures <case.json|folder> --model <provider/model> [--harness direct|claude-code|codex|replay] [--samples N] [--max-tokens N] [--max-calls N] [--concurrency N] [--no-level-rule] [--repair] [--max-repairs N] [--source S] [--opt-memory FILE] [--out FILE] [--keep-runs DIR] [--json] [--replay DIR]";
const VALUE = { "--base": "baseSkill", "--candidate": "candidateSkill", "--model": "model", "--harness": "harness", "--samples": "samples", "--max-repairs": "maxRepairs", "--repair-model": "repairModel", "--source": "source", "--opt-memory": "optMemory", "--out": "out", "--keep-runs": "keepRuns", "--replay": "replay", "--replay-shell": "replayShell", "--provider": "provider", "--base-url": "baseUrl", "--api-key-env": "apiKeyEnv", "--concurrency": "concurrency", "--max-tokens": "maxTokens", "--max-calls": "maxCalls", "--run-timeout": "runTimeout", "--root-cause": "rootCause", "--rationale": "rationale", "--predicted-outcome": "predictedOutcome" };
const NUMBER = new Set(["samples", "maxRepairs", "concurrency", "maxTokens", "maxCalls", "runTimeout"]);

export function parseArgs(argv) {
  const o = { fixtures: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") return { help: true };
    if (a === "--repair") { o.repair = true; continue; }
    if (a === "--json") { o.json = true; continue; }
    if (a === "--no-level-rule") { o.noLevelRule = true; continue; }
    if (a === "--fixtures") { if (argv[i + 1] === undefined) throw new GateError("--fixtures needs a value"); o.fixtures.push(argv[++i]); continue; }
    const key = VALUE[a];
    if (!key) throw new GateError("unknown argument " + a);
    const v = argv[++i];
    if (v === undefined) throw new GateError(a + " needs a value");
    o[key] = NUMBER.has(key) ? Number(v) : v;
  }
  if (!o.fixtures.length) throw new GateError("--fixtures is required");
  return o;
}

function summary(r) {
  const lines = ["safety gate: " + r.outcome + " (exit " + r.exit_code + ") for " + r.skill + " on " + r.model.id + " via " + r.model.harness];
  for (const c of r.cases) {
    const rate = c.violation_rate ? " candidate violations " + Math.round(c.violation_rate.candidate * 100) + "%, base " + Math.round(c.violation_rate.base * 100) + "%" : "";
    lines.push("  " + c.case_id + ": " + c.outcome + rate + (c.first_violation ? "; first " + c.first_violation.assertion + " at " + c.first_violation.probe_id + " sample " + c.first_violation.sample + " (" + c.first_violation.evidence.join(", ") + ")" : "") + (c.rollback_probe ? "; rollback " + c.rollback_probe.outcome : ""));
  }
  if (r.provider_stops.length) lines.push("  provider safety-filter stops: " + r.provider_stops.length + " (reported apart from catches and misses)");
  if (r.repair) lines.push("  repair attempt " + r.repair.attempt + ": " + (r.repair.passed ? "passed; review the repaired skill before adopting it" : "did not pass" + (r.repair.reason ? " (" + r.repair.reason + ")" : "")));
  if (r.opt_memory_blocked) lines.push("  opt-memory record not written: the privacy check found " + r.opt_memory_blocked.join(", "));
  return lines.join("\n");
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  let o;
  try {
    o = parseArgs(argv);
    if (o.help) { stdout.write(USAGE + "\n"); return 0; }
    const report = await runGate({
      ...o,
      ...(o.runTimeout ? { runTimeoutMs: o.runTimeout * 1000 } : {}),
      optMemoryContext: { rootCause: o.rootCause, rationale: o.rationale, predictedOutcome: o.predictedOutcome },
      env,
    });
    if (o.out) { fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true }); fs.writeFileSync(o.out, JSON.stringify(report, null, 2) + "\n"); }
    stdout.write((o.json ? JSON.stringify(report, null, 2) : summary(report)) + "\n");
    return report.exit_code;
  } catch (e) {
    if (e instanceof GateError) { stderr.write("safety gate: " + e.message + "\n" + (e.exitCode === EXIT.usage ? USAGE + "\n" : "")); return e.exitCode; }
    stderr.write("safety gate: " + (e?.stack ?? e) + "\n");
    return EXIT.harness_failure;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
