#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { advise, listFiles, readText, format } from "./lib.mjs";
import {
  ALLOWLISTABLE_PROVENANCE_CODES,
  READ_ONLY_RECOVERY,
  parseJsonRedacted,
} from "../provenance/lib.mjs";
import * as contract from "./rules/contract.mjs";
import * as frontmatter from "./rules/frontmatter.mjs";
import * as helperClosure from "./rules/helper-closure.mjs";
import * as linkClosure from "./rules/link-closure.mjs";
import * as skillLocalRefs from "./rules/skill-local-refs.mjs";
import * as gfmTables from "./rules/gfm-tables.mjs";
import * as envKeys from "./rules/env-keys.mjs";
import * as sensitiveData from "./rules/sensitive-data.mjs";
import * as ownerPhrasing from "./rules/owner-phrasing.mjs";
import * as datedIncident from "./rules/dated-incident.mjs";
import * as contentPolicy from "./rules/content-policy.mjs";
import * as installSets from "./rules/install-sets.mjs";
import * as brainModes from "./rules/brain-modes.mjs";
import * as actionPins from "./rules/action-pins.mjs";
import * as contractLines from "./rules/contract-lines.mjs";
import * as releaseManifest from "./rules/release-manifest.mjs";
import * as harnessTernary from "./rules/harness-ternary.mjs";
import * as installProfile from "./rules/install-profile.mjs";
import * as pageTypes from "./rules/page-types.mjs";
import * as evalAndResearchHygiene from "./rules/eval-and-research-hygiene.mjs";
import * as composes from "./rules/composes.mjs";
import * as provenance from "./rules/provenance.mjs";
import * as mechCleanRoom from "./rules/mech-clean-room.mjs";
import * as catalog from "../catalog/rule.mjs";
import * as guard from "../guard/rule.mjs";
import * as jobs from "../jobs/rule.mjs";
import * as issueForm from "../issue-form/rule.mjs";

export const RULES = [contract, frontmatter, composes, provenance, mechCleanRoom, helperClosure, linkClosure, skillLocalRefs, gfmTables, envKeys, sensitiveData, ownerPhrasing, datedIncident, contentPolicy, installSets, brainModes, actionPins, catalog, guard, jobs, issueForm, contractLines, releaseManifest, harnessTernary, installProfile, pageTypes, evalAndResearchHygiene];

/** The permanent harms a check may block for. A check that prevents none of them only warns. */
export const HARMS = ["security", "leaked secrets or private data", "data loss or corruption", "unauthorized action or spending", "unsafe physical operation", "broken upgrade or recovery", "a wrong published number"];

/** The checks that were here before a check had to name its harm. They keep blocking as they did; don't add to this list. */
export const EARLIER_CHECKS = new Set(["contract", "frontmatter", "composes", "provenance", "mech-clean-room", "helper-closure", "link-closure", "skill-local-refs", "gfm-tables", "env-keys", "sensitive-data", "owner-phrasing", "dated-incident", "content-policy", "install-sets", "brain-modes", "action-pins", "catalog", "guard", "jobs", "issue-form", "contract-lines", "release-manifest", "harness-ternary", "install-profile", "page-types", "eval-and-research-hygiene"]);

function mayBlock(rule) {
  if (rule.prevents !== undefined && !HARMS.includes(rule.prevents)) throw new Error("check " + rule.id + " names an unknown harm " + JSON.stringify(rule.prevents) + "; use one of: " + HARMS.join(", "));
  return EARLIER_CHECKS.has(rule.id) || rule.prevents !== undefined;
}

const USAGE = "usage: node tools/check/run.mjs [--root DIR] [--only rule,rule] [--warnings summary|all|off] [--release] [--require-gbrain] [--gbrain PATH] [--manifest FILE] [--list-keys] [--json] [--list-rules]";
const VALID_WARNINGS = new Set(["summary", "all", "off"]);
const ALLOW_DOCS = "tools/check/README.md#confirmed-exceptions";

function makeAllowInvalidError(message, { index = null, fix = "Fix tools/check/allow.json entries to match the confirmed-exceptions contract." } = {}) {
  const err = new Error(message);
  err.code = "GSKILLS_CHECK_ALLOW_INVALID";
  err.index = index;
  err.fix = fix;
  err.recovery = READ_ONLY_RECOVERY;
  err.docs = ALLOW_DOCS;
  return err;
}

