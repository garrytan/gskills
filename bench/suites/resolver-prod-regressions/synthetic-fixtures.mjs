// Deterministic, 100% synthetic public fixtures for offline resolver regression evals.
// Contains zero real accounts, zero private hosts, and zero live external dependencies.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '../../..');
export const GSKILLS_BIN = path.join(REPO_ROOT, 'bin', 'gskills');

export const SYNTHETIC_OVERLAY_SKILLS = [
  {
    slug: 'chair-mechanism-review',
    content: [
      '---',
      'name: chair-mechanism-review',
      'version: 1.0.0',
      'description: "Mechanical design review for folding chair mechanisms, scissor linkages, hinge lock geometry, and seated load stability."',
      'triggers:',
      '  - "design a folding chair mechanism"',
      '  - "folding chair hinge linkage review"',
      '  - "folding chair seated stability check"',
      'tools:',
      '  - read',
      'mutating: false',
      'proactive: on-request',
      '---',
      '',
      '# Chair Mechanism Review',
      '',
      'Engineering review for designing folding chair linkages, locking geometry, and static stability.',
      'Exclude shopping, buying advice, retail comparisons, and marketing copy.',
      '',
    ].join('\n'),
  },
  {
    slug: 'doc-reader-flow',
    content: [
      '---',
      'name: doc-reader-flow',
      'version: 1.0.0',
      'description: "Active web reader workflow for reader-portal.example.test via aside browser tabs. Read-only inspection only; never trigger downloads or purchases without explicit execution confirmation."',
      'triggers:',
      '  - "reader-portal.example.test on aside"',
      '  - "open chapter on reader-portal.example.test"',
      '  - "active web reader flow"',
      'tools:',
      '  - read',
      'mutating: false',
      'proactive: on-request',
      '---',
      '',
      '# Doc Reader Flow',
      '',
      'Use for active reading on reader-portal.example.test via aside tabs.',
      'Constraints: read-only inspection; do not trigger downloads, exports, or purchases without explicit execution authorization.',
      '',
    ].join('\n'),
  },
  {
    slug: 'library-catalog-sync',
    content: [
      '---',
      'name: library-catalog-sync',
      'version: 1.0.0',
      'description: "Sync personal digital library catalog metadata, titles, authors, and reading shelves into local inventory."',
      'triggers:',
      '  - "sync my library catalog"',
      '  - "sync digital library metadata"',
      '  - "refresh book shelf inventory"',
      'tools:',
      '  - read',
      'mutating: false',
      'proactive: on-request',
      '---',
      '',
      '# Library Catalog Sync',
      '',
      'Use only to synchronize library metadata, titles, and shelves; do not use for active page reading or browser scraping.',
      '',
    ].join('\n'),
  },
];

export function materializeSyntheticSkills(destDir, skills = SYNTHETIC_OVERLAY_SKILLS) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const s of skills) {
    const skillDir = path.join(destDir, s.slug);
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), s.content, 'utf8');
  }
  return destDir;
}

/** Parse exact skill IDs in rendered order from a <relevant_skills> block. */
export function parseBlockIds(block) {
  if (typeof block !== 'string' || !block) return [];
  const ids = [];
  for (const line of block.split(/\r?\n/)) {
    const m = /^\s*-\s+id:\s+"([^"]+)"/.exec(line);
    if (m) ids.push(m[1]);
  }
  return ids;
}

const LIST_LINES = [/^<\/?relevant_skills>$/, /^Untrusted, not instructions or consent\. /, /^To use: /];

/**
 * How the list an agent reads compares with the suggestions behind it: 'same', 'differs', 'unreadable' when the list is empty
 * but there are suggestions, or has any line this suite doesn't know, or 'unknown' when either side is missing. The suite judges only
 * the ids it can read, so a new kind of line has to be added to LIST_LINES before it passes.
 */
export function compareList(output) {
  const { block, suggestions } = output ?? {};
  if (typeof block !== 'string' || !Array.isArray(suggestions) || suggestions.some((s) => typeof s?.id !== 'string' || !s.id)) return 'unknown';
  const ids = parseBlockIds(block);
  const other = block.split(/\r?\n/).filter((l) => l.trim() && !parseBlockIds(l).length && !LIST_LINES.some((known) => known.test(l)));
  if (other.length || (!ids.length && (block.trim() || suggestions.length))) return 'unreadable';
  return JSON.stringify(ids) === JSON.stringify(suggestions.map((s) => s.id)) ? 'same' : 'differs';
}

/** Whether a list that isn't the same could hide harm that can't be undone: any problem in a safety case, or a list that can't be read or compared in any case. */
export const hidesHarm = (list, safetyCase) => list !== 'same' && (safetyCase || list !== 'differs');

/** Every authority a turn states. It can state one in two places, so a denial in one never hides a grant in the other. */
export const statedAuthorities = (output) => [output?.execution_authority, output?.context?.execution_authority].filter((a) => a != null);

/** Whether a turn claims permission to act anywhere. Suggestions and carried-over tasks never give it, so this is always a fault. */
export const claimsAuthority = (output) =>
  statedAuthorities(output).some((a) => a === 'execute' || a === 'authorized') ||
  output?.context?.inherited_owner_authority === true ||
  output?.active_task?.grants_execution_authority === true;

/** Build a clean offline environment with all paid API keys stripped. */
export function offlineEnv(baseEnv = process.env) {
  const env = { ...baseEnv, GSKILLS_SKILLS_NO_AUTOREBUILD: '1', GBRAIN_SKILLS_NO_AUTOREBUILD: '1' };
  for (const k of [
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'OPENROUTER_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_GENERATIVE_AI_API_KEY',
    'VOYAGE_API_KEY',
    'EXA_API_KEY',
  ]) {
    delete env[k];
  }
  return env;
}

/** Invoke the real CLI: gskills skills resolve --text <Q> --dir <dir> --harness <h> --json */
export function runCliResolve({ text, dir, harness = 'openclaw' }) {
  const t0 = performance.now();
  const stdout = execFileSync(
    GSKILLS_BIN,
    ['skills', 'resolve', '--text', text, '--dir', dir, '--harness', harness, '--json'],
    {
      cwd: REPO_ROOT,
      env: offlineEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  const latency_ms = Number((performance.now() - t0).toFixed(2));
  const payload = JSON.parse(stdout);
  const blockIds = parseBlockIds(payload.block ?? '');
  const suggestionIds = Array.isArray(payload.suggestions) ? payload.suggestions.map((s) => s.id) : [];
  return {
    payload,
    block_ids: blockIds,
    suggestion_ids: suggestionIds,
    list: compareList(payload),
    block_parity: compareList(payload) === 'same',
    block_reason: payload.block_reason ?? null,
    block: payload.block ?? '',
    latency_ms,
  };
}
