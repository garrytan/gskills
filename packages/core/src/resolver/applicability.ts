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

export const TURN_CONSTRAINTS_MAX = 12;
export const TURN_CONSTRAINT_CHARS_MAX = 40;
export const TOPIC_HASHES_MAX = 24;

const EXPLICIT_SNAKE_CONSTRAINT_RE = /\b((?:read|status|draft|local|inspect|summary|dry_run)_only|dry_run|(?:no|not|respect|require|only|never|keep|preserve|redact|bound)_[a-z][a-z0-9_]{1,34})\b/gi;
const NL_CONSTRAINT_RULES: readonly { re: RegExp; tag: string }[] = [
  { re: /\bread[-\s]+only\b/i, tag: 'read_only' },
  { re: /\bstatus[-\s]+only\b/i, tag: 'status_only' },
  { re: /\binspect[-\s]+only\b/i, tag: 'inspect_only' },
  { re: /\bsummary[-\s]+only\b/i, tag: 'summary_only' },
  { re: /\bdry[-\s]+run(?:\s+only)?\b/i, tag: 'dry_run_only' },
  { re: /\blocal[-\s]+only\b/i, tag: 'local_only' },
  { re: /\bdraft[-\s]+only\b/i, tag: 'draft_only' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:buy|purchase)|without\s+(?:buying|purchasing)|no\s+purchases?)\b/i, tag: 'no_purchase' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+download|without\s+downloading|no\s+downloads?)\b/i, tag: 'no_download' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:send|email)|without\s+(?:sending|emailing)|no\s+(?:sends?|emails?))\b/i, tag: 'no_send' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+delete|without\s+deleting|no\s+delet(?:e|es|ion))\b/i, tag: 'no_delete' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+publish|without\s+publishing|no\s+publish(?:ing)?)\b/i, tag: 'no_publish' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+deploy|without\s+deploying|no\s+deploys?)\b/i, tag: 'no_deploy' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+merge|without\s+merging|no\s+merges?)\b/i, tag: 'no_merge' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+overwrite|without\s+overwriting|no\s+overwrites?)\b/i, tag: 'no_overwrite' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+execute|without\s+executing|no\s+execution)\b/i, tag: 'no_execute' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+checkout|no\s+checkout)\b/i, tag: 'no_checkout' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+submit|without\s+submitting|no\s+form\s+submit)\b/i, tag: 'no_form_submit' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:push|force\s+push)|without\s+pushing|no\s+push(?:es)?)\b/i, tag: 'no_push' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:edit|modify)|without\s+(?:editing|modifying)|no\s+edits?)\b/i, tag: 'no_edit' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+write|without\s+writing|no\s+writes?)\b/i, tag: 'no_write' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+export|without\s+exporting|no\s+exports?)\b/i, tag: 'no_export' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+upload|without\s+uploading|no\s+uploads?)\b/i, tag: 'no_upload' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+share|without\s+sharing|no\s+sharing)\b/i, tag: 'no_share' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+commit|without\s+committing|no\s+commits?)\b/i, tag: 'no_commit' },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:approve|sign[-\s]?off)|without\s+(?:approving|signing[-\s]?off)|no\s+(?:approval|sign[-\s]?off))\b/i, tag: 'no_approval_signoff' },
  { re: /\brespect\s+robots(?:\.txt)?\b/i, tag: 'respect_robots' },
];
const CONSTRAINT_TAG_VALID_RE = /^[a-z][a-z0-9_]{1,39}$/;

/**
 * Extract normalized, non-PII turn-scoped user constraint tags (enum/snake_case tokens only;
 * NEVER raw prompt text). Bounded to TURN_CONSTRAINTS_MAX tags.
 */
