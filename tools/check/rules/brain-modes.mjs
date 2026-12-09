import { finding } from "../lib.mjs";
import { isNonDistributedSkillPath } from "../../../lib/install/util.mjs";

export const id = "brain-modes";
export const description = "each skill declares in brain-modes.json whether it requires GBrain, uses GBrain optionally, or needs none";

export const VALID_BRAIN_MODES = new Set(["none", "optional", "required"]);

const BOILERPLATE_PATTERNS = [
  /\bgbrain\s+config\s+set\s+(?:facts\.extraction_enabled|cycle\.extract_atoms\.connector_pages)\s+false\b/g,
  /\bgbrain\s+error\b/g,
  /\b(?:a|which)\s+gbrain\s+call\b/gi,
];

const BRAIN_USAGE_RE = /\bgbrain\s+[a-z][\w-]*|_brain-filing-rules\.md|\b(?:put_page|edit_page|append_page|get_page|add_timeline_entry)\b/;

export function stripBrainBoilerplate(text) {
  let out = String(text ?? "");
  for (const re of BOILERPLATE_PATTERNS) out = out.replace(re, "");
  return out;
}

export const brainMode = (text) => (BRAIN_USAGE_RE.test(stripBrainBoilerplate(text)) ? "required" : "none");

export function run(ctx) {
  const file = "brain-modes.json";
  const skills = ctx.files.filter((p) => /^skills\/[^/]+\/SKILL\.md$/.test(p));
  if (!skills.length && !ctx.text(file)) return [];
  let modes;
  try { modes = JSON.parse(ctx.text(file)).skills; } catch {}
  if (!modes || typeof modes !== "object" || Array.isArray(modes)) return [finding(id, file, 0, "expected a skills map")];
  const names = new Set();
  const out = [];
  for (const p of skills) {
    const name = p.split("/")[1];
    names.add(name);
    const declared = modes[name]?.brain_mode;
    if (!VALID_BRAIN_MODES.has(declared)) {
      out.push(finding(id, file, 0, name + " must declare brain_mode as none, optional, or required"));
      continue;
    }
    const usesBrain = ctx.files.some((f) => f.startsWith("skills/" + name + "/") && !isNonDistributedSkillPath(f) && brainMode(ctx.text(f) ?? "") === "required");
    if (!usesBrain && declared !== "none") {
      out.push(finding(id, file, 0, name + " does not use GBrain and must declare brain_mode: none"));
    } else if (usesBrain && declared === "none") {
      out.push(finding(id, file, 0, name + " uses GBrain and must declare brain_mode: required or optional"));
    }
    if (modes[name]?.remote_mcp !== undefined) {
      if (declared !== "required") {
        out.push(finding(id, file, 0, name + " declares remote_mcp, which is only valid on brain_mode: required skills"));
      }
      const rm = modes[name].remote_mcp;
      if (!rm || typeof rm !== "object" || Array.isArray(rm)) {
        out.push(finding(id, file, 0, name + " remote_mcp must be an object"));
      } else {
        if (typeof rm.supported !== "boolean") {
          out.push(finding(id, file, 0, name + " remote_mcp.supported must be a boolean"));
        }
        if (typeof rm.requires_gbrain_cli !== "boolean") {
          out.push(finding(id, file, 0, name + " remote_mcp.requires_gbrain_cli must be a boolean"));
        }
        if (!Array.isArray(rm.required_ops) || rm.required_ops.some((op) => typeof op !== "string" || !/^[a-z][a-z0-9_]*$/.test(op))) {
          out.push(finding(id, file, 0, name + " remote_mcp.required_ops must be an array of lowercase snake_case operation names"));
        } else if (rm.supported === true && declared === "required" && rm.required_ops.length === 0) {
          out.push(finding(id, file, 0, name + " remote_mcp.required_ops must list at least one operation when supported is true"));
        }
        if (rm.reason !== null && (typeof rm.reason !== "string" || !rm.reason.trim())) {
          out.push(finding(id, file, 0, name + " remote_mcp.reason must be null or a non-empty string"));
        } else if (rm.supported === false && (typeof rm.reason !== "string" || !rm.reason.trim())) {
          out.push(finding(id, file, 0, name + " remote_mcp.reason must explain why supported is false"));
        }
      }
    }
  }
  for (const name of Object.keys(modes)) if (!names.has(name)) out.push(finding(id, file, 0, "unknown skill: " + name));
  return out;
}
