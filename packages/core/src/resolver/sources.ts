/**
 * Catalog sources for `gbrain skills index build`: SKILL.md directories
 * (--dir), gbrain's bundled skills (--bundled) and an adapter's JSON list
 * (--from-json), plus an optional routing table (--routing). Each becomes a
 * list of normalized skill records, the skills it skipped (with a reason)
 * and, for directories, a stat fingerprint the turn path compares cheaply.
 *
 * JSON: an adapter's list ([{id, name, ...}] or {skills: [...]}) or, as is,
 * OpenClaw's `skills list --json` document ({workspaceDir, managedSkillsDir,
 * skills: [{name, description, eligible, disabled, ...}]}), whose entries
 * have no id: the name is the id and a skill OpenClaw would not show the
 * model is skipped as ineligible. Bodies are trimmed to the 4 KB the ranker
 * reads, so a list of up to JSON_INPUT_CAP_BYTES is accepted; a snapshot over
 * JSON_SOURCE_CAP_BYTES is kept trimmed. With --dir beside it, the JSON list
 * stays the catalog and each entry takes its body, path and triggers from the
 * folder skill of the same name (mergeSkillFolders).
 *
 * Claude Code plugins: the enabled user-scope plugins in
 * <claude dir>/plugins/installed_plugins.json (enabledPlugins in
 * <claude dir>/settings.json), each install path read as a --dir root whose
 * skills are namespaced `<plugin>:<skill>` (readClaudePluginSources).
 *
 * Directories: a symlink whose target leaves the root is followed only when
 * it points at a skill folder (a directory holding SKILL.md, which is then
 * read under the link's path) or is itself a SKILL.md file, the way gstack
 * and other installers link skills from a checkout; any other such symlink
 * is skipped (symlink_outside_root). Loops are cut by real path. Skills
 * are visited breadth-first (shallower first, then path order) and the --dir
 * order is precedence: the first skill with an id wins and later ones are
 * skipped as duplicate_id with the path that won. An id is the skill's
 * frontmatter name (else its directory name), prefixed with `<plugin>:` when
 * an ancestor holds a Claude Code plugin manifest (.claude-plugin/plugin.json).
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, realpathSync, statSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { ResolverError } from './errors.js';
import { readBounded, readHeadRegular } from './fsutil.js';
import { estimateTokens } from './block.js';
import { parseApplicability, type CheckProfile, type FailureMode } from './applicability.js';
import { boundBody, cleanText, parseComposes, parseHardeningDocs, parseReferenceDoc, parseSkillDoc, parseSkillJobs, REF_FILE_CAP_BYTES, restricted, SKILL_FILE_CAP_BYTES, type ReferenceDoc, type SkillCompose, type SkillJob } from './frontmatter.js';
import { readLessonMetaForSkillDir, type LessonMeta } from './lesson-policy.js';
import { parseRoutingTable } from './routing.js';
import { listingKey, skippedEntry } from './catalog-files.js';
export { fingerprintChanged } from './catalog-files.js';

export const MAX_SKILLS = 10_000;
export const MAX_DIRS_VISITED = 100_000;
export const MAX_DEPTH = 12;
export const JSON_SOURCE_CAP_BYTES = 8 * 1024 * 1024;
export const JSON_INPUT_CAP_BYTES = 64 * 1024 * 1024;
const CLAUDE_PLUGIN_FILE_CAP_BYTES = 4 * 1024 * 1024;
export const ROUTING_FILE_CAP_BYTES = 1024 * 1024;
const MAX_ID = 256;
const MAX_NAME = 256;
const MAX_DESCRIPTION = 8192;
const MAX_TRIGGERS = 256;
const MAX_TRIGGER_CHARS = 512;
const MAX_ROUTING_ROWS = 256;
const MAX_REF_FILES = 64;
const MAX_REF_SUBDIRS = 64;
const MAX_TOTAL_REF_FILES = 16_384;
const MAX_REF_TRIGGERS = 256;
const MAX_REF_DESC_CHARS = 8192;
const MAX_REF_BODY_BYTES = 8 * 1024;

export interface SkillRecord {
  id: string;
  name: string;
  description: string;
  whenToUse?: string;
  triggers: string[];
  routing: string[];
  body: string;
  /** Bounded triggers, child names and headings extracted from <skillDir>/references/*.md. */
  refTriggers?: string[];
  /** Bounded child descriptions extracted from <skillDir>/references/*.md (indexed in description, never shown in summary). */
  refDescription?: string;
  /** Bounded body excerpts extracted from <skillDir>/references/*.md. */
  refBody?: string;
  /** Per-file bounded child reference docs extracted from <skillDir>/references/*.md for child-scoped scoring. */
  refs?: ReferenceDoc[];
  path?: string;
  namespace?: string;
  /** Loads when a turn names it; never suggested by a match or the picker. */
  deprecated?: true;
  replacedBy?: string;
  /** `audience: owner` frontmatter: suggested and pinned only in the agent owner's own sessions. */
  audience?: 'owner';
  /** `gbrain_jobs`: the jobs the skill says it does for gbrain propose. */
  jobs?: SkillJob[];
  /** Canonical `composes:` dependency declarations. */
  composes?: SkillCompose[];
  /** Estimated full SKILL.md token count (bounded to SKILL_FILE_CAP_BYTES). */
  tok?: number;
  /** True when SKILL.md exceeded SKILL_FILE_CAP_BYTES so `tok` is a lower bound. */
  tokTrunc?: true;
  /** `mutating: true|false` frontmatter flag when explicitly declared. */
  mutating?: boolean;
  /** Validated skill-relative companion hardening docs declared via `hardening_docs:`. */
  hardeningDocs?: string[];
  /** Provider/trust identity (e.g. followed source identity on namespace-less catalogs). */
  provider?: string;
  /** Verified additive provenance.v1 lesson metadata (absent for normal public skills). */
  lesson?: LessonMeta;
  /** Optional offline applicability failure modes (compiled only into skills-applicability.json, never index.bin). */
  failureModes?: FailureMode[];
  /** Optional per-skill negative-scope exclusion phrases (compiled only into skills-applicability.json, never index.bin). */
  antiTriggers?: string[];
  /** Bundled-only trusted check profile (hard-stripped on untrusted/project/json/followed skills during build). */
  checkProfile?: CheckProfile;
  /** Optional concise manifest-derived guardrail metadata (compiled only into skills-applicability.json, never index.bin). */
  guardrails?: string[];
  /** SHA-256 of SKILL.md bytes when read from disk (used for bundled-only check_profile trust verification). */
  skillSha256?: string;
}

export type SkipReason = 'duplicate_id' | 'not_model_invocable' | 'ineligible' | 'symlink_outside_root' | 'unreadable' | 'invalid_entry' | 'invalid_composes';
export interface SkippedSkill { reason: SkipReason; id?: string; path?: string; kept?: string; detail?: string }

export interface DirFingerprint { dirs: [string, number, string?][]; files: [string, number, number][] }

export interface SourceRead {
  kind: 'dir' | 'bundled' | 'json' | 'claude_plugins';
  skills: SkillRecord[];
  skipped: SkippedSkill[];
  fingerprint?: DirFingerprint;
  snapshot?: string;
}

const cut = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n));
const boundTriggers = (t: string[]) => t.slice(0, MAX_TRIGGERS).map(x => cut(x, MAX_TRIGGER_CHARS));

function unreadable(dir: string, why: string): ResolverError {
  return new ResolverError('skill_source_unreadable', `The skill directory ${dir} cannot be read (${why}).`, { suggestion: 'Pass an existing directory you can read with --dir.' });
}

function tooLarge(what: string): ResolverError {
  return new ResolverError('skill_catalog_too_large', `The catalog is over its bound: ${what}.`, { suggestion: `Index at most ${MAX_SKILLS.toLocaleString('en-US')} skills per catalog; split the source into several catalogs.` });
}

const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

interface FollowRegistryCache {
  bySkillName: Map<string, string>;
  byPlugin: Map<string, string>;
}

function loadFollowRegistry(gskillsHome: string, cache: Map<string, FollowRegistryCache | null>): FollowRegistryCache | null {
  let entry = cache.get(gskillsHome);
  if (entry !== undefined) return entry;
  entry = null;
  try {
    const recPath = join(gskillsHome, 'follow', 'records.json');
    if (existsSync(recPath)) {
      const b = readBounded(recPath, 2 * 1024 * 1024);
      if (b !== 'too_large') {
        const doc = JSON.parse(b.toString('utf8')) as { sources?: Record<string, { identity?: unknown; plugin?: unknown; skills?: Array<{ name?: unknown }> }> };
        if (doc?.sources && typeof doc.sources === 'object') {
          const bySkillName = new Map<string, string>();
          const byPlugin = new Map<string, string>();
          for (const [key, src] of Object.entries(doc.sources)) {
            if (!src || typeof src !== 'object') continue;
            const prov = `followed:${typeof src.identity === 'string' && src.identity.trim() ? src.identity.trim() : key}`;
            if (typeof src.plugin === 'string' && src.plugin.trim()) byPlugin.set(src.plugin.trim(), prov);
            if (Array.isArray(src.skills)) {
              for (const sk of src.skills) {
                if (sk && typeof sk.name === 'string' && sk.name.trim() && !bySkillName.has(sk.name.trim())) {
                  bySkillName.set(sk.name.trim(), prov);
                }
              }
            }
          }
          entry = { bySkillName, byPlugin };
        }
      }
    }
  } catch { /* unreadable records.json: fallback to path-derived provider */ }
  cache.set(gskillsHome, entry);
  return entry;
}