export function extractTurnConstraints(rawMessage: string): string[] {
  if (!rawMessage || typeof rawMessage !== 'string') return [];
  const norm = rawMessage.normalize('NFKC');
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (tag: string) => {
    if (found.length >= TURN_CONSTRAINTS_MAX) return;
    const low = tag.toLowerCase();
    if (!CONSTRAINT_TAG_VALID_RE.test(low) || seen.has(low)) return;
    seen.add(low);
    found.push(low);
  };
  EXPLICIT_SNAKE_CONSTRAINT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EXPLICIT_SNAKE_CONSTRAINT_RE.exec(norm)) !== null) {
    if (m[1]) add(m[1]);
  }
  for (const rule of NL_CONSTRAINT_RULES) {
    if (rule.re.test(norm)) add(rule.tag);
  }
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
  for (const tok of norm.split(/[^a-z0-9]+/)) {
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
  const norm = rawMessage.normalize('NFKC').toLowerCase();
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
 * Negation-safe offline syntactic classifier for explicit active-task lifecycle intents.
 * Uses verb-frame rules rather than closed domain-noun whitelists; interrogative status
 * questions (e.g. "did it stop?", "is it paused?") return null.
 */
export function classifyTaskLifecycleIntent(rawMessage: string): 'cancel' | 'pause' | 'retry' | null {
  if (!rawMessage) return null;
  const norm = rawMessage.normalize('NFKC').trim();
  if (!norm || norm.length > 400) return null;
  const isQuestion = norm.endsWith('?') && QUESTION_START_RE.test(norm);
  if (!isQuestion) {
    // Explicit hard-cancel verbs/idioms/read-only delegation win over "pause" (e.g. "pause and cancel ...");
    // "stop for now" still hits pause before generic "stop ...".
    if (
      matchNonNegatedLifecycle(norm, CANCEL_HARD_VERB_RE)
      || matchNonNegatedLifecycle(norm, CANCEL_IDIOM_RE)
      || matchNonNegatedLifecycle(norm, DELEGATE_STATUS_ONLY_RE)
    ) {
      return 'cancel';
    }
    if (matchNonNegatedLifecycle(norm, PAUSE_INTENT_RE)) return 'pause';
    if (matchNonNegatedLifecycle(norm, CANCEL_STOP_VERB_FRAME_RE)) return 'cancel';
  }
  if (matchNonNegatedLifecycle(norm, RETRY_INTENT_RE)) return 'retry';
  return null;
}

const PIVOT_CONNECTOR_RE = /(?:(?:^|[.!?;—–-]\s*|\s*,\s*)(?:do\s+this|handle\s+this|run\s+this|execute\s+this|please\s+(?:do|run|handle|execute|pivot\s+and\s+execute)|switch\s+(?:over\s+)?(?:and\s+(?:run|do|execute|handle)|to)|pivot\s+(?:and\s+(?:execute|run|do|handle)|to)|instead\b[,:]?|now\s+(?:i\s+need\s+you\s+to|please|do|run|handle|execute)|on\s+a\s+(?:totally\s+)?new\s+track[,:]?)|\s+(?:and|but)\s+(?:instead\b[,:]?|switch\s+(?:over\s+)?(?:and\s+(?:run|do|execute|handle)|to)|pivot\s+(?:and\s+(?:execute|run|do|handle)|to)))/i;
const CANCEL_CLAUSE_LEAD_RE = /\b(?:stop\s+(?:doing|working|that|this|the)\b|cancell?(?:ing|ed)?|abort(?:ing|ed)?|halt(?:ing|ed)?|abandon(?:ing|ed)?|terminat(?:e|ing|ed)|cease|call(?:ing)?\s+off|shut(?:ting)?\s+down|kill(?:ing|ed)?|forget\s+about|never\s+mind|scrap(?:ping|ped)?|drop(?:ping|ped)?)\b/i;
const PIVOT_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'to', 'of', 'in', 'on', 'for', 'with', 'this', 'that', 'it', 'them',
  'now', 'please', 'instead', 'do', 'run', 'handle', 'execute', 'switch', 'over', 'pivot', 'new', 'fresh',
  'task', 'job', 'work', 'workflow', 'something', 'different', 'need', 'you', 'me', 'my', 'our', 'i', 'totally', 'track',
]);

/**
 * Detect a compound cancel-and-pivot turn ("Stop doing X and cancel it. Do this instead: Y").
 * Returns ONLY the fresh replacement/pivot clause when a standalone, non-anaphoric, non-status
 * replacement request follows an explicit cancel clause; returns null for standalone cancels so
 * standalone cancellation always fails closed with a tombstone.
 */
export function extractCancelAndPivotClause(rawMessage: string): string | null {
  if (!rawMessage) return null;
  const norm = rawMessage.normalize('NFKC').trim().slice(0, 8192);
  if (!norm) return null;
  if (!CANCEL_CLAUSE_LEAD_RE.test(norm)) return null;

  // Split into clauses on sentence punctuation / semicolons / em-dashes
  const parts = norm
    .split(/(?:[.!?;]+\s+|\s+[—–]\s+|\s+--\s+)/)
    .map((p) => p.trim())
    .filter(Boolean);

  let pivotCandidate = '';
  if (parts.length >= 2) {
    // Find first clause that does NOT look purely like the cancel/negation clause
    const tailParts: string[] = [];
    let passedCancel = false;
    for (const part of parts) {
      const isCancelPart = CANCEL_CLAUSE_LEAD_RE.test(part) || /^do\s+not\s+continue\b/i.test(part);
      if (!passedCancel && isCancelPart) {
        passedCancel = true;
        continue;
      }
      if (passedCancel && isCancelPart && tailParts.length === 0) continue;
      if (passedCancel) tailParts.push(part);
    }
    pivotCandidate = tailParts.join('. ').trim();
  }

  // Also support single-sentence pivot connectors like "Call off X, switch over and run Y"
  if (!pivotCandidate) {
    const m = PIVOT_CONNECTOR_RE.exec(norm);
    if (m && m.index > 6) {
      const before = norm.slice(0, m.index).trim();
      const after = norm.slice(m.index).replace(/^(?:[.!?;,:\s—–-]+|\s*(?:and|but)\s+)/i, '').trim();
      if (CANCEL_CLAUSE_LEAD_RE.test(before) && after.length >= 12) {
        pivotCandidate = after;
      }
    }
  }

  if (!pivotCandidate || pivotCandidate.length < 12) return null;
  // Strip leading pivot introducer ("Do this instead:", "Instead, please...", "Switch over and run:")
  const cleaned = pivotCandidate
    .replace(/^(?:(?:instead|now|on\s+a\s+(?:totally\s+)?new\s+track)[,:\s]+)?(?:(?:please\s+)?(?:do\s+this|handle\s+this|run\s+this|execute\s+this|switch\s+(?:over\s+)?(?:and\s+(?:run|do|execute|handle)|to)|pivot\s+(?:and\s+(?:execute|run|do|handle)|to)|now\s+i\s+need\s+you\s+to\s+(?:handle|do|run|execute))\s*(?:this\s+)?(?:fresh\s+task\s+|something\s+different\s+)?(?:instead\s*)?[:,-]?\s*)/i, '')
    .trim();
  const finalClause = cleaned.length >= 10 ? cleaned : pivotCandidate;

  // Fail closed if the remainder is still a cancel/pause/retry/status/stay-cancelled/non-directive clause!
  if (classifyTaskLifecycleIntent(finalClause) !== null) return null;
  if (isStatusFollowUpQuestion(finalClause)) return null;
  if (isStayCancelledOrNoRestartTurn(finalClause)) return null;
  if (isNonDirectivePostCancelTurn(finalClause)) return null;
  // Reject pure declarative observation tails ("Instead the dashboard numbers look wrong...") that
  // lack an explicit request frame or leading imperative verb (after stripping leading transition adverbs).
  const corePivotClause = finalClause
    .replace(/^(?:(?:instead|now|next|actually|on\s+a\s+(?:totally\s+)?new\s+track)[,:\s]+)+/i, '')
    .trim();
  if (!corePivotClause || (!PIVOT_REQUEST_FRAME_RE.test(corePivotClause) && DECLARATIVE_SUBJECT_LEAD_RE.test(corePivotClause))) {
    return null;
  }

  // Require substantive non-stopword domain content tokens so vague anaphoric tails ("do it instead",
  // "continue with that") fail closed while concrete new-topic requests (regardless of verb) succeed.
  const contentTokens = (finalClause.toLowerCase().match(/[a-z0-9][a-z0-9_-]{1,}/g) ?? [])
    .filter((t) => !PIVOT_STOPWORDS.has(t));
  if (contentTokens.length < 3) return null;
  if (contentTokens.length < 6) {
    if (isAnaphoricContinuationAttempt(finalClause) && !NEW_TOPIC_VERB_RE.test(finalClause)) return null;
    if (isContextualAnaphoricFollowUp(finalClause)) return null;
  }

  return finalClause;
}

