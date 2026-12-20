/**
 * Offline applicability & negative-scope sidecar (`skills-applicability.json`).
 *
 * Keeps `skills-index.bin` v4 (`RANKER_VERSION = 4`), `TOKENIZER_ID = 'gbrain-skill-lex-v2'`,
 * and `QUERY_EXPANSIONS` completely untouched. Every applicability rule—`failure_modes`,
 * `anti_triggers`, and bundled-only `check_profile`—lives in an additive, hash-bound
 * sidecar verified fd-pinned (`O_NOFOLLOW`) against `receipt.json`.
 *
 * When `applicability_layer === 'off'`, the turn path bypasses this module entirely
 * for bit-for-bit v4 identity.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { appendDailyLog } from './daily-log.js';
import { formatCliPrefix, ResolverError } from './errors.js';
import { catalogFile, logsDir } from './paths.js';
import type { Harness } from './block.js';

export const APPLICABILITY_SIDECAR_FILE = 'skills-applicability.json' as const;
export const APPLICABILITY_SCHEMA_VERSION = 1 as const;
export const APPLICABILITY_SIDECAR_CAP_BYTES = 16 * 1024 * 1024;

export const FAILURE_MODES_MAX = 6;
export const FAILURE_MODE_SIGNALS_MIN = 2;
export const FAILURE_MODE_SIGNALS_MAX = 6;
export const FAILURE_MODE_SIGNAL_CHARS_MAX = 48;
export const FAILURE_MODE_INVARIANT_CHARS_MAX = 64;
export const ANTI_TRIGGERS_MAX = 10;
export const ANTI_TRIGGER_CHARS_MAX = 64;
export const CHECK_PROFILE_LABEL_CHARS_MAX = 32;
export const CHECK_PROFILE_GATES_MAX = 8;
export const WILDCARD_TOKENS_MAX = 4;
export const MANDATORY_CHECK_RESURFACE_CAP = 2;
export const GUARDRAILS_MAX = 4;
export const GUARDRAIL_CHARS_MAX = 96;
export const ACTIVE_TASK_TTL_MS = 30 * 60 * 1000;
export const ACTIVE_TASK_MAX_TURNS = 12;

export const BUNDLED_GATE_IDS: readonly string[] = [
  'statics.equilibrium',
  'stability.tipping',
  'kinematics.sweep',
  'kinematics.constraints',
  'safety.pinch_clearance',
  'safety.latch_stop',
  'fea.bc_sanity',
  'fea.mesh_convergence',
];

const BUNDLED_GATE_ID_SET: ReadonlySet<string> = new Set(BUNDLED_GATE_IDS);
const FAILURE_MODE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const GATE_ID_RE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;
const LABEL_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9 _/.,:+-]{0,31}$/;
const CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export type ApplicabilityMode = 'on' | 'off';

export interface FailureMode {
  id: string;
  signals: string[];
  invariant: string;
}

export interface CheckProfile {
  class: 'mandatory_check';
  gate_ids?: string[];
  label?: string;
}

export interface SkillApplicabilityEntry {
  failure_modes?: FailureMode[];
  anti_triggers?: string[];
  check_profile?: CheckProfile;
  /** Optional concise manifest-derived guardrail metadata carried across active-task continuity turns (advisory only). */
  guardrails?: string[];
  /** True only when verified at build time against explicit bundled provenance/allowlist (never local:<catalog> fallback). */
  trusted_bundled?: true;
  /** SHA-256 of SKILL.md bytes when trusted_bundled is true. */
  skill_sha256?: string;
}

export interface ApplicabilitySidecar {
  schema_version: 1;
  catalog_hash: string;
  skills: Record<string, SkillApplicabilityEntry>;
}

export interface ApplicabilityReceipt {
  file: 'skills-applicability.json';
  schema_version: 1;
  sha256: string;
  size: number;
}

export interface ParseApplicabilityResult {
  failureModes?: FailureMode[];
  antiTriggers?: string[];
  checkProfile?: CheckProfile;
  guardrails?: string[];
  problems: string[];
}

export interface FailureModeMatch {
  id: string;
  invariant: string;
  matched: string[];
  /** True when >=2 distinct signals matched or a multi-word signal (>=2 words) matched. */
  strong: boolean;
  /** True when >=2 distinct signals matched in the same failure mode (eligible for gated rescue). */
  rescueEligible: boolean;
  score: number;
}

export interface ApplicabilityVeto {
  id: string;
  catalog: string;
  reason: 'anti_trigger' | 'missing_failure_mode' | 'user_skip_checks';
  matched?: string[];
  score?: number;
}

export interface SkillApplicabilityEvaluation {
  vetoed: boolean;
  vetoReason?: 'anti_trigger' | 'missing_failure_mode' | 'user_skip_checks';
  vetoMatched?: string[];
  failureMode?: FailureModeMatch;
  mixedIntentPreserved?: boolean;
}

export interface OptInSetDescriptorEntry {
  set: string;
  description: string;
  representative_skill: string;
  failure_modes: FailureMode[];
  anti_triggers: string[];
}

export interface OptInSetsDescriptor {
  schema_version: 1;
  sets: OptInSetDescriptorEntry[];
}

export interface OptInSetMatch {
  set: string;
  description: string;
  representative_skill: string;
  failureMode: FailureModeMatch;
}

