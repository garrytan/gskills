import { JOBS, JobsError, renderJobs } from "./build.mjs";
import { finding } from "../check/lib.mjs";

export const id = "jobs";
export const description = "docs/jobs.md is what tools/jobs/build.mjs writes from the tree: only jobs whose skill ships, each with its install command";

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
  return [finding(id, JOBS, i + 1, JOBS + " does not match the tree from this line; run: node tools/jobs/build.mjs")];
}