/** Detect per-skill followed provider identity from on-disk follow layout + records.json when present. */
function detectFollowedProvider(realSkillMdPath: string, skillName: string, pluginNs: string | undefined, cache: Map<string, FollowRegistryCache | null>): string | undefined {
  const norm = realSkillMdPath.replace(/\\/g, '/');
  const codexMatch = /^(.*?)\/(?:followed|hermes-followed)\/skills\/([^/]+)\//.exec(norm);
  if (codexMatch) {
    const gskillsHome = codexMatch[1] || '/';
    const dirSlug = codexMatch[2]!;
    const reg = loadFollowRegistry(gskillsHome, cache);
    return reg?.bySkillName.get(skillName) ?? reg?.bySkillName.get(dirSlug) ?? `followed:${dirSlug}`;
  }
  const marketMatch = /^(.*?)\/follow\/claude-marketplace\/(?:plugins\/)?([^/]+)\//.exec(norm);
  if (marketMatch) {
    const gskillsHome = marketMatch[1] || '/';
    const pluginSlug = pluginNs ?? marketMatch[2]!;
    const reg = loadFollowRegistry(gskillsHome, cache);
    return reg?.byPlugin.get(pluginSlug) ?? reg?.bySkillName.get(skillName) ?? `followed:${pluginSlug}`;
  }
  return undefined;
}

function sliceUtf8Bytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  return buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '');
}

function pluginNamespace(skillDir: string, root: string, cache: Map<string, string | null>): string | undefined {
  for (let d = skillDir; d === root || d.startsWith(root + sep); d = dirname(d)) {
    let ns = cache.get(d);
    if (ns === undefined) {
      ns = null;
      const manifest = join(d, '.claude-plugin', 'plugin.json');
      if (existsSync(manifest)) {
        try {
          const b = readBounded(manifest, 64 * 1024);
          const name = b === 'too_large' ? undefined : (JSON.parse(b.toString('utf8')) as { name?: unknown }).name;
          if (typeof name === 'string' && PLUGIN_NAME.test(name)) ns = name;
        } catch { /* not a plugin manifest */ }
      }
      cache.set(d, ns);
    }
    if (ns) return ns;
    if (d === root) break;
  }
  return undefined;
}

/**
 * Read a regular file while verifying (dev, ino) against st. Retries once on atomic
 * replacement while re-validating symlink confinement; returns raced: true if a regular
 * file keeps changing across attempts so callers can mark the fingerprint stale.
 */
export function allowSkillRetryTarget(
  targetReal: string,
  targetStat: Stats,
  prevRealDir: string,
  isSym: boolean,
  inside: (p: string) => boolean,
): boolean {
  const base = basename(targetReal);
  return targetStat.isFile() && dirname(targetReal) === prevRealDir && !skippedEntry(base) && (isSym ? (inside(targetReal) || base === 'SKILL.md') : base === 'SKILL.md');
}

export function readRegularWithRetry(
  full: string,
  real: string,
  st: Stats,
  cap: number,
  allowTarget: (targetReal: string, targetStat: Stats) => boolean,
  reader: typeof readHeadRegular = readHeadRegular,
): { head: { bytes: Buffer; size: number; mtimeMs: number } | null; real: string; raced: boolean } {
  let curReal = real;
  let curSt = st;
  for (let attempt = 0; attempt < 2; attempt++) {
    let head: { bytes: Buffer; size: number; mtimeMs: number } | null = null;
    let errCode: string | undefined;
    try {
      head = reader(curReal, cap, curSt);
    } catch (e) {
      errCode = (e as NodeJS.ErrnoException | null)?.code;
      if (errCode !== 'ENOENT' && errCode !== 'ELOOP') return { head: null, real: curReal, raced: false };
    }
    if (head) return { head, real: curReal, raced: false };
    let nextReal: string;
    let nextSt: Stats;
    try {
      nextReal = realpathSync(full);
      nextSt = statSync(nextReal);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      return { head: null, real: curReal, raced: code === 'ENOENT' };
    }
    if (!nextSt.isFile() || !allowTarget(nextReal, nextSt)) return { head: null, real: curReal, raced: false };
    if (errCode !== 'ENOENT' && nextReal === curReal && nextSt.dev === curSt.dev && nextSt.ino === curSt.ino) return { head: null, real: curReal, raced: false };
    curReal = nextReal;
    curSt = nextSt;
  }
  return { head: null, real: curReal, raced: true };
}

