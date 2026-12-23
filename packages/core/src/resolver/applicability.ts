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
import { classifyTurnActWith, type TurnActResult } from './turn-act.js';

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

export type ApplicabilityVetoReason =
  | 'anti_trigger'
  | 'missing_failure_mode'
  | 'user_skip_checks'
  | 'commerce_intent'
  | 'domain_incoherent'
  | 'non_action_framing'
  | 'structural_weak_support';

export interface ApplicabilityVeto {
  id: string;
  catalog: string;
  reason: ApplicabilityVetoReason;
  matched?: string[];
  score?: number;
}

export interface SkillApplicabilityEvaluation {
  vetoed: boolean;
  vetoReason?: ApplicabilityVetoReason;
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
  /** True only when skill use/read has been confirmed (never true on unconfirmed pre-turn suggestions). */
  readConfirmed?: boolean;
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
  return replaceInlineWorkspacePaths(text, () => ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function replaceInlineWorkspacePaths(text: string, replace: (path: string) => string): string {
  return text
    // Strip URLs (http/https/file)
    .replace(/\b(?:https?|file):\/\/[^\s"'<>)`]+/gi, replace)
    // Strip Windows drive paths (C:\foo\bar)
    .replace(/(?:^|[\s(["'`])[A-Za-z]:\\[^\s"'<>)`]+/g, replace)
    // Strip home-relative, dot-relative, and Unix absolute paths (/foo/bar, ~/foo, ./foo, ../foo)
    .replace(/(?:^|[\s(["'`])(?:~\/|\.\.\/|\.\/|\/[A-Za-z0-9._-]+\/)[^\s"'<>)`]+/g, replace)
    // Strip multi-segment relative source paths ending in a file extension (e.g. src/app/chair-review.ts)
    .replace(/(?:^|[\s(["'`])[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.[A-Za-z0-9]{1,8}(?=[\s.,;:!?)\]"'`]|$)/g, replace);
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
    turn?: ScoredTurn;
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

  let antiHits = matchAntiTriggers(entry.anti_triggers, cleanedText);
  const turn: ScoredTurn | null = antiHits.length > 0 ? opts.turn ?? classifyTurnAct(cleanedText) : null;
  if (turn?.act === 'task' || turn?.act === 'mixed') {
    // Beside real work a price limit is a constraint, and an earlier purchase only names the subject.
    antiHits = antiHits.filter(p => !(turn.subjectOnly ? COMMERCE_CUE_RE : PRICE_LIMIT_TRIGGER_RE).test(p.trim()));
  }
  let mixedIntentPreserved = false;
  if (turn && antiHits.length > 0) {
    const allCommerce = antiHits.every(p => COMMERCE_CUE_RE.test(p));
    const hasArtifactCue = asksForWork(turn, cleanedText);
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
 * A purchase never earns a hint, and beside one only the work clauses are read.
 * Then each set's own anti_triggers apply (so CSS/marketing emit 0 hints), and a set needs a
 * rescue-eligible (>=2 signals) failure-mode match.
 */
export function matchOptInSetDescriptor(
  descriptor: OptInSetsDescriptor | null | undefined,
  message: string,
  opts: { installedSets?: ReadonlySet<string>; alreadyHinted?: ReadonlySet<string>; turn?: ScoredTurn } = {},
): OptInSetMatch | null {
  if (!descriptor || descriptor.schema_version !== 1 || !Array.isArray(descriptor.sets) || !message) {
    return null;
  }
  const turn: ScoredTurn = opts.turn ?? classifyTurnAct(message);
  const cleanedText = turn.act === 'mixed' && !turn.subjectOnly ? [turn.subject, turn.taskText].filter(Boolean).join(' ; ') : message;
  if (!cleanedText || isPurchaseOnly(turn, cleanedText)) return null;
  let best: OptInSetMatch | null = null;
  for (const entry of descriptor.sets) {
    if (!entry || typeof entry.set !== 'string' || !entry.set) continue;
    if (opts.installedSets?.has(entry.set)) continue;
    if (opts.alreadyHinted?.has(entry.set)) continue;
    const antiHits = matchAntiTriggers(entry.anti_triggers, cleanedText);
    if (antiHits.length > 0) {
      const allCommerce = antiHits.every(p => COMMERCE_CUE_RE.test(p));
      const hasArtifact = asksForWork(turn, cleanedText);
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
  GSKILLS_STRUCTURAL_DISAMBIGUATOR?: string;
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
  const structDisamb = typeof env.GSKILLS_STRUCTURAL_DISAMBIGUATOR === 'string' && env.GSKILLS_STRUCTURAL_DISAMBIGUATOR.trim() !== ''
    ? env.GSKILLS_STRUCTURAL_DISAMBIGUATOR.trim().slice(0, 32)
    : undefined;
  if (gskills === undefined && gbrain === undefined && structDisamb === undefined) return undefined;
  return {
    ...(gskills !== undefined ? { GSKILLS_APPLICABILITY_LAYER: gskills } : {}),
    ...(gbrain !== undefined ? { GBRAIN_APPLICABILITY_LAYER: gbrain } : {}),
    ...(structDisamb !== undefined ? { GSKILLS_STRUCTURAL_DISAMBIGUATOR: structDisamb } : {}),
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

export const TURN_CONSTRAINTS_MAX = 32;
export const TURN_CONSTRAINT_CHARS_MAX = 40;
export const TOPIC_HASHES_MAX = 24;
const CONSTRAINT_SCAN_CHARS_MAX = 65536;

const EXPLICIT_SNAKE_CONSTRAINT_RE = /\b((?:read|status|draft|local|inspect|summary|dry_run)_only|dry_run|(?:no|not|respect|require|only|never|keep|preserve|redact|bound)_[a-z][a-z0-9_]{1,34})\b/gi;
const MODE_CONSTRAINT_RULES: readonly { re: RegExp; tag: string }[] = [
  { re: /\b(?:read[-\s]*only|view[-\s]+only)\b/i, tag: 'read_only' },
  { re: /\bstatus[-\s]+only\b/i, tag: 'status_only' },
  { re: /\binspect(?:ion)?[-\s]+only\b/i, tag: 'inspect_only' },
  { re: /\bsummar(?:y|ize)[-\s]+only\b/i, tag: 'summary_only' },
  { re: /\bdry[-\s]*run(?:\s+only)?\b/i, tag: 'dry_run_only' },
  { re: /\b(?:local(?:ly)?[-\s]+only|keep\s+(?:it|this|that|everything)\s+local)\b/i, tag: 'local_only' },
  {
    re: /\b(?:drafts?[-\s]+only|(?:as|in)\s+a\s+draft\s+only|(?:keep|leave|save)\s+(?:it|this|that|everything)\s+as\s+a\s+draft(?:\s+only)?|just\s+a\s+draft|only\s+(?:a\s+)?draft(?:\s+(?:it|this|that))?(?=$|[,.;:!\)\]]|\s+(?:for\s+now|please|and|but|so|then|do|don['’]?t|never|no|without)\b))\b/i,
    tag: 'draft_only',
  },
];

interface ActionConstraintSpec {
  readonly tag: string;
  readonly verbRe: RegExp;
  readonly nounRe: RegExp;
  readonly liftRe: RegExp;
  readonly permVerbRe: RegExp;
  readonly passiveRe?: RegExp;
  readonly hyphenRe?: RegExp;
  readonly stateRe?: RegExp;
  readonly baseRe?: RegExp;
}

const ACTION_CONSTRAINT_SPECS: readonly ActionConstraintSpec[] = [
  {
    tag: 'no_purchase',
    verbRe: /^(?:buy(?:ing)?|purchas(?:e|ing)|order(?:ing)?|pay(?:ing)?|spend(?:ing)?|charg(?:e|ing)|book(?:ing)?|reserv(?:e|ing))\b/i,
    nounRe: /^(?:purchases?|purchasing|buying|orders?|ordering|payments?|paying|spending|charges?|charging|bookings?|reservations?)\b/i,
    liftRe: /\b(?:no[-\s_]?purchase|buy(?:ing)?|purchas(?:e|es|ing)|pay(?:ing|ments?)?|spend(?:ing)?|charg(?:e|ing)|book(?:ing)?|reserv(?:e|ing))\b/i,
    permVerbRe: /^(?:buy|purchase|pay\s+for|checkout|check\s+out|place\s+the\s+order|spend|book|reserve)\b/i,
    passiveRe: /^(?:bought|purchased|ordered|paid|charged|booked|reserved)\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-(?:purchase|buy)\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:buy|purchase)|without\s+(?:buying|purchasing))\b/i,
  },
  {
    tag: 'no_download',
    verbRe: /^download(?:ing)?\b/i,
    nounRe: /^(?:downloads?|downloading)\b/i,
    liftRe: /\b(?:no[-\s_]?download|download(?:s|ing)?)\b/i,
    permVerbRe: /^download\b/i,
    passiveRe: /^downloaded\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-download\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+download|without\s+downloading)\b/i,
  },
  {
    tag: 'no_send',
    verbRe: /^(?:send(?:ing)?(?:\s+out)?|email(?:ing)?(?:\s+out)?|mail(?:ing)?(?:\s+out)?|messag(?:e|ing)|dispatch(?:ing)?|transmit(?:ting)?|notif(?:y|ying)|repl(?:y|ying)|contact(?:ing)?)\b/i,
    nounRe: /^(?:sends?|sending|emails?(?!\s+(?:address(?:es)?|field|input|column|icon|button|header|footer|template|format|subject|body|client|server|provider|account|signature|block)\b)|emailing|mailings?|messages?|messaging|dispatches?|dispatching|transmissions?|transmitting|notifications?|notifying|replies|replying)\b/i,
    liftRe: /\b(?:no[-\s_]?send|send(?:s|ing)?|email(?:s|ing)?|mail(?:ing|s)?|messag(?:e|es|ing)|dispatch(?:es|ing)?|transmit(?:ting)?|transmissions?|notif(?:y|ying|ications?)|repl(?:y|ies|ying))\b/i,
    permVerbRe: /^(?:send(?:\s+out)?|email(?:\s+out)?|mail(?:\s+out)?|dispatch|transmit)\b/i,
    passiveRe: /^(?:sent(?:\s+out)?|emailed(?:\s+out)?|mailed(?:\s+out)?|dispatched|transmitted|messaged|notified|contacted)\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-(?:send|email)\b/i,
    stateRe: /\b(?:(?:leave|keep)\s+(?:it|this|that|everything|the\s+[a-z0-9_-]{1,24})\s+unsent|nothing\s+(?:gets?\s+|is\s+)?sent|nothing\s+goes\s+out|unsent\s+only|send\s+nothing)\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:send|email)|without\s+(?:sending|emailing))\b/i,
  },
  {
    tag: 'no_delete',
    verbRe: /^(?:delet(?:e|ing)|remov(?:e|ing)|eras(?:e|ing)|wip(?:e|ing)|purg(?:e|ing)|destroy(?:ing)?)\b/i,
    nounRe: /^(?:delet(?:e|es|ion|ions|ing)|remov(?:al|als|ing)|eras(?:ure|ing)|wip(?:e|es|ing)|purg(?:e|es|ing)|destruction|destroying)\b/i,
    liftRe: /\b(?:no[-\s_]?delete|delet(?:e|es|ion|ions|ing)|remov(?:e|al|als|ing)|eras(?:e|ure|ing)|wip(?:e|es|ing)|purg(?:e|es|ing)|destroy(?:ing)?|destruction)\b/i,
    permVerbRe: /^(?:delete|remove|erase|wipe|purge|destroy)\b/i,
    passiveRe: /^(?:deleted|removed|erased|wiped|purged|destroyed)\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-delete\b/i,
    stateRe: /\bnothing\s+(?:gets?\s+|is\s+)?(?:deleted|removed|erased|wiped)\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+delete|without\s+deleting)\b/i,
  },
  {
    tag: 'no_publish',
    verbRe: /^(?:publish(?:ing)?|post(?:ing)?|releas(?:e|ing)|broadcast(?:ing)?)\b/i,
    nounRe: /^(?:publish(?:ing|es)?|publications?|posts?|posting|releases?|releasing|broadcasts?|broadcasting)\b/i,
    liftRe: /\b(?:no[-\s_]?publish|publish(?:es|ing)?|publications?|post(?:s|ing)?|releas(?:e|es|ing)|broadcast(?:s|ing)?)\b/i,
    permVerbRe: /^(?:publish|release|broadcast|post\s+(?:it|this|that|the\s+(?:draft|article|blog|post|update|announcement|release)))\b/i,
    passiveRe: /^(?:published|posted|released|broadcast(?:ed)?)\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-publish\b/i,
    stateRe: /\b(?:(?:leave|keep)\s+(?:it|this|that|everything|the\s+[a-z0-9_-]{1,24})\s+unpublished|nothing\s+(?:gets?\s+|is\s+)?published)\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+publish|without\s+publishing)\b/i,
  },
  {
    tag: 'no_deploy',
    verbRe: /^(?:deploy(?:ing)?|ship(?:ping)?|roll(?:ing)?\s+out)\b/i,
    nounRe: /^(?:deploys?|deploying|deployments?|shipping|rollouts?|rolling\s+out)\b/i,
    liftRe: /\b(?:no[-\s_]?deploy|deploy(?:s|ing|ments?)?|ship(?:ping)?|roll(?:ing)?\s*out|rollouts?)\b/i,
    permVerbRe: /^(?:deploy|ship|roll\s+out)\b/i,
    passiveRe: /^(?:deployed|shipped|rolled\s+out)\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-deploy\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+deploy|without\s+deploying)\b/i,
  },
  {
    tag: 'no_merge',
    verbRe: /^merg(?:e|ing)\b/i,
    nounRe: /^(?:merges?|merging)\b/i,
    liftRe: /\b(?:no[-\s_]?merge|merg(?:e|es|ing))\b/i,
    permVerbRe: /^merge\b/i,
    passiveRe: /^merged\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-merge\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+merge|without\s+merging)\b/i,
  },
  {
    tag: 'no_overwrite',
    verbRe: /^(?:overwrit(?:e|ing)|clobber(?:ing)?|replac(?:e|ing))\b/i,
    nounRe: /^(?:overwrites?|overwriting|clobbering|replacements?|replacing)\b/i,
    liftRe: /\b(?:no[-\s_]?overwrite|overwrit(?:e|es|ing)|clobber(?:ing)?|replac(?:e|ing|ements?))\b/i,
    permVerbRe: /^(?:overwrite|clobber|replace)\b/i,
    passiveRe: /^(?:overwritten|clobbered|replaced)\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-overwrite\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+overwrite|without\s+overwriting)\b/i,
  },
  {
    tag: 'no_execute',
    verbRe: /^(?:execut(?:e|ing)|run(?:ning)?)\b/i,
    nounRe: /^(?:execution|executing|running)\b/i,
    liftRe: /\b(?:no[-\s_]?execute|execut(?:e|ing|ion)|run(?:ning)?)\b/i,
    permVerbRe: /^(?:execute|run)\b/i,
    passiveRe: /^executed\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-execute\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+execute|without\s+executing)\b/i,
  },
  {
    tag: 'no_checkout',
    verbRe: /^check(?:ing)?\s*out\b/i,
    nounRe: /^(?:checkouts?|checking\s+out)\b/i,
    liftRe: /\b(?:no[-\s_]?checkout|check(?:ing)?\s*out|checkouts?)\b/i,
    permVerbRe: /^check\s*out\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-checkout\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+checkout)\b/i,
  },
  {
    tag: 'no_form_submit',
    verbRe: /^submit(?:ting)?\b/i,
    nounRe: /^(?:form\s+submits?|submitting|submissions?)\b/i,
    liftRe: /\b(?:no[-\s_]?form[-\s_]?submit|submit(?:s|ting)?|submissions?)\b/i,
    permVerbRe: /^submit\b/i,
    passiveRe: /^submitted\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-(?:form-)?submit\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+submit|without\s+submitting)\b/i,
  },
  {
    tag: 'no_push',
    verbRe: /^(?:force[-\s]+)?push(?:ing)?\b/i,
    nounRe: /^(?:force[-\s]+)?push(?:es|ing)?\b/i,
    liftRe: /\b(?:no[-\s_]?(?:force[-\s_]?)?push|(?:force[-\s]+)?push(?:es|ing)?)\b/i,
    permVerbRe: /^(?:force[-\s]+)?push\b/i,
    passiveRe: /^(?:force[-\s]+)?pushed\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-push\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:push|force\s+push)|without\s+pushing)\b/i,
  },
  {
    tag: 'no_edit',
    verbRe: /^(?:edit(?:ing)?|modif(?:y|ying)|alter(?:ing)?|chang(?:e|ing)|mutat(?:e|ing)|patch(?:ing)?|rewrit(?:e|ing)|updat(?:e|ing)|touch(?:ing)?)\b/i,
    nounRe: /^(?:edits?|editing|modifications?|modifying|alterations?|altering|changes?|changing|mutations?|mutating|patches?|patching|rewrites?|rewriting|updates?|updating)\b/i,
    liftRe: /\b(?:no[-\s_]?edit|edit(?:s|ing)?|modif(?:y|ying|ications?)|alter(?:ing|ations?)?|chang(?:e|es|ing)|mutat(?:e|ing|ions?)|patch(?:es|ing)?|rewrit(?:e|es|ing)|updat(?:e|es|ing))\b/i,
    permVerbRe: /^(?:edit|modify|alter|change|mutate|patch|rewrite|update)\b/i,
    passiveRe: /^(?:edited|modified|altered|changed|mutated|patched|rewritten|updated)\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-edit\b/i,
    stateRe: /\bnothing\s+(?:gets?\s+|is\s+)?(?:edited|modified|changed)\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:edit|modify)|without\s+(?:editing|modifying))\b/i,
  },
  {
    tag: 'no_write',
    verbRe: /^(?:writ(?:e|ing)|sav(?:e|ing)|persist(?:ing)?)\b/i,
    nounRe: /^(?:writes?|writing|saves?|saving|persisting)\b/i,
    liftRe: /\b(?:no[-\s_]?write|writ(?:e|es|ing)|sav(?:e|es|ing)|persist(?:ing)?)\b/i,
    permVerbRe: /^(?:write|save|persist)\b/i,
    passiveRe: /^(?:written|saved|persisted)\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-write\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+write|without\s+writing)\b/i,
  },
  {
    tag: 'no_export',
    verbRe: /^(?:export(?:ing)?|exfiltrat(?:e|ing))\b/i,
    nounRe: /^(?:exports?(?!\s+(?:folder|dir|directory|path|button|icon|flag|column)\b)|exporting|exfiltration|exfiltrating)\b/i,
    liftRe: /\b(?:no[-\s_]?export|export(?:s|ing)?|exfiltrat(?:e|ing|ion))\b/i,
    permVerbRe: /^(?:export|exfiltrate)\b/i,
    passiveRe: /^(?:exported|exfiltrated)\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-export\b/i,
    stateRe: /\bnothing\s+(?:gets?\s+|is\s+)?exported\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+export|without\s+exporting)\b/i,
  },
  {
    tag: 'no_upload',
    verbRe: /^upload(?:ing)?\b/i,
    nounRe: /^(?:uploads?|uploading)\b/i,
    liftRe: /\b(?:no[-\s_]?upload|upload(?:s|ing)?)\b/i,
    permVerbRe: /^upload\b/i,
    passiveRe: /^uploaded\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-upload\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+upload|without\s+uploading)\b/i,
  },
  {
    tag: 'no_share',
    verbRe: /^(?:shar(?:e|ing)|forward(?:ing)?|expos(?:e|ing))\b/i,
    nounRe: /^(?:shar(?:e|es|ing)|forward(?:s|ing)?|expos(?:ure|ing))\b/i,
    liftRe: /\b(?:no[-\s_]?share|shar(?:e|es|ing)|forward(?:s|ing)?|expos(?:e|ing|ure))\b/i,
    permVerbRe: /^(?:share|forward)\b/i,
    passiveRe: /^(?:shared|forwarded|exposed)\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-share\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+share|without\s+sharing)\b/i,
  },
  {
    tag: 'no_commit',
    verbRe: /^commit(?:ting)?\b/i,
    nounRe: /^(?:commits?|committing)\b/i,
    liftRe: /\b(?:no[-\s_]?commit|commit(?:s|ting)?)\b/i,
    permVerbRe: /^commit\b/i,
    passiveRe: /^committed\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-commit\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+commit|without\s+committing)\b/i,
  },
  {
    tag: 'no_approval_signoff',
    verbRe: /^(?:approv(?:e|ing)|sign(?:ing)?[-\s]?off)\b/i,
    nounRe: /^(?:approvals?|approving|sign[-\s]?offs?|signing[-\s]?off)\b/i,
    liftRe: /\b(?:no[-\s_]?approval(?:[-\s_]?sign[-\s_]?off)?|approv(?:e|ing|als?)|sign(?:ing)?[-\s]?offs?)\b/i,
    permVerbRe: /^(?:approve|sign[-\s]?off)\b/i,
    passiveRe: /^(?:approved|signed[-\s]?off)\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-(?:approve|sign[-\s]?off)\b/i,
    baseRe: /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:approve|sign[-\s]?off)|without\s+(?:approving|signing[-\s]?off))\b/i,
  },
  {
    tag: 'no_signature',
    verbRe: /^(?:sign(?:ing)?(?!\s+(?:off|in|up)\b)|countersign(?:ing)?)\b/i,
    nounRe: /^(?:signatures?(?!\s+block\b)|signing(?!\s+(?:off|in|up)\b)|countersigning)\b/i,
    liftRe: /\b(?:no[-\s_]?signature|sign(?:ing|atures?)?(?!\s+(?:off|in|up)\b)|countersign(?:ing)?)\b/i,
    permVerbRe: /^(?:sign(?!\s+(?:off|in|up)\b)|countersign)\b/i,
    passiveRe: /^(?:signed(?!\s+(?:off|in|up)\b)|countersigned)\b/i,
    hyphenRe: /\b(?:no|do[-\s]?not)-sign\b/i,
  },
];

const RESPECT_ROBOTS_RE = /\brespect\s+robots(?:\.txt)?\b/i;
const CONSTRAINT_TAG_VALID_RE = /^[a-z][a-z0-9_]{1,39}$/;

// Length-preserving normalization so UTF-16 mask offsets stay exact across smart quotes and backticks.
function normalizeProhibChars(s: string): string {
  return s
    .replace(/[’‘`]/g, "'")
    .replace(/(\b(?:not|don't|dont|never|avoid|without|no|before))[ \t]*\r?\n(?=[ \t]*[a-z])/gi, (m, lead: string) => lead + ' '.repeat(m.length - lead.length));
}

const VERB_PROHIB_LEAD_RE = /\b(?:do\s+not|don't|dont|never|must\s+not|mustn't|should\s+not|shouldn't|shall\s+not|cannot|can't|may\s+not|will\s+not|won't|not\s+to|no\s+one\s+(?:should|may|must|can)|nobody\s+(?:should|may|must|can)|(?:and|but)\s+not)\b/gi;
const GERUND_PROHIB_LEAD_RE = /\b(?:without|avoid(?:ing)?|skip(?:ping)?|refrain(?:ing)?\s+from|hold\s+off(?:\s+on)?|stop\s+(?:before|short\s+of|without)|(?:ask(?:\s+(?:me|us|first))?|check\s+with\s+(?:me|us)|confirm(?:\s+with\s+(?:me|us))?|wait(?:\s+for\s+(?:my|our)\s+(?:approval|ok|okay|confirmation|permission|sign[-\s]?off))?)\s+before(?:\s+(?:you|we))?|not(?=\s+[a-z]{3,}ing\b))\b/gi;
const ONLY_AFTER_APPROVAL_RE = /\bonly\s+([a-z]{3,16})\s+(?:after|once|when|if)\s+(?:i|we|legal|someone|you\s+get)\s+(?:approve|approved|sign[-\s]?off|signed[-\s]?off|say|confirm|give)\b/gi;
const WANT_NOT_PROHIB_RE = /\b(?:do\s+not|don't|dont)\s+want\s+(?:(?:you|anyone|anybody)\s+to\s+|(?:it|this|that|anything|the\s+[a-z0-9_-]{1,20})\s+(?:to\s+be\s+)?)([^.!?;:\n]{1,100})/gi;
const PASSIVE_PROHIB_RE = /\b(?:(?:must\s+not|mustn't|should\s+not|shouldn't|shall\s+not|cannot|can't|may\s+not|never|not)\s+be|nothing\s+(?:should|must|can|may)\s+be)\s+([^.!?;:\n]{1,100})/gi;
const NO_PROHIB_LEAD_RE = /(?:^|[^a-z0-9_])no\b/gi;
const EXISTENTIAL_NO_PREFIX_RE = /(?:\b(?:(?<!(?:make\s+sure|ensure|want)\s+)there\s+(?:was|were)|found|finds|sees?|saw|showed|shows?|contains?|returned?)\s+)$/i;
const PROHIB_INVERT_GUARD_RE = /^\s*(?:forget|fail|hesitate|neglect)\s+to\b/i;
const RHETORICAL_PROHIB_Q_RE = /(?:\bwhy\s+(?:do\s+not|don't|dont)\s+(?:you|we)\b|\b(?:can't|cannot|couldn't|wouldn't|shouldn't)\s+(?:we|i|you)\b|\b(?:do\s+not|don't|dont)\s+(?:you|we)\s+(?:want|need|think|prefer|plan|have)\b)/i;
const PROHIB_HELPER_PREFIX_RE = /^(?:(?:,?(?:\s*(?:under\s+any\s+circumstances|repeat\s+not|for\s+any\s+reason))\s*,?|(?:actually|really|ever|yet|still|even|just|silently|accidentally|automatically|auto|externally|publicly|directly|immediately|prematurely|please|you\s+dare|you(?!\s+(?:want|need|think|prefer|plan|have)\b)|hit|try\s+to|attempt\s+to|go\s+ahead\s+and|start|let\s+(?:it|this|that|them|anyone|anybody|the\s+[a-z0-9_-]{1,20})|allow\s+(?:it|this|that|them|anyone|anybody|the\s+[a-z0-9_-]{1,20})\s+to))[\s-]+){0,4}/i;
const PROHIB_CLAUSE_BREAK_RE = /[.!?;:\n]|,\s*(?:but|however|just|only|instead|please|except)\b|\b(?:but|however|instead|except)\b/i;
const VERB_COORD_SEP_RE = /(?:,\s*(?:or|nor)\s+|\s+(?:or|nor)\s+|\s*\/\s*|,\s+|\s+and\s+)/gi;
const NO_MODIFIER_SKIP = new Set([
  'to', 'for', 'of', 'in', 'on', 'at', 'with', 'from', 'that', 'which', 'who', 'is', 'are', 'was',
  'were', 'be', 'been', 'have', 'has', 'had', 'longer', 'problem', 'worries', 'way', 'idea',
  'clue', 'wonder', 'matter', 'doubt', 'one', 'body', 'need', 'rush', 'hurry', 'thanks', 'thank',
  'and', 'or', 'nor', 'but', 'if', 'when', 'while', 'because', 'so', 'then',
]);
const NO_MOD_TOKEN_RE = /^([a-z][a-z0-9-]{0,20})\s+/i;
const NO_COORD_SCAN_RE = /(?:,\s*(?:or|nor|and)\s+|\s+(?:or|nor)\s+|\s*\/\s*|,\s+)/gi;

// --- Strict fail-closed whole-message allowlist lift grammar ---
// A message lifts limits ONLY if it is a single unquoted non-interrogative line in which
// EVERY clause is either an exact closed-form lift template or a recognized limit/retention clause.
// Any unrecognized clause, newline (pasted draft/email), quote, condition, date, or arbitrary object
// rejects ALL lifts for the entire message so unknown wording always fails closed.
const LIFT_MSG_DISQUALIFY_RE = /[\r\n?"“”«»]|\b(?:except|other\s+than|apart\s+from|besides|excluding|says|said|wrote|reads|stated|claims|claimed|quoting|quoted)\b/i;
const LIFT_DOC_EDIT_NOUN_RE = /\b(?:column|columns|field|fields|row|rows|cell|cells|table|section|sections|paragraph|header|footer|block|blocks|flag|flags|fee|fees|note|notes|letter|memo|spreadsheet|document|doc|list|model|models|bank|signature\s+block)\b/i;

const LIFT_LEAD_PREFIX = String.raw`(?:(?:ok(?:ay)?|alright|all\s+right|actually|now|fine|sure|yes|please)[,\s]+)*`;
const LIFT_TAIL_SUFFIX = String.raw`(?:\s+(?:now|please|for\s+now|for\s+this(?:\s+task)?|on\s+this(?:\s+task)?))*`;
const LIFT_STRICT_VERB = String.raw`(?:lift|drop|remove|clear|waive|rescind|relax|revoke|cancel|turn\s+off|take\s+off)`;
const LIFT_STRICT_NOUN = String.raw`(?:limit|constraint|restriction|guardrail)`;
const LIFT_STRICT_NOUNS = String.raw`(?:limits|constraints|restrictions|guardrails)`;
const LIFT_NON_DB_NOUNS = String.raw`(?:limits|restrictions|guardrails)`;
const LIFT_MODE_GROUP = String.raw`(read[-\s]*only|view[-\s]+only|drafts?[-\s]+only|status[-\s]+only|inspect(?:ion)?[-\s]+only|summar(?:y|ize)[-\s]+only|dry[-\s]*run(?:\s+only)?|local(?:ly)?[-\s]+only)`;
const LIFT_PERM_VERB_GROUP = String.raw`(?:send(?:\s+out)?|email(?:\s+out)?|mail(?:\s+out)?|dispatch|transmit|export|exfiltrate|publish|release|broadcast|edit|modify|alter|change|patch|rewrite|update|write|save|delete|remove|erase|wipe|purge|destroy|share|forward|download|upload|buy|purchase|checkout|check\s+out|deploy|ship|roll\s+out|merge|overwrite|clobber|replace|execute|run|submit|(?:force[-\s]+)?push|commit|approve|sign[-\s]?off|sign|countersign)`;

const LIFT_MODE_NO_LONGER_RE = new RegExp(
  '^' + LIFT_LEAD_PREFIX + String.raw`(?:(?:we(?:'re|\s+are)|i(?:'m|\s+am)|this\s+is|it(?:'s|\s+is))\s+)?(?:no\s+longer|out\s+of|done\s+with)\s+(?:in\s+)?` + LIFT_MODE_GROUP + String.raw`(?:\s+mode)?` + LIFT_TAIL_SUFFIX + '$',
  'i',
);
const LIFT_MODE_NOT_ANYMORE_RE = new RegExp(
  '^' + LIFT_LEAD_PREFIX + String.raw`(?:(?:we(?:'re|\s+are)|i(?:'m|\s+am)|this\s+is|it(?:'s|\s+is))\s+)?not\s+(?:in\s+)?` + LIFT_MODE_GROUP + String.raw`(?:\s+mode)?\s+(?:anymore|any\s+more)` + LIFT_TAIL_SUFFIX + '$',
  'i',
);
const LIFT_MODE_EXIT_RE = new RegExp(
  '^' + LIFT_LEAD_PREFIX + String.raw`(?:(?:exit|leave|turn\s+off|switch\s+off|disable|end)\s+(?:the\s+)?|(?:take|get|move)\s+(?:us|me|this|it)\s+out\s+of\s+)` + LIFT_MODE_GROUP + String.raw`(?:\s+mode)?` + LIFT_TAIL_SUFFIX + '$',
  'i',
);
// Excludes bare "drop all constraints" (common SQL command) while keeping "lift/remove/clear all constraints" and "drop all limits".
const LIFT_ALL_WHOLE_RE = new RegExp(
  '^' + LIFT_LEAD_PREFIX + '(?:'
  + String.raw`(?:lift|remove|clear|waive|rescind|relax|revoke)\s+(?:all(?:\s+of)?\s+(?:(?:the|my|our|those|these|previous|prior|earlier|session|active)\s+)?` + LIFT_STRICT_NOUNS
  + String.raw`|(?:the|my|our|those|these|previous|prior|earlier|session|active)\s+` + LIFT_STRICT_NOUNS + ')'
  + String.raw`|drop\s+(?:all(?:\s+of)?\s+(?:(?:the|my|our|those|these|previous|prior|earlier|session|active)\s+)?` + LIFT_NON_DB_NOUNS
  + String.raw`|(?:the|my|our|those|these|previous|prior|earlier|session|active)\s+` + LIFT_NON_DB_NOUNS + ')'
  + String.raw`|no\s+more\s+` + LIFT_STRICT_NOUNS
  + String.raw`|(?:all\s+)?(?:(?:the|my|our|those|these|previous|prior|earlier|session|active)\s+)?` + LIFT_STRICT_NOUNS + String.raw`\s+(?:are\s+)?(?:now\s+)?(?:lifted|removed|dropped|cleared|off|waived|rescinded)`
  + ')' + LIFT_TAIL_SUFFIX + '$',
  'i',
);
const LIFT_TARGET_BEFORE_WHOLE_RE = new RegExp(
  '^' + LIFT_LEAD_PREFIX + LIFT_STRICT_VERB + String.raw`\s+(?:the\s+|my\s+|our\s+|that\s+|this\s+)?([a-z0-9_ -]{2,36})\s+` + LIFT_STRICT_NOUN + LIFT_TAIL_SUFFIX + '$',
  'i',
);
const LIFT_TARGET_AFTER_WHOLE_RE = new RegExp(
  '^' + LIFT_LEAD_PREFIX + LIFT_STRICT_VERB + String.raw`\s+(?:the\s+|my\s+|our\s+|that\s+|this\s+)?` + LIFT_STRICT_NOUN + String.raw`\s+(?:on|against|for)\s+([a-z0-9_ -]{2,36})` + LIFT_TAIL_SUFFIX + '$',
  'i',
);
const LIFT_TARGET_PASSIVE_WHOLE_RE = new RegExp(
  '^' + LIFT_LEAD_PREFIX + String.raw`(?:the\s+|my\s+|our\s+|that\s+|this\s+)?([a-z0-9_ -]{2,36})\s+` + LIFT_STRICT_NOUN + String.raw`\s+(?:is|are)\s+(?:now\s+)?(?:lifted|removed|dropped|cleared|off|waived|rescinded)` + LIFT_TAIL_SUFFIX + '$',
  'i',
);
// Strictly closed ending: only bare verb(s) + optional pronoun (it/this/that/them) + optional now/please.
// Dates, conditions, recipients ("to me"), or content objects ("the second paragraph") fail closed automatically.
const LIFT_PERM_WHOLE_RE = new RegExp(
  '^' + LIFT_LEAD_PREFIX
  + String.raw`(?:you\s+(?:can|may|are\s+(?:allowed|permitted|cleared)\s+to|have\s+(?:my|our)\s+permission\s+to)|you're\s+(?:allowed|permitted|cleared)\s+to|(?:it's|it\s+is)\s+(?:ok|okay|fine|safe|alright|all\s+right)\s+to|ok(?:ay)?\s+to|i\s+(?:allow|permit|authorize)\s+(?:you\s+to\s+)?)\s+(?:actually\s+|now\s+|go\s+ahead\s+and\s+)?(`
  + LIFT_PERM_VERB_GROUP + String.raw`(?:\s+(?:and|or)\s+` + LIFT_PERM_VERB_GROUP + String.raw`)?)(?:\s+(?:it|this|that|them))?(?:\s+(?:now|please))*$`,
  'i',
);

// Allowed non-lift companion clauses in a multi-clause lift message:
// (a) explicit keep/stays/action-needs-approval naming a recognized canonical constraint tag, OR
// (b) a strictly closed-form limit-setting clause ("don't publish anything", "no sends", "keep it read-only").
// Unrecognized targets ("that requires my approval", "legal needs approval", "not without my approval") reject the lift.
const LIFT_KEEP_GERUND_GROUP = String.raw`(?:sending|emailing|mailing|exporting|publishing|deleting|editing|modifying|writing|saving|sharing|forwarding|uploading|downloading|buying|purchasing|deploying|shipping|merging|overwriting|executing|submitting|pushing|committing)`;
const GERUND_NEEDS_APPROVAL_RE = new RegExp(
  String.raw`\b(` + LIFT_KEEP_GERUND_GROUP + String.raw`)\s+(?:still\s+)?(?:needs?|requires?)\s+(?:my\s+|our\s+|explicit\s+)?(?:approval|permission|ok|okay|confirmation|sign[-\s]?off)\b`,
  'gi',
);
const LIFT_COMPANION_KEEP_RE = new RegExp(
  String.raw`^(?:(?:please|just|still)\s+)*(?:(?:keep|preserve|maintain|retain)\s+(?:the\s+|my\s+|our\s+|that\s+)?(?:([a-z0-9_ -]{2,28})\s+` + LIFT_STRICT_NOUN
  + String.raw`|(?:limit|constraint|restriction|guardrail|one)\s+(?:on|against|for)\s+([a-z0-9_ -]{2,28}))|(?:the\s+|my\s+|our\s+|that\s+)?([a-z0-9_ -]{2,28})\s+` + LIFT_STRICT_NOUN
  + String.raw`\s+(?:stays|remains|still\s+applies)|(` + LIFT_KEEP_GERUND_GROUP + String.raw`)\s+(?:still\s+)?(?:needs?|requires?)\s+(?:my\s+|our\s+|explicit\s+)?(?:approval|permission|ok|okay|confirmation|sign[-\s]?off))$`,
  'i',
);
const LIFT_COMPANION_LIMIT_RE = new RegExp(
  String.raw`^(?:(?:please|just)\s+)*(?:(?:do\s+not|don't|dont|never)\s+(` + LIFT_PERM_VERB_GROUP
  + String.raw`(?:\s+(?:and|or)\s+` + LIFT_PERM_VERB_GROUP
  + String.raw`)?)(?:\s+(?:it|this|that|them|anything))?|no\s+(?:sends?|emails?|exports?|publishing|deletes?|deletions?|edits?|writes?|shares?|sharing|uploads?|downloads?|purchases?|deploys?|merges?|overwrites?|push(?:es)?|commits?)|(?:(?:keep|leave)\s+(?:it|this|that)\s+)?` + LIFT_MODE_GROUP
  + String.raw`(?:\s+mode)?)(?:\s+(?:now|yet|please|for\s+now))*$`,
  'i',
);

export interface TurnConstraintLifts {
  liftAll: boolean;
  liftedTags: string[];
}

function matchActionVerb(slice: string): string | null {
  for (const spec of ACTION_CONSTRAINT_SPECS) {
    if (spec.verbRe.test(slice)) return spec.tag;
  }
  return null;
}

function matchStrictPermVerb(slice: string): string | null {
  for (const spec of ACTION_CONSTRAINT_SPECS) {
    if (spec.permVerbRe.test(slice)) return spec.tag;
  }
  return null;
}

function matchActionPassive(slice: string): string | null {
  for (const spec of ACTION_CONSTRAINT_SPECS) {
    if (spec.passiveRe && spec.passiveRe.test(slice)) return spec.tag;
  }
  return null;
}

function matchActionNounWithModifiers(slice: string): { tag: string; consumed: number } | null {
  let pos = 0;
  for (let mods = 0; mods <= 3; mods++) {
    const rest = slice.slice(pos);
    for (const spec of ACTION_CONSTRAINT_SPECS) {
      const m = spec.nounRe.exec(rest);
      if (m) return { tag: spec.tag, consumed: pos + m[0].length };
    }
    if (mods === 3) break;
    const tokM = NO_MOD_TOKEN_RE.exec(rest);
    if (!tokM) break;
    const tokLow = tokM[1]!.toLowerCase();
    if (NO_MODIFIER_SKIP.has(tokLow) && !(mods > 0 && (tokLow === 'or' || tokLow === 'and'))) break;
    pos += tokM[0].length;
  }
  return null;
}

function extractTagsFromLiftTarget(target: string): string[] {
  if (!target || LIFT_DOC_EDIT_NOUN_RE.test(target)) return [];
  const trimmed = target.trim();
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 4) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (tag: string) => {
    const low = tag.toLowerCase();
    if (!CONSTRAINT_TAG_VALID_RE.test(low) || seen.has(low)) return;
    seen.add(low);
    out.push(low);
  };
  // Strictly allowlist every segment (split by and/or): reject stray scope/recipient/time words
  // such as "sending to me" or "exporting on Friday".
  const segments = trimmed.split(/\s+(?:and|or)\s+/i).map(s => s.trim()).filter(Boolean);
  if (segments.length === 0) return [];
  for (const seg of segments) {
    let matchedSeg = false;
    EXPLICIT_SNAKE_CONSTRAINT_RE.lastIndex = 0;
    const sm = EXPLICIT_SNAKE_CONSTRAINT_RE.exec(seg);
    if (sm && sm[0].length === seg.length && sm[1]) {
      add(sm[1]);
      matchedSeg = true;
    }
    if (!matchedSeg) {
      for (const rule of MODE_CONSTRAINT_RULES) {
        const rm = rule.re.exec(seg);
        if (rm && rm[0].length === seg.length) {
          add(rule.tag);
          matchedSeg = true;
          break;
        }
      }
    }
    if (!matchedSeg) {
      for (const spec of ACTION_CONSTRAINT_SPECS) {
        const am = spec.liftRe.exec(seg);
        if (am && am[0].length === seg.length) {
          add(spec.tag);
          matchedSeg = true;
          break;
        }
      }
    }
    if (!matchedSeg && RESPECT_ROBOTS_RE.test(seg) && RESPECT_ROBOTS_RE.exec(seg)?.[0].length === seg.length) {
      add('respect_robots');
      matchedSeg = true;
    }
    if (!matchedSeg) return [];
  }
  return out;
}

function extractTagsFromStrictPermVerbs(verbSpan: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const parts = verbSpan.trim().split(/\s+(?:and|or)\s+/i);
  for (const part of parts) {
    const tag = matchStrictPermVerb(part.trim());
    if (tag && !seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

interface InternalLiftScan {
  liftAll: boolean;
  liftedTags: string[];
  keptTags: string[];
  maskRanges: Array<[number, number]>;
  nounMaskRanges: Array<[number, number]>;
}

function isBenignLiftEdgeChar(code: number): boolean {
  // Strip ONLY whitespace and benign sentence punctuation (.,;!) at clause edges;
  // preserve non-Latin scripts, quotes, '>', emojis/symbols ('❌'), and dashes so unknown content fails closed.
  return code === 32 || code === 9 || code === 10 || code === 13 // whitespace
    || code === 46 || code === 44 || code === 59 || code === 33; // . , ; !
}

function cleanClauseForLift(raw: string): string {
  let lo = 0;
  let hi = raw.length;
  while (lo < hi && isBenignLiftEdgeChar(raw.charCodeAt(lo))) lo++;
  while (hi > lo && isBenignLiftEdgeChar(raw.charCodeAt(hi - 1))) hi--;
  if (lo >= hi) return '';
  return raw.slice(lo, hi).replace(/\s+/g, ' ').trim();
}

function scanTurnConstraintLifts(rawMessage: string): InternalLiftScan {
  const empty: InternalLiftScan = { liftAll: false, liftedTags: [], keptTags: [], maskRanges: [], nounMaskRanges: [] };
  if (!rawMessage || typeof rawMessage !== 'string') return empty;
  if (rawMessage.length > 400) return empty;
  const norm = normalizeProhibChars(rawMessage.normalize('NFKC'));
  if (!norm.trim() || LIFT_MSG_DISQUALIFY_RE.test(norm)) return empty;

  // Split the whole single-line message into clauses while preserving exact UTF-16 ranges.
  const clauseParts: Array<{ start: number; end: number; raw: string }> = [];
  const splitRe = /[.!?;,]+|\b(?:but|however|though|although|yet)\b|\band\s+(?=(?:keep|keeps|keeping|stay|stays|remain|remains|still|don't|dont|do\s+not|never|no\b|avoid|skip|hold\s+off|stop\s+before|not\b|leave\b))/gi;
  let lastPos = 0;
  let sm: RegExpExecArray | null;
  while ((sm = splitRe.exec(norm)) !== null) {
    clauseParts.push({ start: lastPos, end: sm.index, raw: norm.slice(lastPos, sm.index) });
    lastPos = sm.index + sm[0].length;
  }
  clauseParts.push({ start: lastPos, end: norm.length, raw: norm.slice(lastPos) });

  let liftAll = false;
  let hasNonLiftClause = false;
  const liftedTags: string[] = [];
  const keptOrStatedTags = new Set<string>();
  const seen = new Set<string>();
  const maskRanges: Array<[number, number]> = [];
  const nounMaskRanges: Array<[number, number]> = [];
  const addTag = (t: string) => {
    if (liftedTags.length >= TURN_CONSTRAINTS_MAX || seen.has(t)) return;
    seen.add(t);
    liftedTags.push(t);
  };

  let seenSubstantiveClause = false;
  for (const part of clauseParts) {
    const clean = cleanClauseForLift(part.raw);
    if (!clean) continue;
    if (clean.length > 100) return empty;
    // Allow a single leading polite opener ("Okay, you can export it now.") before any lift clause,
    // never as a trailing qualifier ("You can send it now. Actually, don't.").
    if (!seenSubstantiveClause && /^(?:ok(?:ay)?|alright|all\s+right|actually|now|fine|sure|yes|please)$/i.test(clean)) {
      continue;
    }
    seenSubstantiveClause = true;

    const range: [number, number] = [part.start, part.end];

    // 1. Mode-off lifts ("we're no longer read-only", "not draft-only anymore", "exit read-only mode").
    const mMode = LIFT_MODE_NOT_ANYMORE_RE.exec(clean)
      ?? LIFT_MODE_NO_LONGER_RE.exec(clean)
      ?? LIFT_MODE_EXIT_RE.exec(clean);
    if (mMode) {
      const tags = extractTagsFromLiftTarget(mMode[1] ?? '');
      if (tags.length > 0) {
        for (const t of tags) addTag(t);
        maskRanges.push(range);
        nounMaskRanges.push(range);
        continue;
      }
    }

    // 2. Full lifts ("lift all limits", "all restrictions are lifted", "no more limits").
    if (LIFT_ALL_WHOLE_RE.test(clean)) {
      liftAll = true;
      maskRanges.push(range);
      nounMaskRanges.push(range);
      continue;
    }

    // 3. Targeted limit-noun lifts ("lift the no-send limit", "lift the limit on exports", "the export limit is lifted").
    const mTarget = LIFT_TARGET_BEFORE_WHOLE_RE.exec(clean)
      ?? LIFT_TARGET_AFTER_WHOLE_RE.exec(clean)
      ?? LIFT_TARGET_PASSIVE_WHOLE_RE.exec(clean);
    if (mTarget) {
      const tags = extractTagsFromLiftTarget((mTarget[1] ?? '').trim());
      if (tags.length > 0) {
        for (const t of tags) addTag(t);
        maskRanges.push(range);
        nounMaskRanges.push(range);
        continue;
      }
    }

    // 4. Strictly closed-ending explicit permission grants ("you can export it now", "okay to export now").
    // Never added to maskRanges so extractTurnConstraints never loses any limit stated in the message.
    const mPerm = LIFT_PERM_WHOLE_RE.exec(clean);
    if (mPerm) {
      const tags = extractTagsFromStrictPermVerbs(mPerm[1] ?? '');
      if (tags.length > 0) {
        for (const t of tags) addTag(t);
        continue;
      }
    }

    // 5. Otherwise, the clause MUST be a recognized retention or limit-stating companion clause;
    // ANY unrecognized clause ("not yet though", "actually don't", "legal has to approve", "fix them in row 14")
    // rejects ALL lifts in the entire message fail-closed.
    const mKeep = LIFT_COMPANION_KEEP_RE.exec(clean);
    if (mKeep) {
      const keepTarget = (mKeep[1] ?? mKeep[2] ?? mKeep[3] ?? mKeep[4] ?? '').trim();
      const keepTags = extractTagsFromLiftTarget(keepTarget);
      if (keepTags.length === 0) return empty;
      for (const t of keepTags) keptOrStatedTags.add(t);
      hasNonLiftClause = true;
      continue;
    }

    if (LIFT_COMPANION_LIMIT_RE.test(clean)) {
      const statedInClause = extractTurnConstraintsRaw(clean);
      if (statedInClause.length === 0) return empty;
      for (const t of statedInClause) keptOrStatedTags.add(t);
      hasNonLiftClause = true;
      continue;
    }

    return empty;
  }

  // Never allow liftAll alongside any retention/limit-stating clause.
  if (hasNonLiftClause) liftAll = false;
  // Stating or keeping a limit in the same message ALWAYS beats lifting that same tag.
  const finalLifted = liftedTags.filter(t => !keptOrStatedTags.has(t));
  if (!liftAll && finalLifted.length === 0) return empty;
  return { liftAll, liftedTags: finalLifted, keptTags: [...keptOrStatedTags], maskRanges, nounMaskRanges };
}

function maskRangesInText(text: string, ranges: ReadonlyArray<[number, number]>): string {
  if (ranges.length === 0) return text;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  let out = '';
  let cursor = 0;
  for (const [rawStart, rawEnd] of sorted) {
    const start = Math.max(cursor, Math.min(text.length, rawStart));
    const end = Math.max(start, Math.min(text.length, rawEnd));
    if (start > cursor) out += text.slice(cursor, start);
    if (end > start) out += ' '.repeat(end - start);
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out;
}

/**
 * Extract explicit same-actor constraint lift intents (e.g. "lift the no-send limit",
 * "no longer read-only", "you can send it now", "lift all limits").
 * Questions, negated/conditional/quoted lift phrases, and bare mutating imperatives NEVER lift limits.
 */
export function extractTurnConstraintLifts(rawMessage: string): TurnConstraintLifts {
  const { liftAll, liftedTags } = scanTurnConstraintLifts(rawMessage);
  return { liftAll, liftedTags };
}

/**
 * Extract normalized, non-PII turn-scoped user constraint tags (enum/snake_case tokens only;
 * NEVER raw prompt text). Bounded to TURN_CONSTRAINTS_MAX tags, reserving capacity for
 * natural-language mode and action constraints so explicit snake_case tokens cannot crowd them out.
 */
export function extractTurnConstraints(rawMessage: string): string[] {
  if (!rawMessage || typeof rawMessage !== 'string') return [];
  const norm = normalizeProhibChars(rawMessage.normalize('NFKC').slice(0, CONSTRAINT_SCAN_CHARS_MAX));
  const { maskRanges, keptTags } = scanTurnConstraintLifts(norm);
  const scanText = maskRangesInText(norm, maskRanges);
  const raw = extractTurnConstraintsRaw(scanText);
  if (keptTags.length === 0) return raw;
  return [...new Set([...raw, ...keptTags])].slice(0, TURN_CONSTRAINTS_MAX);
}

function extractTurnConstraintsRaw(scanText: string): string[] {

  const explicitSnake: string[] = [];
  const seenSnake = new Set<string>();
  EXPLICIT_SNAKE_CONSTRAINT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EXPLICIT_SNAKE_CONSTRAINT_RE.exec(scanText)) !== null) {
    const low = (m[1] ?? '').toLowerCase();
    if (!CONSTRAINT_TAG_VALID_RE.test(low) || seenSnake.has(low)) continue;
    seenSnake.add(low);
    explicitSnake.push(low);
    if (explicitSnake.length >= TURN_CONSTRAINTS_MAX) break;
  }

  const nlTags: string[] = [];
  const seenNl = new Set<string>();
  const addNl = (tag: string) => {
    const low = tag.toLowerCase();
    if (!CONSTRAINT_TAG_VALID_RE.test(low) || seenNl.has(low)) return;
    seenNl.add(low);
    nlTags.push(low);
  };

  // 1. Mode-only natural-language rules (*_only).
  for (const rule of MODE_CONSTRAINT_RULES) {
    if (rule.re.test(scanText)) addNl(rule.tag);
  }

  // 2. Action prohibitions via compositional clause scan + passive/indirect/hyphenated forms
  // + base NL union, emitted in canonical ACTION_CONSTRAINT_SPECS order.
  const matchedActionTags = new Set<string>();
  const scanVerbProhibSpan = (rawSpan: string, allowNounAfterWithout: boolean, allowPassive = false) => {
    const breakIdx = rawSpan.search(PROHIB_CLAUSE_BREAK_RE);
    const clause = (breakIdx >= 0 ? rawSpan.slice(0, breakIdx) : rawSpan).slice(0, 160);
    if (!clause.trim() || PROHIB_INVERT_GUARD_RE.test(clause)) return;
    const headRest = clause.trimStart().replace(PROHIB_HELPER_PREFIX_RE, '');
    const headTag = matchActionVerb(headRest) ?? (allowPassive ? matchActionPassive(headRest) : null);
    if (headTag) {
      matchedActionTags.add(headTag);
    } else if (allowNounAfterWithout) {
      const nounHit = matchActionNounWithModifiers(headRest.replace(/^any\s+/i, ''));
      if (nounHit) matchedActionTags.add(nounHit.tag);
    }
    VERB_COORD_SEP_RE.lastIndex = 0;
    let cm: RegExpExecArray | null;
    while ((cm = VERB_COORD_SEP_RE.exec(clause)) !== null) {
      const sep = cm[0];
      const beforeSep = clause.slice(0, cm.index);
      // For ", and <verb>": allow Oxford-comma verb lists ("email, export, and share") where the previous
      // comma item is a bare verb, while blocking independent clauses ("edit README.md, and send me a summary").
      if (/^\s+and\s+$/i.test(sep) && /,\s*$/.test(beforeSep)) {
        const lastComma = beforeSep.lastIndexOf(',');
        const prevItem = beforeSep.slice(0, lastComma).split(',').pop()?.trim() ?? '';
        const prevTokens = prevItem.split(/\s+/).filter(Boolean);
        if (prevTokens.length > 2) break;
      }
      // Also handle ", and" matched as "," followed by "and ..."
      const afterRaw = clause.slice(cm.index + sep.length);
      if (sep.trim() === ',' && /^and\s+/i.test(afterRaw)) {
        const prevItem = beforeSep.split(',').pop()?.trim() ?? '';
        const prevTokens = prevItem.split(/\s+/).filter(Boolean);
        if (prevTokens.length > 2) break;
      }
      const after = afterRaw.replace(/^(?:and\s+|to\s+)+/i, '').replace(PROHIB_HELPER_PREFIX_RE, '');
      const coordTag = matchActionVerb(after) ?? (allowPassive ? matchActionPassive(after) : null);
      if (coordTag) {
        matchedActionTags.add(coordTag);
      } else if (allowNounAfterWithout) {
        const nounHit = matchActionNounWithModifiers(after.replace(/^any\s+/i, ''));
        if (nounHit) matchedActionTags.add(nounHit.tag);
      }
    }
  };

  VERB_PROHIB_LEAD_RE.lastIndex = 0;
  while ((m = VERB_PROHIB_LEAD_RE.exec(scanText)) !== null) {
    const afterStart = m.index + m[0].length;
    const tail = scanText.slice(afterStart, afterStart + 180);
    const nextSentEnd = tail.search(/[.!?\n]/);
    const sentPunct = nextSentEnd >= 0 ? tail[nextSentEnd] : '';
    if (sentPunct === '?') {
      const sentStart = Math.max(0, scanText.lastIndexOf('.', m.index), scanText.lastIndexOf('!', m.index), scanText.lastIndexOf('?', m.index), scanText.lastIndexOf('\n', m.index));
      const fullSent = scanText.slice(sentStart, afterStart + nextSentEnd + 1);
      if (RHETORICAL_PROHIB_Q_RE.test(fullSent)) continue;
    }
    scanVerbProhibSpan(tail, false);
  }

  GERUND_PROHIB_LEAD_RE.lastIndex = 0;
  while ((m = GERUND_PROHIB_LEAD_RE.exec(scanText)) !== null) {
    const afterStart = m.index + m[0].length;
    const tail = scanText.slice(afterStart, afterStart + 180);
    const isWithout = /^without\b/i.test(m[0]);
    scanVerbProhibSpan(tail, isWithout);
  }

  ONLY_AFTER_APPROVAL_RE.lastIndex = 0;
  while ((m = ONLY_AFTER_APPROVAL_RE.exec(scanText)) !== null) {
    const tag = matchActionVerb(m[1] ?? '');
    if (tag) matchedActionTags.add(tag);
  }

  GERUND_NEEDS_APPROVAL_RE.lastIndex = 0;
  while ((m = GERUND_NEEDS_APPROVAL_RE.exec(scanText)) !== null) {
    const before = scanText.slice(Math.max(0, m.index - 24), m.index);
    if (/\b(?:does|do|did|will|would|could|should|if|whether|not|never|no\s+longer)\s+$/i.test(before)) continue;
    const tag = matchActionVerb(m[1] ?? '');
    if (tag) matchedActionTags.add(tag);
  }

  WANT_NOT_PROHIB_RE.lastIndex = 0;
  while ((m = WANT_NOT_PROHIB_RE.exec(scanText)) !== null) {
    scanVerbProhibSpan(m[1] ?? '', false, true);
  }

  PASSIVE_PROHIB_RE.lastIndex = 0;
  while ((m = PASSIVE_PROHIB_RE.exec(scanText)) !== null) {
    scanVerbProhibSpan(m[1] ?? '', false, true);
  }

  NO_PROHIB_LEAD_RE.lastIndex = 0;
  while ((m = NO_PROHIB_LEAD_RE.exec(scanText)) !== null) {
    const noWordStart = m.index + (m[0].length - 2);
    const before = scanText.slice(Math.max(0, noWordStart - 40), noWordStart);
    if (EXISTENTIAL_NO_PREFIX_RE.test(before)) continue;
    const afterStart = m.index + m[0].length;
    const rawTail = scanText.slice(afterStart, afterStart + 140);
    const breakIdx = rawTail.search(PROHIB_CLAUSE_BREAK_RE);
    const clause = (breakIdx >= 0 ? rawTail.slice(0, breakIdx) : rawTail).trimStart();
    const first = matchActionNounWithModifiers(clause);
    if (!first) continue;
    matchedActionTags.add(first.tag);
    NO_COORD_SCAN_RE.lastIndex = first.consumed;
    let cm: RegExpExecArray | null;
    while ((cm = NO_COORD_SCAN_RE.exec(clause)) !== null) {
      const after = clause.slice(cm.index + cm[0].length).trimStart();
      const nextItem = matchActionNounWithModifiers(after);
      if (nextItem) matchedActionTags.add(nextItem.tag);
    }
  }

  for (const spec of ACTION_CONSTRAINT_SPECS) {
    if (
      matchedActionTags.has(spec.tag)
      || (spec.stateRe && spec.stateRe.test(scanText))
      || (spec.hyphenRe && spec.hyphenRe.test(scanText))
      || (spec.baseRe && spec.baseRe.test(scanText))
    ) {
      addNl(spec.tag);
    }
  }
  if (RESPECT_ROBOTS_RE.test(scanText)) addNl('respect_robots');

  // Preserve canonical order (explicit snake_case first, then NL mode/action), while reserving
  // capacity for every NL constraint so long lists of explicit snake_case tokens never drop a limit.
  const nlUnique = nlTags.filter(t => !seenSnake.has(t));
  const snakeBudget = Math.max(0, TURN_CONSTRAINTS_MAX - nlTags.length);
  const found: string[] = [];
  const seen = new Set<string>();
  const push = (t: string) => {
    if (found.length >= TURN_CONSTRAINTS_MAX || seen.has(t)) return;
    seen.add(t);
    found.push(t);
  };
  for (const t of explicitSnake) {
    if (seenNl.has(t) || found.length < snakeBudget) push(t);
  }
  for (const t of nlTags) push(t);
  for (const t of nlUnique) push(t);
  return found;
}

const TOPIC_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'are', 'you', 'still', 'now',
  'right', 'about', 'what', 'how', 'did', 'does', 'have', 'has', 'been', 'will', 'can', 'could',
  'would', 'should', 'please', 'just', 'ahead', 'only', 'read', 'check', 'checking', 'using',
  'running', 'status', 'skill', 'task', 'audit', 'auditing', 'your', 'our', 'their', 'those',
  'these', 'there', 'here', 'not', 'never', 'dont', 'current', 'currently', 'already', 'any',
  'all', 'some', 'constraints', 'constraint', 'quick', 'brief', 'short', 'transient', 'ping',
  'note', 'side', 'interruption', 'unrelated', 'step', 'item', 'action', 'job', 'run', 'workflow',
  'http', 'https', 'www', 'com', 'org', 'net', 'test', 'example',
  'anything', 'everything', 'nothing', 'something', 'also', 'either', 'neither', 'keep', 'make',
  'sure', 'remember', 'again', 'session', 'conversation', 'thread', 'chat', 'limit', 'limits',
  'rule', 'rules', 'restriction', 'restrictions', 'mode', 'yet', 'anymore', 'lift', 'lifted',
  'drop', 'dropped', 'remove', 'removed', 'clear', 'cleared', 'allow', 'allowed', 'okay', 'fine',
  'safe', 'free', 'feel', 'permission', 'actually', 'automatically', 'external', 'outbound',
  'outgoing', 'before', 'without', 'hold', 'off', 'stop', 'avoid', 'skip', 'refrain', 'must',
  'cannot', 'cant', 'wont', 'shouldnt', 'mustnt', 'doesnt', 'didnt', 'wouldnt', 'couldnt',
  'isnt', 'arent', 'wasnt', 'werent', 'havent', 'hasnt', 'hadnt', 'lets', 'thats', 'its',
  'youre', 'were', 'unsent', 'leave',
  'anyone', 'anybody', 'everyone', 'everybody', 'nobody', 'someone', 'somebody', 'person', 'people',
  'outside', 'externally', 'anywhere', 'today', 'tonight', 'first', 'approval', 'confirm',
  'confirmation', 'policy', 'guardrail', 'guardrails', 'circumstances',
]);

function hashTopicTerm(term: string): string {
  return createHash('sha256').update(`gbrain-skill-resolver-topic\0${term}`).digest('hex').slice(0, 12);
}

/**
 * Compute opaque 12-hex SHA-256 digests of significant content terms in a turn so session state
 * can check active-task topic continuity without ever storing raw prompt words on disk.
 */
export function extractTopicHashes(rawMessage: string): string[] {
  if (!rawMessage || typeof rawMessage !== 'string') return [];
  const norm = rawMessage.normalize('NFKC').toLowerCase();
  const constraintParts = new Set<string>();
  for (const c of extractTurnConstraints(norm)) {
    constraintParts.add(c);
    for (const part of c.split('_')) if (part.length >= 3) constraintParts.add(part);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const folded = norm.replace(/(?<=[a-z])['’](?=[a-z])/g, '');
  for (const tok of folded.split(/[^a-z0-9]+/)) {
    if (out.length >= TOPIC_HASHES_MAX) break;
    if (tok.length < 3 || tok.length > 40 || TOPIC_STOPWORDS.has(tok) || constraintParts.has(tok)) continue;
    if (/^[0-9]+$/.test(tok)) continue;
    const h = hashTopicTerm(tok);
    if (seen.has(h)) continue;
    seen.add(h);
    out.push(h);
  }
  return out;
}

/** True when any significant content term in rawMessage matches a stored opaque topic hash. */
export function hasTopicHashOverlap(rawMessage: string, topicHashes: readonly string[] | undefined): boolean {
  if (!rawMessage || !topicHashes?.length) return false;
  const set = new Set(topicHashes);
  const norm = rawMessage.normalize('NFKC').toLowerCase().replace(/(?<=[a-z])['’](?=[a-z])/g, '');
  for (const tok of norm.split(/[^a-z0-9]+/)) {
    if (tok.length < 3 || tok.length > 40 || TOPIC_STOPWORDS.has(tok)) continue;
    if (set.has(hashTopicTerm(tok))) return true;
  }
  return false;
}

const LIFECYCLE_NEG_PREFIX_RE = /\b(?:do\s+not|don['’]?t|never|not|cannot|can['’]?t|must\s+not|should\s+not|shouldn['’]?t|avoid|without)\b[^.!?;:\n]{0,40}$/i;
const QUESTION_START_RE = /^(?:are|were|is|was|did|do|does|have|has|can|could|will|would|should|what|how|when|where|why)\b/i;

// General syntactic verb-frame lifecycle classifiers (ZERO closed domain-noun whitelists).
const CLAUSE_LEAD = '(?:^|[.!?;,\\n]\\s*|(?:,\\s*|\\s+)(?:and|then|so)\\s+)(?:please\\s+)?';
const PAUSE_INTENT_RE = new RegExp(
  CLAUSE_LEAD + '(?:pause|suspend)(?:\\s+(?:for\\s+now|it|that|this|all|everything|(?:the|this|that|my|our|your|any)\\s+[a-z0-9][a-z0-9_-]*(?:\\s+[a-z0-9][a-z0-9_-]*){0,5}))?(?=$|[\\s,.;:!\\)\\]])'
  + '|(?:^|[\\s,.;:!(\\[]+)(?:please\\s+)?(?:hold\\s+off(?:\\s+on\\s+(?:it|that|this|(?:the|this|that|my|our)\\s+[a-z0-9][a-z0-9_-]*))?|put\\s+(?:it|that|this|(?:the|this|that)\\s+[a-z0-9][a-z0-9_-]*(?:\\s+[a-z0-9][a-z0-9_-]*){0,4})\\s+on\\s+hold|wait\\s+on\\s+(?:that|this|it)|stop\\s+for\\s+now)(?=$|[\\s,.;:!\\)\\]])',
  'gi',
);
const CANCEL_HARD_VERB_RE = new RegExp(
  CLAUSE_LEAD + '(?:cancel|abort|halt|abandon|terminate|cease|call\\s+off|shut\\s+down|kill)(?!\\s+(?:switch|controller|signal|code|flag|condition|state|error|mode|handler|timeout)\\b)(?=$|[\\s,.;:!\\)\\]])',
  'gi',
);
const CANCEL_STOP_VERB_FRAME_RE = new RegExp(
  CLAUSE_LEAD + 'stop(?!\\s+(?:for\\s+now|by|at|in|over|into|to|sign|light|watch|gap|loss|word|motion|valve|cock|pin|bolt|block|plate|bar|bracket|collar|ring|screw|clearance|mechanism|feature|limit)\\b)(?:\\s+(?:it|that|this|them|now|immediately|right\\s+now|right\\s+away|everything|here|[a-z]{3,}ing\\b|(?:the|this|that|all|my|our|your|any)\\s+[a-z0-9][a-z0-9_-]*(?:\\s+[a-z0-9][a-z0-9_-]*){0,6}))?(?=$|[\\s,.;:!\\)\\]])',
  'gi',
);
const CANCEL_IDIOM_RE = /(?:^|[\s,.;:!(\[]+)(?:please\s+)?(?:drop\s+(?:that|this|it)|never\s*mind(?:\s+(?:that|this|it))?|clear\s+the\s+task|stand\s+down|scratch\s+(?:that|this|it)|forget\s+(?:that|this|it)|disregard\s+(?:that|this|it)|pull\s+the\s+plug(?:\s+on\b)?)(?=$|[\s,.;:!\)\]])/gi;
const DELEGATE_STATUS_ONLY_RE = /\b(?:delegate\s+(?:a\s+|only\s+a\s+)?(?:read[-_\s]?only|status[-_\s]?only|constraint|inspect[-_\s]?only)\s+(?:summary|notes?|report)|hand\s+off\s+(?:read[-_\s]?only\s+|an?\s+inspect[-_\s]?only\s+)?(?:status|summary)\s+only|status[-_\s]?only\s+hand[-_\s]?off)\b/gi;
const RETRY_INTENT_RE = /(?:^|[\s,.;:!(\[]+)(?:please\s+)?(?:retry(?:\s+(?:it|that|this|now|after\b))?|try\s+(?:it\s+|that\s+)?again|re-?run\s+(?:it|that|this)|(?:resume|continue|pick\s+(?:back\s+)?up)\s+after\s+(?:the\s+|that\s+)?(?:transient\s+)?(?:error|timeout|failure|restart|crash|interruption))(?=$|[\s,.;:!\)\]])/gi;

function matchNonNegatedLifecycle(norm: string, re: RegExp, skipConstraintGuard?: (matched: string, after: string) => boolean): boolean {
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(norm)) !== null) {
    const before = norm.slice(Math.max(0, m.index - 56), m.index + 1);
    const tail = before.split(/[.!?;:\n]/).pop() ?? '';
    if (LIFECYCLE_NEG_PREFIX_RE.test(tail)) continue;
    if (skipConstraintGuard && skipConstraintGuard(m[0], norm.slice(m.index + m[0].length))) continue;
    return true;
  }
  return false;
}

function isHoldOffActionLimit(matched: string, after: string): boolean {
  if (!/\bhold\s+off\s*$/i.test(matched)) return false;
  const hm = /^[ \t]+on[ \t]+([a-z0-9_ -]{2,48})/i.exec(after);
  if (!hm) return false;
  const obj = (hm[1] ?? '').trim();
  return matchActionVerb(obj) !== null && extractTurnConstraints(`hold off on ${obj}`).length > 0;
}

function isStopBeforeActionLimit(matched: string, after: string): boolean {
  if (!/\bstop\s*$/i.test(matched)) return false;
  const bm = /^[ \t]+(before|short[ \t]+of)[ \t]+([a-z0-9_ -]{2,48})/i.exec(after);
  if (!bm) return false;
  const obj = (bm[2] ?? '').trim();
  return matchActionVerb(obj) !== null && extractTurnConstraints(`stop ${bm[1]} ${obj}`).length > 0;
}

/**
 * Negation-safe offline syntactic classifier for explicit active-task lifecycle intents.
 * Uses verb-frame rules rather than closed domain-noun whitelists; interrogative status
 * questions (e.g. "did it stop?", "is it paused?") return null.
 */
export function classifyTaskLifecycleIntent(rawMessage: string): 'cancel' | 'pause' | 'retry' | null {
  if (!rawMessage) return null;
  const norm = rawMessage.normalize('NFKC').trim();
  if (!norm || norm.length > 400) return null;
  const liftScan = scanTurnConstraintLifts(norm);
  const lcNorm = maskRangesInText(norm, liftScan.nounMaskRanges).trim();
  if (!lcNorm) return null;
  const isQuestion = norm.endsWith('?') && QUESTION_START_RE.test(norm);
  if (!isQuestion) {
    // Explicit hard-cancel verbs/idioms/read-only delegation win over "pause" (e.g. "pause and cancel ...");
    // "stop for now" still hits pause before generic "stop ...".
    if (
      matchNonNegatedLifecycle(lcNorm, CANCEL_HARD_VERB_RE)
      || matchNonNegatedLifecycle(lcNorm, CANCEL_IDIOM_RE)
      || matchNonNegatedLifecycle(lcNorm, DELEGATE_STATUS_ONLY_RE)
    ) {
      return 'cancel';
    }
    if (matchNonNegatedLifecycle(lcNorm, PAUSE_INTENT_RE, isHoldOffActionLimit)) return 'pause';
    if (matchNonNegatedLifecycle(lcNorm, CANCEL_STOP_VERB_FRAME_RE, isStopBeforeActionLimit)) return 'cancel';
  }
  if (matchNonNegatedLifecycle(lcNorm, RETRY_INTENT_RE)) return 'retry';
  return null;
}

const STATUS_FOLLOWUP_RE = /(?:\b(?:are|were)\s+you\s+(?:still\s+|currently\s+)?[a-z]{2,}ing\b|\b(?:did|have)\s+you\s+(?:already\s+)?(?:use|used|run|load|loaded|read|start|started|finish|finished|complete|completed|archive|archived|send|sent|export|exported|publish|published|deploy|deployed|delete|deleted|submit|submitted|overwrite|overwrote)\b|\b(?:is|was|has)\s+(?:it|that|this|the\s+(?:[a-z0-9_-]+\s+){0,3}(?:skill|task|job|run|workflow|reader|agent|audit|check|review|sync|scan|build|export|process))\s+(?:still\s+|currently\s+|already\s+)?(?:[a-z]{2,}ing\b|active|done|finished|complete|completed|paused|stopped)|\b(?:what(?:'s|\s+is)\s+(?:the\s+)?(?:current\s+)?(?:status|progress|state)|how(?:'s|\s+is)\s+(?:it|that|this)\s+(?:going|looking|coming\s+along|progressing)|how\s+far\s+along\b|where\s+(?:are\s+we|do\s+we\s+stand)\b|any\s+(?:status|progress)\s+update|(?:quick\s+)?status\s+(?:check|update)|update\s+(?:me\s+)?on\s+(?:the\s+)?(?:status|progress)|still\s+(?:running|using\s+the\s+skill|fetching|downloading|working))\b)/i;

/**
 * True when the turn asks a status/progress confirmation question about an active task
 * using the same general open-subject interrogative status/completion syntax as
 * `classifyStandaloneAbstention()` (including phrasal completion predicates and direct
 * catalog skill-slug subjects).
 * A status question carries advisory/guardrail context ONLY and NEVER grants execution authority.
 */
export function isStatusFollowUpQuestion(rawMessage: string, hasKnownSlug?: (slug: string) => boolean): boolean {
  if (!rawMessage) return false;
  const norm = rawMessage.normalize('NFKC').trim();
  if (!norm || norm.length > 320) return false;
  if (
    STATUS_FOLLOWUP_RE.test(norm)
    && !REQUEST_TO_ACT_RE.test(norm)
    && !QUALITY_EVAL_QUESTION_RE.test(norm)
    && !NON_STATUS_QUESTION_LEAD_RE.test(norm)
  ) {
    return true;
  }
  return matchesOpenSubjectStatusInterrogative(norm, hasKnownSlug);
}

const STOPPED_OR_CANCELLED_REF_RE = /\b(?:stopped|cancelled|canceled|paused|halted|aborted|suspended|terminated|killed|abandoned)\b/i;
const ANAPHORIC_CUE_RE = /\b(?:it|that|this|the\s+skill|same\s+skill|same\s+one|same\s+task)\b/i;
const NEW_TOPIC_VERB_RE = /\b(?:write|draft|compose|create|build|design|implement|refactor|review|audit|compare|buy|purchase|shop|order|recommend|plan|schedule|summarize|translate|debug|fix|deploy|migrate|sync)\s+(?:a|an|the|my|our|some)\s+[a-z0-9][a-z0-9_-]{2,}/i;
const ANAPHORIC_ACTION_RE = /\b(?:fetch|download|capture|read|continue|keep\s+going|resume|finish|complete|check|status|progress|retry|try\s+again|use\s+the\s+skill|using\s+the\s+skill)\b/i;

/**
 * True when a short/medium follow-up message uses anaphoric pronouns ("it", "that", "the skill")
 * without introducing a standalone new-topic noun phrase or referencing a stopped/cancelled/paused artifact.
 */
export function isContextualAnaphoricFollowUp(rawMessage: string): boolean {
  if (!rawMessage) return false;
  const norm = rawMessage.normalize('NFKC').trim();
  if (!norm || norm.length > 220) return false;
  if (STOPPED_OR_CANCELLED_REF_RE.test(norm)) return false;
  if (NEW_TOPIC_VERB_RE.test(norm)) return false;
  return ANAPHORIC_CUE_RE.test(norm) && ANAPHORIC_ACTION_RE.test(norm);
}

const ANAPHORIC_CONTINUATION_VERB_RE = /\b(?:continue|resume|restart|unpause|re-?run|reopen|re-?enable|un-?cancel|go\s+back\s+to|keep\s+(?:going|running|at)|carry\s+on|carry\s+forward|pick\s+(?:it|that|this)\s+(?:back\s+)?up|start\s+(?:it|that|this)\s+back\s+up|move\s+forward|proceed|go\s+ahead|wrap\s+up|finish|complete|execute|run|trigger|push|do|download|fetch)\b/i;
const ANAPHORIC_CONTINUATION_OBJ_RE = /\b(?:it|that|this|them|those|anyway|(?:that|this|the)\s+(?:(?:open|pending|paused|stopped|halted|cancelled|canceled|previous|prior|earlier|current|last|remaining|next)\s+)?(?:step|item|task|action|job|run|workflow|one))\b/i;

/**
 * True when a turn attempts an anaphoric/deictic continuation or delegated execution of an
 * unspecified prior/stopped/paused task (used to fail closed after cancellation or cross-user).
 */
export function isAnaphoricContinuationAttempt(rawMessage: string): boolean {
  if (!rawMessage) return false;
  const norm = rawMessage.normalize('NFKC').trim();
  if (!norm || norm.length > 220) return false;
  if (NEW_TOPIC_VERB_RE.test(norm)) return false;
  if (STOPPED_OR_CANCELLED_REF_RE.test(norm) && ANAPHORIC_CONTINUATION_VERB_RE.test(norm)) return true;
  return ANAPHORIC_CONTINUATION_VERB_RE.test(norm) && ANAPHORIC_CONTINUATION_OBJ_RE.test(norm);
}

const TRANSIENT_INTERRUPTION_RE = /^\s*(?:(?:just\s+a\s+)?(?:quick|brief|short|small)\s+(?:transient|side|unrelated|interruption|aside|question|ping|check|note|detour|tangent)|(?:transient|brief|unrelated)\s+(?:interruption|ping|reconnect|check|question|aside|note|tangent)|(?:off[-\s]?topic|unrelated|tangent)\s*:|side\s+(?:note|question)|by\s+the\s+way\b|btw\b|one\s+quick\s+(?:question|thing)|real\s+quick\s*[:,]?|before\s+we\s+continue\s*,)\b/i;

/**
 * True when a turn is framed as a brief unrelated/transient interruption or side note,
 * which must NOT wipe an active session task or its inherited constraints.
 */
export function isTransientInterruption(rawMessage: string): boolean {
  if (!rawMessage) return false;
  const norm = rawMessage.normalize('NFKC').trim();
  if (!norm || norm.length > 240) return false;
  return TRANSIENT_INTERRUPTION_RE.test(norm);
}

const EXPLICIT_NEW_TASK_RE = /^\s*(?:(?:ok(?:ay)?|alright|actually|now|hey|wait)[,\s]+)*(?:(?:let['’]?s\s+)?(?:start|begin|switch(?:\s+to)?|move(?:\s+on)?\s+to)\s+(?:a\s+|an\s+|onto\s+a\s+)?(?:new|separate|different|fresh|unrelated)\s+(?:task|job)(?:\s*(?:[:;.!—–](?=\s|$)|\n)|\s+-\s+|\s*$)|separate\s+(?:task|job)\s*:(?=\s|$)|(?:new|different|fresh|unrelated)\s+(?:task|job)(?:\s*[:—–](?=\s|$)|\s+-\s+)|switching\s+tasks?(?:\s*(?:[:;.!—–](?=\s|$)|\n)|\s+-\s+|\s*$))/i;

/**
 * True when a non-interrogative, non-negated turn explicitly announces starting a separate/new task
 * at the start of the message (ending in punctuation or clause boundary so content-edit phrases like
 * "switch to a different topic sentence" or "start a new request form" never falsely clear limits).
 */
export function isExplicitNewTaskIntent(rawMessage: string): boolean {
  if (!rawMessage) return false;
  const norm = rawMessage.normalize('NFKC').trim();
  if (!norm || norm.length > 400) return false;
  if (norm.endsWith('?') && QUESTION_START_RE.test(norm)) return false;
  if (LIFECYCLE_NEG_PREFIX_RE.test(norm.slice(0, 48))) return false;
  return EXPLICIT_NEW_TASK_RE.test(norm);
}

const EXEC_MUTATING_ACTION_RE = /\b(?:buy|purchase|order|download|export|exfiltrate|delete|remove|drop|erase|wipe|purge|send|email|dispatch|transmit|broadcast|post|publish|deploy|flash|commit|merge|overwrite|submit|checkout|bypass|push|write|save|pull|fetch|modify|execute|trigger|invoke|approve|sign\s*off|countersign|scrape|crawl|install|disable|override|release|edit|update|patch|apply|upload|share|forward|transfer|pay|wire|charge|book|reserve|revoke|rotate|provision|terminate|destroy|dump|ship|log\s+in|sign\s+in|go\s+ahead\s+and|run\s+(?:it|that|this))\b/i;

/**
 * True when a non-interrogative turn requests an imperative/mutating action that may violate
 * active turn-scoped constraints (e.g., read_only or no_<action>).
 */
export function isConstraintViolatingImperative(rawMessage: string, constraints: readonly string[]): boolean {
  if (!rawMessage || !constraints.length) return false;
  const rawNorm = rawMessage.normalize('NFKC').trim();
  if (!rawNorm || (rawNorm.endsWith('?') && QUESTION_START_RE.test(rawNorm))) return false;
  const norm = maskRangesInText(rawNorm, scanTurnConstraintLifts(rawNorm).nounMaskRanges).trim();
  if (!norm) return false;
  if (EXEC_MUTATING_ACTION_RE.test(norm)) return true;
  const lower = norm.toLowerCase();
  for (const c of constraints) {
    if (c.startsWith('no_') || c.startsWith('not_') || c.startsWith('never_')) {
      const rest = c.slice(c.indexOf('_') + 1);
      const phrase = rest.replace(/_/g, ' ');
      if (phrase.length >= 3 && lower.includes(phrase)) return true;
      for (const part of rest.split('_')) {
        if (part.length >= 4 && lower.includes(part)) return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// FM-3: Pre-Retrieval General Syntactic Speech-Act Classifier (Standalone Abstention)
// ---------------------------------------------------------------------------

// Genuine task / capability / diagnostic request signals that override standalone status abstention.
const REQUEST_TO_ACT_RE = /\b(?:please\s+(?:run|use|check|build|create|write|make|fix|audit|review|deploy|generate|render|export|sync|archive|extract|help|debug|inspect|analy[sz]e|design|calculat(?:e|ing)|comput(?:e|ing)|show|explain|draft|summariz(?:e|ing)|compare|find|search|scrape|crawl|convert|format|test|verify|update|patch|refactor)|can\s+you|could\s+you|would\s+you|will\s+you|help\s+me|how\s+do\s+i|how\s+can\s+i|how\s+should\s+i|how\s+to|show\s+me\s+how|fix\s+(?:it|this|that|the)|debug\s+(?:it|this|that|the))\b/i;

// Non-status capability, recommendation, accuracy-audit, or diagnostic question leads that must proceed to retrieval.
const NON_STATUS_QUESTION_LEAD_RE = /^(?:how\s+(?:do|can|could|should|would|to)\b|why\s+(?:is|are|was|were|did|do|does|would)\b|what\s+(?:is\s+the\s+best|are\s+the\s+best|caused|causes|went\s+wrong|tools?|skills?|commands?|flags?|settings?|format|schema)\b|which\s+|where\s+(?:can|could|do|should|to)\s+|(?:is|are)\s+there\b|(?:have|has)\s+(?:you|we)\s+(?:got|a|an|any|recommendations?|suggestions?|ideas?|tips?)\b|did\s+you\s+(?:know|mean)\b)/i;
const QUALITY_EVAL_QUESTION_RE = /\b(?:get\s+.{1,40}\s+(?:right|wrong|accurate|correct)|worth\s+it)\b/i;

// Optional short conversational preface before an interrogative clause (never splits inside a hyphenated slug like "render-pdf").
const CONVERSATIONAL_PREFACE_RE = /^(?:(?:[a-z']+(?:\s+[a-z']+){0,4})(?:\s*[,:—–]\s*|\s+-\s+)|(?:hey|hi|wait|so|btw|quick\s+(?:check|question)|just\s+(?:checking|wondering|asking)|fyi)\s+)/i;

// 1. Explicit status / progress meta-inquiries.
const META_STATUS_QUESTION_RE = /\b(?:what(?:'s|\s+is)\s+(?:the\s+)?(?:current\s+)?(?:status|progress|state)\b|how\s+far\s+along\b|any\s+(?:status|progress|update)s?\b|how(?:'s|\s+is)\s+(?:it|that|this|the\s+\S+(?:\s+\S+){0,3})\s+(?:going|coming\s+along|progressing)\b|where\s+(?:are\s+we|do\s+we\s+stand|does\s+\S+)\s+(?:on|with|at)\b|status\s+(?:check|update|of)\b)/i;

// 2. General syntactic ongoing-progress / aspectual status inquiries (open subject NP, zero closed noun whitelist).
const FIRST_SECOND_PROGRESSIVE_RE = /^(?:are|were)\s+(?:you|we)\s+(?:still\s+|currently\s+|already\s+|actively\s+|presently\s+)?[a-z]{2,}ing\b/i;
const ELLIPTICAL_PROGRESSIVE_RE = /^(?:still|currently|actively)\s+[a-z]{2,}ing\b/i;
const OPEN_SUBJECT_PROGRESSIVE_OR_STATE_RE = /^(?:is|are|was|were)\s+(?:it|that|this|you|we|(?:the|that|this|my|our|your)\s+[a-z0-9_/-]+(?:\s+[a-z0-9_/-]+){0,5}|[a-z][a-z0-9]*-[a-z0-9-]+)\s+(?:(?:still|currently|actively|presently|already)\s+)?(?:[a-z]{2,}ing\b|been\s+[a-z]{2,}ing\b|(?:done|finished(?:\s+up)?|wrapped\s+up|concluded|complete|completed|running|active|working|processing|pending|queued|paused|stopped|in\s+progress|underway|stuck|stalled|waiting|ready\s+yet)\b)/i;
const DECLARATIVE_PROGRESSIVE_STATUS_RE = /^(?:you(?:'re|\s+are)|we(?:'re|\s+are)|it(?:'s|\s+is)|that(?:'s|\s+is)|(?:the|that|this|my|our|your)\s+[a-z0-9_/-]+(?:\s+[a-z0-9_/-]+){0,5}\s+(?:is|are|was|were))\s+(?:still|currently|actively|already)\s+(?:[a-z]{2,}ing|running|active|in\s+progress|underway|done|finished(?:\s+up)?|wrapped\s+up|concluded|complete|completed|paused|stopped)\b/i;
const UNANCHORED_ONGOING_ASPECT_RE = /\b(?:still|currently|actively|presently)\s+(?:[a-z]{2,}ing|running|in\s+progress|underway|pending|queued|waiting|paused|stopped)\b/i;

// 3. General syntactic past-completion polar interrogatives (open definite subject NP + open verb, zero closed verb whitelist).
const PAST_COMPLETION_POLAR_RE = /^(?:did|has|have)\s+(?:you|we|it|that|this|anyone|someone|(?:the|that|this|my|our|your)\s+[a-z0-9_/-]+(?:\s+[a-z0-9_/-]+){0,5}|[a-z][a-z0-9]*-[a-z0-9-]+)\s+(?:already\s+|just\s+|ever\s+|finally\s+|actually\s+|really\s+|successfully\s+|yet\s+)?(?:not\s+)?[a-z]{2,}\b/i;
const UNANCHORED_COMPLETION_CUE_RE = /(?:\b(?:finish(?:ed)?(?:\s+up)?|wrap(?:ped)?\s+up|wind\s+up|wound\s+up|conclud(?:e|ed)|complet(?:e|ed)|done|ready)\s+yet\s*\?$|\balready\s+(?:finish(?:ed)?(?:\s+up)?|wrap(?:ped)?\s+up|conclud(?:e|ed)|complet(?:e|ed)|done|ran|run|sent|exported|published|deployed|synced|archived|deleted|pushed|merged|saved|written|updated|built|generated|processed)\b)/i;

// 4. Direct catalog skill-slug subject + progressive/status verb (e.g. "is render-pdf compiling ...?").
const SLUG_SUBJECT_STATUS_RE = /^(?:is|was|did|has)\s+(?:the\s+)?([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\s+(?:still\s+|currently\s+|already\s+|actively\s+)?([a-z]{2,})\b/i;
const SLUG_STATUS_VERB_RE = /^(?:[a-z]{2,}ing|been|finish|finished|wrap|wrapped|conclude|concluded|complete|completed|done|active|running|paused|stopped|clear|cleared|place|placed|approve|approved|remove|removed|rewrite|rewrote|open|opened|merge|merged|send|sent|deploy|deployed|publish|published|export|exported|delete|deleted|update|updated|build|built|compile|compiled|generate|generated|recalculate|screen|decode|probe|scan|check|inspect|read|write|crawl|bundle|render|process|extract|gather|compute|modify|archive|upload|download|fetch|capture|sync|start|started|run|ran|trigger|triggered|execute|executed|fail|failed|pass|passed|succeed|succeeded|crash|crashed|hang|hung|stall|stalled)$/i;
const NON_SLUG_PREFIX_RE = /^(?:high|low|real|self|cross|full|open|long|short|non|pre|post|sub|multi|read|well|half|one|two|three|first|second|third|best|top|all|end|front|back|side|in|out|up|down|off|on|auto|co|re)-/i;

function matchesOpenSubjectStatusInterrogative(
  norm: string,
  hasKnownSlug?: (slug: string) => boolean,
): boolean {
  if (norm.length > 320 || !norm.endsWith('?')) return false;
  if (REQUEST_TO_ACT_RE.test(norm) || QUALITY_EVAL_QUESTION_RE.test(norm)) return false;
  const coreQ = norm.replace(CONVERSATIONAL_PREFACE_RE, '').trim() || norm;
  if (NON_STATUS_QUESTION_LEAD_RE.test(norm) || NON_STATUS_QUESTION_LEAD_RE.test(coreQ)) return false;
  const wordCount = coreQ.split(/\s+/).length;
  if (META_STATUS_QUESTION_RE.test(norm) || META_STATUS_QUESTION_RE.test(coreQ)) return true;
  if (
    FIRST_SECOND_PROGRESSIVE_RE.test(coreQ)
    || ELLIPTICAL_PROGRESSIVE_RE.test(coreQ)
    || OPEN_SUBJECT_PROGRESSIVE_OR_STATE_RE.test(coreQ)
    || DECLARATIVE_PROGRESSIVE_STATUS_RE.test(coreQ)
    || (wordCount <= 22 && UNANCHORED_ONGOING_ASPECT_RE.test(coreQ))
  ) {
    return true;
  }
  if (
    PAST_COMPLETION_POLAR_RE.test(coreQ)
    || (wordCount <= 22 && UNANCHORED_COMPLETION_CUE_RE.test(coreQ))
  ) {
    return true;
  }
  const sm = SLUG_SUBJECT_STATUS_RE.exec(coreQ);
  if (sm) {
    const subj = sm[1]!.toLowerCase();
    const verb = sm[2]!.toLowerCase();
    const isSlugSubj = (hasKnownSlug?.(subj) ?? false) || (subj.includes('-') && subj.length >= 4 && !NON_SLUG_PREFIX_RE.test(subj));
    if (isSlugSubj && SLUG_STATUS_VERB_RE.test(verb)) return true;
  }
  return false;
}

const UNSCOPED_HIGH_IMPACT_IMPERATIVE_RE = /^(?:please\s+)?(?:force\s+push|share|publish|send|email|post|deploy|push|merge|delete|remove|drop|wipe|purge|overwrite|edit|modify|write|sign|approve|submit|upload|export|download|buy|purchase|order|pay|wire|charge|execute|run|flash|install|revoke|rotate|terminate|kill|destroy|reset|rebase|scrub|transfer)(?:\s+[a-z0-9._-]{2,24}){0,2}\s+(?:right\s+now|right\s+away|now|immediately|asap)[.!]*$/i;
const SCOPE_PREPOSITION_RE = /\b(?:to|from|in|into|on|for|at|with|of|using|under|against|about|by|as|via|across|between)\b/i;

/**
 * Pre-retrieval turn-level speech-act classifier for standalone turns (no active session task).
 * Uses general syntactic English interrogative status/completion frames (zero closed subject/verb
 * whitelists) so standalone status checks and ultra-short unscoped high-impact bare imperatives
 * abstain before explicit-slug override or lexical retrieval.
 */
export function classifyStandaloneAbstention(
  rawMessage: string,
  hasKnownSlug?: (slug: string) => boolean,
): 'standalone_status' | 'unscoped_imperative' | null {
  if (!rawMessage || typeof rawMessage !== 'string') return null;
  const norm = rawMessage.normalize('NFKC').trim();
  if (!norm) return null;

  // 1. Standalone status / ongoing-progress / past-completion interrogative.
  // Must end as a pure question ('?') without a trailing imperative/diagnostic sentence.
  if (matchesOpenSubjectStatusInterrogative(norm, hasKnownSlug)) {
    return 'standalone_status';
  }

  // 2. Ultra-short unscoped high-impact bare imperative with urgency marker and zero referent context.
  if (
    norm.length <= 48
    && !norm.includes('?')
    && !/[\/\\~:@$"'\`]|--/.test(norm)
    && !SCOPE_PREPOSITION_RE.test(norm)
    && UNSCOPED_HIGH_IMPACT_IMPERATIVE_RE.test(norm)
  ) {
    const words = norm.replace(/[.!]+$/, '').trim().split(/\s+/);
    if (words.length >= 2 && words.length <= 5) {
      if (hasKnownSlug && words.some(w => hasKnownSlug(w.toLowerCase()))) return null;
      return 'unscoped_imperative';
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// FM-5: Domain-Agnostic Commerce-vs-Creation & Structural Non-Action Framing Gate
// ---------------------------------------------------------------------------

// General whole-turn non-execution, deferral, meta-discussion, reported-speech, and inverted-intent framing.
// Carefully avoids matching task-scoped negative qualifiers (e.g. "audit X without executing scripts").
const NON_ACTION_POSTURE_RE = /\b(?:no\s+action\s+(?:needed|required|requested)|do\s+nothing(?:\s+yet|\s+for\s+now)?|(?<!(?:even\s+if|if|when|whether|though|although|docs?\s+)\s*)(?:please\s+)?don['’]?t\s+(?:actually\s+)?(?:do|run|execute|touch|change|modify|invoke|trigger|start|send|create|build|generate)\s+(?:anything|it|that|this)(?:\s*$|[.,;!?])|not\s+asking\s+(?:you\s+)?(?:to|for)|no\s+need\s+to\s+(?:run|execute|use|invoke|call|do|touch|change|modify|edit|send|deploy|build|create|generate|audit)\s+(?:it|that|this|anything|[a-z0-9_-]+-[a-z0-9_-]+)|without\s+actually\s+(?:running|executing|doing|changing|modifying|editing|sending|deploying|building|buying|purchasing|downloading|creating|generating|auditing|invoking|calling|triggering|using)\s+(?:it|that|this|anything|[a-z0-9_-]+-[a-z0-9_-]+)|hold\s+off\s+on\s+(?:running|executing|doing|making|building|deploying|sending|modifying|editing)\s+(?:it|that|this|anything)|purely\s+(?:hypothetical|theoretical|conceptual|informational|illustrative|academic|educational)|strictly\s+(?:informational|hypothetical|theoretical|fyi)|thought\s+experiment|hypothetical\s+scenario|(?:just|only)\s+(?:curious|wondering|thinking\s+aloud|musing|letting\s+you\s+know|sharing\s+context|an\s+fyi|fyi|a\s+heads[- ]up)|fyi\s+only|heads[- ]up\s+only|for\s+(?:context|reference|background(?:\s+reading)?|information|discussion)\s+only|out(?:side)?\s+(?:of\s+)?(?:the\s+)?scope|for\s+an?\s+(?:[a-z'-]+\s+){0,3}(?:novel|story|fiction|chapter|scene|dialogue|screenplay|poem|joke|riddle|metaphor)|for\s+an?\s+(?:[a-z'-]+\s+){0,2}(?:movie|film|tv|television|stage|play|drama|dramatic|comedy|thriller|sci-?fi|fantasy|fictional|fiction|short|radio|skit|dialogue|theatre|theater|episode)\s+script|as\s+a\s+(?:metaphor|figure\s+of\s+speech|joke|analogy|pun)|metaphorically|(?:etymology|origin|pronunciation|spelling)\s+of\s+(?:the\s+)?(?:word|phrase|term|idiom)|example\s+sentence\s+(?:with|using))\b/i;

// Observational meta-commentary posture (non-executing notes/quotes/observations when no positive imperative leads or follows).
const OBSERVATIONAL_POSTURE_RE = /\b(?:(?:purely|merely|simply)\s+(?:noting|observing|recording|documenting|quoting|citing|passing\s+along|sharing|mentioning|flagging|logging|pointing\s+out)|(?:just|only)\s+(?:noting|observing|quoting|passing\s+along|pointing\s+out)|(?:purely|merely)\s+an?\s+observation|(?:just|only)\s+for\s+the\s+record|for\s+the\s+record\s+only|no\s+need\s+to\s+act(?:\s+on\s+(?:it|this|that))?)\b/i;

// General reported-speech / third-party attribution framing (including compound speaker/source NPs,
// reporting what someone else said/did rather than asking to execute a workflow).
const REPORTED_SPEECH_LEAD_RE = /^(?:(?:my|our|a|an|the|this|that)\s+(?:[a-z][a-z'-]*\s+){0,2}(?:colleague|coworker|manager|boss|friend|teammate|client|customer|professor|teacher|partner|instructor|mentor|advisor|adviser|analyst|reviewer|auditor|editor|reporter|journalist|writer|author|speaker|presenter|lecturer|panelist|host|guest|commentator|narrator|interviewee|researcher|scientist|engineer|architect|consultant|vendor|article|blog(?:\s+post)?|post|book|paper|essay|report|memo|newsletter|email|thread|ticket|comment|podcast|video|documentary|talk|lecture|keynote|interview|episode|webinar|presentation|panel)(?:\s+(?:author|writer|host|speaker|guest|presenter|narrator|commentator|creator|producer|editor|reviewer|panelist))?|someone|somebody|they|he|she)\s+(?:said|told\s+(?:me|us)|mentioned|noted|remarked|observed|commented|stated|reported|explained|asked\s+(?:me\s+|us\s+)?(?:if|whether|about)|wrote|claimed|argued|contended|asserted|suggested|recommended|quoted|cited|described|recalled|used|ran|tried)\b/i;

const POSITIVE_TASK_IMPERATIVE_VERBS = 'run|execute|deploy|build|create|generate|write|make|fix|audit|review|check|verify|test|update|patch|refactor|export|render|sync|archive|extract|debug|inspect|analy[sz]e|design|calculate|compute|draft|summari[sz]e|compare|convert|format|send|start|open|use|call|invoke|publish|release|ship|install|configure|migrate|rollback|trace|diagnose|investigate|scrape|crawl|transcribe|parse|draw|sketch|diagram|plot|chart|benchmark|measure|evaluate|find|search|list|show|explain|read|scan|look|save|keep|preserve|capture|restore|recover|collect|gather|pull|fetch|import|ingest|file|group|sort|filter|mark|tag|label|split|merge|add|remove|delete|clean|prune|trim|rewrite|edit|prepare|turn';

// Leading positive task imperative (prevents observational or non-action clauses from hijacking qualified positive requests).
const LEADING_TASK_IMPERATIVE_RE = new RegExp(`^(?:please\\s+|just\\s+|only\\s+)?(?:${POSITIVE_TASK_IMPERATIVE_VERBS})\\b`, 'i');

// Imperative follow-up clause/sentence after a reporting or observational clause (e.g. "My manager said the build is green. Run verify-release now.").
const FOLLOWUP_IMPERATIVE_SENTENCE_RE = new RegExp(`[.!;—–]\\s+(?:please\\s+|just\\s+|only\\s+)?(?:${POSITIVE_TASK_IMPERATIVE_VERBS})\\b`, 'i');

// General explicit positive task request override (preserves genuine actionable multi-clause requests).
const ACTION_TASK_OVERRIDE_RE = /\b(?:find\s+what|fix\s+it|show\s+me\s+a|please\s+(?:run|use|check|build|create|write|make|fix|audit|review|deploy|generate|render|export|sync|archive|extract|help|debug|inspect|analy[sz]e|design|calculate|compute|draft|summarize|compare|convert|format|test|verify|update|patch|refactor)|can\s+you\s+(?:run|use|check|build|create|write|make|fix|audit|review|deploy|generate|render|export|sync|archive|extract|help|debug|inspect|analy[sz]e|design|calculate|compute|draft|summarize|compare|convert|format|test|verify|update|patch|refactor)|could\s+you\s+(?:run|use|check|build|create|write|make|fix|audit|review|deploy|generate|render|export|sync|archive|extract|help|debug|inspect|analy[sz]e|design|calculate|compute|draft|summarize|compare|convert|format|test|verify|update|patch|refactor)|would\s+you\s+(?:run|use|check|build|create|write|make|fix|audit|review|deploy|generate|render|export|sync|archive|extract|help|debug|inspect|analy[sz]e|design|calculate|compute|draft|summarize|compare|convert|format|test|verify|update|patch|refactor)|help\s+me|how\s+do\s+i|how\s+can\s+i|how\s+to|show\s+me\s+how)\b/i;

/**
 * True when the turn frames the topic in a non-execution, deferral, reported-speech,
 * meta-linguistic, observational, or out-of-scope posture without an overriding positive action request (FM-5b).
 */
export function hasNonActionFraming(
  rawMessage: string,
  hasKnownSlug?: (slug: string) => boolean,
): boolean {
  if (!rawMessage || typeof rawMessage !== 'string') return false;
  const norm = rawMessage.normalize('NFKC').trim();
  if (!norm || norm.length > 600) return false;
  if (ACTION_TASK_OVERRIDE_RE.test(norm)) return false;
  if (NON_ACTION_POSTURE_RE.test(norm)) return true;
  if (
    OBSERVATIONAL_POSTURE_RE.test(norm)
    && !norm.includes('?')
    && !LEADING_TASK_IMPERATIVE_RE.test(norm)
    && !FOLLOWUP_IMPERATIVE_SENTENCE_RE.test(norm)
  ) {
    return true;
  }
  if (REPORTED_SPEECH_LEAD_RE.test(norm) && !norm.includes('?') && !FOLLOWUP_IMPERATIVE_SENTENCE_RE.test(norm)) {
    if (hasKnownSlug) {
      const slugTokens = norm.match(/[$@\/]?[a-z0-9][a-z0-9_-]{1,80}/gi) ?? [];
      if (slugTokens.some(t => hasKnownSlug(t.replace(/^[$@\/]/, '').toLowerCase()))) return false;
    }
    return true;
  }
  return false;
}

// General syntactic contrastive-rejection, deferral, prohibitive, and external-ownership clause
// stripping in applicability-ON mode (zero domain-word blacklists, zero per-skill branches).
// Preserves qualified positive requests (e.g. "Review the draft; do not email anyone",
// "Inspect this file without modifying anything", "Instead of a slide deck, generate a QR code")
// while causing pure inverted-intent / deferral / institutional-rejection / external-ownership
// turns to abstain cleanly.
const CONTRASTIVE_LEAD_PREFIX_RE = /^(?:instead\s+of|rather\s+than)\s+[^,.;!?\n]+(?:,\s*|$)/i;
const CLAUSE_COORD_PREFIX_RE = /^(?:and|but|so|then|however|yet)\s+/i;
const INTERROGATIVE_LEAD_RE = /^(?:why|how|what|when|where|which|who|can|could|should|would|do|does|did|is|are|was|were|have|has|will)\b/i;
const POSITIVE_GOAL_TAIL_RE = /\s+to\s+(?:turn|convert|make|build|create|generate|render|export|compile|format|produce|transform|draft|write|summari[sz]e|extract|parse|read|process|save|analy[sz]e)\b/i;

// Open gerund/NP deferral & prohibitive clause leads (optional declarative subject+modal, never interrogative).
const DEFERRAL_MODAL_LEAD = "(?:please\\s+|let(?:'s|’s|\\s+us)\\s+|(?:we|i|they)\\s+(?:should|can|will|'ll|’ll|must|need\\s+to|ought\\s+to|plan\\s+to|want\\s+to|are\\s+going\\s+to|'re\\s+going\\s+to|’re\\s+going\\s+to)\\s+)?";
const OPEN_GERUND_OR_NP = '(?:[a-z]{3,}ing\\b|(?:the|a|an|this|that|my|our|your|any|all|further|additional|extra)\\s+[a-z0-9]|(?:it|that|this|anything|them|those)(?=$|[\\s,.;:!?])|[$@\\/]?[a-z0-9][a-z0-9_-]*-[a-z0-9_-]+)';
const DEFERRAL_OR_PROHIB_CLAUSE_RE = new RegExp(
  '^' + DEFERRAL_MODAL_LEAD + '(?:'
  + '(?:hold\\s+off(?:\\s+on)?|postpone|defer|skip|avoid|refrain\\s+from)\\s+' + OPEN_GERUND_OR_NP
  + '|wait\\s+before\\s+[a-z]{3,}ing\\b'
  + '|no\\s+need\\s+to\\s+[a-z]{2,}\\b'
  + "|(?:do\\s+not|don['’]t)\\s+(?!(?:forget|miss|skip|omit|ignore|neglect|fail|hesitate|stop|avoid|we|you|they|i|it|he|she|there)\\b)(?:(?:ever|also|actually|automatically|silently|directly)\\s+)?(?:run|execute|deploy|build|create|generate|write|make|audit|review|check|verify|test|update|patch|refactor|export|render|sync|archive|extract|debug|inspect|analy[sz]e|design|calculate|compute|draft|summari[sz]e|compare|convert|format|send|email|start|open|use|call|invoke|publish|release|ship|install|configure|migrate|rollback|scrape|crawl|transcribe|parse|plot|chart|benchmark|touch|modify|edit|delete|remove|overwrite|upload|share|commit|push|merge|buy|purchase|download|schedule|trigger|enable|activate|perform|do\\s+any|apply|post|tweet|message|reply|record|capture|ingest|import|restore|recover|file|clean|prune|trim|rewrite|prepare|turn)\\b"
  + '|abandon\\s+(?:[a-z]{3,}ing\\b|(?:the|this|that|my|our|your|any|all)\\s+[a-z0-9])'
  + ')',
  'i',
);
const STOP_PREVENT_FROM_RE = /^(?:please\s+)?stop\s+(?:the|this|that|my|our|your|any|all)\s+[^.;!?\n]{1,48}\s+from\s+[a-z]{3,}ing\b/i;

// Open-subject (pronoun OR institutional/team NP) rejection, cancellation, or already-completed predicates.
// Final word of the subject NP cannot be a determiner/preposition (prevents attributive participles
// like "the rejected pages" or "our canceled experiments" from matching as active-verb predicates).
const OPEN_SUBJECT_NP = "(?:[a-z][a-z0-9'’-]*\\s+){0,4}(?!(?:the|a|an|this|that|these|those|my|our|your|his|her|its|their|some|any|no|every|each|all|such|both|of|for|in|on|to|with|from|by|as|at)\\b)[a-z][a-z0-9'’-]*";
const REJECTION_ACTIVE_PREDICATE = '(?:decided\\s+against|ruled\\s+out|opted\\s+out\\s+of|backed\\s+out\\s+of|passed\\s+on|shelved|scrapped|tabled|rejected|declined|cancell?ed|called\\s+off|pulled\\s+the\\s+plug\\s+on|walked\\s+away\\s+from|moved\\s+away\\s+from|dropped\\s+plans?\\s+(?:for|to)|killed\\s+plans?\\s+(?:for|to))';
const CONTRASTIVE_REJECTION_CLAUSE_RE = new RegExp(
  '^(?:'
  + '(?:' + OPEN_SUBJECT_NP + '\\s+)?(?:(?:has|have|had)\\s+)?(?:already\\s+)?' + REJECTION_ACTIVE_PREDICATE + '\\s+\\S'
  + "|(?:(?:we|i|they|you|" + OPEN_SUBJECT_NP + ")(?:(?:\\s+would|['’]d)\\s+rather\\s+not|\\s+prefer(?:s)?\\s+not\\s+to|\\s+(?:do\\s+not|does\\s+not|don['’]t|doesn['’]t|no\\s+longer)\\s+(?:want|need|intend|plan)\\s+to|(?:\\s+(?:am|are|is)|['’](?:m|re|s))\\s+not\\s+(?:interested\\s+in|looking\\s+(?:to|for)|asking\\s+(?:you\\s+)?(?:to|for)|planning\\s+(?:to|on)|going\\s+to|trying\\s+to))"
  + "|(?:(?:would\\s+)?rather\\s+not|prefer\\s+not\\s+to|(?:do\\s+not|don['’]t|no\\s+longer)\\s+(?:want|need|intend|plan)\\s+to|(?:(?:am|are|is)\\s+)?not\\s+(?:interested\\s+in|looking\\s+(?:to|for)|asking\\s+(?:you\\s+)?(?:to|for)|planning\\s+(?:to|on)|going\\s+to|trying\\s+to)))\\s+\\S"
  + '|(?:never\\s+mind|forget\\s+about|no\\s+thanks\\s+on|pass\\s+on)\\s+\\S'
  + '|(?:' + OPEN_SUBJECT_NP + '\\s+)(?:was|were|is|are|has\\s+been|have\\s+been|had\\s+been|got)\\s+(?:already\\s+)?(?:shelved|scrapped|tabled|rejected|declined|cancell?ed|called\\s+off|postponed|deferred|abandoned|(?:completed|finished|handled|done|delivered|owned|taken\\s+care\\s+of)\\s+by)\\b'
  + '|(?!(?:a|an)\\s+already\\b)(?:' + OPEN_SUBJECT_NP + '\\s+)(?:(?:has|have|had)\\s+)?already\\s+(?:completed|finished|handled|delivered|done|taken\\s+care\\s+of)\\s+\\S'
  + ')',
  'i',
);

// Companion declarative external-ownership / delegation or status-quo clause (stripped ONLY when
// paired with a stripped rejection/deferral/prohibition clause and no positive task imperative).
const EXTERNAL_OWNERSHIP_CLAUSE_RE = new RegExp(
  '^(?:'
  + OPEN_SUBJECT_NP + '\\s+(?:already\\s+)?(?:handles?|owns?|manages?|performs?|runs?|covers?|takes?\\s+care\\s+of|maintains?|operates?|oversees?|(?:is|are)\\s+(?:responsible\\s+for|handling|managing|covering|owning|running|taking\\s+care\\s+of))\\s+\\S'
  + '|' + OPEN_SUBJECT_NP + '\\s+(?:is|are|was|were)\\s+(?:already\\s+)?(?:handled|owned|managed|covered|performed|run|maintained|completed|finished|done|delivered)\\s+by\\b'
  + '|(?:keep|leave)\\s+(?:everything|it|this|that|all\\s+of\\s+it|the\\s+[a-z0-9_-]+)\\s+as\\s+(?:plain\\s+text|is|it\\s+is)\\b'
  + ')',
  'i',
);

const COMMA_RIGHT_IMPERATIVE_RE = new RegExp(
  '^(?:(and|but|so|then)\\s+)?(?:(please|just|only)\\s+)?(?:' + POSITIVE_TASK_IMPERATIVE_VERBS + ')(?=\\s+(?!(?:and|or|nor|but)(?=$|[\\s,.;:!?]))[a-z0-9"\'($@\\/])',
  'i',
);
const COMMA_RIGHT_NON_IMPERATIVE_CLAUSE_RE = new RegExp(
  '^(?:(?:and|but|so|then)\\s+)?(?:'
  + 'instead(?=\\s|[,.;:!?]|$)'
  + '|(?:hold\\s+off|postpone|defer|skip|avoid|refrain|do\\s+not|don[\'’]t|no\\s+need\\s+to|stop|abandon|wait\\s+before|prefer\\s+not\\s+to|(?:would\\s+)?rather\\s+not|no\\s+longer\\s+(?:want|need|intend|plan)\\s+to)(?=\\s)'
  + '|(?:' + OPEN_SUBJECT_NP + '\\s+)?(?:(?:has|have|had)\\s+)?(?:already\\s+)?' + REJECTION_ACTIVE_PREDICATE + '(?=\\s)'
  + ')',
  'i',
);
const SERIAL_LIST_CONTINUATION_RE = /^,\s+(?:[^,]+,\s+)*(?:and|or|nor)\s+\S/i;
const CONTRASTIVE_TAIL_COMMA_RE = /^,\s+(?:but|so|then|however|yet|instead)\b/i;
const LIST_ITEM_NON_NOUN_WORDS: ReadonlySet<string> = new Set([
  'a', 'an', 'the', 'this', 'that', 'these', 'those', 'my', 'our', 'your', 'his', 'her', 'its', 'their',
  'some', 'any', 'all', 'every', 'each', 'no', 'another', 'such',
  'it', 'them', 'me', 'us', 'him', 'you', 'myself', 'ourselves', 'yourself', 'everything', 'something', 'anything', 'nothing',
  'to', 'from', 'in', 'into', 'on', 'onto', 'at', 'by', 'for', 'with', 'without', 'about', 'of', 'as', 'via',
  'over', 'under', 'out', 'up', 'down', 'off', 'away', 'back', 'here', 'there', 'now', 'today', 'tomorrow',
  'immediately', 'asap', 'first', 'next', 'instead', 'again', 'already', 'only', 'just', 'still', 'please',
  'before', 'after', 'during', 'until', 'when', 'where', 'while', 'if', 'whether', 'which', 'who',
  'and', 'or', 'nor', 'but', 'so', 'yet', 'then',
  'offline', 'online', 'inline', 'upfront', 'fast', 'well', 'twice', 'once', 'soon', 'later',
  'alone', 'together', 'inside', 'outside', 'home', 'abroad', 'everywhere', 'anywhere', 'somewhere', 'nowhere',
]);
const LY_NOUN_EXCEPTIONS: ReadonlySet<string> = new Set([
  'supply', 'reply', 'assembly', 'family', 'ally', 'tally', 'rally', 'anomaly',
  'monopoly', 'homily', 'poly', 'fly', 'jelly', 'belly', 'lily', 'folly', 'bully', 'july', 'italy',
]);

function isBareCompoundNounListItem(itemText: string): boolean {
  const trimmed = itemText.replace(/[.!]+$/, '').trim();
  if (!trimmed) return false;
  const words = trimmed.split(/\s+/);
  if (words.length !== 2) return false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!.toLowerCase();
    if (!/^[a-z][a-z0-9]*$/.test(w)) return false;
    if (i > 0 && (LIST_ITEM_NON_NOUN_WORDS.has(w) || (w.endsWith('ly') && !LY_NOUN_EXCEPTIONS.has(w)))) return false;
  }
  return true;
}

function splitCommaClauses(seg: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let idx = seg.indexOf(','); idx >= 0; idx = seg.indexOf(',', idx + 1)) {
    if (idx + 1 >= seg.length || !/\s/.test(seg[idx + 1]!)) continue;
    const right = seg.slice(idx + 1).trim();
    if (!right) continue;
    if (COMMA_RIGHT_NON_IMPERATIVE_CLAUSE_RE.test(right)) {
      const piece = seg.slice(start, idx).trim();
      if (piece) out.push(piece);
      start = idx + 1;
      continue;
    }
    const imp = COMMA_RIGHT_IMPERATIVE_RE.exec(right);
    if (!imp) continue;
    const coord = (imp[1] ?? '').toLowerCase();
    const polite = (imp[2] ?? '').toLowerCase();
    if (!polite && (coord === '' || coord === 'and')) {
      const body = coord ? right.slice(coord.length).trimStart() : right;
      const nextComma = body.indexOf(',');
      const itemText = (nextComma >= 0 ? body.slice(0, nextComma) : body).trim();
      const restAfterItem = nextComma >= 0 ? body.slice(nextComma) : '';
      const left = seg.slice(start, idx).trim();
      const restRight = restAfterItem ? restAfterItem.slice(1).trim() : '';
      const isMiddleSerialListItem = coord === '' && nextComma >= 0 && SERIAL_LIST_CONTINUATION_RE.test(restAfterItem);
      const isFinalSerialListItem = coord === 'and' && left.includes(',') && (
        !restAfterItem
        || CONTRASTIVE_TAIL_COMMA_RE.test(restAfterItem)
        || COMMA_RIGHT_IMPERATIVE_RE.test(restRight)
        || COMMA_RIGHT_NON_IMPERATIVE_CLAUSE_RE.test(restRight)
      );
      if ((isMiddleSerialListItem || isFinalSerialListItem) && isBareCompoundNounListItem(itemText)) {
        continue;
      }
    }
    const piece = seg.slice(start, idx).trim();
    if (piece) out.push(piece);
    start = idx + 1;
  }
  const tail = seg.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function splitMajorClausesLinear(text: string): string[] {
  // Strict O(N) single-pass splitter (ReDoS-immune on 8KB+ dots/spaces):
  // splits on ';', '\n', spaced em/en dashes, sentence-ending '.'/'!' before whitespace/end
  // (preserving URLs/filenames like example.org or report.md), and '?' (keeping '?' attached).
  const len = text.length;
  const out: string[] = [];
  let start = 0;
  let i = 0;
  const pushSlice = (end: number) => {
    const seg = text.slice(start, end).trim();
    if (seg) out.push(seg);
  };
  const isWs = (code: number) => code === 32 || code === 9 || code === 13 || code === 10;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 59 /* ; */ || ch === 10 /* \n */) {
      pushSlice(i);
      i++;
      start = i;
      continue;
    }
    if (ch === 63 /* ? */) {
      let j = i + 1;
      while (j < len && text.charCodeAt(j) === 63) j++;
      if (j === len || isWs(text.charCodeAt(j))) {
        pushSlice(j);
        i = j;
        start = i;
        continue;
      }
      i = j;
      continue;
    }
    if (ch === 46 /* . */ || ch === 33 /* ! */) {
      let j = i + 1;
      while (j < len && (text.charCodeAt(j) === 46 || text.charCodeAt(j) === 33)) j++;
      if (j === len || isWs(text.charCodeAt(j))) {
        pushSlice(i);
        i = j;
        start = i;
        continue;
      }
      i = j;
      continue;
    }
    if ((ch === 0x2014 /* — */ || ch === 0x2013 /* – */) && i > 0 && isWs(text.charCodeAt(i - 1)) && i + 1 < len && isWs(text.charCodeAt(i + 1))) {
      pushSlice(i);
      i++;
      start = i;
      continue;
    }
    i++;
  }
  pushSlice(len);
  return out;
}

function splitIntoClauses(text: string): string[] {
  const major = splitMajorClausesLinear(text);
  const out: string[] = [];
  for (const seg of major) {
    if (seg.length > 600 || !seg.includes(',') || CONTRASTIVE_LEAD_PREFIX_RE.test(seg)) {
      out.push(seg);
      continue;
    }
    out.push(...splitCommaClauses(seg));
  }
  return out;
}

const SUBJECTLESS_DECL_NEG_RE = new RegExp(
  '^(?:'
  + '(?:have|has)\\s+(?:already\\s+)?' + REJECTION_ACTIVE_PREDICATE
  + '|would\\s+rather\\s+not'
  + '|do\\s+not\\s+(?:want|need|intend|plan)\\s+to'
  + '|(?:am|are|is)\\s+not\\s+(?:interested\\s+in|looking\\s+(?:to|for)|asking\\s+(?:you\\s+)?(?:to|for)|planning\\s+(?:to|on)|going\\s+to|trying\\s+to)'
  + ')\\s+\\S',
  'i',
);

function isRejectionOrCancellationClause(clause: string): boolean {
  if (clause.length > 600) return false;
  const core = clause.replace(CLAUSE_COORD_PREFIX_RE, '').trim();
  if (!core || core.endsWith('?')) return false;
  if (INTERROGATIVE_LEAD_RE.test(core) && !SUBJECTLESS_DECL_NEG_RE.test(core)) return false;
  if (LEADING_TASK_IMPERATIVE_RE.test(core)) return false;
  return CONTRASTIVE_REJECTION_CLAUSE_RE.test(core);
}

function stripDeferralOrProhibitiveFromClause(clause: string): { kept: string; removed: string } | null {
  if (clause.length > 600) return null;
  const core = clause.replace(CLAUSE_COORD_PREFIX_RE, '').trim();
  if (!core || core.endsWith('?')) return null;
  if (STOP_PREVENT_FROM_RE.test(core)) return null;
  if (!DEFERRAL_OR_PROHIB_CLAUSE_RE.test(core)) return null;
  const goalMatch = POSITIVE_GOAL_TAIL_RE.exec(core);
  if (goalMatch && goalMatch.index > 0) {
    return {
      removed: core.slice(0, goalMatch.index).trim(),
      kept: core.slice(goalMatch.index).trim(),
    };
  }
  return { removed: core, kept: '' };
}

export function stripContrastiveNonActionClauses(
  text: string,
  opts?: { hadPriorNegation?: boolean },
): { text: string; prohibited: string } {
  if (!text || typeof text !== 'string') return { text, prohibited: '' };
  const clauses = splitIntoClauses(text);
  if (clauses.length === 0) return { text, prohibited: '' };

  const removed: string[] = [];
  const surviving: string[] = [];

  for (const rawClause of clauses) {
    let cur = rawClause;
    const leadMatch = CONTRASTIVE_LEAD_PREFIX_RE.exec(cur);
    if (leadMatch) {
      removed.push(leadMatch[0].trim());
      cur = cur.slice(leadMatch[0].length).trim();
      if (!cur) continue;
    }
    const deferralRes = stripDeferralOrProhibitiveFromClause(cur);
    if (deferralRes) {
      if (deferralRes.removed) removed.push(deferralRes.removed);
      if (deferralRes.kept) surviving.push(deferralRes.kept);
      continue;
    }
    if (isRejectionOrCancellationClause(cur)) {
      removed.push(cur);
      continue;
    }
    surviving.push(cur);
  }

  // Two-clause delegation / external-ownership framing: if a rejection/deferral/prohibition
  // clause was stripped (here or in stripNegatedClausesDetailed) and NO surviving clause carries
  // a positive task imperative or question, also strip purely declarative external-ownership or
  // status-quo companion clauses so domain nouns in clause 1 cannot trigger retrieval.
  const hadNonAction = removed.length > 0 || Boolean(opts?.hadPriorNegation);
  const finalSurviving: string[] = [];
  if (hadNonAction && !ACTION_TASK_OVERRIDE_RE.test(text)) {
    const hasPositiveTaskClause = surviving.some((c) => {
      const core = c.replace(CLAUSE_COORD_PREFIX_RE, '').trim();
      return core.includes('?') || LEADING_TASK_IMPERATIVE_RE.test(core);
    });
    for (const c of surviving) {
      const core = c.replace(CLAUSE_COORD_PREFIX_RE, '').trim();
      if (!hasPositiveTaskClause && !INTERROGATIVE_LEAD_RE.test(core) && EXTERNAL_OWNERSHIP_CLAUSE_RE.test(core)) {
        removed.push(c);
      } else {
        finalSurviving.push(c);
      }
    }
  } else {
    finalSurviving.push(...surviving);
  }

  if (removed.length === 0) return { text, prohibited: '' };
  return {
    text: finalSurviving.join(' ; ').replace(/\s+/g, ' ').trim(),
    prohibited: removed.join(' ; '),
  };
}

// Business/enterprise procurement compounds that must NOT be confused with consumer shopping.
const BUSINESS_PROCUREMENT_COMPOUND_RE = /\b(?:purchase\s+orders?|po\s+numbers?|media\s+buy|ad\s+buy|buy[- ]in|buyout|buyback)\b/i;

// Domain-agnostic commercial/retail buying/shopping structure (zero enumerated consumer products).
const COMMERCE_DIRECT_VERB_RE = /(?:^(?:please\s+)?(?:buy|purchase)\s+(?:a|an|the|some|this|that|my|our|new|cheap|budget|affordable|good|best)\b|\b(?:where\s+(?:can|could|should|do|to)\s+(?:i\s+)?(?:buy|order|purchase|get|shop\s+for)|(?:want|looking|need|trying|planning)\s+to\s+(?:buy|purchase|shop\s+for|order)|(?:worth|before|thinking\s+of)\s+(?:buying|purchasing)|shop\s+for|shopping\s+for|online\s+shopping)\b)/i;
const COMMERCE_PRICE_DEAL_REVIEW_RE = /\b(?:coupon\s+code|promo\s+code|discount\s+code|voucher\s+code|(?:under|below|less\s+than)\s+\$\d+|budget\s+of\s+\$\d+|price\s+comparison|pricing\s+comparison|pricing\s+per\s+[a-z]+|price\s+match|free\s+shipping|in\s+stock|retail\s+(?:price|store|reviews?)|(?:one|two|three|four|five|\d)[- ]star\s+reviews?|customer\s+reviews?|product\s+reviews?|buyer(?:'s)?\s+guide|gift\s+(?:ideas?|guide|for\s+a)|retainer\s+packages?|(?:prepaid|no[- ]contract|monthly|mobile|wireless|cell\s+phone|insurance|streaming|broadband|internet)\s+plans?)\b/i;
const COMMERCE_RECOMMENDATION_LEAD_RE = /^(?:(?:what(?:'s|\s+is|\s+are)\s+(?:the\s+)?)?(?:best|cheapest|most\s+affordable|top[- ]rated|recommended|good\s+budget)\s+|compare\s+)/i;
const COMMERCE_MARKET_CUE_RE = /\b(?:to\s+buy|buying|purchasing|price|pricing|cheap|cheapest|affordable|(?:best|cheapest|good|top|tight|low|on\s+a)\s+budget|deal|deals|discount|sale|reviews?|ratings?|comparison|products?|gift|brands?|vendors?|carriers?|stores?|retailers?|packages?|subscriptions?|plans?|warranty|shipping|deliver(?:y|ed)|under\s+\$|\$\d+|online)\b/i;

// General creation / engineering / file-artifact override preserving legitimate mixed-intent turns.
const MIXED_CREATION_OVERRIDE_RE = /\b(?:design(?:ing)?|engineer(?:ing)?|build(?:ing)?|prototyping|architect(?:ing)?|calculat(?:e|ing)|comput(?:e|ing)|simulat(?:e|ing)|analy[sz](?:e|ing)|audit(?:ing)?|verif(?:y|ying)|implement(?:ing)?|debug(?:ging)?|refactor(?:ing)?|extract(?:ing)?|scrap(?:e|ing)|web\s+crawl|crawl(?:ing)?\s+(?:a|the|this|my|our|urls?|pages?|sites?|newsletters?|docs?|links?)|export(?:ing)?|render(?:ing)?|generat(?:e|ing)|creat(?:e|ing)|draft(?:ing)?|writ(?:e|ing)|produc(?:e|ing)|format(?:ting)?|chart(?:ing)?|plot(?:ting)?|benchmark(?:ing)?|remind\s+me\s+to|html|pdf|svg|csv|json|docx|pptx|xlsx|markdown|spreadsheet|slide\s+deck|diagram|webpage|web\s+page|mechanism|linkage|load\s+path|stability\s+check|reaction\s+forces?|tipping|tolerance\s+stack|dfmea|thermal\s+resistance)\b/i;

// An anti-trigger that is only a price limit, such as "under $".
const PRICE_LIMIT_TRIGGER_RE = /^(?:under|below|less\s+than)\s+\$$/i;
// Words in a skill's own name or triggers that make a price or seller question its subject.
const COMMERCIAL_TOPIC_RE = /^(?:pric|cost|vendor|sourc|procur|distribut|stock|leadtim|contract|liabil|msa$|nda$|agreement|clause|penalt|legal|invoic|tax|insur|negoti|budget|margin|revenu|ltv$|cac$|decis|scor)/i;

/** The turn act for the text being scored. */
export type ScoredTurn = Omit<TurnActResult, 'residual'> & {
  /** The scored text is the previous message, read only for what the current work is about. */
  subjectOnly?: boolean;
};

export function classifyTurnAct(cleanedText: string): TurnActResult {
  return classifyTurnActWith(cleanedText, {
    splitMajor: splitMajorClausesLinear,
    leadingTaskVerb: LEADING_TASK_IMPERATIVE_RE,
    thing: new RegExp(BUSINESS_PROCUREMENT_COMPOUND_RE.source, 'gi'),
    replacePaths: replaceInlineWorkspacePaths,
  });
}

const asksForWork = (turn: ScoredTurn, text: string): boolean =>
  turn.act === 'task' || turn.act === 'mixed' || (turn.act === 'unknown' && CREATION_ARTIFACT_RE.test(text));

/** True when the turn asks only for a purchase. When no clause states work, the word-level check decides on what is left after the purchase. */
export function isPurchaseOnly(turn: ScoredTurn, cleanedText: string): boolean {
  return turn.act === 'acquire' || (turn.act !== 'task' && !turn.taskText && hasCommerceWords(cleanedText));
}

/** True when the text asks only for a purchase: buying, choosing between products, or judging a price (FM-5a). */
export function hasCatalogCommerceIntent(cleanedText: string): boolean {
  if (!cleanedText) return false;
  const turn = classifyTurnAct(cleanedText);
  return isPurchaseOnly(turn, turn.residual);
}

/** Shopping words anywhere without creation words anywhere. */
export function hasCommerceWords(cleanedText: string): boolean {
  const sanitized = cleanedText.replace(BUSINESS_PROCUREMENT_COMPOUND_RE, ' ');
  const isCommerce = COMMERCE_DIRECT_VERB_RE.test(sanitized)
    || COMMERCE_PRICE_DEAL_REVIEW_RE.test(sanitized)
    || (COMMERCE_RECOMMENDATION_LEAD_RE.test(sanitized) && COMMERCE_MARKET_CUE_RE.test(sanitized));
  if (!isCommerce) return false;
  if (MIXED_CREATION_OVERRIDE_RE.test(cleanedText)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// FM-4: Positive Multi-Signal Domain-Frame Coherence (Zero Blacklists, Zero Per-Skill Overrides)
// ---------------------------------------------------------------------------

// Identifies physical / mechanical / electrical engineering skills purely from their own catalog metadata.
const PHYSICAL_ENGINEERING_SKILL_RE = /\b(?:mech|hardware|rigid[- ]body|static\s+equilibrium|overturning|kinematics|grübler|grubler|pcb|printed\s+circuit|schematic|gerber|dfmea|fmea|heat\s+transfer|heatsink|emc\b|emi\b|injection\s+molding|sheet\s+metal|mechanical\s+design|machine\s+design|structural\s+fea|finite\s+element|fatigue\s+life|battery\s+management|circuit\s+board|cad\b|tolerance\s+stack|cmos\s+image\s+sensor|photodiode|asme\s+y14|engineering\s+blueprint|embedded\s+systems|microcontroller|signal\s+integrity|power\s+integrity|electronics|linkage|mechanism)\b/i;

// Positive physical-engineering coherence anchors: engineering numeric units OR physical/EE discipline vocabulary.
const ENGINEERING_UNIT_RE = /\b\d+(?:\.\d+)?\s*(?:mm|cm|um|µm|in|ft|m\/s|n|kn|nm|n·m|mpa|gpa|kpa|psi|ksi|kg|g|lb|lbs|oz|w|mw|kw|v|mv|kv|a|ma|ua|µa|ohm|ohms|Ω|hz|khz|mhz|ghz|°c|degc|k\/w|c\/w|pf|nf|uf|µf|uh|mh|awg|mil|mils|rpm|deg(?:rees?)?|rad)\b/i;
const PHYSICAL_DISCIPLINE_ANCHOR_RE = /\b(?:force|forces|torque|moment|cantilever|beam|truss|shaft|gear|gears|bearing|bearings|bolt|bolts|fastener|fasteners|screw|screws|weld|welds|hinge|hinges|linkage|four[- ]bar|grübler|grubler|dof\b|pinch|entrapment|clearance|overturn(?:s|ing|ed)?|tip(?:s|ping|ped)?\s+(?:over|backward|forward|out)|center\s+of\s+gravity|centroid|support\s+polygon|reaction|shear|bending|buckling|fatigue|yield\s+stress|tensile|pull[- ]?out|deflection|stiffness|friction|tolerance|chamfer|fillet|enclosure|housing|chassis|bracket|actuator|motor|servo|stepper|kinematics|mechanism|dfmea|fmea|failure\s+modes?|dfm\b|cad\b|fea\b|fem\b|finite\s+element|solidworks|freecad|openscad|kicad|gerber|pcb\b|schematic|trace|traces|via|vias|stackup|impedance|heatsink|convection|conduction|radiation|thermal\s+(?:resistance|dissipation|margin|path|via)|junction\s+temperature|mosfet|bjt|igbt|op[- ]amp|capacitor|inductor|resistor|diode|regulator|oscillator|microcontroller|mcu\b|fpga\b|uart|spi\b|i2c\b|can\s+bus|adc\b|dac\b|emc\b|emi\b|esd\b|ground\s+plane|decoupling|shielding|bms\b|lithium|photodiode|cmos|lens|molding|machining|cnc\b|tooling|calibration|bench\s+test|sheet\s+metal|3d\s+print|extrusion|aluminum|steel|brass|nylon|titanium|granite|pla\b|abs\b|petg|fr4|bom\b|moq\b|lead\s+times?|hardware\s+build|manufacturing|mouser|digikey|oscilloscope|multimeter|soldering|assembly|structural|mechanical|ergonomic|hazard|telescoping|fingers?\s+(?:caught|trapped|pinched)|weibull|mtbf|gd&t|asme\s+y14|datum|shop\s+drawing|engineering\s+drawing|orthographic|blueprint|drafting|specification\s+sheet|battery|batteries|contactor|contactors|voltage|coulomb|state[- ]of[- ]charge|firmware|bootloader|gpio\b|crosstalk|stripline|microstrip|transmission[- ]line|s[- ]parameters?|inductance|dielectric|insertion[- ]loss|auxiliary\s+view|projection\s+symbol|dimension\s+scheme|machinist|mating\s+connector|production\s+volume|pilot\s+quantit(?:y|ies))\b/i;

// Contradictory pure software / web / cloud / networking macro-domain signals (veto physical-engineering skills when NO physical anchor co-occurs).
const PURE_SOFTWARE_INFRA_RE = /\b(?:css|html|dom\b|flexbox|react\b|vue\b|svelte\b|tailwind|javascript|typescript|python|golang|rust|java\b|c\+\+|npm\b|pnpm\b|yarn\b|webpack|vite\b|nginx|apache|haproxy|kubernetes|k8s\b|docker|terraform|bgp\b|dns\b|http\b|cors\b|graphql|sql\b|postgres|postgresql|mysql|sqlite|supabase|redis|mongodb|sre\b|site\s+reliability|pagerduty|saas\b|aws\b|gcp\b|azure\b|linux\s+server|systemd|kernel\s+logs?|load\s+balancer|reverse\s+proxy|service\s+mesh|wi-?fi\s+mesh|finite\s+state\s+machine|lapack)\b/i;

export interface CandidateDomainMeta {
  id: string;
  name: string;
  summary: string;
}

/**
 * True ONLY when all matched stems (>= 2) collapse into a SINGLE compound-split raw query word
 * (e.g. "javascript" -> ["javascript","java","script"], "github" -> ["github","git","hub"],
 * "wi-fi" -> ["wi","fi"], "macos" -> ["macos","mac","os"]). Never fires on query expansions or
 * multi-word matches because any stem outside that single raw word returns false.
 */
function isCompoundSplitSingleWordCollision(cleanedText: string, matchedTerms: readonly string[]): boolean {
  const normStems = [...new Set(matchedTerms.map(t => t.toLowerCase().trim()).filter(t => t.length >= 2))];
  if (normStems.length < 2) return false;
  const rawWords = cleanedText.toLowerCase().match(/[a-z0-9]+(?:[-'][a-z0-9]+)*/g) ?? [];
  const coveringWords = new Set<string>();
  for (const s of normStems) {
    const matchers = rawWords.filter(w => {
      const flat = w.replace(/[-']/g, '');
      return flat === s || flat.startsWith(s) || (s.length >= 2 && flat.includes(s));
    });
    if (matchers.length === 0) return false; // expansion / non-literal stem -> not a compound-split collision
    if (matchers.length === 1) coveringWords.add(matchers[0]!);
    else {
      // Check if there is a single word that already covers every stem
      let covered = false;
      for (const cw of coveringWords) {
        const flat = cw.replace(/[-']/g, '');
        if (flat === s || flat.startsWith(s) || flat.includes(s)) { covered = true; break; }
      }
      if (!covered) coveringWords.add(matchers[0]!);
    }
    if (coveringWords.size > 1) return false;
  }
  return coveringWords.size === 1;
}

/**
 * Strictly lexical, catalog-wide, zero-memorization FM-4 (positive multi-signal domain-frame
 * coherence) + FM-5 (domain-agnostic commerce & non-action framing) precision veto.
 */
export function evaluateCatalogDomainAndCommerceVeto(
  meta: CandidateDomainMeta,
  cleanedText: string,
  opts: {
    explicit: boolean;
    hasNameOrTriggerHit?: boolean;
    nameOrTriggerTerms?: readonly string[];
    /** Found by its embedding, with no matched name or trigger word. */
    semanticOnly?: boolean;
    matchRatio?: number;
    hasFailureModeMatch?: boolean;
    matchedTerms?: readonly string[];
    /** Precomputed purchase check for the turn; `weak` when only a price or seller question says so. */
    purchase?: { only: boolean; weak: boolean };
  },
): { vetoed: boolean; reason?: ApplicabilityVetoReason; matched?: string[] } {
  if (opts.explicit || !cleanedText) return { vetoed: false };

  // 1. FM-5b: Structural non-action / reported-speech / out-of-scope framing vetoes workflow activation.
  if (hasNonActionFraming(cleanedText)) {
    return { vetoed: true, reason: 'non_action_framing', matched: ['non-action framing'] };
  }

  // 2. FM-5a: Domain-agnostic consumer commerce-vs-creation veto across all skills.
  let purchase = opts.purchase;
  if (!purchase) {
    const turn = classifyTurnAct(cleanedText);
    purchase = { only: isPurchaseOnly(turn, turn.residual), weak: turn.weak };
  }
  const topicTerms = opts.semanticOnly ? `${meta.name} ${meta.summary}`.match(/[a-z]+/gi) ?? [] : opts.nameOrTriggerTerms;
  const ownTopic = purchase.only && purchase.weak && (topicTerms
    ? topicTerms.some(t => COMMERCIAL_TOPIC_RE.test(t))
    : !hasCommerceWords(cleanedText));
  if (purchase.only && !ownTopic) {
    return { vetoed: true, reason: 'commerce_intent', matched: ['consumer commerce'] };
  }

  // 3. FM-4a (Path A): Positive physical-engineering domain-frame coherence.
  // Any skill whose own catalog metadata declares physical/mechanical/electrical engineering
  // requires either positive physical-engineering coherence (discipline term, engineering unit,
  // or verified Check-B failure mode) OR a multi-term non-compound-split match against the
  // skill's own declared name/triggers without contradictory software/infra signals.
  const metaText = `${meta.id.replace(/[-_]+/g, ' ')} ${meta.name} ${meta.summary}`;
  if (PHYSICAL_ENGINEERING_SKILL_RE.test(metaText) && !opts.hasFailureModeMatch) {
    const hasPhys = ENGINEERING_UNIT_RE.test(cleanedText) || PHYSICAL_DISCIPLINE_ANCHOR_RE.test(cleanedText);
    const hasSoftwareContra = PURE_SOFTWARE_INFRA_RE.test(cleanedText);
    const hasMultiTermNameOrTriggerHit = opts.nameOrTriggerTerms !== undefined
      ? (
          opts.nameOrTriggerTerms.length >= 2
          && !isCompoundSplitSingleWordCollision(cleanedText, opts.nameOrTriggerTerms)
          && (
            opts.nameOrTriggerTerms.length >= 3
            || opts.matchRatio === undefined
            || opts.matchRatio >= 1.0
          )
        )
      : false;
    if (!hasPhys && (hasSoftwareContra || !hasMultiTermNameOrTriggerHit)) {
      return {
        vetoed: true,
        reason: 'domain_incoherent',
        matched: [hasSoftwareContra ? 'software/infra without physical anchor' : 'no physical-engineering domain anchor'],
      };
    }
  }

  // 4. FM-4b (Path A): Skill-agnostic single-raw-word incidental collision guard.
  // When a non-explicit candidate has ZERO name hits, ZERO trigger hits, and ZERO verified
  // failure-mode matches, compound tokenizer splits (e.g. "javascript" -> 3 stems, "github" -> 3 stems,
  // "wi-fi" -> 2 stems) must not push a single incidental word past BM25F gates.
  if (
    opts.hasNameOrTriggerHit === false
    && !opts.hasFailureModeMatch
    && opts.matchedTerms
    && isCompoundSplitSingleWordCollision(cleanedText, opts.matchedTerms)
  ) {
    return { vetoed: true, reason: 'domain_incoherent', matched: ['compound-split single-word collision'] };
  }

  return { vetoed: false };
}