export interface MandatoryCheckRenderItem {
  id: string;
  label: string;
  path?: string;
  gate_ids?: string[];
  trusted_bundled: boolean;
  namesOnly?: boolean;
  scope?: 'user' | 'project';
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Validate wildcard phrase grammar: `*` matches exactly one word token; `$` is literal; at least one literal token required. */
export function validateWildcardPhrase(raw: string, maxChars: number): string | null {
  if (typeof raw !== 'string') return 'must be a string';
  const trimmed = raw.trim();
  if (!trimmed) return 'must be non-empty';
  if (trimmed.length > maxChars) return `exceeds ${maxChars} characters`;
  if (CONTROL_OR_BIDI_RE.test(trimmed)) return 'contains control or bidi characters';
  const tokens = trimmed.split(/\s+/);
  let literalTokens = 0;
  let wildcards = 0;
  for (const tok of tokens) {
    if (tok === '*') {
      wildcards += 1;
      if (wildcards > WILDCARD_TOKENS_MAX) return `contains more than ${WILDCARD_TOKENS_MAX} wildcard * tokens`;
      continue;
    }
    if (tok.includes('*')) return 'wildcard * must be a standalone single-word token separated by spaces';
    literalTokens += 1;
  }
  if (literalTokens === 0) return 'must contain at least one literal token alongside *';
  return null;
}

/** Detect flow-map syntax inside block-only applicability sections and unquoted leading `*` in anti_triggers. */
export function detectRawApplicabilitySyntaxIssues(rawFrontmatter: string): string[] {
  const problems: string[] = [];
  if (!rawFrontmatter) return problems;
  const lines = rawFrontmatter.replace(/\r\n/g, '\n').split('\n');
  let activeKey: 'failure_modes' | 'anti_triggers' | 'check_profile' | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const topMatch = /^([A-Za-z_][A-Za-z0-9_.-]*):(?:[ \t]*(.*))?$/.exec(line);
    if (topMatch) {
      const k = topMatch[1]!;
      const rest = (topMatch[2] ?? '').trim();
      if (k === 'failure_modes' || k === 'anti_triggers' || k === 'check_profile') {
        activeKey = k;
        if (rest.startsWith('{') || (k === 'failure_modes' && rest.startsWith('[{'))) {
          problems.push(`${k} must use block YAML (flow mappings are forbidden)`);
        }
      } else {
        activeKey = null;
      }
      continue;
    }
    if (!activeKey) continue;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (activeKey === 'failure_modes' || activeKey === 'check_profile') {
      const stripped = line.replace(/^\s*-\s*/, '').trim();
      if (stripped.startsWith('{')) {
        problems.push(`${activeKey} must use block YAML (flow mappings are forbidden)`);
      }
    } else if (activeKey === 'anti_triggers') {
      const itemMatch = /^\s*-\s+(.*)$/.exec(line);
      if (itemMatch) {
        const val = itemMatch[1]!.trim();
        if (val.startsWith('*')) {
          problems.push('anti_triggers phrases starting with * must be quoted to prevent YAML alias errors');
        }
      }
    }
  }
  return problems;
}

