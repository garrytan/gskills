import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, delimiter } from "node:path";
import { spawnSync } from "node:child_process";
import { advise, finding, parseFrontmatter, skillDirs } from "../lib.mjs";
import { SHARED } from "../../../lib/install/gbrain.mjs";
import { lockedUpstreamSkills } from "./page-types.mjs";
import { looksLikeSecret, looksLikeSecretScope, parseCredentialRequirements } from "../../../lib/core/credentials.js";
import { detectRawApplicabilitySyntaxIssues, parseApplicability } from "../../../lib/core/resolver.js";

function loadAllowedGateIds(root) {
  const schemaPath = join(root, "docs", "schemas", "ghw-gates.v1.json");
  if (!existsSync(schemaPath)) return null;
  try {
    const doc = JSON.parse(readFileSync(schemaPath, "utf8"));
    const enumIds = doc?.$defs?.gate_id?.enum;
    if (Array.isArray(enumIds) && enumIds.length > 0 && enumIds.every((x) => typeof x === "string")) {
      return new Set(enumIds);
    }
  } catch {}
  return null;
}

export const id = "frontmatter";
export const description = "every skill has a SKILL.md whose frontmatter parses, names its folder, describes itself, declares mutating (for unlocked gskills-owned skills), validates credentials, marks every session-start skill audience: owner, and passes GBrain's own frontmatter validator";

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const ENV = /^[A-Z][A-Z0-9_]*$/;

export function findGbrain(options) {
  if (options.gbrain === false) return null;
  const explicit = options.gbrain || process.env.GBRAIN_BIN;
  if (explicit) return explicit;
  for (const dir of (process.env.PATH || "").split(delimiter)) if (dir && existsSync(join(dir, "gbrain"))) return join(dir, "gbrain");
  return null;
}

function scanObjectForSecrets(value, inScopes = false) {
  if (typeof value === "string") return inScopes ? looksLikeSecretScope(value) : looksLikeSecret(value);
  if (Array.isArray(value)) return value.some((v) => scanObjectForSecrets(v, inScopes));
  if (value && typeof value === "object") {
    return Object.entries(value).some(([k, v]) => looksLikeSecret(k) || scanObjectForSecrets(v, k === "scopes"));
  }
  return false;
}