function readSkillReferences(
  skillDir: string,
  inside: (p: string) => boolean,
  fp: DirFingerprint,
  fpDirsSeen: Set<string>,
  budget: { visited: number; refFiles: number },
): Pick<SkillRecord, 'refTriggers' | 'refDescription' | 'refBody' | 'refs'> {
  if (budget.refFiles >= MAX_TOTAL_REF_FILES) return {};
  let skillReal: string;
  try { skillReal = realpathSync(skillDir); } catch { return {}; }
  const nestedSkillCache = new Map<string, boolean>();
  const hasNestedSkill = (p: string, isDir: boolean): boolean => {
    if (isDir && p === skillReal) return true;
    const rel = relative(skillReal, p);
    if (!rel) return false;
    const segs = rel.split(sep).filter(Boolean);
    const limit = isDir ? segs.length : segs.length - 1;
    let cur = skillReal;
    for (let i = 0; i < limit; i++) {
      cur = join(cur, segs[i]!);
      let has = nestedSkillCache.get(cur);
      if (has === undefined) {
        if (++budget.visited > MAX_DIRS_VISITED) throw tooLarge(`more than ${MAX_DIRS_VISITED} directories under the --dir roots`);
        try {
          const curMtime = statSync(cur).mtimeMs;
          const curListed = readdirSync(cur, { withFileTypes: true });
          has = curListed.some(e => e.name === 'SKILL.md');
          if (!fpDirsSeen.has(cur)) {
            fpDirsSeen.add(cur);
            fp.dirs.push([cur, curMtime, listingKey(cur, curListed)]);
          }
        } catch {
          has = existsSync(join(cur, 'SKILL.md'));
        }
        nestedSkillCache.set(cur, has);
      }
      if (has) return true;
    }
    return false;
  };
  const allowed = (p: string) => {
    if (!inside(p) || !(p === skillReal || p.startsWith(skillReal + sep))) return false;
    const rel = relative(skillReal, p);
    return !rel || !rel.split(sep).some(seg => seg !== '' && skippedEntry(seg));
  };
  const refRoot = join(skillDir, 'references');
  let rootReal: string;
  try {
    lstatSync(refRoot);
    rootReal = realpathSync(refRoot);
    if (!allowed(rootReal) || !statSync(rootReal).isDirectory()) return {};
  } catch { // silent-read-ok: optional references/ folder may be absent or a broken symlink
    return {};
  }
  if (hasNestedSkill(rootReal, true)) return {};
  const visited = new Set<string>([rootReal]);
  const seenFiles = new Set<string>();
  const queue: [string, number][] = [[refRoot, 0]];
  const triggers: string[] = [];
  const seenTrig = new Set<string>();
  const descs: string[] = [];
  let descChars = 0;
  const bodies: string[] = [];
  let bodyBytes = 0;
  const refs: ReferenceDoc[] = [];
  const pending: Array<{ parsed: ReferenceDoc; childDesc: string; childBody: string }> = [];
  let refCount = 0;
  let subdirsQueued = 0;

  while (queue.length && refCount < MAX_REF_FILES && budget.refFiles < MAX_TOTAL_REF_FILES) {
    if (++budget.visited > MAX_DIRS_VISITED) throw tooLarge(`more than ${MAX_DIRS_VISITED} directories under the --dir roots`);
    const [dir, depth] = queue.shift()!;
    let listed;
    try {
      const mtime = statSync(dir).mtimeMs;
      listed = readdirSync(dir, { withFileTypes: true });
      if (!fpDirsSeen.has(dir)) { fpDirsSeen.add(dir); fp.dirs.push([dir, mtime, listingKey(dir, listed)]); }
    } catch { continue; }
    const names = listed.map(e => e.name).filter(n => !skippedEntry(n)).sort();
    for (const name of names) {
      if (refCount >= MAX_REF_FILES || budget.refFiles >= MAX_TOTAL_REF_FILES) break;
      const full = join(dir, name);
      let real: string;
      let st;
      try {
        const l = lstatSync(full);
        if (l.isSymbolicLink()) {
          real = realpathSync(full);
          if (!allowed(real)) continue;
          st = statSync(real);
        } else {
          st = l;
          real = realpathSync(full);
          if (!allowed(real)) continue;
        }
      } catch { continue; }
      if (st.isDirectory()) {
        if (depth < 1 && subdirsQueued < MAX_REF_SUBDIRS && !visited.has(real) && !hasNestedSkill(real, true)) {
          visited.add(real);
          subdirsQueued++;
          queue.push([full, depth + 1]);
        }
        continue;
      }
      const lowerName = name.toLowerCase();
      const lowerReal = basename(real).toLowerCase();
      if (!st.isFile() || lowerName === 'skill.md' || lowerReal === 'skill.md' || !lowerName.endsWith('.md') || !lowerReal.endsWith('.md')) continue;
      if (hasNestedSkill(real, false) || seenFiles.has(real)) continue;
      const refRead = readRegularWithRetry(
        full,
        real,
        st,
        REF_FILE_CAP_BYTES,
        (tr, ts) => allowed(tr) && ts.isFile() && basename(tr).toLowerCase().endsWith('.md') && basename(tr).toLowerCase() !== 'skill.md' && !hasNestedSkill(tr, false),
      );
      if (!refRead.head) {
        if (refRead.raced) fp.files.push([refRead.real, -1, -1]);
        continue;
      }
      real = refRead.real;
      if (seenFiles.has(real)) continue;
      const head = refRead.head;
      seenFiles.add(real);
      const text = head.bytes.toString('utf8');
      refCount++;
      budget.refFiles++;
      fp.files.push([real, head.size, head.mtimeMs]);
      const stemName = name.slice(0, -3);
      const parsed = parseReferenceDoc(text, stemName);
      let childDesc = '';
      if (parsed.description && descChars < MAX_REF_DESC_CHARS) {
        const chunk = cut(parsed.description, MAX_REF_DESC_CHARS - descChars);
        if (chunk) { descs.push(chunk); descChars += chunk.length + 1; childDesc = chunk; }
      }
      let childBody = '';
      if (parsed.body && bodyBytes < MAX_REF_BODY_BYTES) {
        const rem = MAX_REF_BODY_BYTES - bodyBytes;
        const buf = Buffer.from(parsed.body, 'utf8');
        const chunk = buf.length <= rem ? parsed.body : buf.subarray(0, rem).toString('utf8').replace(/\uFFFD+$/, '');
        if (chunk) { bodies.push(chunk); bodyBytes += Buffer.byteLength(chunk, 'utf8') + 1; childBody = chunk; }
      }
      pending.push({ parsed, childDesc, childBody });
    }
  }
  const childTrigs: string[][] = pending.map(() => []);
  const childSeen: Set<string>[] = pending.map(() => new Set());
  let dupAssoc = 0;
  const maxDupAssoc = MAX_REF_TRIGGERS * 3;
  const admit = (idx: number, rawTrig: string) => {
    const c = cut(rawTrig, MAX_TRIGGER_CHARS);
    if (!c) return;
    const key = c.toLowerCase();
    if (childSeen[idx]!.has(key)) return;
    if (!seenTrig.has(key)) {
      if (seenTrig.size >= MAX_REF_TRIGGERS) return;
      seenTrig.add(key);
      triggers.push(c);
      childSeen[idx]!.add(key);
      childTrigs[idx]!.push(c);
    } else if (dupAssoc < maxDupAssoc) {
      dupAssoc++;
      childSeen[idx]!.add(key);
      childTrigs[idx]!.push(c);
    }
  };
  let maxSec = 0;
  for (let i = 0; i < pending.length; i++) {
    const p = pending[i]!.parsed;
    const nPrimary = p.primaryTriggerCount ?? p.triggers.length;
    for (let j = 0; j < nPrimary; j++) admit(i, p.triggers[j]!);
    const sec = p.triggers.length - nPrimary;
    if (sec > maxSec) maxSec = sec;
  }
  for (let slot = 0; slot < maxSec; slot++) {
    for (let i = 0; i < pending.length; i++) {
      const p = pending[i]!.parsed;
      const nPrimary = p.primaryTriggerCount ?? p.triggers.length;
      const t = p.triggers[nPrimary + slot];
      if (t !== undefined) admit(i, t);
    }
  }
  for (let i = 0; i < pending.length; i++) {
    const { childDesc, childBody } = pending[i]!;
    const ct = childTrigs[i]!;
    if (ct.length || childDesc || childBody) refs.push({ triggers: ct, description: childDesc, body: childBody });
  }
  return {
    ...(triggers.length ? { refTriggers: triggers } : {}),
    ...(descs.length ? { refDescription: descs.join(' . ') } : {}),
    ...(bodies.length ? { refBody: bodies.join('\n') } : {}),
    ...(refs.length ? { refs } : {}),
  };
}