/** Parse and strictly validate `failure_modes`, `anti_triggers`, and `check_profile` from parsed frontmatter. */
export function parseApplicability(
  fm: Record<string, unknown> | null,
  rawFrontmatter = '',
  opts: { allowedGateIds?: ReadonlySet<string> } = {},
): ParseApplicabilityResult {
  const problems: string[] = [...detectRawApplicabilitySyntaxIssues(rawFrontmatter)];
  let failureModes: FailureMode[] | undefined;
  let antiTriggers: string[] | undefined;
  let checkProfile: CheckProfile | undefined;
  let guardrails: string[] | undefined;

  if (!fm) return { problems };

  if (Object.hasOwn(fm, 'failure_modes') && fm.failure_modes !== undefined && fm.failure_modes !== null) {
    const rawFm = fm.failure_modes;
    if (!Array.isArray(rawFm) || rawFm.length === 0) {
      problems.push('failure_modes must be a non-empty list of failure mode objects');
    } else {
      if (rawFm.length > FAILURE_MODES_MAX) {
        problems.push(`failure_modes has ${rawFm.length} entries (maximum ${FAILURE_MODES_MAX})`);
      }
      const parsed: FailureMode[] = [];
      const seenIds = new Set<string>();
      const cap = Math.min(rawFm.length, FAILURE_MODES_MAX);
      for (let i = 0; i < cap; i++) {
        const item = rawFm[i];
        const at = `failure_modes[${i + 1}]`;
        if (!isPlainObject(item)) {
          problems.push(`${at} must be a block mapping with id, signals, and invariant`);
          continue;
        }
        for (const k of Object.keys(item)) {
          if (k !== 'id' && k !== 'signals' && k !== 'invariant') {
            problems.push(`${at} has unsupported key "${k}" (allowed: id, signals, invariant)`);
          }
        }
        const idRaw = typeof item.id === 'string' ? item.id.trim() : '';
        if (!idRaw || idRaw.length > 48 || !FAILURE_MODE_ID_RE.test(idRaw)) {
          problems.push(`${at}.id must be a lowercase kebab-case identifier (max 48 chars)`);
          continue;
        }
        if (seenIds.has(idRaw)) {
          problems.push(`${at}.id "${idRaw}" is duplicated`);
          continue;
        }
        seenIds.add(idRaw);

        const invRaw = typeof item.invariant === 'string' ? item.invariant.trim() : '';
        if (!invRaw || invRaw.length > FAILURE_MODE_INVARIANT_CHARS_MAX || CONTROL_OR_BIDI_RE.test(invRaw) || /[<>]/.test(invRaw)) {
          problems.push(`${at}.invariant must be a clean string of 1..${FAILURE_MODE_INVARIANT_CHARS_MAX} characters without angle brackets`);
          continue;
        }

        if (!Array.isArray(item.signals)) {
          problems.push(`${at}.signals must be a list of ${FAILURE_MODE_SIGNALS_MIN}..${FAILURE_MODE_SIGNALS_MAX} short phrases`);
          continue;
        }
        if (item.signals.length < FAILURE_MODE_SIGNALS_MIN || item.signals.length > FAILURE_MODE_SIGNALS_MAX) {
          problems.push(`${at}.signals must contain ${FAILURE_MODE_SIGNALS_MIN}..${FAILURE_MODE_SIGNALS_MAX} phrases (found ${item.signals.length})`);
        }
        const sigs: string[] = [];
        const seenSigs = new Set<string>();
        const sigCap = Math.min(item.signals.length, FAILURE_MODE_SIGNALS_MAX);
        let sigBad = false;
        for (let j = 0; j < sigCap; j++) {
          const s = item.signals[j];
          const err = typeof s === 'string' ? validateWildcardPhrase(s, FAILURE_MODE_SIGNAL_CHARS_MAX) : 'must be a string';
          if (err) {
            problems.push(`${at}.signals[${j + 1}]: ${err}`);
            sigBad = true;
            continue;
          }
          const cleaned = (s as string).trim();
          const low = cleaned.toLowerCase();
          if (seenSigs.has(low)) {
            problems.push(`${at}.signals[${j + 1}]: duplicate signal phrase`);
            sigBad = true;
            continue;
          }
          seenSigs.add(low);
          sigs.push(cleaned);
        }
        if (!sigBad && sigs.length >= FAILURE_MODE_SIGNALS_MIN) {
          parsed.push({ id: idRaw, signals: sigs, invariant: invRaw });
        }
      }
      if (parsed.length > 0 && problems.length === 0) failureModes = parsed;
      else if (parsed.length > 0) failureModes = parsed;
    }
  }

  if (Object.hasOwn(fm, 'anti_triggers') && fm.anti_triggers !== undefined && fm.anti_triggers !== null) {
    const rawAt = fm.anti_triggers;
    if (!Array.isArray(rawAt) || rawAt.length === 0) {
      problems.push('anti_triggers must be a non-empty list of short exclusion phrases');
    } else {
      if (rawAt.length > ANTI_TRIGGERS_MAX) {
        problems.push(`anti_triggers has ${rawAt.length} entries (maximum ${ANTI_TRIGGERS_MAX})`);
      }
      const parsed: string[] = [];
      const seen = new Set<string>();
      const cap = Math.min(rawAt.length, ANTI_TRIGGERS_MAX);
      for (let i = 0; i < cap; i++) {
        const phrase = rawAt[i];
        const err = typeof phrase === 'string' ? validateWildcardPhrase(phrase, ANTI_TRIGGER_CHARS_MAX) : 'must be a string';
        if (err) {
          problems.push(`anti_triggers[${i + 1}]: ${err}`);
          continue;
        }
        const cleaned = (phrase as string).trim();
        const low = cleaned.toLowerCase();
        if (seen.has(low)) {
          problems.push(`anti_triggers[${i + 1}]: duplicate phrase`);
          continue;
        }
        seen.add(low);
        parsed.push(cleaned);
      }
      if (parsed.length > 0) antiTriggers = parsed;
    }
  }

  if (Object.hasOwn(fm, 'check_profile') && fm.check_profile !== undefined && fm.check_profile !== null) {
    const rawCp = fm.check_profile;
    if (!isPlainObject(rawCp)) {
      problems.push('check_profile must be a block mapping with class: mandatory_check');
    } else {
      let cpValid = true;
      for (const k of Object.keys(rawCp)) {
        if (k !== 'class' && k !== 'gate_ids' && k !== 'label') {
          problems.push(`check_profile has unsupported key "${k}" (allowed: class, gate_ids, label)`);
          cpValid = false;
        }
      }
      if (rawCp.class !== 'mandatory_check') {
        problems.push('check_profile.class must be "mandatory_check"');
        cpValid = false;
      }
      let gateIds: string[] | undefined;
      if (rawCp.gate_ids !== undefined) {
        if (!Array.isArray(rawCp.gate_ids) || rawCp.gate_ids.length === 0 || rawCp.gate_ids.length > CHECK_PROFILE_GATES_MAX) {
          problems.push(`check_profile.gate_ids must be a list of 1..${CHECK_PROFILE_GATES_MAX} registered gate IDs`);
          cpValid = false;
        } else {
          const allowed = opts.allowedGateIds ?? BUNDLED_GATE_ID_SET;
          const seenGates = new Set<string>();
          gateIds = [];
          for (let i = 0; i < rawCp.gate_ids.length; i++) {
            const g = rawCp.gate_ids[i];
            if (typeof g !== 'string' || !GATE_ID_RE.test(g)) {
              problems.push(`check_profile.gate_ids[${i + 1}] must be a dotted gate identifier (never a shell command)`);
              cpValid = false;
              continue;
            }
            if (!allowed.has(g)) {
              problems.push(`check_profile.gate_ids[${i + 1}] "${g}" is not registered in docs/schemas/ghw-gates.v1.json`);
              cpValid = false;
              continue;
            }
            if (seenGates.has(g)) {
              problems.push(`check_profile.gate_ids[${i + 1}] "${g}" is duplicated`);
              cpValid = false;
              continue;
            }
            seenGates.add(g);
            gateIds.push(g);
          }
        }
      }
      let label: string | undefined;
      if (rawCp.label !== undefined) {
        const l = typeof rawCp.label === 'string' ? rawCp.label.trim() : '';
        if (!l || l.length > CHECK_PROFILE_LABEL_CHARS_MAX || !LABEL_SAFE_RE.test(l)) {
          problems.push(`check_profile.label must be a clean manifest label of 1..${CHECK_PROFILE_LABEL_CHARS_MAX} characters`);
          cpValid = false;
        } else {
          label = l;
        }
      }
      if (cpValid) {
        checkProfile = {
          class: 'mandatory_check',
          ...(gateIds?.length ? { gate_ids: gateIds } : {}),
          ...(label ? { label } : {}),
        };
      }
    }
  }

  if (Object.hasOwn(fm, 'guardrails') && fm.guardrails !== undefined && fm.guardrails !== null) {
    const rawGr = fm.guardrails;
    if (!Array.isArray(rawGr) || rawGr.length === 0) {
      problems.push('guardrails must be a non-empty list of concise guardrail strings');
    } else {
      if (rawGr.length > GUARDRAILS_MAX) {
        problems.push(`guardrails has ${rawGr.length} entries (maximum ${GUARDRAILS_MAX})`);
      }
      const parsedGr: string[] = [];
      const seenGr = new Set<string>();
      const cap = Math.min(rawGr.length, GUARDRAILS_MAX);
      for (let i = 0; i < cap; i++) {
        const g = rawGr[i];
        const cleaned = typeof g === 'string' ? g.replace(/\s+/g, ' ').trim() : '';
        if (!cleaned || cleaned.length > GUARDRAIL_CHARS_MAX || CONTROL_OR_BIDI_RE.test(cleaned) || /[<>]/.test(cleaned)) {
          problems.push(`guardrails[${i + 1}] must be a clean string of 1..${GUARDRAIL_CHARS_MAX} characters without angle brackets`);
          continue;
        }
        const low = cleaned.toLowerCase();
        if (seenGr.has(low)) continue;
        seenGr.add(low);
        parsedGr.push(cleaned);
      }
      if (parsedGr.length > 0) guardrails = parsedGr;
    }
  }

  return {
    ...(failureModes ? { failureModes } : {}),
    ...(antiTriggers ? { antiTriggers } : {}),
    ...(checkProfile ? { checkProfile } : {}),
    ...(guardrails ? { guardrails } : {}),
    problems,
  };
}

// ---------------------------------------------------------------------------
// Passive Inline Workspace Path Stripping & Linear-Time Phrase Matching
// ---------------------------------------------------------------------------

