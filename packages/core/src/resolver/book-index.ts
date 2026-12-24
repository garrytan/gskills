/**
 * Zero-LLM deterministic book-index surfacing for hook lanes.
 *
 * Reads store-scoped `<state>/books/state/<store-id>/book-index.json` (and
 * `<state>/books/<store-id>/book-index.json`), merges on read (<1 ms, zero
 * network, zero LLM), and emits a valid `BlockLine` row whose `id` is the
 * matching distilled `mine` skill or `book-to-skills` (NEVER a raw file path).
 *
 * Enforces all five guards (fail-closed):
 *  1. Active store scoping (when `GSKILLS_BOOKS_DIR` or `./books/.gskills-books` is active).
 *  2. Public-only visibility allowlist (`visibility === 'public'`, never `'private'`).
 *  3. Opt-out via `gskills skills off book-to-skills` (`state.json` `disabled_skills` / `hiddenSkills`).
 *  4. Initiative levels 1-3 only (strictly off at level 0).
 *  5. Authenticated `audience: owner` (Hermes/multi-sender safe: requires `owner_sender_ids` match on Hermes unless explicitly authenticated by caller).
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { gskillsStateRoot, type HostRuntimeData } from '../host.js';
import {
  BLOCK_TOKEN_CAP,
  LESSON_CITE_FOOTER,
  estimateTokens,
  loadLine,
  renderBlock,
  renderBlockGroups,
  suggestionLine,
  type BlockLine,
  type Harness,
} from './block.js';
import { readReceipt } from './catalog-files.js';
import { evaluateLessonBoundary, loadRevocationStore, type CallerScope, type LessonBoundaryDecision, type RevocationSnapshot } from './lesson-policy.js';
import { canonicalPluginSkillId, createDisabledClaudePluginChecker, displayPluginSkillId, expandStockSkillIds, findLiveDocInCatalog, isShadowedByLivePluginSibling } from './sources.js';
import { isHostShadowedId, isTrustedHostShadowedSkill, isUnreceiptedProjectCatalog } from './host-shadowed.js';
import { queryTermsWithIntent, stripNegatedClausesDetailed } from './tokenize.js';
import {
  bindComposeTarget,
  composeFixFor,
  expandComposedSkills,
  type ComposeCatalogView,
  type ComposeDiagnostic,
  type ComposeTurnReport,
} from './compose.js';
import { SKILL_COMPOSES_MAX } from './frontmatter.js';
import {
  COMPOSE_MAX_CHILDREN_DEFAULT,
  COMPOSE_MAX_DEPTH_DEFAULT,
  COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT,
  DEFAULT_SESSION_TOKEN_BUDGET,
  readResolverSettings,
  type ComposeSettings,
} from './config.js';
import { readHeadRegular } from './fsutil.js';
import { IndexReader } from './index-format.js';
import { catalogFile, CLAUDE_PLUGINS_CATALOG } from './paths.js';
import { capUtf8, extractProhibitedSkillIds, MATCH_STRENGTHS, MESSAGE_CAP_BYTES, RESUGGEST_AFTER_TURNS, type MatchStrength, type Suggestion, type TurnOutput } from './resolve.js';
import { freshState, loadSession, type TurnDelta } from './session.js';
import { lexTerms } from './tokenize.js';

const BOOK_INDEX_FILE_CAP_BYTES = 2 * 1024 * 1024;
const BOOK_INDEX_TOTAL_CAP_BYTES = 2 * 1024 * 1024;
const STATE_FILE_CAP_BYTES = 2 * 1024 * 1024;
const MAX_STORES_SCAN = 64;
const MAX_BOOKS_SCAN = 2048;
const MATCH_SCORE_THRESHOLD = 4;
const VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,127}$/;

const GENERIC_WORDS = new Set([
  'about', 'after', 'again', 'also', 'always', 'author', 'based', 'basic', 'before',
  'being', 'below', 'between', 'book', 'books', 'build', 'chapter', 'chapters', 'check',
  'code', 'complete', 'concept', 'concepts', 'could', 'create', 'data', 'default', 'design',
  'docs', 'document', 'draft', 'edition', 'effective', 'engineering', 'essential', 'every',
  'example', 'file', 'files', 'first', 'foundations', 'from', 'guide', 'handbook', 'have',
  'help', 'here', 'howto', 'index', 'info', 'into', 'intro', 'introduction', 'just',
  'know', 'learn', 'library', 'like', 'list', 'local', 'make', 'manual', 'modern', 'more',
  'most', 'need', 'next', 'note', 'notes', 'only', 'open', 'other', 'overview', 'page',
  'pages', 'part', 'pattern', 'patterns', 'plan', 'practical', 'practice', 'practices',
  'primer', 'principle', 'principles', 'project', 'read', 'reading', 'reference', 'review',
  'rule', 'rules', 'same', 'section', 'sections', 'shelf', 'should', 'show', 'simple',
  'skill', 'skills', 'some', 'source', 'standard', 'standards', 'start', 'step', 'steps',
  'study', 'summary', 'system', 'systems', 'take', 'tell', 'test', 'text', 'than', 'that',
  'their', 'them', 'then', 'there', 'these', 'they', 'thing', 'things', 'this', 'through',
  'time', 'title', 'topic', 'topics', 'turn', 'under', 'using', 'very', 'want', 'what',
  'when', 'where', 'which', 'while', 'will', 'with', 'without', 'work', 'working', 'would',
  'write', 'your',
]);

export interface BookIndexEntry {
  readonly store_id: string;
  readonly book_id?: string;
  readonly shelf_slug: string;
  readonly title: string;
  readonly visibility: string;
  readonly sensitivity?: string;
  readonly atoms_verified?: number;
  readonly public_atoms_verified?: number;
  readonly outcome?: string;
  readonly skill_slug?: string | null;
  readonly digest_slug?: string | null;
  readonly concepts: readonly string[];
}

export interface BookIndexStore {
  readonly store_id: string;
  readonly book_root: string | null;
  readonly book_count: number;
}

export interface MergedBookIndex {
  readonly schema_version: 1;
  readonly stores: readonly BookIndexStore[];
  readonly books: readonly BookIndexEntry[];
}

export interface BookSurfacingContext {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly activeStoreId: string | null;
  readonly defaultStoreId: string;
  readonly booksStateRoots?: readonly string[];
  readonly disabledSkills: readonly string[];
  readonly excludedSkills?: readonly string[];
  readonly hostShadowedSkills?: readonly string[];
  readonly audience: 'owner' | 'others';
  readonly initiativeLevel: number;
}

export interface CatalogSkillInfo {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly path?: string;
  readonly catalog: string;
  readonly namesOnly: boolean;
  readonly aud?: 1;
  readonly dep?: 1;
  readonly rev?: string;
  readonly vaulted?: boolean;
  readonly hasComposes?: boolean;
  readonly catalogIndex?: number;
  readonly readerIndex?: number;
  readonly docIndex?: number;
}

export interface BookSurfacingMatch {
  readonly book: BookIndexEntry;
  readonly targetSkill: CatalogSkillInfo;
  readonly matchedConcepts: readonly string[];
  readonly score: number;
  readonly strongMatch: boolean;
  readonly line: BlockLine;
}

function realPathOrResolve(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    const base = abs.slice(parent.length).replace(/^[/\\]+/, '');
    return join(realPathOrResolve(parent), base);
  }
}

export function computeBookStoreId(bookRoot: string): string {
  return createHash('sha256').update(realPathOrResolve(bookRoot)).digest('hex').slice(0, 12);
}

export function resolveActiveBookStoreId(
  stateRoot: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): { activeStoreId: string | null; explicit: boolean; defaultStoreId: string } {
  const defaultStoreId = computeBookStoreId(join(stateRoot, 'books'));
  const envDir = env.GSKILLS_BOOKS_DIR?.trim();
  if (envDir) {
    return {
      activeStoreId: computeBookStoreId(resolve(cwd, envDir)),
      explicit: true,
      defaultStoreId,
    };
  }
  const marker = join(cwd, 'books', '.gskills-books');
  try {
    if (existsSync(marker)) {
      return {
        activeStoreId: computeBookStoreId(resolve(cwd, 'books')),
        explicit: true,
        defaultStoreId,
      };
    }
  } catch {
    // ignore unreadable cwd
  }
  return { activeStoreId: null, explicit: false, defaultStoreId };
}

function stripSkillPrefix(id: string): string {
  const s = id.trim();
  if (s.startsWith('gsk@gsk-local:')) return s.slice('gsk@gsk-local:'.length);
  return s.startsWith('gsk:') ? s.slice(4) : s;
}

function readGskillsStateSummary(stateRoot: string): {
  exists: boolean;
  readable: boolean;
  level: number | null;
  disabledSkills: string[];
} {
  const stateFile = join(stateRoot, 'state.json');
  if (!existsSync(stateFile)) {
    return { exists: false, readable: true, level: null, disabledSkills: [] };
  }
  try {
    const head = readHeadRegular(stateFile, STATE_FILE_CAP_BYTES);
    if (!head || head.size > STATE_FILE_CAP_BYTES) {
      return { exists: true, readable: false, level: null, disabledSkills: [] };
    }
    const doc = JSON.parse(head.bytes.toString('utf8')) as Record<string, unknown>;
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      return { exists: true, readable: false, level: null, disabledSkills: [] };
    }
    const level = typeof doc.level === 'number' && Number.isInteger(doc.level) && doc.level >= 0 && doc.level <= 3
      ? doc.level
      : null;
    const disabledSkills = Array.isArray(doc.disabled_skills)
      ? doc.disabled_skills.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(stripSkillPrefix)
      : [];
    return { exists: true, readable: true, level, disabledSkills };
  } catch {
    return { exists: true, readable: false, level: null, disabledSkills: [] };
  }
}

function readConfigInitiativeLevel(section: Record<string, unknown>): number | null {
  for (const key of ['initiative_level', 'level'] as const) {
    const v = section[key];
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 3) return v;
  }
  return null;
}

/**
 * Evaluate all five surfacing guards for a hook lane turn (zero network, zero LLM, <0.2 ms).
 */
