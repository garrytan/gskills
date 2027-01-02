import { finding, judgeLines } from "../lib.mjs";

export const id = "owner-phrasing";
export const description = "skills are written for any user, so no text speaks about one particular owner's family, staff, accounts or life";

const PATTERNS = [
  /\bmy (?:wife|husband|partner|girlfriend|boyfriend|fianc[eé]e?|kids?|sons?|daughters?|children|mom|mother|dad|father|parents|family|nanny|assistant|chief of staff|executive assistant|doctor|therapist|lawyer|accountant)\b/i,
  /\b(?:the owner|the user)'s (?:wife|husband|kids|children|family|home address|house|phone number|medical|bank)\b/i,
  /\bgarry(?: tan)?'s\b(?! personal ai agent)/i,
  /\b(?:my|our) (?:portfolio companies|fund's|lps|limited partners|batch companies)\b/i,
];
const SKIP = ["tools/check/", "LICENSE", "bench/rows/"];

export function run(ctx) {
  return judgeLines(ctx, (line) => PATTERNS.some((p) => p.test(line)), { skip: (rel) => SKIP.some((s) => rel === s || rel.startsWith(s)) })
    .map(([rel, line]) => finding(id, rel, line, "text speaks about one particular owner; write it for any user"));
}
