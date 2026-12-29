import { finding } from "../lib.mjs";

export const id = "install-sets";
export const description = "sets.json puts every skill in exactly one set, names only skills that exist, keeps pinned skills in the default set with and without GBrain, and keeps skills copied from GBrain there unless a set says holds_gbrain_copies";

const FILE = "sets.json";

export function run(ctx) {
  const out = [];
  const skills = ctx.files.map((f) => /^skills\/([^/]+)\/SKILL\.md$/.exec(f)?.[1]).filter(Boolean);
  const text = ctx.text(FILE);
  if (text == null) {
    if (skills.length) out.push(finding(id, FILE, 0, "sets.json is missing; every folder under skills/ must be in exactly one set"));
    return out;
  }
  const lineOf = (needle) => text.split(/\r?\n/).findIndex((l) => l.includes(needle)) + 1;
  const add = (needle, msg) => out.push(finding(id, FILE, needle ? lineOf(needle) : 0, msg));
  let doc;
  try { doc = JSON.parse(text); } catch (e) { add(null, "sets.json is not valid JSON: " + e.message); return out; }
  const sets = doc?.sets;
  if (!sets || typeof sets !== "object" || !sets.default) { add(null, '"sets" must be an object with a "default" set'); return out; }
  const where = new Map(skills.map((s) => [s, []]));
  for (const [name, set] of Object.entries(sets)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) add('"' + name + '"', "set name " + JSON.stringify(name) + " must be lowercase letters, digits and dashes");
    if (typeof set?.description !== "string" || !set.description.trim() || set.description.includes("\n")) add('"' + name + '"', "set " + name + " needs a one-line description");
    if (!Array.isArray(set?.skills)) { add('"' + name + '"', "set " + name + " needs a skills list"); continue; }
    for (const skill of set.skills) {
      if (!where.has(skill)) add('"' + skill + '"', "set " + name + " names a skill that does not exist: " + skill);
      else where.get(skill).push(name);
    }
  }
  for (const [skill, in_] of where) {
    if (!in_.length) add(null, "skill " + skill + " is in no set");
    else if (in_.length > 1) add('"' + skill + '"', "skill " + skill + " is in more than one set: " + in_.join(", "));
  }
  const withoutGbrain = new Map();
  for (const [name, set] of Object.entries(sets)) for (const skill of set?.without_gbrain ?? []) {
    if (!where.has(skill)) add('"' + skill + '"', "set " + name + " names a skill that does not exist: " + skill);
    if (withoutGbrain.has(skill)) add('"' + skill + '"', "skill " + skill + " is in more than one without_gbrain list: " + withoutGbrain.get(skill) + ", " + name);
    withoutGbrain.set(skill, name);
  }
  const outside = (skill) => (where.get(skill) ?? []).some((s) => s !== "default");
  let pinned = new Set();
  try { pinned = new Set(Object.values(JSON.parse(ctx.text("levels.json")).levels).flatMap((l) => l.pin_classes ?? [])); } catch {}
  for (const skill of skills) {
    const cls = /^proactive:\s*["']?([\w-]+)/m.exec(ctx.text("skills/" + skill + "/SKILL.md") ?? "")?.[1];
    if (cls && pinned.has(cls) && (outside(skill) || (withoutGbrain.get(skill) ?? "default") !== "default")) add('"' + skill + '"', "skill " + skill + " is pinned by levels.json (class " + cls + ") and must be in the default set");
  }
  let moved = [];
  try { moved = Object.entries(JSON.parse(ctx.text("coverage/gbrain-skills.json")).skills).filter(([, v]) => v.disposition === "move").map(([k]) => k); } catch {}
  for (const skill of moved) if (outside(skill) && !where.get(skill).some((s) => sets[s].holds_gbrain_copies === true)) add('"' + skill + '"', "skill " + skill + " is copied from GBrain and must be in the default set");
  return out;
}