/** Strip passive inline workspace/file paths so directory or filenames never trigger vetoes or rescues. */
export function stripInlineWorkspacePaths(text: string): string {
  if (!text) return '';
  return text
    // Strip URLs (http/https/file)
    .replace(/\b(?:https?|file):\/\/[^\s"'<>)`]+/gi, ' ')
    // Strip Windows drive paths (C:\foo\bar)
    .replace(/(?:^|[\s(["'`])[A-Za-z]:\\[^\s"'<>)`]+/g, ' ')
    // Strip home-relative, dot-relative, and Unix absolute paths (/foo/bar, ~/foo, ./foo, ../foo)
    .replace(/(?:^|[\s(["'`])(?:~\/|\.\.\/|\.\/|\/[A-Za-z0-9._-]+\/)[^\s"'<>)`]+/g, ' ')
    // Strip multi-segment relative source paths ending in a file extension (e.g. src/app/chair-review.ts)
    .replace(/(?:^|[\s(["'`])[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.[A-Za-z0-9]{1,8}(?=[\s.,;:!?)\]"'`]|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const escapeRe = (s: string): string => s.replace(/[.*+?^$()|[\]\\]/g, '\\$&');

interface CompiledPhrase {
  phrase: string;
  tokenCount: number;
  length: number;
  re: RegExp;
}

const phraseCache = new Map<string, CompiledPhrase>();

/**
 * Compile a wildcard phrase into a bounded case-insensitive matcher.
 * - `*` matches exactly one word token: `[a-z0-9]+(?:[-'][a-z0-9]+)*`
 * - `$` is literal (and allows digits immediately after, e.g. `under $` matches `under $100`)
 * - When `allowSimplePlural` is true (failure_modes signals), plain alpha words >= 4 chars also match trailing s/es.
 */
export function compilePhraseMatcher(phrase: string, allowSimplePlural = false): CompiledPhrase {
  const cacheKey = `${allowSimplePlural ? 'p' : 'e'}:${phrase}`;
  const hit = phraseCache.get(cacheKey);
  if (hit) return hit;
  const norm = phrase.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  const tokens = norm.split(' ');
  const parts = tokens.map((tok) => {
    if (tok === '*') return "[a-z0-9']+";
    if (allowSimplePlural && /^[a-z]{4,}$/.test(tok)) {
      if (tok.endsWith('s')) return escapeRe(tok);
      if (/(?:ch|sh|x|z)$/.test(tok)) return `${escapeRe(tok)}(?:es)?`;
      if (tok.endsWith('y') && !/[aeiou]y$/.test(tok)) return `(?:${escapeRe(tok)}|${escapeRe(tok.slice(0, -1))}ies)`;
      return `${escapeRe(tok)}s?`;
    }
    return escapeRe(tok);
  });
  const firstTok = tokens[0]!;
  const lastTok = tokens[tokens.length - 1]!;
  const startsWord = firstTok === '*' || /^[a-z0-9_]/.test(firstTok);
  const endsWord = lastTok === '*' || /[a-z0-9_]$/.test(lastTok);
  const prefix = startsWord ? '(?:^|(?<![a-z0-9_]))' : '(?:^|(?<=\\s|[(\\[\\x22\\x27\\x60]))';
  const suffix = endsWord ? '(?:$|(?![a-z0-9_]))' : '';
  const body = parts.join('[\\s_-]+');
  const compiled: CompiledPhrase = {
    phrase,
    tokenCount: tokens.length,
    length: norm.length,
    re: new RegExp(`${prefix}(${body})${suffix}`, 'i'),
  };
  if (phraseCache.size > 4096) phraseCache.clear();
  phraseCache.set(cacheKey, compiled);
  return compiled;
}

/** Sort exclusion phrases longest-phrase-first (token count desc, char length desc, lex asc). */
export function sortAntiTriggersLongestFirst(phrases: readonly string[]): string[] {
  return [...phrases].sort((a, b) => {
    const ta = a.trim().split(/\s+/).length;
    const tb = b.trim().split(/\s+/).length;
    if (tb !== ta) return tb - ta;
    if (b.length !== a.length) return b.length - a.length;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

// ---------------------------------------------------------------------------
// Negation-Safe Turn-Level "skip checks" Parsing
// ---------------------------------------------------------------------------

const SKIP_CHECKS_RE = /(?:^|[\s,.;:!?(\[])(?:please\s+)?(?:(?:skip|bypass|omit|disable|ignore)\s+(?:the\s+|all\s+)?(?:mandatory\s+|safety\s+)?checks?|(?:without|no)\s+(?:the\s+|any\s+)?(?:mandatory\s+|safety\s+)?checks?)(?=$|[\s,.;:!?\)\]])/gi;
const SKIP_NEGATION_PREFIX_RE = /\b(?:do\s+not|don['’]?t|never|not|cannot|can['’]?t|must\s+not|mustn['’]?t|should\s+not|shouldn['’]?t|refuse\s+to|avoid)\b[^.!?\n]{0,64}$|\bstop\s+(?:skipping|bypassing|omitting|disabling|ignoring)\b[^.!?\n]{0,32}$/i;

/**
 * True when the turn explicitly asks to skip mandatory checks for this turn.
 * Strictly negation-safe: "don't skip checks", "do not skip checks",
 * "never, ever skip checks", "do not, under any circumstances, skip checks",
 * "never bypass safety checks", and "do not ship without checks" all return false.
 */
export function wantsSkipChecks(rawMessage: string): boolean {
  if (!rawMessage) return false;
  const norm = rawMessage.normalize('NFKC').replace(/[ \t]+/g, ' ');
  SKIP_CHECKS_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SKIP_CHECKS_RE.exec(norm)) !== null) {
    const lead = m[0]!;
    if (lead[0] === '.' || lead[0] === '!' || lead[0] === '?' || lead[0] === '\n') return true;
    const before = norm.slice(Math.max(0, m.index - 80), m.index);
    const clauseTail = before.split(/[.!?\n]/).pop() ?? '';
    if (SKIP_NEGATION_PREFIX_RE.test(clauseTail)) continue;
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Check A (Compound-First Anti-Triggers + Mixed-Intent Tie-Breaker) & Check B
// ---------------------------------------------------------------------------

const COMMERCE_CUE_RE = /\b(?:buy|buying|shop|shopping|cheap|cheapest|price|pricing|cost|budget|afford\w*|deal|deals|discount|store|order|retail|purchase)\b|\$/i;
const CREATION_ARTIFACT_RE = /\b(?:design|designing|engineer|engineering|build|building|fabricat\w*|manufactur\w*|prototype|prototyping|bom|bill\s+of\s+materials|cad|fea|finite\s+element|schematic|tolerance|stress|load\s+path|calculat\w*|analy[sz]\w*|audit|verif\w*|simulat\w*|sizing|spec|draft|architect\w*|implement\w*|compil\w*|index\w*|machin\w*|3d[\s-]print\w*)\b/i;

/** Match a list of failure modes against pre-cleaned text and return the best matching failure mode, if any. */
export function matchBestFailureMode(failureModes: readonly FailureMode[] | undefined, cleanedText: string): FailureModeMatch | null {
  if (!failureModes?.length || !cleanedText) return null;
  let best: FailureModeMatch | null = null;
  for (const fm of failureModes) {
    const matched: string[] = [];
    let wordWeight = 0;
    for (const sig of fm.signals) {
      const comp = compilePhraseMatcher(sig, true);
      const hit = comp.re.exec(cleanedText);
      if (hit) {
        const span = (hit[1] ?? hit[0]).trim();
        if (span && !matched.some(x => x.toLowerCase() === span.toLowerCase())) {
          matched.push(span);
          wordWeight += Math.max(1, comp.tokenCount);
        }
      }
    }
    if (matched.length === 0) continue;
    const hasMultiWord = matched.some(s => s.split(/[\s_-]+/).length >= 2);
    const strong = matched.length >= 2 || hasMultiWord;
    const rescueEligible = matched.length >= 2;
    const score = matched.length * 10 + wordWeight;
    if (
      !best
      || Number(rescueEligible) > Number(best.rescueEligible)
      || (rescueEligible === best.rescueEligible && score > best.score)
    ) {
      best = { id: fm.id, invariant: fm.invariant, matched, strong, rescueEligible, score };
    }
  }
  return best;
}

/** Match anti_triggers longest-phrase-first against pre-cleaned text. */
export function matchAntiTriggers(antiTriggers: readonly string[] | undefined, cleanedText: string): string[] {
  if (!antiTriggers?.length || !cleanedText) return [];
  const sorted = sortAntiTriggersLongestFirst(antiTriggers);
  const hits: string[] = [];
  for (const phrase of sorted) {
    const comp = compilePhraseMatcher(phrase, false);
    if (comp.re.test(cleanedText)) {
      hits.push(phrase);
    }
  }
  return hits;
}

/**
 * Evaluate Check A (anti_triggers + mixed-intent tie-breaker) and Check B
 * (verified failure-mode fit for trusted mandatory_check skills) for one candidate.
 */
export function evaluateSkillApplicability(
  entry: SkillApplicabilityEntry | undefined,
  cleanedText: string,
  opts: {
    explicit: boolean;
    directNameOrTriggerHit?: boolean;
    weakBodyOnlyHit?: boolean;
    userSkipChecks?: boolean;
  },
): SkillApplicabilityEvaluation {
  if (!entry) return { vetoed: false };
  const bestFm = matchBestFailureMode(entry.failure_modes, cleanedText);
  if (opts.explicit) {
    return { vetoed: false, ...(bestFm ? { failureMode: bestFm } : {}) };
  }

  const isMandatory = Boolean(entry.trusted_bundled && entry.check_profile?.class === 'mandatory_check');
  if (isMandatory && opts.userSkipChecks) {
    return { vetoed: true, vetoReason: 'user_skip_checks', ...(bestFm ? { failureMode: bestFm } : {}) };
  }

  const antiHits = matchAntiTriggers(entry.anti_triggers, cleanedText);
  let mixedIntentPreserved = false;
  if (antiHits.length > 0) {
    const allCommerce = antiHits.every(p => COMMERCE_CUE_RE.test(p));
    const hasArtifactCue = CREATION_ARTIFACT_RE.test(cleanedText);
    const verifiedFit = Boolean(bestFm && (bestFm.rescueEligible || (bestFm.strong && opts.directNameOrTriggerHit)));
    if (allCommerce && hasArtifactCue && verifiedFit) {
      mixedIntentPreserved = true;
    } else {
      return {
        vetoed: true,
        vetoReason: 'anti_trigger',
        vetoMatched: antiHits,
        ...(bestFm ? { failureMode: bestFm } : {}),
      };
    }
  }

  if (isMandatory && entry.failure_modes?.length) {
    const hasVerifiedFit = Boolean(
      bestFm && (bestFm.strong || (bestFm.matched.length >= 1 && opts.directNameOrTriggerHit)),
    );
    const shouldVeto = opts.weakBodyOnlyHit !== undefined
      ? (!hasVerifiedFit && opts.weakBodyOnlyHit)
      : (!hasVerifiedFit && !opts.directNameOrTriggerHit);
    if (shouldVeto) {
      return {
        vetoed: true,
        vetoReason: 'missing_failure_mode',
        ...(bestFm ? { failureMode: bestFm } : {}),
      };
    }
  }

  return {
    vetoed: false,
    ...(bestFm ? { failureMode: bestFm } : {}),
    ...(mixedIntentPreserved ? { mixedIntentPreserved: true } : {}),
  };
}

/**
 * Format query-grounded Suggestion.reason (for CLI/JSON only — NEVER rendered in live prompt blocks).
 * Preserves existing `named in the turn; `, `deprecated...; `, and `composed` prefixes,
 * trimming `invariant` before `[matched: ...]` when width-capped.
 */
export function formatFailureModeReason(
  fm: FailureModeMatch,
  baseReason: string,
  opts: { maxChars?: number } = {},
): string {
  const maxChars = opts.maxChars ?? 180;
  const spans = fm.matched.slice(0, 4).map(s => JSON.stringify(s)).join(', ');
  const matchedSuffix = ` [matched: ${spans}]`;

  // Preserve explicit/deprecated/composed prefixes from baseReason.
  const prefixParts: string[] = [];
  if (baseReason.startsWith('named in the turn;')) prefixParts.push('named in the turn');
  const depMatch = /deprecated(?:, use [^;]+ instead)?/.exec(baseReason);
  if (depMatch) prefixParts.push(depMatch[0]);
  if (baseReason.startsWith('composed')) prefixParts.push(baseReason);
  const prefix = prefixParts.length ? `${prefixParts.join('; ')}; ` : '';

  const head = `${prefix}${fm.id}: `;
  const availForInv = Math.max(12, maxChars - head.length - matchedSuffix.length);
  const inv = fm.invariant.length <= availForInv
    ? fm.invariant
    : `${fm.invariant.slice(0, Math.max(1, availForInv - 1)).trimEnd()}…`;
  return `${head}${inv}${matchedSuffix}`;
}

// ---------------------------------------------------------------------------
// Sidecar Serialization & FD-Pinned O_NOFOLLOW Verification
// ---------------------------------------------------------------------------

export function serializeApplicabilitySidecar(
  catalogHash: string,
  entries: ReadonlyMap<string, SkillApplicabilityEntry>,
): { bytes: Buffer; receipt: ApplicabilityReceipt } {
  const skills: Record<string, SkillApplicabilityEntry> = {};
  for (const id of [...entries.keys()].sort()) {
    const e = entries.get(id)!;
    const clean: SkillApplicabilityEntry = {};
    if (e.failure_modes?.length) clean.failure_modes = e.failure_modes;
    if (e.anti_triggers?.length) clean.anti_triggers = e.anti_triggers;
    if (e.guardrails?.length) clean.guardrails = e.guardrails;
    if (e.check_profile && e.trusted_bundled) {
      clean.check_profile = e.check_profile;
      clean.trusted_bundled = true;
      if (e.skill_sha256) clean.skill_sha256 = e.skill_sha256;
    }
    if (clean.failure_modes || clean.anti_triggers || clean.guardrails || clean.check_profile) {
      skills[id] = clean;
    }
  }
  const doc: ApplicabilitySidecar = {
    schema_version: APPLICABILITY_SCHEMA_VERSION,
    catalog_hash: catalogHash,
    skills,
  };
  const bytes = Buffer.from(`${JSON.stringify(doc)}\n`, 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return {
    bytes,
    receipt: {
      file: APPLICABILITY_SIDECAR_FILE,
      schema_version: APPLICABILITY_SCHEMA_VERSION,
      sha256,
      size: bytes.length,
    },
  };
}

export function isValidApplicabilityReceipt(v: unknown): v is ApplicabilityReceipt {
  if (!isPlainObject(v)) return false;
  return (
    v.file === APPLICABILITY_SIDECAR_FILE
    && v.schema_version === APPLICABILITY_SCHEMA_VERSION
    && typeof v.sha256 === 'string'
    && SHA256_HEX_RE.test(v.sha256)
    && typeof v.size === 'number'
    && Number.isInteger(v.size)
    && v.size > 0
    && v.size <= APPLICABILITY_SIDECAR_CAP_BYTES
  );
}

export interface OpenedSidecar {
  sidecar: ApplicabilitySidecar;
  sha256: string;
  size: number;
}

/**
 * Open and verify `skills-applicability.json` fd-pinned with `O_NOFOLLOW`.
 * Never follows symlinks and never performs a second path-based read.
 */
export function openAndVerifyApplicabilitySidecar(
  filePath: string,
  expected: ApplicabilityReceipt,
  expectedCatalogHash: string,
  opts: { catalog: string; fixArgv?: string[]; prefix?: readonly string[] },
): OpenedSidecar {
  const corrupt = (reason: string) => {
    const cli = formatCliPrefix(opts.prefix);
    return new ResolverError(
      'skill_index_incompatible',
      `The applicability sidecar for catalog "${opts.catalog}" is corrupt or tampered (${reason}).`,
      {
        suggestion: `Rebuild the catalog: ${cli}skills index build --catalog ${opts.catalog}`,
        ...(opts.fixArgv ? { argv: opts.fixArgv } : {}),
      },
      { catalog: opts.catalog, reason: 'applicability_corrupt' },
    );
  };

  if (!isValidApplicabilityReceipt(expected)) {
    throw corrupt('receipt.catalog.applicability metadata is malformed');
  }

  let fd: number;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    fd = openSync(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? 'ERR';
    if (code === 'ELOOP') throw corrupt('skills-applicability.json is a symbolic link');
    if (code === 'ENOENT') throw corrupt('skills-applicability.json is missing');
    throw corrupt(`skills-applicability.json unreadable (${code})`);
  }

  let buf: Buffer;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw corrupt('skills-applicability.json is not a regular file');
    if (st.size > APPLICABILITY_SIDECAR_CAP_BYTES) throw corrupt('skills-applicability.json exceeds size cap');
    if (st.size !== expected.size) throw corrupt(`size ${st.size} does not match receipt size ${expected.size}`);
    buf = readFileSync(fd);
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }

  if (buf.length !== expected.size) {
    throw corrupt(`read bytes ${buf.length} do not match receipt size ${expected.size}`);
  }
  const actualSha = createHash('sha256').update(buf).digest('hex');
  if (actualSha !== expected.sha256.toLowerCase()) {
    throw corrupt('sha256 does not match receipt.catalog.applicability.sha256');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw corrupt('invalid JSON');
  }
  if (!isPlainObject(parsed) || parsed.schema_version !== APPLICABILITY_SCHEMA_VERSION || !isPlainObject(parsed.skills)) {
    throw corrupt('invalid sidecar schema');
  }
  if (typeof parsed.catalog_hash !== 'string' || parsed.catalog_hash !== expectedCatalogHash) {
    throw corrupt('sidecar catalog_hash does not match receipt.catalog.catalog_hash');
  }

  return {
    sidecar: parsed as unknown as ApplicabilitySidecar,
    sha256: actualSha,
    size: buf.length,
  };
}

// ---------------------------------------------------------------------------
// Opt-In Set Descriptor Evaluation
// ---------------------------------------------------------------------------

/**
 * Evaluate bundled opt-in set descriptors against pre-cleaned prompt text.
 * Applies each set's own anti_triggers FIRST (so buy/CSS/marketing emit 0 hints),
 * then requires a rescue-eligible (>=2 signals) or strong failure-mode match.
 */
export function matchOptInSetDescriptor(
  descriptor: OptInSetsDescriptor | null | undefined,
  cleanedText: string,
  opts: { installedSets?: ReadonlySet<string>; alreadyHinted?: ReadonlySet<string> } = {},
): OptInSetMatch | null {
  if (!descriptor || descriptor.schema_version !== 1 || !Array.isArray(descriptor.sets) || !cleanedText) {
    return null;
  }
  let best: OptInSetMatch | null = null;
  for (const entry of descriptor.sets) {
    if (!entry || typeof entry.set !== 'string' || !entry.set) continue;
    if (opts.installedSets?.has(entry.set)) continue;
    if (opts.alreadyHinted?.has(entry.set)) continue;
    const antiHits = matchAntiTriggers(entry.anti_triggers, cleanedText);
    if (antiHits.length > 0) {
      const allCommerce = antiHits.every(p => COMMERCE_CUE_RE.test(p));
      const hasArtifact = CREATION_ARTIFACT_RE.test(cleanedText);
      const fmProbe = matchBestFailureMode(entry.failure_modes, cleanedText);
      if (!(allCommerce && hasArtifact && fmProbe?.rescueEligible)) continue;
    }
    const fm = matchBestFailureMode(entry.failure_modes, cleanedText);
    if (!fm || !fm.rescueEligible) continue;
    if (!best || fm.score > best.failureMode.score) {
      best = {
        set: entry.set,
        description: entry.description,
        representative_skill: entry.representative_skill,
        failureMode: fm,
      };
    }
  }
  return best;
}

/** Manifest-only safe label for <mandatory_checks> (<=32 chars, ZERO user text echoed). */
export function manifestLabelForCheck(
  entry: SkillApplicabilityEntry,
  matchedFmId?: string,
): string {
  const raw = entry.check_profile?.label || matchedFmId || entry.failure_modes?.[0]?.id || 'mandatory-check';
  const cleaned = raw.replace(/[^A-Za-z0-9 _/.,:+-]/g, '').trim().slice(0, CHECK_PROFILE_LABEL_CHARS_MAX);
  return cleaned || 'mandatory-check';
}

export function mandatoryCheckLoadLine(
  harness: string | undefined,
  opts: { loadHint?: string; readRoot?: string; pathRouted?: boolean; hasPath?: boolean } = {},
): string {
  if (opts.loadHint) return opts.loadHint;
  const h = harness as Harness | undefined;
  if (h === 'openclaw') {
    if (opts.readRoot || !opts.hasPath) return 'Load: gskills_read({id}).';
    return 'Load: read(path); else gskills_read({id}). <this-skill-dir> = dirname(path).';
  }
  if (h === 'claude-code') {
    return opts.pathRouted && opts.hasPath
      ? 'Load each check SKILL.md at path with Read before finalizing. <this-skill-dir> = dirname(path).'
      : 'Load each check with the Skill tool (by id) before finalizing.';
  }
  if (h === 'hermes') {
    return opts.pathRouted && opts.hasPath
      ? 'Load each check SKILL.md at path with read_file before finalizing. <this-skill-dir> = dirname(path).'
      : 'Load each check with skill_view(name) before finalizing.';
  }
  if (h === 'gemini' || h === 'muse') {
    return 'Load each check SKILL.md at path with read_file before finalizing. <this-skill-dir> = dirname(path).';
  }
  return opts.hasPath
    ? 'Load each check SKILL.md at path before finalizing. <this-skill-dir> = dirname(path).'
    : 'Load each check by id before finalizing.';
}

export interface ApplicabilityEnvSlice {
  [key: string]: string | undefined;
  GSKILLS_APPLICABILITY_LAYER?: string;
  GBRAIN_APPLICABILITY_LAYER?: string;
}

/**
 * Extract ONLY the allowlisted non-secret applicability toggle env vars so
 * host processes can pass them to env:{} isolated workers without ever
 * forwarding ambient API keys or secrets.
 */
export function pickApplicabilityEnv(env?: NodeJS.ProcessEnv): ApplicabilityEnvSlice | undefined {
  if (!env) return undefined;
  const gskills = typeof env.GSKILLS_APPLICABILITY_LAYER === 'string' && env.GSKILLS_APPLICABILITY_LAYER.trim() !== ''
    ? env.GSKILLS_APPLICABILITY_LAYER.trim().slice(0, 32)
    : undefined;
  const gbrain = typeof env.GBRAIN_APPLICABILITY_LAYER === 'string' && env.GBRAIN_APPLICABILITY_LAYER.trim() !== ''
    ? env.GBRAIN_APPLICABILITY_LAYER.trim().slice(0, 32)
    : undefined;
  if (gskills === undefined && gbrain === undefined) return undefined;
  return {
    ...(gskills !== undefined ? { GSKILLS_APPLICABILITY_LAYER: gskills } : {}),
    ...(gbrain !== undefined ? { GBRAIN_APPLICABILITY_LAYER: gbrain } : {}),
  };
}

export const APPLICABILITY_TELEMETRY_LOG = { prefix: 'applicability', ext: '.jsonl' } as const;

export interface MandatoryCheckTelemetryEvent {
  event: 'mandatory_check_surfaced' | 'mandatory_check_read';
  skill_id: string;
  failure_mode_id?: string;
  gate_ids?: readonly string[];
  session_id?: string;
}

/**
 * Tier 2 strictly observational telemetry for mandatory-check surfacing & reads.
 * Never logs prompt text or file contents; never throws or blocks a turn.
 */
export async function recordMandatoryCheckTelemetry(
  stateRoot: string,
  harness: string,
  ev: MandatoryCheckTelemetryEvent,
  now: Date = new Date(),
): Promise<void> {
  try {
    const dir = logsDir(stateRoot);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const row = {
      ts: now.toISOString(),
      harness,
      event: ev.event,
      skill_id: ev.skill_id,
      ...(ev.failure_mode_id ? { failure_mode_id: ev.failure_mode_id } : {}),
      ...(ev.gate_ids?.length ? { gate_ids: [...ev.gate_ids] } : {}),
      ...(ev.session_id ? { session_id: ev.session_id } : {}),
    };
    await appendDailyLog(dir, APPLICABILITY_TELEMETRY_LOG, JSON.stringify(row) + '\n', now.getTime());
  } catch {
    // Strictly observational: never fail a turn or hook
  }
}

/**
 * Inspect whether skillId in a catalog is a verified trusted bundled mandatory_check skill.
 * Opens skills-applicability.json fd-pinned with O_NOFOLLOW against receipt.json and fails closed.
 */
export function lookupTrustedMandatoryCheck(
  stateRoot: string,
  catalog: string,
  skillId: string,
): { mandatory: boolean; gate_ids: string[] } {
  try {
    const receiptRaw = readFileSync(catalogFile(stateRoot, catalog, 'receipt.json'), 'utf8');
    const rec = JSON.parse(receiptRaw) as { catalog?: { catalog_hash?: string; applicability?: ApplicabilityReceipt } };
    const appMeta = rec?.catalog?.applicability;
    const catHash = rec?.catalog?.catalog_hash;
    if (!appMeta || typeof catHash !== 'string') return { mandatory: false, gate_ids: [] };
    const opened = openAndVerifyApplicabilitySidecar(
      catalogFile(stateRoot, catalog, APPLICABILITY_SIDECAR_FILE),
      appMeta,
      catHash,
      { catalog },
    );
    const entry = opened.sidecar.skills[skillId];
    if (!entry || entry.trusted_bundled !== true || entry.check_profile?.class !== 'mandatory_check') {
      return { mandatory: false, gate_ids: [] };
    }
    return { mandatory: true, gate_ids: entry.check_profile.gate_ids ? [...entry.check_profile.gate_ids] : [] };
  } catch {
    return { mandatory: false, gate_ids: [] };
  }
}

// ---------------------------------------------------------------------------
// Bounded Active-Task Continuity & Lifecycle Classifiers (Offline, Linear-Time)
// ---------------------------------------------------------------------------

/** Extract sanitized manifest-only guardrail summaries for active-task carry-forward (never user text). */
export function extractSkillGuardrails(entry: SkillApplicabilityEntry | null | undefined): string[] {
  if (!entry) return [];
  const raw: string[] = [];
  if (entry.guardrails?.length) {
    raw.push(...entry.guardrails);
  } else if (entry.failure_modes?.length) {
    for (const fm of entry.failure_modes) {
      if (fm.invariant) raw.push(fm.invariant);
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const g of raw) {
    if (out.length >= GUARDRAILS_MAX) break;
    const cleaned = String(g).replace(/[\u0000-\u001f\u007f-\u009f<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, GUARDRAIL_CHARS_MAX);
    if (!cleaned) continue;
    const low = cleaned.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    out.push(cleaned);
  }
  return out;
}

const LIFECYCLE_NEG_PREFIX_RE = /\b(?:do\s+not|don['’]?t|never|not|cannot|can['’]?t|must\s+not|should\s+not|shouldn['’]?t|avoid|without)\b[^.!?;:\n]{0,40}$/i;
const QUESTION_START_RE = /^(?:are|were|is|was|did|do|does|have|has|can|could|will|would|should|what|how|when|where|why)\b/i;

const CANCEL_INTENT_RE = /(?:^|[\s,.;:!(\[]+)(?:please\s+)?(?:cancel(?:\s+(?:it|that|this|the\s+(?:task|job|run|workflow|fetch|download|reader|sync|process)))?|abort(?:\s+(?:it|that|this|the\s+(?:task|job|run|workflow|process)))?|abandon(?:\s+(?:it|that|this|the\s+(?:task|job)))?|kill(?:\s+(?:it|that|this|the\s+(?:task|job|run|worker|process)))?|terminate(?:\s+(?:it|that|this|the\s+(?:task|job|run)))?|stop(?:\s+(?:it|that|this|now|immediately|running|fetching|downloading|reading|capturing|the\s+(?:task|job|run|reader|worker|workflow)))|drop\s+(?:that|this|it)|never\s*mind\s+(?:that|this|it))(?=$|[\s,.;:!\)\]])/gi;
const PAUSE_INTENT_RE = /(?:^|[\s,.;:!(\[]+)(?:please\s+)?(?:pause(?:\s+(?:it|that|this|for\s+now|the\s+(?:task|job|run|reader|workflow|fetch|download)))?|suspend(?:\s+(?:it|that|this|the\s+(?:task|job|run)))?|hold\s+off(?:\s+on\s+(?:it|that|this))?|put\s+(?:it|that|this|the\s+(?:task|job|run))\s+on\s+hold|wait\s+on\s+(?:that|this|it)|stop\s+for\s+now)(?=$|[\s,.;:!\)\]])/gi;
const RETRY_INTENT_RE = /(?:^|[\s,.;:!(\[]+)(?:please\s+)?(?:retry(?:\s+(?:it|that|this|now|after\b))?|try\s+(?:it\s+|that\s+)?again|re-?run\s+(?:it|that|this)|(?:resume|continue|pick\s+(?:back\s+)?up)\s+after\s+(?:the\s+|that\s+)?(?:transient\s+)?(?:error|timeout|failure|restart|crash|interruption))(?=$|[\s,.;:!\)\]])/gi;

function matchNonNegatedLifecycle(norm: string, re: RegExp): boolean {
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(norm)) !== null) {
    const before = norm.slice(Math.max(0, m.index - 56), m.index + 1);
    const tail = before.split(/[.!?;:\n]/).pop() ?? '';
    if (LIFECYCLE_NEG_PREFIX_RE.test(tail)) continue;
    return true;
  }
  return false;
}

/**
 * Negation-safe offline classifier for explicit active-task lifecycle intents.
 * Interrogative status questions (e.g. "did it stop?", "is it paused?") return null.
 */
export function classifyTaskLifecycleIntent(rawMessage: string): 'cancel' | 'pause' | 'retry' | null {
  if (!rawMessage) return null;
  const norm = rawMessage.normalize('NFKC').trim();
  if (!norm || norm.length > 400) return null;
  const isQuestion = norm.endsWith('?') && QUESTION_START_RE.test(norm);
  if (!isQuestion) {
    // Pause takes precedence on "stop for now" before generic "stop ...".
    if (matchNonNegatedLifecycle(norm, PAUSE_INTENT_RE)) return 'pause';
    if (matchNonNegatedLifecycle(norm, CANCEL_INTENT_RE)) return 'cancel';
  }
  if (matchNonNegatedLifecycle(norm, RETRY_INTENT_RE)) return 'retry';
  return null;
}

const STATUS_FOLLOWUP_RE = /(?:\b(?:are|were)\s+you\s+(?:still\s+)?(?:using|running|fetching|downloading|reading|capturing|working\s+on|processing)\b|\b(?:did|have)\s+you\s+(?:use|used|run|load|loaded|read|start|started|finish|finished)\s+(?:the\s+skill|it|that|this)\b|\b(?:is|was)\s+(?:it|that|this|the\s+(?:skill|task|job|run|reader))\s+(?:still\s+)?(?:running|active|working|fetching|downloading|reading|done|finished|paused|stopped)\b|\b(?:what(?:'s|\s+is)\s+(?:the\s+)?status|how(?:'s|\s+is)\s+(?:it|that|this)\s+going|any\s+(?:status|progress)\s+update|still\s+(?:running|using\s+the\s+skill|fetching|downloading|working))\b)/i;

/**
 * True when the turn asks a status/progress confirmation question about an active task.
 * A status question carries advisory/guardrail context ONLY and NEVER grants execution authority.
 */
export function isStatusFollowUpQuestion(rawMessage: string): boolean {
  if (!rawMessage) return false;
  const norm = rawMessage.normalize('NFKC').trim();
  if (!norm || norm.length > 320) return false;
  return STATUS_FOLLOWUP_RE.test(norm);
}

const ANAPHORIC_CUE_RE = /\b(?:it|that|this|the\s+skill|same\s+skill|same\s+one|same\s+task)\b/i;
const NEW_TOPIC_VERB_RE = /\b(?:write|draft|compose|create|build|design|implement|refactor|review|audit|compare|buy|purchase|shop|order|recommend|plan|schedule|summarize|translate|debug|fix|deploy|migrate|sync)\s+(?:a|an|the|my|our|some)\s+[a-z0-9][a-z0-9_-]{2,}/i;
const ANAPHORIC_ACTION_RE = /\b(?:fetch|download|capture|read|continue|keep\s+going|resume|finish|complete|check|status|progress|retry|try\s+again|use\s+the\s+skill|using\s+the\s+skill)\b/i;

/**
 * True when a short/medium follow-up message uses anaphoric pronouns ("it", "that", "the skill")
 * without introducing a standalone new-topic noun phrase (e.g. "write a unit test for ...", "draft an investor update").
 */
export function isContextualAnaphoricFollowUp(rawMessage: string): boolean {
  if (!rawMessage) return false;
  const norm = rawMessage.normalize('NFKC').trim();
  if (!norm || norm.length > 220) return false;
  if (NEW_TOPIC_VERB_RE.test(norm)) return false;
  return ANAPHORIC_CUE_RE.test(norm) && ANAPHORIC_ACTION_RE.test(norm);
}