/** Read --dir sources in precedence order; rootNamespaces[i] names dirs[i]'s skills when no plugin manifest does. */
export function readDirSources(dirs: readonly string[], rootNamespaces: readonly (string | undefined)[] = [], harness?: string, rootProviders: readonly (string | undefined)[] = []): SourceRead {
  // gbrain#9559: Claude Code's Skill tool loads only <root>/<name>/SKILL.md, never a checkout's nested copies.
  const maxDepth = harness === 'claude-code' ? 1 : MAX_DEPTH;
  const skills: SkillRecord[] = [];
  const skipped: SkippedSkill[] = [];
  const fp: DirFingerprint = { dirs: [], files: [] };
  const fpDirsSeen = new Set<string>();
  const seen = new Map<string, string>();
  const seenProviders = new Map<string, string | undefined>();
  const nsCache = new Map<string, string | null>();
  const followCache = new Map<string, FollowRegistryCache | null>();
  const budget = { visited: 0, refFiles: 0 };
  let files = 0;
  for (const [di, given] of dirs.entries()) {
    let root: string;
    try {
      root = realpathSync(given);
      if (!statSync(root).isDirectory()) throw unreadable(given, 'not a directory');
    } catch (e) {
      if (e instanceof ResolverError) throw e;
      throw unreadable(given, (e as NodeJS.ErrnoException).code ?? 'unreadable');
    }
    const visitedReal = new Set<string>([root]);
    const readable = [root];
    const inside = (p: string) => readable.some(r => p === r || p.startsWith(r + sep));
    let level: string[] = [root];
    for (let depth = 0; level.length && depth <= maxDepth; depth++) {
      const next: string[] = [];
      for (const dir of level) {
        if (++budget.visited > MAX_DIRS_VISITED) throw tooLarge(`more than ${MAX_DIRS_VISITED} directories under the --dir roots`);
        let entries: string[];
        try {
          const mtime = statSync(dir).mtimeMs;
          const listed = readdirSync(dir, { withFileTypes: true });
          if (!fpDirsSeen.has(dir)) { fpDirsSeen.add(dir); fp.dirs.push([dir, mtime, listingKey(dir, listed)]); }
          entries = listed.map(e => e.name).filter(n => !skippedEntry(n)).sort();
        } catch { skipped.push({ reason: 'unreadable', path: dir }); continue; }
        for (const name of entries) {
          const full = join(dir, name);
          let real = full;
          let at = full;
          let st;
          let isSym = false;
          try {
            const l = lstatSync(full);
            if (l.isSymbolicLink()) {
              isSym = true;
              real = realpathSync(full);
              st = statSync(real);
              if (inside(real)) at = real;
              else if (st.isDirectory() && existsSync(join(real, 'SKILL.md'))) readable.push(real);
              else if (!(st.isFile() && name === 'SKILL.md' && basename(real) === 'SKILL.md')) { skipped.push({ reason: 'symlink_outside_root', path: full }); continue; }
            } else st = l;
          } catch { skipped.push({ reason: 'unreadable', path: full }); continue; }
          if (st.isDirectory()) {
            if (depth < maxDepth && !visitedReal.has(real)) { visitedReal.add(real); next.push(at); }
            continue;
          }
          if (!st.isFile() || name !== 'SKILL.md' || (harness === 'claude-code' && depth !== 1)) continue;
          if (++files > MAX_SKILLS) throw tooLarge(`more than ${MAX_SKILLS} SKILL.md files`);
          let prevRealDir: string;
          try { prevRealDir = realpathSync(dirname(real)); } catch { skipped.push({ reason: 'unreadable', path: full }); continue; }
          const skillRead = readRegularWithRetry(
            full,
            real,
            st,
            SKILL_FILE_CAP_BYTES,
            (tr, ts) => allowSkillRetryTarget(tr, ts, prevRealDir, isSym, inside),
          );
          if (!skillRead.head) {
            const failPath = isSym ? skillRead.real : real;
            if (skillRead.raced) fp.files.push([failPath, -1, -1]);
            skipped.push({ reason: 'unreadable', path: failPath });
            continue;
          }
          if (isSym) real = skillRead.real;
          const head = skillRead.head;
          const text = head.bytes.toString('utf8');
          fp.files.push([real, head.size, head.mtimeMs]);
          const doc = parseSkillDoc(text);
          const skillDir = dirname(at);
          const name0 = cut(doc.name ?? basename(skillDir), MAX_NAME);
          const ns = pluginNamespace(skillDir, root, nsCache) ?? rootNamespaces[di];
          const id = cut(ns ? `${ns}:${name0}` : name0, MAX_ID);
          if (doc.composesProblems?.length) {
            skipped.push({ reason: 'invalid_composes', id, path: real, detail: cut(doc.composesProblems.join('; '), 512) });
            continue;
          }
          if (!doc.modelInvocable) { skipped.push({ reason: 'not_model_invocable', id, path: real }); continue; }
          if (!doc.eligible) { skipped.push({ reason: 'ineligible', id, path: real }); continue; }
          const provider = detectFollowedProvider(real, name0, ns, followCache) ?? rootProviders[di];
          let effectiveId = id;
          const won = seen.get(effectiveId);
          if (won !== undefined) {
            // When two distinct Claude marketplace installs publish the same plugin:skill id,
            // retain the competing install under a marketplace-qualified id so disabling the
            // primary install in project settings can cleanly fall back to the enabled sibling.
            const wonProv = seenProviders.get(effectiveId);
            const altInstall = provider === 'bundled:gsk'
              ? 'gsk@gsk-local'
              : provider?.startsWith('plugin:')
                ? provider.slice('plugin:'.length)
                : undefined;
            const altId = altInstall && provider !== wonProv ? cut(`${altInstall}:${name0}`, MAX_ID) : undefined;
            if (altId && !seen.has(altId)) {
              effectiveId = altId;
            } else {
              skipped.push({ reason: 'duplicate_id', id, path: real, kept: won });
              continue;
            }
          }
          seen.set(effectiveId, real);
          seenProviders.set(effectiveId, provider);
          const refs = readSkillReferences(skillDir, inside, fp, fpDirsSeen, budget);
          // Validate companion docs against dirname(real), matching the stored skill path
          // (including supported external file symlinks to SKILL.md).
          const realSkillDir = dirname(real);
          const insideForHdocs = (p: string) => inside(p) || p === realSkillDir || p.startsWith(realSkillDir + sep);
          const hardeningDocs = doc.hardeningDocs?.length
            ? validateHardeningDocsOnDisk(realSkillDir, insideForHdocs, doc.hardeningDocs, fp)
            : [];
          const provFile = join(realSkillDir, 'provenance.json');
          try {
            const pSt = lstatSync(provFile);
            if (pSt.isFile()) fp.files.push([provFile, pSt.size, pSt.mtimeMs]);
          } catch { /* no provenance.json */ }
          const lesson = readLessonMetaForSkillDir(realSkillDir);
          const tok = doc.body.trim() ? estimateTokens(text) : undefined;
          const tokTrunc = tok !== undefined && head.size > SKILL_FILE_CAP_BYTES ? (true as const) : undefined;
          const skillSha256 = createHash('sha256').update(head.bytes).digest('hex');
          skills.push({ id: effectiveId, name: name0, description: cut(doc.description, MAX_DESCRIPTION), ...(doc.whenToUse ? { whenToUse: cut(doc.whenToUse, MAX_DESCRIPTION) } : {}),
            triggers: boundTriggers(doc.triggers), routing: [], body: doc.body, ...refs, path: real, ...(ns ? { namespace: ns } : {}), ...deprecation(doc.deprecated, doc.replacedBy), ...(doc.audience ? { audience: doc.audience } : {}), ...(doc.jobs ? { jobs: doc.jobs } : {}),
            ...(doc.composes?.length ? { composes: doc.composes } : {}), ...(tok !== undefined ? { tok } : {}), ...(tokTrunc ? { tokTrunc } : {}), ...(doc.mutating !== undefined ? { mutating: doc.mutating } : {}), ...(hardeningDocs.length ? { hardeningDocs } : {}), ...(provider ? { provider } : {}), ...(lesson ? { lesson } : {}),
            ...(doc.failureModes?.length ? { failureModes: doc.failureModes } : {}), ...(doc.antiTriggers?.length ? { antiTriggers: doc.antiTriggers } : {}), ...(doc.checkProfile ? { checkProfile: doc.checkProfile } : {}), ...(doc.guardrails?.length ? { guardrails: doc.guardrails } : {}), skillSha256 });
        }
      }
      level = next.sort();
    }
  }
  return { kind: 'dir', skills, skipped, fingerprint: fp };
}

