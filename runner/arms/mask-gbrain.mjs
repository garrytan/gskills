// Masks GBrain's own copy of a skill inside an installed GBrain package, so an arm without the target cannot reach it
// through GBrain: its SKILL.md folders, its rows in skills/manifest.json, openclaw.plugin.json and skills/plugin-lanes.json,
// its line in skills/RESOLVER.md, and its embedded copy in src/core/skills/bundled-skills.generated.ts, which
// `gbrain bundled-skill <name>` serves with no file on disk. Run by build-home.sh: bun mask-gbrain.mjs <package dir> <name>.
import fs from "node:fs";
import path from "node:path";

const [pkg, name] = process.argv.slice(2);
if (!pkg || !/^[a-z0-9][a-z0-9-]*$/.test(name ?? "")) throw new Error("usage: mask-gbrain.mjs <gbrain package dir> <skill name>");
const file = (rel) => path.join(pkg, rel);
const edit = (rel, fn) => {
  if (!fs.existsSync(file(rel))) return;
  const before = fs.readFileSync(file(rel), "utf8");
  const after = fn(before);
  if (after !== before) fs.writeFileSync(file(rel), after);
};
const json = (rel, fn) => edit(rel, (text) => JSON.stringify(fn(JSON.parse(text)), null, 2) + "\n");

const removed = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (!entry.isDirectory() || entry.name === "node_modules") continue;
    if (entry.name === name && fs.existsSync(path.join(p, "SKILL.md"))) {
      fs.rmSync(p, { recursive: true, force: true });
      removed.push(path.relative(pkg, p));
    } else walk(p);
  }
};
walk(pkg);

json("skills/manifest.json", (m) => ({ ...m, skills: m.skills.filter((s) => s.name !== name) }));
json("openclaw.plugin.json", (m) => ({ ...m, skills: (m.skills ?? []).filter((s) => s !== "skills/" + name) }));
json("skills/plugin-lanes.json", (m) => JSON.parse(JSON.stringify(m), (key, value) => (value && typeof value === "object" && !Array.isArray(value) && name in value ? Object.fromEntries(Object.entries(value).filter(([k]) => k !== name)) : Array.isArray(value) ? value.filter((v) => v !== name) : value)));
edit("skills/RESOLVER.md", (t) => t.split("\n").filter((l) => !l.includes("skills/" + name + "/")).join("\n"));
edit("src/core/skills/bundled-skills.generated.ts", (t) => {
  const ids = new Set();
  const lines = t.split("\n").filter((l) => {
    const m = l.match(/^import (f\d+) from '\.\.\/\.\.\/\.\.\/skills\/([^']+)'/);
    if (m && m[2].startsWith(name + "/")) return ids.add(m[1]), false;
    return true;
  });
  const kept = lines.filter((l) => !(l.trim().startsWith('"' + name + "/") && ids.has(l.split(":").pop().trim().replace(/,$/, ""))));
  const text = kept.join("\n");
  const header = "BUNDLED_SKILLS: readonly BundledSkillMeta[] = [";
  const open = text.indexOf(header) + header.length - 1;
  const close = text.indexOf("\n];", open);
  const meta = JSON.parse(text.slice(open, close + 2)).filter((s) => s.name !== name);
  return text.slice(0, open) + JSON.stringify(meta, null, 2) + text.slice(close + 2);
});
console.log("masked " + name + ": removed " + (removed.join(", ") || "no folder") + "; edited the manifest, plugin lists, resolver table and embedded copy");
