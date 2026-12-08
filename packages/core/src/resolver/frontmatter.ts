/**
 * Bounded SKILL.md reader for the resolver: name, description,
 * when_to_use, triggers, `disable-model-invocation`, `eligible`, `deprecated`,
 * `replaced_by` and `audience: owner` (a skill only the agent's owner sees), plus
 * the first 4 KB of the body. Reads at most 64 KB of a file. Leaf module
 * (alias-bounded js-yaml via data-frontmatter.ts and the one-line description rule only).
 *
 * The body rule matches the Step 1 catalog builder: drop the frontmatter
 * fence, trim, keep the first 4,096 UTF-8 bytes without a split character.
 */
import { CORE_SCHEMA } from 'js-yaml';
import {
  loadBoundedYaml,
  MAX_YAML_FRONTMATTER_BYTES,
  YamlLimitError,
  type LoadBoundedYamlOptions,
} from '../util/bounded-yaml.js';
import {
  parseCredentialRequirements,
  type CredentialRequirement,
} from '../credentials.js';
import { oneLineDescription } from '../util/skill-description.js';

export const SKILL_FILE_CAP_BYTES = 64 * 1024;
export const BODY_CAP_BYTES = 4 * 1024;
export const REF_FILE_CAP_BYTES = 16 * 1024;
export const REF_EXCERPT_BYTES = 1024;
const MAX_REF_HEADINGS = 8;
const MAX_REF_SECTION_CHARS = 512;
const GENERIC_REF_STEMS = new Set(['index', 'readme', 'overview', 'notes', 'guide', 'reference', 'references']);
const GENERIC_REF_HEADINGS = new Set([
  'overview', 'usage', 'when to use', 'triggers', 'steps', 'examples', 'example',
  'notes', 'parameters', 'arguments', 'options', 'output', 'prerequisites',
  'references', 'table of contents', 'troubleshooting', 'install', 'installation', 'setup', 'configuration',
]);

export interface ReferenceDoc {
  triggers: string[];
  description: string;
  body: string;
  primaryTriggerCount?: number;
}

export interface SkillDoc {
  name?: string;
  description: string;
  whenToUse?: string;
  triggers: string[];
  modelInvocable: boolean;
  eligible: boolean;
  deprecated: boolean;
  replacedBy?: string;
  audience?: 'owner';
  /** The valid `gbrain_jobs` entries; a skill without the key declares none. */
  jobs?: SkillJob[];
  mutating?: boolean;
  pinLine?: string;
  proactive?: string;
  env?: string[];
  credentials?: CredentialRequirement[];
  credentialsProblems?: string[];
  composes?: SkillCompose[];
  composesProblems?: string[];
  body: string;
}

export interface ExtractedFrontmatter {
  present: boolean;
  raw: string;
  data: Record<string, unknown> | null;
  body: string;
  frontmatterBytes: number;
  error?: Error;
}

/** What a declared job needs in the brain before it can win its signal. */
export const SKILL_JOB_REQUIRES = ['gmail', 'calendar', 'transcripts'] as const;
export type SkillJobRequirement = (typeof SKILL_JOB_REQUIRES)[number];
/**
 * One `gbrain_jobs` entry, the shape gskills' registry/index.json uses too:
 * `{signal, job, requires, est_minutes_per_unit?, install?}`. `install` is
 * accepted and never kept: an installed skill needs no install line, and
 * gbrain never shows one as a command to run.
 */
export interface SkillJob { signal: string; job: string; requires: SkillJobRequirement[]; est_minutes_per_unit?: number }

