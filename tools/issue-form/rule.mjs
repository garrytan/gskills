import { FORM, renderForm } from "./build.mjs";
import { finding, skillDirs } from "../check/lib.mjs";

export const id = "issue-form";
export const description = "the public wrong-skill issue form is what tools/issue-form/build.mjs writes: an invented example and fixed public fields, never resolver output";

export function run(ctx) {
  if (!skillDirs(ctx.files).length) return [];
  const want = renderForm({ text: ctx.text });
  const have = ctx.text(FORM);
  if (have == null) return [finding(id, FORM, 0, FORM + " is missing; run: node tools/issue-form/build.mjs")];
  if (have === want) return [];
  const a = have.split("\n"), b = want.split("\n");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return [finding(id, FORM, i + 1, FORM + " does not match the tree from this line; run: node tools/issue-form/build.mjs")];
}
