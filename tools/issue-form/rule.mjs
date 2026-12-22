import { FORM, PROPOSAL_FORM, renderForm, renderProposalForm } from "./build.mjs";
import { advise, finding, skillDirs } from "../check/lib.mjs";

export const id = "issue-form";
export const description = "the public issue forms (wrong-skill.yml and skill-proposal.yml) match what tools/issue-form/build.mjs writes (an out-of-date list of choices is reported without blocking; any other difference blocks, because the forms keep private text out of public issues)";

const withoutChoices = (yaml) => yaml.replace(/^( +)- "(?!\s*")[^"\\]*"\n(?:\1- "(?!\s*")[^"\\]*"\n)*/gm, (list, indent) => {
  const lines = list.trimEnd().split("\n");
  return new Set(lines).size === lines.length ? indent + "choices\n" : list;
});

function checkOne(ctx, rel, want) {
  const have = ctx.text(rel);
  if (have == null) return [finding(id, rel, 0, rel + " is missing; run: node tools/issue-form/build.mjs")];
  if (have === want) return [];
  const a = have.split("\n"), b = want.split("\n");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const f = finding(id, rel, i + 1, rel + " does not match the tree from this line; run: node tools/issue-form/build.mjs");
  if (withoutChoices(have) !== withoutChoices(want)) return [f];
  advise(ctx, f);
  return [];
}

export function run(ctx) {
  if (!skillDirs(ctx.files).length) return [];
  return [
    ...checkOne(ctx, FORM, renderForm({ text: ctx.text })),
    ...checkOne(ctx, PROPOSAL_FORM, renderProposalForm()),
  ];
}