export function run(ctx) {
  const out = [];
  const locked = lockedUpstreamSkills(ctx);
  const allowedGateIds = loadAllowedGateIds(ctx.root);
  const skillsRoot = join(ctx.root, "skills");
  if (existsSync(skillsRoot)) {
    for (const e of readdirSync(skillsRoot)) {
      const p = join(skillsRoot, e);
      if (statSync(p).isDirectory() && !SHARED.includes(e) && !existsSync(join(p, "SKILL.md"))) out.push(finding(id, "skills/" + e, 0, "skill folder has no SKILL.md"));
    }
  }
  const dirs = skillDirs(ctx.files);
  for (const dir of dirs) {
    const rel = "skills/" + dir + "/SKILL.md";
    const text = ctx.text(rel);
    if (text == null) { out.push(finding(id, rel, 0, "SKILL.md is not readable text")); continue; }
    const fm = parseFrontmatter(text);
    if (fm.error) { out.push(finding(id, rel, fm.line, fm.error)); continue; }
    const { data, lineOfKey } = fm;
    const at = (k) => lineOfKey[k] || 1;
    if (typeof data.name !== "string" || !data.name) out.push(finding(id, rel, 1, "frontmatter needs a name"));
    else {
      if (!NAME.test(data.name)) out.push(finding(id, rel, at("name"), "name must be lower-case words joined by hyphens"));
      if (data.name !== dir) out.push(finding(id, rel, at("name"), "name " + JSON.stringify(data.name) + " does not match its folder " + JSON.stringify(dir)));
    }
    if (typeof data.description !== "string" || !data.description.trim()) out.push(finding(id, rel, at("description"), "frontmatter needs a description"));
    else if (data.description.trim().length < 20) advise(ctx, finding(id, rel, at("description"), "frontmatter needs a description of at least 20 characters"));
    else if (data.description.trim().length > 1024) advise(ctx, finding(id, rel, at("description"), "description is " + data.description.trim().length + " characters (maximum 1024)"));
    if ("triggers" in data) {
      if (!Array.isArray(data.triggers) || data.triggers.length === 0 || data.triggers.some((t) => typeof t !== "string" || !t.trim())) out.push(finding(id, rel, at("triggers"), "triggers must be a non-empty list of non-empty strings"));
      else if (new Set(data.triggers.map((t) => t.toLowerCase())).size !== data.triggers.length) advise(ctx, finding(id, rel, at("triggers"), "triggers has duplicates"));
    }
    if (!locked.has(dir)) {
      if (!("mutating" in data) || typeof data.mutating !== "boolean") {
        out.push(finding(id, rel, at("mutating"), "frontmatter needs a boolean mutating field"));
      }
    } else if ("mutating" in data && typeof data.mutating !== "boolean") {
      out.push(finding(id, rel, at("mutating"), "mutating must be a boolean"));
    }
    if (data.proactive === "session-start" && data.audience !== "owner") out.push(finding(id, rel, at("proactive"), "a session-start skill reads the owner's own data, so it needs audience: owner"));
    if ("audience" in data && data.audience !== "owner") out.push(finding(id, rel, at("audience"), "audience must be owner when it is set"));
    if ("env" in data && data.env !== null && (!Array.isArray(data.env) || data.env.some((v) => typeof v !== "string" || !ENV.test(v)))) out.push(finding(id, rel, at("env"), "env must be a list of environment variable names in upper case"));
    if ("credentials" in data && data.credentials !== null) {
      if (scanObjectForSecrets(data.credentials)) {
        out.push(finding(id, rel, at("credentials"), "credentials must never contain secret-like literal values"));
      }
      const { problems } = parseCredentialRequirements(data.credentials, {
        skillEnv: Array.isArray(data.env) ? data.env.filter((v) => typeof v === "string") : [],
        strict: true,
      });
      for (const p of problems) out.push(finding(id, rel, at("credentials"), p));
    }
    if ("failure_modes" in data || "anti_triggers" in data || "check_profile" in data) {
      const fmRawEnd = text.indexOf("\n---", 3);
      const rawFm = fmRawEnd > 0 ? text.slice(4, fmRawEnd) : "";
      const parsedApp = parseApplicability(data, rawFm, {
        ...(allowedGateIds ? { allowedGateIds } : {}),
      });
      for (const err of parsedApp.problems) {
        const errKey = err.startsWith("check_profile") ? "check_profile" : err.startsWith("anti_triggers") ? "anti_triggers" : "failure_modes";
        out.push(finding(id, rel, at(errKey), err));
      }
    }
  }
  const gbrain = findGbrain(ctx.options);
  if (!gbrain) {
    if (ctx.options.requireGbrain) out.push(finding(id, "skills", 0, "GBrain is required for this run but no gbrain command was found (set GBRAIN_BIN or put gbrain on PATH)"));
    else ctx.notes.push("frontmatter: GBrain not found, so GBrain's frontmatter validator was skipped");
    return out;
  }
  if (!dirs.length) { ctx.notes.push("frontmatter: no skills yet, so GBrain's frontmatter validator had nothing to read"); return out; }
  const paths = dirs.map((d) => join(ctx.root, "skills", d, "SKILL.md"));
  const res = spawnSync(gbrain, ["frontmatter", "validate", ...paths, "--json"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  let report;
  try { report = JSON.parse(res.stdout); } catch { out.push(finding(id, "skills", 0, "gbrain frontmatter validate did not return JSON (exit " + res.status + "): " + (res.stderr || "").trim().split("\n")[0])); return out; }
  if (!report || !Array.isArray(report.results) || (res.status !== 0 && !report.results.some((r) => r.errors?.length))) { out.push(finding(id, "skills", 0, "gbrain frontmatter validate failed (exit " + res.status + ") without reporting validation errors: " + ((res.stderr || "").trim().split("\n")[0] || res.stdout.trim().slice(0, 200)))); return out; }
  for (const r of report.results) for (const e of r.errors || []) {
    const rel = r.path.startsWith(ctx.root) ? r.path.slice(ctx.root.length + 1) : r.path;
    out.push(finding(id, rel, e.line || 0, "GBrain frontmatter validator: " + e.code + ": " + e.message));
  }
  return out;
}
