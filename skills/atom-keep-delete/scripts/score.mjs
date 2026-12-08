#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SUBSTANCE = ["insight", "originality", "specificity"];
const PACKAGING = ["voltage", "voice", "usefulness"];
const AXES = [...SUBSTANCE, ...PACKAGING];
const FLAGS = new Set(["platitude", "fragment", "garbled", "thin-source", "off-topic", "unsupported"]);
const OVERRIDES = new Set(["voice", "project", "provenance"]);
const GROUNDING = new Set(["verified", "opinion", "needs-source", "unsafe"]);
const VISIBILITY = new Set(["public", "needs-review", "private"]);
const ATOM_PATH_SLUG = /^atoms\/\d{4}-\d{2}-\d{2}\/(?!_)[a-z0-9][a-z0-9._-]*$/i;
const BARE_ATOM_SLUG = /^(?!_)\S+$/;

export function validate(atoms) {
  const problems = [];
  if (!Array.isArray(atoms)) return ["input must be a JSON array of atoms"];
  const seen = new Set();
  atoms.forEach((a, i) => {
    const rawSlug = typeof a?.slug === "string" ? a.slug.trim() : "";
    const at = rawSlug || "atom " + i;
    if (typeof a?.slug !== "string" || !rawSlug) problems.push(at + ": slug is required");
    else {
      if (a.slug !== rawSlug) problems.push(at + ": slug must not have leading or trailing whitespace");
      else if (rawSlug.includes("/")) {
        if (!ATOM_PATH_SLUG.test(rawSlug)) {
          problems.push(at + ": path slug must be inside atoms/<YYYY-MM-DD>/<slug> (and not an underscore summary/review page)");
        }
      } else if (!BARE_ATOM_SLUG.test(rawSlug)) {
        problems.push(at + ": bare slug must not start with '_' or contain whitespace/invalid characters");
      }
      if (seen.has(rawSlug)) problems.push(at + ": duplicate slug");
      seen.add(rawSlug);
    }
    for (const k of AXES) {
      const v = a?.scores?.[k];
      if (!Number.isInteger(v) || v < 1 || v > 5) problems.push(at + ": scores." + k + " must be a whole number from 1 to 5");
    }
    if (a?.flags !== undefined && !Array.isArray(a.flags)) problems.push(at + ": flags must be a list");
    else if (Array.isArray(a?.flags)) {
      for (const f of a.flags) if (!FLAGS.has(f)) problems.push(at + ": unknown flag " + f);
    }
    if (a?.overrides !== undefined && !Array.isArray(a.overrides)) problems.push(at + ": overrides must be a list");
    else if (Array.isArray(a?.overrides)) {
      for (const o of a.overrides) if (!OVERRIDES.has(o)) problems.push(at + ": unknown override " + o);
    }
    if (a?.grounding !== undefined && (typeof a.grounding !== "string" || !GROUNDING.has(a.grounding))) {
      problems.push(at + ": unknown grounding " + String(a.grounding));
    }
    if (a?.risk !== undefined && typeof a.risk !== "boolean") problems.push(at + ": risk must be true or false");
    if (a?.sensitivity !== undefined && (typeof a.sensitivity !== "string" || (a.sensitivity.trim() && !VISIBILITY.has(a.sensitivity)))) problems.push(at + ": sensitivity is public, needs-review or private");
    for (const k of ["slug", "cluster", "adds", "source"]) if (a?.[k] !== undefined && typeof a[k] !== "string") problems.push(at + ": " + k + " must be text");
  });
  return problems;
}

export function weighted(s) {
  return 2 * (s.insight + s.originality + s.specificity) + s.voltage + s.voice + s.usefulness;
}

