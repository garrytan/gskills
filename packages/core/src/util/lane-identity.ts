/**
 * Identity of the skill-resolver hook lane (`GBRAIN_HOOK_LANE=skill-resolver`,
 * src/core/skills/resolver/hook-lane.ts), as a leaf every other lane can
 * import: its entries never count as a turn-rule, setup, bootstrap or plugin
 * wiring of an event (the resolver lane only adds the skills block, never the
 * per-turn rule or the read-context block), and those lanes never yield to it.
 */
export const SKILL_RESOLVER_LANE = 'skill-resolver';
export const SKILL_RESOLVER_MARKER = 'skill-resolver-v1';
export const SKILL_RESOLVER_LANE_TOKEN = 'GBRAIN_HOOK_LANE=skill-resolver';

/** A hook command that runs this lane (any carrier, any event). */
export function isSkillResolverCommand(command: unknown): boolean {
  return typeof command === 'string' && /(?:^|[\s'])(?:GBRAIN|GSKILLS)_HOOK_LANE=skill-resolver(?=[\s']|$)/.test(command) && /\shook\s/.test(command);
}

/** A Claude Code hook entry that is this lane's: marked, or (marker dropped on a rewrite) its command. */
export function isSkillResolverEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const e = entry as Record<string, unknown>;
  return (e._gbrain === SKILL_RESOLVER_MARKER || e._gskills === SKILL_RESOLVER_MARKER) || isSkillResolverCommand(e.command);
}

export function dispatcherScript(words: readonly string[], sub: string, harness: string): string | undefined {
  let i = /(?:^|[\\/])env$/.test(words[0] ?? '') ? 1 : 0;
  while (/^GSKILLS_(?:HOME|STATE_ROOT)=/.test(words[i] ?? '')) i++;
  if (!/(?:^|[\\/])bun(?:\.exe)?$/.test(words[i++] ?? '')) return;
  if (words[i] === '--no-env-file' && /^--config=(?:\/dev\/null|NUL)$/.test(words[i + 1] ?? '')) i += 2;
  if (/^--tsconfig-override=(?:\/dev\/null|C:\\NUL)$/.test(words[i] ?? '')) i++;
  if (/^--env-file=(?:\/dev\/null|C:\\NUL)$/.test(words[i] ?? '')) i++;
  let end = words.length;
  while (end > i && /^GSKILLS_(?:HOME|STATE_ROOT)=/.test(words[end - 1]!)) end--;
  if (end - i === 4 && /(?:^|[\\/])hooks[\\/]gskills-hook\.mjs$/.test(words[i] ?? '') && words[i + 1] === sub && words[i + 2] === '--harness' && words[i + 3] === harness) return words[i];
}