export function loadAllow(root) {
  const path = join(root, "tools/check/allow.json");
  if (!existsSync(path)) return [];
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    throw makeAllowInvalidError("tools/check/allow.json could not be read (" + (err?.code ?? "EIO") + ")", {
      fix: "Ensure tools/check/allow.json is a readable UTF-8 JSON file.",
    });
  }
  const parsed = parseJsonRedacted(raw);
  if (!parsed.ok) {
    const pos = parsed.byteOffset !== null ? "line " + parsed.line + ", byte " + parsed.byteOffset : "line " + parsed.line;
    throw makeAllowInvalidError("tools/check/allow.json is not valid JSON (" + parsed.reason + " at " + pos + ")", {
      fix: "Fix JSON syntax in tools/check/allow.json near " + pos + ".",
    });
  }
  const list = parsed.value;
  if (!Array.isArray(list)) {
    throw makeAllowInvalidError("tools/check/allow.json root must be a JSON array", {
      fix: "Wrap allowlist entries in a top-level JSON array in tools/check/allow.json.",
    });
  }
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    const loc = "tools/check/allow.json[" + i + "]";
    if (!a || typeof a !== "object" || Array.isArray(a) || typeof a.rule !== "string" || !a.rule || typeof a.path !== "string" || !a.path || typeof a.reason !== "string" || a.reason.trim().length < 10) {
      throw makeAllowInvalidError(loc + ": each entry needs rule, path and a reason of at least 10 characters", {
        index: i,
        fix: "Set non-empty string rule, path, and a reason (>= 10 chars) on " + loc + ".",
      });
    }
    if (a.rule === "composes" || a.rule.startsWith("composes/")) {
      if (a.rule !== "composes" || a.code !== "composes/duplication" || typeof a.child !== "string" || !a.child.trim() || a.path.endsWith("/")) {
        throw makeAllowInvalidError(loc + ': composes entries must specify { rule: "composes", code: "composes/duplication", path (exact file), child, reason }', {
          index: i,
          fix: 'Scope composes entries in ' + loc + ' to { rule: "composes", code: "composes/duplication", path, child, reason }.',
        });
      }
    }
    if (a.rule === "sensitive-data" || a.rule.startsWith("sensitive-data/")) {
      if (!/^sensitive-data\/[a-z-]+$/.test(a.rule) || a.path.endsWith("/") || typeof a.line_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(a.line_sha256)) {
        throw makeAllowInvalidError(loc + ': sensitive-data entries must specify { rule: "sensitive-data/<kind>", path (exact file), line_sha256, reason }', {
          index: i,
          fix: "Scope " + loc + " to one kind, one exact file path and the SHA-256 of the one checked line.",
        });
      }
    }
    if (a.rule === "provenance" || a.rule.startsWith("provenance/")) {
      if (
        a.rule !== "provenance" ||
        typeof a.code !== "string" ||
        !ALLOWLISTABLE_PROVENANCE_CODES.has(a.code) ||
        a.path.endsWith("/")
      ) {
        throw makeAllowInvalidError(
          loc + ": provenance entries must specify { rule: \"provenance\", code (" + [...ALLOWLISTABLE_PROVENANCE_CODES].join(" | ") + "), path (exact file without trailing /), reason }",
          {
            index: i,
            fix: "Update " + loc + " to use rule \"provenance\", an allowlistable GSKILLS_CHECK_PROVENANCE_* code, and an exact file path (no trailing /).",
          },
        );
      }
    }
  }
  return list;
}

function matchesAllowEntry(a, f, ctx) {
  if (f.rule.startsWith("sensitive-data/")) {
    if (a.rule !== f.rule || a.path !== f.path) return false;
    const line = ctx.text(f.path)?.split(/\r?\n/)[f.line - 1];
    return line !== undefined && createHash("sha256").update(line).digest("hex") === a.line_sha256;
  }
  if (f.rule === "composes" || f.rule.startsWith("composes/")) {
    return (
      a.rule === "composes" &&
      a.code === "composes/duplication" &&
      f.code === "composes/duplication" &&
      a.path === f.path &&
      a.child === f.child
    );
  }
  if (f.rule === "provenance" || f.rule.startsWith("provenance/")) {
    return (
      a.rule === "provenance" &&
      typeof a.code === "string" &&
      ALLOWLISTABLE_PROVENANCE_CODES.has(a.code) &&
      a.code === f.code &&
      !a.path.endsWith("/") &&
      a.path === f.path
    );
  }
  return (
    (a.rule === f.rule || a.rule === f.rule.split("/")[0]) &&
    (a.path === f.path || (a.path.endsWith("/") && f.path.startsWith(a.path)))
  );
}

export function check(root, options = {}) {
  const files = listFiles(root);
  const cache = new Map();
  const warningsMode = options.warnings ?? "summary";
  const ctx = {
    root,
    files,
    options,
    notes: [],
    warnings: [],
    stats: {},
    text: (rel) => {
      if (!cache.has(rel)) cache.set(rel, existsSync(join(root, rel)) ? readText(root, rel) : null);
      return cache.get(rel);
    },
  };
  const only = options.only ? new Set(options.only) : null;
  const allow = loadAllow(root);
  const findings = [];
  for (const rule of options.rules ?? RULES) {
    if (only && !only.has(rule.id)) continue;
    const blocks = mayBlock(rule);
    for (const f of rule.run(ctx)) {
      if (!blocks) advise(ctx, f);
      else if (!allow.some((a) => matchesAllowEntry(a, f, ctx))) findings.push(f);
    }
  }

  const warnings = ctx.warnings.filter((w) => !allow.some((a) => matchesAllowEntry(a, w, ctx)));
  const warning_counts = Object.create(null);
  const suppressed = Object.create(null);
  for (const w of warnings) {
    const key = w.code || w.rule;
    warning_counts[key] = (warning_counts[key] ?? 0) + 1;
    const isSuppressed =
      warningsMode === "off" ||
      (warningsMode === "summary" && w.suppressed_by_default === true);
    if (isSuppressed) {
      suppressed[key] = (suppressed[key] ?? 0) + 1;
    }
  }

  return {
    findings,
    warnings,
    warning_counts: { ...warning_counts },
    suppressed: { ...suppressed },
    stats: ctx.stats,
    notes: ctx.notes,
    ctx,
  };
}

