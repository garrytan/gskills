import { finding } from "../lib.mjs";
import { CATEGORIES, normalise } from "../../../lib/content-policy.mjs";

export { CATEGORIES };
export const id = "content-policy";
export const description = "gskills does not ship skills built to do harm; tools/check/README.md lists the categories in plain words";

const SKIP = ["lib/content-policy.mjs"];
// Each pattern read over a whole file, with ^ and $ at every line: a line that
// matches always makes the file match, so only files that match are read line
// by line.
const WHOLE = new Map(CATEGORIES.map((c) => [c, c.patterns.map((p) => new RegExp(p.source, p.flags.replace(/[gm]/g, "") + "m"))]));

export function run(ctx) {
  const out = [];
  for (const rel of ctx.files) {
    if (SKIP.includes(rel)) continue;
    const raw = ctx.text(rel);
    if (raw == null) continue;
    const text = normalise(raw);
    const hit = CATEGORIES.filter((c) => WHOLE.get(c).some((p) => p.test(text)));
    if (!hit.length) continue;
    text.split(/\r?\n/).forEach((line, i) => {
      for (const c of hit) if (c.patterns.some((p) => p.test(line))) out.push(finding(id + "/" + c.id, rel, i + 1, "gskills does not ship " + c.says));
    });
  }
  return out;
}
