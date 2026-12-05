import { PAGE, TABLE, renderPage, tableProblems } from "./table.mjs";
import { finding } from "../check/lib.mjs";

export const id = "guard";
export const description = "guard.json names only tools read from a captured tool list, each action class has its fixtures with made-up recipients, and docs/guarded-tools.md is what tools/guard/build.mjs writes";

export function run(ctx) {
  if (!ctx.files.includes(TABLE)) return [];
  const out = tableProblems(ctx).map(([path, message]) => finding(id, path, 0, message));
  let doc;
  try { doc = JSON.parse(ctx.text(TABLE)); } catch { return out; }
  let want;
  try { want = renderPage(doc); } catch (e) { return [...out, finding(id, TABLE, 0, "cannot render " + PAGE + ": " + e.message)]; }
  const have = ctx.text(PAGE);
  if (have == null) out.push(finding(id, PAGE, 0, PAGE + " is missing; run: node tools/guard/build.mjs"));
  else if (have !== want) {
    const a = have.split("\n"), b = want.split("\n");
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    out.push(finding(id, PAGE, i + 1, PAGE + " does not match " + TABLE + " from this line; run: node tools/guard/build.mjs"));
  }
  return out;
}