function validateHardeningDocsOnDisk(
  skillDir: string,
  inside: (p: string) => boolean,
  declared: readonly string[],
  fp?: DirFingerprint,
): string[] {
  let skillReal: string;
  try { skillReal = realpathSync(skillDir); } catch { return []; }
  const nestedSkillCache = new Map<string, boolean>();
  const hasNestedSkillDir = (realFile: string): boolean => {
    const relReal = relative(skillReal, realFile);
    if (!relReal || relReal.startsWith('..')) return true;
    const segs = relReal.split(sep).filter(Boolean);
    let cur = skillReal;
    for (let i = 0; i < segs.length - 1; i++) {
      cur = join(cur, segs[i]!);
      let has = nestedSkillCache.get(cur);
      if (has === undefined) {
        has = existsSync(join(cur, 'SKILL.md'));
        nestedSkillCache.set(cur, has);
      }
      if (has) return true;
    }
    return false;
  };
  const valid: string[] = [];
  for (const rel of declared) {
    const segs = rel.split('/');
    if (segs.some(s => !s || skippedEntry(s)) || segs[segs.length - 1]!.toLowerCase() === 'skill.md') continue;
    const full = join(skillDir, ...segs);
    try {
      lstatSync(full);
      const real = realpathSync(full);
      if (!inside(real) || !real.startsWith(skillReal + sep)) continue;
      const relReal = relative(skillReal, real);
      if (!relReal || relReal.split(sep).some(s => !s || skippedEntry(s))) continue;
      if (basename(real).toLowerCase() === 'skill.md') continue;
      if (hasNestedSkillDir(real)) continue;
      const st = statSync(real);
      if (!st.isFile()) continue;
      fp?.files.push([real, st.size, st.mtimeMs]);
      valid.push(rel);
    } catch (e) {
      // Record absent declared paths in the fingerprint (sentinel [-2, -2]) so creating the
      // companion file later invalidates the index even outside references/.
      const code = (e as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') fp?.files.push([full, -2, -2]);
    }
  }
  return valid;
}

const deprecation = (deprecated: boolean | undefined, replacedBy: string | undefined): Pick<SkillRecord, 'deprecated' | 'replacedBy'> =>
  deprecated ? { deprecated: true, ...(replacedBy ? { replacedBy: cut(replacedBy, MAX_ID) } : {}) } : {};

function invalid(message: string): ResolverError {
  return new ResolverError('skill_source_invalid', message, { suggestion: 'Pass a JSON array of {id, name, description, when_to_use?, triggers?, routing?, body?, path?, eligible?, disable_model_invocation?, deprecated?, replaced_by?, gbrain_jobs?} objects, or OpenClaw\'s skills list --json output as is (at most 10,000 entries, 64 MB).' });
}

const optStr = (v: unknown) => v === undefined || typeof v === 'string';
const optStrList = (v: unknown) => v === undefined || (Array.isArray(v) && v.every(x => typeof x === 'string'));
const optBool = (v: unknown) => v === undefined || typeof v === 'boolean';
const OPENCLAW_HIDDEN = ['disabled', 'blockedByAllowlist', 'blockedByAgentFilter'] as const;
/** boundBody repeated until it changes nothing (each pass only removes text): an over-cap snapshot stores this, so its re-read bounds every body to itself. */
function settledBody(text: string): string {
  let b = boundBody(text);
  for (let next = boundBody(b); next !== b; next = boundBody(b)) b = next;
  return b;
}

/** The first field that makes entry `o` invalid, or null. OpenClaw entries carry no id: the name stands in. */
function badField(o: Record<string, unknown>, openclaw: boolean): string | null {
  if (!openclaw && (typeof o.id !== 'string' || !o.id.trim() || o.id.length > MAX_ID)) return `id (a required string of at most ${MAX_ID} characters)`;
  if (typeof o.name !== 'string' || !o.name.trim() || (openclaw && o.name.length > MAX_ID)) return 'name (a required string)';
  for (const f of ['description', 'when_to_use', 'body', 'path', 'replaced_by', 'audience'] as const) if (!optStr(o[f])) return `${f} (a string)`;
  for (const f of ['triggers', 'routing'] as const) if (!optStrList(o[f])) return `${f} (an array of strings)`;
  for (const f of ['eligible', 'disable_model_invocation', 'deprecated', ...(openclaw ? [...OPENCLAW_HIDDEN, 'modelVisible'] : [])]) if (!optBool(o[f])) return `${f} (a boolean)`;
  return null;
}

/**
 * An adapter's catalog snapshot: `[{id, name, description, when_to_use?, triggers?, routing?, body?, path?, eligible?, disable_model_invocation?, deprecated?, replaced_by?, audience?, gbrain_jobs?}]`,
 * `{skills: [...]}`, or OpenClaw's `skills list --json` document.
 */
export function readJsonSource(text: string): SourceRead {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > JSON_INPUT_CAP_BYTES) throw invalid('The JSON catalog is over 64 MB.');
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw invalid('The JSON catalog does not parse.'); }
  const doc = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  const list = Array.isArray(parsed) ? parsed : doc && Array.isArray(doc.skills) ? doc.skills as unknown[] : null;
  if (!list) throw invalid('The JSON catalog must be an array of skills (or {"skills": [...]}).');
  if (list.length > MAX_SKILLS) throw invalid(`The JSON catalog has ${list.length} skills; the bound is ${MAX_SKILLS}.`);
  const openclaw = !!doc && ('workspaceDir' in doc || 'managedSkillsDir' in doc);
  const bodyOf = bytes > JSON_SOURCE_CAP_BYTES ? settledBody : boundBody;
  const skills: SkillRecord[] = [];
  const skipped: SkippedSkill[] = [];
  const seen = new Map<string, string>();
  list.forEach((e, i) => {
    const o = e as Record<string, unknown>;
    const bad = o && typeof o === 'object' && !Array.isArray(o) ? badField(o, openclaw) : 'the entry (an object)';
    if (bad) {
      const named = o && typeof o === 'object' && typeof o.name === 'string' ? ` (${cut(cleanText(o.name), 64)})` : '';
      const hint = !openclaw && o && typeof o === 'object' && o.id === undefined && typeof o.name === 'string' ? ' OpenClaw\'s skills list --json output is accepted as is, with its workspaceDir and managedSkillsDir.' : '';
      throw invalid(`Entry ${i}${named} is not a valid skill: ${bad} is wrong or missing.${hint}`);
    }
    const id = (openclaw ? o.name as string : o.id as string).trim();
    const at = typeof o.path === 'string' && o.path ? { path: o.path } : {};
    if (o.disable_model_invocation === true) { skipped.push({ reason: 'not_model_invocable', id, ...at }); return; }
    if (o.eligible === false || (openclaw && (OPENCLAW_HIDDEN.some(f => o[f] === true) || o.modelVisible === false))) { skipped.push({ reason: 'ineligible', id, ...at }); return; }
    let composes: SkillCompose[] = [];
    if (Object.hasOwn(o, 'composes')) {
      const parsedComposes = parseComposes(o.composes);
      if (parsedComposes.problems.length > 0) {
        skipped.push({ reason: 'invalid_composes', id, ...at, detail: cut(parsedComposes.problems.join('; '), 512) });
        return;
      }
      composes = parsedComposes.composes;
    }
    if (seen.has(id)) { skipped.push({ reason: 'duplicate_id', id, kept: id }); return; }
    seen.set(id, id);
    const whenToUse = cut(cleanText(o.when_to_use ?? ''), MAX_DESCRIPTION);
    const jobs = parseSkillJobs(o.gbrain_jobs).jobs;
    let tok: number | undefined;
    let tokTrunc: true | undefined;
    if (typeof o.tok === 'number' && Number.isInteger(o.tok) && o.tok >= 0) {
      tok = o.tok;
      if (o.tok_trunc === true || o.tok_trunc === 1) tokTrunc = true;
    } else if (typeof o.body === 'string' && o.body.trim().length > 0) {
      const rawBodyBytes = Buffer.byteLength(o.body, 'utf8');
      if (rawBodyBytes > SKILL_FILE_CAP_BYTES) {
        tok = estimateTokens(sliceUtf8Bytes(o.body, SKILL_FILE_CAP_BYTES));
        tokTrunc = true;
      } else {
        tok = estimateTokens(o.body);
      }
    }
    const mutating = typeof o.mutating === 'boolean' ? o.mutating : undefined;
    const rawProv = typeof o.provider === 'string' ? o.provider.trim() : '';
    // JSON records can only declare untrusted provenance restrictions; never trusted provider authority.
    const provider = /^(?:followed|untrusted|project|plugin):/.test(rawProv) ? cut(rawProv, MAX_ID) : undefined;
    const ns = typeof o.namespace === 'string' && o.namespace.trim() ? cut(o.namespace.trim(), 64) : undefined;
    const rawHardeningDocs = Object.hasOwn(o, 'hardening_docs') ? parseHardeningDocs(o.hardening_docs) : [];
    const hardeningDocs = rawHardeningDocs.length > 0 && at.path
      ? validateHardeningDocsOnDisk(dirname(at.path), () => true, rawHardeningDocs)
      : rawHardeningDocs;
    // JSON sources may carry inert failure_modes/anti_triggers, NEVER check_profile (hard-stripped).
    const parsedAppJson = (Object.hasOwn(o, 'failure_modes') || Object.hasOwn(o, 'anti_triggers'))
      ? parseApplicability({ failure_modes: o.failure_modes, anti_triggers: o.anti_triggers })
      : null;
    skills.push({ id, name: cut(cleanText(o.name), MAX_NAME), description: cut(cleanText(o.description ?? ''), MAX_DESCRIPTION), ...(whenToUse ? { whenToUse } : {}),
      triggers: boundTriggers(((o.triggers as string[] | undefined) ?? []).map(cleanText).filter(Boolean)),
      routing: ((o.routing as string[] | undefined) ?? []).map(cleanText).filter(Boolean).slice(0, MAX_ROUTING_ROWS),
      body: typeof o.body === 'string' ? bodyOf(o.body) : '', ...at, ...(ns ? { namespace: ns } : {}), ...deprecation(o.deprecated === true, typeof o.replaced_by === 'string' ? cleanText(o.replaced_by) : undefined),
      ...(restricted(o.audience) ? { audience: 'owner' as const } : {}), ...(jobs.length ? { jobs } : {}),
      ...(composes.length ? { composes } : {}), ...(tok !== undefined ? { tok } : {}), ...(tokTrunc ? { tokTrunc } : {}), ...(mutating !== undefined ? { mutating } : {}), ...(hardeningDocs.length ? { hardeningDocs } : {}), ...(provider ? { provider } : {}),
      ...(parsedAppJson?.failureModes?.length ? { failureModes: parsedAppJson.failureModes } : {}),
      ...(parsedAppJson?.antiTriggers?.length ? { antiTriggers: parsedAppJson.antiTriggers } : {}),
      ...(parsedAppJson?.guardrails?.length ? { guardrails: parsedAppJson.guardrails } : {}),
      ...((() => { const dLes = at.path ? readLessonMetaForSkillDir(dirname(at.path)) : undefined; if (dLes) return { lesson: dLes }; if (Object.hasOwn(o, 'lesson')) return { lesson: { id, sha: '', vis: 'private' as const, inv: true as const } }; return {}; })()) });
  });
  if (bytes <= JSON_SOURCE_CAP_BYTES) return { kind: 'json', skills, skipped, snapshot: text };
  const skillById = new Map(skills.map(s => [s.id, s]));
  for (const e of list) {
    const o = e as Record<string, unknown>;
    const rawId = openclaw ? (typeof o.name === 'string' ? o.name.trim() : '') : (typeof o.id === 'string' ? o.id.trim() : '');
    const rec = rawId ? skillById.get(rawId) : undefined;
    if (typeof o.body === 'string') {
      const shrunk = settledBody(o.body);
      if (shrunk !== o.body && rec?.tok !== undefined) {
        o.tok = rec.tok;
        if (rec.tokTrunc) o.tok_trunc = true;
      }
      o.body = shrunk;
    }
  }
  return { kind: 'json', skills, skipped, snapshot: JSON.stringify(parsed) };
}

/**
 * Fill a JSON list's skills from SKILL.md folders, matched by name (or the
 * skill's directory name): the JSON list stays the catalog, and a folder
 * skill supplies the body, path and triggers the entry lacks. Folder skills
 * the list does not name are left out.
 */
