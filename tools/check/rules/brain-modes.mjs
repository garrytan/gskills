import { finding, parseFrontmatter } from "../lib.mjs";
import { isNonDistributedSkillPath } from "../../../lib/install/util.mjs";

export const id = "brain-modes";
export const description = "each skill declares in brain-modes.json whether it requires GBrain, uses GBrain optionally, or needs none, plus strict remote metadata for brain-using skills";

export const VALID_BRAIN_MODES = new Set(["none", "optional", "required"]);
export const VALID_BRAIN_OPS = new Set(["read", "write", "host"]);
export const VALID_REMOTE_STATUS = new Set(["pass", "degraded", "host-only"]);

const BOILERPLATE_PATTERNS = [
  /\bgbrain\s+config\s+set\s+(?:facts\.extraction_enabled|cycle\.extract_atoms\.connector_pages)\s+false\b/g,
  /\bgbrain\s+error\b/g,
  /\b(?:a|which)\s+gbrain\s+call\b/gi,
];

const BRAIN_USAGE_RE = /\bgbrain\s+[a-z][\w-]*|_brain-filing-rules\.md|\b(?:put_page|edit_page|append_page|get_page|add_timeline_entry)\b/;
const SCRIPT_SPAWNS_GBRAIN_RE = /\b(?:run|spawn|spawnSync|execFile|execFileSync)\s*\(\s*["']gbrain["']|\bresolveGbrainBin\b/;

export function stripBrainBoilerplate(text) {
  let out = String(text ?? "");
  for (const re of BOILERPLATE_PATTERNS) out = out.replace(re, "");
  return out;
}

export const brainMode = (text) => (BRAIN_USAGE_RE.test(stripBrainBoilerplate(text)) ? "required" : "none");

function isUniqueStringArray(val) {
  if (!Array.isArray(val)) return false;
  const seen = new Set();
  for (const item of val) {
    if (typeof item !== "string" || !item.trim() || seen.has(item)) return false;
    seen.add(item);
  }
  return true;
}

function validateRemoteMetadata(file, name, entry, fmData, spawnsGbrainScript, out) {
  const ops = entry.brain_ops;
  if (!Array.isArray(ops) || ops.length === 0 || !isUniqueStringArray(ops) || ops.some((o) => !VALID_BRAIN_OPS.has(o))) {
    out.push(finding(id, file, 0, name + " must declare brain_ops as a non-empty unique array of read, write, or host"));
    return;
  }
  const status = entry.remote_status;
  if (!VALID_REMOTE_STATUS.has(status)) {
    out.push(finding(id, file, 0, name + " must declare remote_status as pass, degraded, or host-only"));
    return;
  }
  const rm = entry.remote_mcp;
  if (!rm || typeof rm !== "object" || Array.isArray(rm)) {
    out.push(finding(id, file, 0, name + " must declare a remote_mcp object"));
    return;
  }
  if (typeof rm.supported !== "boolean") {
    out.push(finding(id, file, 0, name + " remote_mcp.supported must be a boolean"));
  }
  if (typeof rm.requires_gbrain_cli !== "boolean") {
    out.push(finding(id, file, 0, name + " remote_mcp.requires_gbrain_cli must be a boolean"));
  }
  if (!isUniqueStringArray(rm.required_ops) || rm.required_ops.some((op) => !/^[a-z][a-z0-9_]*$/.test(op))) {
    out.push(finding(id, file, 0, name + " remote_mcp.required_ops must be a unique array of lowercase snake_case operation names"));
  } else if (rm.supported === true && entry.brain_mode === "required" && rm.required_ops.length === 0) {
    out.push(finding(id, file, 0, name + " remote_mcp.required_ops must list at least one operation when supported is true"));
  }
  if (!isUniqueStringArray(rm.optional_ops) || rm.optional_ops.some((op) => !/^[a-z][a-z0-9_]*$/.test(op))) {
    out.push(finding(id, file, 0, name + " remote_mcp.optional_ops must be a unique array of lowercase snake_case operation names"));
  }
  if (typeof rm.requires_unconstrained_write !== "boolean") {
    out.push(finding(id, file, 0, name + " remote_mcp.requires_unconstrained_write must be a boolean"));
  }
  if (rm.expected_after !== null && (typeof rm.expected_after !== "string" || !rm.expected_after.trim())) {
    out.push(finding(id, file, 0, name + " remote_mcp.expected_after must be null or a non-empty string"));
  }
  if (rm.reason !== undefined && rm.reason !== null && (typeof rm.reason !== "string" || !rm.reason.trim())) {
    out.push(finding(id, file, 0, name + " remote_mcp.reason must be null or a non-empty string"));
  } else if (rm.supported === false && (typeof rm.reason !== "string" || !rm.reason.trim())) {
    out.push(finding(id, file, 0, name + " remote_mcp.reason must explain why supported is false"));
  }

  // Cross-field invariants
  const isHostOnly = status === "host-only";
  if (isHostOnly && (rm.supported !== false || !ops.includes("host"))) {
    out.push(finding(id, file, 0, name + " with remote_status: host-only must set remote_mcp.supported: false and include host in brain_ops"));
  }
  if (!isHostOnly && rm.supported === false) {
    out.push(finding(id, file, 0, name + " with remote_mcp.supported: false must declare remote_status: host-only"));
  }
  if (rm.supported === false && Array.isArray(rm.required_ops) && rm.required_ops.length > 0) {
    out.push(finding(id, file, 0, name + " with remote_mcp.supported: false must declare empty remote_mcp.required_ops"));
  }
  if (!ops.includes("write") && rm.requires_unconstrained_write === true) {
    out.push(finding(id, file, 0, name + " sets requires_unconstrained_write: true without write in brain_ops"));
  }

  // Frontmatter invariants
  if (fmData) {
    if ((fmData.mutating === false || String(fmData.mutating) === "false") && ops.includes("write")) {
      out.push(finding(id, file, 0, name + " has mutating: false in SKILL.md and must not include write in brain_ops"));
    }
    if ((fmData.writes_pages === true || String(fmData.writes_pages) === "true") && !ops.includes("write") && !ops.includes("host")) {
      out.push(finding(id, file, 0, name + " has writes_pages: true in SKILL.md and must include write or host in brain_ops"));
    }
  }

  // Script CLI invariant
  if (spawnsGbrainScript && rm.supported === true && rm.requires_gbrain_cli !== true) {
    out.push(finding(id, file, 0, name + " spawns gbrain from scripts/ and must set remote_mcp.requires_gbrain_cli: true"));
  }
}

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
    const entry = modes[name];
    const declared = entry?.brain_mode;
    if (!VALID_BRAIN_MODES.has(declared)) {
      out.push(finding(id, file, 0, name + " must declare brain_mode as none, optional, or required"));
      continue;
    }
    const skillFiles = ctx.files.filter((f) => f.startsWith("skills/" + name + "/") && !isNonDistributedSkillPath(f));
    const usesBrain = skillFiles.some((f) => brainMode(ctx.text(f) ?? "") === "required");
    if (!usesBrain && declared !== "none") {
      out.push(finding(id, file, 0, name + " does not use GBrain and must declare brain_mode: none"));
      continue;
    }
    if (usesBrain && declared === "none") {
      out.push(finding(id, file, 0, name + " uses GBrain and must declare brain_mode: required or optional"));
      continue;
    }
    if (declared === "none") {
      if (entry.remote_mcp !== undefined) {
        out.push(finding(id, file, 0, name + " declares remote_mcp, which is not valid on brain_mode: none skills"));
      }
      if (entry.brain_ops !== undefined || entry.remote_status !== undefined) {
        out.push(finding(id, file, 0, name + " has brain_mode: none and must not declare remote metadata"));
      }
      continue;
    }
    const fm = parseFrontmatter(ctx.text(p) || "");
    const spawnsGbrainScript = skillFiles.some(
      (f) => /^skills\/[^/]+\/scripts\/.*\.(?:mjs|js|sh)$/.test(f) && SCRIPT_SPAWNS_GBRAIN_RE.test(ctx.text(f) ?? ""),
    );
    validateRemoteMetadata(file, name, entry, fm.error ? null : fm.data, spawnsGbrainScript, out);
  }
  for (const name of Object.keys(modes)) if (!names.has(name)) out.push(finding(id, file, 0, "unknown skill: " + name));
  return out;
}
