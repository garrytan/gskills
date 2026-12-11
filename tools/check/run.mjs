#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { listFiles, readText, format } from "./lib.mjs";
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
import * as catalog from "../catalog/rule.mjs";
import * as guard from "../guard/rule.mjs";
import * as jobs from "../jobs/rule.mjs";
import * as issueForm from "../issue-form/rule.mjs";

export const RULES = [contract, frontmatter, composes, helperClosure, linkClosure, skillLocalRefs, gfmTables, envKeys, sensitiveData, ownerPhrasing, datedIncident, contentPolicy, installSets, brainModes, actionPins, catalog, guard, jobs, issueForm, contractLines, releaseManifest, harnessTernary, installProfile, pageTypes, evalAndResearchHygiene];

const USAGE = "usage: node tools/check/run.mjs [--root DIR] [--only rule,rule] [--release] [--require-gbrain] [--gbrain PATH] [--manifest FILE] [--list-keys] [--json] [--list-rules]";

export function loadAllow(root) {
  const path = join(root, "tools/check/allow.json");
  if (!existsSync(path)) return [];
  const list = JSON.parse(readFileSync(path, "utf8"));
  for (const a of list) {
    if (!a.rule || !a.path || typeof a.reason !== "string" || a.reason.trim().length < 10) {
      throw new Error("tools/check/allow.json: each entry needs rule, path and a reason of at least 10 characters");
    }
    if (a.rule === "composes" || a.rule.startsWith("composes/")) {
      if (a.rule !== "composes" || a.code !== "composes/duplication" || typeof a.child !== "string" || !a.child.trim() || a.path.endsWith("/")) {
        throw new Error('tools/check/allow.json: composes entries must specify { rule: "composes", code: "composes/duplication", path (exact file), child, reason }');
      }
    }
  }
  return list;
}

export function check(root, options = {}) {
  const files = listFiles(root);
  const cache = new Map();
  const ctx = { root, files, options, notes: [], text: (rel) => { if (!cache.has(rel)) cache.set(rel, existsSync(join(root, rel)) ? readText(root, rel) : null); return cache.get(rel); } };
  const only = options.only ? new Set(options.only) : null;
  const allow = loadAllow(root);
  const findings = [];
  for (const rule of RULES) {
    if (only && !only.has(rule.id)) continue;
    for (const f of rule.run(ctx)) {
      const allowed = allow.some((a) => {
        if (f.rule === "composes" || f.rule.startsWith("composes/")) {
          return a.rule === "composes" &&
            a.code === "composes/duplication" &&
            f.code === "composes/duplication" &&
            a.path === f.path &&
            a.child === f.child;
        }
        return (a.rule === f.rule || a.rule === f.rule.split("/")[0]) && (a.path === f.path || (a.path.endsWith("/") && f.path.startsWith(a.path)));
      });
      if (!allowed) findings.push(f);
    }
  }
  return { findings, notes: ctx.notes, ctx };
}

function main(argv) {
  const o = { root: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") o.root = argv[++i];
    else if (a === "--only") o.only = (argv[++i] || "").split(",").filter(Boolean);
    else if (a === "--release") o.release = true;
    else if (a === "--require-gbrain") o.requireGbrain = true;
    else if (a === "--gbrain") o.gbrain = argv[++i];
    else if (a === "--manifest") o.manifest = argv[++i];
    else if (a === "--list-keys") o.listKeys = true;
    else if (a === "--json") o.json = true;
    else if (a === "--list-rules") { for (const r of RULES) console.log(r.id + "  " + r.description); return 0; }
    else if (a === "-h" || a === "--help") { console.log(USAGE); return 0; }
    else { console.error(USAGE); return 2; }
  }
  o.root = resolve(o.root);
  if (o.only) for (const id of o.only) if (!RULES.some((r) => r.id === id)) { console.error("unknown rule " + id + "; see --list-rules"); return 2; }
  if (o.listKeys) {
    const files = listFiles(o.root);
    const ctx = { root: o.root, files, options: o, notes: [], text: (rel) => readText(o.root, rel) };
    const keys = envKeys.keysBySkill(ctx);
    console.log(JSON.stringify(Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, [...new Set(v.map((r) => r.name))].sort()])), null, 2));
    return 0;
  }
  const { findings, notes } = check(o.root, o);
  if (o.json) console.log(JSON.stringify({ ok: findings.length === 0, findings, notes }, null, 2));
  else {
    for (const f of findings) console.log(format(f));
    for (const n of notes) console.error("note: " + n);
    console.error(findings.length ? findings.length + " finding(s)" : "all checks passed");
  }
  return findings.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
