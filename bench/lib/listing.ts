/**
 * Claude Code puts every skill's name and description in a native listing on
 * every turn. Its documentation (code.claude.com/docs/en/skills, "skill
 * listing") says each entry's description is cut at 1,536 characters and the
 * listing's budget is 1% of the model's context window; past the budget it drops
 * descriptions, least-used skills first, and keeps every name. This estimate
 * assumes 4 characters per token for both the budget and the cost; it is an
 * estimate, not a measurement of Claude Code.
 */
export const MAX_DESC_CHARS = 1536;
export const CHARS_PER_TOKEN = 4;
export const BUDGET_FRACTION = 0.01;

export interface ListingEstimate {
  skills: number;
  fullChars: number;
  fullTokens: number;
  windows: Array<{ contextTokens: number; budgetChars: number; descriptionsDropped: number; listedChars: number; listedTokens: number }>;
}

export function estimateListing(entries: Array<{ id: string; description: string }>, contextWindows = [200_000, 1_000_000]): ListingEstimate {
  const nameLine = (e: { id: string }) => `- ${e.id}\n`.length;
  const fullLine = (e: { id: string; description: string }) => `- ${e.id}: ${e.description.slice(0, MAX_DESC_CHARS)}\n`.length;
  const fullChars = entries.reduce((a, e) => a + fullLine(e), 0);
  const windows = contextWindows.map(contextTokens => {
    const budgetChars = Math.floor(contextTokens * BUDGET_FRACTION * CHARS_PER_TOKEN);
    let chars = fullChars;
    let dropped = 0;
    const savings = entries.map(e => fullLine(e) - nameLine(e)).sort((a, b) => b - a);
    for (const s of savings) {
      if (chars <= budgetChars) break;
      chars -= s;
      dropped++;
    }
    return { contextTokens, budgetChars, descriptionsDropped: dropped, listedChars: chars, listedTokens: Math.ceil(chars / CHARS_PER_TOKEN) };
  });
  return { skills: entries.length, fullChars, fullTokens: Math.ceil(fullChars / CHARS_PER_TOKEN), windows };
}
