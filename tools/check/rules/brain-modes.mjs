import { finding } from "../lib.mjs";

export const id = "brain-modes";
export const description = "each skill declares whether its instructions call GBrain or use the brain filing rules";
export const brainMode = (text) => /\bgbrain\s+[a-z][\w-]*|_brain-filing-rules\.md/.test(text) ? "required" : "none";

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
    const mode = ctx.files.some((f) => f.startsWith("skills/" + name + "/") && brainMode(ctx.text(f) ?? "") === "required") ? "required" : "none";
    if (modes[name]?.brain_mode !== mode) out.push(finding(id, file, 0, name + " must declare brain_mode: " + mode));
  }
  for (const name of Object.keys(modes)) if (!names.has(name)) out.push(finding(id, file, 0, "unknown skill: " + name));
  return out;
}
