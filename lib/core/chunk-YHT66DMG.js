import {
  IndexReader,
  lexTerms
} from "./chunk-KJQAVZSQ.js";
import {
  BLOCK_TOKEN_CAP,
  estimateTokens,
  loadLine,
  renderBlock,
  suggestionLine
} from "./chunk-ZVOABABA.js";
import {
  CLAUDE_PLUGINS_CATALOG,
  catalogFile
} from "./chunk-HWF65R6X.js";
import {
  readHeadRegular
} from "./chunk-DJ35NZBS.js";

// dist/resolver/book-index.js
import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
var BOOK_INDEX_FILE_CAP_BYTES = 2 * 1024 * 1024;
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
  return s.startsWith("gsk:") ? s.slice(4) : s;
}
function readGskillsStateSummary(stateRoot) {
  try {
    const stateFile = join(stateRoot, "state.json");
    if (!existsSync(stateFile))
      return { level: null, disabledSkills: [] };
    const head = readHeadRegular(stateFile, STATE_FILE_CAP_BYTES);
    if (!head || head.size > STATE_FILE_CAP_BYTES)
      return { level: null, disabledSkills: [] };
    const doc = JSON.parse(head.bytes.toString("utf8"));
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      return { level: null, disabledSkills: [] };
    }
    const level = typeof doc.level === "number" && Number.isInteger(doc.level) && doc.level >= 0 && doc.level <= 3 ? doc.level : null;
    const disabledSkills = Array.isArray(doc.disabled_skills) ? doc.disabled_skills.filter((x) => typeof x === "string" && x.trim().length > 0).map(stripSkillPrefix) : [];
    return { level, disabledSkills };
  } catch {
    return { level: null, disabledSkills: [] };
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
function readBookSurfacingGate(stateRoot, configSection, harness, hookEvent, ownerSenders, opts = {}) {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const { activeStoreId, defaultStoreId } = resolveActiveBookStoreId(stateRoot, cwd, env);
  const stateInfo = readGskillsStateSummary(stateRoot);
  const configLevel = readConfigInitiativeLevel(configSection);
  const initiativeLevel = configLevel ?? stateInfo.level ?? 2;
  const disabledSet = new Set(stateInfo.disabledSkills);
  for (const s of opts.hiddenSkills ?? []) {
    if (typeof s === "string" && s.trim())
      disabledSet.add(stripSkillPrefix(s));
  }
  for (const s of opts.exclude ?? []) {
    if (typeof s === "string" && s.trim())
      disabledSet.add(stripSkillPrefix(s));
  }
  const disabledSkills = [...disabledSet].sort();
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
  if (disabledSet.has("book-to-skills")) {
    return {
      enabled: false,
      reason: "skill_disabled",
      activeStoreId,
      defaultStoreId,
      disabledSkills,
      audience,
      initiativeLevel
    };
  }
  const hasBooksDir = existsSync(join(stateRoot, "books", "state")) || existsSync(join(stateRoot, "books"));
  if (!hasBooksDir) {
    return {
      enabled: false,
      reason: "no_books_dir",
      activeStoreId,
      defaultStoreId,
      disabledSkills,
      audience,
      initiativeLevel
    };
  }
  return {
    enabled: true,
    reason: null,
    activeStoreId,
    defaultStoreId,
    disabledSkills,
    audience,
    initiativeLevel
  };
}
function readSingleStoreIndex(idxPath, fallbackStoreId) {
  try {
    if (!existsSync(idxPath))
      return null;
    const head = readHeadRegular(idxPath, BOOK_INDEX_FILE_CAP_BYTES);
    if (!head || head.size > BOOK_INDEX_FILE_CAP_BYTES)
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
      const outcome = typeof b.outcome === "string" ? b.outcome.trim().toLowerCase() : void 0;
      books.push({
        store_id: storeId,
        ...typeof b.book_id === "string" ? { book_id: b.book_id } : {},
        shelf_slug: shelfSlug,
        title,
        visibility,
        ...sensitivity !== void 0 ? { sensitivity } : {},
        ...atomsVerified !== void 0 ? { atoms_verified: atomsVerified } : {},
        ...outcome !== void 0 ? { outcome } : {},
        skill_slug: skillSlug,
        digest_slug: digestSlug,
        concepts
      });
    }
    return {
      store: { store_id: storeId, book_root: bookRoot, book_count: books.length },
      books
    };
  } catch {
    return null;
  }
}
function readMergedBookIndex(stateRoot, opts = {}) {
  const roots = [
    { dir: join(stateRoot, "books", "state") },
    { dir: join(stateRoot, "books"), skipNames: /* @__PURE__ */ new Set(["state", "digests", "atoms", "sources"]) }
  ];
  const stores = [];
  const books = [];
  const seenStores = /* @__PURE__ */ new Set();
  const seenBooks = /* @__PURE__ */ new Set();
  for (const r of roots) {
    if (!existsSync(r.dir))
      continue;
    let entries;
    try {
      entries = readdirSync(r.dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (stores.length >= MAX_STORES_SCAN || books.length >= MAX_BOOKS_SCAN)
        break;
      if (!entry.isDirectory() || entry.isSymbolicLink())
        continue;
      if (r.skipNames?.has(entry.name))
        continue;
      const idxPath = join(r.dir, entry.name, "book-index.json");
      const loaded = readSingleStoreIndex(idxPath, entry.name);
      if (!loaded)
        continue;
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
  if (b.sensitivity === "private")
    return false;
  if (b.outcome === "failed")
    return false;
  if (b.atoms_verified !== void 0 && b.atoms_verified <= 0)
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
  let best = null;
  for (const book of index.books) {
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
    const titleNorm = normalizePhrase(book.title);
    const titleWords = distinctiveTokens(book.title);
    if (titleNorm && titleWords.length >= 2 && promptNorm.includes(` ${titleNorm} `)) {
      score += 8;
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
      ...targetSkill.path ? { path: targetSkill.path } : {},
      namesOnly: targetSkill.namesOnly
    };
    const candidate = {
      book,
      targetSkill,
      matchedConcepts: matchedConcepts.slice(0, 5),
      score,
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
function lookupCatalogSkills(stateRoot, catalogs, candidateBareSlugs, audience) {
  const found = /* @__PURE__ */ new Map();
  if (candidateBareSlugs.size === 0 || catalogs.length === 0)
    return found;
  const idsToProbe = /* @__PURE__ */ new Set();
  for (const slug of candidateBareSlugs) {
    idsToProbe.add(slug);
    idsToProbe.add(`gsk:${slug}`);
  }
  for (const catalog of catalogs) {
    const idxPath = catalogFile(stateRoot, catalog, "index.bin");
    if (!existsSync(idxPath))
      continue;
    let reader = null;
    try {
      reader = IndexReader.openMeta(idxPath);
      const namesOnly = catalog !== CLAUDE_PLUGINS_CATALOG && catalog.includes("-project-");
      for (const probeId of idsToProbe) {
        if (found.has(probeId))
          continue;
        const doc = reader.docOfId(probeId);
        if (doc < 0)
          continue;
        const m = reader.meta(doc);
        if (m.dep)
          continue;
        if (audience === "others" && m.aud)
          continue;
        found.set(m.id, {
          id: m.id,
          name: m.name,
          summary: m.summary,
          ...m.path ? { path: m.path } : {},
          catalog,
          namesOnly,
          ...m.aud ? { aud: m.aud } : {}
        });
      }
    } catch {
    } finally {
      try {
        reader?.close();
      } catch {
      }
    }
  }
  return found;
}
function applyBookIndexSurfacing(out, pending, params) {
  const { bookSurfacing } = params;
  if (!bookSurfacing.enabled || bookSurfacing.audience !== "owner")
    return { output: out, pending };
  if (out.error || out.shadow || out.budget_exhausted || out.no_skill_reason === "ack")
    return { output: out, pending };
  const index = readMergedBookIndex(params.stateRoot, { activeStoreId: bookSurfacing.activeStoreId });
  if (index.books.length === 0)
    return { output: out, pending };
  const candidateSlugs = /* @__PURE__ */ new Set(["book-to-skills"]);
  for (const b of index.books) {
    if (isEligiblePublicBook(b) && b.skill_slug)
      candidateSlugs.add(b.skill_slug);
  }
  const availableSkills = lookupCatalogSkills(params.stateRoot, params.catalogs, candidateSlugs, bookSurfacing.audience);
  if (availableSkills.size === 0)
    return { output: out, pending };
  const match = matchBookIndex(params.prompt, index, {
    defaultStoreId: bookSurfacing.defaultStoreId,
    disabledSkills: bookSurfacing.disabledSkills,
    availableSkills
  });
  if (!match)
    return { output: out, pending };
  const targetBare = stripSkillPrefix(match.line.id);
  if (out.suggestions.some((s) => s.id === match.line.id || stripSkillPrefix(s.id) === targetBare) || out.deduped.some((id) => id === match.line.id || stripSkillPrefix(id) === targetBare)) {
    return { output: out, pending };
  }
  const renderOpts = {
    harness: params.harness,
    loadHint: params.loadHint,
    readRoot: params.readRoot,
    pathRouted: params.pathRouted,
    cap: BLOCK_TOKEN_CAP
  };
  let nextBlock = "";
  let nextTokens = 0;
  if (!out.block || out.suggestions.length === 0) {
    const rendered = renderBlock([match.line], renderOpts);
    if (rendered.kept === 0 || !rendered.block)
      return { output: out, pending };
    nextBlock = rendered.block;
    nextTokens = rendered.tokens;
  } else {
    const renderedRow = suggestionLine(match.line, params.harness, void 0, params.pathRouted ? { includePath: true } : void 0);
    const blockLines = out.block.split("\n");
    const closeIdx = blockLines.lastIndexOf("</relevant_skills>");
    if (closeIdx < 2)
      return { output: out, pending };
    const existingLoad = blockLines[closeIdx - 1] ?? loadLine(params.harness, params.loadHint, { pathRouted: params.pathRouted });
    const combined = [
      ...blockLines.slice(0, closeIdx - 1),
      renderedRow,
      existingLoad,
      "</relevant_skills>"
    ].join("\n");
    const tokens = estimateTokens(combined);
    if (tokens > BLOCK_TOKEN_CAP)
      return { output: out, pending };
    nextBlock = combined;
    nextTokens = tokens;
  }
  const bookSuggestion = {
    id: match.line.id,
    name: match.line.name,
    score: match.score,
    summary: match.line.summary,
    reason: `book-index: ${cleanTextForBlock(match.book.title, 64)}`,
    match_strength: "body",
    ...match.line.path ? { path: match.line.path } : {},
    catalog: match.targetSkill.catalog
  };
  const addedTokens = Math.max(0, nextTokens - out.block_tokens);
  const nextPending = pending ? {
    key: pending.key,
    delta: {
      ...pending.delta,
      tokens: pending.delta.tokens + addedTokens,
      suggested: pending.delta.suggested.includes(bookSuggestion.id) ? pending.delta.suggested : [...pending.delta.suggested, bookSuggestion.id]
    }
  } : null;
  const nextOutput = {
    ...out,
    no_skill: false,
    no_skill_reason: null,
    block_reason: null,
    suggestions: [...out.suggestions, bookSuggestion],
    block: nextBlock,
    block_tokens: nextTokens
  };
  return { output: nextOutput, pending: nextPending };
}

export {
  computeBookStoreId,
  resolveActiveBookStoreId,
  readBookSurfacingGate,
  readMergedBookIndex,
  matchBookIndex,
  applyBookIndexSurfacing
};