function resolveBookStateRoots(stateRoot: string, env: NodeJS.ProcessEnv): {
  ok: true;
  primaryBooksStateRoot: string;
  booksStateRoots: string[];
} | { ok: false } {
  const home = env.HOME || env.USERPROFILE || homedir();
  let gskillsRoot: string;
  let unscopedGskillsRoot: string;
  try {
    gskillsRoot = gskillsStateRoot(env, home);
    // hooks.ts sets GSKILLS_STATE_ROOT=<gbrainDir> on GBrain-linked installs; also resolve the
    // gskills books/state root ignoring GSKILLS_STATE_ROOT so CLI writes under ~/.gskills are found.
    unscopedGskillsRoot = gskillsStateRoot({ ...env, GSKILLS_STATE_ROOT: undefined }, home);
  } catch {
    return { ok: false };
  }
  const canonState = realPathOrResolve(stateRoot);
  const canonGskills = realPathOrResolve(gskillsRoot);
  const canonUnscoped = realPathOrResolve(unscopedGskillsRoot);
  const hasHookStateJson = existsSync(join(stateRoot, 'state.json'));
  const explicitStateRootEqualsHook =
    Boolean(env.GSKILLS_STATE_ROOT?.trim()) && canonGskills === canonState && canonUnscoped !== canonState;
  const candidateRoot = explicitStateRootEqualsHook ? unscopedGskillsRoot : gskillsRoot;
  const sameRoot = realPathOrResolve(candidateRoot) === canonState;
  const useGskillsRoot =
    !sameRoot && (Boolean(env.GSKILLS_HOME?.trim()) || !hasHookStateJson || explicitStateRootEqualsHook);
  if (useGskillsRoot) {
    const primaryBooksStateRoot =
      hasHookStateJson && !env.GSKILLS_HOME?.trim() ? stateRoot : candidateRoot;
    return { ok: true, primaryBooksStateRoot, booksStateRoots: [candidateRoot, stateRoot] };
  }
  return { ok: true, primaryBooksStateRoot: stateRoot, booksStateRoots: [stateRoot] };
}

export function readBookSurfacingGate(
  stateRoot: string,
  configSection: Record<string, unknown>,
  harness: string,
  hookEvent: { senderId?: string },
  ownerSenders: readonly string[] | null,
  opts: {
    audience?: 'owner' | 'others';
    hiddenSkills?: readonly string[];
    hostShadowedSkills?: readonly string[];
    exclude?: readonly string[];
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): BookSurfacingContext {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const resolvedRoots = resolveBookStateRoots(stateRoot, env);
  if (!resolvedRoots.ok) {
    return {
      enabled: false,
      reason: 'invalid_state_root',
      activeStoreId: null,
      defaultStoreId: computeBookStoreId(join(stateRoot, 'books')),
      booksStateRoots: [stateRoot],
      disabledSkills: [],
      audience: 'others',
      initiativeLevel: 0,
    };
  }
  const { primaryBooksStateRoot, booksStateRoots } = resolvedRoots;
  const { activeStoreId, defaultStoreId } = resolveActiveBookStoreId(primaryBooksStateRoot, cwd, env);
  const primaryStateInfo = readGskillsStateSummary(primaryBooksStateRoot);
  const hookStateInfo = primaryBooksStateRoot === stateRoot ? null : readGskillsStateSummary(stateRoot);
  if (!primaryStateInfo.readable || (hookStateInfo && !hookStateInfo.readable)) {
    return {
      enabled: false,
      reason: 'unreadable_state_json',
      activeStoreId,
      defaultStoreId,
      booksStateRoots,
      disabledSkills: [],
      audience: 'others',
      initiativeLevel: 0,
    };
  }
  const stateInfo = {
    level: primaryStateInfo.level ?? hookStateInfo?.level ?? null,
    disabledSkills: [...new Set([...primaryStateInfo.disabledSkills, ...(hookStateInfo?.disabledSkills ?? [])])],
  };
  const configLevel = readConfigInitiativeLevel(configSection);
  const initiativeLevel = configLevel ?? stateInfo.level ?? 2;

  const disabledSet = new Set<string>(stateInfo.disabledSkills);
  for (const s of opts.hiddenSkills ?? []) {
    if (typeof s === 'string' && s.trim()) disabledSet.add(stripSkillPrefix(s));
  }
  const excludedSet = new Set<string>();
  for (const s of opts.exclude ?? []) {
    if (typeof s === 'string' && s.trim()) excludedSet.add(s.trim());
  }
  const hostShadowedSet = new Set<string>();
  for (const s of opts.hostShadowedSkills ?? []) {
    if (typeof s === 'string' && s.trim()) hostShadowedSet.add(stripSkillPrefix(s));
  }
  const disabledSkills = [...disabledSet].sort();
  const excludedSkills = [...excludedSet].sort();
  const hostShadowedSkills = [...hostShadowedSet].sort();

  // Guard 1: Authenticated audience: owner (Hermes/multi-sender fail-closed)
  let audience: 'owner' | 'others';
  if (opts.audience === 'others') {
    audience = 'others';
  } else if (harness === 'hermes') {
    if (ownerSenders && ownerSenders.length > 0) {
      audience = ownerSenders.includes(hookEvent.senderId ?? '') ? 'owner' : 'others';
    } else if (opts.audience === 'owner') {
      audience = 'owner';
    } else {
      // Multi-sender Hermes without owner_sender_ids cannot authenticate owner
      audience = 'others';
    }
  } else {
    audience = opts.audience ?? 'owner';
  }

  if (audience !== 'owner') {
    return {
      enabled: false,
      reason: harness === 'hermes' && !ownerSenders?.length ? 'unauthenticated_hermes_sender' : 'non_owner',
      activeStoreId,
      defaultStoreId,
      disabledSkills,
      audience,
      initiativeLevel,
    };
  }

  // Guard 2: Initiative levels 1-3 (strictly off at level 0)
  if (initiativeLevel < 1 || initiativeLevel > 3) {
    return {
      enabled: false,
      reason: 'initiative_level_0',
      activeStoreId,
      defaultStoreId,
      disabledSkills,
      audience,
      initiativeLevel,
    };
  }

  // Guard 3: gskills skills off book-to-skills opt-out (or host-shadowed book-to-skills)
  if (disabledSet.has('book-to-skills') || hostShadowedSet.has('book-to-skills')) {
    return {
      enabled: false,
      reason: disabledSet.has('book-to-skills') ? 'skill_disabled' : 'host_shadowed',
      activeStoreId,
      defaultStoreId,
      disabledSkills,
      ...(hostShadowedSkills.length ? { hostShadowedSkills } : {}),
      audience,
      initiativeLevel,
    };
  }

  // Fast existence check: avoid touching catalogs if no books state dir exists
  const hasBooksDir = booksStateRoots.some(
    root => existsSync(join(root, 'books', 'state')) || existsSync(join(root, 'books')),
  );
  if (!hasBooksDir) {
    return {
      enabled: false,
      reason: 'no_books_dir',
      activeStoreId,
      defaultStoreId,
      booksStateRoots,
      disabledSkills,
      ...(hostShadowedSkills.length ? { hostShadowedSkills } : {}),
      audience,
      initiativeLevel,
    };
  }

  return {
    enabled: true,
    reason: null,
    activeStoreId,
    defaultStoreId,
    booksStateRoots,
    disabledSkills,
    ...(excludedSkills.length ? { excludedSkills } : {}),
    ...(hostShadowedSkills.length ? { hostShadowedSkills } : {}),
    audience,
    initiativeLevel,
  };
}

function readSingleStoreIndex(
  idxPath: string,
  fallbackStoreId: string,
  remainingBytes: number,
): { store: BookIndexStore; books: BookIndexEntry[]; bytesRead: number } | null {
  try {
    if (remainingBytes <= 0 || !existsSync(idxPath)) return null;
    const cap = Math.min(BOOK_INDEX_FILE_CAP_BYTES, remainingBytes);
    const head = readHeadRegular(idxPath, cap);
    if (!head || head.size > cap) return null;
    const doc = JSON.parse(head.bytes.toString('utf8')) as Record<string, unknown>;
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.books)) return null;
    const storeId = typeof doc.store_id === 'string' && doc.store_id.trim() ? doc.store_id.trim() : fallbackStoreId;
    const bookRoot = typeof doc.book_root === 'string' ? doc.book_root : null;
    const books: BookIndexEntry[] = [];
    for (const item of doc.books) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const b = item as Record<string, unknown>;
      const shelfSlug = typeof b.shelf_slug === 'string' ? b.shelf_slug.trim() : '';
      if (!shelfSlug) continue;
      const title = typeof b.title === 'string' && b.title.trim() ? b.title.trim() : shelfSlug;
      const visibility = typeof b.visibility === 'string' ? b.visibility.trim().toLowerCase() : 'private';
      const sensitivity = typeof b.sensitivity === 'string' ? b.sensitivity.trim().toLowerCase() : undefined;
      const concepts = Array.isArray(b.concepts)
        ? b.concepts.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map(c => c.trim())
        : [];
      const skillSlug = typeof b.skill_slug === 'string' && VALID_SLUG_RE.test(b.skill_slug.trim())
        ? b.skill_slug.trim()
        : null;
      const digestSlug = typeof b.digest_slug === 'string' && b.digest_slug.trim() ? b.digest_slug.trim() : null;
      const atomsVerified = typeof b.atoms_verified === 'number' && Number.isFinite(b.atoms_verified)
        ? b.atoms_verified
        : undefined;
      const publicAtomsVerified = typeof b.public_atoms_verified === 'number' && Number.isFinite(b.public_atoms_verified)
        ? b.public_atoms_verified
        : undefined;
      const outcome = typeof b.outcome === 'string' ? b.outcome.trim().toLowerCase() : undefined;
      books.push({
        store_id: storeId,
        ...(typeof b.book_id === 'string' ? { book_id: b.book_id } : {}),
        shelf_slug: shelfSlug,
        title,
        visibility,
        ...(sensitivity !== undefined ? { sensitivity } : {}),
        ...(atomsVerified !== undefined ? { atoms_verified: atomsVerified } : {}),
        ...(publicAtomsVerified !== undefined ? { public_atoms_verified: publicAtomsVerified } : {}),
        ...(outcome !== undefined ? { outcome } : {}),
        skill_slug: skillSlug,
        digest_slug: digestSlug,
        concepts,
      });
    }
    return {
      store: { store_id: storeId, book_root: bookRoot, book_count: books.length },
      books,
      bytesRead: head.size,
    };
  } catch {
    return null;
  }
}

