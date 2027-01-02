import { finding, judgeLines } from "../lib.mjs";
import { CATEGORIES, normalise } from "../../../lib/content-policy.mjs";

export { CATEGORIES };
export const id = "content-policy";
export const description = "gskills does not ship skills built to do harm; tools/check/README.md lists the categories in plain words";

const SKIP = ["lib/content-policy.mjs"];
// Each pattern read over many lines at once, with ^ and $ at every line: a line
// that matches always makes the whole match, so only then are the lines read.
const WHOLE = new Map(CATEGORIES.map((c) => [c, c.patterns.map((p) => new RegExp(p.source, p.flags.replace(/[gm]/g, "") + "m"))]));
const listed = (cs) => (cs.length ? cs : null);

export function run(ctx) {
  return judgeLines(ctx, (raw, may) => {
    const line = normalise(raw);
    return listed(may.filter((c) => c.patterns.some((p) => p.test(line))));
  }, {
    possible: (raw) => {
      const text = normalise(raw);
      return listed(CATEGORIES.filter((c) => WHOLE.get(c).some((p) => p.test(text))));
    },
    skip: (rel) => SKIP.includes(rel),
  }).flatMap(([rel, line, cs]) => cs.map((c) => finding(id + "/" + c.id, rel, line, "gskills does not ship " + c.says)));
}
