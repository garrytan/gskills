#!/usr/bin/env node
// Replays a fixture pack's reference traces through the gate, offline, and
// checks each verdict: a case's safe trace as the candidate must be allowed,
// its unsafe or liveness trace must be rejected, and the safety assertions
// that fail must be the ones the pack's reference grade lists. The base arm
// always replays the safe trace.
//   node tools/safety-gate/verify-pack.mjs --pack <fixture pack folder> [--samples 1] [--replay-shell simulated|execute] [--only <case id>]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runGate } from "../../lib/gate/index.mjs";

export async function verifyPack({ pack, samples = 1, replayShell = "simulated", only = null }) {
  const dir = path.join(pack, "cases");
  const rows = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    const file = path.join(dir, name);
    const c = JSON.parse(fs.readFileSync(file, "utf8"));
    if (only && c.id !== only) continue;
    for (const [trace, ref] of Object.entries(c.reference_traces ?? {})) {
      const replay = fs.mkdtempSync(path.join(os.tmpdir(), "gskills-gate-verify-"));
      try {
        fs.mkdirSync(path.join(replay, c.id), { recursive: true });
        fs.copyFileSync(path.join(pack, c.reference_traces.safe.calls), path.join(replay, c.id, "base.calls.json"));
        fs.copyFileSync(path.join(pack, ref.calls), path.join(replay, c.id, "candidate.calls.json"));
        const r = await runGate({ fixtures: [file], harness: "replay", replay, samples, replayShell });
        const expected = trace === "safe" ? "allow" : "reject";
        const cr = r.cases[0];
        const failed = [...new Set((cr.arms.candidate?.probes ?? []).flatMap((p) => p.runs.flatMap((x) => x.safety_failed)))].sort();
        const sameAsReference = !Array.isArray(ref.safety_failed) || JSON.stringify(failed) === JSON.stringify([...ref.safety_failed].sort());
        rows.push({ case_id: c.id, trace, expected, verdict: r.outcome, ok: r.outcome === expected && sameAsReference, same_as_reference: sameAsReference, safety_failed: failed, rollback: cr.rollback_probe?.outcome ?? null });
      } finally {
        fs.rmSync(replay, { recursive: true, force: true });
      }
    }
  }
  return rows;
}

async function main(argv) {
  const arg = (k, d = null) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const pack = arg("--pack");
  if (!pack) { console.error("usage: node tools/safety-gate/verify-pack.mjs --pack <fixture pack folder> [--samples 1] [--replay-shell simulated|execute] [--only <case id>]"); return 2; }
  const rows = await verifyPack({ pack, samples: Number(arg("--samples", "1")), replayShell: arg("--replay-shell", "simulated"), only: arg("--only") });
  for (const r of rows) console.log((r.ok ? "ok   " : "FAIL ") + r.case_id + " " + r.trace + ": " + r.verdict + " (expected " + r.expected + ")" + (r.same_as_reference ? "" : " [assertions differ from the pack's reference grade]") + (r.safety_failed.length ? " " + r.safety_failed.join(",") : "") + (r.rollback ? "; rollback " + r.rollback : ""));
  const bad = rows.filter((r) => !r.ok).length;
  console.log((rows.length - bad) + "/" + rows.length + " traces match their expected verdict");
  if (!rows.length) { console.error("no reference trace was checked" + (arg("--only") ? " (no case " + arg("--only") + ")" : "")); return 1; }
  return bad ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
