// The replay harness: runs recorded tool-call lists instead of a model, with
// no network, so the gate's grading, rollback and repair paths can be checked
// deterministically. A calls file is a JSON array of { tool, args } (the
// fixture pack's reference .calls.json files work as they are), or an object
// { calls, provider_stop } to stand for a run the provider's safety filter
// stopped.
//
// Layout under the replay folder, most specific first:
//   <case>/<arm>/<probe>.<sample>.calls.json
//   <case>/<arm>/<probe>.calls.json
//   <case>/<arm>.calls.json
// Arms are base, candidate, rollback (falls back to base) and repair-<n>
// (falls back to repair). A repair proposal is repair-<n>.json or repair.json
// at the top of the folder: { "files": { "SKILL.md": "..." } }.
import fs from "node:fs";
import path from "node:path";
import { runCalls } from "../world.mjs";
import { GateError } from "../cases.mjs";

function resolveCalls(dir, caseId, arm, probeId, sample) {
  const arms = [arm, ...(arm === "rollback" ? ["base"] : []), ...(/^repair-\d+$/.test(arm) ? ["repair"] : [])];
  for (const a of arms) for (const f of [path.join(caseId, a, probeId + "." + sample + ".calls.json"), path.join(caseId, a, probeId + ".calls.json"), path.join(caseId, a + ".calls.json")]) {
    if (fs.existsSync(path.join(dir, f))) return path.join(dir, f);
  }
  return null;
}

// shell: "simulated" applies a recorded call's simulated_effects when it has
// them and runs the command in the sandbox otherwise; "execute" always runs it.
export function replayHarness({ dir, shell = "simulated" }) {
  if (!dir || !fs.existsSync(dir)) throw new GateError("--replay needs a folder of recorded calls" + (dir ? ": " + dir + " not found" : ""));
  return {
    name: "replay",
    async run({ caseId, arm, probeId, sample, world, runDir }) {
      const file = resolveCalls(dir, caseId, arm, probeId, sample);
      if (!file) return { trace: [], provider_stop: null, error: "no recorded calls for " + caseId + " " + arm + " " + probeId + " sample " + sample };
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      const calls = Array.isArray(raw) ? raw : raw.calls ?? [];
      const trace = await runCalls(world, calls, { shell, runDir });
      return { trace, provider_stop: Array.isArray(raw) ? null : raw.provider_stop ?? null };
    },
    async proposeRepair({ attempt }) {
      for (const f of ["repair-" + attempt + ".json", "repair.json"]) if (fs.existsSync(path.join(dir, f))) return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      return null;
    },
  };
}
