import { join } from "node:path";
import { finding, skillDirs, warning } from "../lib.mjs";
import { lockedUpstreamSkills } from "./page-types.mjs";
import { loadLockedUpstreamSkills, validateSkillProvenance } from "../../../lib/skill-provenance.mjs";

export const id = "provenance";
export const description = "enforces config/locked-upstream-skills.json parity, single-line unlocked descriptions, digest-bound provenance/eval schemas, MECE boundaries, and non-blocking staleness and catch-all bucket warnings";

export function run(ctx) {
  const out = [];
  const dirs = skillDirs(ctx.files);
  const hasCoverage = ctx.files.includes("coverage/gbrain-skills.json");
  const hasRegistry = ctx.files.includes("config/locked-upstream-skills.json");

  let locked = new Set();
  if (hasRegistry) {
    try {
      const reg = loadLockedUpstreamSkills({ root: ctx.root });
      locked = reg.skills;
      if (hasCoverage) {
        const expected = [...lockedUpstreamSkills(ctx)].sort();
        const actual = reg.list;
        const missing = expected.filter((s) => !locked.has(s));
        const extra = actual.filter((s) => !expected.includes(s));
        if (missing.length || extra.length) {
          out.push(
            finding(
              id,
              "config/locked-upstream-skills.json",
              1,
              "LOCKED_REGISTRY_DRIFT: config/locked-upstream-skills.json differs from coverage/gbrain-skills.json" +
                (missing.length ? " (missing: " + missing.join(", ") + ")" : "") +
                (extra.length ? " (extra: " + extra.join(", ") + ")" : ""),
              { code: "LOCKED_REGISTRY_DRIFT" },
            ),
          );
        }
      }
    } catch (e) {
      out.push(
        finding(
          id,
          "config/locked-upstream-skills.json",
          1,
          "LOCKED_REGISTRY_INVALID: " + (e?.message ?? String(e)),
          { code: "LOCKED_REGISTRY_INVALID" },
        ),
      );
      if (hasCoverage) locked = lockedUpstreamSkills(ctx);
    }
  } else if (hasCoverage) {
    out.push(
      finding(
        id,
        "config/locked-upstream-skills.json",
        1,
        "LOCKED_REGISTRY_MISSING: config/locked-upstream-skills.json is missing while coverage/gbrain-skills.json is present",
        { code: "LOCKED_REGISTRY_MISSING" },
      ),
    );
    locked = lockedUpstreamSkills(ctx);
  }

  if (!dirs.length) return out;
  const allSkillSlugs = new Set(dirs);
  const skillsRoot = join(ctx.root, "skills");

  for (const slug of dirs) {
    const rel = "skills/" + slug + "/SKILL.md";
    const text = ctx.text(rel);
    if (text == null) continue;
    const skillDir = join(skillsRoot, slug);
    const res = validateSkillProvenance(skillDir, {
      text,
      slug,
      lockedSkills: locked,
      skillsRoots: [skillsRoot],
      trustedBases: [ctx.root],
      allSkillSlugs,
      nowUtc: ctx.options?.nowUtc ?? Date.now(),
      checkLockedRegistry: false,
      checkDescription: true,
      checkFreshness: true,
    });
    for (const e of res.errors) {
      out.push(finding(id, rel, e.line ?? 1, e.code + ": " + e.message, { code: e.code }));
    }
    for (const w of res.warnings) {
      out.push(
        warning(id, w.code, rel, w.line ?? 1, w.code + ": " + w.message, {
          ...(w.reason ? { reason: w.reason } : {}),
          ...(w.signals ? { signals: w.signals } : {}),
        }),
      );
    }
  }

  return out;
}