/**
 * Merge store-scoped `book-index.json` files on read (<1 ms, bounded, zero network).
 * Supports both `<state>/books/state/<store-id>/book-index.json` (PR 1 layout)
 * and `<state>/books/<store-id>/book-index.json`.
 */
export function readMergedBookIndex(
  stateRoot: string,
  opts: { activeStoreId?: string | null; extraStateRoots?: readonly string[]; checkDeadline?: () => void } = {},
): MergedBookIndex {
  const check = opts.checkDeadline ?? (() => {});
  const stateRoots: string[] = [];
  const seenStateRoots = new Set<string>();
  for (const r of [stateRoot, ...(opts.extraStateRoots ?? [])]) {
    if (!r) continue;
    const canon = realPathOrResolve(r);
    if (seenStateRoots.has(canon)) continue;
    seenStateRoots.add(canon);
    stateRoots.push(r);
  }
  const roots: Array<{ dir: string; skipNames?: ReadonlySet<string> }> = [];
  for (const sr of stateRoots) {
    roots.push({ dir: join(sr, 'books', 'state') });
    roots.push({ dir: join(sr, 'books'), skipNames: new Set(['state', 'digests', 'atoms', 'sources']) });
  }
  const stores: BookIndexStore[] = [];
  const books: BookIndexEntry[] = [];
  const seenStores = new Set<string>();
  const seenBooks = new Set<string>();
  let totalBytesRead = 0;

  for (const r of roots) {
    check();
    if (!existsSync(r.dir)) continue;
    let entries;
    try {
      entries = readdirSync(r.dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const entry of entries) {
      check();
      if (stores.length >= MAX_STORES_SCAN || books.length >= MAX_BOOKS_SCAN) break;
      if (totalBytesRead >= BOOK_INDEX_TOTAL_CAP_BYTES) break;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (r.skipNames?.has(entry.name)) continue;
      if (opts.activeStoreId && entry.name !== opts.activeStoreId) continue;
      const idxPath = join(r.dir, entry.name, 'book-index.json');
      const loaded = readSingleStoreIndex(idxPath, entry.name, BOOK_INDEX_TOTAL_CAP_BYTES - totalBytesRead);
      if (!loaded) continue;
      totalBytesRead += loaded.bytesRead;
      if (opts.activeStoreId && loaded.store.store_id !== opts.activeStoreId) continue;
      if (seenStores.has(loaded.store.store_id)) continue;
      seenStores.add(loaded.store.store_id);
      stores.push(loaded.store);
      for (const b of loaded.books) {
        if (books.length >= MAX_BOOKS_SCAN) break;
        const key = `${b.store_id}:${b.shelf_slug}`;
        if (seenBooks.has(key)) continue;
        seenBooks.add(key);
        books.push(b);
      }
    }
  }

  return { schema_version: 1, stores, books };
}

function cleanTextForBlock(raw: string, maxLen: number): string {
  return raw
    .replace(/[\u0000-\u001f\u007f<>"]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizePhrase(raw: string): string {
  return lexTerms(raw).join(' ');
}

function distinctiveTokens(raw: string): string[] {
  return [...new Set(lexTerms(raw).filter((t: string) => t.length >= 4 && !GENERIC_WORDS.has(t)))];
}

function isEligiblePublicBook(b: BookIndexEntry): boolean {
  if (b.visibility !== 'public') return false;
  // Fail closed when sensitivity is missing (older index) or non-public so private-atom metadata never enters prompts.
  if (b.sensitivity !== 'public') return false;
  if (b.outcome === 'failed') return false;
  if (b.atoms_verified !== undefined && b.atoms_verified <= 0) return false;
  if (b.public_atoms_verified !== undefined && b.public_atoms_verified <= 0) return false;
  return true;
}

/**
 * Score eligible public book-index entries against a user prompt and pick the
 * highest-scoring match whose target skill (`skill_slug` or `book-to-skills`) is available.
 */
export function matchBookIndex(
  prompt: string,
  index: MergedBookIndex,
  opts: {
    defaultStoreId?: string | null;
    disabledSkills?: readonly string[];
    availableSkills: ReadonlyMap<string, CatalogSkillInfo>;
    requireStrong?: boolean;
    checkDeadline?: () => void;
  },
): BookSurfacingMatch | null {
  const promptTokens = lexTerms(prompt);
  if (promptTokens.length === 0) return null;
  const promptTokenSet = new Set(promptTokens);
  const promptNorm = ` ${promptTokens.join(' ')} `;
  const disabledSet = new Set((opts.disabledSkills ?? []).map(stripSkillPrefix));

  const findSkill = (bareSlug: string): CatalogSkillInfo | null => {
    if (disabledSet.has(bareSlug)) return null;
    const direct = opts.availableSkills.get(bareSlug) ?? opts.availableSkills.get(`gsk:${bareSlug}`);
    if (!direct || direct.dep) return null;
    return direct;
  };

  const check = opts.checkDeadline ?? (() => {});
  let best: BookSurfacingMatch | null = null;
  let scanned = 0;

  for (const book of index.books) {
    if ((scanned++ & 15) === 0) check();
    if (!isEligiblePublicBook(book)) continue;

    let score = 0;
    const matchedConcepts: string[] = [];

    // 1. Concepts (highest precision signal)
    for (const concept of book.concepts) {
      const cTokens = lexTerms(concept);
      if (cTokens.length === 0) continue;
      const cPhrase = cTokens.join(' ');
      if (cTokens.length >= 2) {
        if (promptNorm.includes(` ${cPhrase} `)) {
          score += 6;
          matchedConcepts.push(concept);
        } else if (cTokens.every(t => promptTokenSet.has(t))) {
          score += 5;
          matchedConcepts.push(concept);
        }
      } else {
        const tok = cTokens[0]!;
        if (tok.length >= 5 && !GENERIC_WORDS.has(tok) && promptTokenSet.has(tok)) {
          score += 4;
          matchedConcepts.push(concept);
        }
      }
    }

    let strongMatch = false;

    // 2. Title match
    const titleNorm = normalizePhrase(book.title);
    const titleWords = distinctiveTokens(book.title);
    if (titleNorm && titleWords.length >= 2 && promptNorm.includes(` ${titleNorm} `)) {
      score += 8;
      strongMatch = true;
    } else {
      const titleHits = titleWords.filter(t => promptTokenSet.has(t));
      if (titleHits.length >= 2) {
        score += 4 + Math.min(4, titleHits.length - 2);
      }
    }

    // 3. Distilled skill slug or shelf slug explicit match
    if (book.skill_slug) {
      const slugNorm = normalizePhrase(book.skill_slug);
      const slugWords = distinctiveTokens(book.skill_slug);
      if (slugNorm && slugWords.length >= 2 && promptNorm.includes(` ${slugNorm} `)) {
        score += 8;
        strongMatch = true;
      } else {
        const slugHits = slugWords.filter(t => promptTokenSet.has(t));
        if (slugHits.length >= 2) score += 4;
      }
    }
    const bookSlugPart = book.shelf_slug.includes('/') ? book.shelf_slug.slice(book.shelf_slug.indexOf('/') + 1) : book.shelf_slug;
    const shelfWords = distinctiveTokens(bookSlugPart);
    if (shelfWords.length >= 2 && shelfWords.every(t => promptTokenSet.has(t))) {
      score += 4;
    }

    if (score < MATCH_SCORE_THRESHOLD) continue;
    if (opts.requireStrong && !strongMatch) continue;

    // Target skill resolution: matching distilled mine skill first, else book-to-skills
    let targetSkill: CatalogSkillInfo | null = null;
    if (book.skill_slug) {
      targetSkill = findSkill(book.skill_slug);
    }
    if (!targetSkill) {
      targetSkill = findSkill('book-to-skills');
    }
    if (!targetSkill) continue;

    // Guard against any raw path id (id must be a valid skill id, never a filesystem path)
    if (targetSkill.id.includes('/') || targetSkill.id.includes('\\')) continue;

    const cleanTitle = cleanTextForBlock(book.title, 64);
    const conceptNote = matchedConcepts.length
      ? ` (${cleanTextForBlock(matchedConcepts.slice(0, 3).join(', '), 60)})`
      : '';
    const isDistilledSkill = Boolean(book.skill_slug && stripSkillPrefix(targetSkill.id) === book.skill_slug);
    const summary = targetSkill.namesOnly
      ? ''
      : isDistilledSkill
        ? cleanTextForBlock(`${targetSkill.summary} [indexed book: ${cleanTitle}${conceptNote}]`, 180)
        : cleanTextForBlock(`Indexed book match: ${cleanTitle}${conceptNote}; query book library, verified atoms, or trace provenance.`, 180);

    const line: BlockLine = {
      id: targetSkill.id,
      name: targetSkill.name,
      summary,
      ...(!targetSkill.vaulted && targetSkill.path ? { path: targetSkill.path } : {}),
      namesOnly: targetSkill.namesOnly,
      ...(targetSkill.rev ? { rev: targetSkill.rev } : {}),
      ...(targetSkill.vaulted ? { vaulted: true } : {}),
    };

    const candidate: BookSurfacingMatch = {
      book,
      targetSkill,
      matchedConcepts: matchedConcepts.slice(0, 5),
      score,
      strongMatch,
      line,
    };

    if (!best) {
      best = candidate;
    } else {
      const cmpScore = candidate.score - best.score;
      const cmpSkill = (candidate.book.skill_slug && stripSkillPrefix(candidate.targetSkill.id) === candidate.book.skill_slug ? 1 : 0)
        - (best.book.skill_slug && stripSkillPrefix(best.targetSkill.id) === best.book.skill_slug ? 1 : 0);
      const cmpDefault = (opts.defaultStoreId && candidate.book.store_id === opts.defaultStoreId ? 1 : 0)
        - (opts.defaultStoreId && best.book.store_id === opts.defaultStoreId ? 1 : 0);
      if (
        cmpScore > 0 ||
        (cmpScore === 0 && cmpSkill > 0) ||
        (cmpScore === 0 && cmpSkill === 0 && cmpDefault > 0) ||
        (cmpScore === 0 && cmpSkill === 0 && cmpDefault === 0 && candidate.book.shelf_slug.localeCompare(best.book.shelf_slug) < 0)
      ) {
        best = candidate;
      }
    }
  }

  return best;
}

const DEFAULT_COMPOSE_SETTINGS: ComposeSettings = {
  maxDepth: COMPOSE_MAX_DEPTH_DEFAULT,
  maxChildren: COMPOSE_MAX_CHILDREN_DEFAULT,
  skillTokenBudget: COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT,
  disabled: false,
  explicitlyDisabled: false,
  invalid: null,
};

interface OpenedBookCatalogs {
  readonly views: ComposeCatalogView[];
  readonly readers: IndexReader[];
  readonly found: Map<string, CatalogSkillInfo>;
  readonly isDisabledPluginDoc?: (c: number, doc: number) => boolean;
}

/**
 * Open the turn's built catalogs once (closing all handles in caller's finally)
 * to look up candidate book-target skills via O(log N) binary metadata lookup
 * and retain ComposeCatalogView handles for required/optional composition expansion.
 */
function openCatalogsAndLookupSkills(
  stateRoot: string,
  catalogs: readonly string[],
  candidateBareSlugs: ReadonlySet<string>,
  audience: 'owner' | 'others',
  checkDeadline: () => void = () => {},
  disabledClaudePlugins?: readonly string[],
  hostShadowed?: ReadonlySet<string>,
  lessonBoundaryOpts?: { callerScope?: CallerScope; revocations?: RevocationSnapshot; env?: NodeJS.ProcessEnv; now?: () => number },
): OpenedBookCatalogs {
  const found = new Map<string, CatalogSkillInfo>();
  const views: ComposeCatalogView[] = [];
  const readers: IndexReader[] = [];
  if (candidateBareSlugs.size === 0 || catalogs.length === 0) return { views, readers, found };

  const idsToProbe = new Set<string>();
  for (const slug of candidateBareSlugs) {
    idsToProbe.add(slug);
    idsToProbe.add(`gsk:${slug}`);
  }

  try {
    const openedEntries: Array<{ catalog: string; reader: IndexReader; receipt: ReturnType<typeof readReceipt>; viewIndex: number; readerIndex: number; namesOnly: boolean }> = [];
    for (const catalog of catalogs) {
      checkDeadline();
      const idxPath = catalogFile(stateRoot, catalog, 'index.bin');
      if (!existsSync(idxPath)) continue;
      let reader: IndexReader | null = null;
      try {
        reader = IndexReader.openMeta(idxPath);
        const receipt = readReceipt(stateRoot, catalog);
        const viewIndex = receipt ? views.length : -1;
        const readerIndex = readers.length;
        const namesOnly =
          receipt?.catalog.hints === 'names_only' ||
          (catalog !== CLAUDE_PLUGINS_CATALOG && catalog.includes('-project-'));
        readers.push(reader);
        if (receipt) {
          views.push({ name: catalog, receipt, ix: reader });
        }
        openedEntries.push({ catalog, reader, receipt, viewIndex, readerIndex, namesOnly });
      } catch {
        if (reader) {
          try { reader.close(); } catch { /* ignore */ }
        }
      }
    }
    const isDisabledPluginDoc = createDisabledClaudePluginChecker(views, disabledClaudePlugins);
    const isSkippedDoc = (c: number, doc: number): boolean =>
      Boolean(isDisabledPluginDoc?.(c, doc))
      || Boolean(hostShadowed?.size && isTrustedHostShadowedSkill(views[c]!.ix.meta(doc), views[c]!, hostShadowed))
      || isShadowedByLivePluginSibling(views[c]!, c, doc, isDisabledPluginDoc, checkDeadline);
    for (const entry of openedEntries) {
      const { catalog, reader, receipt, viewIndex, readerIndex, namesOnly } = entry;
      const singleView = viewIndex >= 0 ? views[viewIndex]! : null;
      try {
        for (const probeId of idsToProbe) {
          if (found.has(probeId)) continue;
          let doc = singleView && (isDisabledPluginDoc || hostShadowed?.size)
            ? findLiveDocInCatalog(singleView, viewIndex, probeId, isSkippedDoc, checkDeadline)
            : reader.docOfId(probeId);
          if (
            doc < 0
            && probeId.startsWith('gsk:')
            && (receipt
              ? (receipt.catalog.scope !== 'project' && (receipt.catalog.source.kind === 'claude_plugins' || receipt.catalog.source.kind === 'json'))
              : catalog === CLAUDE_PLUGINS_CATALOG)
          ) {
            const localDoc = reader.docOfId(`gsk@gsk-local:${probeId.slice(4)}`, checkDeadline);
            if (localDoc >= 0 && (!singleView || !isSkippedDoc(viewIndex, localDoc))) doc = localDoc;
          }
          if (doc < 0) continue;
          if (!receipt && catalog === CLAUDE_PLUGINS_CATALOG && (disabledClaudePlugins?.length || hostShadowed?.size)) continue;
          const m = reader.meta(doc);
          if (m.dep) continue;
          if (audience === 'others' && m.aud) continue;
          let lDec: LessonBoundaryDecision | null = null;
          if (m.les) {
            const revSnap = lessonBoundaryOpts?.revocations ?? loadRevocationStore(stateRoot, {
              path: lessonBoundaryOpts?.callerScope?.revocations_path,
              maxAgeS: lessonBoundaryOpts?.callerScope?.revocations_max_age_s,
              authorityId: lessonBoundaryOpts?.callerScope?.authority_id,
              now: lessonBoundaryOpts?.now,
            });
            lDec = evaluateLessonBoundary(m, {
              callerScope: lessonBoundaryOpts?.callerScope,
              audience,
              revocations: revSnap,
              receipt,
              env: lessonBoundaryOpts?.env,
              now: lessonBoundaryOpts?.now,
            });
            if (!lDec.allow) continue;
          }
          if (hostShadowed?.size && !singleView) {
            if (!isUnreceiptedProjectCatalog(catalog) && isTrustedHostShadowedSkill(m, null, hostShadowed, [probeId])) {
              continue;
            }
          }
          const displayId = displayPluginSkillId(m);
          const lessonRev = lDec && lDec.allow && lDec.isLesson ? lDec.rev : undefined;
          const isVaultedLesson = Boolean(lDec && lDec.allow && lDec.isLesson && lDec.vaulted);
          if (!found.has(probeId)) {
            found.set(probeId, {
              id: displayId,
              name: m.name,
              summary: m.summary,
              ...(!isVaultedLesson && m.path ? { path: m.path } : {}),
              catalog,
              namesOnly,
              ...(m.aud ? { aud: m.aud } : {}),
              ...(lessonRev ? { rev: lessonRev } : {}),
              ...(isVaultedLesson ? { vaulted: true } : {}),
              ...(m.cmp?.length ? { hasComposes: true } : {}),
              readerIndex,
              docIndex: doc,
              ...(viewIndex >= 0 ? { catalogIndex: viewIndex } : {}),
            });
          }
        }
      } catch {
        // Isolate a damaged catalog's metadata errors so healthy catalogs still surface books.
      }
    }
    return { views, readers, found, isDisabledPluginDoc };
  } catch (err) {
    for (const r of readers) {
      try { r.close(); } catch { /* ignore */ }
    }
    throw err;
  }
}

function mergeComposeReports(base: ComposeTurnReport | undefined, extra: ComposeTurnReport): ComposeTurnReport {
  if (!base) return extra;
  return {
    ...(base.disabled ? { disabled: base.disabled } : {}),
    ...(base.config_invalid ? { config_invalid: base.config_invalid } : {}),
    groups: [...base.groups, ...extra.groups],
    diagnostics: [...base.diagnostics, ...extra.diagnostics],
    block_tokens: base.block_tokens + extra.block_tokens,
    evicted_primaries: [...base.evicted_primaries, ...extra.evicted_primaries],
    ...(base.body_tokens_estimated !== undefined || extra.body_tokens_estimated !== undefined
      ? { body_tokens_estimated: (base.body_tokens_estimated ?? 0) + (extra.body_tokens_estimated ?? 0) }
      : {}),
    ...(base.error ? { error: base.error } : extra.error ? { error: extra.error } : {}),
  };
}

/**
 * Augment a hook-worker turn result with a deterministic book-index `BlockLine`
 * when an eligible public book matches the prompt. Enforces session cross-turn
 * dedupe/resuggestion, remaining session token budget, and required/optional
 * composition expansion identically to resolveSkills.
 */
export function applyBookIndexSurfacing(
  out: TurnOutput,
  pending: { key: string; delta: TurnDelta } | null,
  params: {
    stateRoot: string;
    runtime?: HostRuntimeData;
    env?: NodeJS.ProcessEnv;
    prompt: string;
    harness: Harness;
    catalogs: readonly string[];
    pathRouted?: boolean;
    readRoot?: string;
    loadHint?: string;
    sessionTokenBudget?: number;
    exclude?: readonly string[];
    hidden?: readonly string[];
    preloaded?: readonly string[];
    disabledClaudePlugins?: readonly string[];
    callerScope?: CallerScope;
    revocations?: RevocationSnapshot;
    now?: () => number;
    minMatchStrength?: MatchStrength;
    deadlineMs?: number;
    bookSurfacing: BookSurfacingContext;
  },
): { output: TurnOutput; pending: { key: string; delta: TurnDelta } | null } {
  const { bookSurfacing } = params;
  if (!bookSurfacing.enabled || bookSurfacing.audience !== 'owner') return { output: out, pending };
  if (out.error || out.shadow || out.budget_exhausted || out.no_skill_reason === 'ack' || out.block_reason === 'domain_abstained') return { output: out, pending };
  const t0 = performance.now();
  const checkDeadline = params.deadlineMs === undefined
    ? () => {}
    : () => {
        if (performance.now() - t0 > params.deadlineMs!) {
          throw new Error('book_index_deadline');
        }
      };
  if (params.deadlineMs !== undefined && params.deadlineMs <= 0) return { output: out, pending };

  let sessionTokenBudget = params.sessionTokenBudget ?? DEFAULT_SESSION_TOKEN_BUDGET;
  let composeSettings: ComposeSettings = DEFAULT_COMPOSE_SETTINGS;
  const envSrc = params.env ?? process.env;
  const appEnvRaw = (envSrc.GSKILLS_APPLICABILITY_LAYER ?? envSrc.GBRAIN_APPLICABILITY_LAYER ?? '').trim().toLowerCase();
  let canonicalPathBudget = appEnvRaw !== 'off';
  if (params.runtime?.paths?.configFile) {
    try {
      const settings = readResolverSettings(params.runtime.paths.configFile, params.env, undefined, params.harness);
      if (params.sessionTokenBudget === undefined) sessionTokenBudget = settings.sessionTokenBudget;
      composeSettings = settings.compose;
      canonicalPathBudget = settings.applicability.mode === 'on' && settings.applicability.invalid === null;
    } catch {
      // keep safe defaults if config is unreadable in direct unit calls
    }
  }

  const sessionState = pending && !pending.delta.reset ? loadSession(params.stateRoot, pending.key) : freshState();
  const turnNo = sessionState.turn + 1;
  const spentFrac = sessionTokenBudget === 0 ? 1 : sessionState.spent / sessionTokenBudget;
  const remaining = Math.max(0, sessionTokenBudget - sessionState.spent);
  const effectiveCap = Math.min(BLOCK_TOKEN_CAP, remaining);
  if (sessionTokenBudget === 0 || effectiveCap <= 0) return { output: out, pending };

  // Respect effective primary cap (top_k / kEff) before spending work on book augmentation
  const existingPrimaries = out.suggestions.filter(s => s.match_strength !== 'composed').length;
  if (out.ranker.k > 0 && existingPrimaries >= out.ranker.k) {
    return { output: out, pending };
  }

  const primaryBooksRoot = bookSurfacing.booksStateRoots?.[0] ?? params.stateRoot;
  const extraRoots = bookSurfacing.booksStateRoots ? bookSurfacing.booksStateRoots.slice(1) : [];
  const index = readMergedBookIndex(primaryBooksRoot, {
    activeStoreId: bookSurfacing.activeStoreId,
    extraStateRoots: extraRoots,
    checkDeadline,
  });
  if (index.books.length === 0) return { output: out, pending };
  checkDeadline();

  const candidateSlugs = new Set<string>(['book-to-skills']);
  for (const b of index.books) {
    if (isEligiblePublicBook(b) && b.skill_slug) candidateSlugs.add(b.skill_slug);
  }

  const effectiveHostShadowed = expandStockSkillIds([
    ...(bookSurfacing.hostShadowedSkills ?? []),
    ...(params.runtime?.hostShadowedSkills ?? []),
  ]);
  if (isHostShadowedId('book-to-skills', effectiveHostShadowed)) {
    return { output: out, pending };
  }
  const composeHidden = expandStockSkillIds([
    ...(params.hidden ?? []),
    ...bookSurfacing.disabledSkills,
  ]);
  if (isHostShadowedId('book-to-skills', composeHidden)) {
    return { output: out, pending };
  }

  let bookRevSnap: RevocationSnapshot | undefined = params.revocations;
  const getBookRevocations = (): RevocationSnapshot => {
    if (!bookRevSnap) {
      bookRevSnap = loadRevocationStore(params.stateRoot, {
        path: params.callerScope?.revocations_path,
        maxAgeS: params.callerScope?.revocations_max_age_s,
        authorityId: params.callerScope?.authority_id,
        now: params.now,
      });
    }
    return bookRevSnap;
  };
  const opened = openCatalogsAndLookupSkills(
    params.stateRoot,
    params.catalogs,
    candidateSlugs,
    bookSurfacing.audience,
    checkDeadline,
    params.disabledClaudePlugins,
    effectiveHostShadowed,
    { callerScope: params.callerScope, revocations: params.revocations, env: params.env, now: params.now },
  );
  const bookLessonDecisionOf = (c: number, doc: number): LessonBoundaryDecision => {
    const m = opened.views[c]!.ix.meta(doc);
    if (!m.les) return { allow: true, isLesson: false };
    return evaluateLessonBoundary(m, {
      callerScope: params.callerScope,
      audience: bookSurfacing.audience,
      revocations: getBookRevocations(),
      receipt: opened.views[c]!.receipt,
      env: params.env,
      now: params.now,
    });
  };
  try {
    if (opened.found.size === 0) return { output: out, pending };

    // Compare the emitted book-index match_strength ('body') against any configured
    // min_match_strength floor: never emit a 'body' suggestion when the floor requires stronger.
    const emittedStrength: MatchStrength = 'body';
    if (params.minMatchStrength) {
      const floor = MATCH_STRENGTHS.indexOf(params.minMatchStrength);
      if (floor >= 0 && MATCH_STRENGTHS.indexOf(emittedStrength) > floor) {
        return { output: out, pending };
      }
    }

    // Mirror resolveSkills message cap & negation stripping: never stall on uncapped whitespace or surface a book for a pure prohibition.
    const boundedPrompt = capUtf8(params.prompt, MESSAGE_CAP_BYTES);
    const { text: positivePrompt, prohibited: prohibitedNegations } = stripNegatedClausesDetailed(boundedPrompt);
    const positiveTerms = queryTermsWithIntent(positivePrompt).terms;
    if (positivePrompt !== boundedPrompt && positiveTerms.length === 0 && !/[$@\/][\p{L}\p{N}]/u.test(positivePrompt)) {
      return { output: out, pending };
    }
    // Check depth-0 prohibitions across ALL opened catalogs (receipted and unreceipted) without
    // running compose BFS over unrelated books (avoiding starvation past 1,024 scope docs).
    const depth0ScopeDocs = new Map<number, Set<number>>();
    if (prohibitedNegations) {
      for (const info of opened.found.values()) {
        if (info.readerIndex === undefined || info.docIndex === undefined) continue;
        let set = depth0ScopeDocs.get(info.readerIndex);
        if (!set) { set = new Set(); depth0ScopeDocs.set(info.readerIndex, set); }
        set.add(info.docIndex);
      }
    }
    const prohibitedIds = prohibitedNegations
      ? extractProhibitedSkillIds(
          prohibitedNegations,
          positivePrompt,
          opened.readers.map(ix => ({ ix })),
          checkDeadline,
          depth0ScopeDocs,
        )
      : new Set<string>();

    // Mirror resolveSkills 50% pacing:
    // past 50% session spend with no skill suggestions, only strong title/slug matches qualify.
    const requireStrong =
      sessionTokenBudget > 0 && spentFrac >= 0.5 && out.suggestions.length === 0;
    const matchDisabled = new Set<string>(bookSurfacing.disabledSkills.map(stripSkillPrefix));
    for (const s of [
      ...(bookSurfacing.excludedSkills ?? []),
      ...(params.hidden ?? []),
      ...(params.exclude ?? []),
    ]) {
      if (typeof s === 'string' && s.trim()) matchDisabled.add(stripSkillPrefix(s));
    }
    let availableForMatch: ReadonlyMap<string, CatalogSkillInfo> = opened.found;
    if (prohibitedIds.size > 0) {
      const filtered = new Map<string, CatalogSkillInfo>();
      for (const [key, info] of opened.found.entries()) {
        const rawId = info.readerIndex !== undefined && info.docIndex !== undefined
          ? opened.readers[info.readerIndex]?.meta(info.docIndex).id
          : undefined;
        if ((rawId && prohibitedIds.has(rawId)) || prohibitedIds.has(info.id)) {
          continue;
        }
        filtered.set(key, info);
      }
      availableForMatch = filtered;
    }
    const match = matchBookIndex(positivePrompt, index, {
      defaultStoreId: bookSurfacing.defaultStoreId,
      disabledSkills: [...matchDisabled],
      availableSkills: availableForMatch,
      requireStrong,
      checkDeadline,
    });
    if (!match) return { output: out, pending };

    // Avoid duplicate rows if the resolver already suggested or deduped this skill
    const targetBare = stripSkillPrefix(match.line.id);
    if (
      out.suggestions.some(s => s.id === match.line.id || stripSkillPrefix(s.id) === targetBare) ||
      out.deduped.some(id => id === match.line.id || stripSkillPrefix(id) === targetBare)
    ) {
      return { output: out, pending };
    }

    // Apply session last/again cross-turn deduplication even when resolveSkills returned early no_match
    let lastTurn = sessionState.last[match.line.id];
    let lastKey = lastTurn !== undefined ? match.line.id : undefined;
    if (lastTurn === undefined) {
      for (const [k, v] of Object.entries(sessionState.last)) {
        if (stripSkillPrefix(k) === targetBare) {
          lastTurn = v;
          lastKey = k;
          break;
        }
      }
    }
    let isResuggested = false;
    if (lastTurn !== undefined) {
      const alreadyResuggested = Boolean(
        sessionState.again[match.line.id] || (lastKey && sessionState.again[lastKey]),
      );
      const canResuggest =
        out.suggestions.length === 0 &&
        turnNo - lastTurn >= RESUGGEST_AFTER_TURNS &&
        !alreadyResuggested;
      if (!canResuggest) {
        const nextDeduped = out.deduped.includes(match.line.id)
          ? out.deduped
          : [...out.deduped, match.line.id];
        return {
          output: { ...out, deduped: nextDeduped },
          pending,
        };
      }
      isResuggested = true;
    }

    const renderOpts = {
      harness: params.harness,
      loadHint: params.loadHint,
      readRoot: params.readRoot,
      pathRouted: params.pathRouted,
      cap: effectiveCap,
      canonicalPathBudget: canonicalPathBudget && params.runtime?.hostId !== 'gbrain',
    };

    const canExpandCompose =
      !composeSettings.disabled &&
      match.targetSkill.hasComposes === true &&
      match.targetSkill.catalogIndex !== undefined &&
      match.targetSkill.docIndex !== undefined;

    let nextBlock = '';
    let nextTokens = 0;
    const addedSuggestions: Suggestion[] = [];
    const addedDepIds: string[] = [];
    let addedComposeReport: ComposeTurnReport | undefined;

    const bookPrimarySuggestion = (namesOnly: boolean, extraComposedFor?: string[]): Suggestion => ({
      id: match.line.id,
      name: match.line.name,
      score: match.score,
      summary: namesOnly ? '' : match.line.summary,
      reason: `book-index: ${cleanTextForBlock(match.book.title, 64)}`,
      match_strength: emittedStrength,
      ...(!match.targetSkill.vaulted && match.line.path ? { path: match.line.path } : {}),
      catalog: match.targetSkill.catalog,
      ...(extraComposedFor?.length ? { composed_for: extraComposedFor } : {}),
    });

    if (canExpandCompose) {
      if (prohibitedNegations) {
        const MAX_BOOK_SCOPE_DOCS = 1024;
        const composeScopeDocs = new Map<number, Set<number>>();
        const boundTargets = new Set<string>();
        const queue: Array<{ cIdx: number; dIdx: number; depth: number }> = [];
        let totalScopeDocs = 0;
        const addScopeDoc = (cIdx: number, dIdx: number, depth: number, boundTarget = false) => {
          if (boundTarget) boundTargets.add(`${cIdx}:${dIdx}`);
          if (totalScopeDocs >= MAX_BOOK_SCOPE_DOCS) return;
          let set = composeScopeDocs.get(cIdx);
          if (!set) { set = new Set(); composeScopeDocs.set(cIdx, set); }
          if (set.has(dIdx)) return;
          set.add(dIdx);
          totalScopeDocs++;
          queue.push({ cIdx, dIdx, depth });
        };
        addScopeDoc(match.targetSkill.catalogIndex!, match.targetSkill.docIndex!, 0, true);
        const maxScopeDepth = composeSettings.maxDepth;
        const isHostShadowedDoc = effectiveHostShadowed.size > 0
          ? (c: number, doc: number) => isTrustedHostShadowedSkill(opened.views[c]!.ix.meta(doc), opened.views[c]!, effectiveHostShadowed)
          : undefined;
        const liveCheck = opened.isDisabledPluginDoc ?? (() => false);
        for (let qi = 0; qi < queue.length; qi++) {
          checkDeadline();
          const cur = queue[qi]!;
          if (cur.depth >= maxScopeDepth) continue;
          const parentView = opened.views[cur.cIdx];
          if (!parentView) continue;
          const parentMeta = parentView.ix.meta(cur.dIdx);
          const cmp = parentMeta.cmp;
          if (!cmp?.length) continue;
          const edgeLimit = Math.min(cmp.length, SKILL_COMPOSES_MAX);
          for (let ei = 0; ei < edgeLimit; ei++) {
            checkDeadline();
            const child = cmp[ei]!;
            const bound = bindComposeTarget(
              opened.views,
              parentMeta,
              child.id,
              params.harness,
              false,
              checkDeadline,
              parentView,
              undefined,
              opened.isDisabledPluginDoc,
            );
            if (bound.ok) {
              addScopeDoc(bound.target.c, bound.target.doc, cur.depth + 1, true);
              if (isHostShadowedDoc?.(bound.target.c, bound.target.doc)) {
                const retry = bindComposeTarget(
                  opened.views,
                  parentMeta,
                  child.id,
                  params.harness,
                  false,
                  checkDeadline,
                  parentView,
                  undefined,
                  opened.isDisabledPluginDoc,
                  isHostShadowedDoc,
                );
                if (retry.ok) addScopeDoc(retry.target.c, retry.target.doc, cur.depth + 1, true);
              }
              continue;
            }
            if (isHostShadowedDoc) {
              const retry = bindComposeTarget(
                opened.views,
                parentMeta,
                child.id,
                params.harness,
                false,
                checkDeadline,
                parentView,
                undefined,
                opened.isDisabledPluginDoc,
                isHostShadowedDoc,
              );
              if (retry.ok) {
                addScopeDoc(retry.target.c, retry.target.doc, cur.depth + 1, true);
                continue;
              }
            }
            const childIds = child.id.startsWith('gsk:')
              ? [child.id, `gsk@gsk-local:${child.id.slice(4)}`, child.id.slice(4)]
              : !child.id.includes(':')
                ? [child.id, `gsk:${child.id}`, `gsk@gsk-local:${child.id}`]
                : [child.id];
            for (let vc = 0; vc < opened.views.length; vc++) {
              const v = opened.views[vc]!;
              const canScanPlugins = Boolean(opened.isDisabledPluginDoc) || v.ix.n <= MAX_BOOK_SCOPE_DOCS;
              for (const cid of childIds) {
                const cd = canScanPlugins
                  ? findLiveDocInCatalog(v, vc, cid, liveCheck, checkDeadline)
                  : v.ix.docOfId(cid, checkDeadline);
                if (cd >= 0) addScopeDoc(vc, cd, cur.depth + 1);
              }
            }
          }
        }
        const isLocalSuppressedBookDoc = (c: number, doc: number): boolean =>
          Boolean(opened.isDisabledPluginDoc?.(c, doc))
          || Boolean(isHostShadowedDoc?.(c, doc))
          || isShadowedByLivePluginSibling(opened.views[c]!, c, doc, opened.isDisabledPluginDoc, checkDeadline);
        const bookShadowPred = opened.isDisabledPluginDoc || isHostShadowedDoc ? isLocalSuppressedBookDoc : undefined;
        const isSuppressedBookDoc = (c: number, doc: number): boolean | 'exact_only' => {
          if (Boolean(opened.isDisabledPluginDoc?.(c, doc)) || Boolean(isHostShadowedDoc?.(c, doc))) return true;
          const docKey = `${c}:${doc}`;
          const m = opened.views[c]!.ix.meta(doc);
          const disp = displayPluginSkillId(m);
          for (let k = 0; k < c; k++) {
            const liveDoc = findLiveDocInCatalog(opened.views[k]!, k, disp, bookShadowPred, checkDeadline);
            if (liveDoc >= 0 && (!boundTargets.has(docKey) || boundTargets.has(`${k}:${liveDoc}`))) {
              return m.id !== disp ? 'exact_only' : true;
            }
          }
          if (isShadowedByLivePluginSibling(opened.views[c]!, c, doc, opened.isDisabledPluginDoc, checkDeadline)) return 'exact_only';
          return false;
        };
        for (const id of extractProhibitedSkillIds(prohibitedNegations, positivePrompt, opened.views, checkDeadline, composeScopeDocs, isSuppressedBookDoc)) {
          prohibitedIds.add(id);
        }
      }
      const preloadedSet = new Set((params.preloaded ?? []).filter(id => !prohibitedIds.has(id)));
      const isProhibitedTarget = prohibitedIds.size > 0
        ? (m: ReturnType<IndexReader['meta']>) => prohibitedIds.has(m.id) || prohibitedIds.has(displayPluginSkillId(m))
        : undefined;
      const composeExcluded = new Set<string>();
      for (const s of [...(params.exclude ?? []), ...(bookSurfacing.excludedSkills ?? [])]) {
        if (typeof s !== 'string') continue;
        const t = s.trim();
        if (!t) continue;
        if (preloadedSet.has(t)) {
          composeExcluded.add(t);
        } else {
          for (const alias of expandStockSkillIds([t])) composeExcluded.add(alias);
        }
      }
      for (const id of prohibitedIds) {
        composeExcluded.add(id);
      }
      const exp = expandComposedSkills({
        loaded: opened.views,
        picked: [{
          c: match.targetSkill.catalogIndex!,
          doc: match.targetSkill.docIndex!,
          id: match.line.id,
          explicit: false,
        }],
        config: composeSettings,
        harness: params.harness,
        others: false,
        excluded: composeExcluded,
        hidden: composeHidden,
        ...(effectiveHostShadowed.size ? { hostShadowed: effectiveHostShadowed } : {}),
        ...(params.runtime?.hostShadowedReasons ? { hostShadowedReasons: params.runtime.hostShadowedReasons } : {}),
        ...(params.runtime?.rebuildCommandPrefix ? { rebuildCommandPrefix: params.runtime.rebuildCommandPrefix } : {}),
        preloaded: preloadedSet,
        ...(isProhibitedTarget ? { isProhibitedTarget } : {}),
        namesOnly: false,
        depLast: sessionState.dep_last,
        lessonDecisionOf: bookLessonDecisionOf,
        check: checkDeadline,
        ...(opened.isDisabledPluginDoc ? { isDisabledPluginDoc: opened.isDisabledPluginDoc } : {}),
      });
      if (exp.timedOut || exp.groups.length === 0) {
        return { output: out, pending };
      }

      const group = exp.groups[0]!;
      const primaryWithBookSummary: BlockLine = {
        ...group.primary,
        summary: group.primary.namesOnly ? '' : match.line.summary,
        ...(match.line.rev && !group.primary.rev ? { rev: match.line.rev } : {}),
        ...(match.line.vaulted ? { vaulted: true, path: undefined } : {}),
      };
      const bookGroup = { ...group, primary: primaryWithBookSummary };
      const groupReports = exp.groupReports.map(gr => ({
        ...gr,
        required_children: [...gr.required_children],
        optional_children: [...gr.optional_children],
      }));
      const renderDiagnostics: ComposeDiagnostic[] = [];
      let keptLines: BlockLine[] = [];
      let droppedOptionalIds: string[] = [];
      let evictedPrimaries: string[] = [];

      if (!out.block || out.suggestions.length === 0) {
        const rg = renderBlockGroups([bookGroup], renderOpts);
        if (rg.keptGroups === 0 || !rg.block || rg.tokens > effectiveCap) {
          return { output: out, pending };
        }
        nextBlock = rg.block;
        nextTokens = rg.tokens;
        keptLines = rg.keptLines;
        droppedOptionalIds = rg.droppedOptionalIds;
        evictedPrimaries = rg.evictedPrimaries;
        for (const deferredId of rg.blockCapDeferredPrimaries) {
          const rep = groupReports.find(gr => gr.primary === deferredId);
          const fix = composeFixFor('compose_block_cap_exceeded');
          if (rep) {
            rep.status = 'deferred';
            rep.required_children = [];
            rep.optional_children = [];
            rep.reason = 'compose_block_cap_exceeded';
            rep.fix = fix;
          }
          renderDiagnostics.push({ code: 'compose_block_cap_exceeded', parent: deferredId, fix });
        }
      } else {
        if (out.block_tokens >= effectiveCap) return { output: out, pending };
        const blockLines = out.block.split('\n');
        const closeIdx = blockLines.lastIndexOf('</relevant_skills>');
        if (closeIdx < 2) {
          if (!out.block.includes('</mandatory_checks>')) return { output: out, pending };
          const remCap = effectiveCap - out.block_tokens;
          if (remCap <= 0) return { output: out, pending };
          const rg = renderBlockGroups([bookGroup], { ...renderOpts, cap: remCap });
          if (rg.keptGroups === 0 || !rg.block) return { output: out, pending };
          const combinedBlock = `${out.block}\n\n${rg.block}`;
          const combinedTok = estimateTokens(combinedBlock);
          if (combinedTok > effectiveCap) return { output: out, pending };
          nextBlock = combinedBlock;
          nextTokens = combinedTok;
          keptLines = rg.keptLines;
          droppedOptionalIds = rg.droppedOptionalIds;
        } else {
        const existingIds = new Set(out.suggestions.map(s => s.id));
        const newReq = bookGroup.requiredChildren.filter(c => !existingIds.has(c.id));
        const newOpt = bookGroup.optionalChildren.filter(c => !existingIds.has(c.id));
        const lineOpts = params.pathRouted ? { includePath: true } : undefined;
        const baseLoad = blockLines[closeIdx - 1] ?? loadLine(params.harness, params.loadHint, { pathRouted: params.pathRouted });

        const modes = newOpt.length > 0 ? [true, false] : [false];
        let fitted: { block: string; tokens: number; lines: BlockLine[]; droppedOpt: string[] } | null = null;
        for (const includeOpt of modes) {
          const candidateLines = [bookGroup.primary, ...newReq, ...(includeOpt ? newOpt : [])];
          const hasRequiredChild = bookGroup.requiredChildren.length > 0;
          const hasIncomplete = Boolean(bookGroup.primary.incompleteRequired);
          const hasVaultedAdded = candidateLines.some(l => Boolean(l.vaulted));
          const hasLessonAdded = candidateLines.some(l => Boolean(l.rev));
          const effectiveBaseLoad = hasVaultedAdded
            ? loadLine(params.harness, params.loadHint, {
                pathRouted: params.pathRouted,
                hasVaultedLesson: true,
                hasPathSkill: out.suggestions.some(s => Boolean(s.path)) || candidateLines.some(l => Boolean(l.path) && !l.vaulted),
              })
            : baseLoad;
          const loadParts = [effectiveBaseLoad];
          if (hasRequiredChild && !effectiveBaseLoad.includes('Load required composed skills alongside their parent before acting.')) {
            loadParts.push('Load required composed skills alongside their parent before acting.');
          }
          if (hasIncomplete && !effectiveBaseLoad.includes('Do not execute normative steps of an incomplete skill until its required dependency is loaded or installed.')) {
            loadParts.push('Do not execute normative steps of an incomplete skill until its required dependency is loaded or installed.');
          }
          if (hasLessonAdded && !effectiveBaseLoad.includes(LESSON_CITE_FOOTER)) {
            loadParts.push(LESSON_CITE_FOOTER);
          }
          const renderedRows = candidateLines.map(l => suggestionLine(l, params.harness, undefined, lineOpts));
          const combined = [
            ...blockLines.slice(0, closeIdx - 1),
            ...renderedRows,
            loadParts.join(' '),
            '</relevant_skills>',
          ].join('\n');
          const tokens = estimateTokens(combined);
          if (tokens <= effectiveCap) {
            fitted = {
              block: combined,
              tokens,
              lines: candidateLines,
              droppedOpt: includeOpt ? [] : newOpt.map(c => c.id),
            };
            break;
          }
        }
        if (!fitted) return { output: out, pending };
        nextBlock = fitted.block;
        nextTokens = fitted.tokens;
        keptLines = fitted.lines;
        droppedOptionalIds = fitted.droppedOpt;
        }
      }

      if (droppedOptionalIds.length > 0) {
        const droppedSet = new Set(droppedOptionalIds);
        for (const rep of groupReports) {
          const removed = rep.optional_children.filter(id => droppedSet.has(id));
          if (removed.length > 0) {
            rep.optional_children = rep.optional_children.filter(id => !droppedSet.has(id));
            if (rep.status === 'runnable') rep.status = 'optional_omitted';
            for (const id of removed) {
              renderDiagnostics.push({ code: 'compose_optional_dropped', parent: rep.primary, child: id, detail: 'block_cap' });
            }
          }
        }
      }

      const primaryRecordKey = `${match.targetSkill.catalogIndex}:${match.targetSkill.docIndex}`;
      for (const line of keptLines) {
        if (line.recordKey === primaryRecordKey || line.id === match.line.id) {
          addedSuggestions.push(bookPrimarySuggestion(line.namesOnly, line.composedBy));
        } else {
          const cm = exp.childMetaById.get(line.id);
          if (!cm) continue;
          addedDepIds.push(line.id);
          const parents = line.composedBy ?? cm.composedFor;
          const mode = line.composeMode ?? cm.mode;
          addedSuggestions.push({
            id: cm.meta.id,
            name: cm.meta.name,
            score: 0,
            summary: line.namesOnly ? '' : cm.meta.summary,
            reason: `composed (${mode}) by ${parents.join(', ')}`,
            match_strength: 'composed',
            ...(!line.vaulted && cm.meta.path ? { path: cm.meta.path } : {}),
            catalog: cm.catalog,
            composed_for: parents,
            compose_mode: mode,
            ...(!line.namesOnly && line.sections?.length ? { sections: line.sections } : {}),
            ...(!line.namesOnly && line.role ? { role: line.role } : {}),
          });
        }
      }

      const depLinesText = keptLines
        .filter(l => !(l.recordKey === primaryRecordKey || l.id === match.line.id))
        .map(l => suggestionLine(l, params.harness, undefined, params.pathRouted ? { includePath: true } : undefined))
        .join('\n');
      const composeBlockTokens = depLinesText ? Math.min(nextTokens, estimateTokens(depLinesText)) : 0;
      addedComposeReport = {
        groups: groupReports,
        diagnostics: [...exp.diagnostics, ...renderDiagnostics],
        block_tokens: composeBlockTokens,
        evicted_primaries: evictedPrimaries,
        body_tokens_estimated: exp.bodyTokensEstimated,
        ...(exp.error ? { error: exp.error } : {}),
      };
    } else {
      if (!out.block || out.suggestions.length === 0) {
        const rendered = renderBlock([match.line], renderOpts);
        if (rendered.kept === 0 || !rendered.block || rendered.tokens > effectiveCap) {
          return { output: out, pending };
        }
        nextBlock = rendered.block;
        nextTokens = rendered.tokens;
      } else {
        if (out.block_tokens >= effectiveCap) return { output: out, pending };
        const renderedRow = suggestionLine(
          match.line,
          params.harness,
          undefined,
          params.pathRouted ? { includePath: true } : undefined,
        );
        const blockLines = out.block.split('\n');
        const closeIdx = blockLines.lastIndexOf('</relevant_skills>');
        if (closeIdx < 2) {
          if (!out.block.includes('</mandatory_checks>')) return { output: out, pending };
          const remCap = effectiveCap - out.block_tokens;
          if (remCap <= 0) return { output: out, pending };
          const rendered = renderBlock([match.line], { ...renderOpts, cap: remCap });
          if (rendered.kept === 0 || !rendered.block) return { output: out, pending };
          const combinedBlock = `${out.block}\n\n${rendered.block}`;
          const combinedTok = estimateTokens(combinedBlock);
          if (combinedTok > effectiveCap) return { output: out, pending };
          nextBlock = combinedBlock;
          nextTokens = combinedTok;
        } else {
        let mergedLoad = blockLines[closeIdx - 1] ?? loadLine(params.harness, params.loadHint, { pathRouted: params.pathRouted });
        if (match.line.vaulted) {
          mergedLoad = loadLine(params.harness, params.loadHint, {
            pathRouted: params.pathRouted,
            hasVaultedLesson: true,
            hasPathSkill: out.suggestions.some(s => Boolean(s.path)),
          });
        }
        if (match.line.rev && !mergedLoad.includes(LESSON_CITE_FOOTER)) {
          mergedLoad = `${mergedLoad} ${LESSON_CITE_FOOTER}`;
        }
        const combined = [
          ...blockLines.slice(0, closeIdx - 1),
          renderedRow,
          mergedLoad,
          '</relevant_skills>',
        ].join('\n');
        const tokens = estimateTokens(combined);
        if (tokens > effectiveCap) return { output: out, pending };
        nextBlock = combined;
        nextTokens = tokens;
        }
      }
      addedSuggestions.push(bookPrimarySuggestion(match.line.namesOnly));
    }

    const addedTokens = Math.max(0, nextTokens - out.block_tokens);
    const nextDepSuggested = addedDepIds.length
      ? [...new Set([...(pending?.delta.dep_suggested ?? []), ...addedDepIds])]
      : pending?.delta.dep_suggested;
    const nextResuggested = isResuggested && pending
      ? (pending.delta.resuggested.includes(match.line.id)
          ? pending.delta.resuggested
          : [...pending.delta.resuggested, match.line.id])
      : pending?.delta.resuggested ?? [];
    const nextPending = pending
      ? {
          ...pending,
          delta: {
            ...pending.delta,
            tokens: pending.delta.tokens + addedTokens,
            suggested: pending.delta.suggested.includes(match.line.id)
              ? pending.delta.suggested
              : [...pending.delta.suggested, match.line.id],
            resuggested: nextResuggested,
            ...(nextDepSuggested?.length ? { dep_suggested: nextDepSuggested } : {}),
          },
        }
      : null;

    const mergedCompose = addedComposeReport ? mergeComposeReports(out.compose, addedComposeReport) : out.compose;
    const nextOutput: TurnOutput = {
      ...out,
      no_skill: false,
      no_skill_reason: null,
      block_reason: null,
      suggestions: [...out.suggestions, ...addedSuggestions],
      block: nextBlock,
      block_tokens: nextTokens,
      ...(mergedCompose ? { compose: mergedCompose } : {}),
    };

    return { output: nextOutput, pending: nextPending };
  } finally {
    for (const r of opened.readers) {
      try { r.close(); } catch { /* ignore */ }
    }
  }
}