export function judge(a) {
  const s = a.scores;
  const total = weighted(s);
  const pct = Math.round((total / 45) * 100);
  const reasons = [];
  const overrides = a.overrides || [];
  const flags = a.flags || [];
  const out = (verdict) => ({ slug: a.slug, cluster: a.cluster || null, score: total, pct, verdict, reasons });

  if (flags.length) { reasons.push("flag: " + flags.join(", ")); return out("delete"); }
  if (a.grounding === "unsafe") { reasons.push("factual claim is wrong or misleading"); return out(s.insight >= 3 ? "rewrite" : "delete"); }
  if (a.risk === true) { reasons.push("could misrepresent the user"); return out("rewrite"); }

  const fives = AXES.filter((k) => s[k] === 5);
  const gate = s.insight >= 3 && s.originality >= 3;
  if (!gate) reasons.push("insight or originality below 3");
  let verdict = null;
  if (gate && pct >= 85 && AXES.every((k) => s[k] >= 3) && fives.length >= 2 && fives.some((k) => SUBSTANCE.includes(k))) verdict = "elite";
  else if (gate && pct >= 75 && (s.insight >= 4 || s.originality >= 4) && s.specificity >= 3 && (s.voice >= 3 || s.usefulness >= 4)) verdict = "keep";
  else if (pct >= 55) {
    if (overrides.length) { verdict = "weak-keep"; reasons.push("override: " + overrides.join(", ")); }
    else if (s.insight >= 3) { verdict = s.specificity < 3 || s.voltage < 3 ? "rewrite" : "merge"; reasons.push("live idea in a weak body"); }
    else verdict = "delete";
  } else if (overrides.length) { verdict = "weak-keep"; reasons.push("override: " + overrides.join(", ")); }
  else verdict = "delete";
  if (a.grounding === "needs-source" && verdict !== "delete") { reasons.push("reword as a view or add a source before keeping"); verdict = "rewrite"; }
  return out(verdict);
}

const ELIGIBLE = new Set(["elite", "keep", "weak-keep", "merge"]);
const KEEPER = new Set(["elite", "keep", "weak-keep"]);
const STRONG_KEEPER = new Set(["elite", "keep"]);
const normAngle = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");