export function mergeSkillFolders(json: SourceRead, folders: SourceRead): SourceRead {
  const canonPath = (p: string | undefined): string | undefined => {
    if (!p) return undefined;
    try { return realpathSync(p); } catch { return p; }
  };
  const nsOf = (id: string | undefined): string | undefined => {
    if (!id) return undefined;
    const c = id.indexOf(':');
    return c > 0 ? id.slice(0, c) : undefined;
  };
  const bareOf = (id: string): string => {
    const c = id.indexOf(':');
    return c > 0 ? id.slice(c + 1) : id;
  };

  const validByPath = new Map<string, SkillRecord>();
  const validById = new Map<string, SkillRecord>();
  const invalidByPath = new Map<string, SkippedSkill>();
  const invalidById = new Map<string, SkippedSkill>();
  type BareEntry = { kind: 'valid'; rec: SkillRecord; ns?: string } | { kind: 'invalid'; rec: SkippedSkill; ns?: string };
  const bareMap = new Map<string, BareEntry[]>();
  const addBare = (key: string | undefined, entry: BareEntry) => {
    if (!key) return;
    let list = bareMap.get(key);
    if (!list) { list = []; bareMap.set(key, list); }
    list.push(entry);
  };

  for (const f of folders.skills) {
    const cp = canonPath(f.path);
    if (cp && !validByPath.has(cp)) validByPath.set(cp, f);
    if (!validById.has(f.id)) validById.set(f.id, f);
    const entry: BareEntry = { kind: 'valid', rec: f, ns: f.namespace ?? nsOf(f.id) };
    const dirName = f.path ? basename(dirname(f.path)) : undefined;
    for (const k of new Set([f.name, bareOf(f.id), dirName].filter((x): x is string => Boolean(x)))) addBare(k, entry);
  }
  for (const k of folders.skipped) {
    if (k.reason !== 'invalid_composes') continue;
    const cp = canonPath(k.path);
    if (cp && !invalidByPath.has(cp)) invalidByPath.set(cp, k);
    if (k.id && !invalidById.has(k.id)) invalidById.set(k.id, k);
    const entry: BareEntry = { kind: 'invalid', rec: k, ns: nsOf(k.id) };
    const dirName = k.path ? basename(dirname(k.path)) : undefined;
    const keys = new Set([k.id ? bareOf(k.id) : undefined, dirName].filter((x): x is string => Boolean(x)));
    for (const bk of keys) addBare(bk, entry);
  }

  const skipped: SkippedSkill[] = [...json.skipped];
  const skills: SkillRecord[] = [];
  for (const s of json.skills) {
    let f: SkillRecord | undefined;
    let bad: SkippedSkill | undefined;

    // 1. Canonical path match first (exact file identity).
    const sp = canonPath(s.path);
    if (sp && validByPath.has(sp)) f = validByPath.get(sp);
    else if (sp && invalidByPath.has(sp)) bad = invalidByPath.get(sp);
    // 2. Qualified / exact ID match next across valid and invalid folder records.
    else if (validById.has(s.id)) f = validById.get(s.id);
    else if (invalidById.has(s.id)) bad = invalidById.get(s.id);
    // 3. Bare fallback only when unambiguous (never letting an invalid folder in another namespace drop a valid skill).
    else {
      const sNs = s.namespace ?? nsOf(s.id);
      const bareKeys = new Set([s.name, bareOf(s.id)].filter((x): x is string => Boolean(x)));
      for (const bk of bareKeys) {
        const raw = bareMap.get(bk);
        if (!raw?.length) continue;
        const compat = sNs ? raw.filter(e => !e.ns || e.ns === sNs) : raw;
        if (compat.length === 1) {
          if (compat[0]!.kind === 'invalid') bad = compat[0]!.rec;
          else f = compat[0]!.rec;
          break;
        }
        if (compat.length > 1) {
          if (compat.every(e => e.kind === 'valid')) {
            f = (compat[0]! as { kind: 'valid'; rec: SkillRecord }).rec;
            break;
          }
          if (compat.every(e => e.kind === 'invalid')) {
            bad = (compat[0]! as { kind: 'invalid'; rec: SkippedSkill }).rec;
            break;
          }
          // Mixed valid + invalid bare collision across distinct folders/namespaces: do not drop an unrelated valid skill.
        }
      }
    }

    if (bad) {
      skipped.push({
        reason: 'invalid_composes',
        id: s.id,
        ...(bad.path ?? s.path ? { path: bad.path ?? s.path } : {}),
        ...(bad.detail ? { detail: bad.detail } : {}),
      });
      continue;
    }
    if (!f) {
      if (s.hardeningDocs?.length && s.path) {
        const validated = validateHardeningDocsOnDisk(dirname(s.path), () => true, s.hardeningDocs);
        if (validated.length !== s.hardeningDocs.length) {
          const rest = { ...s };
          if (validated.length) rest.hardeningDocs = validated;
          else delete rest.hardeningDocs;
          skills.push(rest);
          continue;
        }
      }
      skills.push(s);
      continue;
    }
    const finalPath = s.path ?? f.path;
    const candidateHdocs = f.hardeningDocs?.length ? f.hardeningDocs : s.hardeningDocs;
    // Validate the merged companion list against the final skill path's directory so
    // a folder-rejected or escaping JSON path is never restored.
    const mergedHdocs = candidateHdocs?.length
      ? (finalPath ? validateHardeningDocsOnDisk(dirname(finalPath), () => true, candidateHdocs) : candidateHdocs)
      : [];
    const tok = f.tok !== undefined ? f.tok : s.tok;
    const tokTrunc = f.tok !== undefined ? f.tokTrunc : s.tokTrunc;
    const mergedRecord: SkillRecord = {
      ...s,
      description: s.description || f.description,
      ...(s.whenToUse ?? f.whenToUse ? { whenToUse: s.whenToUse ?? f.whenToUse } : {}),
      triggers: s.triggers.length ? s.triggers : f.triggers,
      body: s.body || f.body,
      ...(s.refTriggers ?? f.refTriggers ? { refTriggers: s.refTriggers ?? f.refTriggers } : {}),
      ...(s.refDescription ?? f.refDescription ? { refDescription: s.refDescription ?? f.refDescription } : {}),
      ...(s.refBody ?? f.refBody ? { refBody: s.refBody ?? f.refBody } : {}),
      ...(s.refs ?? f.refs ? { refs: s.refs ?? f.refs } : {}),
      ...(finalPath ? { path: finalPath } : {}),
      ...deprecation(s.deprecated ?? f.deprecated, s.replacedBy ?? f.replacedBy),
      ...(s.audience ?? f.audience ? { audience: s.audience ?? f.audience } : {}),
      ...(s.jobs ?? f.jobs ? { jobs: s.jobs ?? f.jobs } : {}),
      ...(s.composes ?? f.composes ? { composes: s.composes ?? f.composes } : {}),
      ...(tok !== undefined ? { tok } : {}),
      ...(tokTrunc ? { tokTrunc } : {}),
      ...((s.mutating === true || f.mutating === true) ? { mutating: true } : (s.mutating ?? f.mutating) !== undefined ? { mutating: s.mutating ?? f.mutating } : {}),
      ...(s.provider ?? f.provider ? { provider: s.provider ?? f.provider } : {}),
      ...(s.failureModes ?? f.failureModes ? { failureModes: s.failureModes ?? f.failureModes } : {}),
      ...(s.antiTriggers ?? f.antiTriggers ? { antiTriggers: s.antiTriggers ?? f.antiTriggers } : {}),
      ...(s.guardrails ?? f.guardrails ? { guardrails: s.guardrails ?? f.guardrails } : {}),
      // Never admit checkProfile on kind='json' merged sources (hard-stripped).
    };
    if (mergedHdocs.length) mergedRecord.hardeningDocs = mergedHdocs;
    else delete mergedRecord.hardeningDocs;
    skills.push(mergedRecord);
  }
  return { ...json, skills, skipped };
}

/**
 * Validate composition metadata on an adapter-supplied bundled source so
 * malformed `composes:` fails closed identically across all 5 ingestion paths.
 */
export function normalizeBundledSource(src: SourceRead): SourceRead {
  const skills: SkillRecord[] = [];
  const skipped: SkippedSkill[] = [...src.skipped];
  for (const s of src.skills) {
    const raw = s as SkillRecord & { composesProblems?: string[] };
    if (Array.isArray(raw.composesProblems) && raw.composesProblems.length > 0) {
      skipped.push({
        reason: 'invalid_composes',
        id: s.id,
        ...(s.path ? { path: s.path } : {}),
        detail: cut(raw.composesProblems.join('; '), 512),
      });
      continue;
    }
    if (Object.hasOwn(s, 'composes') && s.composes !== undefined) {
      const parsed = parseComposes(s.composes);
      if (parsed.problems.length > 0) {
        skipped.push({
          reason: 'invalid_composes',
          id: s.id,
          ...(s.path ? { path: s.path } : {}),
          detail: cut(parsed.problems.join('; '), 512),
        });
        continue;
      }
      if (parsed.composes.length > 0) {
        skills.push({ ...s, composes: parsed.composes });
      } else {
        const rest = { ...s };
        delete rest.composes;
        skills.push(rest);
      }
      continue;
    }
    skills.push(s);
  }
  return { ...src, skills, skipped };
}

