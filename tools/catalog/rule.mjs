import { CATALOG, renderCatalog } from "./build.mjs";
import { finding, skillDirs } from "../check/lib.mjs";

export const id = "catalog";
export const description = "docs/catalog.md is what tools/catalog/build.mjs writes from the tree: every skill, its set and when it acts unasked";

export function run(ctx) {
  if (!skillDirs(ctx.files).length) return [];
  const want = renderCatalog({ files: ctx.files, text: ctx.text });
  const have = ctx.text(CATALOG);
  if (have == null) return [finding(id, CATALOG, 0, CATALOG + " is missing; run: node tools/catalog/build.mjs")];
  if (have === want) return [];
  const a = have.split("\n"), b = want.split("\n");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return [finding(id, CATALOG, i + 1, CATALOG + " does not match the tree from this line; run: node tools/catalog/build.mjs")];
}