export const SKILL_JOBS_MAX = 16;
export const SKILL_JOB_TEXT_MAX = 80;
export const SKILL_JOB_MINUTES_MAX = 600;
const SIGNAL_ID = /^[a-z][a-z0-9_]{0,63}$/;
const CONTROL = /\u001b\[[0-9;?]*[ -\/]*[@-~]|[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * `gbrain_jobs` from parsed front matter or an adapter's JSON entry: the
 * valid entries (at most SKILL_JOBS_MAX, one per signal, the first kept) and
 * a sentence per entry left out. The job line has escape sequences, control
 * and bidi characters removed and whitespace folded, and is at most
 * SKILL_JOB_TEXT_MAX characters. A signal is kept as declared; which signals
 * exist is the reader's call.
 */
export function parseSkillJobs(v: unknown): { jobs: SkillJob[]; problems: string[] } {
  if (v === undefined || v === null) return { jobs: [], problems: [] };
  if (!Array.isArray(v)) return { jobs: [], problems: ['gbrain_jobs is not a list of jobs.'] };
  const jobs: SkillJob[] = [];
  const problems: string[] = [];
  v.forEach((e, i) => {
    const o = e && typeof e === 'object' && !Array.isArray(e) ? e as Record<string, unknown> : null;
    const bad = (why: string) => problems.push(`gbrain_jobs entry ${i + 1} ${why}`);
    if (!o) return bad('is not an object.');
    if (typeof o.signal !== 'string' || !SIGNAL_ID.test(o.signal)) return bad('has no signal id (lowercase letters, digits and underscores).');
    const job = typeof o.job === 'string' ? o.job.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim() : '';
    if (!job) return bad('has no job line.');
    if ([...job].length > SKILL_JOB_TEXT_MAX) return bad(`has a job line over ${SKILL_JOB_TEXT_MAX} characters.`);
    const requires = o.requires === undefined ? [] : o.requires;
    if (!Array.isArray(requires) || requires.some(r => !(SKILL_JOB_REQUIRES as readonly unknown[]).includes(r))) return bad(`has requires other than ${SKILL_JOB_REQUIRES.join(', ')}.`);
    const minutes = o.est_minutes_per_unit;
    if (minutes !== undefined && !(typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 && minutes <= SKILL_JOB_MINUTES_MAX)) return bad(`has est_minutes_per_unit outside 0 to ${SKILL_JOB_MINUTES_MAX}.`);
    if (o.install !== undefined && typeof o.install !== 'string') return bad('has an install that is not a string.');
    if (jobs.some(j => j.signal === o.signal)) return bad(`repeats the signal ${o.signal}.`);
    if (jobs.length >= SKILL_JOBS_MAX) return bad(`is past the first ${SKILL_JOBS_MAX} jobs.`);
    jobs.push({ signal: o.signal, job, requires: [...new Set(requires as SkillJobRequirement[])].sort(), ...(minutes !== undefined ? { est_minutes_per_unit: minutes as number } : {}) });
  });
  return { jobs, problems };
}

export const SKILL_COMPOSES_MAX = 8;
export const SKILL_COMPOSES_SECTIONS_MAX = 16;
export const SKILL_COMPOSES_SECTION_CHARS_MAX = 64;
export const SKILL_COMPOSES_ROLE_CHARS_MAX = 120;
export const COMPOSE_SKILL_ID_RE = /^(?:[a-z0-9][a-z0-9._-]{0,63}:)?[a-z0-9]+(?:-[a-z0-9]+)*$/;
export type ComposeMode = 'required' | 'optional';
export interface SkillCompose {
  skill: string;
  mode: ComposeMode;
  sections?: string[];
  role?: string;
}
export interface ParseComposesResult {
  composes: SkillCompose[];
  problems: string[];
  present: boolean;
}
const COMPOSE_KEYS = new Set(['skill', 'mode', 'sections', 'role']);
const COMPOSE_SECTION_BAD = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069<>]/;

/**
 * Parse and validate canonical `composes:` frontmatter or JSON dependency lists.
 * Fails closed: any schema violation returns an empty `composes` array alongside
 * actionable `problems` so callers never silently index a malformed parent.
 */
export function parseComposes(v: unknown): ParseComposesResult {
  if (v === undefined) return { composes: [], problems: [], present: false };
  if (!Array.isArray(v)) {
    return {
      composes: [],
      problems: ['composes must be a list of skill references (slug strings or {skill, mode?, sections?, role?} entries).'],
      present: true,
    };
  }
  const problems: string[] = [];
  if (v.length > SKILL_COMPOSES_MAX) {
    problems.push(`composes has ${v.length} entries; at most ${SKILL_COMPOSES_MAX} direct dependencies are allowed.`);
  }
  const composes: SkillCompose[] = [];
  const seen = new Set<string>();
  const limit = Math.min(v.length, SKILL_COMPOSES_MAX);
  for (let i = 0; i < limit; i++) {
    const e = v[i];
    const at = `composes entry ${i + 1}`;
    if (typeof e === 'string') {
      if (!COMPOSE_SKILL_ID_RE.test(e)) {
        problems.push(`${at} has invalid skill id "${e.slice(0, 64)}" (expected lowercase kebab-case slug, optionally prefixed with namespace:).`);
        continue;
      }
      if (seen.has(e)) {
        problems.push(`composes/duplicate: ${at} repeats skill "${e}".`);
        continue;
      }
      seen.add(e);
      composes.push({ skill: e, mode: 'required' });
      continue;
    }
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      problems.push(`${at} must be a skill slug string or an object with keys skill, mode, sections, role.`);
      continue;
    }
    const o = e as Record<string, unknown>;
    const extraKeys = Object.keys(o).filter(k => !COMPOSE_KEYS.has(k));
    if (extraKeys.length > 0) {
      problems.push(`${at} has unknown key(s): ${extraKeys.join(', ')} (allowed: skill, mode, sections, role).`);
    }
    if (typeof o.skill !== 'string' || !COMPOSE_SKILL_ID_RE.test(o.skill)) {
      problems.push(`${at} must set skill to a lowercase kebab-case slug (optionally prefixed with namespace:).`);
      continue;
    }
    const skill = o.skill;
    if (seen.has(skill)) {
      problems.push(`composes/duplicate: ${at} repeats skill "${skill}".`);
      continue;
    }
    let mode: ComposeMode = 'required';
    if (o.mode !== undefined) {
      if (o.mode !== 'required' && o.mode !== 'optional') {
        problems.push(`${at} has invalid mode (expected "required" or "optional").`);
        continue;
      }
      mode = o.mode;
    }
    let sections: string[] | undefined;
    if (o.sections !== undefined) {
      if (!Array.isArray(o.sections)) {
        problems.push(`${at} sections must be a list of strings.`);
        continue;
      }
      if (o.sections.length > SKILL_COMPOSES_SECTIONS_MAX) {
        problems.push(`${at} has ${o.sections.length} sections; at most ${SKILL_COMPOSES_SECTIONS_MAX} are allowed.`);
        continue;
      }
      const parsedSec: string[] = [];
      const seenSec = new Set<string>();
      let secBad = false;
      for (const rawSec of o.sections) {
        if (typeof rawSec !== 'string') {
          problems.push(`${at} sections must contain only strings.`);
          secBad = true;
          break;
        }
        const trimmed = rawSec.trim();
        if (!trimmed || [...trimmed].length > SKILL_COMPOSES_SECTION_CHARS_MAX || COMPOSE_SECTION_BAD.test(trimmed)) {
          problems.push(`${at} has invalid section "${rawSec.slice(0, 40)}" (1..${SKILL_COMPOSES_SECTION_CHARS_MAX} visible characters, no control characters or angle brackets).`);
          secBad = true;
          break;
        }
        if (!seenSec.has(trimmed)) {
          seenSec.add(trimmed);
          parsedSec.push(trimmed);
        }
      }
      if (secBad) continue;
      if (parsedSec.length > 0) sections = parsedSec;
    }
    let role: string | undefined;
    if (o.role !== undefined) {
      if (typeof o.role !== 'string') {
        problems.push(`${at} role must be a string.`);
        continue;
      }
      const cleaned = o.role.replace(CONTROL, ' ').replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!cleaned) {
        problems.push(`${at} role must contain visible text.`);
        continue;
      }
      if ([...cleaned].length > SKILL_COMPOSES_ROLE_CHARS_MAX) {
        problems.push(`${at} role exceeds ${SKILL_COMPOSES_ROLE_CHARS_MAX} characters.`);
        continue;
      }
      role = cleaned;
    }
    seen.add(skill);
    composes.push({
      skill,
      mode,
      ...(sections ? { sections } : {}),
      ...(role ? { role } : {}),
    });
  }
  if (problems.length > 0) return { composes: [], problems, present: true };
  return { composes, problems: [], present: true };
}