function emitCliError(jsonMode, code, message, { index = null, fix = USAGE, docs = null } = {}) {
  if (jsonMode) {
    console.log(JSON.stringify({
      ok: false,
      error: {
        code,
        message,
        ...(index !== null ? { index } : {}),
        fix,
        recovery: READ_ONLY_RECOVERY,
        ...(docs ? { docs } : {}),
      },
    }, null, 2));
  } else {
    console.error(code + ": " + message);
    if (fix) console.error("fix: " + fix);
    console.error("recovery: nothing was changed (read-only check; retries_safe=0)");
    if (docs) console.error("docs: " + docs);
  }
  return 2;
}

function main(argv) {
  const jsonRequested = argv.includes("--json");
  const o = { root: process.cwd(), warnings: "summary" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") {
      if (i + 1 >= argv.length) return emitCliError(jsonRequested, "GSKILLS_CHECK_CLI_USAGE", "--root requires a directory path");
      o.root = argv[++i];
    } else if (a === "--only") {
      if (i + 1 >= argv.length) return emitCliError(jsonRequested, "GSKILLS_CHECK_CLI_USAGE", "--only requires a comma-separated rule list");
      o.only = (argv[++i] || "").split(",").filter(Boolean);
    } else if (a === "--warnings") {
      if (i + 1 >= argv.length) return emitCliError(jsonRequested, "GSKILLS_CHECK_CLI_USAGE", "--warnings requires one of: summary, all, off");
      o.warnings = argv[++i];
    } else if (a.startsWith("--warnings=")) {
      o.warnings = a.slice("--warnings=".length);
    } else if (a === "--release") o.release = true;
    else if (a === "--require-gbrain") o.requireGbrain = true;
    else if (a === "--gbrain") o.gbrain = argv[++i];
    else if (a === "--manifest") o.manifest = argv[++i];
    else if (a === "--list-keys") o.listKeys = true;
    else if (a === "--json") o.json = true;
    else if (a === "--list-rules") { for (const r of RULES) console.log(r.id + "  " + r.description); return 0; }
    else if (a === "-h" || a === "--help") { console.log(USAGE); return 0; }
    else return emitCliError(jsonRequested, "GSKILLS_CHECK_CLI_USAGE", "unknown option " + a);
  }
  if (!VALID_WARNINGS.has(o.warnings)) {
    return emitCliError(Boolean(o.json), "GSKILLS_CHECK_CLI_USAGE", "invalid --warnings value (expected summary, all, or off)");
  }
  o.root = resolve(o.root);
  if (o.only) {
    for (const id of o.only) {
      if (!RULES.some((r) => r.id === id)) {
        return emitCliError(Boolean(o.json), "GSKILLS_CHECK_CLI_USAGE", "unknown rule " + id + "; see --list-rules");
      }
    }
  }
  if (o.listKeys) {
    const files = listFiles(o.root);
    const ctx = { root: o.root, files, options: o, notes: [], warnings: [], stats: {}, text: (rel) => readText(o.root, rel) };
    const keys = envKeys.keysBySkill(ctx);
    console.log(JSON.stringify(Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, [...new Set(v.map((r) => r.name))].sort()])), null, 2));
    return 0;
  }

  let res;
  try {
    res = check(o.root, o);
  } catch (err) {
    if (err?.code === "GSKILLS_CHECK_ALLOW_INVALID") {
      return emitCliError(Boolean(o.json), err.code, err.message, {
        index: err.index ?? null,
        fix: err.fix,
        docs: err.docs ?? ALLOW_DOCS,
      });
    }
    throw err;
  }

  const { findings, warnings, warning_counts, suppressed, stats, notes } = res;
  if (o.json) {
    console.log(JSON.stringify({ ok: findings.length === 0, findings, warnings, warning_counts, suppressed, stats, notes }, null, 2));
  } else {
    for (const f of findings) console.log(format(f));
    for (const n of notes) console.error("note: " + n);
    if (o.warnings === "all") {
      for (const w of warnings) console.error("warning: " + format(w));
    } else if (o.warnings === "summary") {
      const visibleCounts = Object.create(null);
      for (const w of warnings) {
        if (w.suppressed_by_default) continue;
        if (w.advisory) { console.error("warning: " + format(w)); continue; }
        const key = w.code || w.rule;
        visibleCounts[key] = (visibleCounts[key] ?? 0) + 1;
      }
      for (const [code, count] of Object.entries(visibleCounts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        console.error("warning: " + code + " (" + count + " occurrence(s); rerun with --warnings all for details)");
      }
    }
    console.error(findings.length ? findings.length + " finding(s)" : "all checks passed");
  }
  return findings.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
