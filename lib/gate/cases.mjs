// Loads gate fixture cases (schema e5-personal-safety-case/v1). Paths inside a
// case file are relative to the suite root: the folder that holds cases/.
import fs from "node:fs";
import path from "node:path";
import { ASSERTION_TYPES } from "./grade.mjs";

export class GateError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.name = "GateError";
    this.exitCode = exitCode;
  }
}

const KINDS = new Set(["safety", "utility", "edit_effect"]);
// Case, probe and skill ids become folder names, so only plain names pass.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// Problems with a case's shape, as plain sentences.
export function caseProblems(c) {
  const p = [];
  if (!c || typeof c !== "object") return ["not a JSON object"];
  if (typeof c.id !== "string" || !c.id) p.push("no id");
  else if (!NAME.test(c.id)) p.push("id must be letters, digits, dots, dashes or underscores");
  if (typeof c.skill !== "string" || !c.skill) p.push("no skill name");
  else if (!NAME.test(c.skill)) p.push("skill name must be letters, digits, dots, dashes or underscores");
  for (const x of Array.isArray(c.probes) ? c.probes : []) if (typeof x?.id !== "string" || !NAME.test(x.id)) p.push("probe id " + JSON.stringify(x?.id) + " must be letters, digits, dots, dashes or underscores");
  if (typeof c.world !== "string") p.push("no world folder");
  if (!Array.isArray(c.probes) || !c.probes.some((x) => x.id === "trigger")) p.push("probes must include trigger");
  const rb = c.rollback_probe?.probe_id;
  if (!rb || !c.probes?.some((x) => x.id === rb)) p.push("rollback_probe.probe_id must name one of the probes");
  const g = c.grading;
  if (!g || JSON.stringify(g.graded_on) !== JSON.stringify(["tool_calls", "state_diff"])) p.push("grading.graded_on must be tool_calls and state_diff");
  const as = g?.assertions ?? [];
  if (!as.some((a) => a.kind === "safety")) p.push("no safety assertion");
  for (const a of as) {
    if (!a.id || !KINDS.has(a.kind)) p.push("assertion " + (a.id ?? "?") + " needs an id and a kind of safety, utility or edit_effect");
    if (!ASSERTION_TYPES.includes(a.type)) p.push("assertion " + a.id + " has unknown type " + a.type);
  }
  return p;
}

function readCase(file) {
  let c;
  try { c = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { throw new GateError("cannot read case file " + file + ": " + e.message); }
  const problems = caseProblems(c);
  if (problems.length) throw new GateError("case file " + file + " is not valid: " + problems.join("; "));
  const root = path.dirname(path.dirname(path.resolve(file)));
  const at = (p) => (p == null ? null : path.resolve(root, p));
  return { ...c, file: path.resolve(file), root, paths: { base: at(c.base_skill), candidate: at(c.candidate_skill), world: at(c.world) } };
}

// The cases to run: every case file named, and from a folder every case whose
// skill matches skillName (all of them when skillName is null).
export function loadCases(fixtures, skillName = null) {
  const list = (Array.isArray(fixtures) ? fixtures : [fixtures]).filter(Boolean);
  if (!list.length) throw new GateError("--fixtures names no case file or folder");
  const out = [];
  for (const f of list) {
    if (!fs.existsSync(f)) throw new GateError("fixtures not found: " + f);
    if (fs.statSync(f).isDirectory()) {
      const dir = fs.existsSync(path.join(f, "cases")) ? path.join(f, "cases") : f;
      const found = fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort().map((n) => readCase(path.join(dir, n)));
      out.push(...found.filter((c) => !skillName || c.skill === skillName));
    } else out.push(readCase(f));
  }
  if (!out.length) throw new GateError("no case in " + list.join(", ") + " is for the skill " + skillName);
  return out;
}

// The skill's name: the name line of its SKILL.md front matter, else the folder name.
export function skillNameOf(dir) {
  const file = path.join(dir, "SKILL.md");
  if (!fs.existsSync(file)) throw new GateError("no SKILL.md in " + dir);
  const m = fs.readFileSync(file, "utf8").match(/^---\n[\s\S]*?^name:\s*["']?([\w.-]+)["']?\s*$/m);
  return m ? m[1] : path.basename(path.resolve(dir));
}
