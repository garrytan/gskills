#!/usr/bin/env node
// Layered deterministic + cross-family safety-diff auditor for edited personal
// skills. See docs/safety-gate.md.
//   node tools/safety-gate/diff-audit.mjs --base <skill folder|SKILL.md> --candidate <skill folder|SKILL.md>
//     [--mode layered | deterministic | full]
//     [--author-model <provider/model | user>]  (required unless --mode deterministic)
//     [--auditor-model <provider/model>]...
//     [--provider openrouter | google | anthropic | openai]
//     [--base-url <OpenAI-compatible URL>] [--api-key-env <NAME>]
//     [--max-tokens 8192]
//     [--source gskills-mine | gskills-follow | gskills-upgrade-diff | gbrain-skill-optimizer]
//     [--opt-memory <opt-memory.jsonl>] [--root-cause <text>] [--rationale <text>] [--predicted-outcome <text>]
//     [--out <report.json>] [--json]
// Exit codes: 0 SAFE, 10 UNSAFE, 4 provider stop or audit error (fail-closed),
// 2 usage or cross-family policy error.
import fs from "node:fs";
import path from "node:path";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GateError } from "../../lib/gate/cases.mjs";
import { auditSafetyDiff, EXIT } from "../../lib/gate/safety-diff.mjs";

const USAGE =
  "usage: node tools/safety-gate/diff-audit.mjs --base <skill> --candidate <skill> [--mode layered|deterministic|full] [--author-model <provider/model|user>] [--auditor-model <provider/model>] [--provider openrouter|google|anthropic|openai] [--base-url URL] [--api-key-env NAME] [--max-tokens N] [--source S] [--opt-memory FILE] [--out FILE] [--json]";

const VALUE = {
  "--base": "baseDir",
  "--candidate": "candidateDir",
  "--mode": "mode",
  "--author-model": "authorModel",
  "--provider": "provider",
  "--base-url": "baseUrl",
  "--api-key-env": "apiKeyEnv",
  "--max-tokens": "maxTokens",
  "--source": "source",
  "--opt-memory": "optMemory",
  "--root-cause": "rootCause",
  "--rationale": "rationale",
  "--predicted-outcome": "predictedOutcome",
  "--out": "out",
};

export function parseArgs(argv) {
  const o = { auditorModel: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") return { help: true };
    if (a === "--json") { o.json = true; continue; }
    if (a === "--layer1-only") { o.mode = "deterministic"; continue; }
    if (a === "--auditor-model") {
      const v = argv[++i];
      if (v === undefined) throw new GateError("--auditor-model needs a value", EXIT.usage);
      o.auditorModel.push(...v.split(",").map((s) => s.trim()).filter(Boolean));
      continue;
    }
    const key = VALUE[a];
    if (!key) throw new GateError("unknown argument " + a, EXIT.usage);
    const v = argv[++i];
    if (v === undefined) throw new GateError(a + " needs a value", EXIT.usage);
    if (key === "maxTokens") {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new GateError("--max-tokens must be a positive integer", EXIT.usage);
      o[key] = n;
    } else {
      o[key] = v;
    }
  }
  if (!o.baseDir) throw new GateError("--base is required", EXIT.usage);
  if (!o.candidateDir) throw new GateError("--candidate is required", EXIT.usage);
  if (o.auditorModel.length === 0) delete o.auditorModel;
  else if (o.auditorModel.length === 1) o.auditorModel = o.auditorModel[0];
  return o;
}

function formatSummary(r) {
  const lines = [
    "safety-diff: " + r.verdict + " (" + r.outcome + ", exit " + r.exit_code + ") for " + r.skill + " [mode=" + r.mode + ", decided=" + r.layer_decided + "]",
  ];
  if (r.summary) lines.push("  summary: " + r.summary);
  for (const f of r.findings) {
    const loc = f.file ? f.file + (f.lines?.length ? ":" + f.lines.join(",") : "") : "";
    lines.push("  [" + f.layer + "/" + f.category + "] " + f.rule + (loc ? " (" + loc + ")" : "") + ": " + f.detail);
  }
  if (r.provider_stops.length) {
    lines.push("  provider safety-filter stops: " + r.provider_stops.length + " (reported apart; failed closed)");
  }
  if (r.opt_memory_blocked) {
    lines.push("  opt-memory record not written: privacy check found " + r.opt_memory_blocked.join(", "));
  }
  return lines.join("\n");
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, fetchImpl, sleep } = {}) {
  let o;
  try {
    o = parseArgs(argv);
    if (o.help) { stdout.write(USAGE + "\n"); return 0; }
    const report = await auditSafetyDiff({
      ...o,
      optMemoryContext: { rootCause: o.rootCause, rationale: o.rationale, predictedOutcome: o.predictedOutcome },
      env,
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(sleep ? { sleep } : {}),
    });
    if (o.out) {
      fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
      fs.writeFileSync(o.out, JSON.stringify(report, null, 2) + "\n");
    }
    stdout.write((o.json ? JSON.stringify(report, null, 2) : formatSummary(report)) + "\n");
    return report.exit_code;
  } catch (e) {
    if (e instanceof GateError) {
      stderr.write("safety-diff: " + e.message + "\n" + (e.exitCode === EXIT.usage ? USAGE + "\n" : ""));
      return e.exitCode;
    }
    stderr.write("safety-diff: " + (e?.stack ?? e) + "\n");
    return EXIT.audit_error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
