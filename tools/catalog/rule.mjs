import { CATALOG, renderCatalog } from "./build.mjs";
import { catalogRows } from "../jobs/build.mjs";
import { advise, finding, skillDirs } from "../check/lib.mjs";

export const id = "catalog";
export const description = "docs/catalog.md is what tools/catalog/build.mjs writes from the tree: every skill, its set and when it acts unasked (a page that is only out of date is reported without blocking; a wrong or missing entry about acting unasked blocks)";

function unaskedDiffers(have, want) {
  const h = catalogRows(have), w = catalogRows(want);
  return [...new Set([...h.keys(), ...w.keys()])].some((name) => (h.get(name)?.unasked ?? "no") !== (w.get(name)?.unasked ?? "no"));
}

export function run(ctx) {
  if (!skillDirs(ctx.files).length) return [];
  const want = renderCatalog({ files: ctx.files, text: ctx.text });
  const have = ctx.text(CATALOG);
  if (have == null) return [finding(id, CATALOG, 0, CATALOG + " is missing; run: node tools/catalog/build.mjs")];
  if (have === want) return [];
  const a = have.split("\n"), b = want.split("\n");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const f = finding(id, CATALOG, i + 1, CATALOG + " does not match the tree from this line; run: node tools/catalog/build.mjs");
  if (unaskedDiffers(have, want)) return [f];
  advise(ctx, f);
  return [];
}
