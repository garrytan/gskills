import { finding } from "../lib.mjs";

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
  const out = [];
  for (const rel of ctx.files) {
    if (SKIP.some((s) => rel === s || rel.startsWith(s))) continue;
    const text = ctx.text(rel);
    if (text == null) continue;
    text.split(/\r?\n/).forEach((line, i) => {
      if (PATTERNS.some((p) => p.test(line))) out.push(finding(id, rel, i + 1, "text speaks about one particular owner; write it for any user"));
    });
  }
  return out;
}