export const cleanText = (s: unknown): string => String(s ?? '').replace(/\s+/g, ' ').trim();

function sliceUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  return buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '');
}

const FRONTMATTER_RE = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/;

export function boundBody(text: string): string {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const body = normalized.replace(FRONTMATTER_RE, '').trim();
  return sliceUtf8(body, BODY_CAP_BYTES);
}

export function yamlFields(raw: string, opts: LoadBoundedYamlOptions = {}): Record<string, unknown> | null {
  try {
    const v = loadBoundedYaml(raw, { schema: CORE_SCHEMA, json: false, ...opts });
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Extract and parse YAML frontmatter from a Markdown document with bounded
 * size (default 64 KiB frontmatter cap), depth (<= 8), and alias rejection.
 * Preserves the remainder of the document in `body` without dropping >64 KiB bodies.
 */
export function extractFrontmatter(input: string, opts: LoadBoundedYamlOptions = {}): ExtractedFrontmatter {
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = FRONTMATTER_RE.exec(text);
  if (!m) {
    return { present: false, raw: '', data: null, body: text, frontmatterBytes: 0 };
  }
  const raw = m[1] ?? '';
  const body = text.slice(m[0].length);
  const frontmatterBytes = Buffer.byteLength(raw, 'utf8');
  try {
    const v = loadBoundedYaml(raw, {
      schema: CORE_SCHEMA,
      json: false,
      maxBytes: MAX_YAML_FRONTMATTER_BYTES,
      ...opts,
    });
    const data = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    return { present: true, raw, data, body, frontmatterBytes };
  } catch (err) {
    return {
      present: true,
      raw,
      data: null,
      body,
      frontmatterBytes,
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
}

const DEPRECATED_LINE = /^deprecated:\s*["']?true["']?\s*(?:#.*)?$/im;
const DISABLE_MODEL_INVOCATION_LINE = /^\s*["']?disable-model-invocation["']?\s*:\s*["']?true["']?\s*(?:#.*)?$/im;
const INELIGIBLE_LINE = /^\s*["']?eligible["']?\s*:\s*["']?false["']?\s*(?:#.*)?$/im;
const COMPOSES_LINE = /^\s*["']?composes["']?\s*:/im;

/** `deprecated: true` (or the string "true"); fails closed on a `deprecated: true` line when the front matter does not parse. The trigger index reads it through this too. */
export const isDeprecated = (fm: Record<string, unknown> | null, raw: string): boolean => fm ? fm.deprecated === true || fm.deprecated === 'true' : DEPRECATED_LINE.test(raw);

/** Any non-empty `audience` keeps a skill to the owner: only `owner` is defined, and an unknown value or a typo fails closed. */
export function restricted(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === 'string') return cleanText(v) !== '';
  if (Array.isArray(v)) return v.some((x) => restricted(x));
  return true;
}

const AUDIENCE_LINE = /^\s*["']?audience["']?\s*:/im;

/** Fails closed: an `audience` key in any letter case, or, when the front matter does not parse or is never closed, any line that looks like one. */
function ownerOnly(text: string, raw: string | null, fm: Record<string, unknown> | null): boolean {
  if (fm) return Object.entries(fm).some(([k, v]) => k.toLowerCase() === 'audience' && restricted(v));
  if (raw !== null) return AUDIENCE_LINE.test(raw);
  return /^\s*---[ \t]*\n/.test(text) && AUDIENCE_LINE.test(text);
}

function stringList(v: unknown): string[] {
  if (typeof v === 'string') return [cleanText(v)].filter(Boolean);
  if (!Array.isArray(v)) return [];
  return v.filter(x => typeof x === 'string' || typeof x === 'number').map(cleanText).filter(Boolean);
}

/** Parse one SKILL.md text (already bounded to SKILL_FILE_CAP_BYTES). */
export function parseSkillDoc(input: string): SkillDoc {
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = FRONTMATTER_RE.exec(text);
  const unclosedFence = !m && /^---[ \t]*\n/.test(text);
  const raw = m ? (m[1] ?? '') : unclosedFence ? text.slice(text.indexOf('\n') + 1) : '';
  let fm: Record<string, unknown> | null = null;
  let fmRejectedByLimit = unclosedFence;
  if (m) {
    try {
      const v = loadBoundedYaml(raw, { schema: CORE_SCHEMA, json: false });
      fm = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch (err) {
      fm = null;
      const reason =
        err && typeof err === 'object' && typeof (err as { reason?: unknown }).reason === 'string'
          ? (err as { reason: string }).reason
          : '';
      if (err instanceof YamlLimitError || /duplicated mapping key/i.test(reason)) fmRejectedByLimit = true;
    }
  }
  const bodyText = m ? text.slice(m[0].length) : text;
  const yamlDescription = fm && typeof fm.description === 'string' ? cleanText(fm.description) : '';
  const description = yamlDescription || cleanText(oneLineDescription(raw, bodyText.replace(/^\n/, '')));
  const whenToUse = fm ? cleanText(fm.when_to_use ?? fm['when-to-use'] ?? '') : '';
  const replacedBy = fm && typeof fm.replaced_by === 'string' ? cleanText(fm.replaced_by) : '';
  const jobs = fm ? parseSkillJobs(fm.gbrain_jobs).jobs : [];
  const mutating =
    fm && typeof fm.mutating === 'boolean'
      ? fm.mutating
      : fm && (fm.mutating === 'true' || fm.mutating === 'false')
        ? fm.mutating === 'true'
        : undefined;
  const pinLine = fm && typeof fm['pin-line'] === 'string' ? cleanText(fm['pin-line']) : '';
  const proactive = fm && typeof fm.proactive === 'string' ? cleanText(fm.proactive) : '';
  const env = fm && Array.isArray(fm.env) ? stringList(fm.env) : [];
  const parsedCreds =
    fm && fm.credentials !== undefined && fm.credentials !== null
      ? parseCredentialRequirements(fm.credentials, { skillEnv: env })
      : { credentials: [], problems: [] };
  const credentials = parsedCreds.problems.length === 0 ? parsedCreds.credentials : [];
  const credentialsProblems = parsedCreds.problems;
  let composes: SkillCompose[] = [];
  let composesProblems: string[] = [];
  if (fm) {
    if (Object.hasOwn(fm, 'composes')) {
      const parsedComposes = parseComposes(fm.composes);
      composes = parsedComposes.composes;
      composesProblems = parsedComposes.problems;
    }
  } else if ((m || unclosedFence) && COMPOSES_LINE.test(raw)) {
    composesProblems = ['composes frontmatter failed YAML parsing (malformed YAML, alias, or unclosed frontmatter fence); fix composes: syntax.'];
  }
  const modelInvocable = fmRejectedByLimit
    ? false
    : fm
      ? !(fm['disable-model-invocation'] === true || fm['disable-model-invocation'] === 'true')
      : !(m && DISABLE_MODEL_INVOCATION_LINE.test(raw));
  const eligible = fmRejectedByLimit
    ? false
    : fm
      ? !(fm.eligible === false || fm.eligible === 'false')
      : !(m && INELIGIBLE_LINE.test(raw));
  return {
    name: fm && (typeof fm.name === 'string' || typeof fm.name === 'number') ? cleanText(fm.name) || undefined : undefined,
    description,
    ...(whenToUse ? { whenToUse } : {}),
    triggers: fm ? stringList(fm.triggers) : [],
    modelInvocable,
    eligible,
    deprecated: isDeprecated(fm, raw),
    ...(replacedBy ? { replacedBy } : {}),
    ...(ownerOnly(text, m ? raw : null, fm) ? { audience: 'owner' as const } : {}),
    ...(jobs.length ? { jobs } : {}),
    ...(mutating !== undefined ? { mutating } : {}),
    ...(pinLine ? { pinLine } : {}),
    ...(proactive ? { proactive } : {}),
    ...(env.length ? { env } : {}),
    ...(credentials.length ? { credentials } : {}),
    ...(credentialsProblems.length ? { credentialsProblems } : {}),
    ...(composes.length ? { composes } : {}),
    ...(composesProblems.length ? { composesProblems } : {}),
    body: boundBody(text),
  };
}

/** Parse one bounded reference doc under `<skillDir>/references/*.md`: child name/stem, frontmatter triggers/description, non-generic headings, trigger section and bounded excerpt. */
export function parseReferenceDoc(input: string, stemName: string): ReferenceDoc {
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  const raw = m ? m[1]! : '';
  const fm = m ? yamlFields(raw) : null;
  const bodyText = (m ? text.slice(m[0].length) : text).trim();
  const triggers: string[] = [];
  const seen = new Set<string>();
  const addTrigger = (v: string) => {
    const t = cleanText(v);
    if (!t) return;
    const key = t.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    triggers.push(t);
  };
  const stemClean = cleanText(stemName.replace(/[-_]+/g, ' '));
  if (stemClean && !GENERIC_REF_STEMS.has(stemClean.toLowerCase())) addTrigger(stemClean);
  if (fm && (typeof fm.name === 'string' || typeof fm.name === 'number')) addTrigger(String(fm.name).replace(/[-_:]+/g, ' '));
  if (fm) for (const t of stringList(fm.triggers)) addTrigger(t);

  const headings: string[] = [];
  const triggerSectionLines: string[] = [];
  const bodyLines: string[] = [];
  let fenceChar = '';
  let fenceLen = 0;
  let inTriggerSection = false;
  let sawTriggerLine = false;
  let sawTriggerBullet = false;
  let lastBulletAdmitted = false;
  let lastWasProseTrigger = false;
  let sawBlankAfterTrigger = false;
  let triggerChars = 0;
  for (const line of bodyText.split('\n')) {
    const trimmed = line.trim();
    if (fenceLen > 0) {
      if (trimmed.startsWith(fenceChar.repeat(fenceLen)) && trimmed.slice(fenceLen).replaceAll(fenceChar, '').trim() === '') {
        fenceChar = '';
        fenceLen = 0;
      }
      bodyLines.push(line);
      continue;
    }
    const fmLine = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fmLine) {
      const marker = fmLine[1]!;
      const rest = fmLine[2]!;
      if (!(marker[0] === '`' && rest.includes(marker))) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      }
      bodyLines.push(line);
      continue;
    }
    const hm = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (hm) {
      const level = hm[1]!.length;
      let rawHeading = hm[2]!;
      let end = rawHeading.length;
      while (end > 0 && rawHeading[end - 1] === '#') end--;
      if (end < rawHeading.length && (end === 0 || /\s/.test(rawHeading[end - 1]!))) rawHeading = rawHeading.slice(0, end);
      const heading = cleanText(rawHeading.replace(/[`*_]/g, ''));
      const lower = heading.toLowerCase();
      inTriggerSection = level <= 3 && (lower === 'when to use' || lower === 'triggers' || lower === 'trigger phrases');
      sawTriggerLine = false;
      sawTriggerBullet = false;
      lastBulletAdmitted = false;
      lastWasProseTrigger = false;
      sawBlankAfterTrigger = false;
      if (level <= 3 && heading && !GENERIC_REF_HEADINGS.has(lower) && headings.length < MAX_REF_HEADINGS) headings.push(heading);
      if (!inTriggerSection) bodyLines.push(line);
      continue;
    }
    if (!inTriggerSection) {
      bodyLines.push(line);
      continue;
    }
    if (!trimmed) {
      if (sawTriggerLine) sawBlankAfterTrigger = true;
      lastWasProseTrigger = false;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const isBullet = /^(?:[-*+]|\d+[.)])\s+/.test(trimmed);
    if (sawTriggerBullet) {
      if (isBullet) {
        sawBlankAfterTrigger = false;
        lastWasProseTrigger = false;
      } else if (!sawBlankAfterTrigger && indent >= 2 && triggerSectionLines.length > 0) {
        if (lastBulletAdmitted && triggerChars < MAX_REF_SECTION_CHARS) {
          const cont = cleanText(trimmed);
          if (cont) {
            const piece = cont.slice(0, MAX_REF_SECTION_CHARS - triggerChars);
            if (piece) {
              triggerSectionLines[triggerSectionLines.length - 1] += ` ${piece}`;
              triggerChars += piece.length + 1;
            }
          }
        }
        continue;
      } else {
        inTriggerSection = false;
        lastBulletAdmitted = false;
        lastWasProseTrigger = false;
        bodyLines.push(line);
        continue;
      }
    } else if (sawBlankAfterTrigger && !isBullet) {
      inTriggerSection = false;
      lastWasProseTrigger = false;
      bodyLines.push(line);
      continue;
    } else if (!isBullet && !lastWasProseTrigger && trimmed.endsWith(':')) {
      sawBlankAfterTrigger = false;
      continue;
    } else if (!isBullet && lastWasProseTrigger && !sawBlankAfterTrigger && triggerSectionLines.length > 0) {
      if (triggerChars < MAX_REF_SECTION_CHARS) {
        const cont = cleanText(trimmed);
        if (cont) {
          const piece = cont.slice(0, MAX_REF_SECTION_CHARS - triggerChars);
          if (piece) {
            triggerSectionLines[triggerSectionLines.length - 1] += ` ${piece}`;
            triggerChars += piece.length + 1;
          }
        }
      }
      continue;
    }
    if (isBullet) lastBulletAdmitted = false;
    if (triggerChars < MAX_REF_SECTION_CHARS) {
      const cleaned = cleanText(trimmed.replace(/^(?:[-*+]|\d+[.)])\s+/, ''));
      if (cleaned) {
        const piece = cleaned.slice(0, MAX_REF_SECTION_CHARS - triggerChars);
        if (piece) {
          triggerSectionLines.push(piece);
          triggerChars += piece.length + 1;
          sawTriggerLine = true;
          sawBlankAfterTrigger = false;
          if (isBullet) {
            sawTriggerBullet = true;
            lastBulletAdmitted = true;
            lastWasProseTrigger = false;
          } else {
            lastWasProseTrigger = true;
          }
        }
      }
    }
  }
  if (headings.length > 0) addTrigger(headings[0]!);
  const primaryTriggerCount = triggers.length;
  for (let i = 1; i < headings.length; i++) addTrigger(headings[i]!);
  for (const line of triggerSectionLines) addTrigger(line);

  const proseBody = bodyLines.join('\n').trim();
  const yamlDesc = fm && typeof fm.description === 'string' ? cleanText(fm.description) : '';
  const whenToUse = fm ? cleanText(fm.when_to_use ?? fm['when-to-use'] ?? '') : '';
  const firstDesc = yamlDesc || (proseBody ? cleanText(oneLineDescription(raw, proseBody)) : '');
  const description = whenToUse ? `${firstDesc} ${whenToUse}`.trim() : firstDesc;
  return { triggers, description, body: sliceUtf8(proseBody, REF_EXCERPT_BYTES), primaryTriggerCount };
}
