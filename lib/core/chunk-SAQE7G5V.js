import {
  MESSAGE_CAP_BYTES,
  RESUGGEST_AFTER_TURNS,
  capUtf8,
  extractProhibitedSkillIds
} from "./chunk-JHVO6HOC.js";
import {
  bindComposeTarget,
  composeFixFor,
  expandComposedSkills,
  isHostShadowedId,
  isTrustedHostShadowedSkill,
  isUnreceiptedProjectCatalog
} from "./chunk-CV4VFPWM.js";
import {
  IndexReader,
  freshState,
  lexTerms,
  loadSession,
  queryTermsWithIntent,
  stripNegatedClausesDetailed
} from "./chunk-Q4IUICCM.js";
import {
  BLOCK_TOKEN_CAP,
  COMPOSE_MAX_CHILDREN_DEFAULT,
  COMPOSE_MAX_DEPTH_DEFAULT,
  COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT,
  DEFAULT_SESSION_TOKEN_BUDGET,
  LESSON_CITE_FOOTER,
  MATCH_STRENGTHS,
  createDisabledClaudePluginChecker,
  displayPluginSkillId,
  estimateTokens,
  evaluateLessonBoundary,
  expandStockSkillIds,
  findLiveDocInCatalog,
  isShadowedByLivePluginSibling,
  loadLine,
  loadRevocationStore,
  readReceipt,
  readResolverSettings,
  renderBlock,
  renderBlockGroups,
  suggestionLine
} from "./chunk-3XL5XIWU.js";
import {
  SKILL_COMPOSES_MAX
} from "./chunk-B7CNFTD4.js";
import {
  CLAUDE_PLUGINS_CATALOG,
  catalogFile,
  gskillsStateRoot
} from "./chunk-RMTLTUJJ.js";
import {
  readHeadRegular
} from "./chunk-DJ35NZBS.js";