function readSmallJson(path: string): unknown {
  try {
    // Resolve symlinks then open non-blocking regular-file-only so a FIFO in project
    // .claude/settings.json can never block the synchronous hook event loop.
    const real = realpathSync(path);
    const head = readHeadRegular(real, CLAUDE_PLUGIN_FILE_CAP_BYTES + 1);
    if (!head || head.size > CLAUDE_PLUGIN_FILE_CAP_BYTES) return null;
    return JSON.parse(head.bytes.toString('utf8'));
  } catch { return null; }
}

/**
 * Claude Code's enabled user-scope plugins as SKILL.md roots: `{plugin}@{marketplace}` ids
 * that settings.json's enabledPlugins sets true and installed_plugins.json
 * (version 2: a list of installs per id; version 1: one install) records
 * with an existing installPath. A plugin's skills are namespaced by its
 * manifest name, else by the id's plugin part.
 */
export function claudePluginRoots(claudeDir: string): { roots: string[]; namespaces: (string | undefined)[]; providers: (string | undefined)[]; files: string[] } {
  const settingsPath = join(claudeDir, 'settings.json');
  const installedPath = join(claudeDir, 'plugins', 'installed_plugins.json');
  const enabled = (readSmallJson(settingsPath) as { enabledPlugins?: Record<string, unknown> } | null)?.enabledPlugins;
  const installed = (readSmallJson(installedPath) as { plugins?: Record<string, unknown> } | null)?.plugins;
  const files = [settingsPath, installedPath].filter(f => existsSync(f));
  const roots: string[] = [];
  const namespaces: (string | undefined)[] = [];
  const providers: (string | undefined)[] = [];
  if (!enabled || typeof enabled !== 'object' || !installed || typeof installed !== 'object') return { roots, namespaces, providers, files };
  for (const id of Object.keys(installed).sort()) {
    if (!Object.hasOwn(enabled, id) || enabled[id] !== true) continue;
    const raw = installed[id];
    const installs = (Array.isArray(raw) ? raw : [raw]) as { scope?: unknown; installPath?: unknown }[];
    const install = installs.find(x => x && typeof x === 'object' && (x.scope === undefined || x.scope === 'user') && typeof x.installPath === 'string' && isAbsolute(x.installPath));
    if (!install) continue;
    const path = install.installPath as string;
    try { if (!statSync(path).isDirectory()) continue; } catch { continue; }
    const plugin = id.split('@')[0]!;
    roots.push(path);
    namespaces.push(PLUGIN_NAME.test(plugin) ? plugin : undefined);
    // Only gskills' own local marketplace id (gsk@gsk-local) receives bundled trust;
    // every other plugin retains its full plugin@marketplace identity so two marketplaces
    // publishing the same plugin name cannot share provider trust.
    providers.push(id === 'gsk@gsk-local' ? 'bundled:gsk' : `plugin:${id}`);
  }
  return { roots, namespaces, providers, files };
}

/** Map every installed Claude Code plugin's real installPath to its exact install id (`plugin@marketplace`), sorted longest-root-first. */
export function claudePluginInstallRoots(claudeDir: string): Array<{ realRoot: string; installId: string }> {
  const installedPath = join(claudeDir, 'plugins', 'installed_plugins.json');
  const installed = (readSmallJson(installedPath) as { plugins?: Record<string, unknown> } | null)?.plugins;
  if (!installed || typeof installed !== 'object') return [];
  const entries: Array<{ realRoot: string; installId: string }> = [];
  for (const id of Object.keys(installed).sort()) {
    const raw = installed[id];
    const installs = (Array.isArray(raw) ? raw : [raw]) as { scope?: unknown; installPath?: unknown }[];
    for (const inst of installs) {
      if (!inst || typeof inst !== 'object' || typeof inst.installPath !== 'string' || !isAbsolute(inst.installPath)) continue;
      let realRoot = inst.installPath;
      try { realRoot = realpathSync(realRoot); } catch { /* keep given path */ }
      entries.push({ realRoot: realRoot.replace(/\\/g, '/').replace(/\/+$/, ''), installId: id });
    }
  }
  entries.sort((a, b) => b.realRoot.length - a.realRoot.length || (a.installId < b.installId ? -1 : a.installId > b.installId ? 1 : 0));
  return entries;
}

