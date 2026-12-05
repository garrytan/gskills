import { join } from "node:path";
import { finding, skillDirs } from "../lib.mjs";
import { checkSkillLocalRefs } from "../../../lib/install/mine-lint.mjs";

export const id = "skill-local-refs";
export const description = "relative links and local asset or script paths inside a skill's own directory point to real files (ignoring URLs, anchors, code fences, cross-skill links, and placeholders)";

export function run(ctx) {
  const out = [];
  const skills = skillDirs(ctx.files);
  for (const name of skills) {
    const prefix = "skills/" + name + "/";
    const skillDir = join(ctx.root, "skills", name);
    const mdFiles = ctx.files.filter((f) => f.startsWith(prefix) && /\.mdx?$/i.test(f));
    for (const rel of mdFiles) {
      const raw = ctx.text(rel);
      if (raw == null) continue;
      const fromFile = rel.slice(prefix.length);
      const issues = checkSkillLocalRefs(skillDir, raw, {
        fromFile,
        includeBareSubdirs: true,
        existingSubdirsOnly: true,
        flagEscapes: false,
      });
      for (const issue of issues) {
        out.push(finding(id, rel, issue.line, issue.message));
      }
    }
  }
  return out;
}
