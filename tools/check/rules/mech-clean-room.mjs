import { existsSync } from "node:fs";
import { join } from "node:path";
import { finding, parseFrontmatter, skillDirs } from "../lib.mjs";

export const id = "mech-clean-room";
export const description = "clean-room mechanical failure-mode skills obey the 5-heading structure, <=1,800 token budget, <=14 triggers, first-72-char plain-English description, provenance presence, and clean-room content rules";

const REQUIRED_HEADINGS = [
  "Trigger & Negative Scope",
  "Physical Invariant",
  "Governing Equation",
  "Validity Limits",
  "Synthetic Counterexample",
];

const UPGRADED_MECH_SKILLS = new Set([
  "shigley-structural-fea",
  "precision-machine-design",
  "reliability-dfmea",
]);

const MAX_NEW_TOKENS = 1800;
const MAX_TRIGGERS = 14;
const HINT_LEAD_CHARS = 72;

// Same ASCII/CJK token heuristic as @gskills/core estimateTokens (block.ts)
function estimateTokens(text) {
  if (!text) return 0;
  const cjk = text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g)?.length ?? 0;
  return Math.ceil((text.length - cjk) / 4) + cjk;
}

const SCRAPED_LINE_REF_RE = /\bL\d{4,}\b/;
const CC_BY_NC_SA_RE = /\bCC\s+BY-NC-SA\b/i;
const KINEMATICS_FORBIDDEN_RE = /\b(?:chair|x-frame|xframe|sling)\b/i;
const TEXTBOOK_LEAD_RE = /\b(?:Shigley|Roark|Slocum|Budynas|Nisbett|Blanding|Leveson|Gordon)\b/i;

export function run(ctx) {
  const out = [];
  const dirs = skillDirs(ctx.files);

  for (const slug of dirs) {
    const isNewMech = slug.startsWith("mech-");
    const isUpgradedMech = UPGRADED_MECH_SKILLS.has(slug);
    if (!isNewMech && !isUpgradedMech) continue;

    const rel = "skills/" + slug + "/SKILL.md";
    const text = ctx.text(rel);
    if (text == null) continue;
    const fm = parseFrontmatter(text);
    if (fm.error) continue;
    const { data, lineOfKey } = fm;
    const at = (k) => lineOfKey[k] || 1;

    if (Array.isArray(data.triggers) && data.triggers.length > MAX_TRIGGERS) {
      out.push(finding(id, rel, at("triggers"), slug + " has " + data.triggers.length + " triggers (maximum " + MAX_TRIGGERS + " to stay below HUB_PHRASE_BASE=16)"));
    }

    const desc = typeof data.description === "string" ? data.description.trim() : "";
    const lead72 = desc.slice(0, HINT_LEAD_CHARS);
    if (TEXTBOOK_LEAD_RE.test(lead72)) {
      out.push(finding(id, rel, at("description"), slug + " first " + HINT_LEAD_CHARS + " chars of description must front-load plain-English failure modes rather than textbook author names"));
    }
    if (slug === "shigley-structural-fea" && !/finite element analysis/i.test(lead72)) {
      out.push(finding(id, rel, at("description"), slug + " first " + HINT_LEAD_CHARS + " chars of description must spell out 'Finite element analysis (FEA)'"));
    }

    const provRel = "provenance/" + slug + ".json";
    if (!existsSync(join(ctx.root, provRel))) {
      out.push(finding(id, rel, 1, slug + " is missing required public provenance ledger " + provRel));
    }

    if (!isNewMech) continue;

    const tok = estimateTokens(text);
    if (tok > MAX_NEW_TOKENS) {
      out.push(finding(id, rel, 1, slug + " is " + tok + " estimated tokens (maximum " + MAX_NEW_TOKENS + ")"));
    }

    // Extract body after closing ---
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    let bodyStart = 0;
    if (lines[0]?.trim() === "---") {
      for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim() === "---") { bodyStart = i + 1; break; }
      }
    }
    const bodyLines = lines.slice(bodyStart);
    let inFence = false;
    const h2s = [];
    for (let i = 0; i < bodyLines.length; i++) {
      const l = bodyLines[i];
      if (/^\s*```/.test(l)) { inFence = !inFence; continue; }
      if (inFence) continue;
      const m = /^##\s+(.+?)\s*$/.exec(l);
      if (m) h2s.push({ title: m[1], line: bodyStart + i + 1 });
    }
    const titles = h2s.map((h) => h.title);
    if (titles.length !== REQUIRED_HEADINGS.length || titles.some((t, i) => t !== REQUIRED_HEADINGS[i])) {
      out.push(finding(id, rel, h2s[0]?.line || bodyStart + 1, slug + " must use strictly the 5 clean-room ## headings in order: " + REQUIRED_HEADINGS.join(", ") + " (found: " + titles.join(", ") + ")"));
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (SCRAPED_LINE_REF_RE.test(line)) {
        out.push(finding(id, rel, i + 1, slug + " contains scraped book line reference matching L####"));
      }
      if (CC_BY_NC_SA_RE.test(line)) {
        out.push(finding(id, rel, i + 1, slug + " references CC BY-NC-SA content (forbidden in public clean-room skills)"));
      }
      if (slug === "mech-kinematics-constraints" && KINEMATICS_FORBIDDEN_RE.test(line)) {
        out.push(finding(id, rel, i + 1, "mech-kinematics-constraints must stay pure first-principles mechanisms (no chair/X-frame/sling wording)"));
      }
    }
  }

  return out;
}
