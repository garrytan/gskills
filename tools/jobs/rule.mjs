import { JOBS, JobsError, renderJobs } from "./build.mjs";
import { advise, finding } from "../check/lib.mjs";

export const id = "jobs";
export const description = "docs/jobs.md is what tools/jobs/build.mjs writes from the tree: only jobs whose skill ships, each with its install command (a page that is only out of date is reported without blocking; wrong text about saving, cost, needs, acting unasked or commands blocks)";

const PROMISE = /save|saving|cost|paid|sends|^- \*\*(?:It needs|Runs on its own|Already installed):|^(?:git|cd|gskills|gbrain) /i;
const COMMAND = /`(?:gskills|gbrain|git|cd|install\.mjs|--)[^`]*`/g;

function promises(md) {
  return md.split(/^#{2,3} /m).map((s) => [s.split("\n")[0], s.split("\n").slice(1).flatMap((l) => (PROMISE.test(l) ? [l] : l.match(COMMAND) ?? [])).join("\n")]);
}

function promisesDiffer(have, want) {
  const h = promises(have), w = new Map(promises(want));
  return !h.some(([title]) => title === "Before your first save") || h.some(([title, text]) => text !== (w.get(title) ?? ""));
}

export function run(ctx) {
  if (ctx.text("tools/jobs/jobs.json") == null) return ctx.text(JOBS) == null ? [] : [finding(id, JOBS, 0, JOBS + " exists without tools/jobs/jobs.json, so nothing checks it; restore the source or remove the page")];
  let want;
  try { want = renderJobs({ files: ctx.files, text: ctx.text }).markdown; } catch (e) {
    if (!(e instanceof JobsError)) throw e;
    return [finding(id, "tools/jobs/jobs.json", 0, e.message)];
  }
  const have = ctx.text(JOBS);
  if (have == null) return [finding(id, JOBS, 0, JOBS + " is missing; run: node tools/jobs/build.mjs")];
  if (have === want) return [];
  const a = have.split("\n"), b = want.split("\n");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const f = finding(id, JOBS, i + 1, JOBS + " does not match the tree from this line; run: node tools/jobs/build.mjs");
  if (promisesDiffer(have, want)) return [f];
  advise(ctx, f);
  return [];
}