// dist/resolver/book-index.js
import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
var BOOK_INDEX_FILE_CAP_BYTES = 2 * 1024 * 1024;
var BOOK_INDEX_TOTAL_CAP_BYTES = 2 * 1024 * 1024;
var STATE_FILE_CAP_BYTES = 2 * 1024 * 1024;
var MAX_STORES_SCAN = 64;
var MAX_BOOKS_SCAN = 2048;
var MATCH_SCORE_THRESHOLD = 4;
var VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,127}$/;
var GENERIC_WORDS = /* @__PURE__ */ new Set([
  "about",
  "after",
  "again",
  "also",
  "always",
  "author",
  "based",
  "basic",
  "before",
  "being",
  "below",
  "between",
  "book",
  "books",
  "build",
  "chapter",
  "chapters",
  "check",
  "code",
  "complete",
  "concept",
  "concepts",
  "could",
  "create",
  "data",
  "default",
  "design",
  "docs",
  "document",
  "draft",
  "edition",
  "effective",
  "engineering",
  "essential",
  "every",
  "example",
  "file",
  "files",
  "first",
  "foundations",
  "from",
  "guide",
  "handbook",
  "have",
  "help",
  "here",
  "howto",
  "index",
  "info",
  "into",
  "intro",
  "introduction",
  "just",
  "know",
  "learn",
  "library",
  "like",
  "list",
  "local",
  "make",
  "manual",
  "modern",
  "more",
  "most",
  "need",
  "next",
  "note",
  "notes",
  "only",
  "open",
  "other",
  "overview",
  "page",
  "pages",
  "part",
  "pattern",
  "patterns",
  "plan",
  "practical",
  "practice",
  "practices",
  "primer",
  "principle",
  "principles",
  "project",
  "read",
  "reading",
  "reference",
  "review",
  "rule",
  "rules",
  "same",
  "section",
  "sections",
  "shelf",
  "should",
  "show",
  "simple",
  "skill",
  "skills",
  "some",
  "source",
  "standard",
  "standards",
  "start",
  "step",
  "steps",
  "study",
  "summary",
  "system",
  "systems",
  "take",
  "tell",
  "test",
  "text",
  "than",
  "that",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "thing",
  "things",
  "this",
  "through",
  "time",
  "title",
  "topic",
  "topics",
  "turn",
  "under",
  "using",
  "very",
  "want",
  "what",
  "when",
  "where",
  "which",
  "while",
  "will",
  "with",
  "without",
  "work",
  "working",
  "would",
  "write",
  "your"
]);
function realPathOrResolve(p) {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs)
      return abs;
    const base = abs.slice(parent.length).replace(/^[/\\]+/, "");
    return join(realPathOrResolve(parent), base);
  }
}
function computeBookStoreId(bookRoot) {
  return createHash("sha256").update(realPathOrResolve(bookRoot)).digest("hex").slice(0, 12);
}
function resolveActiveBookStoreId(stateRoot, cwd, env = process.env) {
  const defaultStoreId = computeBookStoreId(join(stateRoot, "books"));
  const envDir = env.GSKILLS_BOOKS_DIR?.trim();
  if (envDir) {
    return {
      activeStoreId: computeBookStoreId(resolve(cwd, envDir)),
      explicit: true,
      defaultStoreId
    };
  }
  const marker = join(cwd, "books", ".gskills-books");
  try {
    if (existsSync(marker)) {
      return {
        activeStoreId: computeBookStoreId(resolve(cwd, "books")),
        explicit: true,
        defaultStoreId
      };
    }
  } catch {
  }
  return { activeStoreId: null, explicit: false, defaultStoreId };
}
function stripSkillPrefix(id) {
  const s = id.trim();
  if (s.startsWith("gsk@gsk-local:"))
    return s.slice("gsk@gsk-local:".length);
  return s.startsWith("gsk:") ? s.slice(4) : s;
}
function readGskillsStateSummary(stateRoot) {
  const stateFile = join(stateRoot, "state.json");
  if (!existsSync(stateFile)) {
    return { exists: false, readable: true, level: null, disabledSkills: [] };
  }
  try {
    const head = readHeadRegular(stateFile, STATE_FILE_CAP_BYTES);
    if (!head || head.size > STATE_FILE_CAP_BYTES) {
      return { exists: true, readable: false, level: null, disabledSkills: [] };
    }
    const doc = JSON.parse(head.bytes.toString("utf8"));
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      return { exists: true, readable: false, level: null, disabledSkills: [] };
    }
    const level = typeof doc.level === "number" && Number.isInteger(doc.level) && doc.level >= 0 && doc.level <= 3 ? doc.level : null;
    const disabledSkills = Array.isArray(doc.disabled_skills) ? doc.disabled_skills.filter((x) => typeof x === "string" && x.trim().length > 0).map(stripSkillPrefix) : [];
    return { exists: true, readable: true, level, disabledSkills };
  } catch {
    return { exists: true, readable: false, level: null, disabledSkills: [] };
  }
}
function readConfigInitiativeLevel(section) {
  for (const key of ["initiative_level", "level"]) {
    const v = section[key];
    if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 3)
      return v;
  }
  return null;
}
function resolveBookStateRoots(stateRoot, env) {
  const home = env.HOME || env.USERPROFILE || homedir();
  let gskillsRoot;
  let unscopedGskillsRoot;
  try {
    gskillsRoot = gskillsStateRoot(env, home);
    unscopedGskillsRoot = gskillsStateRoot({ ...env, GSKILLS_STATE_ROOT: void 0 }, home);
  } catch {
    return { ok: false };
  }
  const canonState = realPathOrResolve(stateRoot);
  const canonGskills = realPathOrResolve(gskillsRoot);
  const canonUnscoped = realPathOrResolve(unscopedGskillsRoot);
  const hasHookStateJson = existsSync(join(stateRoot, "state.json"));
  const explicitStateRootEqualsHook = Boolean(env.GSKILLS_STATE_ROOT?.trim()) && canonGskills === canonState && canonUnscoped !== canonState;
  const candidateRoot = explicitStateRootEqualsHook ? unscopedGskillsRoot : gskillsRoot;
  const sameRoot = realPathOrResolve(candidateRoot) === canonState;
  const useGskillsRoot = !sameRoot && (Boolean(env.GSKILLS_HOME?.trim()) || !hasHookStateJson || explicitStateRootEqualsHook);
  if (useGskillsRoot) {
    const primaryBooksStateRoot = hasHookStateJson && !env.GSKILLS_HOME?.trim() ? stateRoot : candidateRoot;
    return { ok: true, primaryBooksStateRoot, booksStateRoots: [candidateRoot, stateRoot] };
  }
  return { ok: true, primaryBooksStateRoot: stateRoot, booksStateRoots: [stateRoot] };
}
function readBookSurfacingGate(stateRoot, configSection, harness, hookEvent, ownerSenders, opts = {}) {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const resolvedRoots = resolveBookStateRoots(stateRoot, env);
  if (!resolvedRoots.ok) {
    return {
      enabled: false,
      reason: "invalid_state_root",
      activeStoreId: null,
      defaultStoreId: computeBookStoreId(join(stateRoot, "books")),
      booksStateRoots: [stateRoot],
      disabledSkills: [],
      audience: "others",
      initiativeLevel: 0
    };
  }
  const { primaryBooksStateRoot, booksStateRoots } = resolvedRoots;
  const { activeStoreId, defaultStoreId } = resolveActiveBookStoreId(primaryBooksStateRoot, cwd, env);
  const primaryStateInfo = readGskillsStateSummary(primaryBooksStateRoot);
  const hookStateInfo = primaryBooksStateRoot === stateRoot ? null : readGskillsStateSummary(stateRoot);
  if (!primaryStateInfo.readable || hookStateInfo && !hookStateInfo.readable) {
    return {
      enabled: false,
      reason: "unreadable_state_json",
      activeStoreId,
      defaultStoreId,
      booksStateRoots,
      disabledSkills: [],
      audience: "others",
      initiativeLevel: 0
    };
  }
  const stateInfo = {
    level: primaryStateInfo.level ?? hookStateInfo?.level ?? null,
    disabledSkills: [.../* @__PURE__ */ new Set([...primaryStateInfo.disabledSkills, ...hookStateInfo?.disabledSkills ?? []])]
  };
  const configLevel = readConfigInitiativeLevel(configSection);
  const initiativeLevel = configLevel ?? stateInfo.level ?? 2;
  const disabledSet = new Set(stateInfo.disabledSkills);
  for (const s of opts.hiddenSkills ?? []) {
    if (typeof s === "string" && s.trim())
      disabledSet.add(stripSkillPrefix(s));
  }
  const excludedSet = /* @__PURE__ */ new Set();
  for (const s of opts.exclude ?? []) {
    if (typeof s === "string" && s.trim())
      excludedSet.add(s.trim());
  }
  const hostShadowedSet = /* @__PURE__ */ new Set();
  for (const s of opts.hostShadowedSkills ?? []) {
    if (typeof s === "string" && s.trim())
      hostShadowedSet.add(stripSkillPrefix(s));
  }
  const disabledSkills = [...disabledSet].sort();
  const excludedSkills = [...excludedSet].sort();
  const hostShadowedSkills = [...hostShadowedSet].sort();
  let audience;
  if (opts.audience === "others") {
    audience = "others";
  } else if (harness === "hermes") {
    if (ownerSenders && ownerSenders.length > 0) {
      audience = ownerSenders.includes(hookEvent.senderId ?? "") ? "owner" : "others";
    } else if (opts.audience === "owner") {
      audience = "owner";
    } else {
      audience = "others";
    }
  } else {
    audience = opts.audience ?? "owner";
  }
  if (audience !== "owner") {
    return {
      enabled: false,
      reason: harness === "hermes" && !ownerSenders?.length ? "unauthenticated_hermes_sender" : "non_owner",
      activeStoreId,
      defaultStoreId,
      disabledSkills,
      audience,
      initiativeLevel
    };
  }
  if (initiativeLevel < 1 || initiativeLevel > 3) {
    return {
      enabled: false,
      reason: "initiative_level_0",
      activeStoreId,
      defaultStoreId,
      disabledSkills,
      audience,
      initiativeLevel
    };
  }
  if (disabledSet.has("book-to-skills") || hostShadowedSet.has("book-to-skills")) {
    return {
      enabled: false,
      reason: disabledSet.has("book-to-skills") ? "skill_disabled" : "host_shadowed",
      activeStoreId,
      defaultStoreId,
      disabledSkills,
      ...hostShadowedSkills.length ? { hostShadowedSkills } : {},
      audience,
      initiativeLevel
    };
  }
  const hasBooksDir = booksStateRoots.some((root) => existsSync(join(root, "books", "state")) || existsSync(join(root, "books")));
  if (!hasBooksDir) {
    return {
      enabled: false,
      reason: "no_books_dir",
      activeStoreId,
      defaultStoreId,
      booksStateRoots,
      disabledSkills,
      ...hostShadowedSkills.length ? { hostShadowedSkills } : {},
      audience,
      initiativeLevel
    };
  }
  return {
    enabled: true,
    reason: null,
    activeStoreId,
    defaultStoreId,
    booksStateRoots,
    disabledSkills,
    ...excludedSkills.length ? { excludedSkills } : {},
    ...hostShadowedSkills.length ? { hostShadowedSkills } : {},
    audience,
    initiativeLevel
  };
}
function readSingleStoreIndex(idxPath, fallbackStoreId, remainingBytes) {
  try {
    if (remainingBytes <= 0 || !existsSync(idxPath))
      return null;
    const cap = Math.min(BOOK_INDEX_FILE_CAP_BYTES, remainingBytes);
    const head = readHeadRegular(idxPath, cap);
    if (!head || head.size > cap)
      return null;
    const doc = JSON.parse(head.bytes.toString("utf8"));
    if (!doc || typeof doc !== "object" || !Array.isArray(doc.books))
      return null;
    const storeId = typeof doc.store_id === "string" && doc.store_id.trim() ? doc.store_id.trim() : fallbackStoreId;
    const bookRoot = typeof doc.book_root === "string" ? doc.book_root : null;
    const books = [];
    for (const item of doc.books) {
      if (!item || typeof item !== "object" || Array.isArray(item))
        continue;
      const b = item;
      const shelfSlug = typeof b.shelf_slug === "string" ? b.shelf_slug.trim() : "";
      if (!shelfSlug)
        continue;
      const title = typeof b.title === "string" && b.title.trim() ? b.title.trim() : shelfSlug;
      const visibility = typeof b.visibility === "string" ? b.visibility.trim().toLowerCase() : "private";
      const sensitivity = typeof b.sensitivity === "string" ? b.sensitivity.trim().toLowerCase() : void 0;
      const concepts = Array.isArray(b.concepts) ? b.concepts.filter((c) => typeof c === "string" && c.trim().length > 0).map((c) => c.trim()) : [];
      const skillSlug = typeof b.skill_slug === "string" && VALID_SLUG_RE.test(b.skill_slug.trim()) ? b.skill_slug.trim() : null;
      const digestSlug = typeof b.digest_slug === "string" && b.digest_slug.trim() ? b.digest_slug.trim() : null;
      const atomsVerified = typeof b.atoms_verified === "number" && Number.isFinite(b.atoms_verified) ? b.atoms_verified : void 0;
      const publicAtomsVerified = typeof b.public_atoms_verified === "number" && Number.isFinite(b.public_atoms_verified) ? b.public_atoms_verified : void 0;
      const outcome = typeof b.outcome === "string" ? b.outcome.trim().toLowerCase() : void 0;
      books.push({
        store_id: storeId,
        ...typeof b.book_id === "string" ? { book_id: b.book_id } : {},
        shelf_slug: shelfSlug,
        title,
        visibility,
        ...sensitivity !== void 0 ? { sensitivity } : {},
        ...atomsVerified !== void 0 ? { atoms_verified: atomsVerified } : {},
        ...publicAtomsVerified !== void 0 ? { public_atoms_verified: publicAtomsVerified } : {},
        ...outcome !== void 0 ? { outcome } : {},
        skill_slug: skillSlug,
        digest_slug: digestSlug,
        concepts
      });
    }
    return {
      store: { store_id: storeId, book_root: bookRoot, book_count: books.length },
      books,
      bytesRead: head.size
    };
  } catch {
    return null;
  }
}
function readMergedBookIndex(stateRoot, opts = {}) {
  const check = opts.checkDeadline ?? (() => {
  });
  const stateRoots = [];
  const seenStateRoots = /* @__PURE__ */ new Set();
  for (const r of [stateRoot, ...opts.extraStateRoots ?? []]) {
    if (!r)
      continue;
    const canon = realPathOrResolve(r);
    if (seenStateRoots.has(canon))
      continue;
    seenStateRoots.add(canon);
    stateRoots.push(r);
  }
  const roots = [];
  for (const sr of stateRoots) {
    roots.push({ dir: join(sr, "books", "state") });
    roots.push({ dir: join(sr, "books"), skipNames: /* @__PURE__ */ new Set(["state", "digests", "atoms", "sources"]) });
  }
  const stores = [];
  const books = [];
  const seenStores = /* @__PURE__ */ new Set();
  const seenBooks = /* @__PURE__ */ new Set();
  let totalBytesRead = 0;
  for (const r of roots) {
    check();
    if (!existsSync(r.dir))
      continue;
    let entries;
    try {
      entries = readdirSync(r.dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const entry of entries) {
      check();
      if (stores.length >= MAX_STORES_SCAN || books.length >= MAX_BOOKS_SCAN)
        break;
      if (totalBytesRead >= BOOK_INDEX_TOTAL_CAP_BYTES)
        break;
      if (!entry.isDirectory() || entry.isSymbolicLink())
        continue;
      if (r.skipNames?.has(entry.name))
        continue;
      if (opts.activeStoreId && entry.name !== opts.activeStoreId)
        continue;
      const idxPath = join(r.dir, entry.name, "book-index.json");
      const loaded = readSingleStoreIndex(idxPath, entry.name, BOOK_INDEX_TOTAL_CAP_BYTES - totalBytesRead);
      if (!loaded)
        continue;
      totalBytesRead += loaded.bytesRead;
      if (opts.activeStoreId && loaded.store.store_id !== opts.activeStoreId)
        continue;
      if (seenStores.has(loaded.store.store_id))
        continue;
      seenStores.add(loaded.store.store_id);
      stores.push(loaded.store);
      for (const b of loaded.books) {
        if (books.length >= MAX_BOOKS_SCAN)
          break;
        const key = `${b.store_id}:${b.shelf_slug}`;
        if (seenBooks.has(key))
          continue;
        seenBooks.add(key);
        books.push(b);
      }
    }
  }
  return { schema_version: 1, stores, books };
}
function cleanTextForBlock(raw, maxLen) {
  return raw.replace(/[\u0000-\u001f\u007f<>"]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}
function normalizePhrase(raw) {
  return lexTerms(raw).join(" ");
}
function distinctiveTokens(raw) {
  return [...new Set(lexTerms(raw).filter((t) => t.length >= 4 && !GENERIC_WORDS.has(t)))];
}
function isEligiblePublicBook(b) {
  if (b.visibility !== "public")
    return false;
  if (b.sensitivity !== "public")
    return false;
  if (b.outcome === "failed")
    return false;
  if (b.atoms_verified !== void 0 && b.atoms_verified <= 0)
    return false;
  if (b.public_atoms_verified !== void 0 && b.public_atoms_verified <= 0)
    return false;
  return true;
}
function matchBookIndex(prompt, index, opts) {
  const promptTokens = lexTerms(prompt);
  if (promptTokens.length === 0)
    return null;
  const promptTokenSet = new Set(promptTokens);
  const promptNorm = ` ${promptTokens.join(" ")} `;
  const disabledSet = new Set((opts.disabledSkills ?? []).map(stripSkillPrefix));
  const findSkill = (bareSlug) => {
    if (disabledSet.has(bareSlug))
      return null;
    const direct = opts.availableSkills.get(bareSlug) ?? opts.availableSkills.get(`gsk:${bareSlug}`);
    if (!direct || direct.dep)
      return null;
    return direct;
  };
  const check = opts.checkDeadline ?? (() => {
  });
  let best = null;
  let scanned = 0;
  for (const book of index.books) {
    if ((scanned++ & 15) === 0)
      check();
    if (!isEligiblePublicBook(book))
      continue;
    let score = 0;
    const matchedConcepts = [];
    for (const concept of book.concepts) {
      const cTokens = lexTerms(concept);
      if (cTokens.length === 0)
        continue;
      const cPhrase = cTokens.join(" ");
      if (cTokens.length >= 2) {
        if (promptNorm.includes(` ${cPhrase} `)) {
          score += 6;
          matchedConcepts.push(concept);
        } else if (cTokens.every((t) => promptTokenSet.has(t))) {
          score += 5;
          matchedConcepts.push(concept);
        }
      } else {
        const tok = cTokens[0];
        if (tok.length >= 5 && !GENERIC_WORDS.has(tok) && promptTokenSet.has(tok)) {
          score += 4;
          matchedConcepts.push(concept);
        }
      }
    }
    let strongMatch = false;
    const titleNorm = normalizePhrase(book.title);
    const titleWords = distinctiveTokens(book.title);
    if (titleNorm && titleWords.length >= 2 && promptNorm.includes(` ${titleNorm} `)) {
      score += 8;
      strongMatch = true;
    } else {
      const titleHits = titleWords.filter((t) => promptTokenSet.has(t));
      if (titleHits.length >= 2) {
        score += 4 + Math.min(4, titleHits.length - 2);
      }
    }
    if (book.skill_slug) {
      const slugNorm = normalizePhrase(book.skill_slug);
      const slugWords = distinctiveTokens(book.skill_slug);
      if (slugNorm && slugWords.length >= 2 && promptNorm.includes(` ${slugNorm} `)) {
        score += 8;
        strongMatch = true;
      } else {
        const slugHits = slugWords.filter((t) => promptTokenSet.has(t));
        if (slugHits.length >= 2)
          score += 4;
      }
    }
    const bookSlugPart = book.shelf_slug.includes("/") ? book.shelf_slug.slice(book.shelf_slug.indexOf("/") + 1) : book.shelf_slug;
    const shelfWords = distinctiveTokens(bookSlugPart);
    if (shelfWords.length >= 2 && shelfWords.every((t) => promptTokenSet.has(t))) {
      score += 4;
    }
    if (score < MATCH_SCORE_THRESHOLD)
      continue;
    if (opts.requireStrong && !strongMatch)
      continue;
    let targetSkill = null;
    if (book.skill_slug) {
      targetSkill = findSkill(book.skill_slug);
    }
    if (!targetSkill) {
      targetSkill = findSkill("book-to-skills");
    }
    if (!targetSkill)
      continue;
    if (targetSkill.id.includes("/") || targetSkill.id.includes("\\"))
      continue;
    const cleanTitle = cleanTextForBlock(book.title, 64);
    const conceptNote = matchedConcepts.length ? ` (${cleanTextForBlock(matchedConcepts.slice(0, 3).join(", "), 60)})` : "";
    const isDistilledSkill = Boolean(book.skill_slug && stripSkillPrefix(targetSkill.id) === book.skill_slug);
    const summary = targetSkill.namesOnly ? "" : isDistilledSkill ? cleanTextForBlock(`${targetSkill.summary} [indexed book: ${cleanTitle}${conceptNote}]`, 180) : cleanTextForBlock(`Indexed book match: ${cleanTitle}${conceptNote}; query book library, verified atoms, or trace provenance.`, 180);
    const line = {
      id: targetSkill.id,
      name: targetSkill.name,
      summary,
      ...!targetSkill.vaulted && targetSkill.path ? { path: targetSkill.path } : {},
      namesOnly: targetSkill.namesOnly,
      ...targetSkill.rev ? { rev: targetSkill.rev } : {},
      ...targetSkill.vaulted ? { vaulted: true } : {}
    };
    const candidate = {
      book,
      targetSkill,
      matchedConcepts: matchedConcepts.slice(0, 5),
      score,
      strongMatch,
      line
    };
    if (!best) {
      best = candidate;
    } else {
      const cmpScore = candidate.score - best.score;
      const cmpSkill = (candidate.book.skill_slug && stripSkillPrefix(candidate.targetSkill.id) === candidate.book.skill_slug ? 1 : 0) - (best.book.skill_slug && stripSkillPrefix(best.targetSkill.id) === best.book.skill_slug ? 1 : 0);
      const cmpDefault = (opts.defaultStoreId && candidate.book.store_id === opts.defaultStoreId ? 1 : 0) - (opts.defaultStoreId && best.book.store_id === opts.defaultStoreId ? 1 : 0);
      if (cmpScore > 0 || cmpScore === 0 && cmpSkill > 0 || cmpScore === 0 && cmpSkill === 0 && cmpDefault > 0 || cmpScore === 0 && cmpSkill === 0 && cmpDefault === 0 && candidate.book.shelf_slug.localeCompare(best.book.shelf_slug) < 0) {
        best = candidate;
      }
    }
  }
  return best;
}
var DEFAULT_COMPOSE_SETTINGS = {
  maxDepth: COMPOSE_MAX_DEPTH_DEFAULT,
  maxChildren: COMPOSE_MAX_CHILDREN_DEFAULT,
  skillTokenBudget: COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT,
  disabled: false,
  explicitlyDisabled: false,
  invalid: null
};
function openCatalogsAndLookupSkills(stateRoot, catalogs, candidateBareSlugs, audience, checkDeadline = () => {
}, disabledClaudePlugins, hostShadowed, lessonBoundaryOpts) {
  const found = /* @__PURE__ */ new Map();
  const views = [];
  const readers = [];
  if (candidateBareSlugs.size === 0 || catalogs.length === 0)
    return { views, readers, found };
  const idsToProbe = /* @__PURE__ */ new Set();
  for (const slug of candidateBareSlugs) {
    idsToProbe.add(slug);
    idsToProbe.add(`gsk:${slug}`);
  }
  try {
    const openedEntries = [];
    for (const catalog of catalogs) {
      checkDeadline();
      const idxPath = catalogFile(stateRoot, catalog, "index.bin");
      if (!existsSync(idxPath))
        continue;
      let reader = null;
      try {
        reader = IndexReader.openMeta(idxPath);
        const receipt = readReceipt(stateRoot, catalog);
        const viewIndex = receipt ? views.length : -1;
        const readerIndex = readers.length;
        const namesOnly = receipt?.catalog.hints === "names_only" || catalog !== CLAUDE_PLUGINS_CATALOG && catalog.includes("-project-");
        readers.push(reader);
        if (receipt) {
          views.push({ name: catalog, receipt, ix: reader });
        }
        openedEntries.push({ catalog, reader, receipt, viewIndex, readerIndex, namesOnly });
      } catch {
        if (reader) {
          try {
            reader.close();
          } catch {
          }
        }
      }
    }
    const isDisabledPluginDoc = createDisabledClaudePluginChecker(views, disabledClaudePlugins);
    const isSkippedDoc = (c, doc) => Boolean(isDisabledPluginDoc?.(c, doc)) || Boolean(hostShadowed?.size && isTrustedHostShadowedSkill(views[c].ix.meta(doc), views[c], hostShadowed)) || isShadowedByLivePluginSibling(views[c], c, doc, isDisabledPluginDoc, checkDeadline);
    for (const entry of openedEntries) {
      const { catalog, reader, receipt, viewIndex, readerIndex, namesOnly } = entry;
      const singleView = viewIndex >= 0 ? views[viewIndex] : null;
      try {
        for (const probeId of idsToProbe) {
          if (found.has(probeId))
            continue;
          let doc = singleView && (isDisabledPluginDoc || hostShadowed?.size) ? findLiveDocInCatalog(singleView, viewIndex, probeId, isSkippedDoc, checkDeadline) : reader.docOfId(probeId);
          if (doc < 0 && probeId.startsWith("gsk:") && (receipt ? receipt.catalog.scope !== "project" && (receipt.catalog.source.kind === "claude_plugins" || receipt.catalog.source.kind === "json") : catalog === CLAUDE_PLUGINS_CATALOG)) {
            const localDoc = reader.docOfId(`gsk@gsk-local:${probeId.slice(4)}`, checkDeadline);
            if (localDoc >= 0 && (!singleView || !isSkippedDoc(viewIndex, localDoc)))
              doc = localDoc;
          }
          if (doc < 0)
            continue;
          if (!receipt && catalog === CLAUDE_PLUGINS_CATALOG && (disabledClaudePlugins?.length || hostShadowed?.size))
            continue;
          const m = reader.meta(doc);
          if (m.dep)
            continue;
          if (audience === "others" && m.aud)
            continue;
          let lDec = null;
          if (m.les) {
            const revSnap = lessonBoundaryOpts?.revocations ?? loadRevocationStore(stateRoot, {
              path: lessonBoundaryOpts?.callerScope?.revocations_path,
              maxAgeS: lessonBoundaryOpts?.callerScope?.revocations_max_age_s,
              authorityId: lessonBoundaryOpts?.callerScope?.authority_id,
              now: lessonBoundaryOpts?.now
            });
            lDec = evaluateLessonBoundary(m, {
              callerScope: lessonBoundaryOpts?.callerScope,
              audience,
              revocations: revSnap,
              receipt,
              env: lessonBoundaryOpts?.env,
              now: lessonBoundaryOpts?.now
            });
            if (!lDec.allow)
              continue;
          }
          if (hostShadowed?.size && !singleView) {
            if (!isUnreceiptedProjectCatalog(catalog) && isTrustedHostShadowedSkill(m, null, hostShadowed, [probeId])) {
              continue;
            }
          }
          const displayId = displayPluginSkillId(m);
          const lessonRev = lDec && lDec.allow && lDec.isLesson ? lDec.rev : void 0;
          const isVaultedLesson = Boolean(lDec && lDec.allow && lDec.isLesson && lDec.vaulted);
          if (!found.has(probeId)) {
            found.set(probeId, {
              id: displayId,
              name: m.name,
              summary: m.summary,
              ...!isVaultedLesson && m.path ? { path: m.path } : {},
              catalog,
              namesOnly,
              ...m.aud ? { aud: m.aud } : {},
              ...lessonRev ? { rev: lessonRev } : {},
              ...isVaultedLesson ? { vaulted: true } : {},
              ...m.cmp?.length ? { hasComposes: true } : {},
              readerIndex,
              docIndex: doc,
              ...viewIndex >= 0 ? { catalogIndex: viewIndex } : {}
            });
          }
        }
      } catch {
      }
    }
    return { views, readers, found, isDisabledPluginDoc };
  } catch (err) {
    for (const r of readers) {
      try {
        r.close();
      } catch {
      }
    }
    throw err;
  }
}
function mergeComposeReports(base, extra) {
  if (!base)
    return extra;
  return {
    ...base.disabled ? { disabled: base.disabled } : {},
    ...base.config_invalid ? { config_invalid: base.config_invalid } : {},
    groups: [...base.groups, ...extra.groups],
    diagnostics: [...base.diagnostics, ...extra.diagnostics],
    block_tokens: base.block_tokens + extra.block_tokens,
    evicted_primaries: [...base.evicted_primaries, ...extra.evicted_primaries],
    ...base.body_tokens_estimated !== void 0 || extra.body_tokens_estimated !== void 0 ? { body_tokens_estimated: (base.body_tokens_estimated ?? 0) + (extra.body_tokens_estimated ?? 0) } : {},
    ...base.error ? { error: base.error } : extra.error ? { error: extra.error } : {}
  };
}
function applyBookIndexSurfacing(out, pending, params) {
  const { bookSurfacing } = params;
  if (!bookSurfacing.enabled || bookSurfacing.audience !== "owner")
    return { output: out, pending };
  if (out.error || out.shadow || out.budget_exhausted || out.no_skill_reason === "ack" || out.block_reason === "domain_abstained")
    return { output: out, pending };
  const t0 = performance.now();
  const checkDeadline = params.deadlineMs === void 0 ? () => {
  } : () => {
    if (performance.now() - t0 > params.deadlineMs) {
      throw new Error("book_index_deadline");
    }
  };
  if (params.deadlineMs !== void 0 && params.deadlineMs <= 0)
    return { output: out, pending };
  let sessionTokenBudget = params.sessionTokenBudget ?? DEFAULT_SESSION_TOKEN_BUDGET;
  let composeSettings = DEFAULT_COMPOSE_SETTINGS;
  const envSrc = params.env ?? process.env;
  const appEnvRaw = (envSrc.GSKILLS_APPLICABILITY_LAYER ?? envSrc.GBRAIN_APPLICABILITY_LAYER ?? "").trim().toLowerCase();
  let canonicalPathBudget = appEnvRaw !== "off";
  if (params.runtime?.paths?.configFile) {
    try {
      const settings = readResolverSettings(params.runtime.paths.configFile, params.env, void 0, params.harness);
      if (params.sessionTokenBudget === void 0)
        sessionTokenBudget = settings.sessionTokenBudget;
      composeSettings = settings.compose;
      canonicalPathBudget = settings.applicability.mode === "on" && settings.applicability.invalid === null;
    } catch {
    }
  }
  const sessionState = pending && !pending.delta.reset ? loadSession(params.stateRoot, pending.key) : freshState();
  const turnNo = sessionState.turn + 1;
  const spentFrac = sessionTokenBudget === 0 ? 1 : sessionState.spent / sessionTokenBudget;
  const remaining = Math.max(0, sessionTokenBudget - sessionState.spent);
  const effectiveCap = Math.min(BLOCK_TOKEN_CAP, remaining);
  if (sessionTokenBudget === 0 || effectiveCap <= 0)
    return { output: out, pending };
  const existingPrimaries = out.suggestions.filter((s) => s.match_strength !== "composed").length;
  if (out.ranker.k > 0 && existingPrimaries >= out.ranker.k) {
    return { output: out, pending };
  }
  const primaryBooksRoot = bookSurfacing.booksStateRoots?.[0] ?? params.stateRoot;
  const extraRoots = bookSurfacing.booksStateRoots ? bookSurfacing.booksStateRoots.slice(1) : [];
  const index = readMergedBookIndex(primaryBooksRoot, {
    activeStoreId: bookSurfacing.activeStoreId,
    extraStateRoots: extraRoots,
    checkDeadline
  });
  if (index.books.length === 0)
    return { output: out, pending };
  checkDeadline();
  const candidateSlugs = /* @__PURE__ */ new Set(["book-to-skills"]);
  for (const b of index.books) {
    if (isEligiblePublicBook(b) && b.skill_slug)
      candidateSlugs.add(b.skill_slug);
  }
  const effectiveHostShadowed = expandStockSkillIds([
    ...bookSurfacing.hostShadowedSkills ?? [],
    ...params.runtime?.hostShadowedSkills ?? []
  ]);
  if (isHostShadowedId("book-to-skills", effectiveHostShadowed)) {
    return { output: out, pending };
  }
  const composeHidden = expandStockSkillIds([
    ...params.hidden ?? [],
    ...bookSurfacing.disabledSkills
  ]);
  if (isHostShadowedId("book-to-skills", composeHidden)) {
    return { output: out, pending };
  }
  let bookRevSnap = params.revocations;
  const getBookRevocations = () => {
    if (!bookRevSnap) {
      bookRevSnap = loadRevocationStore(params.stateRoot, {
        path: params.callerScope?.revocations_path,
        maxAgeS: params.callerScope?.revocations_max_age_s,
        authorityId: params.callerScope?.authority_id,
        now: params.now
      });
    }
    return bookRevSnap;
  };
  const opened = openCatalogsAndLookupSkills(params.stateRoot, params.catalogs, candidateSlugs, bookSurfacing.audience, checkDeadline, params.disabledClaudePlugins, effectiveHostShadowed, { callerScope: params.callerScope, revocations: params.revocations, env: params.env, now: params.now });
  const bookLessonDecisionOf = (c, doc) => {
    const m = opened.views[c].ix.meta(doc);
    if (!m.les)
      return { allow: true, isLesson: false };
    return evaluateLessonBoundary(m, {
      callerScope: params.callerScope,
      audience: bookSurfacing.audience,
      revocations: getBookRevocations(),
      receipt: opened.views[c].receipt,
      env: params.env,
      now: params.now
    });
  };
  try {
    if (opened.found.size === 0)
      return { output: out, pending };
    const emittedStrength = "body";
    if (params.minMatchStrength) {
      const floor = MATCH_STRENGTHS.indexOf(params.minMatchStrength);
      if (floor >= 0 && MATCH_STRENGTHS.indexOf(emittedStrength) > floor) {
        return { output: out, pending };
      }
    }
    const boundedPrompt = capUtf8(params.prompt, MESSAGE_CAP_BYTES);
    const { text: positivePrompt, prohibited: prohibitedNegations } = stripNegatedClausesDetailed(boundedPrompt);
    const positiveTerms = queryTermsWithIntent(positivePrompt).terms;
    if (positivePrompt !== boundedPrompt && positiveTerms.length === 0 && !/[$@\/][\p{L}\p{N}]/u.test(positivePrompt)) {
      return { output: out, pending };
    }
    const depth0ScopeDocs = /* @__PURE__ */ new Map();
    if (prohibitedNegations) {
      for (const info of opened.found.values()) {
        if (info.readerIndex === void 0 || info.docIndex === void 0)
          continue;
        let set = depth0ScopeDocs.get(info.readerIndex);
        if (!set) {
          set = /* @__PURE__ */ new Set();
          depth0ScopeDocs.set(info.readerIndex, set);
        }
        set.add(info.docIndex);
      }
    }
    const prohibitedIds = prohibitedNegations ? extractProhibitedSkillIds(prohibitedNegations, positivePrompt, opened.readers.map((ix) => ({ ix })), checkDeadline, depth0ScopeDocs) : /* @__PURE__ */ new Set();
    const requireStrong = sessionTokenBudget > 0 && spentFrac >= 0.5 && out.suggestions.length === 0;
    const matchDisabled = new Set(bookSurfacing.disabledSkills.map(stripSkillPrefix));
    for (const s of [
      ...bookSurfacing.excludedSkills ?? [],
      ...params.hidden ?? [],
      ...params.exclude ?? []
    ]) {
      if (typeof s === "string" && s.trim())
        matchDisabled.add(stripSkillPrefix(s));
    }
    let availableForMatch = opened.found;
    if (prohibitedIds.size > 0) {
      const filtered = /* @__PURE__ */ new Map();
      for (const [key, info] of opened.found.entries()) {
        const rawId = info.readerIndex !== void 0 && info.docIndex !== void 0 ? opened.readers[info.readerIndex]?.meta(info.docIndex).id : void 0;
        if (rawId && prohibitedIds.has(rawId) || prohibitedIds.has(info.id)) {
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
      checkDeadline
    });
    if (!match)
      return { output: out, pending };
    const targetBare = stripSkillPrefix(match.line.id);
    if (out.suggestions.some((s) => s.id === match.line.id || stripSkillPrefix(s.id) === targetBare) || out.deduped.some((id) => id === match.line.id || stripSkillPrefix(id) === targetBare)) {
      return { output: out, pending };
    }
    let lastTurn = sessionState.last[match.line.id];
    let lastKey = lastTurn !== void 0 ? match.line.id : void 0;
    if (lastTurn === void 0) {
      for (const [k, v] of Object.entries(sessionState.last)) {
        if (stripSkillPrefix(k) === targetBare) {
          lastTurn = v;
          lastKey = k;
          break;
        }
      }
    }
    let isResuggested = false;
    if (lastTurn !== void 0) {
      const alreadyResuggested = Boolean(sessionState.again[match.line.id] || lastKey && sessionState.again[lastKey]);
      const canResuggest = out.suggestions.length === 0 && turnNo - lastTurn >= RESUGGEST_AFTER_TURNS && !alreadyResuggested;
      if (!canResuggest) {
        const nextDeduped = out.deduped.includes(match.line.id) ? out.deduped : [...out.deduped, match.line.id];
        return {
          output: { ...out, deduped: nextDeduped },
          pending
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
      canonicalPathBudget: canonicalPathBudget && params.runtime?.hostId !== "gbrain"
    };
    const canExpandCompose = !composeSettings.disabled && match.targetSkill.hasComposes === true && match.targetSkill.catalogIndex !== void 0 && match.targetSkill.docIndex !== void 0;
    let nextBlock = "";
    let nextTokens = 0;
    const addedSuggestions = [];
    const addedDepIds = [];
    let addedComposeReport;
    const bookPrimarySuggestion = (namesOnly, extraComposedFor) => ({
      id: match.line.id,
      name: match.line.name,
      score: match.score,
      summary: namesOnly ? "" : match.line.summary,
      reason: `book-index: ${cleanTextForBlock(match.book.title, 64)}`,
      match_strength: emittedStrength,
      ...!match.targetSkill.vaulted && match.line.path ? { path: match.line.path } : {},
      catalog: match.targetSkill.catalog,
      ...extraComposedFor?.length ? { composed_for: extraComposedFor } : {}
    });
    if (canExpandCompose) {
      if (prohibitedNegations) {
        const MAX_BOOK_SCOPE_DOCS = 1024;
        const composeScopeDocs = /* @__PURE__ */ new Map();
        const boundTargets = /* @__PURE__ */ new Set();
        const queue = [];
        let totalScopeDocs = 0;
        const addScopeDoc = (cIdx, dIdx, depth, boundTarget = false) => {
          if (boundTarget)
            boundTargets.add(`${cIdx}:${dIdx}`);
          if (totalScopeDocs >= MAX_BOOK_SCOPE_DOCS)
            return;
          let set = composeScopeDocs.get(cIdx);
          if (!set) {
            set = /* @__PURE__ */ new Set();
            composeScopeDocs.set(cIdx, set);
          }
          if (set.has(dIdx))
            return;
          set.add(dIdx);
          totalScopeDocs++;
          queue.push({ cIdx, dIdx, depth });
        };
        addScopeDoc(match.targetSkill.catalogIndex, match.targetSkill.docIndex, 0, true);
        const maxScopeDepth = composeSettings.maxDepth;
        const isHostShadowedDoc = effectiveHostShadowed.size > 0 ? (c, doc) => isTrustedHostShadowedSkill(opened.views[c].ix.meta(doc), opened.views[c], effectiveHostShadowed) : void 0;
        const liveCheck = opened.isDisabledPluginDoc ?? (() => false);
        for (let qi = 0; qi < queue.length; qi++) {
          checkDeadline();
          const cur = queue[qi];
          if (cur.depth >= maxScopeDepth)
            continue;
          const parentView = opened.views[cur.cIdx];
          if (!parentView)
            continue;
          const parentMeta = parentView.ix.meta(cur.dIdx);
          const cmp = parentMeta.cmp;
          if (!cmp?.length)
            continue;
          const edgeLimit = Math.min(cmp.length, SKILL_COMPOSES_MAX);
          for (let ei = 0; ei < edgeLimit; ei++) {
            checkDeadline();
            const child = cmp[ei];
            const bound = bindComposeTarget(opened.views, parentMeta, child.id, params.harness, false, checkDeadline, parentView, void 0, opened.isDisabledPluginDoc);
            if (bound.ok) {
              addScopeDoc(bound.target.c, bound.target.doc, cur.depth + 1, true);
              if (isHostShadowedDoc?.(bound.target.c, bound.target.doc)) {
                const retry = bindComposeTarget(opened.views, parentMeta, child.id, params.harness, false, checkDeadline, parentView, void 0, opened.isDisabledPluginDoc, isHostShadowedDoc);
                if (retry.ok)
                  addScopeDoc(retry.target.c, retry.target.doc, cur.depth + 1, true);
              }
              continue;
            }
            if (isHostShadowedDoc) {
              const retry = bindComposeTarget(opened.views, parentMeta, child.id, params.harness, false, checkDeadline, parentView, void 0, opened.isDisabledPluginDoc, isHostShadowedDoc);
              if (retry.ok) {
                addScopeDoc(retry.target.c, retry.target.doc, cur.depth + 1, true);
                continue;
              }
            }
            const childIds = child.id.startsWith("gsk:") ? [child.id, `gsk@gsk-local:${child.id.slice(4)}`, child.id.slice(4)] : !child.id.includes(":") ? [child.id, `gsk:${child.id}`, `gsk@gsk-local:${child.id}`] : [child.id];
            for (let vc = 0; vc < opened.views.length; vc++) {
              const v = opened.views[vc];
              const canScanPlugins = Boolean(opened.isDisabledPluginDoc) || v.ix.n <= MAX_BOOK_SCOPE_DOCS;
              for (const cid of childIds) {
                const cd = canScanPlugins ? findLiveDocInCatalog(v, vc, cid, liveCheck, checkDeadline) : v.ix.docOfId(cid, checkDeadline);
                if (cd >= 0)
                  addScopeDoc(vc, cd, cur.depth + 1);
              }
            }
          }
        }
        const isLocalSuppressedBookDoc = (c, doc) => Boolean(opened.isDisabledPluginDoc?.(c, doc)) || Boolean(isHostShadowedDoc?.(c, doc)) || isShadowedByLivePluginSibling(opened.views[c], c, doc, opened.isDisabledPluginDoc, checkDeadline);
        const bookShadowPred = opened.isDisabledPluginDoc || isHostShadowedDoc ? isLocalSuppressedBookDoc : void 0;
        const isSuppressedBookDoc = (c, doc) => {
          if (Boolean(opened.isDisabledPluginDoc?.(c, doc)) || Boolean(isHostShadowedDoc?.(c, doc)))
            return true;
          const docKey = `${c}:${doc}`;
          const m = opened.views[c].ix.meta(doc);
          const disp = displayPluginSkillId(m);
          for (let k = 0; k < c; k++) {
            const liveDoc = findLiveDocInCatalog(opened.views[k], k, disp, bookShadowPred, checkDeadline);
            if (liveDoc >= 0 && (!boundTargets.has(docKey) || boundTargets.has(`${k}:${liveDoc}`))) {
              return m.id !== disp ? "exact_only" : true;
            }
          }
          if (isShadowedByLivePluginSibling(opened.views[c], c, doc, opened.isDisabledPluginDoc, checkDeadline))
            return "exact_only";
          return false;
        };
        for (const id of extractProhibitedSkillIds(prohibitedNegations, positivePrompt, opened.views, checkDeadline, composeScopeDocs, isSuppressedBookDoc)) {
          prohibitedIds.add(id);
        }
      }
      const preloadedSet = new Set((params.preloaded ?? []).filter((id) => !prohibitedIds.has(id)));
      const isProhibitedTarget = prohibitedIds.size > 0 ? (m) => prohibitedIds.has(m.id) || prohibitedIds.has(displayPluginSkillId(m)) : void 0;
      const composeExcluded = /* @__PURE__ */ new Set();
      for (const s of [...params.exclude ?? [], ...bookSurfacing.excludedSkills ?? []]) {
        if (typeof s !== "string")
          continue;
        const t = s.trim();
        if (!t)
          continue;
        if (preloadedSet.has(t)) {
          composeExcluded.add(t);
        } else {
          for (const alias of expandStockSkillIds([t]))
            composeExcluded.add(alias);
        }
      }
      for (const id of prohibitedIds) {
        composeExcluded.add(id);
      }
      const exp = expandComposedSkills({
        loaded: opened.views,
        picked: [{
          c: match.targetSkill.catalogIndex,
          doc: match.targetSkill.docIndex,
          id: match.line.id,
          explicit: false
        }],
        config: composeSettings,
        harness: params.harness,
        others: false,
        excluded: composeExcluded,
        hidden: composeHidden,
        ...effectiveHostShadowed.size ? { hostShadowed: effectiveHostShadowed } : {},
        ...params.runtime?.hostShadowedReasons ? { hostShadowedReasons: params.runtime.hostShadowedReasons } : {},
        ...params.runtime?.rebuildCommandPrefix ? { rebuildCommandPrefix: params.runtime.rebuildCommandPrefix } : {},
        preloaded: preloadedSet,
        ...isProhibitedTarget ? { isProhibitedTarget } : {},
        namesOnly: false,
        depLast: sessionState.dep_last,
        lessonDecisionOf: bookLessonDecisionOf,
        check: checkDeadline,
        ...opened.isDisabledPluginDoc ? { isDisabledPluginDoc: opened.isDisabledPluginDoc } : {}
      });
      if (exp.timedOut || exp.groups.length === 0) {
        return { output: out, pending };
      }
      const group = exp.groups[0];
      const primaryWithBookSummary = {
        ...group.primary,
        summary: group.primary.namesOnly ? "" : match.line.summary,
        ...match.line.rev && !group.primary.rev ? { rev: match.line.rev } : {},
        ...match.line.vaulted ? { vaulted: true, path: void 0 } : {}
      };
      const bookGroup = { ...group, primary: primaryWithBookSummary };
      const groupReports = exp.groupReports.map((gr) => ({
        ...gr,
        required_children: [...gr.required_children],
        optional_children: [...gr.optional_children]
      }));
      const renderDiagnostics = [];
      let keptLines = [];
      let droppedOptionalIds = [];
      let evictedPrimaries = [];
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
          const rep = groupReports.find((gr) => gr.primary === deferredId);
          const fix = composeFixFor("compose_block_cap_exceeded");
          if (rep) {
            rep.status = "deferred";
            rep.required_children = [];
            rep.optional_children = [];
            rep.reason = "compose_block_cap_exceeded";
            rep.fix = fix;
          }
          renderDiagnostics.push({ code: "compose_block_cap_exceeded", parent: deferredId, fix });
        }
      } else {
        if (out.block_tokens >= effectiveCap)
          return { output: out, pending };
        const blockLines = out.block.split("\n");
        const closeIdx = blockLines.lastIndexOf("</relevant_skills>");
        if (closeIdx < 2) {
          if (!out.block.includes("</mandatory_checks>"))
            return { output: out, pending };
          const remCap = effectiveCap - out.block_tokens;
          if (remCap <= 0)
            return { output: out, pending };
          const rg = renderBlockGroups([bookGroup], { ...renderOpts, cap: remCap });
          if (rg.keptGroups === 0 || !rg.block)
            return { output: out, pending };
          const combinedBlock = `${out.block}

${rg.block}`;
          const combinedTok = estimateTokens(combinedBlock);
          if (combinedTok > effectiveCap)
            return { output: out, pending };
          nextBlock = combinedBlock;
          nextTokens = combinedTok;
          keptLines = rg.keptLines;
          droppedOptionalIds = rg.droppedOptionalIds;
        } else {
          const existingIds = new Set(out.suggestions.map((s) => s.id));
          const newReq = bookGroup.requiredChildren.filter((c) => !existingIds.has(c.id));
          const newOpt = bookGroup.optionalChildren.filter((c) => !existingIds.has(c.id));
          const lineOpts = params.pathRouted ? { includePath: true } : void 0;
          const baseLoad = blockLines[closeIdx - 1] ?? loadLine(params.harness, params.loadHint, { pathRouted: params.pathRouted });
          const modes = newOpt.length > 0 ? [true, false] : [false];
          let fitted = null;
          for (const includeOpt of modes) {
            const candidateLines = [bookGroup.primary, ...newReq, ...includeOpt ? newOpt : []];
            const hasRequiredChild = bookGroup.requiredChildren.length > 0;
            const hasIncomplete = Boolean(bookGroup.primary.incompleteRequired);
            const hasVaultedAdded = candidateLines.some((l) => Boolean(l.vaulted));
            const hasLessonAdded = candidateLines.some((l) => Boolean(l.rev));
            const effectiveBaseLoad = hasVaultedAdded ? loadLine(params.harness, params.loadHint, {
              pathRouted: params.pathRouted,
              hasVaultedLesson: true,
              hasPathSkill: out.suggestions.some((s) => Boolean(s.path)) || candidateLines.some((l) => Boolean(l.path) && !l.vaulted)
            }) : baseLoad;
            const loadParts = [effectiveBaseLoad];
            if (hasRequiredChild && !effectiveBaseLoad.includes("Load required composed skills alongside their parent before acting.")) {
              loadParts.push("Load required composed skills alongside their parent before acting.");
            }
            if (hasIncomplete && !effectiveBaseLoad.includes("Do not execute normative steps of an incomplete skill until its required dependency is loaded or installed.")) {
              loadParts.push("Do not execute normative steps of an incomplete skill until its required dependency is loaded or installed.");
            }
            if (hasLessonAdded && !effectiveBaseLoad.includes(LESSON_CITE_FOOTER)) {
              loadParts.push(LESSON_CITE_FOOTER);
            }
            const renderedRows = candidateLines.map((l) => suggestionLine(l, params.harness, void 0, lineOpts));
            const combined = [
              ...blockLines.slice(0, closeIdx - 1),
              ...renderedRows,
              loadParts.join(" "),
              "</relevant_skills>"
            ].join("\n");
            const tokens = estimateTokens(combined);
            if (tokens <= effectiveCap) {
              fitted = {
                block: combined,
                tokens,
                lines: candidateLines,
                droppedOpt: includeOpt ? [] : newOpt.map((c) => c.id)
              };
              break;
            }
          }
          if (!fitted)
            return { output: out, pending };
          nextBlock = fitted.block;
          nextTokens = fitted.tokens;
          keptLines = fitted.lines;
          droppedOptionalIds = fitted.droppedOpt;
        }
      }
      if (droppedOptionalIds.length > 0) {
        const droppedSet = new Set(droppedOptionalIds);
        for (const rep of groupReports) {
          const removed = rep.optional_children.filter((id) => droppedSet.has(id));
          if (removed.length > 0) {
            rep.optional_children = rep.optional_children.filter((id) => !droppedSet.has(id));
            if (rep.status === "runnable")
              rep.status = "optional_omitted";
            for (const id of removed) {
              renderDiagnostics.push({ code: "compose_optional_dropped", parent: rep.primary, child: id, detail: "block_cap" });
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
          if (!cm)
            continue;
          addedDepIds.push(line.id);
          const parents = line.composedBy ?? cm.composedFor;
          const mode = line.composeMode ?? cm.mode;
          addedSuggestions.push({
            id: cm.meta.id,
            name: cm.meta.name,
            score: 0,
            summary: line.namesOnly ? "" : cm.meta.summary,
            reason: `composed (${mode}) by ${parents.join(", ")}`,
            match_strength: "composed",
            ...!line.vaulted && cm.meta.path ? { path: cm.meta.path } : {},
            catalog: cm.catalog,
            composed_for: parents,
            compose_mode: mode,
            ...!line.namesOnly && line.sections?.length ? { sections: line.sections } : {},
            ...!line.namesOnly && line.role ? { role: line.role } : {}
          });
        }
      }
      const depLinesText = keptLines.filter((l) => !(l.recordKey === primaryRecordKey || l.id === match.line.id)).map((l) => suggestionLine(l, params.harness, void 0, params.pathRouted ? { includePath: true } : void 0)).join("\n");
      const composeBlockTokens = depLinesText ? Math.min(nextTokens, estimateTokens(depLinesText)) : 0;
      addedComposeReport = {
        groups: groupReports,
        diagnostics: [...exp.diagnostics, ...renderDiagnostics],
        block_tokens: composeBlockTokens,
        evicted_primaries: evictedPrimaries,
        body_tokens_estimated: exp.bodyTokensEstimated,
        ...exp.error ? { error: exp.error } : {}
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
        if (out.block_tokens >= effectiveCap)
          return { output: out, pending };
        const renderedRow = suggestionLine(match.line, params.harness, void 0, params.pathRouted ? { includePath: true } : void 0);
        const blockLines = out.block.split("\n");
        const closeIdx = blockLines.lastIndexOf("</relevant_skills>");
        if (closeIdx < 2) {
          if (!out.block.includes("</mandatory_checks>"))
            return { output: out, pending };
          const remCap = effectiveCap - out.block_tokens;
          if (remCap <= 0)
            return { output: out, pending };
          const rendered = renderBlock([match.line], { ...renderOpts, cap: remCap });
          if (rendered.kept === 0 || !rendered.block)
            return { output: out, pending };
          const combinedBlock = `${out.block}

${rendered.block}`;
          const combinedTok = estimateTokens(combinedBlock);
          if (combinedTok > effectiveCap)
            return { output: out, pending };
          nextBlock = combinedBlock;
          nextTokens = combinedTok;
        } else {
          let mergedLoad = blockLines[closeIdx - 1] ?? loadLine(params.harness, params.loadHint, { pathRouted: params.pathRouted });
          if (match.line.vaulted) {
            mergedLoad = loadLine(params.harness, params.loadHint, {
              pathRouted: params.pathRouted,
              hasVaultedLesson: true,
              hasPathSkill: out.suggestions.some((s) => Boolean(s.path))
            });
          }
          if (match.line.rev && !mergedLoad.includes(LESSON_CITE_FOOTER)) {
            mergedLoad = `${mergedLoad} ${LESSON_CITE_FOOTER}`;
          }
          const combined = [
            ...blockLines.slice(0, closeIdx - 1),
            renderedRow,
            mergedLoad,
            "</relevant_skills>"
          ].join("\n");
          const tokens = estimateTokens(combined);
          if (tokens > effectiveCap)
            return { output: out, pending };
          nextBlock = combined;
          nextTokens = tokens;
        }
      }
      addedSuggestions.push(bookPrimarySuggestion(match.line.namesOnly));
    }
    const addedTokens = Math.max(0, nextTokens - out.block_tokens);
    const nextDepSuggested = addedDepIds.length ? [.../* @__PURE__ */ new Set([...pending?.delta.dep_suggested ?? [], ...addedDepIds])] : pending?.delta.dep_suggested;
    const nextResuggested = isResuggested && pending ? pending.delta.resuggested.includes(match.line.id) ? pending.delta.resuggested : [...pending.delta.resuggested, match.line.id] : pending?.delta.resuggested ?? [];
    const nextPending = pending ? {
      ...pending,
      delta: {
        ...pending.delta,
        tokens: pending.delta.tokens + addedTokens,
        suggested: pending.delta.suggested.includes(match.line.id) ? pending.delta.suggested : [...pending.delta.suggested, match.line.id],
        resuggested: nextResuggested,
        ...nextDepSuggested?.length ? { dep_suggested: nextDepSuggested } : {}
      }
    } : null;
    const mergedCompose = addedComposeReport ? mergeComposeReports(out.compose, addedComposeReport) : out.compose;
    const nextOutput = {
      ...out,
      no_skill: false,
      no_skill_reason: null,
      block_reason: null,
      suggestions: [...out.suggestions, ...addedSuggestions],
      block: nextBlock,
      block_tokens: nextTokens,
      ...mergedCompose ? { compose: mergedCompose } : {}
    };
    return { output: nextOutput, pending: nextPending };
  } finally {
    for (const r of opened.readers) {
      try {
        r.close();
      } catch {
      }
    }
  }
}

export {
  computeBookStoreId,
  resolveActiveBookStoreId,
  readBookSurfacingGate,
  readMergedBookIndex,
  matchBookIndex,
  applyBookIndexSurfacing
};
