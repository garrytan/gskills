/**
 * Pure, zero-dependency parser/validator for canonical `composes:` dependency
 * lists. Shared by `frontmatter.ts` (index build / SKILL.md parsing) and
 * `catalog-files.ts` (turn-path bundled content hashing) without pulling YAML
 * or frontmatter parsers into the turn worker.
 */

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

const CONTROL = /\u001b\[[0-9;?]*[ -\/]*[@-~]|[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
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