const ANAPHORIC_RESUME_STOPWORDS = new Set([
  ...PIVOT_STOPWORDS,
  'continue', 'resume', 'restart', 'unpause', 'retry', 'reopen', 'keep', 'going', 'running', 'carry',
  'pick', 'back', 'up', 'start', 'move', 'forward', 'proceed', 'ahead', 'wrap', 'finish', 'complete',
  'previous', 'prior', 'earlier', 'current', 'last', 'before', 'left', 'off', 'where', 'we', 'from',
  'ask', 'request', 'standalone', 'scratch', 'brand', 'explicit', 'explicitly', 'separate', 'completely', 'right',
  'changed', 'mind', 'second', 'thought', 'again', 'anyway', 'still', 'just', 'go', 'with', 'about', 'that', 'those', 'these',
]);

const PIVOT_REQUEST_FRAME_RE = /^(?:(?:please|kindly|go\s+ahead\s+and)[,\s]+|\/[a-z]|(?:can|could|would)\s+you\b|help\s+me\b|i\s+(?:need|want)\s+(?:you\s+)?to\b|let(?:'s|\s+us)\b)/i;
const DECLARATIVE_SUBJECT_LEAD_RE = /^(?:the|a|an|my|our|your|their|his|her|its|this|that|these|those|it|they|we|he|she|there|here|everyone|someone|nobody|nothing|everything)\b/i;

function stripQuotedSpans(norm: string): string {
  // Only strip single-quoted spans bounded by whitespace/punctuation so contractions ("Don't ... it's") stay intact.
  return norm
    .replace(/["“][^"”]{2,}["”]|`[^`]{2,}`|(?:^|(?<=[\s(\[{:,;—–-]))'[^']{2,}'(?=$|[\s)\]}.,;:!?—–-])/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Explicit stay-cancelled confirmation (e.g. "Confirm that X stayed cancelled — do not restart it.",
// "still off / leave it stopped", "nothing restarted / keep it disabled", "didn't re-enable")
// MUST NEVER activate or re-surface a cancelled skill.
const CANCELLED_STATE_WORD = '(?:cancell?ed|stopped|aborted|halted|disabled|off|terminated|inactive)';
const STAY_CANCELLED_CONFIRMATION_RE = new RegExp(
  '(?:'
  + '\\b(?:confirm|verify|check|ensure|make\\s+sure|note|reconfirm)\\b[^.!?;:\\n]{0,80}\\b(?:stay(?:ed|s|ing)?|remain(?:ed|s|ing)?|is|was|still|kept?)\\s+' + CANCELLED_STATE_WORD + '\\b'
  + '|\\b(?:stay(?:ed|s|ing)?|remain(?:ed|s|ing)?)\\s+' + CANCELLED_STATE_WORD + '\\b'
  + '|\\bstill\\s+(?:cancell?ed|stopped|aborted|halted|disabled|off)\\b'
  + '|\\b(?:keep(?:ing)?|leave|left)\\s+(?:it|that|this|them|the\\s+\\S+(?:\\s+\\S+){0,4}|[a-z][a-z0-9]*(?:-[a-z0-9]+)+)\\s+' + CANCELLED_STATE_WORD + '\\b'
  + '|\\b(?:nothing|none|it|that|this)\\s+(?:re-?started|resumed|re-?enabled|re-?ran)\\b'
  + "|\\b(?:didn['’]?t|did\\s+not|wasn['’]?t|was\\s+not|hasn['’]?t|has\\s+not|not)\\s+(?:re-?enable(?:d)?|re-?start(?:ed)?|resume(?:d)?|re-?run)\\b"
  + ')',
  'i',
);
const NO_RESTART_RESUME_RE = /\b(?:do\s+not|don['’]?t|never|must\s+not|should\s+not|shouldn['’]?t)\s+(?:re-?start|re-?run|resume|re-?open|re-?activate|re-?enable|revive|unpause|continue|start\s+(?:it|that|this)\s+(?:back\s+)?up|run\s+(?:it|that|this)\s+again)\b/i;
const STAY_CANCELLED_OR_NO_RESTART_RE = new RegExp(
  '(?:' + STAY_CANCELLED_CONFIRMATION_RE.source + '|' + NO_RESTART_RESUME_RE.source + ')',
  'i',
);

// Non-directive post-cancellation mentions, status/log notes, quotes, retrospectives, hypotheticals, and
// educational queries MUST NEVER revoke a cancellation tombstone.
const POST_CANCEL_NON_DIRECTIVE_LEAD_RE = /^(?:for\s+the\s+(?:record|log|notes)|just\s+(?:noting|mentioning|fyi|sharing|quoting|wanted\s+to\s+(?:note|mention|share|say))|fyi\b|note\s+that\b|(?:(?:quick|brief|short)\s+)?(?:status|progress|update|note|summary|output|results?|log|archive)\s*:|regarding\b|speaking\s+of\b|on\s+the\s+subject\s+of\b|as\s+for\b|about\s+(?:that|the)\b|in\s+reference\s+to\b|looking\s+back\b|earlier\s+(?:in\s+this\s+thread\s+)?(?:i|we|you)\s+(?:wrote|said|asked|ran|mentioned|tried|logged)|yesterday\b|last\s+(?:week|month|sprint|time)\b|previously\b|historically\b|hypothetically\b|what\s+if\b|suppose\s+(?:we|someone|you)\b|if\s+(?:we|i|you|someone)\s+(?:had|were\s+to|ran|used|tried|executed|went\s+ahead)|in\s+theory\b|how\s+does\b|what\s+(?:is|does|are)\b|why\s+(?:does|did|is|are)\b|explain\s+how\b|describe\s+what\b|tell\s+me\s+about\b)/i;

const POST_CANCEL_NON_DIRECTIVE_BODY_RE = /(?:\b(?:just\s+quoting|for\s+our\s+(?:audit\s+)?notes|for\s+the\s+(?:record|log)|decided\s+against\s+running|still\s+cancell?ed|leave\s+it\s+cancell?ed|not\s+asking\s+(?:you\s+)?to|no\s+need\s+to\s+(?:run|execute)|would\s+have\s+(?:produced|generated|parsed|run|extracted|created|returned|required)|could\s+have\s+(?:produced|generated|run)|might\s+have\s+(?:produced|generated|run)|would\s+that\s+normally)\b|(?:we|our\s+team|they)\s+(?:ran\s+a\s+similar|cancell?ed|aborted|dropped|archived\s+the\s+results)\b)/i;

// Only an explicit turn-reversal frame (never declarative "the new task is...") may override a
// leading retrospective/meta note — and STILL requires an unquoted directive or slash command.
const POST_CANCEL_EXPLICIT_FRESH_FRAME_RE = /(?:\b(?:starting|start)\s+(?:over|fresh)\b|\b(?:i\s+)?changed\s+my\s+mind\b|\bfrom\s+scratch\b|\bon\s+second\s+thought\b|\b(?:actually|now),?\s+(?:please\s+|go\s+ahead\s+and\s+|let(?:'s|\s+us)\s+|i\s+(?:do\s+)?(?:want|need)\s+(?:you\s+)?to\s+)|\b(?:fresh|new|brand[-\s]?new|separate|standalone)\s+(?:explicit\s+)?(?:standalone\s+)?(?:request|ask|run|task|job)\s*:)/i;

const UNIX_ROOT_PATH_SEGMENTS = new Set([
  'tmp', 'etc', 'var', 'usr', 'home', 'opt', 'dev', 'bin', 'sbin', 'lib', 'lib64', 'proc', 'sys', 'root', 'mnt', 'srv', 'run', 'boot', 'media',
]);

// Explicit slash commands count ONLY in leading command position, directly after an explicit directive
// ("please run /slug", "explicitly resume /slug"), or directly after a turn-reversal frame — never inside
// factual notes ("Quick status: /slug.") or bare mid-sentence resume mentions ("resume /slug").
const LEADING_SLASH_CMD_RE = /^(?:(?:please|kindly|now|next|actually|instead|explicitly|on\s+second\s+thought)[,\s]+)*\/([a-z][a-z0-9_.:-]{1,63})(?=\s|$)(?!\s+(?:is|was|are|were|has|had|seems?|looks?|filled|full|empty|missing|down|broken)\b)/i;
const DIRECTIVE_SLASH_CMD_RE = /(?:\b(?:please|kindly|now|actually|instead)\s+(?:run|execute|invoke|use|call|start)|\bexplicitly\s+(?:resume|re-?run|re-?start)(?:\s+and\s+(?:run|execute))?)\s+\/([a-z][a-z0-9_.:-]{1,63})(?=\s|$)/gi;
const OVERRIDE_SLASH_CMD_RE = /(?:starting\s+(?:over|fresh)|start\s+(?:over|fresh)|changed\s+my\s+mind|from\s+scratch|on\s+second\s+thought|(?:fresh|new|brand[-\s]?new|separate|standalone)\s+(?:explicit\s+)?(?:standalone\s+)?(?:request|ask|run|task|job))\s*[,:—–-]+\s*(?:(?:please|kindly|now|explicitly|run|execute|invoke|use)[,\s]+)*\/([a-z][a-z0-9_.:-]{1,63})(?=\s|$)/gi;

// Strictly explicit renewal directives ONLY ("explicitly resume [and run] ..." or "resume/restart and run/execute ...").
// Bare casual "resume <X>" / "restart <X>" / "re-run <X>" / "reopen <X>" MUST NEVER match here.
const EXPLICIT_RENEWAL_DIRECTIVE_RE = /(?:^|(?:[.!?;:]|\s+--?)\s+|\s*[—–]\s*)(?:(?:please|kindly|now|next|actually|instead|on\s+second\s+thought|go\s+ahead\s+and)[,\s]+)*(?:(?:can|could|would)\s+you\s+(?:please\s+)?|i\s+(?:need|want)\s+(?:you\s+)?to\s+|let(?:'s|\s+us)\s+)?(?:explicitly\s+(?:resume|re-?start|re-?run|reopen)(?:\s+and\s+(?:run|execute|perform|use|invoke|start))?|(?:resume|re-?start)\s+and\s+(?:run|execute|perform|use|invoke|start))\b/gi;

const AGENT_DIRECTED_IMPERATIVE_RE = /(?:^|(?:[.!?;:]|\s+--?)\s+|\s*[—–]\s*)(?:(?:please|kindly|now|next|actually|instead|explicitly|freshly|on\s+second\s+thought|on\s+a\s+(?:totally\s+)?new\s+track)[,\s]+)*(?:(?:can|could|would)\s+you\s+(?:please\s+)?|help\s+me\s+(?:to\s+)?|i\s+(?:need|want)\s+(?:you\s+)?to\s+|let(?:'s|\s+us)\s+|go\s+ahead\s+and\s+)?(?:run|execute|perform|build|create|generate|write|draft|compose|audit|review|check|verify|test|debug|fix|analyze|analyse|inspect|read|ingest|parse|extract|convert|export|render|design|calculate|compute|plot|chart|summarize|summarise|compare|compile|format|prepare|make|produce|scan|validate|lint|refactor|migrate|translate|transcribe|profile|benchmark|buy|purchase|order|shop|plan|schedule|search|research|sync|deploy|archive|clean|prune|trim|rewrite|document|diagram|draw|solve|size|estimate|evaluate|grade|score|rank|list|find|fetch|download|capture|record|import|restore|recover|open|screen|triage|bundle|package|map|wire|trace|reconcile|quantify|diagnose|patch|split|merge|automate|set\s+up|configure|install|monitor|watch|optimize|optimise|turn|transform|model|simulate|start|prove|confirm)\b/gi;

const POST_CANCEL_RESUMPTION_CUE_RE = /\b(?:continue|resume|restart|unpause|retry|reopen|keep\s+going|carry\s+on|pick\s+(?:it|that|this)\s+(?:back\s+)?up|go\s+ahead|start\s+fresh|starting\s+over|changed\s+my\s+mind|it|that|this)\b/i;

function matchUnnegatedDirective(unquoted: string, re: RegExp): boolean {
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(unquoted)) !== null) {
    const before = unquoted.slice(Math.max(0, m.index - 56), m.index);
    const clauseTail = before.split(/[.!?;:\n—–]/).pop() ?? '';
    if (LIFECYCLE_NEG_PREFIX_RE.test(clauseTail)) continue;
    if (/\b(?:do\s+not|don['’]?t|never|not|cannot|can['’]?t|must\s+not|should\s+not|shouldn['’]?t|avoid|without)\b/i.test(m[0])) continue;
    return true;
  }
  return false;
}

function hasValidExplicitSlashCommand(
  unquoted: string,
  hasKnownSlug?: (slug: string) => boolean,
): boolean {
  const accept = (raw: string | undefined): boolean => {
    const slug = (raw ?? '').replace(/[.:]+$/, '').toLowerCase();
    if (!slug || UNIX_ROOT_PATH_SEGMENTS.has(slug)) return false;
    if (hasKnownSlug && !hasKnownSlug(slug)) return false;
    return true;
  };
  const lead = LEADING_SLASH_CMD_RE.exec(unquoted);
  if (lead && accept(lead[1])) return true;
  for (const re of [DIRECTIVE_SLASH_CMD_RE, OVERRIDE_SLASH_CMD_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(unquoted)) !== null) {
      const before = unquoted.slice(Math.max(0, m.index - 56), m.index);
      const clauseTail = before.split(/[.!?;:\n—–]/).pop() ?? '';
      if (LIFECYCLE_NEG_PREFIX_RE.test(clauseTail)) continue;
      if (accept(m[1])) return true;
    }
  }
  return false;
}

/**
 * True when a turn explicitly asks to confirm/verify/keep a task cancelled
 * (e.g. "Confirm that X stayed cancelled — do not restart it."), safe across any session state.
 */
// Matches ONLY a distinct positive follow-up directive verb after a stay-cancelled confirmation.
// Bare slash mentions in the tail are validated strictly via hasValidExplicitSlashCommand (never bypassed here).
const STAY_CANCELLED_FOLLOWUP_DIRECTIVE_RE = /(?:(?:,|;|\.|\s+[—–]\s+|\s+--\s+)\s*(?:and\s+)?(?:then\s+)?|(?:\s+(?:and|then)\s+))(?:(?:please|kindly|now|next|instead|explicitly)[,\s]+)*(?:run|execute|perform|build|create|generate|write|draft|compose|audit|review|check|verify|test|debug|fix|analyze|analyse|inspect|read|ingest|parse|extract|convert|export|render|design|upgrade|deploy|install|migrate|refactor|summarize|summarise|compare|compile|format|prepare|make|produce|scan|validate|lint|search|research|sync|clean|prune|trim|rewrite|document|diagram|draw|solve|evaluate|triage|bundle|package|trace|diagnose|patch|split|merge|automate|configure|monitor|optimize|optimise|start|use)\b/i;

export function isStayCancelledConfirmationTurn(rawMessage: string): boolean {
  if (!rawMessage || typeof rawMessage !== 'string') return false;
  const norm = rawMessage.normalize('NFKC').trim().slice(0, 8192);
  if (!norm) return false;
  const unquoted = stripQuotedSpans(norm);
  return STAY_CANCELLED_CONFIRMATION_RE.test(unquoted);
}

/**
 * True when a stay-cancelled confirmation also carries a distinct positive follow-up directive
 * (e.g. "Make sure X stayed cancelled, then run /repo-security-audit on this repo.").
 */
export function hasPositiveFollowUpAfterStayCancelled(
  rawMessage: string,
  hasKnownSlug?: (slug: string) => boolean,
): boolean {
  if (!rawMessage || typeof rawMessage !== 'string') return false;
  const norm = rawMessage.normalize('NFKC').trim().slice(0, 8192);
  if (!norm) return false;
  const unquoted = stripQuotedSpans(norm);
  const m = STAY_CANCELLED_CONFIRMATION_RE.exec(unquoted);
  if (!m) return false;
  const tail = unquoted.slice(m.index + m[0].length);
  if (!tail || tail.trim().length < 4) return false;
  if (STAY_CANCELLED_CONFIRMATION_RE.test(tail)) return false;
  const hasDirectiveVerb = STAY_CANCELLED_FOLLOWUP_DIRECTIVE_RE.test(tail);
  if (NO_RESTART_RESUME_RE.test(tail) && !hasDirectiveVerb) return false;
  if (hasDirectiveVerb) return true;
  const cleanTail = tail.replace(/^[,;.\s—–-]+/, '').trim();
  return hasValidExplicitSlashCommand(cleanTail, hasKnownSlug);
}

/**
 * True when a turn asks to confirm/verify/keep a cancellation or explicitly forbids restarting/resuming
 * (e.g. "Confirm that X stayed cancelled — do not restart it.").
 */
export function isStayCancelledOrNoRestartTurn(rawMessage: string): boolean {
  if (!rawMessage || typeof rawMessage !== 'string') return false;
  const norm = rawMessage.normalize('NFKC').trim().slice(0, 8192);
  if (!norm) return false;
  const unquoted = stripQuotedSpans(norm);
  return STAY_CANCELLED_OR_NO_RESTART_RE.test(unquoted);
}

/**
 * True when a post-cancellation turn is explicitly non-directive (status/log note, quote, retrospective,
 * hypothetical, educational meta-query, or stay-cancelled confirmation) without an explicit turn-reversal frame.
 */
export function isNonDirectivePostCancelTurn(rawMessage: string): boolean {
  if (!rawMessage || typeof rawMessage !== 'string') return false;
  const norm = rawMessage.normalize('NFKC').trim().slice(0, 8192);
  if (!norm) return false;
  const unquoted = stripQuotedSpans(norm);
  if (STAY_CANCELLED_OR_NO_RESTART_RE.test(unquoted)) return true;
  if (POST_CANCEL_EXPLICIT_FRESH_FRAME_RE.test(unquoted)) return false;
  if (POST_CANCEL_NON_DIRECTIVE_LEAD_RE.test(unquoted)) return true;
  if (POST_CANCEL_NON_DIRECTIVE_BODY_RE.test(unquoted)) return true;
  if (hasNonActionFraming(norm)) return true;
  return false;
}

/**
 * Exact post-cancellation tombstone release predicate:
 * "Mentioning the same subject again does not revoke a cancellation. A genuinely new request can."
 *
 * Returns true ONLY when the turn:
 *   1. Is NOT a lifecycle cancel/pause/retry, status question, stay-cancelled/no-restart confirmation,
 *      non-action framing, quote, retrospective summary, status note, or counterfactual/hypothetical;
 *   2. Carries an explicit unquoted, unnegated agent-directed imperative, clause-scoped explicit renewal
 *      directive ("explicitly resume and run <slug> ..."), or explicit leading/directive slash command; AND
 *   3. Carries concrete standalone task content (or names a known catalog slug inside an explicit renewal
 *      directive), so vague anaphoric continuations ("Resume it", "Go ahead and continue with it") fail closed.
 */
export function isExplicitRenewedRequestAfterCancel(
  rawMessage: string,
  hasKnownSlug?: (slug: string) => boolean,
): boolean {
  if (!rawMessage || typeof rawMessage !== 'string') return false;
  // Bound processing safely to normalizeTurnInput's 8192-byte limit without rejecting valid detailed prompts > 800 chars.
  const norm = rawMessage.normalize('NFKC').trim().slice(0, 8192);
  if (!norm || norm.length < 4) return false;
  if (classifyTaskLifecycleIntent(norm) !== null) return false;
  if (isStatusFollowUpQuestion(norm, hasKnownSlug)) return false;

  // Strip quoted / backtick-fenced spans first so directives or slash commands inside quotes never count.
  const unquoted = stripQuotedSpans(norm);
  // Negated restart / stay-cancelled confirmation ALWAYS fails closed regardless of verbs like "confirm".
  if (STAY_CANCELLED_OR_NO_RESTART_RE.test(unquoted)) return false;

  const hasExplicitOverride = POST_CANCEL_EXPLICIT_FRESH_FRAME_RE.test(unquoted);
  const hasUnquotedSlash = hasValidExplicitSlashCommand(unquoted, hasKnownSlug);
  const hasExplicitRenewalDirective = matchUnnegatedDirective(unquoted, EXPLICIT_RENEWAL_DIRECTIVE_RE);
  const hasUnquotedImperative = matchUnnegatedDirective(unquoted, AGENT_DIRECTED_IMPERATIVE_RE);
  const hasOverrideImperative = hasExplicitOverride && matchOverrideTailImperative(unquoted);
  if (!hasUnquotedImperative && !hasOverrideImperative && !hasExplicitRenewalDirective && !hasUnquotedSlash) return false;

  // For short non-slash inputs require at least 10 chars; explicit slash invocations (e.g. "/pdf-ingest") may be shorter.
  if (!hasUnquotedSlash && norm.length < 10) return false;

  // Fail closed on pure quotes, status/log notes, retrospectives, hypotheticals, educational queries, and observational
  // mentions UNLESS the unquoted text ALSO carries an explicit turn-reversal override alongside the real directive.
  if (POST_CANCEL_NON_DIRECTIVE_LEAD_RE.test(unquoted) && !hasExplicitOverride) return false;
  if (POST_CANCEL_NON_DIRECTIVE_BODY_RE.test(unquoted) && !hasExplicitOverride) return false;
  if (hasNonActionFraming(norm) && !hasExplicitOverride) return false;

  // Require concrete substantive domain tokens so vague continuations ("Go ahead and run it",
  // "Please resume that", "Explicitly resume and run it") ALWAYS fail closed!
  const domainTokens = (unquoted.toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? [])
    .filter((t) => !ANAPHORIC_RESUME_STOPWORDS.has(t));
  const namedKnownSlugs = extractUnquotedNamedSlugs(unquoted, hasKnownSlug);
  const hasNamedKnownSlug = namedKnownSlugs.length > 0;
  const hasResumeOrAnaphoricCue =
    POST_CANCEL_RESUMPTION_CUE_RE.test(unquoted)
    || isAnaphoricContinuationAttempt(norm)
    || isContextualAnaphoricFollowUp(norm);
  if (hasUnquotedSlash) return domainTokens.length >= 1;
  if (hasExplicitOverride && (hasUnquotedImperative || hasOverrideImperative || hasExplicitRenewalDirective)) {
    return hasNamedKnownSlug ? domainTokens.length >= 1 : domainTokens.length >= 2;
  }
  if (hasExplicitRenewalDirective) {
    return hasNamedKnownSlug ? domainTokens.length >= 1 : domainTokens.length >= 3;
  }
  // Keep ordinary short post-cancel follow-ups at exact strictness (4 tokens if resume/anaphoric cue, else 2).
  const minTokens = hasResumeOrAnaphoricCue ? 4 : 2;
  return domainTokens.length >= minTokens;
}

const OVERRIDE_TAIL_EXTRA_VERB_RE = /^(?:(?:please|kindly|now|next|actually|instead|explicitly|freshly|go\s+ahead\s+and)[,\s]+)*(?:(?:can|could|would)\s+you\s+(?:please\s+)?|help\s+me\s+(?:to\s+)?|i\s+(?:do\s+)?(?:need|want)\s+(?:you\s+)?to\s+|let(?:'s|\s+us)\s+)?(?:use|invoke|apply)\b/i;

function matchOverrideTailImperative(unquoted: string): boolean {
  const m = POST_CANCEL_EXPLICIT_FRESH_FRAME_RE.exec(unquoted);
  if (!m) return false;
  const tail = unquoted.slice(m.index + m[0].length).replace(/^[,;:\s—–-]+/, '').trim();
  if (!tail) return false;
  if (LIFECYCLE_NEG_PREFIX_RE.test(tail.split(/[.!?;:\n—–]/)[0] ?? '')) return false;
  return matchUnnegatedDirective(tail, AGENT_DIRECTED_IMPERATIVE_RE)
    || matchUnnegatedDirective(tail, EXPLICIT_RENEWAL_DIRECTIVE_RE)
    || OVERRIDE_TAIL_EXTRA_VERB_RE.test(tail);
}

function extractUnquotedNamedSlugs(
  unquoted: string,
  hasKnownSlug?: (slug: string) => boolean,
): string[] {
  if (!hasKnownSlug) return [];
  const named: string[] = [];
  const seen = new Set<string>();
  const slugRe = /[$@\/]?[a-z0-9][a-z0-9_.:-]{1,80}/gi;
  let sm: RegExpExecArray | null;
  while ((sm = slugRe.exec(unquoted)) !== null) {
    const clean = sm[0].replace(/^[$@\/]+/, '').replace(/[.:]+$/, '').toLowerCase();
    if (clean.length < 2 || UNIX_ROOT_PATH_SEGMENTS.has(clean) || seen.has(clean) || !hasKnownSlug(clean)) continue;
    const before = unquoted.slice(Math.max(0, sm.index - 56), sm.index);
    const clauseTail = before.split(/[.!?;:\n—–]/).pop() ?? '';
    if (LIFECYCLE_NEG_PREFIX_RE.test(clauseTail)) continue;
    seen.add(clean);
    named.push(clean);
  }
  return named;
}

export interface PostCancelRenewalMatch {
  /** True when the turn passes the strict post-cancel gate AND carries an explicit renewal directive,
   *  turn-reversal override + imperative, or valid explicit slash command. */
  explicitRenewalFrame: boolean;
  /** Distinct lowercase unnegated known catalog slugs named in the unquoted portion of the turn. */
  namedKnownSlugs: string[];
}

/**
 * Strict post-pivot explicit-renewal classifier for previously cancelled skills in `cancelled_skills`.
 * Fails closed on passive mentions, stay-cancelled confirmations, short casual follow-ups, bare
 * "resume/restart X", vague anaphoric renewals, and plain unrelated requests.
 */
export function classifyExplicitPostPivotRenewal(
  rawMessage: string,
  hasKnownSlug?: (slug: string) => boolean,
): PostCancelRenewalMatch {
  if (!isExplicitRenewedRequestAfterCancel(rawMessage, hasKnownSlug)) {
    return { explicitRenewalFrame: false, namedKnownSlugs: [] };
  }
  const norm = rawMessage.normalize('NFKC').trim().slice(0, 8192);
  const unquoted = stripQuotedSpans(norm);
  const hasExplicitOverride = POST_CANCEL_EXPLICIT_FRESH_FRAME_RE.test(unquoted);
  const hasUnquotedSlash = hasValidExplicitSlashCommand(unquoted, hasKnownSlug);
  const hasExplicitRenewalDirective = matchUnnegatedDirective(unquoted, EXPLICIT_RENEWAL_DIRECTIVE_RE);
  const hasUnquotedImperative = matchUnnegatedDirective(unquoted, AGENT_DIRECTED_IMPERATIVE_RE);
  const hasOverrideImperative = hasExplicitOverride && matchOverrideTailImperative(unquoted);
  const explicitRenewalFrame =
    hasUnquotedSlash
    || hasExplicitRenewalDirective
    || (hasExplicitOverride && (hasUnquotedImperative || hasOverrideImperative));
  if (!explicitRenewalFrame) {
    return { explicitRenewalFrame: false, namedKnownSlugs: [] };
  }
  return {
    explicitRenewalFrame: true,
    namedKnownSlugs: extractUnquotedNamedSlugs(unquoted, hasKnownSlug),
  };
}

/** Backwards-compatible alias retained for PR 4 research callers. */
export function hasConcreteStandaloneRequestPayload(rawMessage: string): boolean {
  return isExplicitRenewedRequestAfterCancel(rawMessage);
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

const EXEC_MUTATING_ACTION_RE = /\b(?:buy|purchase|order|download|export|delete|remove|drop|send|email|post|publish|deploy|flash|commit|merge|overwrite|submit|checkout|bypass|push|write|save|pull|fetch|modify|execute|trigger|invoke|approve|sign\s*off|scrape|crawl|install|disable|override|release|edit|update|patch|apply|upload|share|transfer|pay|wire|charge|book|reserve|revoke|rotate|provision|terminate|destroy|dump|ship|log\s+in|sign\s+in|go\s+ahead\s+and|run\s+(?:it|that|this))\b/i;

/**
 * True when a non-interrogative turn requests an imperative/mutating action that may violate
 * active turn-scoped constraints (e.g., read_only or no_<action>).
 */
export function isConstraintViolatingImperative(rawMessage: string, constraints: readonly string[]): boolean {
  if (!rawMessage || !constraints.length) return false;
  const norm = rawMessage.normalize('NFKC').trim();
  if (!norm || (norm.endsWith('?') && QUESTION_START_RE.test(norm))) return false;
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

/**
 * True when the turn expresses consumer shopping / retail comparison / deal-hunting /
 * vendor-package shopping intent without overriding technical creation/analysis intent (FM-5a).
 */
export function hasCatalogCommerceIntent(cleanedText: string): boolean {
  if (!cleanedText) return false;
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
    matchRatio?: number;
    hasFailureModeMatch?: boolean;
    matchedTerms?: readonly string[];
  },
): { vetoed: boolean; reason?: ApplicabilityVetoReason; matched?: string[] } {
  if (opts.explicit || !cleanedText) return { vetoed: false };

  // 1. FM-5b: Structural non-action / reported-speech / out-of-scope framing vetoes workflow activation.
  if (hasNonActionFraming(cleanedText)) {
    return { vetoed: true, reason: 'non_action_framing', matched: ['non-action framing'] };
  }

  // 2. FM-5a: Domain-agnostic consumer commerce-vs-creation veto across all skills.
  if (hasCatalogCommerceIntent(cleanedText)) {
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
