import { advise, finding, skillDirs } from "../lib.mjs";
import { validateComposeGraph } from "../../../lib/compose-check.mjs";

export const id = "composes";
export const description = "composes: declarations are valid, acyclic, target existing non-deprecated skills and headings, respect set/brain-mode/audience/trust closures and budgets, and reject deprecated uses: aliases";

const ADVISORY = new Set(["composes/depth", "composes/children", "composes/tokens", "composes/duplication"]);

function parseJsonOrNull(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  try { return JSON.parse(text); } catch { return null; }
}

export function run(ctx) {
  const dirs = skillDirs(ctx.files);
  if (!dirs.length) return [];

  const setsDoc = parseJsonOrNull(ctx.text("sets.json"));
  const sets = setsDoc?.sets && typeof setsDoc.sets === "object" ? setsDoc.sets : null;

  const modesDoc = parseJsonOrNull(ctx.text("brain-modes.json"));
  const brainModes = modesDoc?.skills && typeof modesDoc.skills === "object" ? modesDoc.skills : null;

  const skills = [];
  for (const slug of dirs) {
    const rel = "skills/" + slug + "/SKILL.md";
    const text = ctx.text(rel);
    if (typeof text !== "string") continue;
    skills.push({ slug, path: rel, text });
  }

  const res = validateComposeGraph(skills, {
    aliasMode: "error",
    sets,
    brainModes,
  });

  const all = res.findings.map((f) => ({
    ...finding(
      id,
      f.path,
      f.line,
      f.code + ": " + f.message + " (actual: " + f.actual + "; expected: " + f.expected + "; fix: " + f.fix + ")",
    ),
    code: f.code,
    ...(f.child !== undefined ? { child: f.child } : {}),
    actual: f.actual,
    expected: f.expected,
    fix: f.fix,
  }));
  for (const f of all) if (ADVISORY.has(f.code)) advise(ctx, f);
  return all.filter((f) => !ADVISORY.has(f.code));
}