function defaultManagedClaudeSettingsPath(): string | null {
  if (process.platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  if (process.platform === 'linux') return '/etc/claude-code/managed-settings.json';
  return null;
}

function nearestGitRootSync(startDir: string): string | null {
  let cur = startDir;
  for (let depth = 0; depth < 64; depth++) {
    if (existsSync(join(cur, '.git'))) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * Read Claude Code user/project/local/managed `enabledPlugins` overrides for `projectDir`,
 * merging boolean entries key-by-key in Claude Code precedence order:
 *   user settings.json < user settings.local.json
 *   < git-root .claude/settings.json < git-root .claude/settings.local.json
 *   < projectDir .claude/settings.json < projectDir .claude/settings.local.json < managed-settings.json.
 * Returns the sorted plugin ids whose effective override is `false`.
 */
export function readDisabledClaudePlugins(
  projectDir: string,
  opts: { claudeDir?: string; userHome?: string; managedSettingsPath?: string | null } = {},
): string[] {
  const realOrRaw = (p: string): string => {
    try { return realpathSync(p); } catch { return p; }
  };
  const proj = projectDir ? realOrRaw(projectDir) : '';
  const home = opts.userHome ? realOrRaw(opts.userHome) : '';
  const files: string[] = [];
  if (opts.claudeDir) {
    files.push(join(opts.claudeDir, 'settings.json'));
    files.push(join(opts.claudeDir, 'settings.local.json'));
  }
  if (proj && proj !== home) {
    const gitRoot = nearestGitRootSync(proj);
    if (gitRoot && gitRoot !== proj && gitRoot !== home) {
      files.push(join(gitRoot, '.claude', 'settings.json'));
      files.push(join(gitRoot, '.claude', 'settings.local.json'));
    }
    files.push(join(proj, '.claude', 'settings.json'));
    files.push(join(proj, '.claude', 'settings.local.json'));
  }
  const managed = opts.managedSettingsPath === undefined ? defaultManagedClaudeSettingsPath() : opts.managedSettingsPath;
  if (managed) files.push(managed);

  const merged = new Map<string, boolean>();
  const seenFiles = new Set<string>();
  for (const f of files) {
    if (!f || seenFiles.has(f)) continue;
    seenFiles.add(f);
    if (!existsSync(f)) continue;
    const parsed = readSmallJson(f) as { enabledPlugins?: unknown } | null;
    const ep = parsed?.enabledPlugins;
    if (!ep || typeof ep !== 'object' || Array.isArray(ep)) continue;
    for (const [k, v] of Object.entries(ep as Record<string, unknown>)) {
      if (typeof v === 'boolean') merged.set(k, v);
    }
  }
  const disabled: string[] = [];
  for (const [k, v] of merged) if (v === false) disabled.push(k);
  disabled.sort();
  return disabled;
}

export interface DisabledPluginMetaView {
  id: string;
  name: string;
  ns?: string;
  path?: string;
  prov?: string;
}

export interface DisabledPluginCatalogView {
  receipt: { catalog: { source: { kind: string; claude_dir?: string } } };
  ix: {
    n: number;
    meta(doc: number): DisabledPluginMetaView;
    docOfId(id: string, check?: () => void): number;
    claudePluginInstallRootsCache?: Array<{ realRoot: string; installId: string }> | null;
  };
}

/**
 * Create a per-turn memoized predicate checking whether `(c, doc)` belongs to a
 * Claude Code plugin effectively disabled in user/project/local/managed settings.
 * Avoids repeated sync `realpathSync` calls and restricts bare-namespace fallback
 * so disabling `foo@mkt1` never hides an enabled `foo@mkt2` install.
 */
export function createDisabledClaudePluginChecker(
  loaded: readonly DisabledPluginCatalogView[],
  disabledClaudePlugins: readonly string[] | undefined,
): ((c: number, doc: number) => boolean) | undefined {
  if (!disabledClaudePlugins?.length) return undefined;
  const disabledSet = new Set(disabledClaudePlugins);
  const disabledBare = new Set<string>();
  for (const id of disabledSet) {
    const at = id.indexOf('@');
    disabledBare.add(at > 0 ? id.slice(0, at) : id);
  }
  const docCache = new Map<string, boolean>();
  const ambiguousBareByCatalog = new Map<number, ReadonlySet<string>>();

  const getInstallRoots = (l: DisabledPluginCatalogView): Array<{ realRoot: string; installId: string }> | null => {
    const claudeDir = l.receipt.catalog.source.claude_dir;
    if (!claudeDir) return null;
    if (l.ix.claudePluginInstallRootsCache === undefined) {
      try { l.ix.claudePluginInstallRootsCache = claudePluginInstallRoots(claudeDir); } catch { l.ix.claudePluginInstallRootsCache = null; }
    }
    return l.ix.claudePluginInstallRootsCache;
  };

  const getAmbiguousBare = (c: number, l: DisabledPluginCatalogView): ReadonlySet<string> => {
    let set = ambiguousBareByCatalog.get(c);
    if (set) return set;
    const amb = new Set<string>();
    const roots = getInstallRoots(l);
    if (roots) {
      for (const entry of roots) {
        if (!disabledSet.has(entry.installId)) {
          const at = entry.installId.indexOf('@');
          amb.add(at > 0 ? entry.installId.slice(0, at) : entry.installId);
        }
      }
    }
    ambiguousBareByCatalog.set(c, amb);
    return amb;
  };

  return (c: number, doc: number): boolean => {
    const key = `${c}:${doc}`;
    const cached = docCache.get(key);
    if (cached !== undefined) return cached;
    const l = loaded[c];
    if (!l || l.receipt.catalog.source.kind !== 'claude_plugins') {
      docCache.set(key, false);
      return false;
    }
    const meta = l.ix.meta(doc);
    let installId: string | null = null;
    if (meta.prov === 'bundled:gsk') installId = 'gsk@gsk-local';
    else if (meta.prov?.startsWith('plugin:')) installId = meta.prov.slice('plugin:'.length);
    else if (meta.path) {
      const roots = getInstallRoots(l);
      if (roots?.length) {
        let normPath = meta.path;
        try { normPath = realpathSync(normPath); } catch { /* keep indexed path */ }
        normPath = normPath.replace(/\\/g, '/');
        for (const entry of roots) {
          if (normPath === entry.realRoot || normPath.startsWith(`${entry.realRoot}/`)) {
            installId = entry.installId;
            break;
          }
        }
      }
    }
    let disabled: boolean;
    if (installId !== null) {
      disabled = disabledSet.has(installId);
    } else {
      const ns = meta.ns ?? (meta.id.includes(':') ? meta.id.slice(0, meta.id.indexOf(':')) : undefined);
      const bareNs = ns && ns.includes('@') ? ns.slice(0, ns.indexOf('@')) : ns;
      disabled = Boolean(bareNs && disabledBare.has(bareNs) && !getAmbiguousBare(c, l).has(bareNs));
    }
    docCache.set(key, disabled);
    return disabled;
  };
}

/** Canonical bare-namespace skill id (`ns:slug`) for a marketplace-disambiguated id (`install@mkt:slug`), else null. */
export function canonicalPluginSkillId(meta: DisabledPluginMetaView): string | null {
  const at = meta.id.indexOf('@');
  const col = meta.id.indexOf(':');
  if (at > 0 && col > at) {
    const ns = meta.ns ?? meta.id.slice(0, at);
    return `${ns}:${meta.id.slice(col + 1)}`;
  }
  return null;
}

/** Native host-facing load selector (`ns:slug`) for a skill record, keeping marketplace disambiguation internal. */
export function displayPluginSkillId(meta: DisabledPluginMetaView): string {
  return canonicalPluginSkillId(meta) ?? meta.id;
}

/** Expand stock `gsk:` / `gsk@gsk-local:` skill IDs into raw and bare/`gsk:` aliases without stripping foreign `@` prefixes. */
export function expandStockSkillIds(items?: Iterable<string> | null): Set<string> {
  const set = new Set<string>();
  if (!items) return set;
  for (const s of items) {
    if (typeof s !== 'string') continue;
    const t = s.trim();
    if (!t) continue;
    set.add(t);
    if (t.startsWith('gsk@gsk-local:')) {
      const slug = t.slice('gsk@gsk-local:'.length);
      if (slug) {
        set.add(`gsk:${slug}`);
        set.add(slug);
      }
    } else if (t.startsWith('gsk:')) {
      const slug = t.slice(4);
      if (slug) set.add(slug);
    } else if (!t.includes(':')) {
      set.add(`gsk:${t}`);
    }
  }
  return set;
}

/** True when a marketplace-disambiguated plugin sibling is shadowed by an enabled earlier sibling of the same canonical `ns:slug`. */
export function isShadowedByLivePluginSibling(
  catalog: DisabledPluginCatalogView,
  c: number,
  doc: number,
  isDisabled?: (c: number, doc: number) => boolean,
  check?: () => void,
): boolean {
  if (catalog.receipt.catalog.source.kind !== 'claude_plugins') return false;
  const meta = catalog.ix.meta(doc);
  const canon = canonicalPluginSkillId(meta);
  if (!canon) return false;
  const primaryDoc = catalog.ix.docOfId(canon, check);
  if (primaryDoc >= 0 && primaryDoc !== doc && !isDisabled?.(c, primaryDoc)) return true;
  // If multiple disambiguated alternates exist for the same canonical id (including manifest-renamed namespaces),
  // keep only the earliest live doc.
  for (let d = 0; d < doc; d++) {
    if (d === primaryDoc) continue;
    const m = catalog.ix.meta(d);
    if (canonicalPluginSkillId(m) === canon && !isDisabled?.(c, d)) return true;
  }
  return false;
}

/** Look up an enabled doc for `id` in `catalog`, falling back to a live marketplace-disambiguated sibling when the primary copy is disabled. */
export function findLiveDocInCatalog(
  catalog: DisabledPluginCatalogView,
  c: number,
  id: string,
  isDisabled?: (c: number, doc: number) => boolean,
  check?: () => void,
): number {
  const doc = catalog.ix.docOfId(id, check);
  if (doc >= 0 && !isDisabled?.(c, doc)) return doc;
  if (isDisabled && catalog.receipt.catalog.source.kind === 'claude_plugins') {
    const col = id.indexOf(':');
    if (col > 0 && !id.slice(0, col).includes('@')) {
      for (let d = 0; d < catalog.ix.n; d++) {
        if ((d & 63) === 0) check?.();
        const m = catalog.ix.meta(d);
        if (canonicalPluginSkillId(m) === id && !isDisabled(c, d)) return d;
      }
    }
  }
  return -1;
}

/** The skills of Claude Code's enabled user-scope plugins; the fingerprint also covers the two plugin records. */
export function readClaudePluginSources(claudeDir: string): SourceRead {
  const { roots, namespaces, providers, files } = claudePluginRoots(claudeDir);
  const read = roots.length ? readDirSources(roots, namespaces, undefined, providers) : { kind: 'dir' as const, skills: [], skipped: [], fingerprint: { dirs: [], files: [] } };
  const fp = read.fingerprint!;
  const pluginsDir = join(claudeDir, 'plugins');
  try { fp.dirs.unshift([pluginsDir, statSync(pluginsDir).mtimeMs]); } catch { /* no plugins yet */ }
  for (const f of files) { try { const st = statSync(f); fp.files.unshift([f, st.size, st.mtimeMs]); } catch { /* raced away */ } }
  return { ...read, kind: 'claude_plugins' };
}

/** Attach a routing file's rows to skills by name (or directory name); returns rows that matched no skill. */
export function applyRouting(skills: SkillRecord[], path: string): { rows: number; unmatched: number; stat: [string, number, number] } {
  let real: string;
  try { real = realpathSync(path); } catch (e) { throw unreadable(path, (e as NodeJS.ErrnoException).code ?? 'unreadable'); }
  const b = readBounded(real, ROUTING_FILE_CAP_BYTES);
  if (b === 'too_large') throw new ResolverError('skill_source_invalid', 'The routing file is over 1 MB.', { suggestion: 'Pass one RESOLVER-style routing table of at most 1 MB with --routing.' });
  const st = statSync(real);
  const rows = parseRoutingTable(b.toString('utf8'));
  const byName = new Map<string, SkillRecord>();
  for (const s of skills) {
    if (!byName.has(s.name)) byName.set(s.name, s);
    const dirName = s.path ? basename(dirname(s.path)) : undefined;
    if (dirName && !byName.has(dirName)) byName.set(dirName, s);
  }
  let unmatched = 0;
  for (const r of rows) {
    const s = byName.get(r.skill);
    if (!s) { unmatched++; continue; }
    const t = cleanText(r.trigger);
    const key = t.toLowerCase();
    if (!t || s.triggers.some(x => x.toLowerCase() === key) || s.routing.some(x => x.toLowerCase() === key) || s.routing.length >= MAX_ROUTING_ROWS) continue;
    s.routing.push(t);
  }
  return { rows: rows.length, unmatched, stat: [real, st.size, st.mtimeMs] };
}
