import { finding, judgeLines } from "../lib.mjs";

export const id = "dated-incident";
export const description = "skills state rules, not stories: no dated accounts of something that went wrong for one person";

const DATE = /\b(?:20\d\d-[01]\d-[0-3]\d|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.? [0-3]?\d(?:st|nd|rd|th)?(?:,? 20\d\d)?|last (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|week|month|night)|yesterday)\b/i;
const EVENT = /\b(?:incident|outage|postmortem|post-mortem|broke|crashed|wiped|deleted|leaked|lost (?:data|files|messages)|went down|blew up|we found out|got burned|happened)\b/i;
const SKIP = ["tools/check/", "CHANGELOG.md", "bench/rows/"];

export function run(ctx) {
  return judgeLines(ctx, (line) => DATE.test(line) && EVENT.test(line), { skip: (rel) => SKIP.some((s) => rel === s || rel.startsWith(s)) })
    .map(([rel, line]) => finding(id, rel, line, "line reads like a dated incident story; state the rule it taught instead"));
}