export function plan(atoms) {
  const problems = validate(atoms);
  if (problems.length) throw new Error("invalid atoms:\n" + problems.join("\n"));
  const results = atoms.map((a) => ({
    ...judge(a),
    ...(a.source ? { source: a.source } : {}),
    adds: a.adds || "",
    overrides: a.overrides || [],
    sensitivity: a.sensitivity && a.sensitivity.trim() ? a.sensitivity : "private",
    visibility: a.visibility && String(a.visibility).trim() ? String(a.visibility).trim().toLowerCase() : "unspecified",
    group: a.sensitivity && a.sensitivity.trim() ? a.sensitivity : "unlabelled",
  }));
  const clusters = new Map();
  for (const r of results) {
    if (!r.cluster || !ELIGIBLE.has(r.verdict)) continue;
    const key = r.cluster + "\u0000" + r.group + "\u0000" + r.visibility;
    (clusters.get(key) || clusters.set(key, []).get(key)).push(r);
  }
  for (const members of clusters.values()) {
    const strongKeepers = members.filter((m) => STRONG_KEEPER.has(m.verdict)).sort((x, y) => y.score - x.score || x.slug.localeCompare(y.slug));
    const allKeepers = members.filter((m) => KEEPER.has(m.verdict)).sort((x, y) => y.score - x.score || x.slug.localeCompare(y.slug));
    if (!allKeepers.length) {
      members.sort((x, y) => y.score - x.score || x.slug.localeCompare(y.slug));
      const [head] = members;
      for (const m of members) {
        m.verdict = "rewrite";
        if (m !== head) m.reasons.push("same idea as " + head.slug + ", and no atom in the group is strong enough to keep: rewrite the best one, then score the group again");
      }
      continue;
    }
    const head = strongKeepers[0] || allKeepers[0];
    const rest = members.filter((m) => m !== head).sort((x, y) => y.score - x.score || x.slug.localeCompare(y.slug));
    if (members.length > 1) head.canonical = true;
    let extra = 0;
    const seenAdds = new Set();
    const headAdds = normAngle(head.adds);
    if (headAdds) seenAdds.add(headAdds);
    for (const m of rest) {
      const normAdds = normAngle(m.adds);
      const isProjectOverride = m.overrides.includes("project");
      if (normAdds && !seenAdds.has(normAdds) && KEEPER.has(m.verdict) && (isProjectOverride || extra < 2)) {
        seenAdds.add(normAdds);
        if (!isProjectOverride) extra++;
        m.reasons.push("kept beside the canonical atom: adds " + m.adds.trim());
        continue;
      }
      if (head.verdict === "weak-keep" && m.score > head.score) {
        m.verdict = "rewrite";
        m.reasons.push("stronger than override-rescued " + head.slug + ": strengthen it instead of merging into a weaker atom");
        continue;
      }
      m.verdict = "merge";
      m.merge_into = head.slug;
      m.reasons.push(normAdds && seenAdds.has(normAdds) ? "duplicate angle already kept in " + head.slug + " group" : "same idea as " + head.slug);
    }
  }
  const clusterSources = new Map();
  for (const r of results) {
    if (r.verdict === "merge" && !r.merge_into) { r.verdict = "rewrite"; r.reasons.push("no stronger atom to merge into: strengthen it instead"); }
    if (r.cluster && ELIGIBLE.has(r.verdict) && r.source && r.source.trim()) {
      const key = r.cluster + "\u0000" + r.group + "\u0000" + r.visibility;
      let entry = clusterSources.get(key);
      if (!entry) { entry = { cluster: r.cluster, sensitivity: r.sensitivity, visibility: r.visibility, group: r.group, sources: new Set() }; clusterSources.set(key, entry); }
      entry.sources.add(r.source.trim());
    }
    delete r.adds; delete r.overrides; delete r.group;
  }
  const concept_page_candidates = [...clusterSources.values()]
    .filter((c) => c.sources.size >= 5)
    .map((c) => ({
      cluster: c.cluster,
      sensitivity: c.sensitivity,
      ...(c.visibility !== "unspecified" ? { visibility: c.visibility } : {}),
      ...(c.group === "unlabelled" ? { unlabelled: true } : {}),
      distinct_sources: c.sources.size,
      sources: [...c.sources].sort(),
    }))
    .sort((a, b) => b.distinct_sources - a.distinct_sources || a.cluster.localeCompare(b.cluster) || a.sensitivity.localeCompare(b.sensitivity) || String(a.visibility || "").localeCompare(String(b.visibility || "")) || Number(Boolean(a.unlabelled)) - Number(Boolean(b.unlabelled)));
  const counts = {};
  for (const r of results) counts[r.verdict] = (counts[r.verdict] || 0) + 1;
  return {
    counts,
    atoms: results,
    delete_needs_approval: results.filter((r) => r.verdict === "delete").map((r) => r.slug),
    delete_after_merge_needs_approval: results.filter((r) => r.merge_into).map((r) => r.slug),
    concept_page_candidates,
  };
}

export function table(p) {
  const cell = (x) => String(x).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const rows = p.atoms.map((r) => `| ${cell(r.slug)} | ${r.pct}% | ${r.verdict}${r.merge_into ? " into " + cell(r.merge_into) : ""}${r.canonical ? " (canonical)" : ""} | ${cell(r.reasons.join("; "))} |`);
  return ["| Atom | Score | Verdict | Why |", "|---|---|---|---|", ...rows].join("\n");
}

function main() {
  const [file, opt] = process.argv.slice(2);
  if (!file || (opt !== undefined && opt !== "--table")) { console.error("usage: score.mjs <batch.json> [--table]"); process.exit(2); }
  let atoms;
  try {
    atoms = JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8"));
  } catch (err) {
    console.error("could not read batch JSON: " + (err?.message || String(err)));
    process.exit(1);
  }
  const problems = validate(atoms);
  if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
  const p = plan(atoms);
  console.log(opt === "--table" ? table(p) : JSON.stringify(p, null, 2));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
