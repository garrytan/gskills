import {
  catalogRebuildCommand,
  composeFixFor,
  expandComposedSkills,
  hasDiskComposesOnLegacyIndex,
  isTrustedHostShadowedSkill,
  promoteComposingParents
} from "./chunk-7FFM444J.js";
import {
  RRF_K,
  VECTOR_DEADLINE_RESERVE_MS,
  VECTOR_WAIT_MS,
  cosine,
  embedQuery,
  readCatalogVectors,
  turnEmbedder,
  vectorFloor,
  vectorsOutdated
} from "./chunk-K7DL4EQ4.js";
import {
  EXACT_NAME_PREFIX,
  FIELDS,
  IndexReader,
  NGRAM_BETA,
  NGRAM_BUCKETS,
  NGRAM_FLOOR,
  RANKER_ID,
  RANKER_VERSION,
  STOPWORDS,
  SUPPORTED_READ_RANKER_VERSIONS,
  TOKENIZER_ID,
  WORD_SPLIT,
  actorDigest,
  commitSession,
  corruptIndexError,
  emitNgramBuckets,
  freshState,
  incompatibleIndexError,
  lexTerms,
  loadSession,
  ngramBucketIdf,
  queryTermsWithIntent,
  sessionKey,
  stem,
  stripNegatedClausesDetailed
} from "./chunk-AQMKCG6V.js";
import {
  BLOCK_TOKENIZER,
  BLOCK_TOKEN_CAP,
  EXCLUDE_MAX,
  HARNESSES,
  MATCH_STRENGTHS,
  OPENCLAW_MANDATORY_TOKEN_TARGET,
  PICKER_FULL_CATALOG_MAX,
  PICKER_SHORTLIST,
  STRENGTH_FIELDS,
  TOP_GATE_DEFAULT,
  TOP_GATE_MAX,
  TOP_K_DEFAULT,
  TOP_K_MAX,
  V4_GATE_BASE,
  V4_GATE_BODY_ONLY_FLOOR,
  V4_GATE_CATALOG_REF,
  V4_GATE_CATALOG_SLOPE,
  V4_GATE_LEN_REF,
  V4_GATE_LEN_SLOPE,
  V4_GATE_NGRAM_WEIGHT,
  V4_GATE_SINGLE_TERM_FLOOR,
  V4_GATE_SINGLE_TERM_LONG_FLOOR,
  V4_GATE_SINGLE_TERM_LONG_LEN,
  assertValidApplicabilitySettings,
  bundledContentHash,
  bundledStaleness,
  canHostRebuild,
  canonicalPluginSkillId,
  createDisabledClaudePluginChecker,
  dirFingerprintSlice,
  displayPluginSkillId,
  estimateTokens,
  evaluateLessonBoundary,
  expandStockSkillIds,
  findLiveDocInCatalog,
  hostVersionStale,
  isShadowedByLivePluginSibling,
  listCatalogs,
  loadRevocationStore,
  pickSkills,
  pickerVersionMatches,
  readReceipt,
  readResolverSettings,
  renderActiveTaskContextBlock,
  renderBlock,
  renderBlockGroups,
  renderMandatoryChecksBlock,
  renderOptInSetHintBlock,
  resolveEffectiveCatalogsWithVault,
  routerTimeoutMs,
  suggestionLine,
  validateSessionTokenBudget
} from "./chunk-KONJKHS3.js";
import {
  ACTIVE_TASK_MAX_TURNS,
  ACTIVE_TASK_TTL_MS,
  APPLICABILITY_SIDECAR_FILE,
  MANDATORY_CHECK_RESURFACE_CAP,
  RESOLVER_LOG,
  appendDailyLogSync,
  classifyStandaloneAbstention,
  classifyTaskLifecycleIntent,
  evaluateCatalogDomainAndCommerceVeto,
  evaluateSkillApplicability,
  extractSkillGuardrails,
  extractTopicHashes,
  extractTurnConstraints,
  formatFailureModeReason,
  hasNonActionFraming,
  hasTopicHashOverlap,
  isAnaphoricContinuationAttempt,
  isConstraintViolatingImperative,
  isContextualAnaphoricFollowUp,
  isStatusFollowUpQuestion,
  isTransientInterruption,
  manifestLabelForCheck,
  matchOptInSetDescriptor,
  openAndVerifyApplicabilitySidecar,
  stripContrastiveNonActionClauses,
  stripInlineWorkspacePaths,
  wantsSkipChecks
} from "./chunk-SH3GBKPY.js";
import {
  assertCatalogName,
  catalogFile,
  effectivePathRouted,
  logsDir
} from "./chunk-RMTLTUJJ.js";
import {
  ResolverError,
  formatCliPrefix,
  shellQuote
} from "./chunk-OK4363PQ.js";
import {
  ensureDir,
  readBounded,
  writeFileAtomic
} from "./chunk-DJ35NZBS.js";

// dist/resolver/rank.js
var CORE_B_SCALE = [1, 0.75, 0.85];
var PHRASE_COV_POW_MIN = 0.35;
var PHRASE_COV_POW_MAX = 1.5;
var PHRASE_COV_RAMP_START = 2;
var HUB_PHRASE_BASE = 16;
var HUB_PHRASE_FULL = 64;
var HUB_PHRASE_SPAN = Math.log(HUB_PHRASE_FULL / HUB_PHRASE_BASE);
var PHRASE_COV_RAMP_SPAN = Math.log(HUB_PHRASE_BASE / PHRASE_COV_RAMP_START);
var HUB_PHRASE_LAM1 = 1;
var HUB_PHRASE_LAM2 = 0.5;
var REF_CHILD_BASE = 4;
var REF_CHILD_FULL = 8;
var REF_CHILD_SPAN = Math.log(REF_CHILD_FULL / REF_CHILD_BASE);
var REF_CHILD_LAM1 = 1;
var REF_CHILD_LAM2 = 0.6;
var QUERY_FOCUS_BASE1 = 3;
var QUERY_FOCUS_POW1 = 1;
var QUERY_FOCUS_BASE2 = 4;
var QUERY_FOCUS_POW2 = 1.2;
var ACKS = /* @__PURE__ */ new Set([
  "ok",
  "okay",
  "k",
  "kk",
  "okie",
  "okey",
  "oki",
  "thanks",
  "thank you",
  "thx",
  "thnx",
  "thanx",
  "tnx",
  "tks",
  "tx",
  "ty",
  "tysm",
  "tyvm",
  "yes",
  "yep",
  "yeah",
  "yup",
  "ya",
  "yea",
  "no",
  "nope",
  "nah",
  "naw",
  "sure",
  "great",
  "cool",
  "nice",
  "sweet",
  "fine",
  "good",
  "got it",
  "gotcha",
  "sounds good",
  "sounds great",
  "sounds fair",
  "looks good",
  "looks great",
  "makes sense",
  "fair enough",
  "all good",
  "all set",
  "lgtm",
  "perfect",
  "done",
  "awesome",
  "ok thanks",
  "okay thanks",
  "ok got it",
  "got it thanks",
  "thanks a lot",
  "thanks so much",
  "thanks a ton",
  "thank you so much",
  "thank you very much",
  "appreciate it",
  "much appreciated",
  "np",
  "no problem",
  "no prob",
  "no worries",
  "my bad",
  "lol",
  "lmao",
  "lmfao",
  "haha",
  "hahaha",
  "hahahaha",
  "hehe",
  "heh",
  "rofl",
  "wow",
  "woah",
  "whoa",
  "oof",
  "yikes",
  "meh",
  "hmm",
  "hm",
  "mhm",
  "oh",
  "ah",
  "ahh",
  "ohh",
  "bet",
  "true",
  "fair",
  "agreed",
  "same",
  "indeed",
  "totally",
  "definitely",
  "absolutely",
  "exactly",
  "for sure",
  "of course",
  "ofc",
  "noted",
  "roger",
  "roger that",
  "copy that",
  "understood",
  "ack",
  "acknowledged",
  "alright",
  "aight",
  "right on",
  "good call",
  "good stuff",
  "nice one",
  "love it",
  "love that",
  "works for me",
  "that works",
  "fine by me",
  "will do",
  "i see",
  "uh huh",
  "not bad",
  "sorry",
  "cheers",
  "gg",
  "nvm",
  "never mind",
  "nevermind",
  "brb",
  "gtg",
  "ttyl",
  "bye",
  "goodbye",
  "cya",
  "see ya",
  "see you",
  "see you later",
  "take care",
  "gn",
  "good night",
  "hi",
  "hey",
  "hello",
  "hiya",
  "howdy",
  "yo",
  "sup",
  "hi there",
  "hey there",
  "hello there",
  "yw",
  "youre welcome",
  "you are welcome",
  "im good",
  "i am good",
  "were good",
  "we are good",
  "we good",
  "thats great",
  "thats cool",
  "thats nice",
  "thats awesome",
  "thats fair",
  "thats true",
  "thats fine",
  "its fine",
  "its good",
  "its cool",
  "its ok",
  "its okay",
  "merci",
  "merci beaucoup",
  "oui",
  "gracias",
  "s\xED",
  "si",
  "vale",
  "danke",
  "danke sch\xF6n",
  "ja",
  "obrigado",
  "obrigada",
  "grazie",
  "\u597D\u7684",
  "\u597D",
  "\u8C22\u8C22",
  "\u55EF",
  "\u884C",
  "\u3042\u308A\u304C\u3068\u3046",
  "\u3042\u308A\u304C\u3068\u3046\u3054\u3056\u3044\u307E\u3059",
  "\u306F\u3044",
  "\u4E86\u89E3",
  "\uB124",
  "\uAC10\uC0AC\uD569\uB2C8\uB2E4",
  "\uACE0\uB9C8\uC6CC",
  "\uC88B\uC544\uC694",
  "\u0441\u043F\u0430\u0441\u0438\u0431\u043E",
  "\u0434\u0430",
  "\u043E\u043A",
  "\u0445\u043E\u0440\u043E\u0448\u043E"
]);
var ELONGATED_ACK_RE = /^(?:(?:ha){2,}h?|(?:he){2,}h?|lo+l+|lm+a+o+|o+k+a*y*|ye+s+|ye+a+h*|ye+p+|no+p*e*|ni+c+e+|hm+|ah+|oh+|mh+m+|wo+w+|yo+|he+y+|hi+)$/;
var ACK_MAX_CHARS = 80;
var ACK_MAX_TOKENS = 5;
var ACK_MAX_UNITS = 3;
var isAckUnit = (u) => ACKS.has(u) || ELONGATED_ACK_RE.test(u);
function isAcknowledgement(message) {
  const raw = message.normalize("NFKC").toLowerCase().trim();
  if (!raw || raw.length > ACK_MAX_CHARS)
    return false;
  if (/^[/\$@]/.test(raw) || /(?:^|[^\p{L}\p{N}_])[$@][\p{L}\p{N}_-]/u.test(raw) || /[?？]/.test(raw))
    return false;
  if (extractSelectorCandidates(raw).some((c) => /[\p{L}\p{N}]/u.test(c)))
    return false;
  const words = raw.replace(/(?<=[\p{L}\p{N}])['’](?=[\p{L}\p{N}])/gu, "").replace(/[^\p{L}\p{N}\s]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!words)
    return new RegExp("\\p{Extended_Pictographic}", "u").test(raw);
  if (isAckUnit(words))
    return true;
  const tokens = words.split(" ");
  if (tokens.length > ACK_MAX_TOKENS)
    return false;
  const canSegment = (start, unitsLeft) => {
    if (start === tokens.length)
      return true;
    if (unitsLeft === 0)
      return false;
    for (let end = Math.min(tokens.length, start + 4); end > start; end--) {
      if (isAckUnit(tokens.slice(start, end).join(" ")) && canSegment(end, unitsLeft - 1))
        return true;
    }
    return false;
  };
  return canSegment(0, ACK_MAX_UNITS);
}
function mentionsSkillNormalized(text, id, name, ns) {
  const isWordCp = (cp) => cp !== void 0 && /[\p{L}\p{N}_-]/u.test(String.fromCodePoint(cp));
  const isAlphaNumCp = (cp) => cp !== void 0 && /[\p{L}\p{N}]/u.test(String.fromCodePoint(cp));
  const isDelim = (c) => c !== void 0 && (c === ":" || c === "'" || c === '"' || c === "`" || /\s/.test(c));
  const prevCpLen = (end) => end >= 2 && text.charCodeAt(end - 1) >= 56320 && text.charCodeAt(end - 1) <= 57343 && text.charCodeAt(end - 2) >= 55296 && text.charCodeAt(end - 2) <= 56319 ? 2 : 1;
  const cpBefore = (idx) => idx > 0 ? text.codePointAt(idx - prevCpLen(idx)) : void 0;
  const cpAt = (idx) => idx < text.length ? text.codePointAt(idx) : void 0;
  const isLeadingSlash = (idx) => {
    if (text[idx - 1] !== "/")
      return false;
    if (idx >= 2 && (text[idx - 2] === "." || text[idx - 2] === "/"))
      return false;
    for (let i = idx - 2; i >= 0; i--)
      if (!/[\s,;—–.!?:\-]/.test(text[i]))
        return false;
    return true;
  };
  const adjacentPreWord = (at) => {
    let end = at;
    while (end > 0 && isDelim(text[end - 1]))
      end--;
    let start = end;
    while (start > 0) {
      const len = prevCpLen(start);
      if (!isAlphaNumCp(text.codePointAt(start - len)))
        break;
      start -= len;
    }
    return start < end ? text.slice(start, end) : "";
  };
  const adjacentPostWord = (from) => {
    let start = from;
    while (start < text.length && isDelim(text[start]))
      start++;
    let end = start;
    while (end < text.length) {
      const cp = text.codePointAt(end);
      if (!isAlphaNumCp(cp))
        break;
      end += cp > 65535 ? 2 : 1;
    }
    return end > start ? text.slice(start, end) : "";
  };
  const trimmedUse = trimStandaloneUse(text);
  const standaloneUseMatch = /^(?:please\s+)?use\s+([^\s]+)$/.exec(trimmedUse);
  const standaloneUseTarget = standaloneUseMatch ? standaloneUseMatch[1] : null;
  const forms = /* @__PURE__ */ new Set([id.normalize("NFKC").toLowerCase(), name.normalize("NFKC").toLowerCase()]);
  if (ns && id.includes("@"))
    forms.add(`${ns}:${name}`.normalize("NFKC").toLowerCase());
  for (const form of forms) {
    if (form.length < 2)
      continue;
    if (standaloneUseTarget !== null && standaloneUseTarget === form)
      return true;
    const compound = /[-_:]/.test(form);
    for (let at = text.indexOf(form); at >= 0; at = text.indexOf(form, at + 1)) {
      const before = text[at - 1];
      const after = text[at + form.length];
      if (isWordCp(cpBefore(at)) || isWordCp(cpAt(at + form.length)))
        continue;
      if ((before === "." || before === ":" || before === "@") && isWordCp(cpBefore(at - 1)) || (after === "." || after === ":" || after === "@") && isWordCp(cpAt(at + form.length + 1)))
        continue;
      if (compound || before === "$" || before === "@" || isLeadingSlash(at) && after !== "/" && after !== "\\")
        return true;
      const pre = adjacentPreWord(at);
      if (pre === "skill" || pre === "skills")
        return true;
      const post = adjacentPostWord(at + form.length);
      if (post === "skill" || post === "skills")
        return true;
    }
  }
  return false;
}
function trimStandaloneUse(text) {
  let s = text.replace(/^[\s,;—–.!?:\-]+/, "").trimEnd();
  if (s.length > 0) {
    const last = s.charCodeAt(s.length - 1);
    if (last === 46 || last === 33 || last === 63) {
      s = s.slice(0, -1).trimEnd();
    }
  }
  return s;
}
var MAX_SELECTOR_CANDIDATES = 64;
var isAdjGap = (gap) => gap.length > 0 && /^[\s:'"`]+$/.test(gap);
function extractSelectorCandidates(text) {
  const sigil = [];
  const sigilSeen = /* @__PURE__ */ new Set();
  const adj = [];
  const adjSeen = /* @__PURE__ */ new Set();
  const compound = [];
  const compoundSeen = /* @__PURE__ */ new Set();
  const clean = (raw) => {
    if (!raw)
      return { tok: "", trimmed: 0 };
    let end = raw.length;
    while (end > 0 && (raw[end - 1] === ":" || raw[end - 1] === "."))
      end--;
    return { tok: end === raw.length ? raw : raw.slice(0, end), trimmed: raw.length - end };
  };
  const push = (list, seen, tok) => {
    if (tok.length < 2 || seen.has(tok) || list.length >= MAX_SELECTOR_CANDIDATES)
      return;
    seen.add(tok);
    list.push(tok);
  };
  const lead = /^(?:[\s,;—–.!?:\-]*(?![\s,;—–.!?:\-])(?<!\.))\/([\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)(?![\p{L}\p{N}_:@.\/\\-])/u.exec(text);
  if (lead)
    push(sigil, sigilSeen, clean(lead[1]).tok);
  const trimmedUse = trimStandaloneUse(text);
  const standaloneUse = /^(?:please\s+)?use\s+([\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)$/u.exec(trimmedUse);
  if (standaloneUse)
    push(adj, adjSeen, clean(standaloneUse[1]).tok);
  let prev = "";
  let prevEnd = -1;
  let prevWasSkill = false;
  for (const m of text.matchAll(/[\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*/gu)) {
    const { tok, trimmed } = clean(m[0]);
    if (!tok)
      continue;
    const start = m.index;
    const end = start + m[0].length - trimmed;
    const before = start > 0 ? text[start - 1] : void 0;
    const beforeBefore = start > 1 ? text[start - 2] : void 0;
    if (before === "$" || before === "@" && !(beforeBefore && /[\p{L}\p{N}_-]/u.test(beforeBefore))) {
      push(sigil, sigilSeen, tok);
    }
    if (/[-_:]/.test(tok))
      push(compound, compoundSeen, tok);
    if (prevEnd >= 0 && isAdjGap(text.slice(prevEnd, start))) {
      if (prevWasSkill)
        push(adj, adjSeen, tok);
      if (/^skills?(?:$|[-_:])/.test(tok) && prev)
        push(adj, adjSeen, prev);
    }
    prev = tok;
    prevEnd = end;
    const tail = tok.length > 7 ? tok.slice(-7) : tok;
    prevWasSkill = /(?:^|[-_:])skills?$/.test(tail);
  }
  const out = [];
  const outSeen = /* @__PURE__ */ new Set();
  for (const list of [sigil, adj, compound]) {
    for (const tok of list) {
      if (out.length >= MAX_SELECTOR_CANDIDATES)
        return out;
      if (!outSeen.has(tok)) {
        outSeen.add(tok);
        out.push(tok);
      }
    }
  }
  return out;
}
var maxIdf = (n) => Math.log(1 + (n - 0.5) / 1.5);
var byName = (ix) => (a, b) => {
  const ma = ix.meta(a.doc);
  const mb = ix.meta(b.doc);
  return ma.name < mb.name ? -1 : ma.name > mb.name ? 1 : ma.id < mb.id ? -1 : ma.id > mb.id ? 1 : 0;
};
function collectQueryHits(ix, message, check, corpus, precomputed) {
  const p = ix.header.ranker.params;
  const wCore = [p.w.name, p.w.description, p.w.body];
  const bCore = [p.b * CORE_B_SCALE[0], p.b * CORE_B_SCALE[1], p.b * CORE_B_SCALE[2]];
  const avgCore = corpus?.avg ?? ix.avg;
  const { terms: qAll, intentText } = precomputed ?? queryTermsWithIntent(message);
  let nDirect = 0;
  for (const q of qAll)
    if (q.direct)
      nDirect++;
  const totalN = corpus ? corpus.totalN : ix.n;
  const qIx = [];
  const expandedSources = [];
  const termToQi = /* @__PURE__ */ new Map();
  let idfSum = 0;
  for (const q of qAll) {
    const ti = ix.termIndex(q.term);
    if (ti < 0)
      continue;
    const localDf = ix.df(ti);
    const localIdf = Math.log(1 + (ix.n - localDf + 0.5) / (localDf + 0.5));
    const globalDf = corpus ? corpus.dfOf(q.term) : localDf;
    const idf = Math.log(1 + (totalN - globalDf + 0.5) / (globalDf + 0.5));
    idfSum += q.weight * idf;
    termToQi.set(q.term, qIx.length);
    qIx.push({ term: q.term, weight: q.weight, direct: q.direct, ti, idf, localIdf });
    expandedSources.push(q.expandedFrom);
  }
  const nq = qIx.length;
  const expChildren = Array.from({ length: nq }, () => []);
  const nameHits = /* @__PURE__ */ new Set();
  const touchedDocs = /* @__PURE__ */ new Set();
  const docCore = /* @__PURE__ */ new Map();
  const docPhrases = /* @__PURE__ */ new Map();
  const docRefs = /* @__PURE__ */ new Map();
  if (nq === 0 || idfSum <= 0) {
    return { qIx, expChildren, nDirect, intentText, idfSum: 0, nameHits, touchedDocs, docCore, docPhrases, docRefs };
  }
  for (let i = 0; i < nq; i++) {
    const from = expandedSources[i];
    if (!qIx[i].direct && from?.length) {
      const ps = [];
      for (const parent of from) {
        const pi = termToQi.get(parent);
        if (pi !== void 0) {
          ps.push(pi);
          expChildren[pi].push(i);
        }
      }
      if (ps.length > 0)
        qIx[i].parents = ps;
    }
  }
  const phraseHits = /* @__PURE__ */ new Map();
  const refHits = /* @__PURE__ */ new Map();
  for (let qi = 0; qi < nq; qi++) {
    const q = qIx[qi];
    const { docs, tfs } = ix._postingsView(q.ti);
    for (let k = 0; k < docs.length; k++) {
      if ((k & 4095) === 4095)
        check();
      const doc = docs[k];
      let t = 0;
      let nameT = 0;
      let mask = 0;
      for (let f = 0; f < 3; f++) {
        const tf = tfs[k * 3 + f];
        if (!tf)
          continue;
        const ratio = ix.lens[doc * 3 + f] / avgCore[f];
        const dampRatio = ratio > 1 ? 1 + Math.log(ratio) : ratio;
        const part = wCore[f] * tf / (1 - bCore[f] + bCore[f] * dampRatio);
        t += part;
        if (f === 0)
          nameT = part;
        mask |= 1 << f;
      }
      if (t > 0) {
        let arr = docCore.get(doc);
        if (!arr) {
          arr = [];
          docCore.set(doc, arr);
          touchedDocs.add(doc);
        }
        arr.push({ qi, t, nameT, mask });
        if (nameT > 0 && q.direct)
          nameHits.add(doc);
      }
    }
    const pIds = ix._phrasePostingsView(q.ti);
    for (let k = 0; k < pIds.length; k++) {
      if ((k & 4095) === 4095)
        check();
      const u = pIds[k];
      let arr = phraseHits.get(u);
      if (!arr) {
        arr = [];
        phraseHits.set(u, arr);
        touchedDocs.add(ix.phraseDoc[u]);
      }
      arr.push(qi);
    }
    const { refs, tfs: rtfs } = ix._refPostingsView(q.ti);
    for (let k = 0; k < refs.length; k++) {
      if ((k & 4095) === 4095)
        check();
      const c = refs[k];
      const tfD = rtfs[k * 2];
      const tfB = rtfs[k * 2 + 1];
      if (!tfD && !tfB)
        continue;
      let arr = refHits.get(c);
      if (!arr) {
        arr = [];
        refHits.set(c, arr);
        touchedDocs.add(ix.refDoc[c]);
      }
      arr.push({ qi, tfD, tfB });
    }
    check();
  }
  for (const [u, qis] of phraseHits) {
    const d = ix.phraseDoc[u];
    let arr = docPhrases.get(d);
    if (!arr) {
      arr = [];
      docPhrases.set(d, arr);
    }
    arr.push({ u, qis });
  }
  for (const [c, entries] of refHits) {
    const d = ix.refDoc[c];
    let arr = docRefs.get(d);
    if (!arr) {
      arr = [];
      docRefs.set(d, arr);
    }
    arr.push({ c, entries });
  }
  return { qIx, expChildren, nDirect, intentText, idfSum, nameHits, touchedDocs, docCore, docPhrases, docRefs };
}
function buildMatchedFields(qIx, coreEntries, win) {
  if (!win)
    return { fields: {}, strong: false };
  const present = /* @__PURE__ */ new Set();
  const phSet = win.mode === "hub_phrase" ? new Set(win.trigQis.length ? win.trigQis : win.routeQis) : null;
  if (coreEntries) {
    for (const e of coreEntries) {
      if (e.nameT > 0 || win.useCore || phSet && phSet.has(e.qi))
        present.add(e.qi);
    }
  }
  for (const qi of win.trigQis)
    present.add(qi);
  for (const qi of win.routeQis)
    present.add(qi);
  for (const qi of win.rdQis)
    present.add(qi);
  for (const qi of win.rbQis)
    present.add(qi);
  const isActive = (qi) => {
    if (!present.has(qi))
      return false;
    const ps = qIx[qi].parents;
    return !ps || !ps.some((pi) => present.has(pi));
  };
  const fields = {};
  const addTerm = (f, qi) => {
    if (!isActive(qi))
      return;
    const arr = fields[f] ??= [];
    const term = qIx[qi].term;
    if (!arr.includes(term))
      arr.push(term);
  };
  if (coreEntries) {
    for (const e of coreEntries) {
      if (e.mask & 1)
        addTerm("name", e.qi);
      if (win.mode === "hub_phrase") {
        if (phSet.has(e.qi)) {
          if (e.mask & 2)
            addTerm("description", e.qi);
          if (e.mask & 4)
            addTerm("body", e.qi);
        }
      } else if (win.useCore) {
        if (e.mask & 2)
          addTerm("description", e.qi);
        if (e.mask & 4)
          addTerm("body", e.qi);
      }
    }
  }
  for (const qi of win.rdQis)
    addTerm("description", qi);
  for (const qi of win.rbQis)
    addTerm("body", qi);
  for (const qi of win.trigQis)
    addTerm("triggers", qi);
  for (const qi of win.routeQis)
    addTerm("routing", qi);
  return { fields, strong: Boolean(fields.name || fields.triggers || fields.routing) };
}
function createSparseScorer(ix, qIx, expChildren, nDirect, globalPhraseIdf = null) {
  const p = ix.header.ranker.params;
  const nq = qIx.length;
  const coreVal = new Float64Array(nq);
  const coreContrib = new Float64Array(nq);
  const coreGen = new Uint32Array(nq);
  const workVal = new Float64Array(nq);
  const workGen = new Uint32Array(nq);
  const affGen = new Uint32Array(nq);
  const dedupeGen = new Uint32Array(nq);
  let curCoreGen = 0;
  let curWorkGen = 0;
  let curAffGen = 0;
  let curDedupeGen = 0;
  const bump = (buf, g) => {
    if (g >= 4294967294) {
      buf.fill(0);
      return 1;
    }
    return g + 1;
  };
  const activeQis = [];
  const affectedQis = [];
  return {
    beginDoc(coreEntries) {
      const nameEntries = [];
      curCoreGen = bump(coreGen, curCoreGen);
      let coreBase = 0;
      if (coreEntries) {
        for (const e of coreEntries) {
          coreGen[e.qi] = curCoreGen;
          coreVal[e.qi] = e.t;
          if (e.nameT > 0)
            nameEntries.push(e);
        }
        for (const e of coreEntries) {
          const q = qIx[e.qi];
          if (q.parents && q.parents.some((pi) => coreGen[pi] === curCoreGen)) {
            coreContrib[e.qi] = 0;
          } else {
            const c = q.weight * q.idf * e.t / (p.k1 + e.t);
            coreContrib[e.qi] = c;
            coreBase += c;
          }
        }
      }
      return { coreBase, nameEntries };
    },
    coreValueOf(qi) {
      return coreGen[qi] === curCoreGen ? coreVal[qi] : 0;
    },
    beginDedupe() {
      curDedupeGen = bump(dedupeGen, curDedupeGen);
    },
    isDedupeShadowed(qi) {
      const ps = qIx[qi].parents;
      return ps !== void 0 && ps.some((pi) => dedupeGen[pi] === curDedupeGen);
    },
    markDedupe(qi) {
      dedupeGen[qi] = curDedupeGen;
    },
    evalPhrase(u, rawQis, M, isHub) {
      curDedupeGen = bump(dedupeGen, curDedupeGen);
      const qis = [];
      for (const qi of rawQis) {
        const ps = qIx[qi].parents;
        if (ps && ps.some((pi) => dedupeGen[pi] === curDedupeGen))
          continue;
        dedupeGen[qi] = curDedupeGen;
        qis.push(qi);
      }
      if (qis.length === 0)
        return { psi: 0, qis };
      let hitIdf = 0;
      let directHits = 0;
      for (const qi of qis) {
        const q = qIx[qi];
        hitIdf += q.weight * (globalPhraseIdf ? q.idf : q.localIdf);
        if (q.direct)
          directHits++;
      }
      let psi = 1;
      if (isHub || nDirect > 2 || directHits === 0) {
        const totalIdf = globalPhraseIdf ? globalPhraseIdf[u] : ix.phraseIdf[u];
        const cov = totalIdf > 0 ? Math.min(1, hitIdf / totalIdf) : 0;
        const covPow = M <= PHRASE_COV_RAMP_START ? PHRASE_COV_POW_MIN : Math.min(PHRASE_COV_POW_MAX, PHRASE_COV_POW_MIN + (PHRASE_COV_POW_MAX - PHRASE_COV_POW_MIN) * Math.log(M / PHRASE_COV_RAMP_START) / PHRASE_COV_RAMP_SPAN);
        psi = Math.pow(cov, covPow);
      }
      if (M > HUB_PHRASE_BASE) {
        const logExcess = Math.log(M / HUB_PHRASE_BASE);
        const hubAlpha = Math.min(1, logExcess / HUB_PHRASE_SPAN);
        const m = qis.length;
        if (m === 1 || directHits === 0) {
          psi *= 1 / (1 + HUB_PHRASE_LAM1 * logExcess);
          if (nDirect > QUERY_FOCUS_BASE1)
            psi *= Math.pow(QUERY_FOCUS_BASE1 / nDirect, QUERY_FOCUS_POW1 * hubAlpha);
        } else if (m === 2) {
          psi *= 1 / (1 + HUB_PHRASE_LAM2 * logExcess);
          if (nDirect > QUERY_FOCUS_BASE2)
            psi *= Math.pow(QUERY_FOCUS_BASE2 / nDirect, QUERY_FOCUS_POW2 * hubAlpha);
        }
      }
      return { psi, qis };
    },
    scoreStandalone(nameEntries, extra1, extra2) {
      curWorkGen = bump(workGen, curWorkGen);
      activeQis.length = 0;
      const add = (qi, t) => {
        if (t <= 0)
          return;
        if (workGen[qi] !== curWorkGen) {
          workGen[qi] = curWorkGen;
          workVal[qi] = t;
          activeQis.push(qi);
        } else {
          workVal[qi] = workVal[qi] + t;
        }
      };
      for (const e of nameEntries)
        add(e.qi, e.nameT);
      for (const e of extra1)
        add(e.qi, e.t);
      if (extra2)
        for (const e of extra2)
          add(e.qi, e.t);
      let s = 0;
      for (let i = 0; i < activeQis.length; i++) {
        const qi = activeQis[i];
        const q = qIx[qi];
        if (q.parents && q.parents.some((pi) => workGen[pi] === curWorkGen))
          continue;
        const t = workVal[qi];
        s += q.weight * q.idf * t / (p.k1 + t);
      }
      return s;
    },
    scoreOnCore(coreBase, extra1, extra2) {
      curWorkGen = bump(workGen, curWorkGen);
      curAffGen = bump(affGen, curAffGen);
      affectedQis.length = 0;
      const touch = (qi) => {
        if (affGen[qi] !== curAffGen) {
          affGen[qi] = curAffGen;
          affectedQis.push(qi);
        }
      };
      const add = (qi, t) => {
        if (t <= 0)
          return;
        if (workGen[qi] !== curWorkGen) {
          workGen[qi] = curWorkGen;
          workVal[qi] = t;
          touch(qi);
          for (const ci of expChildren[qi])
            if (coreGen[ci] === curCoreGen)
              touch(ci);
        } else {
          workVal[qi] = workVal[qi] + t;
        }
      };
      for (const e of extra1)
        add(e.qi, e.t);
      if (extra2)
        for (const e of extra2)
          add(e.qi, e.t);
      let delta = 0;
      for (let i = 0; i < affectedQis.length; i++) {
        const qi = affectedQis[i];
        const q = qIx[qi];
        const hasCore = coreGen[qi] === curCoreGen;
        const oldC = hasCore ? coreContrib[qi] : 0;
        const shadowed = q.parents !== void 0 && q.parents.some((pi) => coreGen[pi] === curCoreGen || workGen[pi] === curWorkGen);
        if (shadowed) {
          delta -= oldC;
        } else {
          const newT = (hasCore ? coreVal[qi] : 0) + (workGen[qi] === curWorkGen ? workVal[qi] : 0);
          const newC = newT > 0 ? q.weight * q.idf * newT / (p.k1 + newT) : 0;
          delta += newC - oldC;
        }
      }
      return coreBase + delta;
    }
  };
}
var ngramQTf = new Uint16Array(NGRAM_BUCKETS);
var ngramQGen = new Uint32Array(NGRAM_BUCKETS);
var ngramQTouched = new Uint32Array(NGRAM_BUCKETS);
var ngramCurQGen = 0;
var ngramDocDot = new Float64Array(0);
var ngramDocGen = new Uint32Array(0);
var ngramDocTouched = new Uint32Array(0);
var ngramCurDocGen = 0;
function ensureNgramDocScratch(n) {
  if (ngramDocDot.length >= n)
    return;
  let cap = Math.max(64, ngramDocDot.length);
  while (cap < n)
    cap *= 2;
  ngramDocDot = new Float64Array(cap);
  ngramDocGen = new Uint32Array(cap);
  ngramDocTouched = new Uint32Array(cap);
  ngramCurDocGen = 0;
}
var fastCoreGen = new Uint32Array(0);
var fastCoreScore = new Float64Array(0);
var fastCoreDirectMask = new Uint32Array(0);
var fastCoreTouched = new Uint32Array(0);
var fastCoreCurGen = 0;
function ensureFastCoreScratch(n) {
  if (fastCoreGen.length >= n)
    return;
  let cap = Math.max(256, fastCoreGen.length);
  while (cap < n)
    cap *= 2;
  fastCoreGen = new Uint32Array(cap);
  fastCoreScore = new Float64Array(cap);
  fastCoreDirectMask = new Uint32Array(cap);
  fastCoreTouched = new Uint32Array(cap);
  fastCoreCurGen = 0;
}
function binarySearchDoc(docs, target) {
  let lo = 0;
  let hi = docs.length - 1;
  while (lo <= hi) {
    const mid = lo + hi >>> 1;
    const v = docs[mid];
    if (v === target)
      return mid;
    if (v < target)
      lo = mid + 1;
    else
      hi = mid - 1;
  }
  return -1;
}
function scoreNgrams(ix, message, check, corpus) {
  if (!ix.hasNgrams || ix.n === 0)
    return null;
  if (ngramCurQGen >= 4294967294) {
    ngramQGen.fill(0);
    ngramCurQGen = 1;
  } else
    ngramCurQGen++;
  const qg = ngramCurQGen;
  let qCount = 0;
  emitNgramBuckets(message, (b) => {
    if (ngramQGen[b] !== qg) {
      ngramQGen[b] = qg;
      ngramQTf[b] = 1;
      ngramQTouched[qCount++] = b;
    } else if (ngramQTf[b] < 65535) {
      ngramQTf[b] = ngramQTf[b] + 1;
    }
  });
  if (qCount === 0)
    return null;
  ensureNgramDocScratch(ix.n);
  if (ngramCurDocGen >= 4294967294) {
    ngramDocGen.fill(0);
    ngramCurDocGen = 1;
  } else
    ngramCurDocGen++;
  const dg = ngramCurDocGen;
  let dCount = 0;
  let steps = 0;
  let qSumSq = 0;
  const globalBIdf = corpus?.globalNgramBucketIdf;
  const bIdf = globalBIdf ?? ix._ngramBucketIdf;
  const docMem = ix._ngramDocMem;
  const tfMem = ix._ngramTfMem;
  const off = ix._ngramOff;
  for (let i = 0; i < qCount; i++) {
    const b = ngramQTouched[i];
    const a = off[b];
    const end = off[b + 1];
    const bdf = end - a;
    const idf = bIdf[b];
    const idfSq = idf * idf;
    const qtf = ngramQTf[b];
    qSumSq += qtf * idfSq;
    if (bdf <= 0)
      continue;
    let atten = 1;
    if (!globalBIdf) {
      const ngramTotalN = corpus?.ngramTotalN ?? corpus?.totalN ?? ix.n;
      if (corpus?.ngramDfOf && ngramTotalN > ix.n && idf > 0) {
        const gIdf = ngramBucketIdf(corpus.ngramDfOf(b), ngramTotalN);
        if (gIdf < idf)
          atten = gIdf / idf;
      }
    }
    const wq = Math.sqrt(qtf) * idfSq * atten;
    if (docMem !== null && tfMem !== null) {
      ix._validateNgramBucketMem(b, a, end);
      for (let k = a; k < end; k++) {
        if ((++steps & 4095) === 0)
          check();
        const d = docMem[k];
        const prod = wq * Math.sqrt(tfMem[k]);
        if (ngramDocGen[d] !== dg) {
          ngramDocGen[d] = dg;
          ngramDocDot[d] = prod;
          ngramDocTouched[dCount++] = d;
        } else {
          ngramDocDot[d] = ngramDocDot[d] + prod;
        }
      }
    } else {
      const { docs, tfs } = ix._ngramPostingsView(b);
      for (let k = 0; k < docs.length; k++) {
        if ((++steps & 4095) === 0)
          check();
        const d = docs[k];
        const prod = wq * Math.sqrt(tfs[k]);
        if (ngramDocGen[d] !== dg) {
          ngramDocGen[d] = dg;
          ngramDocDot[d] = prod;
          ngramDocTouched[dCount++] = d;
        } else {
          ngramDocDot[d] = ngramDocDot[d] + prod;
        }
      }
    }
  }
  const qNorm = Math.sqrt(qSumSq);
  if (qNorm <= 0 || dCount === 0)
    return null;
  const boostedDocs = [];
  const dNorms = corpus?.globalNgramNormFor?.(ix) ?? ix.ngramNorm;
  const invQNorm = 1 / qNorm;
  if (ix.n <= 512) {
    const sims = new Float32Array(ix.n);
    for (let i = 0; i < dCount; i++) {
      const d = ngramDocTouched[i];
      const dn = dNorms[d];
      if (dn <= 0)
        continue;
      const sim = Math.fround(ngramDocDot[d] * invQNorm / dn);
      if (sim > 0) {
        sims[d] = sim;
        if (sim > NGRAM_FLOOR)
          boostedDocs.push(d);
      }
    }
    return { simOf: (d) => d >= 0 && d < sims.length ? sims[d] : 0, boostedDocs };
  }
  const simMap = /* @__PURE__ */ new Map();
  for (let i = 0; i < dCount; i++) {
    const d = ngramDocTouched[i];
    const dn = dNorms[d];
    if (dn <= 0)
      continue;
    const sim = Math.fround(ngramDocDot[d] * invQNorm / dn);
    if (sim > 0) {
      simMap.set(d, sim);
      if (sim > NGRAM_FLOOR)
        boostedDocs.push(d);
    }
  }
  return { simOf: (d) => simMap.get(d) ?? 0, boostedDocs };
}
function hubNgramBonus(sim, phraseCount) {
  if (!(sim > NGRAM_FLOOR))
    return 0;
  const raw = NGRAM_BETA * (sim - NGRAM_FLOOR);
  if (phraseCount <= HUB_PHRASE_BASE)
    return raw;
  return raw / (1 + HUB_PHRASE_LAM1 * Math.log(phraseCount / HUB_PHRASE_BASE));
}
function rankIndexLargeFast(ix, message, check, corpus, precomputed) {
  const { terms: qAll, intentText } = precomputed ?? queryTermsWithIntent(message);
  let nDirect = 0;
  for (const q of qAll)
    if (q.direct)
      nDirect++;
  if (nDirect > 30)
    return null;
  const p = ix.header.ranker.params;
  const w0 = p.w.name, w1 = p.w.description, w2 = p.w.body;
  const b0 = p.b * CORE_B_SCALE[0], b1 = p.b * CORE_B_SCALE[1], b2 = p.b * CORE_B_SCALE[2];
  const oneMinusB0 = 1 - b0, oneMinusB1 = 1 - b1, oneMinusB2 = 1 - b2;
  const k1 = p.k1;
  const avgCore = corpus?.avg ?? ix.avg;
  const invAvg0 = 1 / avgCore[0], invAvg1 = 1 / avgCore[1], invAvg2 = 1 / avgCore[2];
  const totalN = corpus ? corpus.totalN : ix.n;
  const denom = totalN > 0 ? maxIdf(totalN) : 0;
  const invDenom = denom > 0 ? 1 / denom : 0;
  const qIx = [];
  const expandedSources = [];
  const termToQi = /* @__PURE__ */ new Map();
  let idfSum = 0;
  for (const q of qAll) {
    const ti = ix.termIndex(q.term);
    if (ti < 0)
      continue;
    const localDf = ix.df(ti);
    const localIdf = Math.log(1 + (ix.n - localDf + 0.5) / (localDf + 0.5));
    const globalDf = corpus ? corpus.dfOf(q.term) : localDf;
    const idf = Math.log(1 + (totalN - globalDf + 0.5) / (globalDf + 0.5));
    idfSum += q.weight * idf;
    termToQi.set(q.term, qIx.length);
    qIx.push({ term: q.term, weight: q.weight, direct: q.direct, ti, idf, localIdf });
    expandedSources.push(q.expandedFrom);
  }
  const nq = qIx.length;
  const ngramRes = ix.hasNgrams ? scoreNgrams(ix, intentText, check, corpus) : null;
  if ((nq === 0 || idfSum <= 0) && (!ngramRes || ngramRes.boostedDocs.length === 0)) {
    return {
      ranked: [],
      idfSum: 0,
      nDirect,
      nameHits: /* @__PURE__ */ new Set(),
      matchedFields: () => ({ fields: {}, strong: false }),
      gateStats: () => ({ directMatches: 0, bodyOnly: false, nameHit: false, nameOrTrigger: false }),
      ngramSimOf: () => 0
    };
  }
  const directBit = new Int8Array(nq).fill(-1);
  const expChildren = Array.from({ length: nq }, () => []);
  let nextBit = 0;
  for (let i = 0; i < nq; i++) {
    if (qIx[i].direct)
      directBit[i] = nextBit++;
  }
  const parentMask = new Uint32Array(nq);
  for (let i = 0; i < nq; i++) {
    const from = expandedSources[i];
    if (!qIx[i].direct && from?.length) {
      const ps = [];
      let mask = 0;
      for (const parent of from) {
        const pi = termToQi.get(parent);
        if (pi !== void 0) {
          ps.push(pi);
          expChildren[pi].push(i);
          if (directBit[pi] >= 0)
            mask |= 1 << directBit[pi];
          else
            return null;
        }
      }
      if (ps.length > 0) {
        qIx[i].parents = ps;
        parentMask[i] = mask;
      }
    }
  }
  ensureFastCoreScratch(ix.n);
  if (fastCoreCurGen >= 4294967294) {
    fastCoreGen.fill(0);
    fastCoreCurGen = 1;
  } else
    fastCoreCurGen++;
  const cg = fastCoreCurGen;
  let touchedCount = 0;
  const nameHits = /* @__PURE__ */ new Set();
  const phraseHits = /* @__PURE__ */ new Map();
  const refHits = /* @__PURE__ */ new Map();
  const specialDocSet = /* @__PURE__ */ new Set();
  const coreEntryCache = /* @__PURE__ */ new Map();
  const lens = ix.lens;
  const postingsCache = qIx.map((q) => ix._postingsView(q.ti));
  if (nq > 0 && idfSum > 0) {
    for (let qi = 0; qi < nq; qi++) {
      const q = qIx[qi];
      const pIds = ix._phrasePostingsView(q.ti);
      for (let k = 0; k < pIds.length; k++) {
        const u = pIds[k];
        let arr = phraseHits.get(u);
        if (!arr) {
          arr = [];
          phraseHits.set(u, arr);
          const d = ix.phraseDoc[u];
          specialDocSet.add(d);
          if (fastCoreGen[d] !== cg) {
            fastCoreGen[d] = cg;
            fastCoreScore[d] = 0;
            fastCoreDirectMask[d] = 0;
            fastCoreTouched[touchedCount++] = d;
          }
        }
        arr.push(qi);
      }
      const { refs, tfs: rtfs } = ix._refPostingsView(q.ti);
      for (let k = 0; k < refs.length; k++) {
        const c = refs[k];
        const tfD = rtfs[k * 2];
        const tfB = rtfs[k * 2 + 1];
        if (!tfD && !tfB)
          continue;
        let arr = refHits.get(c);
        if (!arr) {
          arr = [];
          refHits.set(c, arr);
          const d = ix.refDoc[c];
          specialDocSet.add(d);
          if (fastCoreGen[d] !== cg) {
            fastCoreGen[d] = cg;
            fastCoreScore[d] = 0;
            fastCoreDirectMask[d] = 0;
            fastCoreTouched[touchedCount++] = d;
          }
        }
        arr.push({ qi, tfD, tfB });
      }
    }
  }
  const hasSpecialDocs = specialDocSet.size > 0;
  const accumTerm = (qi, isExpandedPass) => {
    const q = qIx[qi];
    const bit = directBit[qi] >= 0 ? 1 << directBit[qi] : 0;
    const pMask = parentMask[qi];
    const wIdf = q.weight * q.idf;
    const { docs, tfs } = postingsCache[qi];
    for (let k = 0; k < docs.length; k++) {
      if ((k & 8191) === 8191)
        check();
      const doc = docs[k];
      const tfBase = k * 3;
      const tf0 = tfs[tfBase];
      const tf1 = tfs[tfBase + 1];
      const tf2 = tfs[tfBase + 2];
      let t = 0;
      let nameT = 0;
      let mask = 0;
      const lenBase = doc * 3;
      if (tf0) {
        const r = lens[lenBase] * invAvg0;
        nameT = w0 * tf0 / (oneMinusB0 + b0 * (r > 1 ? 1 + Math.log(r) : r));
        t += nameT;
        mask |= 1;
        if (q.direct)
          nameHits.add(doc);
      }
      if (tf1) {
        const r = lens[lenBase + 1] * invAvg1;
        t += w1 * tf1 / (oneMinusB1 + b1 * (r > 1 ? 1 + Math.log(r) : r));
        mask |= 2;
      }
      if (tf2) {
        const r = lens[lenBase + 2] * invAvg2;
        t += w2 * tf2 / (oneMinusB2 + b2 * (r > 1 ? 1 + Math.log(r) : r));
        mask |= 4;
      }
      if (t > 0) {
        if (hasSpecialDocs && specialDocSet.has(doc)) {
          let ce = coreEntryCache.get(doc);
          if (!ce) {
            ce = [];
            coreEntryCache.set(doc, ce);
          }
          ce.push({ qi, t, nameT, mask });
        }
        if (isExpandedPass && fastCoreGen[doc] === cg && (fastCoreDirectMask[doc] & pMask) !== 0)
          continue;
        const contrib = wIdf * t / (k1 + t);
        if (fastCoreGen[doc] !== cg) {
          fastCoreGen[doc] = cg;
          fastCoreScore[doc] = contrib;
          fastCoreDirectMask[doc] = bit;
          fastCoreTouched[touchedCount++] = doc;
        } else {
          fastCoreScore[doc] = fastCoreScore[doc] + contrib;
          if (bit)
            fastCoreDirectMask[doc] = fastCoreDirectMask[doc] | bit;
        }
      }
    }
  };
  if (nq > 0 && idfSum > 0) {
    for (let qi = 0; qi < nq; qi++)
      if (!parentMask[qi])
        accumTerm(qi, false);
    for (let qi = 0; qi < nq; qi++)
      if (parentMask[qi])
        accumTerm(qi, true);
  }
  const getCoreEntriesForDoc = (doc) => {
    if (coreEntryCache.has(doc))
      return coreEntryCache.get(doc);
    if (hasSpecialDocs && specialDocSet.has(doc))
      return void 0;
    const entries = [];
    const lenBase = doc * 3;
    for (let qi = 0; qi < nq; qi++) {
      const { docs, tfs } = postingsCache[qi];
      const pos = binarySearchDoc(docs, doc);
      if (pos < 0)
        continue;
      const tfBase = pos * 3;
      const tf0 = tfs[tfBase], tf1 = tfs[tfBase + 1], tf2 = tfs[tfBase + 2];
      let t = 0, nameT = 0, mask = 0;
      if (tf0) {
        const r = lens[lenBase] * invAvg0;
        nameT = w0 * tf0 / (oneMinusB0 + b0 * (r > 1 ? 1 + Math.log(r) : r));
        t += nameT;
        mask |= 1;
      }
      if (tf1) {
        const r = lens[lenBase + 1] * invAvg1;
        t += w1 * tf1 / (oneMinusB1 + b1 * (r > 1 ? 1 + Math.log(r) : r));
        mask |= 2;
      }
      if (tf2) {
        const r = lens[lenBase + 2] * invAvg2;
        t += w2 * tf2 / (oneMinusB2 + b2 * (r > 1 ? 1 + Math.log(r) : r));
        mask |= 4;
      }
      if (t > 0)
        entries.push({ qi, t, nameT, mask });
    }
    coreEntryCache.set(doc, entries);
    return entries.length ? entries : void 0;
  };
  const winOverrideByDoc = /* @__PURE__ */ new Map();
  if (phraseHits.size > 0 || refHits.size > 0) {
    const docPhrases = /* @__PURE__ */ new Map();
    const docRefs = /* @__PURE__ */ new Map();
    const specialDocs = /* @__PURE__ */ new Set();
    for (const [u, qis] of phraseHits) {
      const d = ix.phraseDoc[u];
      let arr = docPhrases.get(d);
      if (!arr) {
        arr = [];
        docPhrases.set(d, arr);
        specialDocs.add(d);
      }
      arr.push({ u, qis });
    }
    for (const [c, entries] of refHits) {
      const d = ix.refDoc[c];
      let arr = docRefs.get(d);
      if (!arr) {
        arr = [];
        docRefs.set(d, arr);
        specialDocs.add(d);
      }
      arr.push({ c, entries });
    }
    const scorer = createSparseScorer(ix, qIx, expChildren, nDirect, corpus?.globalPhraseIdfFor?.(ix) ?? null);
    const refAvg = corpus?.refAvg ?? ix.refAvg;
    for (const d of specialDocs) {
      const { coreBase, nameEntries } = scorer.beginDoc(getCoreEntriesForDoc(d));
      const M = ix.docPhraseCount[d];
      const C = ix.docRefCount[d];
      const isHub = M > HUB_PHRASE_BASE || C > REF_CHILD_BASE;
      let bestScore = coreBase;
      let win = coreBase > 0 ? { mode: "core", useCore: true, trigQis: [], routeQis: [], rdQis: [], rbQis: [] } : void 0;
      const phrasesByRef = /* @__PURE__ */ new Map();
      for (const ph of docPhrases.get(d) ?? []) {
        const rp = ix.phraseRef[ph.u];
        let arr = phrasesByRef.get(rp);
        if (!arr) {
          arr = [];
          phrasesByRef.set(rp, arr);
        }
        arr.push(ph);
      }
      for (const ph of phrasesByRef.get(0) ?? []) {
        const { psi, qis } = scorer.evalPhrase(ph.u, ph.qis, M, isHub);
        if (psi <= 0)
          continue;
        const isRoute = ix.phraseKind[ph.u] === 1;
        const add = (isRoute ? p.w.routing : p.w.triggers) * psi;
        const s = isHub ? scorer.scoreStandalone(nameEntries, qis.map((qi) => {
          const cv = scorer.coreValueOf(qi);
          const nv = cv > 0 ? nameEntries.find((e) => e.qi === qi)?.nameT ?? 0 : 0;
          return { qi, t: add + Math.max(0, cv - nv) };
        })) : scorer.scoreOnCore(coreBase, qis.map((qi) => ({ qi, t: add })));
        if (s > bestScore) {
          bestScore = s;
          win = { mode: isHub ? "hub_phrase" : "core", useCore: !isHub, trigQis: isRoute ? [] : qis, routeQis: isRoute ? qis : [], rdQis: [], rbQis: [] };
        }
      }
      const refMap = /* @__PURE__ */ new Map();
      for (const rc of docRefs.get(d) ?? [])
        refMap.set(rc.c, rc.entries);
      const childRefIds = new Set(refMap.keys());
      for (const rp of phrasesByRef.keys())
        if (rp > 0)
          childRefIds.add(rp - 1);
      for (const c of childRefIds) {
        const entries = refMap.get(c);
        const childTerms = [];
        const rdQis = [];
        const rbQis = [];
        if (entries) {
          scorer.beginDedupe();
          const descLen = ix.refLens[c * 2], bodyLen = ix.refLens[c * 2 + 1];
          let childDirectHits = 0;
          for (const { qi, tfD, tfB } of entries) {
            if (scorer.isDedupeShadowed(qi))
              continue;
            let t = 0;
            if (tfD > 0) {
              const r = descLen / refAvg[0];
              t += w1 * tfD / (oneMinusB1 + b1 * (r > 1 ? 1 + Math.log(r) : r));
              rdQis.push(qi);
            }
            if (tfB > 0) {
              const r = bodyLen / refAvg[1];
              t += w2 * tfB / (oneMinusB2 + b2 * (r > 1 ? 1 + Math.log(r) : r));
              rbQis.push(qi);
            }
            if (t > 0) {
              scorer.markDedupe(qi);
              childTerms.push({ qi, t });
              if (qIx[qi].direct)
                childDirectHits++;
            }
          }
          if (C > REF_CHILD_BASE && childTerms.length > 0) {
            const logC = Math.log(C / REF_CHILD_BASE);
            const refAlpha = Math.min(1, logC / REF_CHILD_SPAN);
            let factor = 1;
            if (childTerms.length === 1 || childDirectHits === 0) {
              factor *= 1 / (1 + REF_CHILD_LAM1 * logC);
              if (nDirect > QUERY_FOCUS_BASE1)
                factor *= Math.pow(QUERY_FOCUS_BASE1 / nDirect, QUERY_FOCUS_POW1 * refAlpha);
            } else if (childTerms.length === 2) {
              factor *= 1 / (1 + REF_CHILD_LAM2 * logC);
              if (nDirect > QUERY_FOCUS_BASE2)
                factor *= Math.pow(QUERY_FOCUS_BASE2 / nDirect, QUERY_FOCUS_POW2 * refAlpha);
            }
            if (factor < 1)
              for (const ct of childTerms)
                ct.t *= factor;
          }
        }
        const evalChild = (ph) => {
          let trigQis = [];
          let phTerms;
          if (ph) {
            const { psi, qis } = scorer.evalPhrase(ph.u, ph.qis, M, isHub);
            if (psi > 0) {
              phTerms = qis.map((qi) => ({ qi, t: p.w.triggers * psi }));
              trigQis = qis;
            }
          }
          const s = isHub ? scorer.scoreStandalone(nameEntries, childTerms, phTerms) : scorer.scoreOnCore(coreBase, childTerms, phTerms);
          if (s > bestScore) {
            bestScore = s;
            win = { mode: "child", useCore: !isHub, trigQis, routeQis: [], rdQis, rbQis };
          }
        };
        if (childTerms.length > 0)
          evalChild();
        for (const ph of phrasesByRef.get(c + 1) ?? [])
          evalChild(ph);
      }
      fastCoreScore[d] = bestScore;
      if (win)
        winOverrideByDoc.set(d, win);
    }
  }
  if (ngramRes && ngramRes.boostedDocs.length > 0) {
    for (let i = 0; i < ngramRes.boostedDocs.length; i++) {
      const d = ngramRes.boostedDocs[i];
      if (fastCoreGen[d] !== cg) {
        fastCoreGen[d] = cg;
        fastCoreScore[d] = 0;
        fastCoreDirectMask[d] = 0;
        fastCoreTouched[touchedCount++] = d;
      }
    }
  }
  const limit = corpus?.topLimit && touchedCount > corpus.topLimit * 2 ? corpus.topLimit : 0;
  const invIdfSum = idfSum > 0 ? 1 / idfSum : 0;
  const useRatio = ix.hasNgrams;
  const ranked = [];
  let truncated = false;
  let cutoffRatio = 0;
  if (limit > 0) {
    const heapKey = new Float64Array(limit);
    const heapDoc = new Uint32Array(limit);
    let hSize = 0;
    let totalPositive = 0;
    const siftUp = (idx) => {
      let i = idx;
      while (i > 0) {
        const pIdx = i - 1 >>> 1;
        if (heapKey[pIdx] <= heapKey[i])
          break;
        const tk = heapKey[pIdx];
        heapKey[pIdx] = heapKey[i];
        heapKey[i] = tk;
        const td = heapDoc[pIdx];
        heapDoc[pIdx] = heapDoc[i];
        heapDoc[i] = td;
        i = pIdx;
      }
    };
    const siftDown = (idx) => {
      let i = idx;
      while (true) {
        const l = i * 2 + 1, r = l + 1;
        let sm = i;
        if (l < hSize && heapKey[l] < heapKey[sm])
          sm = l;
        if (r < hSize && heapKey[r] < heapKey[sm])
          sm = r;
        if (sm === i)
          break;
        const tk = heapKey[i];
        heapKey[i] = heapKey[sm];
        heapKey[sm] = tk;
        const td = heapDoc[i];
        heapDoc[i] = heapDoc[sm];
        heapDoc[sm] = td;
        i = sm;
      }
    };
    for (let i = 0; i < touchedCount; i++) {
      const d = fastCoreTouched[i];
      const bestScore = fastCoreScore[d];
      const sim = ngramRes ? ngramRes.simOf(d) : 0;
      const ngramBonus = sim > NGRAM_FLOOR ? hubNgramBonus(sim, ix.docParentPhraseCount[d]) : 0;
      if (bestScore <= 0 && ngramBonus <= 0)
        continue;
      totalPositive++;
      const bm25Ratio = denom > 0 ? bestScore * invDenom : 0;
      const ratio = bm25Ratio + ngramBonus;
      const fusedScore = denom > 0 ? ratio * denom : bestScore > 0 ? bestScore : ratio;
      const key = useRatio ? ratio : idfSum > 0 ? fusedScore * invIdfSum : ratio;
      if (hSize < limit) {
        heapKey[hSize] = key;
        heapDoc[hSize] = d;
        siftUp(hSize++);
      } else if (key > heapKey[0]) {
        heapKey[0] = key;
        heapDoc[0] = d;
        siftDown(0);
      }
    }
    const cutoff = hSize >= limit ? heapKey[0] - 1e-12 : -Infinity;
    for (let i = 0; i < touchedCount; i++) {
      const d = fastCoreTouched[i];
      const bestScore = fastCoreScore[d];
      const sim = ngramRes ? ngramRes.simOf(d) : 0;
      const ngramBonus = sim > NGRAM_FLOOR ? hubNgramBonus(sim, ix.docParentPhraseCount[d]) : 0;
      if (bestScore <= 0 && ngramBonus <= 0)
        continue;
      const bm25Ratio = denom > 0 ? bestScore * invDenom : 0;
      const ratio = bm25Ratio + ngramBonus;
      const fusedScore = denom > 0 ? ratio * denom : bestScore > 0 ? bestScore : ratio;
      const norm = idfSum > 0 ? fusedScore * invIdfSum : ratio;
      const key = useRatio ? ratio : norm;
      if (key >= cutoff || nameHits.has(d)) {
        ranked.push({ doc: d, score: fusedScore, norm, ratio, bm25: bestScore, ngramSim: sim });
      }
    }
    const tie = byName(ix);
    ranked.sort(useRatio ? (a, b) => b.ratio - a.ratio || tie(a, b) : (a, b) => b.norm - a.norm || tie(a, b));
    if (ranked.length > limit) {
      const tailNameHits = ranked.slice(limit).filter((x) => nameHits.has(x.doc));
      cutoffRatio = ranked[limit - 1].ratio;
      ranked.length = limit;
      if (tailNameHits.length)
        ranked.push(...tailNameHits);
      truncated = true;
    } else if (totalPositive > ranked.length) {
      cutoffRatio = ranked.length > 0 ? ranked[ranked.length - 1].ratio : 0;
      truncated = true;
    }
  } else {
    for (let i = 0; i < touchedCount; i++) {
      const d = fastCoreTouched[i];
      const bestScore = fastCoreScore[d];
      const sim = ngramRes ? ngramRes.simOf(d) : 0;
      const ngramBonus = sim > NGRAM_FLOOR ? hubNgramBonus(sim, ix.docParentPhraseCount[d]) : 0;
      if (bestScore <= 0 && ngramBonus <= 0)
        continue;
      const bm25Ratio = denom > 0 ? bestScore * invDenom : 0;
      const ratio = bm25Ratio + ngramBonus;
      const fusedScore = denom > 0 ? ratio * denom : bestScore > 0 ? bestScore : ratio;
      const norm = idfSum > 0 ? fusedScore * invIdfSum : ratio;
      ranked.push({ doc: d, score: fusedScore, norm, ratio, bm25: bestScore, ngramSim: sim });
    }
    const tie = byName(ix);
    ranked.sort(useRatio ? (a, b) => b.ratio - a.ratio || tie(a, b) : (a, b) => b.norm - a.norm || tie(a, b));
  }
  const defaultCoreWin = { mode: "core", useCore: true, trigQis: [], routeQis: [], rdQis: [], rbQis: [] };
  const fieldCache = /* @__PURE__ */ new Map();
  const gateCache = /* @__PURE__ */ new Map();
  return {
    ranked,
    idfSum,
    nDirect,
    nameHits,
    truncated,
    cutoffRatio,
    matchedFields(doc) {
      let res = fieldCache.get(doc);
      if (!res) {
        const core = getCoreEntriesForDoc(doc);
        const win = winOverrideByDoc.get(doc) ?? (core?.length ? defaultCoreWin : void 0);
        res = buildMatchedFields(qIx, core, win);
        fieldCache.set(doc, res);
      }
      return res;
    },
    gateStats(doc) {
      let res = gateCache.get(doc);
      if (res)
        return res;
      const coreEntries = getCoreEntriesForDoc(doc);
      const win = winOverrideByDoc.get(doc) ?? (coreEntries?.length ? defaultCoreWin : void 0);
      if (!win) {
        res = { directMatches: 0, bodyOnly: false, nameHit: false, nameOrTrigger: false };
        gateCache.set(doc, res);
        return res;
      }
      const present = /* @__PURE__ */ new Set();
      const phSet = win.mode === "hub_phrase" ? new Set(win.trigQis.length ? win.trigQis : win.routeQis) : null;
      if (coreEntries) {
        for (const e of coreEntries)
          if (e.nameT > 0 || win.useCore || phSet && phSet.has(e.qi))
            present.add(e.qi);
      }
      for (const qi of win.trigQis)
        present.add(qi);
      for (const qi of win.routeQis)
        present.add(qi);
      for (const qi of win.rdQis)
        present.add(qi);
      for (const qi of win.rbQis)
        present.add(qi);
      const isActive = (qi) => {
        if (!present.has(qi))
          return false;
        const ps = qIx[qi].parents;
        return !ps || !ps.some((pi) => present.has(pi));
      };
      let directMatches = 0;
      for (const qi of present)
        if (qIx[qi].direct && isActive(qi))
          directMatches++;
      let hasNonBody = false, nameHit = false, nameOrTrigger = false;
      if (coreEntries) {
        for (const e of coreEntries) {
          if (!isActive(e.qi))
            continue;
          if (e.mask & 1) {
            hasNonBody = true;
            if (qIx[e.qi].direct) {
              nameHit = true;
              nameOrTrigger = true;
              break;
            }
          }
          if (win.mode === "hub_phrase") {
            if (phSet.has(e.qi) && e.mask & 2)
              hasNonBody = true;
          } else if (win.useCore && e.mask & 2)
            hasNonBody = true;
        }
      }
      if (!nameOrTrigger) {
        for (const qi of win.trigQis) {
          if (isActive(qi)) {
            hasNonBody = true;
            if (qIx[qi].direct) {
              nameOrTrigger = true;
              break;
            }
          }
        }
      }
      if (!hasNonBody) {
        for (const qi of win.rdQis)
          if (isActive(qi)) {
            hasNonBody = true;
            break;
          }
      }
      if (!hasNonBody) {
        for (const qi of win.routeQis)
          if (isActive(qi)) {
            hasNonBody = true;
            break;
          }
      }
      res = { directMatches, bodyOnly: !hasNonBody, nameHit, nameOrTrigger };
      gateCache.set(doc, res);
      return res;
    },
    ngramSimOf(doc) {
      return ngramRes ? ngramRes.simOf(doc) : 0;
    }
  };
}
function rankIndex(ix, message, check = () => {
}, corpus, precomputed) {
  if (ix.n >= 512) {
    const fast = rankIndexLargeFast(ix, message, check, corpus, precomputed);
    if (fast !== null)
      return fast;
  }
  const p = ix.header.ranker.params;
  const bCore = [p.b * CORE_B_SCALE[0], p.b * CORE_B_SCALE[1], p.b * CORE_B_SCALE[2]];
  const totalN = corpus ? corpus.totalN : ix.n;
  const denom = totalN > 0 ? maxIdf(totalN) : 0;
  const hits = collectQueryHits(ix, message, check, corpus, precomputed);
  const { qIx, expChildren, nDirect, intentText, idfSum, nameHits, touchedDocs, docCore, docPhrases, docRefs } = hits;
  const ngramRes = ix.hasNgrams ? scoreNgrams(ix, intentText, check, corpus) : null;
  if ((qIx.length === 0 || idfSum <= 0) && (!ngramRes || ngramRes.boostedDocs.length === 0)) {
    return {
      ranked: [],
      idfSum: 0,
      nDirect,
      nameHits,
      matchedFields: () => ({ fields: {}, strong: false }),
      gateStats: () => ({ directMatches: 0, bodyOnly: false, nameHit: false, nameOrTrigger: false }),
      ngramSimOf: () => 0
    };
  }
  const ranked = [];
  const winByDoc = /* @__PURE__ */ new Map();
  const scoredDocs = /* @__PURE__ */ new Set();
  let steps = 0;
  if (qIx.length > 0 && idfSum > 0) {
    const scorer = createSparseScorer(ix, qIx, expChildren, nDirect, corpus?.globalPhraseIdfFor?.(ix) ?? null);
    for (const d of touchedDocs) {
      if ((++steps & 255) === 0)
        check();
      const { coreBase, nameEntries } = scorer.beginDoc(docCore.get(d));
      const M = ix.docPhraseCount[d];
      const C = ix.docRefCount[d];
      const isHub = M > HUB_PHRASE_BASE || C > REF_CHILD_BASE;
      let bestScore = coreBase;
      let win = coreBase > 0 ? { mode: "core", useCore: true, trigQis: [], routeQis: [], rdQis: [], rbQis: [] } : void 0;
      const phrasesByRef = /* @__PURE__ */ new Map();
      for (const ph of docPhrases.get(d) ?? []) {
        const rp = ix.phraseRef[ph.u];
        let arr = phrasesByRef.get(rp);
        if (!arr) {
          arr = [];
          phrasesByRef.set(rp, arr);
        }
        arr.push(ph);
      }
      const parentPhrases = phrasesByRef.get(0);
      if (parentPhrases) {
        for (const ph of parentPhrases) {
          if ((++steps & 255) === 0)
            check();
          const { psi, qis } = scorer.evalPhrase(ph.u, ph.qis, M, isHub);
          if (psi <= 0)
            continue;
          const isRoute = ix.phraseKind[ph.u] === 1;
          const add = (isRoute ? p.w.routing : p.w.triggers) * psi;
          let s;
          if (isHub) {
            const extra = qis.map((qi) => {
              const cv = scorer.coreValueOf(qi);
              const nv = cv > 0 ? nameEntries.find((e) => e.qi === qi)?.nameT ?? 0 : 0;
              return { qi, t: add + Math.max(0, cv - nv) };
            });
            s = scorer.scoreStandalone(nameEntries, extra);
          } else {
            s = scorer.scoreOnCore(coreBase, qis.map((qi) => ({ qi, t: add })));
          }
          if (s > bestScore) {
            bestScore = s;
            win = {
              mode: isHub ? "hub_phrase" : "core",
              useCore: !isHub,
              trigQis: isRoute ? [] : qis,
              routeQis: isRoute ? qis : [],
              rdQis: [],
              rbQis: []
            };
          }
        }
      }
      const refMap = /* @__PURE__ */ new Map();
      for (const rc of docRefs.get(d) ?? [])
        refMap.set(rc.c, rc.entries);
      const childRefIds = new Set(refMap.keys());
      for (const rp of phrasesByRef.keys())
        if (rp > 0)
          childRefIds.add(rp - 1);
      for (const c of childRefIds) {
        if ((++steps & 255) === 0)
          check();
        const entries = refMap.get(c);
        const childTerms = [];
        const rdQis = [];
        const rbQis = [];
        if (entries) {
          scorer.beginDedupe();
          const descLen = ix.refLens[c * 2];
          const bodyLen = ix.refLens[c * 2 + 1];
          let childDirectHits = 0;
          for (const { qi, tfD, tfB } of entries) {
            if (scorer.isDedupeShadowed(qi))
              continue;
            let t = 0;
            const refAvg = corpus?.refAvg ?? ix.refAvg;
            if (tfD > 0) {
              const ratio = descLen / refAvg[0];
              const damp = ratio > 1 ? 1 + Math.log(ratio) : ratio;
              t += p.w.description * tfD / (1 - bCore[1] + bCore[1] * damp);
              rdQis.push(qi);
            }
            if (tfB > 0) {
              const ratio = bodyLen / refAvg[1];
              const damp = ratio > 1 ? 1 + Math.log(ratio) : ratio;
              t += p.w.body * tfB / (1 - bCore[2] + bCore[2] * damp);
              rbQis.push(qi);
            }
            if (t > 0) {
              scorer.markDedupe(qi);
              childTerms.push({ qi, t });
              if (qIx[qi].direct)
                childDirectHits++;
            }
          }
          if (C > REF_CHILD_BASE && childTerms.length > 0) {
            const logC = Math.log(C / REF_CHILD_BASE);
            const refAlpha = Math.min(1, logC / REF_CHILD_SPAN);
            let factor = 1;
            if (childTerms.length === 1 || childDirectHits === 0) {
              factor *= 1 / (1 + REF_CHILD_LAM1 * logC);
              if (nDirect > QUERY_FOCUS_BASE1)
                factor *= Math.pow(QUERY_FOCUS_BASE1 / nDirect, QUERY_FOCUS_POW1 * refAlpha);
            } else if (childTerms.length === 2) {
              factor *= 1 / (1 + REF_CHILD_LAM2 * logC);
              if (nDirect > QUERY_FOCUS_BASE2)
                factor *= Math.pow(QUERY_FOCUS_BASE2 / nDirect, QUERY_FOCUS_POW2 * refAlpha);
            }
            if (factor < 1)
              for (const ct of childTerms)
                ct.t *= factor;
          }
        }
        const evalChild = (ph) => {
          let trigQis = [];
          let phTerms;
          if (ph) {
            const { psi, qis } = scorer.evalPhrase(ph.u, ph.qis, M, isHub);
            if (psi > 0) {
              const add = p.w.triggers * psi;
              phTerms = qis.map((qi) => ({ qi, t: add }));
              trigQis = qis;
            }
          }
          const s = isHub ? scorer.scoreStandalone(nameEntries, childTerms, phTerms) : scorer.scoreOnCore(coreBase, childTerms, phTerms);
          if (s > bestScore) {
            bestScore = s;
            win = { mode: "child", useCore: !isHub, trigQis, routeQis: [], rdQis, rbQis };
          }
        };
        if (childTerms.length > 0)
          evalChild();
        for (const ph of phrasesByRef.get(c + 1) ?? []) {
          if ((++steps & 255) === 0)
            check();
          evalChild(ph);
        }
      }
      if (bestScore > 0 && win) {
        const sim = ngramRes ? ngramRes.simOf(d) : 0;
        const ngramBonus = hubNgramBonus(sim, ix.docParentPhraseCount[d]);
        const bm25Ratio = denom > 0 ? bestScore / denom : 0;
        const ratio = bm25Ratio + ngramBonus;
        const fusedScore = denom > 0 ? ratio * denom : bestScore;
        const norm = idfSum > 0 ? fusedScore / idfSum : ratio;
        ranked.push({ doc: d, score: fusedScore, norm, ratio, bm25: bestScore, ngramSim: sim });
        winByDoc.set(d, win);
        scoredDocs.add(d);
      }
    }
  }
  if (ngramRes && ngramRes.boostedDocs.length > 0) {
    for (let i = 0; i < ngramRes.boostedDocs.length; i++) {
      const d = ngramRes.boostedDocs[i];
      if (scoredDocs.has(d))
        continue;
      const sim = ngramRes.simOf(d);
      const ngramBonus = hubNgramBonus(sim, ix.docParentPhraseCount[d]);
      if (!(ngramBonus > 0))
        continue;
      const ratio = ngramBonus;
      const fusedScore = denom > 0 ? ratio * denom : ratio;
      const norm = idfSum > 0 ? fusedScore / idfSum : ratio;
      ranked.push({ doc: d, score: fusedScore, norm, ratio, bm25: 0, ngramSim: sim });
    }
  }
  const tie = byName(ix);
  ranked.sort(ix.hasNgrams ? (a, b) => b.ratio - a.ratio || tie(a, b) : (a, b) => b.norm - a.norm || tie(a, b));
  const fieldCache = /* @__PURE__ */ new Map();
  const gateCache = /* @__PURE__ */ new Map();
  return {
    ranked,
    idfSum,
    nDirect,
    nameHits,
    matchedFields(doc) {
      let res = fieldCache.get(doc);
      if (!res) {
        res = buildMatchedFields(qIx, docCore.get(doc), winByDoc.get(doc));
        fieldCache.set(doc, res);
      }
      return res;
    },
    gateStats(doc) {
      let res = gateCache.get(doc);
      if (res)
        return res;
      const win = winByDoc.get(doc);
      if (!win) {
        res = { directMatches: 0, bodyOnly: false, nameHit: false, nameOrTrigger: false };
        gateCache.set(doc, res);
        return res;
      }
      const coreEntries = docCore.get(doc);
      const present = /* @__PURE__ */ new Set();
      const phSet = win.mode === "hub_phrase" ? new Set(win.trigQis.length ? win.trigQis : win.routeQis) : null;
      if (coreEntries) {
        for (const e of coreEntries) {
          if (e.nameT > 0 || win.useCore || phSet && phSet.has(e.qi))
            present.add(e.qi);
        }
      }
      for (const qi of win.trigQis)
        present.add(qi);
      for (const qi of win.routeQis)
        present.add(qi);
      for (const qi of win.rdQis)
        present.add(qi);
      for (const qi of win.rbQis)
        present.add(qi);
      const isActive = (qi) => {
        if (!present.has(qi))
          return false;
        const ps = qIx[qi].parents;
        return !ps || !ps.some((pi) => present.has(pi));
      };
      let directMatches = 0;
      for (const qi of present)
        if (qIx[qi].direct && isActive(qi))
          directMatches++;
      let hasNonBody = false;
      let nameHit = false;
      let nameOrTrigger = false;
      if (coreEntries) {
        for (const e of coreEntries) {
          if (!isActive(e.qi))
            continue;
          if (e.mask & 1) {
            hasNonBody = true;
            if (qIx[e.qi].direct) {
              nameHit = true;
              nameOrTrigger = true;
              break;
            }
          }
          if (win.mode === "hub_phrase") {
            if (phSet.has(e.qi) && e.mask & 2)
              hasNonBody = true;
          } else if (win.useCore && e.mask & 2) {
            hasNonBody = true;
          }
        }
      }
      if (!nameOrTrigger) {
        for (const qi of win.trigQis) {
          if (isActive(qi)) {
            hasNonBody = true;
            if (qIx[qi].direct) {
              nameOrTrigger = true;
              break;
            }
          }
        }
      }
      if (!hasNonBody) {
        for (const qi of win.rdQis)
          if (isActive(qi)) {
            hasNonBody = true;
            break;
          }
      }
      if (!hasNonBody) {
        for (const qi of win.routeQis)
          if (isActive(qi)) {
            hasNonBody = true;
            break;
          }
      }
      res = { directMatches, bodyOnly: !hasNonBody, nameHit, nameOrTrigger };
      gateCache.set(doc, res);
      return res;
    },
    ngramSimOf(doc) {
      return ngramRes ? ngramRes.simOf(doc) : 0;
    }
  };
}
function reasonText(fields) {
  return FIELDS.filter((f) => fields[f]?.length).map((f) => `${f}: ${fields[f].slice(0, 4).join(", ")}`).join("; ");
}

// dist/resolver/structural-disambiguator.js
var CAMEL_PARTS_RE = /[A-Z]+(?=[A-Z][a-z]|\d|$)|[A-Z]?[a-z]+|\d+/g;
var FM_MATCHED_RE = /\[matched:\s*([^\]]+)\]/;
var STRUCTURAL_DISAMBIGUATOR_CONFIG = Object.freeze({
  ambiguityBand: Object.freeze({
    maxScoreRatio: 1,
    exemptFailureModeSignals: 2,
    exemptMultiTermPhraseCov: 0.7
  }),
  corroboration: Object.freeze({
    maxWeakMetaWords: 2,
    corroboratedFullDocWordsWithMeta2: 4,
    corroboratedUniqueAnchorMinMeta: 2,
    corroboratedUniqueAnchorMinAny: 3,
    dualRareSecondIdfNorm: 0.7,
    dualRareMinAllSupportCov: 0.15,
    maxMetaSupportCov: 0.15,
    maxMetaQueryCov: 0.3,
    maxAllQueryCov: 0.35,
    singleTermUncorroboratedMaxAllCov: 0.55
  })
});
function resolveStructuralDisambiguatorEnabled(opts) {
  if (!opts.appActive)
    return false;
  if (opts.explicitOption !== void 0) {
    if (typeof opts.explicitOption === "boolean")
      return opts.explicitOption;
    const optNorm = String(opts.explicitOption).trim().toLowerCase();
    return optNorm === "on" || optNorm === "1" || optNorm === "true";
  }
  const raw = (opts.env?.GSKILLS_STRUCTURAL_DISAMBIGUATOR ?? "").trim().toLowerCase();
  return raw === "on" || raw === "1" || raw === "true";
}
function extractStructuralQueryGroups(cleanedText) {
  if (!cleanedText)
    return [];
  const pieces = cleanedText.split(WORD_SPLIT).filter(Boolean);
  const groups = [];
  const seenWhole = /* @__PURE__ */ new Set();
  for (const raw of pieces) {
    const lower = raw.toLowerCase();
    if (lower.length < 2 || STOPWORDS.has(lower) || /^\d+$/.test(lower))
      continue;
    const whole = stem(lower);
    if (seenWhole.has(whole))
      continue;
    seenWhole.add(whole);
    const stems = /* @__PURE__ */ new Set([whole]);
    if (/^[A-Za-z0-9]+$/.test(raw) && /[a-z]/.test(raw) && /[A-Z]/.test(raw)) {
      const parts = raw.match(CAMEL_PARTS_RE);
      if (parts && parts.length >= 2) {
        for (const p of parts) {
          const pl = p.toLowerCase();
          if (pl.length >= 2 && !STOPWORDS.has(pl))
            stems.add(stem(pl));
        }
      }
    }
    groups.push({ raw: lower, whole, stems: [...stems] });
  }
  return groups;
}
function extractFailureModeSignalCount(reason) {
  if (!reason)
    return 0;
  const m = FM_MATCHED_RE.exec(reason);
  if (!m)
    return 0;
  return m[1].split(",").map((s) => s.trim()).filter(Boolean).length;
}
function inspectStructuralCandidate(ix, doc, queryGroups, opts) {
  const localN = ix.n;
  const globalN = opts.corpus ? opts.corpus.totalN : localN;
  const gMaxIdf = globalN > 0 ? maxIdf(globalN) : 0;
  const globalDfOf = (term) => {
    if (opts.corpus)
      return opts.corpus.dfOf(term);
    const ti = ix.termIndex(term);
    return ti >= 0 ? ix.df(ti) : 0;
  };
  const globalIdfOf = (term) => {
    const df = globalDfOf(term);
    if (df <= 0)
      return gMaxIdf;
    return Math.log(1 + (globalN - df + 0.5) / (df + 0.5));
  };
  const m = ix.meta(doc);
  const nameStems = /* @__PURE__ */ new Set();
  for (const piece of (m.name || m.id || "").split(WORD_SPLIT)) {
    const l = piece.toLowerCase();
    if (l.length >= 2 && !STOPWORDS.has(l))
      nameStems.add(stem(l));
  }
  let qIdfTotal = 0;
  const matchedMeta = [];
  const matchedAny = [];
  const matchedNameStems = /* @__PURE__ */ new Set();
  const phraseHits = /* @__PURE__ */ new Map();
  for (const g of queryGroups) {
    qIdfTotal += globalIdfOf(g.whole);
    let bestAny = null;
    let bestMeta = null;
    const docPhrasesForGroup = /* @__PURE__ */ new Map();
    for (const s of g.stems) {
      const ti = ix.termIndex(s);
      if (ti < 0)
        continue;
      let name = false;
      let desc = false;
      let body = false;
      let ref = false;
      const pv = ix._postingsView(ti);
      let lo = 0;
      let hi = pv.docs.length - 1;
      while (lo <= hi) {
        const mid = lo + hi >> 1;
        const v = pv.docs[mid];
        if (v === doc) {
          name = pv.tfs[mid * 3] > 0;
          desc = pv.tfs[mid * 3 + 1] > 0;
          body = pv.tfs[mid * 3 + 2] > 0;
          break;
        }
        if (v < doc)
          lo = mid + 1;
        else
          hi = mid - 1;
      }
      const matchedPhrases = [];
      const pp = ix._phrasePostingsView(ti);
      for (let i = 0; i < pp.length; i++) {
        const pid = pp[i];
        if (ix.phraseDoc[pid] === doc)
          matchedPhrases.push(pid);
      }
      const rp = ix._refPostingsView(ti);
      if (rp?.refs) {
        for (let i = 0; i < rp.refs.length; i++) {
          if (ix.refDoc[rp.refs[i]] === doc) {
            ref = true;
            break;
          }
        }
      }
      const inMeta = name || desc || matchedPhrases.length > 0;
      const inAny = inMeta || body || ref;
      if (!inAny)
        continue;
      const isWhole = s === g.whole;
      const weight = isWhole ? 1 : 0.5;
      const gDf = globalDfOf(s);
      const gIdf = gDf > 0 ? Math.log(1 + (globalN - gDf + 0.5) / (gDf + 0.5)) : gMaxIdf;
      const effIdf = gIdf * weight;
      if (!bestAny || effIdf > bestAny.effIdf)
        bestAny = { effIdf, df: gDf };
      if (inMeta && (!bestMeta || effIdf > bestMeta.effIdf))
        bestMeta = { effIdf, df: gDf };
      if (name && nameStems.has(s))
        matchedNameStems.add(s);
      if (matchedPhrases.length > 0) {
        const lDf = ix.df(ti);
        const lIdf = Math.log(1 + (localN - lDf + 0.5) / (lDf + 0.5));
        const effLocalIdf = lIdf * weight;
        for (const pid of matchedPhrases) {
          const prev = docPhrasesForGroup.get(pid) ?? 0;
          if (effLocalIdf > prev)
            docPhrasesForGroup.set(pid, effLocalIdf);
        }
      }
    }
    for (const [pid, effLocalIdf] of docPhrasesForGroup) {
      const cur = phraseHits.get(pid) ?? { count: 0, idfSum: 0 };
      cur.count += 1;
      cur.idfSum += effLocalIdf;
      phraseHits.set(pid, cur);
    }
    if (bestAny)
      matchedAny.push(bestAny);
    if (bestMeta)
      matchedMeta.push(bestMeta);
  }
  matchedMeta.sort((a, b) => b.effIdf - a.effIdf);
  matchedAny.sort((a, b) => b.effIdf - a.effIdf);
  const nameLen = nameStems.size;
  const fullNameHit = nameLen >= 2 && matchedNameStems.size === nameLen;
  let bestMultiPhraseCov = 0;
  for (const [pid, info] of phraseHits) {
    if (info.count >= 2) {
      const pIdf = ix.phraseIdf[pid] || 1;
      const cov = info.idfSum / pIdf;
      if (cov > bestMultiPhraseCov)
        bestMultiPhraseCov = cov;
    }
  }
  const mSupCov = qIdfTotal > 0 ? matchedMeta.slice(1).reduce((a, x) => a + x.effIdf, 0) / qIdfTotal : 0;
  const mCov = qIdfTotal > 0 ? matchedMeta.reduce((a, x) => a + x.effIdf, 0) / qIdfTotal : 0;
  const aCov = qIdfTotal > 0 ? matchedAny.reduce((a, x) => a + x.effIdf, 0) / qIdfTotal : 0;
  const aSupCov = qIdfTotal > 0 ? matchedAny.slice(1).reduce((a, x) => a + x.effIdf, 0) / qIdfTotal : 0;
  const topMetaDf = matchedMeta[0]?.df ?? Number.MAX_SAFE_INTEGER;
  const secondAnyIdfNorm = matchedAny[1] && gMaxIdf > 0 ? matchedAny[1].effIdf / gMaxIdf : 0;
  const fmSignals = extractFailureModeSignalCount(opts.reason);
  const ratio = opts.ratio !== void 0 ? opts.ratio : gMaxIdf > 0 ? opts.score / gMaxIdf : 0;
  const ngramSim = opts.ngramSim ?? 0;
  return {
    ratio,
    nQ: queryGroups.length,
    nMeta: matchedMeta.length,
    nAny: matchedAny.length,
    fullNameHit,
    bestMultiPhraseCov,
    mSupCov,
    mCov,
    aCov,
    aSupCov,
    topMetaDf,
    secondAnyIdfNorm,
    fmSignals,
    ngramSim
  };
}
function isInStructuralAmbiguityBand(suggestion, features) {
  if (suggestion.match_strength === "named" || suggestion.match_strength === "composed" || suggestion.match_strength === "picked")
    return false;
  if (typeof suggestion.reason === "string" && suggestion.reason.startsWith("named in the turn"))
    return false;
  if (features.nQ === 0)
    return false;
  if (features.nAny === 0 && features.ngramSim > NGRAM_FLOOR)
    return false;
  const band = STRUCTURAL_DISAMBIGUATOR_CONFIG.ambiguityBand;
  if (features.fmSignals >= band.exemptFailureModeSignals)
    return false;
  if (features.ratio >= band.maxScoreRatio)
    return false;
  if (features.fullNameHit)
    return false;
  if (features.bestMultiPhraseCov >= band.exemptMultiTermPhraseCov)
    return false;
  return true;
}
function isStructurallyWeakSupport(suggestion, features) {
  if (!isInStructuralAmbiguityBand(suggestion, features))
    return false;
  const c = STRUCTURAL_DISAMBIGUATOR_CONFIG.corroboration;
  if (features.nQ >= 2 && features.nAny <= 1 && features.aCov <= c.singleTermUncorroboratedMaxAllCov) {
    return true;
  }
  if (features.nMeta >= 2 && features.nAny >= c.corroboratedFullDocWordsWithMeta2)
    return false;
  if (features.topMetaDf === 1 && features.nMeta >= c.corroboratedUniqueAnchorMinMeta && features.nAny >= c.corroboratedUniqueAnchorMinAny) {
    return false;
  }
  if (features.nAny >= 2 && features.secondAnyIdfNorm >= c.dualRareSecondIdfNorm && features.aSupCov >= c.dualRareMinAllSupportCov) {
    return false;
  }
  return features.nMeta <= c.maxWeakMetaWords && features.mSupCov <= c.maxMetaSupportCov && features.mCov <= c.maxMetaQueryCov && features.aCov <= c.maxAllQueryCov;
}

// dist/resolver/resolve.js
import { existsSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
var SCHEMA_VERSION = 1;
var MAX_PROHIB_CANDIDATES = 64;
var MAX_PROHIB_CANDIDATE_LEN = 256;
var MAX_PROHIB_DOC_INSPECTIONS = 4096;
var PROHIB_TARGET_RE = /(?:(?<![\p{L}\p{N}_-])(?:do\s+(?!\s)not|don['’]t|never|avoid|skip|without|no\s+(?!\s)need\s+(?!\s)to)\s+(?!\s)(?:(?:ever|also|automatically|silently|directly)\s+(?!\s))?(?:(?:us(?:e|ing)|run(?:ning)?|invok(?:e|ing)|load(?:ing)?|call(?:ing)?|trigger(?:ing)?|enable|activate|suggest|recommend|mention)\s+(?!\s))?|(?:(?<![\p{L}\p{N}_-])(?:rather\s+(?!\s)than|instead\s+(?!\s)of)\s+(?!\s)(?:just\s+(?!\s))?|(?:[,;—–(]\s*(?!\s)|(?<![\p{L}\p{N}_-])(?:and|or|nor)\s+(?!\s))not\s+(?!\s)(?:(?:via|with)\s+(?!\s))?)(?:(?:us(?:e|ing)|run(?:ning)?|invok(?:e|ing)|load(?:ing)?|call(?:ing)?|trigger(?:ing)?)\s+(?!\s))?)(?:(?:the|a|an|this|that|my|your|any|our)\s+(?!\s))?(?:(?:built-in|builtin|bundled|stock|local|custom|default)\s+(?!\s))?(?:skills?\s+(?!\s))?[`"'‘’“”]?[$@\/]?([\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)(?![\p{L}\p{N}_:@.\/\\-])/giu;
var PROHIB_CHAIN_RE = /^(?:[ \t]+(?![ \t])skills?)?(?:[ \t]*(?![ \t]),[ \t]*(?![ \t])(?:(?:or|nor|and)[ \t]+(?![ \t]))?|[ \t]+(?![ \t])(?:or|nor|and)[ \t]+(?![ \t]))(?!(?:not|never|no|do|don['’]t|avoid|skip|without|rather|instead)\b)(?:(?:us(?:e|ing)|run(?:ning)?|invok(?:e|ing)|load(?:ing)?|call(?:ing)?|trigger(?:ing)?|enable|activate|suggest|recommend|mention)[ \t]+(?![ \t]))?(?:(?:the|a|an|this|that|my|your|any|our)[ \t]+(?![ \t]))?(?:(?:built-in|builtin|bundled|stock|local|custom|default)[ \t]+(?![ \t]))?(?:skills?[ \t]+(?![ \t]))?[`"'‘’“”]?[$@\/]?([\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)(?![\p{L}\p{N}_:@.\/\\-])/iu;
var PROHIB_QUOTED_RE = /(?:[`"]([$@\/]?[\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)[`"]|'([$@\/]?[\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)'|“([$@\/]?[\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)”|‘([$@\/]?[\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)’)/gu;
var PROHIB_SIGIL_RE = /(?<=^|[\s(,;'"`‘’“”—–])[$@]([\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)(?![\p{L}\p{N}_:@.\/\\-])/gu;
var PROHIB_SKILL_POST_RE = /(?<=^|[\s(,;'"`‘’“”—–])[$@\/]?([\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)(?![\p{L}\p{N}_:@.\/\\-])[`"'‘’“”]?[ \t]+(?![ \t])skills?\b/giu;
var PROHIB_SKILL_PRE_RE = /\bskills?[ \t]+(?![ \t])[`"'‘’“”]?[$@\/]?([\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)(?![\p{L}\p{N}_:@.\/\\-])/giu;
var LOCAL_NEG_BEFORE_INVOKE_RE = /\b(?:not|never|no|without|avoid|skip|cannot|can['’]t|won['’]t|wouldn['’]t|shouldn['’]t|mustn['’]t|don['’]t|doesn['’]t|didn['’]t|refuse(?:s|d|ing)?|rather\s+than|instead\s+of)\b(?![^.;!?]*\b(?:but|actually|instead(?!\s+of)|however)\b)/i;
function stripTrailingColonDot(raw) {
  let start = 0;
  let end = raw.length;
  while (start < end) {
    const ch = raw.charCodeAt(start);
    if (ch !== 96 && ch !== 34 && ch !== 39 && ch !== 8216 && ch !== 8217 && ch !== 8220 && ch !== 8221)
      break;
    start++;
  }
  while (end > start) {
    const ch = raw.charCodeAt(end - 1);
    if (ch !== 58 && ch !== 46 && ch !== 96 && ch !== 34 && ch !== 39 && ch !== 8216 && ch !== 8217 && ch !== 8220 && ch !== 8221)
      break;
    end--;
  }
  return start === 0 && end === raw.length ? raw : raw.slice(start, end);
}
function extractProhibitedSkillIds(prohibitedText, positiveText, views, check, scopedDocs, isSuppressed) {
  const prohibitedIds = /* @__PURE__ */ new Set();
  if (!prohibitedText || views.length === 0)
    return prohibitedIds;
  const prohibNorm = prohibitedText.normalize("NFKC").toLowerCase();
  const posNorm = positiveText.normalize("NFKC").toLowerCase();
  const prohibCands = [];
  const candSeen = /* @__PURE__ */ new Set();
  const addCand = (raw) => {
    if (prohibCands.length >= MAX_PROHIB_CANDIDATES)
      return;
    const tok = stripTrailingColonDot(raw);
    if (tok.length < 2 || tok.length > MAX_PROHIB_CANDIDATE_LEN || candSeen.has(tok))
      return;
    candSeen.add(tok);
    prohibCands.push(tok);
  };
  const isCloseQuote = (ch) => ch === 96 || ch === 34 || ch === 39 || ch === 8217 || ch === 8221;
  PROHIB_TARGET_RE.lastIndex = 0;
  let m;
  while ((m = PROHIB_TARGET_RE.exec(prohibNorm)) !== null) {
    addCand(m[1] ?? "");
    let pos = PROHIB_TARGET_RE.lastIndex;
    while (prohibCands.length < MAX_PROHIB_CANDIDATES && pos < prohibNorm.length) {
      if (isCloseQuote(prohibNorm.charCodeAt(pos)))
        pos++;
      const cm = PROHIB_CHAIN_RE.exec(prohibNorm.slice(pos));
      if (!cm)
        break;
      addCand(cm[1] ?? "");
      pos += cm[0].length;
    }
    PROHIB_TARGET_RE.lastIndex = pos;
    if (prohibCands.length >= MAX_PROHIB_CANDIDATES)
      break;
  }
  if (prohibCands.length < MAX_PROHIB_CANDIDATES) {
    PROHIB_QUOTED_RE.lastIndex = 0;
    let qm;
    while ((qm = PROHIB_QUOTED_RE.exec(prohibNorm)) !== null) {
      const rawTok = (qm[1] ?? qm[2] ?? qm[3] ?? qm[4] ?? "").replace(/^[$@\/]/, "");
      addCand(rawTok);
      if (prohibCands.length >= MAX_PROHIB_CANDIDATES)
        break;
    }
  }
  for (const re of [PROHIB_SIGIL_RE, PROHIB_SKILL_POST_RE, PROHIB_SKILL_PRE_RE]) {
    if (prohibCands.length >= MAX_PROHIB_CANDIDATES)
      break;
    re.lastIndex = 0;
    let sm;
    while ((sm = re.exec(prohibNorm)) !== null) {
      addCand(sm[1] ?? "");
      if (prohibCands.length >= MAX_PROHIB_CANDIDATES)
        break;
    }
  }
  if (prohibCands.length === 0)
    return prohibitedIds;
  const hasPositiveInvoke = (tok) => {
    const tokNorm = tok.normalize("NFKC").toLowerCase();
    if (!posNorm || tokNorm.length < 2 || tokNorm.length > MAX_PROHIB_CANDIDATE_LEN || !posNorm.includes(tokNorm))
      return false;
    const esc = tokNorm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const trail = "(?=$|[\\s),;'\"`\u2018\u2019\u201C\u201D!?]|[:.](?=\\s|$))";
    if (new RegExp("^(?:[\\s,;\u2014\u2013.!?:\\-]*(?![\\s,;\u2014\u2013.!?:\\-])(?<!\\.))\\/" + esc + trail, "i").test(posNorm))
      return true;
    const posRe = new RegExp("(?<=^|[\\s(,;'\"`\u2018\u2019\u201C\u201D\u2014\u2013])(?:[$@]|(?:use|run|invoke|load|call|apply|skill)\\s+(?!\\s)(?:the\\s+(?!\\s))?)[`\"'\u2018\u2019\u201C\u201D]?" + esc + trail, "giu");
    let pm;
    while ((pm = posRe.exec(posNorm)) !== null) {
      const winStart = Math.max(0, pm.index - 64);
      const rawPrefix = posNorm.slice(winStart, pm.index);
      const boundary = Math.max(rawPrefix.lastIndexOf("."), rawPrefix.lastIndexOf("!"), rawPrefix.lastIndexOf("?"), rawPrefix.lastIndexOf(";"), rawPrefix.lastIndexOf("\n"), rawPrefix.lastIndexOf("\u2014"), rawPrefix.lastIndexOf("\u2013"));
      const clausePrefix = boundary >= 0 ? rawPrefix.slice(boundary + 1) : rawPrefix;
      if (!LOCAL_NEG_BEFORE_INVOKE_RE.test(clausePrefix))
        return true;
    }
    return false;
  };
  const addProhibitedMeta = (vIdx, d, pm, tok) => {
    const idLow = pm.id.normalize("NFKC").toLowerCase();
    const nameLow = pm.name.normalize("NFKC").toLowerCase();
    const disp = displayPluginSkillId(pm);
    const dispLow = disp.normalize("NFKC").toLowerCase();
    const idColon = pm.id.indexOf(":");
    const rawNs = pm.ns || (idColon > 0 ? pm.id.slice(0, idColon) : void 0);
    const effNs = rawNs ? rawNs.includes("@") ? rawNs.slice(0, rawNs.indexOf("@")) : rawNs : void 0;
    const isStockNs = !effNs || effNs === "gsk";
    const bareFromGsk = tok.startsWith("gsk:") ? tok.slice(4) : null;
    const slugFromId = idColon > 0 ? idLow.slice(idColon + 1) : idLow;
    let matches = false;
    if (tok.includes(":")) {
      if (idLow === tok || dispLow === tok) {
        matches = true;
      } else if (bareFromGsk && isStockNs && (idLow === bareFromGsk || nameLow === bareFromGsk || dispLow === bareFromGsk || slugFromId === bareFromGsk)) {
        matches = true;
      }
    } else if (idLow === tok || dispLow === tok || idLow === `gsk:${tok}` || dispLow === `gsk:${tok}`) {
      matches = true;
    } else if (isStockNs && (nameLow === tok || slugFromId === tok)) {
      matches = true;
    }
    if (!matches)
      return;
    const sup = isSuppressed?.(vIdx, d);
    if (!tok.includes("@") && sup === true)
      return;
    if (tok.includes("@")) {
      if (hasPositiveInvoke(pm.id))
        return;
    } else if (hasPositiveInvoke(pm.id) || hasPositiveInvoke(disp) || isStockNs && (hasPositiveInvoke(pm.name) || hasPositiveInvoke(`gsk:${pm.name}`) || slugFromId !== nameLow && (hasPositiveInvoke(slugFromId) || hasPositiveInvoke(`gsk:${slugFromId}`)))) {
      return;
    }
    prohibitedIds.add(pm.id);
    if (!tok.includes("@") && sup !== "exact_only") {
      const pc = canonicalPluginSkillId(pm);
      if (pc)
        prohibitedIds.add(pc);
      if (disp)
        prohibitedIds.add(disp);
    }
  };
  const addProhibitedDoc = (vIdx, ix, d, tok) => {
    addProhibitedMeta(vIdx, d, ix.meta(d), tok);
  };
  const activeCands = prohibCands.filter((tok) => !hasPositiveInvoke(tok));
  if (activeCands.length === 0)
    return prohibitedIds;
  const candSet = new Set(activeCands);
  const bareToTok = /* @__PURE__ */ new Map();
  const candSlugs = /* @__PURE__ */ new Set();
  for (const tok of activeCands) {
    const col = tok.indexOf(":");
    if (col >= 0) {
      const s = tok.slice(col + 1);
      if (s.length >= 2)
        candSlugs.add(s);
    }
    if (tok.startsWith("gsk:")) {
      const bare = tok.slice(4);
      if (bare.length >= 2 && !bareToTok.has(bare))
        bareToTok.set(bare, tok);
    }
  }
  const matchMetaAgainstSet = (vIdx, d, pm, bucketToks) => {
    const idLow = pm.id.normalize("NFKC").toLowerCase();
    const nameLow = pm.name.normalize("NFKC").toLowerCase();
    const dispLow = displayPluginSkillId(pm).normalize("NFKC").toLowerCase();
    const bareDisp = dispLow.startsWith("gsk:") ? dispLow.slice(4) : null;
    if (bucketToks) {
      for (const tok of bucketToks) {
        if (tok === idLow || tok === dispLow || tok === nameLow || bareDisp !== null && tok === bareDisp || tok === `gsk:${nameLow}` || tok === `gsk:${idLow}` || bareDisp !== null && tok === `gsk:${bareDisp}`) {
          addProhibitedMeta(vIdx, d, pm, tok);
        }
      }
      return;
    }
    const matched = /* @__PURE__ */ new Set();
    if (candSet.has(idLow))
      matched.add(idLow);
    if (candSet.has(dispLow))
      matched.add(dispLow);
    if (candSet.has(nameLow))
      matched.add(nameLow);
    if (bareDisp && candSet.has(bareDisp))
      matched.add(bareDisp);
    const bName = bareToTok.get(nameLow);
    if (bName)
      matched.add(bName);
    const bDisp = bareDisp ? bareToTok.get(bareDisp) : void 0;
    if (bDisp)
      matched.add(bDisp);
    const bDispFull = bareToTok.get(dispLow);
    if (bDispFull)
      matched.add(bDispFull);
    const bId = bareToTok.get(idLow);
    if (bId)
      matched.add(bId);
    for (const tok of matched)
      addProhibitedMeta(vIdx, d, pm, tok);
  };
  const matchDocAgainstSet = (vIdx, ix, d, bucketToks) => {
    matchMetaAgainstSet(vIdx, d, ix.meta(d), bucketToks);
  };
  for (let vIdx = 0; vIdx < views.length; vIdx++) {
    const l = views[vIdx];
    check?.();
    if (l.ix.isMetaOnly) {
      if (scopedDocs) {
        const docs = scopedDocs.get(vIdx);
        if (docs) {
          let seen = 0;
          for (const d of docs) {
            if ((seen++ & 63) === 0)
              check?.();
            if (d >= 0 && d < l.ix.n)
              matchDocAgainstSet(vIdx, l.ix, d);
          }
        }
        continue;
      }
      for (const tok of activeCands) {
        const dExact = l.ix.docOfId(tok, check);
        if (dExact >= 0)
          addProhibitedDoc(vIdx, l.ix, dExact, tok);
        if (!tok.includes(":")) {
          const dGsk = l.ix.docOfId(`gsk:${tok}`, check);
          if (dGsk >= 0)
            addProhibitedDoc(vIdx, l.ix, dGsk, tok);
          const dGskLocal = l.ix.docOfId(`gsk@gsk-local:${tok}`, check);
          if (dGskLocal >= 0)
            addProhibitedDoc(vIdx, l.ix, dGskLocal, tok);
        } else if (tok.startsWith("gsk:")) {
          const bare = tok.slice(4);
          if (bare.length >= 2) {
            const dBare = l.ix.docOfId(bare, check);
            if (dBare >= 0)
              addProhibitedDoc(vIdx, l.ix, dBare, tok);
            const dGskLocal = l.ix.docOfId(`gsk@gsk-local:${bare}`, check);
            if (dGskLocal >= 0)
              addProhibitedDoc(vIdx, l.ix, dGskLocal, tok);
          }
        }
      }
      const ids = l.ix.allIds(check);
      let inspected2 = 0;
      let step = 0;
      for (const [idStr, d] of ids) {
        if ((step++ & 255) === 0)
          check?.();
        const low = idStr.normalize("NFKC").toLowerCase();
        const col = low.indexOf(":");
        const slug = col >= 0 ? low.slice(col + 1) : low;
        const at = col > 0 ? low.indexOf("@") : -1;
        const canon = at > 0 && at < col ? `${low.slice(0, at)}:${slug}` : null;
        if (!candSet.has(low) && !(canon && candSet.has(canon)) && !candSet.has(slug) && !bareToTok.has(slug) && !(at > 0 && at < col && candSlugs.has(slug))) {
          continue;
        }
        matchDocAgainstSet(vIdx, l.ix, d);
        if (++inspected2 >= MAX_PROHIB_DOC_INSPECTIONS)
          break;
      }
      continue;
    }
    const exactBuckets = /* @__PURE__ */ new Map();
    const lexBuckets = /* @__PURE__ */ new Map();
    const addBucket = (map, ti, tok) => {
      let arr = map.get(ti);
      if (!arr) {
        arr = [];
        map.set(ti, arr);
      }
      if (!arr.includes(tok))
        arr.push(tok);
    };
    for (const tok of activeCands) {
      check?.();
      const bareFromGsk = tok.startsWith("gsk:") ? tok.slice(4) : null;
      const lookupTokens = bareFromGsk && bareFromGsk.length >= 2 ? [tok, bareFromGsk] : [tok];
      for (const lt of lookupTokens) {
        const dExact = l.ix.docOfId(lt, check);
        if (dExact >= 0)
          addProhibitedDoc(vIdx, l.ix, dExact, tok);
        if (!lt.includes(":")) {
          const dGsk = l.ix.docOfId(`gsk:${lt}`, check);
          if (dGsk >= 0)
            addProhibitedDoc(vIdx, l.ix, dGsk, tok);
          const dGskLocal = l.ix.docOfId(`gsk@gsk-local:${lt}`, check);
          if (dGskLocal >= 0)
            addProhibitedDoc(vIdx, l.ix, dGskLocal, tok);
        }
        const slugPart = lt.includes(":") ? lt.slice(lt.indexOf(":") + 1) : lt;
        const tiExact = l.ix.termIndex(`${EXACT_NAME_PREFIX}${lt}`);
        if (tiExact >= 0)
          addBucket(exactBuckets, tiExact, tok);
        if (slugPart !== lt && slugPart.length >= 2) {
          const tiSlug = l.ix.termIndex(`${EXACT_NAME_PREFIX}${slugPart}`);
          if (tiSlug >= 0)
            addBucket(exactBuckets, tiSlug, tok);
        }
        const lex = lexTerms(slugPart);
        if (lex.length > 0) {
          let bestTi = -1;
          let bestDf = Infinity;
          let allPresent = true;
          for (const term of lex) {
            const t = l.ix.termIndex(term);
            if (t < 0) {
              allPresent = false;
              break;
            }
            const df = l.ix.df(t);
            if (df < bestDf) {
              bestDf = df;
              bestTi = t;
            }
          }
          if (allPresent && bestTi >= 0)
            addBucket(lexBuckets, bestTi, tok);
        }
      }
    }
    let inspected = 0;
    let capHit = false;
    for (const [ti, toks] of exactBuckets) {
      if (inspected >= MAX_PROHIB_DOC_INSPECTIONS) {
        capHit = true;
        break;
      }
      const docs = l.ix._postingsView(ti).docs;
      for (let i = 0; i < docs.length; i++) {
        if (inspected >= MAX_PROHIB_DOC_INSPECTIONS) {
          capHit = true;
          break;
        }
        if ((i & 63) === 0)
          check?.();
        inspected++;
        matchDocAgainstSet(vIdx, l.ix, docs[i], toks);
      }
    }
    const sortedLex = [...lexBuckets.entries()].sort((a, b) => l.ix.df(a[0]) - l.ix.df(b[0]));
    for (const [ti, toks] of sortedLex) {
      if (inspected >= MAX_PROHIB_DOC_INSPECTIONS) {
        capHit = true;
        break;
      }
      const { docs, tfs } = l.ix._postingsView(ti);
      for (let i = 0; i < docs.length; i++) {
        if ((i & 63) === 0)
          check?.();
        if (tfs[i * 3] === 0)
          continue;
        if (inspected >= MAX_PROHIB_DOC_INSPECTIONS) {
          capHit = true;
          break;
        }
        inspected++;
        matchDocAgainstSet(vIdx, l.ix, docs[i], toks);
      }
    }
    if (capHit) {
      const ids = l.ix.allIds(check);
      let matched = 0;
      let step = 0;
      for (const [idStr, d] of ids) {
        if ((step++ & 255) === 0)
          check?.();
        const low = idStr.normalize("NFKC").toLowerCase();
        const col = low.indexOf(":");
        const slug = col >= 0 ? low.slice(col + 1) : low;
        const at = col > 0 ? low.indexOf("@") : -1;
        const canon = at > 0 && at < col ? `${low.slice(0, at)}:${slug}` : null;
        if (!candSet.has(low) && !(canon && candSet.has(canon)) && !candSet.has(slug) && !bareToTok.has(slug) && !(at > 0 && at < col && candSlugs.has(slug))) {
          continue;
        }
        matchDocAgainstSet(vIdx, l.ix, d);
        if (++matched >= MAX_PROHIB_DOC_INSPECTIONS)
          break;
      }
    }
  }
  return prohibitedIds;
}
var MESSAGE_CAP_BYTES = 8192;
var RESUGGEST_AFTER_TURNS = 10;
var STAT_CHECK_INTERVAL_MS = 6e4;
var STAT_CHECK_SLICE = 1024;
var sha = (s) => createHash("sha256").update(s).digest("hex");
var SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
var round4 = (x) => Math.round(x * 1e4) / 1e4;
function invalid(message, suggestion) {
  return new ResolverError("skill_resolve_invalid_input", message, { suggestion });
}
function capUtf8(s, max) {
  const b = Buffer.from(s, "utf8");
  return b.length <= max ? s : b.subarray(0, max).toString("utf8").replace(/\uFFFD+$/, "");
}
function normalizeTurnInput(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw invalid("The turn input must be a JSON object.", 'Send {"message": "..."} (see docs/schemas/skill-resolver.v1.turn-input.json).');
  const o = raw;
  const known = /* @__PURE__ */ new Set(["message", "previous_user_message", "session_id", "harness", "top_k", "exclude", "shadow", "expected_catalog_hash", "reset_session", "min_match_strength", "top_gate", "scheduled_resume", "task_lifecycle", "active_task_ttl_ms", "actor_id"]);
  const extra = Object.keys(o).find((k) => !known.has(k));
  if (extra)
    throw invalid(`Unknown turn input field "${extra}".`, "Use only the fields in docs/schemas/skill-resolver.v1.turn-input.json.");
  if (typeof o.message !== "string")
    throw invalid("message is required and must be a string.", 'Send the user message as "message".');
  if (o.previous_user_message !== void 0 && typeof o.previous_user_message !== "string")
    throw invalid("previous_user_message must be a string.", "Send a string or omit it.");
  if (o.session_id !== void 0 && (typeof o.session_id !== "string" || !/^[\x21-\x7e]{1,256}$/.test(o.session_id)))
    throw invalid("session_id must be 1-256 visible ASCII characters.", "Pass the harness's session id.");
  if (o.harness !== void 0 && !HARNESSES.includes(o.harness))
    throw invalid(`harness must be one of ${HARNESSES.join(", ")}.`, "Pass a supported harness, or omit it and use --load-hint.");
  if (o.top_k !== void 0 && (!Number.isInteger(o.top_k) || o.top_k < 1 || o.top_k > TOP_K_MAX))
    throw invalid(`top_k must be an integer from 1 to ${TOP_K_MAX}.`, "Omit it for the default of 5.");
  if (o.exclude !== void 0 && (!Array.isArray(o.exclude) || o.exclude.length > EXCLUDE_MAX || o.exclude.some((x) => typeof x !== "string" || x.length > 256)))
    throw invalid(`exclude must be at most ${EXCLUDE_MAX} skill ids.`, "Pass the ids already loaded this turn.");
  if (o.shadow !== void 0 && typeof o.shadow !== "boolean")
    throw invalid("shadow must be a boolean.", "Pass true or false.");
  if (o.reset_session !== void 0 && typeof o.reset_session !== "boolean")
    throw invalid("reset_session must be a boolean.", "Pass true on the first turn after a compaction.");
  if (o.min_match_strength !== void 0 && !MATCH_STRENGTHS.includes(o.min_match_strength))
    throw invalid(`min_match_strength must be one of ${MATCH_STRENGTHS.join(", ")}.`, "Omit it to keep every match, or pass description to drop body-only matches.");
  if (o.top_gate !== void 0 && (typeof o.top_gate !== "number" || !Number.isFinite(o.top_gate) || o.top_gate < 0 || o.top_gate > TOP_GATE_MAX))
    throw invalid(`top_gate must be a number from 0 to ${TOP_GATE_MAX}.`, "Omit it for the default gate, or pass 0 to turn the gate off.");
  if (o.expected_catalog_hash !== void 0 && (typeof o.expected_catalog_hash !== "string" || !/^[0-9a-f]{64}$/.test(o.expected_catalog_hash)))
    throw invalid("expected_catalog_hash must be a sha256 hex string.", "Pass the catalog_hash from the build receipt.");
  if (o.scheduled_resume !== void 0 && typeof o.scheduled_resume !== "boolean")
    throw invalid("scheduled_resume must be a boolean.", "Pass true or false.");
  if (o.actor_id !== void 0 && (typeof o.actor_id !== "string" || o.actor_id.length > 256))
    throw invalid("actor_id must be a string up to 256 characters.", "Pass the host actor/sender identifier or omit it.");
  if (o.task_lifecycle !== void 0 && o.task_lifecycle !== "pause" && o.task_lifecycle !== "cancel" && o.task_lifecycle !== "retry")
    throw invalid("task_lifecycle must be pause, cancel, or retry.", "Omit it or pass pause, cancel, or retry.");
  if (o.active_task_ttl_ms !== void 0 && (typeof o.active_task_ttl_ms !== "number" || !Number.isFinite(o.active_task_ttl_ms) || o.active_task_ttl_ms <= 0))
    throw invalid("active_task_ttl_ms must be a positive number of milliseconds.", "Omit it for the 30-minute default.");
  return {
    message: capUtf8(o.message, MESSAGE_CAP_BYTES),
    ...typeof o.previous_user_message === "string" ? { previous_user_message: capUtf8(o.previous_user_message, MESSAGE_CAP_BYTES) } : {},
    ...o.session_id !== void 0 ? { session_id: o.session_id } : {},
    ...o.harness !== void 0 ? { harness: o.harness } : {},
    top_k: o.top_k ?? TOP_K_DEFAULT,
    exclude: o.exclude ?? [],
    shadow: o.shadow === true,
    reset_session: o.reset_session === true,
    ...o.scheduled_resume === true ? { scheduled_resume: true } : {},
    ...o.task_lifecycle !== void 0 ? { task_lifecycle: o.task_lifecycle } : {},
    ...o.active_task_ttl_ms !== void 0 ? { active_task_ttl_ms: o.active_task_ttl_ms } : {},
    ...typeof o.actor_id === "string" && o.actor_id.trim() ? { actor_id: o.actor_id.trim().slice(0, 256) } : {},
    ...o.expected_catalog_hash !== void 0 ? { expected_catalog_hash: o.expected_catalog_hash } : {},
    ...o.min_match_strength !== void 0 ? { min_match_strength: o.min_match_strength } : {},
    ...o.top_gate === void 0 ? { top_gate: TOP_GATE_DEFAULT } : o.top_gate ? { top_gate: o.top_gate } : {}
  };
}
var MULTI_SHARD_CACHE = /* @__PURE__ */ new Map();
var MULTI_SHARD_CACHE_MAX = 8;
function getOrComputeMultiShardStats(loaded, totalN, ngramTotalN, check) {
  const shardKeyOf = (l) => `${l.name}:${l.receipt.catalog.catalog_hash}:${l.ix.n}`;
  const cacheKey = loaded.map(shardKeyOf).join("|");
  const hit = MULTI_SHARD_CACHE.get(cacheKey);
  if (hit)
    return hit;
  check();
  const avg = new Float64Array(3);
  if (totalN > 0) {
    const coreSum = new Float64Array(3);
    const coreCount = new Uint32Array(3);
    for (const l of loaded) {
      const lens = l.ix.lens;
      const n = l.ix.n;
      for (let d = 0; d < n; d++) {
        if ((d & 4095) === 0)
          check();
        const base = d * 3;
        const l0 = lens[base];
        const l1 = lens[base + 1];
        const l2 = lens[base + 2];
        if (l0 > 0) {
          coreSum[0] = coreSum[0] + l0;
          coreCount[0] = coreCount[0] + 1;
        }
        if (l1 > 0) {
          coreSum[1] = coreSum[1] + l1;
          coreCount[1] = coreCount[1] + 1;
        }
        if (l2 > 0) {
          coreSum[2] = coreSum[2] + l2;
          coreCount[2] = coreCount[2] + 1;
        }
      }
    }
    for (let f = 0; f < 3; f++) {
      avg[f] = Math.max(1e-9, coreCount[f] > 0 ? coreSum[f] / coreCount[f] : 0);
    }
  } else {
    avg[0] = 1;
    avg[1] = 1;
    avg[2] = 1;
  }
  const refAvg = new Float64Array(2);
  const refSum = new Float64Array(2);
  const refPosCount = new Uint32Array(2);
  for (const l of loaded) {
    const rLens = l.ix.refLens;
    const nRefs = rLens.length >>> 1;
    for (let r = 0; r < nRefs; r++) {
      if ((r & 4095) === 0)
        check();
      const r0 = rLens[r * 2];
      const r1 = rLens[r * 2 + 1];
      if (r0 > 0) {
        refSum[0] = refSum[0] + r0;
        refPosCount[0] = refPosCount[0] + 1;
      }
      if (r1 > 0) {
        refSum[1] = refSum[1] + r1;
        refPosCount[1] = refPosCount[1] + 1;
      }
    }
  }
  for (let f = 0; f < 2; f++) {
    refAvg[f] = Math.max(1e-9, refPosCount[f] > 0 ? refSum[f] / refPosCount[f] : 0);
  }
  const globalNgramBucketIdf = new Float64Array(NGRAM_BUCKETS);
  const globalNgramNormBySha = /* @__PURE__ */ new Map();
  if (ngramTotalN > 0) {
    for (let b = 0; b < NGRAM_BUCKETS; b++) {
      if ((b & 255) === 0)
        check();
      let df = 0;
      for (const l of loaded)
        if (l.ix.hasNgrams)
          df += l.ix.ngramDf(b);
      globalNgramBucketIdf[b] = ngramBucketIdf(df, ngramTotalN);
    }
    for (const l of loaded) {
      if (!l.ix.hasNgrams)
        continue;
      const normSq = new Float64Array(l.ix.n);
      const off = l.ix._ngramOff;
      const docMem = l.ix._ngramDocMem;
      const tfMem = l.ix._ngramTfMem;
      for (let b = 0; b < NGRAM_BUCKETS; b++) {
        if ((b & 63) === 0)
          check();
        const a = off[b];
        const end = off[b + 1];
        if (end <= a)
          continue;
        const gIdf = globalNgramBucketIdf[b];
        const gIdfSq = gIdf * gIdf;
        if (docMem !== null && tfMem !== null) {
          for (let k = a; k < end; k++) {
            if ((k - a & 4095) === 4095)
              check();
            const d = docMem[k];
            normSq[d] = normSq[d] + tfMem[k] * gIdfSq;
          }
        } else {
          const { docs, tfs } = l.ix._ngramPostingsView(b);
          for (let k = 0; k < docs.length; k++) {
            if ((k & 4095) === 4095)
              check();
            const d = docs[k];
            normSq[d] = normSq[d] + tfs[k] * gIdfSq;
          }
        }
      }
      const norm = new Float32Array(l.ix.n);
      for (let d = 0; d < l.ix.n; d++)
        norm[d] = Math.sqrt(normSq[d]);
      globalNgramNormBySha.set(shardKeyOf(l), norm);
    }
  }
  const globalPhraseIdfBySha = /* @__PURE__ */ new Map();
  if (totalN > 0 && loaded.some((l) => l.ix.phraseIdf.length > 0)) {
    const globalDfMap = /* @__PURE__ */ new Map();
    for (const l of loaded) {
      const nt = l.ix.header.n_terms;
      for (let ti = 0; ti < nt; ti++) {
        if ((ti & 1023) === 0)
          check();
        const term = l.ix.termAt(ti);
        globalDfMap.set(term, (globalDfMap.get(term) ?? 0) + l.ix.df(ti));
      }
    }
    for (const l of loaded) {
      const np = l.ix.phraseIdf.length;
      if (np === 0)
        continue;
      const gPhrase = new Float64Array(np);
      const nt = l.ix.header.n_terms;
      for (let ti = 0; ti < nt; ti++) {
        if ((ti & 1023) === 0)
          check();
        const pIds = l.ix._phrasePostingsView(ti);
        if (pIds.length === 0)
          continue;
        const gDf = globalDfMap.get(l.ix.termAt(ti)) ?? l.ix.df(ti);
        const gIdf = Math.log(1 + (totalN - gDf + 0.5) / (gDf + 0.5));
        for (let k = 0; k < pIds.length; k++) {
          const u = pIds[k];
          gPhrase[u] = gPhrase[u] + gIdf;
        }
      }
      globalPhraseIdfBySha.set(shardKeyOf(l), gPhrase);
    }
  }
  const entry = { avg, refAvg, globalNgramBucketIdf, globalNgramNormBySha, globalPhraseIdfBySha };
  if (MULTI_SHARD_CACHE.size >= MULTI_SHARD_CACHE_MAX) {
    const oldest = MULTI_SHARD_CACHE.keys().next().value;
    if (oldest !== void 0)
      MULTI_SHARD_CACHE.delete(oldest);
  }
  MULTI_SHARD_CACHE.set(cacheKey, entry);
  return entry;
}
var COLD = { settings: readResolverSettings, open: openCatalogIndex, done: (opened) => {
  for (const c of opened)
    c.ix.close();
} };
var STAT_TIER_KINDS = ["dir", "claude_plugins"];
function defaultCatalogs(home, prefix) {
  const all = listCatalogs(home);
  if (all.length === 1)
    return all;
  const cli = formatCliPrefix(prefix);
  if (all.length === 0)
    throw new ResolverError("skill_index_missing", "No skill catalog has been built yet.", { suggestion: `Build one: ${cli}skills index build --catalog <name> --dir <skills dir> (or --bundled, or --from-json <file>).`, argv: [...prefix, "skills", "index", "build", "--help"] });
  throw new ResolverError("skill_catalog_unknown", `Several catalogs exist (${all.join(", ")}); pick one with --catalog.`, { suggestion: `Pass --catalog with one of: ${all.join(", ")}.` }, { catalogs: all.join(",") });
}
function openCatalogIndex(home, name, prefix) {
  const cli = formatCliPrefix(prefix);
  let receipt = readReceipt(home, name);
  if (!receipt) {
    if (existsSync(catalogFile(home, name, "index.bin"))) {
      throw corruptIndexError("index exists without a readable receipt (version unknown)", { catalog: name, prefix });
    }
    throw new ResolverError("skill_index_missing", `The catalog "${name}" has not been built.`, { suggestion: `Build it: ${cli}skills index build --catalog ${name} --dir <skills dir> (or --bundled, or --from-json <file>).` }, { catalog: name });
  }
  const fix = receipt.build?.rebuild_argv ?? void 0;
  const hintCmd = !fix && receipt.catalog?.source?.kind === "json" && receipt.catalog.source.stdin === true ? receipt.build?.args?.length && receipt.build.args.includes("--from-json") ? receipt.build.args.map(shellQuote).join(" ") : `${cli}skills index build --catalog ${shellQuote(name)} --from-json -` : void 0;
  if (receipt.schema_version !== 1 || receipt.ranker?.id !== RANKER_ID || !SUPPORTED_READ_RANKER_VERSIONS.includes(receipt.ranker?.version)) {
    const why = receipt.schema_version !== 1 ? `receipt.schema_version=${String(receipt.schema_version)} (expected 1)` : receipt.ranker?.id !== RANKER_ID ? `ranker.id="${String(receipt.ranker?.id)}" (expected "${RANKER_ID}")` : `ranker.version=${String(receipt.ranker?.version)}`;
    throw incompatibleIndexError(why, {
      catalog: name,
      foundVersion: typeof receipt.ranker?.version === "number" ? receipt.ranker.version : "unknown",
      fixArgv: fix,
      ...hintCmd ? { hintCmd } : {},
      prefix
    });
  }
  const ix = IndexReader.open(catalogFile(home, name, "index.bin"), fix, prefix, void 0, name, hintCmd);
  let publishing = false;
  try {
    const size = ix.fileSize;
    if (size !== receipt.index.size || ix.header.ranker.version !== receipt.ranker.version) {
      const again = readReceipt(home, name);
      if (again && again.index.size === size && again.ranker?.version === ix.header.ranker.version)
        receipt = again;
      else
        publishing = true;
    }
  } catch (e) {
    ix.close();
    throw e;
  }
  return { name, receipt, ix, publishing };
}
function loadAndVerifySidecar(home, entry, prefix) {
  const appMeta = entry.receipt.catalog.applicability;
  if (appMeta === void 0) {
    entry.applicability = null;
    return;
  }
  if (entry.applicability && entry.applicability.catalog_hash === entry.receipt.catalog.catalog_hash) {
    return;
  }
  const sidecarPath = catalogFile(home, entry.name, APPLICABILITY_SIDECAR_FILE);
  try {
    const opened = openAndVerifyApplicabilitySidecar(sidecarPath, appMeta, entry.receipt.catalog.catalog_hash, { catalog: entry.name, fixArgv: entry.receipt.build?.rebuild_argv ?? void 0, prefix });
    entry.applicability = opened.sidecar;
  } catch (err) {
    const again = readReceipt(home, entry.name);
    if (again && again.catalog.applicability && again.catalog.applicability.sha256 !== appMeta.sha256) {
      entry.receipt = again;
      try {
        const retried = openAndVerifyApplicabilitySidecar(sidecarPath, again.catalog.applicability, again.catalog.catalog_hash, { catalog: entry.name, fixArgv: again.build?.rebuild_argv ?? void 0, prefix });
        entry.applicability = retried.sidecar;
        entry.publishing = false;
        return;
      } catch {
        entry.publishing = true;
        entry.applicability = null;
        return;
      }
    }
    if (entry.publishing) {
      entry.applicability = null;
      return;
    }
    throw err;
  }
}
function verifyOpenedCatalogDigest(home, entry, prefix, check, verifySidecar = true) {
  const { size, sha256: actual } = entry.ix.fileDigest(check);
  const matches = (r) => Boolean(r && typeof r.index?.index_hash === "string" && SHA256_HEX_RE.test(r.index.index_hash) && r.index.index_hash.toLowerCase() === actual && r.index.size === size && r.ranker?.version === entry.ix.header.ranker.version);
  if (matches(entry.receipt)) {
    if (verifySidecar)
      loadAndVerifySidecar(home, entry, prefix);
    return;
  }
  const again = readReceipt(home, entry.name);
  if (again && matches(again)) {
    entry.receipt = again;
    entry.publishing = false;
    if (verifySidecar)
      loadAndVerifySidecar(home, entry, prefix);
    return;
  }
  const prevHash = typeof entry.receipt.index?.index_hash === "string" ? entry.receipt.index.index_hash.toLowerCase() : "";
  const againHash = typeof again?.index?.index_hash === "string" ? again.index.index_hash.toLowerCase() : "";
  const concurrentlyChanged = Boolean(again && (againHash !== prevHash || again.index?.size !== entry.receipt.index?.size));
  if (concurrentlyChanged || entry.publishing) {
    entry.publishing = true;
    return;
  }
  const reason = !SHA256_HEX_RE.test(prevHash) ? "receipt.json is missing a valid index.index_hash checksum" : "index.bin checksum does not match receipt.json";
  throw corruptIndexError(reason, {
    catalog: entry.name,
    fixArgv: entry.receipt.build?.rebuild_argv ?? void 0,
    prefix
  });
}
async function turnStaleness(home, c, now, autoRebuild, opts, want) {
  const { name, receipt } = c;
  let stale = c.publishing ? "publishing" : null;
  if (!stale && receipt.ranker.version < RANKER_VERSION && canHostRebuild(receipt, opts.runtime))
    stale = "ranker_changed";
  if (!stale && receipt.catalog.applicability === void 0 && canHostRebuild(receipt, opts.runtime))
    stale = "applicability_missing";
  if (!stale && receipt.ranker.tokenizer !== TOKENIZER_ID)
    stale = "tokenizer_changed";
  if (!stale && !pickerVersionMatches(home, name, receipt))
    stale = "picker_prompt_changed";
  if (!stale && hostVersionStale(receipt, opts.runtime))
    stale = "gbrain_version_changed";
  if (!stale && receipt.catalog.source.kind === "bundled") {
    const hash = opts.runtime.bundledContentHash ?? (opts.adapters?.bundledSource ? bundledContentHash((await opts.adapters.bundledSource()).skills) : void 0);
    stale = bundledStaleness(home, name, receipt, opts.runtime.hostVersion, hash);
  }
  if (!stale && STAT_TIER_KINDS.includes(receipt.catalog.source.kind)) {
    const stamp = catalogFile(home, name, "stat-check");
    let last = null;
    let age = Infinity;
    try {
      age = now - statSync(stamp).mtimeMs;
      last = JSON.parse(readFileSync(stamp, "utf8"));
    } catch {
    }
    if (last?.verdict === "stale")
      stale = "source_changed";
    else if (!(last?.verdict === "fresh" && last.cursor === 0 && age < STAT_CHECK_INTERVAL_MS)) {
      const slice = dirFingerprintSlice(home, name, last?.verdict === "fresh" ? last.cursor : 0, STAT_CHECK_SLICE);
      stale = slice.changed ? "source_changed" : null;
      try {
        writeFileAtomic(stamp, JSON.stringify({ verdict: slice.changed ? "stale" : "fresh", cursor: slice.changed ? 0 : slice.next }));
      } catch {
      }
    }
  }
  if (!stale && vectorsOutdated(receipt, now, want))
    stale = "vectors_changed";
  if (stale)
    stampStale(home, c, stale, autoRebuild, opts.runtime);
  return stale;
}
function stampStale(home, c, reason, autoRebuild, runtime) {
  if (!autoRebuild || !canHostRebuild(c.receipt, runtime))
    return;
  const stamp = catalogFile(home, c.name, "stale.stamp");
  if (!existsSync(stamp)) {
    try {
      writeFileAtomic(stamp, `${JSON.stringify({ reason })}
`);
    } catch {
    }
  }
}
function emptyOutput(input, version, extra) {
  return {
    schema_version: 1,
    gbrain_version: version,
    catalog: null,
    catalog_hash: null,
    index_hash: null,
    ranker: { id: RANKER_ID, version: RANKER_VERSION, variant: null, k: 0 },
    no_skill: false,
    no_skill_reason: null,
    budget_exhausted: false,
    block_reason: extra.error ? "error" : null,
    suggestions: [],
    block: "",
    block_tokens: 0,
    tokenizer: BLOCK_TOKENIZER,
    deduped: [],
    shadow: Boolean(input.shadow),
    meta: { timing_ms: 0, index_age_s: null, index_stale: false },
    ...extra
  };
}
function errorTurnOutput(err, opts) {
  const hash = err.code === "skill_catalog_mismatch" && typeof err.context.catalog_hash === "string" ? err.context.catalog_hash : null;
  return emptyOutput({ shadow: opts.shadow }, opts.hostVersion, { error: err.toJSON(), catalog: opts.catalog ?? null, catalog_hash: hash });
}
var PICKER_RENDER_RESERVE_MS = 20;
var PICKER_POST_SETTLE_RENDER_MS = 12;
var PICKER_FILE_CAP_BYTES = 16 * 1024 * 1024;
function cmpShortlist(a, b) {
  return b.score - a.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || a.c - b.c;
}
function selectPickerShortlist(loaded, ranks, cos, others, excluded, isShadowed, isSuppressedDoc, offer, offeredSize, check) {
  const hasVectors = cos.some(Boolean);
  if (!hasVectors && ranks.every((r) => r.ranked.length === 0))
    return;
  let checked = 0;
  const lexical = [];
  loaded.forEach((l, c) => {
    for (const r of ranks[c].ranked) {
      if ((++checked & 255) === 0)
        check();
      if (isSuppressedDoc(c, r.doc))
        continue;
      const m = l.ix.meta(r.doc);
      const dispId = displayPluginSkillId(m);
      if (m.dep || others && m.aud || excluded.has(m.id) || excluded.has(dispId) || isShadowed(dispId, c))
        continue;
      lexical.push({ c, doc: r.doc, score: r.ratio, name: m.name, id: m.id });
    }
  });
  lexical.sort(cmpShortlist);
  check();
  if (!hasVectors) {
    for (const item of lexical) {
      if (offeredSize() >= PICKER_SHORTLIST)
        break;
      offer(item.c, item.doc);
    }
    return;
  }
  const vecCands = [];
  loaded.forEach((l, c) => {
    const a = cos[c];
    if (!a)
      return;
    for (let d = 0; d < l.ix.n; d++) {
      if ((++checked & 255) === 0)
        check();
      if (a[d] < 0)
        continue;
      if (isSuppressedDoc(c, d))
        continue;
      const m = l.ix.meta(d);
      const dispId = displayPluginSkillId(m);
      if (m.dep || others && m.aud || excluded.has(m.id) || excluded.has(dispId) || isShadowed(dispId, c))
        continue;
      vecCands.push({ c, doc: d, score: a[d], name: m.name, id: m.id });
    }
  });
  vecCands.sort(cmpShortlist);
  check();
  const rrf = /* @__PURE__ */ new Map();
  lexical.forEach((item, i) => {
    rrf.set(`${item.c}:${item.doc}`, { item, rLex: 1 / (RRF_K + i), rVec: 0 });
  });
  vecCands.forEach((item, i) => {
    const k = `${item.c}:${item.doc}`;
    const rVec = 1 / (RRF_K + i);
    const prev = rrf.get(k);
    if (prev)
      prev.rVec = rVec;
    else
      rrf.set(k, { item, rLex: 0, rVec });
  });
  const merged = [...rrf.values()].map(({ item, rLex, rVec }) => ({ ...item, score: Math.max(rLex, rVec) + 0.25 * Math.min(rLex, rVec) }));
  for (const item of merged.sort(cmpShortlist)) {
    if (offeredSize() >= PICKER_SHORTLIST)
      break;
    offer(item.c, item.doc);
  }
}
function readPickerDescriptions(home, c) {
  try {
    const b = readBounded(catalogFile(home, c.name, "picker.json"), PICKER_FILE_CAP_BYTES);
    if (b === "too_large")
      return null;
    const j = JSON.parse(b.toString("utf8"));
    return j?.v === 1 && j.catalog_hash === c.receipt.catalog.catalog_hash && Array.isArray(j.skills) ? new Map(j.skills) : null;
  } catch {
    return null;
  }
}
function logUnexpected(home, version, e) {
  try {
    const dir = logsDir(home);
    ensureDir(dir);
    const err = e;
    appendDailyLogSync(dir, RESOLVER_LOG, `${JSON.stringify({ at: (/* @__PURE__ */ new Date()).toISOString(), version, name: err?.name ?? typeof e, stack: String(err?.stack ?? "").split("\n").slice(1, 6).map((l) => l.trim()) })}
`);
  } catch {
  }
}
async function resolveSkills(rawInput, opts) {
  return runTurn(rawInput, opts, COLD);
}
async function runTurn(rawInput, opts, source) {
  const t0 = performance.now();
  const input = normalizeTurnInput(rawInput);
  const home = opts.runtime.paths.stateRoot;
  try {
    return await resolveInner(input, opts, home, t0, source);
  } catch (e) {
    const cli = formatCliPrefix(opts.runtime.rebuildCommandPrefix);
    const err = e instanceof ResolverError ? e : new ResolverError("skill_resolver_internal", "The skill resolver failed unexpectedly; a scrubbed trace was written under skill-index/logs/.", { suggestion: `Run ${cli}skills index status and report the trace if it repeats.`, argv: [...opts.runtime.rebuildCommandPrefix, "skills", "index", "status", "--json"] });
    if (!(e instanceof ResolverError))
      logUnexpected(home, opts.runtime.hostVersion, e);
    if (!opts.failOpen || err.usage)
      throw err;
    const failingCatalog = typeof err.context?.catalog === "string" && err.context.catalog ? err.context.catalog : opts.catalogs?.length === 1 ? opts.catalogs[0] : null;
    const output = errorTurnOutput(err, { hostVersion: opts.runtime.hostVersion, shadow: input.shadow, catalog: failingCatalog });
    output.meta.timing_ms = round4(performance.now() - t0);
    return { output, failOpen: true, commit: async () => false };
  }
}
async function resolveInner(input, opts, home, t0, source) {
  const now = (opts.now ?? Date.now)();
  const cli = formatCliPrefix(opts.runtime.rebuildCommandPrefix);
  const check = opts.deadlineMs === void 0 ? () => {
  } : () => {
    if (performance.now() - t0 > opts.deadlineMs)
      throw new ResolverError("skill_resolve_timeout", `The resolver ran past its ${opts.deadlineMs} ms deadline; nothing was committed.`, { suggestion: `The turn proceeds without a block; check the index size with ${cli}skills index status.` });
  };
  const routerScope = opts.router === "openclaw" ? "openclaw" : void 0;
  const settings = source.settings(opts.runtime.paths.configFile, opts.env, routerScope, input.harness, opts.applicabilityLayer);
  if (settings.applicability.invalid !== null) {
    if (!opts.failOpen) {
      assertValidApplicabilitySettings(settings.applicability);
    } else {
      try {
        const dir = logsDir(home);
        ensureDir(dir);
        appendDailyLogSync(dir, RESOLVER_LOG, `${JSON.stringify({ at: new Date(now).toISOString(), code: "skill_resolver_config_invalid", message: settings.applicability.invalid, fallback: "v4_only" })}
`);
      } catch {
      }
    }
  }
  const appActive = settings.applicability.mode === "on" && settings.applicability.invalid === null;
  const budget = opts.sessionTokenBudget === void 0 ? settings.sessionTokenBudget : validateSessionTokenBudget(opts.sessionTokenBudget, "sessionTokenBudget");
  const baseNames = opts.catalogs?.length ? [...new Set(opts.catalogs.map(assertCatalogName))] : defaultCatalogs(home, opts.runtime.rebuildCommandPrefix);
  const names = input.expected_catalog_hash !== void 0 ? baseNames : resolveEffectiveCatalogsWithVault(home, baseNames, opts.callerScope);
  const loaded = [];
  const env = opts.env ?? process.env;
  let wanted;
  const want = () => {
    if (wanted === void 0) {
      const f = turnEmbedder(opts.runtime.paths.configFile, env);
      wanted = "skip" in f || vectorFloor(f.embedder.model) === null ? null : f.embedder.model;
    }
    return wanted;
  };
  try {
    const mustVerifyDigest = Boolean(opts.verifyDigest || input.expected_catalog_hash !== void 0);
    for (const n of names) {
      let l = { ...source.open(home, n, opts.runtime.rebuildCommandPrefix), stale: null };
      loaded.push(l);
      if (mustVerifyDigest) {
        const allowReopenRetry = Boolean(opts.verifyDigest && input.expected_catalog_hash === void 0);
        let needsReopen = false;
        try {
          verifyOpenedCatalogDigest(home, l, opts.runtime.rebuildCommandPrefix, check, appActive);
          if (allowReopenRetry && l.publishing)
            needsReopen = true;
        } catch (err) {
          if (allowReopenRetry && err instanceof ResolverError && err.code === "skill_index_incompatible" && err.context?.reason === "corrupt") {
            needsReopen = true;
          } else {
            throw err;
          }
        }
        if (needsReopen) {
          loaded.pop();
          source.done([l]);
          check();
          l = { ...source.open(home, n, opts.runtime.rebuildCommandPrefix), stale: null };
          loaded.push(l);
          verifyOpenedCatalogDigest(home, l, opts.runtime.rebuildCommandPrefix, check, appActive);
          if (l.publishing) {
            const lFix = l.receipt.build?.rebuild_argv ?? void 0;
            const lHint = !lFix && l.receipt.catalog?.source?.kind === "json" && l.receipt.catalog.source.stdin === true ? l.receipt.build?.args?.length && l.receipt.build.args.includes("--from-json") ? l.receipt.build.args.map(shellQuote).join(" ") : `${cli}skills index build --catalog ${shellQuote(l.name)} --from-json -` : void 0;
            throw corruptIndexError("index.bin and receipt.json disagree (mid-publish or tampered)", {
              catalog: l.name,
              fixArgv: lFix,
              ...lHint ? { hintCmd: lHint } : {},
              prefix: opts.runtime.rebuildCommandPrefix
            });
          }
        }
      }
      if (appActive && !mustVerifyDigest) {
        loadAndVerifySidecar(home, l, opts.runtime.rebuildCommandPrefix);
      }
      l.stale = await turnStaleness(home, l, now, settings.autoRebuild && !opts.offline, opts, want);
      check();
    }
    const single = loaded.length === 1 ? loaded[0] : null;
    const catalog = loaded.map((l) => l.name).join("+");
    const catalogHash = single ? single.receipt.catalog.catalog_hash : sha(JSON.stringify(loaded.map((l) => [l.name, l.receipt.catalog.catalog_hash])));
    const indexHash = single ? single.receipt.index.index_hash : sha(JSON.stringify(loaded.map((l) => [l.name, l.receipt.index.index_hash])));
    const variant = loaded.map((l) => l.receipt.ranker.variant).join("+");
    if (input.expected_catalog_hash !== void 0 && (loaded.some((l) => l.publishing) || input.expected_catalog_hash !== catalogHash)) {
      throw new ResolverError("skill_catalog_mismatch", loaded.some((l) => l.publishing) ? `The catalog "${catalog}" is mid-publish (index and receipt differ); cannot confirm pinned catalog_hash ${input.expected_catalog_hash.slice(0, 12)}.` : `The catalog "${catalog}" was built from a different skill list than the caller expects (expected ${input.expected_catalog_hash.slice(0, 12)}, index has ${catalogHash.slice(0, 12)}).`, { suggestion: `Retry once the index publish completes, or rebuild the catalog from the current skill list (an adapter passes its new snapshot to ${cli}skills index build --from-json -).` }, { catalog, catalog_hash: catalogHash });
    }
    const oldest = Math.min(...loaded.map((l) => Date.parse(l.receipt.build.built_at)));
    const meta = {
      timing_ms: 0,
      index_age_s: Number.isFinite(oldest) ? Math.max(0, Math.floor((now - oldest) / 1e3)) : null,
      index_stale: loaded.some((l) => l.stale !== null),
      ...settings.applicability.invalid ? { applicability_config_invalid: settings.applicability.invalid } : {}
    };
    const scope = input.shadow ? "shadow" : "on";
    const key = input.session_id ? sessionKey(scope, input.harness, input.session_id) : null;
    const state = key && !input.reset_session ? loadSession(home, key) : freshState();
    const turnNo = state.turn + 1;
    const spentFrac = budget === 0 ? 1 : state.spent / budget;
    const kEff = spentFrac < 0.5 ? input.top_k : spentFrac < 0.8 ? Math.min(input.top_k, 3) : 1;
    const activeRankerVersion = loaded.length > 0 ? Math.max(...loaded.map((l) => l.ix.header.ranker.version)) : RANKER_VERSION;
    const base = {
      ...emptyOutput(input, opts.runtime.hostVersion, {}),
      catalog,
      catalog_hash: catalogHash,
      index_hash: indexHash,
      ranker: { id: RANKER_ID, version: activeRankerVersion, variant, k: kEff },
      meta,
      budget_exhausted: budget === 0 || state.spent >= budget
    };
    let cacheReceipt;
    const finish = (out2, delta, explain2) => {
      out2.meta.timing_ms = round4(performance.now() - t0);
      const { skipCommit: skipCommit2, dep_suggested, checks_surfaced, checks_resurfaced_inc, hinted_set, active_task, pending_task, session_constraints, ...baseDelta } = delta;
      const hasTaskMutation = active_task !== void 0 || pending_task !== void 0 || session_constraints !== void 0;
      const pending = key && !skipCommit2 ? {
        key,
        delta: {
          ...baseDelta,
          ...dep_suggested?.length ? { dep_suggested } : {},
          ...checks_surfaced?.length ? { checks_surfaced } : {},
          ...checks_resurfaced_inc ? { checks_resurfaced_inc } : {},
          ...hinted_set ? { hinted_set } : {},
          ...active_task !== void 0 ? { active_task } : {},
          ...pending_task !== void 0 ? { pending_task } : {},
          ...session_constraints !== void 0 ? { session_constraints } : {},
          ...hasTaskMutation ? { expected_active_task_rev: input.reset_session ? 0 : state.active_task_rev ?? 0 } : {},
          reset: input.reset_session,
          ...cacheReceipt ? { picker_cache: cacheReceipt } : {}
        }
      } : null;
      const commit = async () => pending ? commitSession(home, pending.key, pending.delta) : false;
      if (!input.shadow)
        return { output: out2, ...explain2 ? { explain: explain2 } : {}, commit, pending };
      const { compose: _omitCompose, ...quietRest } = out2;
      const quiet = { ...quietRest, block_reason: "shadow", suggestions: [], block: "", block_tokens: 0, deduped: [], shadow: true };
      return { output: quiet, shadowOutput: { ...out2, shadow: true }, ...explain2 ? { explain: explain2 } : {}, commit, pending };
    };
    if (isAcknowledgement(input.message))
      return finish({ ...base, no_skill: true, no_skill_reason: "ack", block_reason: "ack" }, { tokens: 0, suggested: [], resuggested: [] });
    const others = opts.audience === "others";
    const unrecorded = others ? loaded.filter((l) => l.receipt.catalog.audiences !== 1) : [];
    if (unrecorded.length) {
      for (const l of unrecorded)
        stampStale(home, l, "audiences_missing", settings.autoRebuild, opts.runtime);
      base.meta.index_stale = true;
      return finish({ ...base, no_skill: true, no_skill_reason: "no_match", block_reason: "no_match" }, { tokens: 0, suggested: [], resuggested: [] });
    }
    const effectiveActorId = opts.actorId ?? opts.callerScope?.authority_id ?? input.actor_id;
    const currentActorHash = appActive ? actorDigest(effectiveActorId) : void 0;
    const currentAudience = others ? "others" : "owner";
    const actorMatchesScope = (rec) => {
      if (!rec)
        return true;
      if (rec.audience === "owner" && others)
        return false;
      if (rec.actor_hash !== void 0 && currentActorHash !== rec.actor_hash)
        return false;
      if (rec.actor_hash === void 0 && currentActorHash !== void 0)
        return false;
      return true;
    };
    const rawActiveTask = appActive && key ? state.active_task : void 0;
    const activeTaskActorMismatch = Boolean(rawActiveTask && !actorMatchesScope(rawActiveTask));
    const rawActiveTaskExpired = Boolean(rawActiveTask && (now - rawActiveTask.updated_at > rawActiveTask.ttl_ms || rawActiveTask.status === "active" && state.turn - rawActiveTask.turn > ACTIVE_TASK_MAX_TURNS));
    const activeTaskExpired = Boolean(rawActiveTaskExpired && !activeTaskActorMismatch);
    const liveActiveTask = rawActiveTask && !activeTaskActorMismatch && !activeTaskExpired && rawActiveTask.status !== "cancelled" && (rawActiveTask.status === "paused" || rawActiveTask.read_confirmed === true && rawActiveTask.skill_id.length > 0) ? rawActiveTask : null;
    const cancelledTombstoneActive = Boolean(rawActiveTask && !activeTaskActorMismatch && !activeTaskExpired && rawActiveTask.status === "cancelled");
    const rawPendingTask = appActive && key ? state.pending_task : void 0;
    const pendingTaskActorMismatch = Boolean(rawPendingTask && !actorMatchesScope(rawPendingTask));
    const rawPendingTaskExpired = Boolean(rawPendingTask && (now - rawPendingTask.updated_at > rawPendingTask.ttl_ms || state.turn - rawPendingTask.turn > ACTIVE_TASK_MAX_TURNS));
    const pendingTaskExpired = Boolean(rawPendingTaskExpired && !pendingTaskActorMismatch);
    const livePendingTask = rawPendingTask && !pendingTaskActorMismatch && !rawPendingTaskExpired ? rawPendingTask : null;
    const rawSessionConstraints = appActive && key ? state.session_constraints : void 0;
    const sessionConstraintsActorMismatch = Boolean(rawSessionConstraints && !actorMatchesScope(rawSessionConstraints));
    const rawSessionConstraintsExpired = Boolean(rawSessionConstraints && (now - rawSessionConstraints.updated_at > rawSessionConstraints.ttl_ms || state.turn - rawSessionConstraints.turn > ACTIVE_TASK_MAX_TURNS));
    const sessionConstraintsExpired = Boolean(rawSessionConstraintsExpired && !sessionConstraintsActorMismatch);
    const liveSessionConstraints = rawSessionConstraints && !sessionConstraintsActorMismatch && !rawSessionConstraintsExpired ? rawSessionConstraints : null;
    const anyForeignScope = Boolean(activeTaskActorMismatch && rawActiveTask && !rawActiveTaskExpired || pendingTaskActorMismatch && rawPendingTask && !rawPendingTaskExpired || sessionConstraintsActorMismatch && rawSessionConstraints && !rawSessionConstraintsExpired);
    const crossUserRestrictiveConstraints = [.../* @__PURE__ */ new Set([
      ...activeTaskActorMismatch && rawActiveTask && !rawActiveTaskExpired && rawActiveTask.status === "active" && rawActiveTask.constraints?.length ? rawActiveTask.constraints : [],
      ...sessionConstraintsActorMismatch && rawSessionConstraints && !rawSessionConstraintsExpired && rawSessionConstraints.constraints.length ? rawSessionConstraints.constraints : []
    ])].slice(0, 12);
    const turnConstraints = appActive && key ? extractTurnConstraints(input.message) : [];
    const turnTopicHashes = appActive && key ? extractTopicHashes(input.message) : [];
    const taskLifecycleIntent = appActive && key ? input.task_lifecycle ?? classifyTaskLifecycleIntent(input.message) : null;
    const hasKnownCatalogSlug = (slug) => {
      for (const l of loaded) {
        if (l.ix.docOfId(slug, check) >= 0)
          return true;
      }
      return false;
    };
    const isStatusQ = appActive && key ? isStatusFollowUpQuestion(input.message, hasKnownCatalogSlug) : false;
    const isAnaphoricFollowUp = appActive && key ? isContextualAnaphoricFollowUp(input.message) : false;
    const isAnaphoricContAttempt = appActive && key ? isAnaphoricContinuationAttempt(input.message) : false;
    const isTransientTurn = appActive && key ? isTransientInterruption(input.message) : false;
    const isScheduledResume = Boolean(appActive && key && input.scheduled_resume === true);
    const activeStoredConstraints = [.../* @__PURE__ */ new Set([
      ...liveActiveTask?.status === "active" ? liveActiveTask.constraints ?? [] : [],
      ...liveSessionConstraints?.constraints ?? []
    ])].slice(0, 12);
    const activeTopicHashes = liveActiveTask?.status === "active" ? liveActiveTask.topic_hashes ?? liveSessionConstraints?.topic_hashes : liveSessionConstraints?.topic_hashes;
    const activeTopicOverlap = Boolean((liveActiveTask?.status === "active" || liveSessionConstraints) && hasTopicHashOverlap(input.message, activeTopicHashes));
    const constraintViolationAttempt = Boolean((liveActiveTask?.status === "active" || liveSessionConstraints) && !isTransientTurn && !isStatusQ && activeStoredConstraints.length > 0 && isConstraintViolatingImperative(input.message, activeStoredConstraints));
    const relatesToActiveTask = Boolean((liveActiveTask?.status === "active" || liveSessionConstraints) && !isTransientTurn && (isStatusQ || isAnaphoricFollowUp || taskLifecycleIntent === "retry" || isScheduledResume || activeTopicOverlap || constraintViolationAttempt));
    const persistentSessionConstraints = (liveActiveTask?.status === "active" || liveSessionConstraints) && !isTransientTurn && !anyForeignScope ? [.../* @__PURE__ */ new Set([...activeStoredConstraints, ...turnConstraints])].slice(0, 12) : turnConstraints;
    const mergedActiveConstraints = relatesToActiveTask ? persistentSessionConstraints : turnConstraints;
    const blockPrevMessage = Boolean(appActive && key && (anyForeignScope || cancelledTombstoneActive || liveActiveTask?.status === "paused" || rawActiveTaskExpired || isTransientTurn));
    const buildSessionConstraints = (constraints, topicHashes) => ({
      constraints,
      ...topicHashes?.length ? { topic_hashes: topicHashes } : {},
      turn: turnNo,
      updated_at: now,
      ttl_ms: input.active_task_ttl_ms ?? ACTIVE_TASK_TTL_MS,
      ...currentActorHash ? { actor_hash: currentActorHash } : {},
      audience: currentAudience
    });
    const sessionConstraintFields = (forCrossUser, forRelatedActive, forViolation) => {
      if (!appActive || !key)
        return {};
      if (forCrossUser) {
        return crossUserRestrictiveConstraints.length > 0 ? { active_constraints: crossUserRestrictiveConstraints, execution_authority: "none" } : {};
      }
      if (forRelatedActive) {
        if (mergedActiveConstraints.length === 0)
          return {};
        return {
          active_constraints: mergedActiveConstraints,
          execution_authority: forViolation ? "none" : "inspect_only"
        };
      }
      return turnConstraints.length > 0 ? { active_constraints: turnConstraints } : {};
    };
    if (appActive && key) {
      if (anyForeignScope && (isAnaphoricContAttempt || isAnaphoricFollowUp || isStatusQ || isScheduledResume)) {
        return finish({
          ...base,
          no_skill: true,
          no_skill_reason: "no_match",
          block_reason: "weak_top_match",
          ...sessionConstraintFields(true, false, false)
        }, { tokens: 0, suggested: [], resuggested: [] });
      }
      if (taskLifecycleIntent === "cancel" && (liveActiveTask || livePendingTask || liveSessionConstraints)) {
        const cancelSkillId = liveActiveTask?.skill_id ?? livePendingTask?.candidates[0]?.skill_id ?? "";
        const cancelTtl = liveActiveTask?.ttl_ms ?? livePendingTask?.ttl_ms ?? liveSessionConstraints?.ttl_ms ?? (input.active_task_ttl_ms ?? ACTIVE_TASK_TTL_MS);
        const tombstone = {
          skill_id: cancelSkillId,
          turn: turnNo,
          updated_at: now,
          ttl_ms: cancelTtl,
          status: "cancelled",
          ...currentActorHash ? { actor_hash: currentActorHash } : {},
          audience: currentAudience
        };
        const rep = {
          id: cancelSkillId || "cancelled",
          catalog: liveActiveTask?.catalog ?? livePendingTask?.candidates[0]?.catalog ?? null,
          status: "cancelled",
          continuity_applied: false,
          advisory_only: true,
          grants_execution_authority: false,
          read_confirmed: Boolean(liveActiveTask?.read_confirmed),
          reason: "cancelled"
        };
        return finish({ ...base, no_skill: true, no_skill_reason: "no_match", block_reason: "no_match", active_task: rep, execution_authority: "none" }, { tokens: 0, suggested: [], resuggested: [], active_task: tombstone, pending_task: null, session_constraints: null });
      }
      if (taskLifecycleIntent === "pause" && liveActiveTask) {
        const pausedState = { ...liveActiveTask, status: "paused", updated_at: now };
        const rep = {
          id: pausedState.skill_id,
          catalog: pausedState.catalog ?? null,
          status: "paused",
          continuity_applied: false,
          advisory_only: true,
          grants_execution_authority: false,
          read_confirmed: Boolean(pausedState.read_confirmed),
          ...pausedState.guardrails?.length ? { guardrails: pausedState.guardrails } : {},
          ...pausedState.constraints?.length ? { constraints: pausedState.constraints } : {},
          reason: "paused"
        };
        return finish({
          ...base,
          no_skill: true,
          no_skill_reason: "no_match",
          block_reason: "no_match",
          active_task: rep,
          execution_authority: "none",
          ...pausedState.constraints?.length ? { active_constraints: pausedState.constraints } : {}
        }, { tokens: 0, suggested: [], resuggested: [], active_task: pausedState, pending_task: null });
      }
      if (taskLifecycleIntent === "pause" && livePendingTask) {
        return finish({
          ...base,
          no_skill: true,
          no_skill_reason: "no_match",
          block_reason: "no_match",
          execution_authority: "none",
          ...activeStoredConstraints.length ? { active_constraints: activeStoredConstraints } : {}
        }, { tokens: 0, suggested: [], resuggested: [], pending_task: null });
      }
      if (cancelledTombstoneActive && (isScheduledResume || taskLifecycleIntent === "retry" || isStatusQ || isAnaphoricFollowUp || isAnaphoricContAttempt)) {
        const rep = {
          id: rawActiveTask.skill_id || "cancelled",
          catalog: null,
          status: "cancelled",
          continuity_applied: false,
          advisory_only: true,
          grants_execution_authority: false,
          read_confirmed: false,
          reason: "cancelled_no_auto_resume"
        };
        return finish({ ...base, no_skill: true, no_skill_reason: "no_match", block_reason: "weak_top_match", active_task: rep, execution_authority: "none" }, { tokens: 0, suggested: [], resuggested: [] });
      }
      if (liveActiveTask?.status === "paused" && (isScheduledResume || taskLifecycleIntent === "retry" || isStatusQ || isAnaphoricFollowUp || isAnaphoricContAttempt)) {
        const rep = {
          id: liveActiveTask.skill_id,
          catalog: liveActiveTask.catalog ?? null,
          status: "paused",
          continuity_applied: false,
          advisory_only: true,
          grants_execution_authority: false,
          read_confirmed: Boolean(liveActiveTask.read_confirmed),
          ...liveActiveTask.guardrails?.length ? { guardrails: liveActiveTask.guardrails } : {},
          ...liveActiveTask.constraints?.length ? { constraints: liveActiveTask.constraints } : {},
          reason: "paused_no_auto_resume"
        };
        return finish({
          ...base,
          no_skill: true,
          no_skill_reason: "no_match",
          block_reason: "weak_top_match",
          active_task: rep,
          execution_authority: "none",
          ...liveActiveTask.constraints?.length ? { active_constraints: liveActiveTask.constraints } : {}
        }, { tokens: 0, suggested: [], resuggested: [] });
      }
      if (isScheduledResume && (!liveActiveTask || liveActiveTask.status !== "active")) {
        const expiredRep = activeTaskExpired && rawActiveTask ? {
          id: rawActiveTask.skill_id,
          catalog: rawActiveTask.catalog ?? null,
          status: "cancelled",
          continuity_applied: false,
          advisory_only: true,
          grants_execution_authority: false,
          read_confirmed: Boolean(rawActiveTask.read_confirmed),
          reason: "expired"
        } : void 0;
        return finish({ ...base, no_skill: true, no_skill_reason: "no_match", block_reason: "weak_top_match", execution_authority: "none", ...expiredRep ? { active_task: expiredRep } : {} }, {
          tokens: 0,
          suggested: [],
          resuggested: [],
          ...activeTaskExpired ? { active_task: null } : {},
          ...pendingTaskExpired ? { pending_task: null } : {},
          ...sessionConstraintsExpired ? { session_constraints: null } : {}
        });
      }
    }
    if (appActive && !liveActiveTask && !anyForeignScope) {
      const standaloneAbstain = classifyStandaloneAbstention(input.message, hasKnownCatalogSlug);
      const nonActionAbstain = !standaloneAbstain && hasNonActionFraming(input.message, hasKnownCatalogSlug);
      if (standaloneAbstain || nonActionAbstain) {
        const expiredRep = activeTaskExpired && rawActiveTask ? {
          id: rawActiveTask.skill_id,
          catalog: rawActiveTask.catalog ?? null,
          status: "cancelled",
          continuity_applied: false,
          advisory_only: true,
          grants_execution_authority: false,
          read_confirmed: Boolean(rawActiveTask.read_confirmed),
          reason: "expired"
        } : void 0;
        const carrySc = Boolean(key && !isTransientTurn && persistentSessionConstraints.length > 0);
        const nextSc = carrySc && (turnConstraints.length > 0 || relatesToActiveTask) ? buildSessionConstraints(persistentSessionConstraints, turnTopicHashes.length ? turnTopicHashes : liveSessionConstraints?.topic_hashes) : sessionConstraintsExpired ? null : void 0;
        return finish({
          ...base,
          no_skill: true,
          no_skill_reason: "no_match",
          block_reason: "weak_top_match",
          ...expiredRep ? { active_task: expiredRep } : {},
          ...carrySc ? {
            active_constraints: persistentSessionConstraints,
            ...liveSessionConstraints ? { execution_authority: constraintViolationAttempt ? "none" : "inspect_only" } : {}
          } : {}
        }, {
          tokens: 0,
          suggested: [],
          resuggested: [],
          ...activeTaskExpired ? { active_task: null } : {},
          ...pendingTaskExpired ? { pending_task: null } : {},
          ...nextSc !== void 0 ? { session_constraints: nextSc } : {}
        });
      }
    }
    const { text: basePositiveMessage, prohibited: baseProhibitedNegations } = stripNegatedClausesDetailed(input.message);
    const contrastiveStrip = appActive ? stripContrastiveNonActionClauses(basePositiveMessage, { hadPriorNegation: Boolean(baseProhibitedNegations) }) : null;
    const positiveMessage = contrastiveStrip ? contrastiveStrip.text : basePositiveMessage;
    const prohibitedNegations = contrastiveStrip?.prohibited ? baseProhibitedNegations ? `${baseProhibitedNegations} ; ${contrastiveStrip.prohibited}` : contrastiveStrip.prohibited : baseProhibitedNegations;
    const strippedNonAction = Boolean(appActive && prohibitedNegations);
    const positiveQuery = queryTermsWithIntent(positiveMessage);
    const negatedAll = positiveMessage !== input.message && positiveQuery.terms.length === 0 && !/[$@\/][\p{L}\p{N}]/u.test(positiveMessage);
    const pickerOn = Boolean(!opts.offline && opts.router && settings.router.on);
    const total = loaded.reduce((n, l) => n + l.ix.n, 0);
    const waitStart = performance.now();
    const leftNow = () => opts.deadlineMs === void 0 ? Infinity : opts.deadlineMs - (performance.now() - t0) - PICKER_RENDER_RESERVE_MS;
    let vecs = [];
    let query = null;
    const cancelQuery = new AbortController();
    if (!negatedAll && !opts.offline && loaded.some((l) => l.receipt.vectors && "model" in l.receipt.vectors)) {
      const found = turnEmbedder(opts.runtime.paths.configFile, env);
      const t = "skip" in found || vectorFloor(found.embedder.model) !== null ? found : { skip: "unmeasured_model" };
      const report = { used: false, model: "skip" in t ? null : t.embedder.model, ms: 0, fallback: "skip" in t ? { code: t.skip } : null };
      base.vectors = report;
      if (!("skip" in t)) {
        vecs = loaded.map((l) => l.receipt.vectors && "model" in l.receipt.vectors ? readCatalogVectors(catalogFile(home, l.name, "vectors.bin"), l.receipt.catalog.catalog_hash, t.embedder.model) : null);
        if (!vecs.some(Boolean))
          report.fallback = { code: "stale_vectors" };
        else
          query = embedQuery(t.embedder, t.key, positiveMessage, Math.min(pickerOn ? routerTimeoutMs(input.harness, settings.router) / (total > PICKER_FULL_CATALOG_MAX ? 2 : 1) : VECTOR_WAIT_MS, leftNow() - VECTOR_DEADLINE_RESERVE_MS), cancelQuery.signal);
      }
      check();
    }
    const ngramTotalN = loaded.reduce((n, l) => n + (l.ix.hasNgrams ? l.ix.n : 0), 0);
    const multiStats = loaded.length > 1 ? getOrComputeMultiShardStats(loaded, total, ngramTotalN, check) : null;
    const shardTopLimit = opts.explainTarget !== void 0 ? void 0 : Math.max(64, (kEff + input.exclude.length + 16) * 4);
    const corpus = {
      totalN: total,
      ngramTotalN,
      ...multiStats ? {
        avg: multiStats.avg,
        refAvg: multiStats.refAvg,
        globalNgramBucketIdf: multiStats.globalNgramBucketIdf,
        globalNgramNormFor: (ix) => {
          const match = loaded.find((l) => l.ix === ix);
          return match ? multiStats.globalNgramNormBySha.get(`${match.name}:${match.receipt.catalog.catalog_hash}:${match.ix.n}`) ?? null : null;
        },
        globalPhraseIdfFor: (ix) => {
          const match = loaded.find((l) => l.ix === ix);
          return match ? multiStats.globalPhraseIdfBySha.get(`${match.name}:${match.receipt.catalog.catalog_hash}:${match.ix.n}`) ?? null : null;
        }
      } : {},
      ...shardTopLimit !== void 0 ? { topLimit: shardTopLimit } : {},
      dfOf(term) {
        let df = 0;
        for (const l of loaded) {
          const ti = l.ix.termIndex(term);
          if (ti >= 0)
            df += l.ix.df(ti);
        }
        return df;
      },
      ngramDfOf(bucket) {
        let df = 0;
        for (const l of loaded)
          if (l.ix.hasNgrams)
            df += l.ix.ngramDf(bucket);
        return df;
      }
    };
    const passesLexicalGate = (c, ratio, ngramSim, nDirect, directMatches, bodyOnly, nameHit) => {
      const gate = input.top_gate;
      if (gate === void 0 || gate <= 0)
        return true;
      if (ratio < gate)
        return false;
      if (!loaded[c].ix.hasNgrams)
        return true;
      const scale = gate / TOP_GATE_DEFAULT;
      if (bodyOnly && ratio < V4_GATE_BODY_ONLY_FLOOR * scale)
        return false;
      if (directMatches === 1) {
        if (nDirect >= V4_GATE_SINGLE_TERM_LONG_LEN) {
          if (ratio < V4_GATE_SINGLE_TERM_LONG_FLOOR * scale)
            return false;
        } else if (!(nameHit && nDirect <= 3) && ratio < V4_GATE_SINGLE_TERM_FLOOR * scale) {
          return false;
        }
      }
      const lenTerm = nDirect > V4_GATE_LEN_REF ? V4_GATE_LEN_SLOPE * Math.log(nDirect / V4_GATE_LEN_REF) : 0;
      const thr = (V4_GATE_BASE + V4_GATE_CATALOG_SLOPE * Math.log(Math.max(1, total / V4_GATE_CATALOG_REF)) + lenTerm) * scale;
      return ratio + V4_GATE_NGRAM_WEIGHT * ngramSim >= thr;
    };
    const uncappedCorpus = { ...corpus, topLimit: void 0 };
    const rankText = (text, precomputed) => loaded.map((l) => {
      const r = rankIndex(l.ix, text, check, corpus, precomputed);
      check();
      return r;
    });
    const hasNgramQualifying = (rs) => rs.some((r, c) => r.ranked.some((x) => {
      if (!(x.ngramSim > NGRAM_FLOOR))
        return false;
      if (input.top_gate === void 0)
        return x.ratio > 0;
      const gs = r.gateStats(x.doc);
      return passesLexicalGate(c, x.ratio, x.ngramSim, r.nDirect, gs.directMatches, gs.bodyOnly, gs.nameHit);
    }));
    let activeRankText = negatedAll ? "" : positiveMessage;
    let activeRankQuery = negatedAll ? { terms: [], intentText: "" } : positiveQuery;
    let ranks = rankText(activeRankText, activeRankQuery);
    const replenishTruncatedShards = (shardIndices) => {
      let didReplenish = false;
      const targets = shardIndices ?? ranks.map((r, i) => r.truncated ? i : -1).filter((i) => i >= 0);
      for (const c of targets) {
        if (!ranks[c]?.truncated)
          continue;
        ranks[c] = rankIndex(loaded[c].ix, activeRankText, check, uncappedCorpus, activeRankQuery);
        check();
        didReplenish = true;
      }
      return didReplenish;
    };
    let fallbackPrevProhibited = "";
    let fallbackPrevPositive = "";
    if (!negatedAll && !blockPrevMessage && ranks.every((r) => r.idfSum === 0) && !hasNgramQualifying(ranks) && input.previous_user_message?.trim()) {
      if (ranks.some((r) => r.truncated))
        replenishTruncatedShards();
    }
    if (!negatedAll && !blockPrevMessage && ranks.every((r) => r.idfSum === 0) && !hasNgramQualifying(ranks) && input.previous_user_message?.trim()) {
      const { text: prevPositive, prohibited: prevProhibited } = stripNegatedClausesDetailed(input.previous_user_message);
      const prevQuery = queryTermsWithIntent(prevPositive);
      const prevNegatedAll = prevPositive !== input.previous_user_message && prevQuery.terms.length === 0 && !/[$@\/][\p{L}\p{N}]/u.test(prevPositive);
      if (!prevNegatedAll) {
        activeRankText = prevPositive;
        activeRankQuery = prevQuery;
        ranks = rankText(prevPositive, prevQuery);
        fallbackPrevProhibited = prevProhibited;
        fallbackPrevPositive = prevPositive;
      }
    }
    const metaOf = (c, doc) => loaded[c].ix.meta(doc);
    const cos = loaded.map(() => null);
    const awaitVectors = async () => {
      if (!query)
        return;
      const q = await query;
      query = null;
      const report = base.vectors;
      report.ms = q.ms;
      if (!q.ok) {
        report.fallback = { code: q.code };
        return;
      }
      loaded.forEach((l, c) => {
        const v = vecs[c];
        if (!v)
          return;
        if (v.dims !== q.vector.length) {
          stampStale(home, l, "vectors_changed", settings.autoRebuild, opts.runtime);
          base.meta.index_stale = true;
          return;
        }
        const a = new Float64Array(l.ix.n).fill(-1);
        for (let d = 0; d < l.ix.n; d++) {
          const row = v.rows.get(metaOf(c, d).id);
          if (row)
            a[d] = cosine(row, q.vector);
        }
        cos[c] = a;
      });
      report.used = cos.some(Boolean);
      if (!report.used)
        report.fallback = { code: "stale_vectors" };
      check();
    };
    const floorFor = (base.vectors?.model ? vectorFloor(base.vectors.model) : null) ?? Infinity;
    const disabledPluginChecker = createDisabledClaudePluginChecker(loaded, opts.disabledClaudePlugins);
    const isDisabledPluginDoc = (c, doc) => (disabledPluginChecker?.(c, doc) ?? false) || isShadowedByLivePluginSibling(loaded[c], c, doc, disabledPluginChecker, check);
    const hiddenAll = [...opts.hidden ?? [], ...opts.runtime.hiddenSkills ?? []];
    const hostShadowedSet = expandStockSkillIds([...opts.hostShadowed ?? [], ...opts.runtime.hostShadowedSkills ?? []]);
    const hostShadowedReasons = opts.runtime.hostShadowedReasons || opts.hostShadowedReasons ? { ...opts.runtime.hostShadowedReasons ?? {}, ...opts.hostShadowedReasons ?? {} } : void 0;
    let revocationsSnap = opts.revocations;
    const getRevocations = () => {
      if (!revocationsSnap) {
        revocationsSnap = loadRevocationStore(home, {
          path: opts.callerScope?.revocations_path,
          maxAgeS: opts.callerScope?.revocations_max_age_s,
          authorityId: opts.callerScope?.authority_id,
          now: opts.now
        });
      }
      return revocationsSnap;
    };
    const lessonDecisionCache = /* @__PURE__ */ new Map();
    const lessonDecisionOf = (c, doc) => {
      const m = metaOf(c, doc);
      if (!m.les)
        return { allow: true, isLesson: false };
      const ck = `${c}:${doc}`;
      const cached = lessonDecisionCache.get(ck);
      if (cached)
        return cached;
      const dec = evaluateLessonBoundary(m, {
        callerScope: opts.callerScope,
        audience: opts.audience,
        revocations: getRevocations(),
        receipt: loaded[c].receipt,
        env,
        now: opts.now
      });
      lessonDecisionCache.set(ck, dec);
      return dec;
    };
    const isLessonDeniedDoc = (c, doc) => !lessonDecisionOf(c, doc).allow;
    const isHostShadowedDoc = (c, doc) => isTrustedHostShadowedSkill(metaOf(c, doc), loaded[c], hostShadowedSet);
    const isSuppressedDoc = (c, doc) => isDisabledPluginDoc(c, doc) || isHostShadowedDoc(c, doc) || isLessonDeniedDoc(c, doc);
    const shadowPred = isSuppressedDoc;
    const isShadowed = (id, c) => {
      const mId = id;
      for (let k = 0; k < c; k++) {
        if (findLiveDocInCatalog(loaded[k], k, mId, shadowPred, check) >= 0)
          return true;
      }
      return false;
    };
    const isProhibSuppressedDoc = (c, doc) => {
      if ((disabledPluginChecker?.(c, doc) ?? false) || isHostShadowedDoc(c, doc) || isLessonDeniedDoc(c, doc))
        return true;
      const m = metaOf(c, doc);
      const disp = displayPluginSkillId(m);
      if (isShadowed(disp, c))
        return m.id !== disp ? "exact_only" : true;
      if (isShadowedByLivePluginSibling(loaded[c], c, doc, disabledPluginChecker, check))
        return "exact_only";
      return false;
    };
    const prohibitedIds = extractProhibitedSkillIds(prohibitedNegations, positiveMessage, loaded, check, void 0, isProhibSuppressedDoc);
    if (fallbackPrevProhibited) {
      for (const id of extractProhibitedSkillIds(fallbackPrevProhibited, `${positiveMessage} ${fallbackPrevPositive}`, loaded, check, void 0, isProhibSuppressedDoc)) {
        prohibitedIds.add(id);
      }
    }
    const excluded = /* @__PURE__ */ new Set([...input.exclude, ...hiddenAll, ...prohibitedIds, ...opts.preloaded ?? []]);
    const offered = /* @__PURE__ */ new Map();
    let pick = null;
    if (pickerOn && !negatedAll) {
      const descriptions = loaded.map((l) => readPickerDescriptions(home, l));
      const offer = (c, doc) => {
        if (isSuppressedDoc(c, doc))
          return;
        const m = metaOf(c, doc);
        const dispId = displayPluginSkillId(m);
        if (!m.dep && !(others && m.aud) && !excluded.has(m.id) && !excluded.has(dispId) && !isShadowed(dispId, c) && !offered.has(dispId)) {
          offered.set(dispId, { c, doc });
        }
      };
      const fullCatalog = total <= PICKER_FULL_CATALOG_MAX;
      if (fullCatalog)
        loaded.forEach((l, c) => {
          for (let d = 0; d < l.ix.n; d++)
            offer(c, d);
        });
      else {
        await awaitVectors();
        selectPickerShortlist(loaded, ranks, cos, others, excluded, isShadowed, isSuppressedDoc, offer, () => offered.size, check);
        if (offered.size < PICKER_SHORTLIST && ranks.some((r) => r.truncated)) {
          replenishTruncatedShards();
          selectPickerShortlist(loaded, ranks, cos, others, excluded, isShadowed, isSuppressedDoc, offer, () => offered.size, check);
        }
      }
      const skills = [...offered].map(([id, { c, doc }]) => {
        const m = metaOf(c, doc);
        return { id, description: loaded[c].receipt.catalog.hints === "names_only" ? "" : descriptions[c]?.get(m.id) ?? descriptions[c]?.get(id) ?? m.summary };
      });
      const r0 = performance.now();
      const left = Math.max(0, (opts.deadlineMs ?? Infinity) - (performance.now() - t0) - PICKER_RENDER_RESERVE_MS);
      const wait = routerTimeoutMs(input.harness, settings.router) - (r0 - waitStart);
      const finalizeDeadlineMs = opts.deadlineMs === void 0 ? void 0 : t0 + opts.deadlineMs - PICKER_POST_SETTLE_RENDER_MS;
      const outcome = offered.size === 0 && !settings.router.invalid ? null : left < 1 || wait < 1 ? { ok: false, code: "timeout", model: settings.router.model, usd: 0 } : await pickSkills(home, input.message, skills, settings.router, Math.min(wait, left), env, opts.now, { cacheSystem: fullCatalog, cacheReceipt: state.picker_cache, onCacheReceipt: (r) => {
        cacheReceipt = r;
      }, budgetLedger: opts.adapters?.budgetLedger, pricing: opts.adapters?.pricing, configFile: opts.runtime.paths.configFile, finalizeDeadlineMs });
      base.router = !outcome ? { mode: "picker", answered_by: "words", model: settings.router.model, ms: 0, est_usd: 0, fallback: null } : { mode: "picker", answered_by: outcome.ok ? "picker" : "words", model: outcome.model, ms: Math.round(performance.now() - r0), est_usd: outcome.usd, fallback: outcome.ok ? null : { code: outcome.code } };
      check();
      if (outcome?.ok)
        pick = outcome;
    }
    if (pick && query) {
      cancelQuery.abort();
      query = null;
      base.vectors.fallback = { code: "not_needed" };
    }
    await awaitVectors();
    const nearHit = cos.some((a) => a?.some((x) => x >= floorFor));
    const normMsg = positiveMessage.normalize("NFKC").toLowerCase();
    const selectorCands = extractSelectorCandidates(normMsg);
    const exactDocs = loaded.map((l) => {
      if (selectorCands.length === 0)
        return [];
      const docs = [];
      const hitDocs = /* @__PURE__ */ new Set();
      for (const tok of selectorCands) {
        const ti = l.ix.termIndex(`${EXACT_NAME_PREFIX}${tok}`);
        if (ti < 0)
          continue;
        for (const d of l.ix._postingsView(ti).docs)
          if (!hitDocs.has(d)) {
            hitDocs.add(d);
            docs.push(d);
          }
      }
      return docs;
    });
    const scoredText = appActive ? stripInlineWorkspacePaths(fallbackPrevPositive || positiveMessage) : "";
    const userSkipChecks = appActive ? wantsSkipChecks(input.message) : false;
    const appEntryOf = (c, id) => {
      if (!appActive)
        return void 0;
      const sc = loaded[c].applicability;
      if (!sc)
        return void 0;
      return Object.prototype.hasOwnProperty.call(sc.skills, id) ? sc.skills[id] : void 0;
    };
    const tryBuildOptInHint = (reason, remBudget) => {
      if (!appActive || others || opts.allowOptInHint === false || !scoredText || negatedAll)
        return null;
      if (reason !== "no_match" && reason !== "weak_top_match")
        return null;
      if (budget === 0 || remBudget < 16)
        return null;
      const desc = opts.runtime.optInSetsDescriptor;
      if (!desc)
        return null;
      const hit = matchOptInSetDescriptor(desc, scoredText, {
        installedSets: new Set(opts.runtime.installedSets ?? []),
        alreadyHinted: new Set(state.hinted_sets ?? [])
      });
      if (!hit)
        return null;
      const cmdInfo = opts.runtime.optInSetCommands?.[hit.set];
      if (!cmdInfo?.command)
        return null;
      const rendered = renderOptInSetHintBlock({ set: hit.set, command: cmdInfo.command }, Math.min(BLOCK_TOKEN_CAP, remBudget));
      if (!rendered.block || rendered.tokens <= 0)
        return null;
      return {
        block: rendered.block,
        tokens: rendered.tokens,
        hint: {
          set: hit.set,
          representative_skill: hit.representative_skill,
          command: cmdInfo.command,
          ...cmdInfo.previewCommand ? { preview_command: cmdInfo.previewCommand } : {}
        }
      };
    };
    const fmByDoc = /* @__PURE__ */ new Map();
    const vetoes = [];
    const vetoByDoc = /* @__PURE__ */ new Map();
    const rescueByDoc = /* @__PURE__ */ new Map();
    let hadGatePassingVeto = false;
    if (appActive && !negatedAll && !pick && scoredText) {
      loaded.forEach((l, c) => {
        const sc = l.applicability;
        if (!sc)
          return;
        if (l.receipt.catalog.scope === "project" || l.receipt.catalog.hints === "names_only")
          return;
        for (const [skillId, entry] of Object.entries(sc.skills)) {
          if (!entry.failure_modes?.length)
            continue;
          if (!entry.trusted_bundled && entry.check_profile?.class === "mandatory_check")
            continue;
          const doc = l.ix.docOfId(skillId, check);
          if (doc < 0 || isSuppressedDoc(c, doc))
            continue;
          const m = metaOf(c, doc);
          const canon = canonicalPluginSkillId(m);
          if (m.dep || others && m.aud || excluded.has(m.id) || canon && excluded.has(canon) || isShadowed(displayPluginSkillId(m), c))
            continue;
          const ev = evaluateSkillApplicability(entry, scoredText, {
            explicit: false,
            directNameOrTriggerHit: false,
            userSkipChecks
          });
          if (!ev.vetoed && ev.failureMode?.rescueEligible) {
            rescueByDoc.set(`${c}:${doc}`, { c, doc, id: m.id, name: m.name, fm: ev.failureMode });
          }
        }
      });
    }
    const findLiveActiveSkill = (skillId, preferredCatalog) => {
      if (!appActive)
        return null;
      const hiddenAndExcluded = /* @__PURE__ */ new Set([...input.exclude, ...hiddenAll, ...prohibitedIds]);
      const order = [];
      if (preferredCatalog) {
        const prefIdx = loaded.findIndex((l) => l.name === preferredCatalog);
        if (prefIdx >= 0)
          order.push(prefIdx);
      }
      for (let c = 0; c < loaded.length; c++)
        if (!order.includes(c))
          order.push(c);
      for (const c of order) {
        const l = loaded[c];
        for (let d = 0; d < l.ix.n; d++) {
          if (isSuppressedDoc(c, d))
            continue;
          const m = metaOf(c, d);
          const dispId = displayPluginSkillId(m);
          if (dispId !== skillId && m.id !== skillId)
            continue;
          if (others && m.aud === 1)
            return null;
          if (hiddenAndExcluded.has(m.id) || hiddenAndExcluded.has(dispId))
            return null;
          if (isShadowed(dispId, c))
            continue;
          const entry = appEntryOf(c, m.id);
          const guardrails = extractSkillGuardrails(entry);
          return { c, doc: d, meta: m, catalog: l.name, guardrails };
        }
      }
      return null;
    };
    const tryBuildActiveTaskContinuity = (reason, remBudget) => {
      if (!appActive || !key || !liveActiveTask || liveActiveTask.status !== "active" || liveActiveTask.read_confirmed !== true || negatedAll)
        return null;
      const live = findLiveActiveSkill(liveActiveTask.skill_id, liveActiveTask.catalog);
      if (!live)
        return null;
      const guardrails = live.guardrails.length ? live.guardrails : liveActiveTask.guardrails ?? [];
      const dispId = displayPluginSkillId(live.meta);
      const namesOnly = Boolean(opts.namesOnly) || loaded[live.c].receipt.catalog.hints === "names_only";
      const lDec = lessonDecisionOf(live.c, live.doc);
      const vaulted = lDec.allow && lDec.isLesson && lDec.vaulted;
      const pathRoutedLocal = opts.pathRouted ?? effectivePathRouted(input.harness, opts.runtime);
      const rendered = renderActiveTaskContextBlock({
        id: dispId,
        ...!vaulted && live.meta.path ? { path: live.meta.path } : {},
        ...guardrails.length ? { guardrails } : {},
        readConfirmed: Boolean(liveActiveTask.read_confirmed),
        namesOnly
      }, {
        harness: input.harness,
        loadHint: opts.loadHint,
        readRoot: opts.readRoot,
        pathRouted: pathRoutedLocal,
        omitPaths: others,
        cap: Math.min(BLOCK_TOKEN_CAP, Math.max(0, remBudget))
      });
      if (!rendered.block)
        return null;
      const sug = {
        id: dispId,
        name: live.meta.name,
        score: 0,
        summary: namesOnly ? "" : live.meta.summary,
        reason: `active_task_continuity (${reason}; advisory only; does not grant execution authority)`,
        match_strength: "triggers",
        ...!vaulted && live.meta.path ? { path: live.meta.path } : {},
        ...lDec.allow && lDec.isLesson ? { rev: lDec.rev } : {},
        catalog: live.catalog,
        ...!namesOnly && live.meta.hdocs?.length ? { hardening_docs: live.meta.hdocs } : {}
      };
      const carriedConstraints = mergedActiveConstraints.length ? mergedActiveConstraints : liveActiveTask.constraints ?? [];
      const nextTask = {
        ...liveActiveTask,
        skill_id: dispId,
        catalog: live.catalog,
        turn: turnNo,
        updated_at: now,
        status: "active",
        ...guardrails.length ? { guardrails } : {},
        ...carriedConstraints.length ? { constraints: carriedConstraints } : {},
        ...liveActiveTask.topic_hashes?.length ? { topic_hashes: liveActiveTask.topic_hashes } : {},
        ...currentActorHash ? { actor_hash: currentActorHash } : {},
        audience: currentAudience
      };
      const rep = {
        id: dispId,
        catalog: live.catalog,
        status: "active",
        continuity_applied: true,
        advisory_only: true,
        grants_execution_authority: false,
        read_confirmed: Boolean(liveActiveTask.read_confirmed),
        ...guardrails.length ? { guardrails } : {},
        ...carriedConstraints.length ? { constraints: carriedConstraints } : {},
        reason
      };
      return {
        out: {
          ...base,
          budget_exhausted: false,
          block_reason: null,
          suggestions: [sug],
          block: rendered.block,
          block_tokens: rendered.tokens,
          deduped: [],
          active_task: rep,
          ...carriedConstraints.length ? { active_constraints: carriedConstraints, execution_authority: constraintViolationAttempt ? "none" : "inspect_only" } : {}
        },
        delta: {
          tokens: rendered.tokens,
          suggested: [],
          resuggested: [],
          active_task: nextTask,
          ...carriedConstraints.length ? { session_constraints: buildSessionConstraints(carriedConstraints, liveActiveTask.topic_hashes) } : {}
        }
      };
    };
    const finishNoMatch = (rem0) => {
      const noMatchBlockReason = strippedNonAction ? "weak_top_match" : "no_match";
      if (liveActiveTask?.status === "active") {
        if (isTransientTurn) {
          return finish({ ...base, no_skill: true, no_skill_reason: "no_match", block_reason: noMatchBlockReason }, { tokens: 0, suggested: [], resuggested: [] });
        }
        if (!negatedAll) {
          const contReason = taskLifecycleIntent === "retry" ? "retry_continuity" : isStatusQ ? "status_followup" : isAnaphoricFollowUp || isScheduledResume ? "contextual_followup" : null;
          if (contReason && liveActiveTask.skill_id) {
            const cont = tryBuildActiveTaskContinuity(contReason, rem0);
            if (cont)
              return finish(cont.out, cont.delta);
            if (persistentSessionConstraints.length > 0) {
              const keepTask = {
                ...liveActiveTask,
                turn: turnNo,
                updated_at: now,
                constraints: persistentSessionConstraints
              };
              return finish({
                ...base,
                no_skill: true,
                no_skill_reason: "no_match",
                block_reason: noMatchBlockReason,
                active_constraints: persistentSessionConstraints,
                execution_authority: constraintViolationAttempt ? "none" : "inspect_only"
              }, {
                tokens: 0,
                suggested: [],
                resuggested: [],
                active_task: keepTask,
                session_constraints: buildSessionConstraints(persistentSessionConstraints, liveActiveTask.topic_hashes)
              });
            }
            return finish({ ...base, no_skill: true, no_skill_reason: "no_match", block_reason: noMatchBlockReason }, { tokens: 0, suggested: [], resuggested: [] });
          }
        }
        if (persistentSessionConstraints.length > 0) {
          const shouldRefresh = relatesToActiveTask || turnConstraints.length > 0;
          const keepTask = shouldRefresh ? {
            ...liveActiveTask,
            turn: turnNo,
            updated_at: now,
            constraints: persistentSessionConstraints
          } : void 0;
          const keepSc = shouldRefresh ? buildSessionConstraints(persistentSessionConstraints, turnTopicHashes.length ? turnTopicHashes : liveActiveTask.topic_hashes) : void 0;
          return finish({
            ...base,
            no_skill: true,
            no_skill_reason: "no_match",
            block_reason: noMatchBlockReason,
            active_constraints: persistentSessionConstraints,
            execution_authority: constraintViolationAttempt || negatedAll ? "none" : "inspect_only"
          }, {
            tokens: 0,
            suggested: [],
            resuggested: [],
            ...keepTask ? { active_task: keepTask } : {},
            ...keepSc ? { session_constraints: keepSc } : {}
          });
        }
        const hintRes2 = strippedNonAction ? null : tryBuildOptInHint("no_match", rem0);
        if (hintRes2) {
          return finish({ ...base, no_skill: true, no_skill_reason: "no_match", block_reason: noMatchBlockReason, block: hintRes2.block, block_tokens: hintRes2.tokens, opt_in_hint: hintRes2.hint }, { tokens: hintRes2.tokens, suggested: [], resuggested: [], hinted_set: hintRes2.hint.set });
        }
        return finish({ ...base, no_skill: true, no_skill_reason: "no_match", block_reason: noMatchBlockReason }, { tokens: 0, suggested: [], resuggested: [] });
      }
      const crossFields = sessionConstraintFields(anyForeignScope, false, false);
      const clearExpiredTask = activeTaskExpired ? null : void 0;
      const clearExpiredPending = pendingTaskExpired ? null : void 0;
      let nextSc = sessionConstraintsExpired ? null : void 0;
      let constraintFields = {};
      if (appActive && key && !anyForeignScope && !isTransientTurn && persistentSessionConstraints.length > 0 && !isScheduledResume) {
        const carried = Boolean(liveSessionConstraints);
        if (turnConstraints.length > 0 || carried && relatesToActiveTask) {
          nextSc = buildSessionConstraints(persistentSessionConstraints, turnTopicHashes.length ? turnTopicHashes : liveSessionConstraints?.topic_hashes);
        }
        constraintFields = {
          active_constraints: persistentSessionConstraints,
          ...carried || negatedAll ? { execution_authority: constraintViolationAttempt || negatedAll ? "none" : "inspect_only" } : {}
        };
      }
      const expiredRep = activeTaskExpired && rawActiveTask ? {
        id: rawActiveTask.skill_id,
        catalog: rawActiveTask.catalog ?? null,
        status: "cancelled",
        continuity_applied: false,
        advisory_only: true,
        grants_execution_authority: false,
        read_confirmed: Boolean(rawActiveTask.read_confirmed),
        reason: "expired"
      } : void 0;
      const hintRes = strippedNonAction ? null : tryBuildOptInHint("no_match", rem0);
      if (hintRes) {
        return finish({ ...base, no_skill: true, no_skill_reason: "no_match", block_reason: noMatchBlockReason, block: hintRes.block, block_tokens: hintRes.tokens, opt_in_hint: hintRes.hint, ...crossFields, ...constraintFields, ...expiredRep ? { active_task: expiredRep } : {} }, {
          tokens: hintRes.tokens,
          suggested: [],
          resuggested: [],
          hinted_set: hintRes.hint.set,
          ...clearExpiredTask !== void 0 ? { active_task: clearExpiredTask } : {},
          ...clearExpiredPending !== void 0 ? { pending_task: clearExpiredPending } : {},
          ...nextSc !== void 0 ? { session_constraints: nextSc } : {}
        });
      }
      return finish({ ...base, no_skill: true, no_skill_reason: "no_match", block_reason: noMatchBlockReason, ...crossFields, ...constraintFields, ...expiredRep ? { active_task: expiredRep } : {} }, {
        tokens: 0,
        suggested: [],
        resuggested: [],
        ...clearExpiredTask !== void 0 ? { active_task: clearExpiredTask } : {},
        ...clearExpiredPending !== void 0 ? { pending_task: clearExpiredPending } : {},
        ...nextSc !== void 0 ? { session_constraints: nextSc } : {}
      });
    };
    if (ranks.some((r) => r.truncated) && ranks.every((r) => r.idfSum === 0) && !hasNgramQualifying(ranks)) {
      replenishTruncatedShards();
    }
    const noLexOrNgram = ranks.every((r) => r.idfSum === 0) && !hasNgramQualifying(ranks);
    if (!pick && noLexOrNgram && !nearHit && exactDocs.every((d) => d.length === 0) && rescueByDoc.size === 0) {
      return finishNoMatch(Math.max(0, budget - state.spent));
    }
    const cmpMetaTie = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || a.c - b.c;
    const near = (x) => cos[x.c] ? cos[x.c][x.doc] >= floorFor : false;
    const strengthOf = (x) => {
      if (x.explicit)
        return "named";
      if (x.picked)
        return "picked";
      const fields = ranks[x.c].matchedFields(x.doc).fields;
      return STRENGTH_FIELDS.find((f) => f !== "body" && fields[f]?.length) ?? (x.rescued ? "triggers" : near(x) ? "vector" : "body");
    };
    const floor = MATCH_STRENGTHS.indexOf(input.min_match_strength ?? "body");
    const window = [];
    const seen = /* @__PURE__ */ new Set();
    const admit = (x) => {
      if (isSuppressedDoc(x.c, x.doc))
        return;
      const m = metaOf(x.c, x.doc);
      const canon = canonicalPluginSkillId(m);
      if (seen.has(x.id) || canon && seen.has(canon))
        return;
      if (window.length < kEff && !excluded.has(x.id) && (!canon || !excluded.has(canon)) && (x.explicit || !m.dep) && !(others && m.aud) && MATCH_STRENGTHS.indexOf(strengthOf(x)) <= floor) {
        seen.add(x.id);
        if (canon)
          seen.add(canon);
        window.push(x);
      }
    };
    loaded.forEach((_, c) => {
      let checked = 0;
      for (const r of ranks[c].ranked) {
        if (window.length >= kEff)
          break;
        if (!ranks[c].nameHits.has(r.doc))
          continue;
        if ((++checked & 63) === 0)
          check();
        if (isSuppressedDoc(c, r.doc))
          continue;
        const m = metaOf(c, r.doc);
        if (!seen.has(m.id) && !isShadowed(displayPluginSkillId(m), c) && mentionsSkillNormalized(normMsg, m.id, m.name, m.ns))
          admit({ c, doc: r.doc, score: r.score, ratio: r.ratio, id: m.id, explicit: true });
      }
      for (const d of exactDocs[c]) {
        if (window.length >= kEff)
          break;
        if ((++checked & 63) === 0)
          check();
        if (isSuppressedDoc(c, d))
          continue;
        const m = metaOf(c, d);
        if (!seen.has(m.id) && !isShadowed(displayPluginSkillId(m), c) && mentionsSkillNormalized(normMsg, m.id, m.name, m.ns))
          admit({ c, doc: d, score: 0, ratio: 0, id: m.id, explicit: true });
      }
    });
    if (!pick && noLexOrNgram && !nearHit && window.length === 0 && rescueByDoc.size === 0) {
      return finishNoMatch(Math.max(0, budget - state.spent));
    }
    const checkApplicabilityForCandidate = (item, isPicker = false) => {
      if (!appActive)
        return true;
      const dk = `${item.c}:${item.doc}`;
      const r = ranks[item.c];
      const m = metaOf(item.c, item.doc);
      const gsPre = r.gateStats(item.doc);
      const directHit = r.nameHits.has(item.doc) || gsPre.nameOrTrigger;
      const weakBodyOnlyHit = isPicker ? false : !directHit && gsPre.bodyOnly && gsPre.directMatches <= 1;
      const appEntry = appEntryOf(item.c, item.id);
      let vetoReason;
      let vetoMatched;
      let mixedPreserved = false;
      if (appEntry) {
        const ev = evaluateSkillApplicability(appEntry, scoredText, {
          explicit: false,
          directNameOrTriggerHit: directHit,
          weakBodyOnlyHit,
          userSkipChecks
        });
        if (ev.failureMode)
          fmByDoc.set(dk, ev.failureMode);
        if (ev.mixedIntentPreserved)
          mixedPreserved = true;
        if (ev.vetoed) {
          vetoReason = ev.vetoReason;
          vetoMatched = ev.vetoMatched;
        }
      }
      if (!vetoReason && !mixedPreserved && scoredText) {
        const mf = isPicker ? null : r.matchedFields(item.doc);
        const matchedTerms = mf ? [...new Set(Object.values(mf.fields).flat())] : void 0;
        const nameOrTriggerTerms = mf ? [.../* @__PURE__ */ new Set([...mf.fields.name ?? [], ...mf.fields.triggers ?? []])] : void 0;
        const dc = evaluateCatalogDomainAndCommerceVeto({ id: displayPluginSkillId(m), name: m.name, summary: m.summary }, scoredText, {
          explicit: false,
          hasNameOrTriggerHit: isPicker ? true : directHit,
          ...nameOrTriggerTerms ? { nameOrTriggerTerms } : {},
          ...!isPicker ? { matchRatio: item.ratio } : {},
          hasFailureModeMatch: Boolean(fmByDoc.get(dk)?.strong),
          ...matchedTerms ? { matchedTerms } : {}
        });
        if (dc.vetoed) {
          vetoReason = dc.reason;
          vetoMatched = dc.matched;
        }
      }
      if (!vetoReason)
        return true;
      const gs = r.gateStats(item.doc);
      const wouldPassGate = Boolean(isPicker || item.rescued || (cos[item.c] ? near(item) : passesLexicalGate(item.c, item.ratio, r.ngramSimOf(item.doc), r.nDirect, gs.directMatches, gs.bodyOnly, gs.nameHit)));
      if (wouldPassGate)
        hadGatePassingVeto = true;
      const veto = {
        id: displayPluginSkillId(m),
        catalog: loaded[item.c].name,
        reason: vetoReason,
        ...vetoMatched?.length ? { matched: vetoMatched } : {},
        score: round4(item.score)
      };
      if (!vetoByDoc.has(dk)) {
        vetoByDoc.set(dk, veto);
        if (vetoes.length < 16)
          vetoes.push(veto);
      }
      return false;
    };
    if (appActive && scoredText) {
      for (const x of window) {
        if (!x.explicit)
          continue;
        const entry = appEntryOf(x.c, x.id);
        if (!entry)
          continue;
        const ev = evaluateSkillApplicability(entry, scoredText, { explicit: true });
        if (ev.failureMode)
          fmByDoc.set(`${x.c}:${x.doc}`, ev.failureMode);
      }
    }
    for (const id of pick?.ids ?? []) {
      const at = offered.get(id);
      const m = metaOf(at.c, at.doc);
      if (!seen.has(id) && !seen.has(m.id)) {
        const hit = ranks[at.c].ranked.find((r) => r.doc === at.doc);
        const cand = { ...at, score: hit?.score ?? 0, ratio: hit?.ratio ?? 0, id: m.id };
        if (!checkApplicabilityForCandidate(cand, true))
          continue;
        admit({ ...cand, explicit: false, picked: true });
      }
    }
    if (pick && window.length === 0 && pick.ids.length === 0)
      return finish({ ...base, no_skill: true, no_skill_reason: "no_match", block_reason: "no_match" }, { tokens: 0, suggested: [], resuggested: [] });
    const hasVectors = cos.some(Boolean);
    if (!pick && window.length < kEff) {
      if (hasVectors && ranks.some((r) => r.truncated))
        replenishTruncatedShards();
      const baseWindowSnapshot = [...window];
      const baseSeenSnapshot = new Set(seen);
      const baseVetoesLen = vetoes.length;
      const baseVetoKeys = new Set(vetoByDoc.keys());
      const baseFmKeys = new Set(fmByDoc.keys());
      const baseHadVeto = hadGatePassingVeto;
      for (let pass = 0; pass < 2; pass++) {
        if (pass === 1) {
          window.length = 0;
          window.push(...baseWindowSnapshot);
          seen.clear();
          for (const s of baseSeenSnapshot)
            seen.add(s);
          vetoes.length = baseVetoesLen;
          for (const k of [...vetoByDoc.keys()])
            if (!baseVetoKeys.has(k))
              vetoByDoc.delete(k);
          for (const k of [...fmByDoc.keys()])
            if (!baseFmKeys.has(k))
              fmByDoc.delete(k);
          hadGatePassingVeto = baseHadVeto;
        }
        let mergeChecked = 0;
        const lexEntries = [];
        const lexByKey = /* @__PURE__ */ new Map();
        loaded.forEach((_, c) => {
          for (const r of ranks[c].ranked) {
            if ((++mergeChecked & 255) === 0)
              check();
            if (isSuppressedDoc(c, r.doc))
              continue;
            const m = metaOf(c, r.doc);
            if (isShadowed(displayPluginSkillId(m), c))
              continue;
            const entry = { c, doc: r.doc, score: r.score, ratio: r.ratio, id: m.id, name: m.name };
            lexEntries.push(entry);
            lexByKey.set(`${c}:${r.doc}`, entry);
          }
        });
        if (appActive && rescueByDoc.size > 0) {
          const gateBase = Math.max(input.top_gate ?? TOP_GATE_DEFAULT, TOP_GATE_DEFAULT);
          for (const [dk, rc] of rescueByDoc) {
            const rescueRatio = round4(gateBase + 1e-4 + 1e-4 * Math.min(Math.max(0, rc.fm.matched.length - 2), 3));
            const rescueScore = round4(rescueRatio * 10);
            const existing = lexByKey.get(dk);
            if (existing) {
              if (existing.ratio < gateBase) {
                existing.ratio = rescueRatio;
                existing.score = Math.max(existing.score, rescueScore);
                existing.rescued = true;
              }
            } else {
              const added = { c: rc.c, doc: rc.doc, score: rescueScore, ratio: rescueRatio, id: rc.id, name: rc.name, rescued: true };
              lexEntries.push(added);
              lexByKey.set(dk, added);
            }
            fmByDoc.set(dk, rc.fm);
          }
        }
        if (loaded.length > 1 || loaded[0]?.ix.hasNgrams || appActive && rescueByDoc.size > 0) {
          const gateFloor = Math.max(input.top_gate ?? TOP_GATE_DEFAULT, TOP_GATE_DEFAULT);
          let maxNativeGateRatio = 0;
          if (appActive && rescueByDoc.size > 0) {
            for (const e of lexEntries) {
              if (e.rescued)
                continue;
              const r = ranks[e.c];
              const gs = r.gateStats(e.doc);
              if (cos[e.c] ? near(e) : passesLexicalGate(e.c, e.ratio, r.ngramSimOf(e.doc), r.nDirect, gs.directMatches, gs.bodyOnly, gs.nameHit)) {
                if (e.ratio > maxNativeGateRatio)
                  maxNativeGateRatio = e.ratio;
              }
            }
          }
          const nativePriorityFloor = maxNativeGateRatio > 0 ? Math.max(maxNativeGateRatio * 0.28, (input.top_gate ?? TOP_GATE_DEFAULT) * 0.25) : gateFloor;
          lexEntries.sort((a, b) => {
            const aNativePrio = !a.rescued && a.ratio >= nativePriorityFloor ? 1 : 0;
            const bNativePrio = !b.rescued && b.ratio >= nativePriorityFloor ? 1 : 0;
            if (bNativePrio !== aNativePrio)
              return bNativePrio - aNativePrio;
            return b.ratio - a.ratio || cmpMetaTie(a, b);
          });
        }
        check();
        const checkApplicabilityForItem = (item) => checkApplicabilityForCandidate(item, false);
        if (!hasVectors) {
          for (const item of lexEntries) {
            if (window.length >= kEff)
              break;
            if (seen.has(item.id))
              continue;
            if (!checkApplicabilityForItem(item))
              continue;
            admit({ c: item.c, doc: item.doc, score: item.score, ratio: item.ratio, id: item.id, explicit: false, ...item.rescued ? { rescued: true } : {} });
          }
        } else {
          const vecEntries = [];
          loaded.forEach((l, c) => {
            const a = cos[c];
            if (!a)
              return;
            for (let d = 0; d < l.ix.n; d++) {
              if ((++mergeChecked & 255) === 0)
                check();
              if (a[d] < floorFor)
                continue;
              if (isSuppressedDoc(c, d))
                continue;
              const m = metaOf(c, d);
              if (isShadowed(displayPluginSkillId(m), c))
                continue;
              vecEntries.push({ c, doc: d, cosVal: a[d], id: m.id, name: m.name });
            }
          });
          vecEntries.sort((a, b) => b.cosVal - a.cosVal || cmpMetaTie(a, b));
          check();
          const rrfMap = /* @__PURE__ */ new Map();
          lexEntries.forEach((item, i) => {
            rrfMap.set(`${item.c}:${item.doc}`, { ...item, rrf: 1 / (RRF_K + i) });
          });
          vecEntries.forEach((item, i) => {
            const k = `${item.c}:${item.doc}`;
            const add = 1 / (RRF_K + i);
            const prev = rrfMap.get(k);
            if (prev)
              prev.rrf += add;
            else
              rrfMap.set(k, { c: item.c, doc: item.doc, score: 0, ratio: 0, id: item.id, name: item.name, rrf: add });
          });
          const merged = [...rrfMap.values()].sort((a, b) => b.rrf - a.rrf || cmpMetaTie(a, b));
          for (const item of merged) {
            if (window.length >= kEff)
              break;
            if (seen.has(item.id))
              continue;
            if (!checkApplicabilityForItem(item))
              continue;
            admit({ c: item.c, doc: item.doc, score: item.score, ratio: item.ratio, id: item.id, explicit: false, ...item.rescued ? { rescued: true } : {} });
          }
        }
        if (pass === 0 && !hasVectors && ranks.some((r) => r.truncated)) {
          const nonExplicit = window.filter((x) => !x.explicit);
          const minNonExplicitRatio = nonExplicit.length > 0 ? Math.min(...nonExplicit.map((x) => x.ratio)) : Infinity;
          const competitive = ranks.map((r, c) => r.truncated && (window.length < kEff || (r.cutoffRatio ?? 0) >= minNonExplicitRatio - 1e-9) ? c : -1).filter((c) => c >= 0);
          if (competitive.length > 0 && replenishTruncatedShards(competitive))
            continue;
        }
        break;
      }
    }
    const explicitConfirmedSet = opts.confirmedSkills?.length ? new Set(opts.confirmedSkills.map((s) => s.trim()).filter(Boolean)) : null;
    const isSkillReadConfirmed = (x) => {
      if (opts.confirmedRead === true)
        return true;
      const dispId = displayPluginSkillId(metaOf(x.c, x.doc));
      if (explicitConfirmedSet && (explicitConfirmedSet.has(dispId) || explicitConfirmedSet.has(x.id)))
        return true;
      if (liveActiveTask?.status === "active" && liveActiveTask.read_confirmed === true && !activeTaskActorMismatch) {
        if (liveActiveTask.skill_id === dispId || liveActiveTask.skill_id === x.id)
          return true;
        if (liveActiveTask.confirmed_skills?.includes(dispId) || liveActiveTask.confirmed_skills?.includes(x.id))
          return true;
      }
      return false;
    };
    const isTrustedMandatoryCand = (x) => {
      if (!appActive)
        return false;
      const entry = appEntryOf(x.c, x.id);
      if (!entry?.trusted_bundled || entry.check_profile?.class !== "mandatory_check")
        return false;
      const namesOnly = Boolean(opts.namesOnly) || loaded[x.c].receipt.catalog.hints === "names_only";
      if (namesOnly || loaded[x.c].receipt.catalog.scope === "project")
        return false;
      return x.explicit || fmByDoc.has(`${x.c}:${x.doc}`);
    };
    const isConfirmedMandatoryCand = (x) => isTrustedMandatoryCand(x) && isSkillReadConfirmed(x);
    const strong = (x) => x.explicit || x.picked === true || x.rescued === true || ranks[x.c].matchedFields(x.doc).strong;
    const picked = [];
    const resuggested = [];
    const deduped = [];
    const dedupedDocs = /* @__PURE__ */ new Set();
    const dedupedCands = [];
    let checksResurfacedThisTurn = 0;
    let suppressedChecksCount = 0;
    let paced = false;
    if (budget > 0 && window.length && spentFrac >= 0.5 && !strong(window[0]))
      paced = true;
    if (!paced) {
      window.forEach((x, i) => {
        const dispId = displayPluginSkillId(metaOf(x.c, x.doc));
        const last = state.last[dispId] ?? state.last[x.id];
        if (last !== void 0) {
          let again = x.explicit || i === 0 && strong(x) && turnNo - last >= RESUGGEST_AFTER_TURNS && !state.again[dispId] && !state.again[x.id];
          let checkResurface = false;
          if (!again && isConfirmedMandatoryCand(x)) {
            const fm = fmByDoc.get(`${x.c}:${x.doc}`);
            const seenFms = state.checks_seen?.[dispId] ?? state.checks_seen?.[x.id] ?? [];
            if (fm && !seenFms.includes(fm.id)) {
              if (seenFms.length === 0) {
                again = true;
                checkResurface = true;
              } else if ((state.checks_resurfaced ?? 0) + checksResurfacedThisTurn < MANDATORY_CHECK_RESURFACE_CAP) {
                again = true;
                checkResurface = true;
                checksResurfacedThisTurn += 1;
              } else {
                suppressedChecksCount += 1;
              }
            }
          }
          if (!again) {
            deduped.push(dispId);
            dedupedDocs.add(`${x.c}:${x.doc}`);
            dedupedCands.push(x);
            return;
          }
          if (!x.explicit && !checkResurface)
            resuggested.push(dispId);
        }
        picked.push(x);
      });
    }
    const passesGate = (x) => {
      if (x.rescued)
        return true;
      if (cos[x.c])
        return near(x);
      const r = ranks[x.c];
      const gs = r.gateStats(x.doc);
      return passesLexicalGate(x.c, x.ratio, r.ngramSimOf(x.doc), r.nDirect, gs.directMatches, gs.bodyOnly, gs.nameHit);
    };
    let gated = false;
    if (!pick && input.top_gate !== void 0 && input.top_gate > 0 && picked.length > 0) {
      const hasExplicit = picked.some((x) => x.explicit);
      const primaryPassing = picked.filter((x) => x.explicit || passesGate(x));
      if (primaryPassing.length === 0) {
        gated = true;
        picked.length = 0;
      } else {
        const topRatio = Math.max(...primaryPassing.map((x) => x.ratio));
        const secFloor = Math.max(topRatio * 0.28, input.top_gate * 0.25);
        const kept = picked.filter((x) => x.explicit || passesGate(x) || !hasExplicit && x.ratio >= secFloor);
        picked.splice(0, picked.length, ...kept);
      }
    }
    const isEligibleProject = (x) => loaded[x.c].receipt.catalog.scope === "project" && x.ratio >= 0.25;
    if (!gated && !pick && !hasVectors && picked.some(isEligibleProject)) {
      const boostKey = (x) => x.ratio + (isEligibleProject(x) ? 0.25 : 0);
      picked.sort((a, b) => {
        if (a.explicit !== b.explicit)
          return a.explicit ? -1 : 1;
        if (a.explicit && b.explicit)
          return 0;
        const d = boostKey(b) - boostKey(a);
        if (d !== 0)
          return d;
        const ma = metaOf(a.c, a.doc);
        const mb = metaOf(b.c, b.doc);
        return cmpMetaTie({ c: a.c, name: ma.name, id: ma.id }, { c: b.c, name: mb.name, id: mb.id });
      });
    }
    const remaining = Math.max(0, budget - state.spent);
    const buildPrimarySuggestion = (x, namesOnly, extraComposedFor) => {
      const m = metaOf(x.c, x.doc);
      const fields = ranks[x.c].matchedFields(x.doc).fields;
      const match_strength = strengthOf(x);
      const ngramSim = ranks[x.c].ngramSimOf(x.doc);
      const words = [
        reasonText(fields),
        ngramSim > NGRAM_FLOOR ? `ngram: ${ngramSim.toFixed(2)}` : "",
        near(x) ? `meaning: cosine ${cos[x.c][x.doc].toFixed(3)}` : ""
      ].filter(Boolean).join("; ");
      const lDec = lessonDecisionOf(x.c, x.doc);
      const vaulted = lDec.allow && lDec.isLesson && lDec.vaulted;
      const baseReason = x.explicit ? `named in the turn; ${m.dep ? `deprecated${m.rep ? `, use ${m.rep} instead` : ""}; ` : ""}${words}` : x.picked ? "picked by the model picker" : words;
      const fm = appActive ? fmByDoc.get(`${x.c}:${x.doc}`) : void 0;
      const reason = fm ? formatFailureModeReason(fm, baseReason) : baseReason;
      return {
        id: displayPluginSkillId(m),
        name: m.name,
        score: round4(x.score),
        summary: namesOnly ? "" : m.summary,
        reason,
        match_strength,
        ...!vaulted && m.path ? { path: m.path } : {},
        ...lDec.allow && lDec.isLesson ? { rev: lDec.rev } : {},
        catalog: loaded[x.c].name,
        ...extraComposedFor?.length ? { composed_for: extraComposedFor } : {},
        ...!namesOnly && m.hdocs?.length ? { hardening_docs: m.hdocs } : {}
      };
    };
    const composeExcluded = /* @__PURE__ */ new Set([...input.exclude, ...prohibitedIds]);
    const composePreloaded = new Set((opts.preloaded ?? []).filter((id) => !prohibitedIds.has(id)));
    const isProhibitedTarget = prohibitedIds.size > 0 ? (m) => prohibitedIds.has(m.id) || prohibitedIds.has(displayPluginSkillId(m)) : void 0;
    if (!gated && !pick && !settings.compose.disabled && picked.length >= 2) {
      promoteComposingParents({
        loaded,
        picked,
        config: settings.compose,
        harness: input.harness,
        others,
        excluded: composeExcluded,
        hidden: new Set(hiddenAll),
        ...hostShadowedSet.size ? { hostShadowed: hostShadowedSet } : {},
        ...hostShadowedReasons ? { hostShadowedReasons } : {},
        rebuildCommandPrefix: opts.runtime.rebuildCommandPrefix,
        preloaded: composePreloaded,
        ...isProhibitedTarget ? { isProhibitedTarget } : {},
        namesOnly: Boolean(opts.namesOnly),
        depLast: state.dep_last,
        check,
        onInternalError: (e) => logUnexpected(home, opts.runtime.hostVersion, e),
        ...disabledPluginChecker ? { isDisabledPluginDoc: disabledPluginChecker } : {},
        lessonDecisionOf
      });
    }
    const legacyDiagnostics = [];
    if (!settings.compose.disabled && picked.length > 0) {
      for (const x of picked) {
        const l = loaded[x.c];
        if (hasDiskComposesOnLegacyIndex(l, x.doc)) {
          l.stale = l.stale ?? "composes_missing";
          stampStale(home, l, "composes_missing", settings.autoRebuild && !opts.offline, opts.runtime);
          base.meta.index_stale = true;
          const cmd = catalogRebuildCommand(l.receipt, opts.runtime.rebuildCommandPrefix);
          legacyDiagnostics.push({
            code: "composes_missing",
            catalog: l.name,
            parent: x.id,
            fix: composeFixFor("composes_missing", void 0, cmd)
          });
        }
      }
    }
    const allowOptionalChild = appActive && scoredText ? (childMeta, c) => {
      const entry = appEntryOf(c, childMeta.id);
      if (!entry?.anti_triggers?.length)
        return true;
      const ev = evaluateSkillApplicability(entry, scoredText, { explicit: false, directNameOrTriggerHit: false, userSkipChecks });
      return !ev.vetoed;
    } : void 0;
    const mandatoryPicked = appActive ? picked.filter(isConfirmedMandatoryCand) : [];
    const advisoryPicked = mandatoryPicked.length > 0 ? picked.filter((x) => !isConfirmedMandatoryCand(x)) : picked;
    const checksSurfaced = [];
    let mandatoryBlock = "";
    let mandatoryTokens = 0;
    let mandatoryKeptSuggestions = [];
    const pathRouted = opts.pathRouted ?? effectivePathRouted(input.harness, opts.runtime);
    let block = "";
    let blockTokens = 0;
    let exhausted = false;
    let suggestions = [];
    let keptPrimaryIds = [];
    let keptDepOnlyIds = [];
    const keptDocs = /* @__PURE__ */ new Set();
    let skipCommit = false;
    let composeReport;
    let advRenderedComposed = null;
    let advRenderedFlat = null;
    if (mandatoryPicked.length > 0) {
      const mItems = mandatoryPicked.map((x) => {
        const m = metaOf(x.c, x.doc);
        const entry = appEntryOf(x.c, x.id);
        const fm = fmByDoc.get(`${x.c}:${x.doc}`);
        const namesOnly = Boolean(opts.namesOnly) || loaded[x.c].receipt.catalog.hints === "names_only";
        return {
          id: displayPluginSkillId(m),
          label: manifestLabelForCheck(entry, fm?.id),
          ...m.path ? { path: m.path } : {},
          ...entry.check_profile?.gate_ids?.length ? { gate_ids: entry.check_profile.gate_ids } : {},
          trusted_bundled: Boolean(entry.trusted_bundled),
          namesOnly,
          scope: loaded[x.c].receipt.catalog.scope,
          readConfirmed: true
        };
      });
      const mCap = Math.min(BLOCK_TOKEN_CAP, remaining);
      let mRes = renderMandatoryChecksBlock(mItems, {
        harness: input.harness,
        loadHint: opts.loadHint,
        readRoot: opts.readRoot,
        pathRouted,
        omitPaths: others,
        cap: mCap,
        suppressedCount: suppressedChecksCount,
        confirmed: true
      });
      const namedMandatory = mandatoryPicked.filter((x) => x.explicit);
      if (budget > 0 && mRes.keptIds.length === 0 && namedMandatory.length > 0) {
        const namedSet = new Set(namedMandatory.map((x) => displayPluginSkillId(metaOf(x.c, x.doc))));
        mRes = renderMandatoryChecksBlock(mItems.filter((it) => namedSet.has(it.id)), {
          harness: input.harness,
          loadHint: opts.loadHint,
          readRoot: opts.readRoot,
          pathRouted,
          omitPaths: others,
          cap: BLOCK_TOKEN_CAP,
          suppressedCount: suppressedChecksCount,
          confirmed: true
        });
      }
      if (budget === 0 || remaining === 0 || mandatoryPicked.length > 0 && mRes.keptIds.length === 0 && remaining < BLOCK_TOKEN_CAP) {
        exhausted = true;
      }
      mandatoryBlock = mRes.block;
      mandatoryTokens = mRes.tokens;
      const keptMSet = new Set(mRes.keptIds);
      for (const x of mandatoryPicked) {
        const dispId = displayPluginSkillId(metaOf(x.c, x.doc));
        if (!keptMSet.has(dispId))
          continue;
        keptDocs.add(`${x.c}:${x.doc}`);
        keptPrimaryIds.push(dispId);
        mandatoryKeptSuggestions.push(buildPrimarySuggestion(x, false));
        const fm = fmByDoc.get(`${x.c}:${x.doc}`);
        const entry = appEntryOf(x.c, x.id);
        const fmId = fm?.id ?? entry?.failure_modes?.[0]?.id ?? "default";
        checksSurfaced.push([dispId, fmId]);
      }
    }
    const advisoryCap = mandatoryTokens > 0 ? Math.max(0, (input.harness === "openclaw" ? Math.min(BLOCK_TOKEN_CAP, remaining, OPENCLAW_MANDATORY_TOKEN_TARGET) : Math.min(BLOCK_TOKEN_CAP, remaining)) - mandatoryTokens - 2) : Math.min(BLOCK_TOKEN_CAP, remaining);
    const hasComposablePicked = !settings.compose.disabled && advisoryPicked.some((x) => Boolean(metaOf(x.c, x.doc).cmp?.length));
    if (hasComposablePicked && (advisoryCap > 0 || mandatoryTokens === 0)) {
      const exp = expandComposedSkills({
        loaded,
        picked: advisoryPicked,
        config: settings.compose,
        harness: input.harness,
        others,
        excluded: composeExcluded,
        hidden: new Set(hiddenAll),
        ...hostShadowedSet.size ? { hostShadowed: hostShadowedSet } : {},
        ...hostShadowedReasons ? { hostShadowedReasons } : {},
        rebuildCommandPrefix: opts.runtime.rebuildCommandPrefix,
        preloaded: composePreloaded,
        ...isProhibitedTarget ? { isProhibitedTarget } : {},
        namesOnly: Boolean(opts.namesOnly),
        depLast: state.dep_last,
        check,
        onInternalError: (e) => logUnexpected(home, opts.runtime.hostVersion, e),
        ...disabledPluginChecker ? { isDisabledPluginDoc: disabledPluginChecker } : {},
        lessonDecisionOf,
        ...allowOptionalChild ? { allowOptionalChild } : {},
        beforeExpandPrimary: opts.beforeExpandCompose
      });
      skipCommit = exp.timedOut;
      if (exp.legacyChildren.length > 0) {
        const seenLegacy = /* @__PURE__ */ new Set();
        for (const lc of exp.legacyChildren) {
          const l = loaded[lc.c];
          const lk = `${l.name}:${lc.parent}`;
          if (seenLegacy.has(lk))
            continue;
          seenLegacy.add(lk);
          l.stale = l.stale ?? "composes_missing";
          stampStale(home, l, "composes_missing", settings.autoRebuild && !opts.offline, opts.runtime);
          base.meta.index_stale = true;
          const cmd = catalogRebuildCommand(l.receipt, opts.runtime.rebuildCommandPrefix);
          legacyDiagnostics.push({
            code: "composes_missing",
            catalog: l.name,
            parent: lc.parent,
            fix: composeFixFor("composes_missing", void 0, cmd)
          });
        }
      }
      let usedGroups = exp.groups;
      let usedComposedCap = advisoryCap;
      let rg = renderBlockGroups(usedGroups, { harness: input.harness, loadHint: opts.loadHint, readRoot: opts.readRoot, pathRouted, cap: usedComposedCap, canonicalPathBudget: appActive });
      if (mandatoryTokens === 0) {
        exhausted = budget === 0 || remaining === 0 || exp.groups.length > 0 && rg.keptGroups === 0 && remaining < BLOCK_TOKEN_CAP;
        const namedGroups = exp.groups.filter((g) => g.explicit);
        if (budget > 0 && rg.keptGroups === 0 && namedGroups.length > 0) {
          usedGroups = namedGroups;
          usedComposedCap = BLOCK_TOKEN_CAP;
          rg = renderBlockGroups(usedGroups, { harness: input.harness, loadHint: opts.loadHint, readRoot: opts.readRoot, pathRouted, cap: usedComposedCap, canonicalPathBudget: appActive });
        }
      }
      block = mandatoryBlock && rg.block ? `${mandatoryBlock}

${rg.block}` : mandatoryBlock || rg.block;
      blockTokens = block ? estimateTokens(block) : 0;
      const renderDiagnostics = [];
      const groupReports = exp.groupReports.map((gr) => ({ ...gr, required_children: [...gr.required_children], optional_children: [...gr.optional_children] }));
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
      if (rg.droppedOptionalIds.length > 0) {
        const droppedSet = new Set(rg.droppedOptionalIds);
        for (const rep of groupReports) {
          const removed = rep.optional_children.filter((id) => droppedSet.has(id));
          if (removed.length > 0) {
            rep.optional_children = rep.optional_children.filter((id) => !droppedSet.has(id));
            if (rep.status === "runnable")
              rep.status = "optional_omitted";
            for (const id of removed)
              renderDiagnostics.push({ code: "compose_optional_dropped", parent: rep.primary, child: id, detail: "block_cap" });
          }
        }
      }
      const pickedById = new Map(advisoryPicked.map((x) => [x.id, x]));
      const pickedByKey = new Map(advisoryPicked.map((x) => [`${x.c}:${x.doc}`, x]));
      const advSuggestions = rg.keptLines.map((line) => {
        const primary = line.recordKey ? pickedByKey.get(line.recordKey) : pickedById.get(line.id);
        if (primary) {
          keptPrimaryIds.push(displayPluginSkillId(metaOf(primary.c, primary.doc)));
          keptDocs.add(`${primary.c}:${primary.doc}`);
          return buildPrimarySuggestion(primary, line.namesOnly, line.composedBy);
        }
        const cm = exp.childMetaById.get(line.id) ?? [...exp.childMetaById.values()].find((v) => line.recordKey === `${v.c}:${v.doc}`);
        const dispChildId = displayPluginSkillId(cm.meta);
        keptDepOnlyIds.push(dispChildId);
        keptDocs.add(`${cm.c}:${cm.doc}`);
        const parents = line.composedBy ?? cm.composedFor;
        const mode = line.composeMode ?? cm.mode;
        const cDec = lessonDecisionOf(cm.c, cm.doc);
        const cVaulted = cDec.allow && cDec.isLesson && cDec.vaulted;
        return {
          id: dispChildId,
          name: cm.meta.name,
          score: 0,
          summary: line.namesOnly ? "" : cm.meta.summary,
          reason: `composed (${mode}) by ${parents.join(", ")}`,
          match_strength: "composed",
          ...!cVaulted && cm.meta.path ? { path: cm.meta.path } : {},
          ...cDec.allow && cDec.isLesson ? { rev: cDec.rev } : {},
          catalog: cm.catalog,
          composed_for: parents,
          compose_mode: mode,
          ...!line.namesOnly && line.sections?.length ? { sections: line.sections } : {},
          ...!line.namesOnly && line.role ? { role: line.role } : {},
          ...!line.namesOnly && cm.meta.hdocs?.length ? { hardening_docs: cm.meta.hdocs } : {}
        };
      });
      suggestions = [...mandatoryKeptSuggestions, ...advSuggestions];
      const depLinesText = rg.keptLines.filter((l) => !(l.recordKey ? pickedByKey.has(l.recordKey) : pickedById.has(l.id))).map((l) => suggestionLine(l, input.harness, void 0, pathRouted ? { includePath: true } : void 0)).join("\n");
      const composeBlockTokens = depLinesText ? Math.min(rg.tokens, estimateTokens(depLinesText)) : 0;
      composeReport = {
        groups: groupReports,
        diagnostics: [...legacyDiagnostics, ...exp.diagnostics, ...renderDiagnostics],
        block_tokens: composeBlockTokens,
        evicted_primaries: rg.evictedPrimaries,
        body_tokens_estimated: exp.bodyTokensEstimated,
        ...exp.error ? { error: exp.error } : {}
      };
      advRenderedComposed = {
        groups: usedGroups.slice(0, rg.keptGroups),
        keptLines: rg.keptLines,
        childMetaById: exp.childMetaById,
        groupReports,
        diagnostics: [...legacyDiagnostics, ...exp.diagnostics, ...renderDiagnostics],
        bodyTokensEstimated: exp.bodyTokensEstimated,
        ...exp.error ? { error: exp.error } : {},
        cap: usedComposedCap,
        pickedById,
        pickedByKey
      };
    } else {
      const lines = advisoryPicked.map((x) => {
        const m = metaOf(x.c, x.doc);
        const namesOnly = Boolean(opts.namesOnly) || loaded[x.c].receipt.catalog.hints === "names_only";
        const lDec = lessonDecisionOf(x.c, x.doc);
        const isLes = lDec.allow && lDec.isLesson;
        const vaulted = isLes && lDec.vaulted;
        return { id: displayPluginSkillId(m), name: m.name, summary: m.summary, ...!vaulted && m.path ? { path: m.path } : {}, ...isLes ? { rev: lDec.rev, ...vaulted ? { vaulted: true } : {} } : {}, namesOnly, ...!namesOnly && m.hdocs?.length ? { hardeningDocs: m.hdocs } : {}, recordKey: `${x.c}:${x.doc}` };
      });
      let usedFlatCap = advisoryCap;
      let r = usedFlatCap > 0 && lines.length > 0 ? renderBlock(lines, { harness: input.harness, loadHint: opts.loadHint, readRoot: opts.readRoot, pathRouted, cap: usedFlatCap, canonicalPathBudget: appActive }) : { block: "", tokens: 0, kept: 0 };
      if (mandatoryTokens === 0) {
        exhausted = budget === 0 || remaining === 0 || advisoryPicked.length > 0 && r.kept === 0 && remaining < BLOCK_TOKEN_CAP;
        const named = advisoryPicked.filter((x) => x.explicit).length;
        if (budget > 0 && r.kept === 0 && named > 0) {
          usedFlatCap = BLOCK_TOKEN_CAP;
          r = renderBlock(lines.slice(0, named), { harness: input.harness, loadHint: opts.loadHint, readRoot: opts.readRoot, pathRouted, cap: usedFlatCap, canonicalPathBudget: appActive });
        }
      }
      const kept = advisoryPicked.slice(0, r.kept);
      block = mandatoryBlock && r.block ? `${mandatoryBlock}

${r.block}` : mandatoryBlock || r.block;
      blockTokens = block ? estimateTokens(block) : 0;
      for (const x of kept)
        keptDocs.add(`${x.c}:${x.doc}`);
      keptPrimaryIds = [...keptPrimaryIds, ...kept.map((x) => displayPluginSkillId(metaOf(x.c, x.doc)))];
      suggestions = [...mandatoryKeptSuggestions, ...kept.map((x, idx) => buildPrimarySuggestion(x, lines[idx].namesOnly))];
      if (kept.length > 0) {
        advRenderedFlat = { kept, lines: lines.slice(0, kept.length), cap: usedFlatCap };
      }
      if (settings.compose.explicitlyDisabled || settings.compose.invalid !== null) {
        composeReport = {
          disabled: true,
          ...settings.compose.invalid ? { config_invalid: settings.compose.invalid } : {},
          groups: [],
          diagnostics: settings.compose.invalid ? [{ code: "compose_config_invalid", fix: composeFixFor("compose_config_invalid"), detail: settings.compose.invalid }] : [],
          block_tokens: 0,
          evicted_primaries: []
        };
      } else {
        const keptComposable = !settings.compose.disabled ? kept.filter((x) => (loaded[x.c].receipt.catalog.composes ?? 0) > 0) : [];
        const evictedComposable = !settings.compose.disabled ? advisoryPicked.slice(r.kept).filter((x) => (loaded[x.c].receipt.catalog.composes ?? 0) > 0) : [];
        if (legacyDiagnostics.length > 0 || keptComposable.length > 0 || evictedComposable.length > 0) {
          composeReport = {
            groups: keptComposable.map((x) => ({
              primary: displayPluginSkillId(metaOf(x.c, x.doc)),
              status: "runnable",
              required_children: [],
              optional_children: []
            })),
            diagnostics: legacyDiagnostics,
            block_tokens: 0,
            evicted_primaries: evictedComposable.map((x) => displayPluginSkillId(metaOf(x.c, x.doc)))
          };
        }
      }
    }
    const domainAbstainedBeforeStructural = suggestions.length === 0 && appActive && hadGatePassingVeto && !exhausted;
    const preStructuralHadStrongNewSkill = Boolean(suggestions.length > 0 && liveActiveTask?.skill_id && suggestions[0].id !== liveActiveTask.skill_id && (suggestions[0].match_strength === "named" || suggestions[0].match_strength === "name" || suggestions[0].match_strength === "triggers"));
    const willApplyContinuity = Boolean(appActive && key && !anyForeignScope && !negatedAll && !mandatoryTokens && liveActiveTask?.status === "active" && liveActiveTask.read_confirmed === true && !isTransientTurn && liveActiveTask.skill_id && !window.some((x) => x.explicit && displayPluginSkillId(metaOf(x.c, x.doc)) !== liveActiveTask.skill_id) && (taskLifecycleIntent === "retry" || isStatusQ || (isAnaphoricFollowUp || isScheduledResume) && !domainAbstainedBeforeStructural && !preStructuralHadStrongNewSkill));
    let structuralPrunedAny = false;
    const structuralEnabled = resolveStructuralDisambiguatorEnabled({
      appActive,
      explicitOption: opts.structuralDisambiguator,
      harness: input.harness,
      minMatchStrength: input.min_match_strength,
      env
    });
    if (structuralEnabled && !pick && scoredText && !willApplyContinuity && (advRenderedFlat !== null || advRenderedComposed !== null)) {
      const advStart = mandatoryKeptSuggestions.length;
      const advPairs = [];
      if (advRenderedFlat) {
        for (let i = 0; i < advRenderedFlat.kept.length; i++) {
          const cand = advRenderedFlat.kept[i];
          const sug = suggestions[advStart + i];
          if (sug)
            advPairs.push({ cand, sug, dk: `${cand.c}:${cand.doc}` });
        }
      } else if (advRenderedComposed) {
        for (let i = 0; i < advRenderedComposed.keptLines.length; i++) {
          const line = advRenderedComposed.keptLines[i];
          const cand = line.recordKey ? advRenderedComposed.pickedByKey.get(line.recordKey) : advRenderedComposed.pickedById.get(line.id);
          const sug = suggestions[advStart + i];
          if (cand && sug)
            advPairs.push({ cand, sug, dk: `${cand.c}:${cand.doc}` });
        }
      }
      const maxBandRatio = STRUCTURAL_DISAMBIGUATOR_CONFIG.ambiguityBand.maxScoreRatio;
      const needInspect = advPairs.some(({ cand, sug }) => !cand.explicit && !cand.picked && !cand.rescued && sug.match_strength !== "named" && sug.match_strength !== "composed" && sug.match_strength !== "picked" && cand.ratio < maxBandRatio);
      if (needInspect) {
        const structuralQueryGroups = extractStructuralQueryGroups(scoredText);
        const droppedAdvKeys = /* @__PURE__ */ new Set();
        const droppedAdvIds = /* @__PURE__ */ new Set();
        for (const { cand, sug, dk } of advPairs) {
          if (cand.explicit || cand.picked || cand.rescued)
            continue;
          if (sug.match_strength === "named" || sug.match_strength === "composed" || sug.match_strength === "picked")
            continue;
          if (cand.ratio >= maxBandRatio)
            continue;
          const feat = inspectStructuralCandidate(loaded[cand.c].ix, cand.doc, structuralQueryGroups, {
            score: cand.score,
            ratio: cand.ratio,
            reason: sug.reason,
            corpus,
            ngramSim: ranks[cand.c].ngramSimOf(cand.doc)
          });
          if (isStructurallyWeakSupport(sug, feat)) {
            droppedAdvKeys.add(dk);
            droppedAdvIds.add(sug.id);
            const veto = {
              id: sug.id,
              catalog: loaded[cand.c].name,
              reason: "structural_weak_support",
              matched: [
                `ratio=${round4(feat.ratio)}`,
                `meta=${feat.nMeta}/${feat.nQ}`,
                `any=${feat.nAny}/${feat.nQ}`,
                `mCov=${round4(feat.mCov)}`,
                `aCov=${round4(feat.aCov)}`
              ]
            };
            if (!vetoByDoc.has(dk)) {
              vetoByDoc.set(dk, veto);
              if (vetoes.length < 16)
                vetoes.push(veto);
            }
            hadGatePassingVeto = true;
          }
        }
        if (droppedAdvKeys.size > 0) {
          structuralPrunedAny = true;
          const mandatoryDocKeys = /* @__PURE__ */ new Set();
          if (mandatoryKeptSuggestions.length > 0) {
            const keptMIdSet = new Set(mandatoryKeptSuggestions.map((s) => s.id));
            for (const x of mandatoryPicked) {
              if (keptMIdSet.has(displayPluginSkillId(metaOf(x.c, x.doc)))) {
                mandatoryDocKeys.add(`${x.c}:${x.doc}`);
              }
            }
          }
          if (advRenderedFlat) {
            const survivingKept = [];
            const survivingLines = [];
            const survivingAdvSuggestions = [];
            for (let i = 0; i < advRenderedFlat.kept.length; i++) {
              const x = advRenderedFlat.kept[i];
              if (droppedAdvKeys.has(`${x.c}:${x.doc}`))
                continue;
              survivingKept.push(x);
              survivingLines.push(advRenderedFlat.lines[i]);
              survivingAdvSuggestions.push(suggestions[advStart + i]);
            }
            const r2 = survivingLines.length > 0 ? renderBlock(survivingLines, {
              harness: input.harness,
              loadHint: opts.loadHint,
              readRoot: opts.readRoot,
              pathRouted,
              cap: advRenderedFlat.cap,
              canonicalPathBudget: appActive
            }) : { block: "", tokens: 0, kept: 0 };
            const kept2 = survivingKept.slice(0, r2.kept);
            block = mandatoryBlock && r2.block ? `${mandatoryBlock}

${r2.block}` : mandatoryBlock || r2.block;
            blockTokens = block ? estimateTokens(block) : 0;
            keptDocs.clear();
            for (const mk of mandatoryDocKeys)
              keptDocs.add(mk);
            for (const x of kept2)
              keptDocs.add(`${x.c}:${x.doc}`);
            keptPrimaryIds = [
              ...mandatoryKeptSuggestions.map((s) => s.id),
              ...kept2.map((x) => displayPluginSkillId(metaOf(x.c, x.doc)))
            ];
            suggestions = [...mandatoryKeptSuggestions, ...survivingAdvSuggestions.slice(0, r2.kept)];
            if (composeReport && !composeReport.disabled) {
              const keptIdSet = new Set(keptPrimaryIds);
              composeReport = {
                ...composeReport,
                groups: composeReport.groups.filter((g) => keptIdSet.has(g.primary))
              };
              if (composeReport.groups.length === 0 && composeReport.diagnostics.length === 0 && composeReport.evicted_primaries.length === 0) {
                composeReport = void 0;
              }
            }
          } else if (advRenderedComposed) {
            const lineKeyOf = (l) => l.recordKey ? `${l.id}\0${l.recordKey}` : l.id;
            const origRenderedLineKeys = /* @__PURE__ */ new Set();
            const origKeptChildForParent = /* @__PURE__ */ new Set();
            for (const l of advRenderedComposed.keptLines) {
              const lk = lineKeyOf(l);
              origRenderedLineKeys.add(lk);
              if (!l.composedBy?.length)
                continue;
              for (const parentId of l.composedBy) {
                origKeptChildForParent.add(`${parentId}\0${lk}`);
              }
            }
            const pruneGroupChildren = (children, reachableIds, allowDropOptional) => {
              const keptIdx = /* @__PURE__ */ new Set();
              const keptParents = /* @__PURE__ */ new Map();
              let changed = true;
              while (changed) {
                changed = false;
                for (let i = 0; i < children.length; i++) {
                  if (keptIdx.has(i))
                    continue;
                  const c = children[i];
                  const lk = lineKeyOf(c);
                  if (!origRenderedLineKeys.has(lk))
                    continue;
                  if (allowDropOptional && c.composeMode === "optional" && (c.recordKey && droppedAdvKeys.has(c.recordKey) || droppedAdvIds.has(c.id))) {
                    continue;
                  }
                  const parents = (c.composedBy ?? []).filter((p) => reachableIds.has(p) && origKeptChildForParent.has(`${p}\0${lk}`));
                  if (parents.length === 0)
                    continue;
                  keptIdx.add(i);
                  keptParents.set(i, parents);
                  reachableIds.add(c.id);
                  changed = true;
                }
              }
              const out2 = [];
              for (let i = 0; i < children.length; i++) {
                if (!keptIdx.has(i))
                  continue;
                const c = children[i];
                const parents = keptParents.get(i);
                out2.push(parents.length === (c.composedBy?.length ?? 0) ? c : { ...c, composedBy: parents });
              }
              return out2;
            };
            const survivingGroups = [];
            for (const g of advRenderedComposed.groups) {
              const pk = g.primary.recordKey;
              if (pk && droppedAdvKeys.has(pk))
                continue;
              if (!pk && droppedAdvIds.has(g.primary.id))
                continue;
              const reachableIds = /* @__PURE__ */ new Set([g.primary.id]);
              const requiredChildren = pruneGroupChildren(g.requiredChildren, reachableIds, false);
              const optionalChildren = pruneGroupChildren(g.optionalChildren, reachableIds, true);
              survivingGroups.push({
                ...g,
                requiredChildren,
                optionalChildren
              });
            }
            const rg2 = survivingGroups.length > 0 ? renderBlockGroups(survivingGroups, {
              harness: input.harness,
              loadHint: opts.loadHint,
              readRoot: opts.readRoot,
              pathRouted,
              cap: advRenderedComposed.cap,
              canonicalPathBudget: appActive
            }) : { block: "", tokens: 0, keptGroups: 0, keptLines: [], evictedPrimaries: [], droppedOptionalIds: [], blockCapDeferredPrimaries: [] };
            block = mandatoryBlock && rg2.block ? `${mandatoryBlock}

${rg2.block}` : mandatoryBlock || rg2.block;
            blockTokens = block ? estimateTokens(block) : 0;
            keptDocs.clear();
            for (const mk of mandatoryDocKeys)
              keptDocs.add(mk);
            keptPrimaryIds = mandatoryKeptSuggestions.map((s) => s.id);
            keptDepOnlyIds = [];
            const advSuggestions2 = rg2.keptLines.map((line) => {
              const rawPrimary = line.recordKey ? advRenderedComposed.pickedByKey.get(line.recordKey) : advRenderedComposed.pickedById.get(line.id);
              const primary = rawPrimary && !droppedAdvKeys.has(`${rawPrimary.c}:${rawPrimary.doc}`) && !droppedAdvIds.has(line.id) ? rawPrimary : void 0;
              if (primary) {
                keptPrimaryIds.push(displayPluginSkillId(metaOf(primary.c, primary.doc)));
                keptDocs.add(`${primary.c}:${primary.doc}`);
                return buildPrimarySuggestion(primary, line.namesOnly, line.composedBy);
              }
              const cm = advRenderedComposed.childMetaById.get(line.id) ?? [...advRenderedComposed.childMetaById.values()].find((v) => line.recordKey === `${v.c}:${v.doc}`);
              const dispChildId = displayPluginSkillId(cm.meta);
              keptDepOnlyIds.push(dispChildId);
              keptDocs.add(`${cm.c}:${cm.doc}`);
              const parents = line.composedBy ?? cm.composedFor;
              const mode = line.composeMode ?? cm.mode;
              const cDec = lessonDecisionOf(cm.c, cm.doc);
              const cVaulted = cDec.allow && cDec.isLesson && cDec.vaulted;
              return {
                id: dispChildId,
                name: cm.meta.name,
                score: 0,
                summary: line.namesOnly ? "" : cm.meta.summary,
                reason: `composed (${mode}) by ${parents.join(", ")}`,
                match_strength: "composed",
                ...!cVaulted && cm.meta.path ? { path: cm.meta.path } : {},
                ...cDec.allow && cDec.isLesson ? { rev: cDec.rev } : {},
                catalog: cm.catalog,
                composed_for: parents,
                compose_mode: mode,
                ...!line.namesOnly && line.sections?.length ? { sections: line.sections } : {},
                ...!line.namesOnly && line.role ? { role: line.role } : {},
                ...!line.namesOnly && cm.meta.hdocs?.length ? { hardening_docs: cm.meta.hdocs } : {}
              };
            });
            suggestions = [...mandatoryKeptSuggestions, ...advSuggestions2];
            const survivingGroupByPrimary = new Map(survivingGroups.slice(0, rg2.keptGroups).map((g) => [g.primary.id, g]));
            const depLinesText2 = rg2.keptLines.filter((l) => {
              const rawP = l.recordKey ? advRenderedComposed.pickedByKey.get(l.recordKey) : advRenderedComposed.pickedById.get(l.id);
              const isSurvivingP = Boolean(rawP && !droppedAdvKeys.has(`${rawP.c}:${rawP.doc}`) && !droppedAdvIds.has(l.id));
              return !isSurvivingP;
            }).map((l) => suggestionLine(l, input.harness, void 0, pathRouted ? { includePath: true } : void 0)).join("\n");
            const composeBlockTokens2 = depLinesText2 ? Math.min(rg2.tokens, estimateTokens(depLinesText2)) : 0;
            const keptPrimaryIdSet = new Set(keptPrimaryIds);
            const droppedOptSet2 = new Set(rg2.droppedOptionalIds);
            const keptGroupReports = advRenderedComposed.groupReports.filter((gr) => keptPrimaryIdSet.has(gr.primary)).map((gr) => {
              const sg = survivingGroupByPrimary.get(gr.primary);
              if (!sg)
                return gr;
              const keepReqIds = new Set(sg.requiredChildren.map((c) => c.id));
              const keepOptIds = new Set(sg.optionalChildren.filter((c) => !droppedOptSet2.has(c.id)).map((c) => c.id));
              return {
                ...gr,
                required_children: gr.required_children.filter((id) => keepReqIds.has(id)),
                optional_children: gr.optional_children.filter((id) => keepOptIds.has(id))
              };
            });
            if (keptGroupReports.length > 0 || advRenderedComposed.diagnostics.length > 0 || rg2.evictedPrimaries.length > 0) {
              composeReport = {
                groups: keptGroupReports,
                diagnostics: advRenderedComposed.diagnostics,
                block_tokens: composeBlockTokens2,
                evicted_primaries: rg2.evictedPrimaries,
                body_tokens_estimated: advRenderedComposed.bodyTokensEstimated,
                ...advRenderedComposed.error ? { error: advRenderedComposed.error } : {}
              };
            } else {
              composeReport = void 0;
            }
          }
        }
      }
    }
    const domainAbstained = suggestions.length === 0 && appActive && hadGatePassingVeto && !exhausted;
    let activeTaskReport;
    let nextActiveTaskDelta;
    let nextPendingTaskDelta;
    let nextSessionConstraintsDelta;
    let turnActiveConstraints;
    let turnExecutionAuthority;
    const buildPendingTask = (constraintsForPending) => {
      const candidates = [];
      const seenIds = /* @__PURE__ */ new Set();
      for (const sug of suggestions) {
        if (candidates.length >= 8)
          break;
        if (seenIds.has(sug.id))
          continue;
        seenIds.add(sug.id);
        const live = findLiveActiveSkill(sug.id, sug.catalog);
        const isMand = live ? Boolean(appEntryOf(live.c, live.meta.id)?.trusted_bundled && appEntryOf(live.c, live.meta.id)?.check_profile?.class === "mandatory_check" && loaded[live.c].receipt.catalog.scope !== "project" && !(Boolean(opts.namesOnly) || loaded[live.c].receipt.catalog.hints === "names_only")) : false;
        candidates.push({
          skill_id: sug.id,
          ...sug.catalog ? { catalog: sug.catalog } : {},
          ...live?.guardrails.length ? { guardrails: live.guardrails } : {},
          ...isMand ? { mandatory_check: true } : {}
        });
      }
      if (candidates.length === 0)
        return null;
      return {
        candidates,
        turn: turnNo,
        updated_at: now,
        ttl_ms: input.active_task_ttl_ms ?? ACTIVE_TASK_TTL_MS,
        ...constraintsForPending.length ? { constraints: constraintsForPending } : {},
        ...turnTopicHashes.length ? { topic_hashes: turnTopicHashes } : {},
        ...currentActorHash ? { actor_hash: currentActorHash } : {},
        audience: currentAudience
      };
    };
    if (appActive && key) {
      if (anyForeignScope) {
        if (crossUserRestrictiveConstraints.length > 0) {
          turnActiveConstraints = crossUserRestrictiveConstraints;
          turnExecutionAuthority = "none";
        }
      } else if (!negatedAll) {
        const explicitOtherSkill = window.some((x) => x.explicit && displayPluginSkillId(metaOf(x.c, x.doc)) !== liveActiveTask?.skill_id);
        const hasStrongNewSkill = suggestions.length > 0 && suggestions[0].id !== liveActiveTask?.skill_id && (suggestions[0].match_strength === "named" || suggestions[0].match_strength === "name" || suggestions[0].match_strength === "triggers");
        if (liveActiveTask?.status === "active") {
          if (isTransientTurn) {
            nextActiveTaskDelta = void 0;
          } else {
            const contReason = !mandatoryTokens && !explicitOtherSkill && liveActiveTask.skill_id ? taskLifecycleIntent === "retry" ? "retry_continuity" : isStatusQ ? "status_followup" : (isAnaphoricFollowUp || isScheduledResume) && !domainAbstained && !hasStrongNewSkill && !preStructuralHadStrongNewSkill && !structuralPrunedAny ? "contextual_followup" : null : null;
            const isGenuineTopicChange = Boolean(suggestions.length > 0 && suggestions[0].id !== liveActiveTask.skill_id && !liveActiveTask.confirmed_skills?.includes(suggestions[0].id) && !isStatusQ && (explicitOtherSkill || hasStrongNewSkill && !constraintViolationAttempt && !isAnaphoricFollowUp && !isAnaphoricContAttempt && !activeTopicOverlap));
            if (contReason) {
              const cont = tryBuildActiveTaskContinuity(contReason, remaining);
              if (cont) {
                suggestions = cont.out.suggestions;
                block = cont.out.block;
                blockTokens = cont.out.block_tokens;
                deduped.length = 0;
                exhausted = false;
                keptPrimaryIds = [];
                keptDepOnlyIds = [];
                activeTaskReport = cont.out.active_task;
                nextActiveTaskDelta = cont.delta.active_task;
                if (cont.delta.session_constraints)
                  nextSessionConstraintsDelta = cont.delta.session_constraints;
                if (cont.out.active_constraints?.length) {
                  turnActiveConstraints = cont.out.active_constraints;
                  turnExecutionAuthority = cont.out.execution_authority;
                }
              } else if (persistentSessionConstraints.length > 0) {
                turnActiveConstraints = persistentSessionConstraints;
                turnExecutionAuthority = constraintViolationAttempt ? "none" : "inspect_only";
                nextActiveTaskDelta = { ...liveActiveTask, turn: turnNo, updated_at: now, constraints: persistentSessionConstraints };
                nextSessionConstraintsDelta = buildSessionConstraints(persistentSessionConstraints, liveActiveTask.topic_hashes);
              }
            } else if (isGenuineTopicChange) {
              nextActiveTaskDelta = null;
              nextPendingTaskDelta = buildPendingTask(turnConstraints) ?? null;
              nextSessionConstraintsDelta = turnConstraints.length > 0 ? buildSessionConstraints(turnConstraints, turnTopicHashes) : liveSessionConstraints ? null : void 0;
              if (turnConstraints.length)
                turnActiveConstraints = turnConstraints;
              activeTaskReport = {
                id: liveActiveTask.skill_id,
                catalog: liveActiveTask.catalog ?? null,
                status: "cancelled",
                continuity_applied: false,
                advisory_only: true,
                grants_execution_authority: false,
                read_confirmed: true,
                reason: "topic_switched"
              };
            } else if (suggestions.length > 0 && (suggestions[0].id === liveActiveTask.skill_id || liveActiveTask.confirmed_skills?.includes(suggestions[0].id))) {
              const topSug = suggestions[0];
              const topLive = findLiveActiveSkill(topSug.id, topSug.catalog);
              const gr = topLive?.guardrails ?? [];
              const keepC = persistentSessionConstraints;
              const mergedCohort = [.../* @__PURE__ */ new Set([...liveActiveTask.cohort_skills ?? [], ...suggestions.map((s) => s.id)])].slice(0, 8);
              nextActiveTaskDelta = {
                ...liveActiveTask,
                turn: turnNo,
                updated_at: now,
                ...gr.length ? { guardrails: gr } : {},
                ...keepC.length ? { constraints: keepC } : {},
                ...mergedCohort.length ? { cohort_skills: mergedCohort } : {}
              };
              if (keepC.length) {
                nextSessionConstraintsDelta = buildSessionConstraints(keepC, turnTopicHashes.length ? turnTopicHashes : liveActiveTask.topic_hashes);
                turnActiveConstraints = keepC;
                if (constraintViolationAttempt || isStatusQ) {
                  turnExecutionAuthority = constraintViolationAttempt ? "none" : "inspect_only";
                }
              }
            } else if (persistentSessionConstraints.length > 0) {
              turnActiveConstraints = persistentSessionConstraints;
              turnExecutionAuthority = constraintViolationAttempt ? "none" : "inspect_only";
              if (relatesToActiveTask || turnConstraints.length > 0) {
                nextActiveTaskDelta = {
                  ...liveActiveTask,
                  turn: turnNo,
                  updated_at: now,
                  constraints: persistentSessionConstraints
                };
                nextSessionConstraintsDelta = buildSessionConstraints(persistentSessionConstraints, turnTopicHashes.length ? turnTopicHashes : liveActiveTask.topic_hashes);
              }
              if (suggestions.length > 0 && !isScheduledResume) {
                nextPendingTaskDelta = buildPendingTask(persistentSessionConstraints) ?? void 0;
              }
            } else if (suggestions.length > 0 && !isScheduledResume) {
              nextPendingTaskDelta = buildPendingTask(turnConstraints) ?? void 0;
              if (turnConstraints.length) {
                turnActiveConstraints = turnConstraints;
                nextSessionConstraintsDelta = buildSessionConstraints(turnConstraints, turnTopicHashes);
              }
            }
          }
        } else {
          if (activeTaskExpired && rawActiveTask) {
            nextActiveTaskDelta = null;
            activeTaskReport = {
              id: rawActiveTask.skill_id,
              catalog: rawActiveTask.catalog ?? null,
              status: "cancelled",
              continuity_applied: false,
              advisory_only: true,
              grants_execution_authority: false,
              read_confirmed: Boolean(rawActiveTask.read_confirmed),
              reason: "expired"
            };
          }
          if (pendingTaskExpired)
            nextPendingTaskDelta = null;
          if (sessionConstraintsExpired)
            nextSessionConstraintsDelta = null;
          if (!isTransientTurn && !isScheduledResume) {
            const topSug = suggestions[0];
            const isConstraintTopicChange = Boolean(liveSessionConstraints && topSug && !isStatusQ && topSug.id !== livePendingTask?.candidates[0]?.skill_id && (topSug.match_strength === "named" || topSug.match_strength === "name" || topSug.match_strength === "triggers") && !constraintViolationAttempt && !isAnaphoricFollowUp && !isAnaphoricContAttempt && !activeTopicOverlap);
            if (isConstraintTopicChange) {
              nextPendingTaskDelta = buildPendingTask(turnConstraints) ?? nextPendingTaskDelta;
              nextSessionConstraintsDelta = turnConstraints.length > 0 ? buildSessionConstraints(turnConstraints, turnTopicHashes) : null;
              if (turnConstraints.length)
                turnActiveConstraints = turnConstraints;
            } else {
              if (suggestions.length > 0) {
                nextPendingTaskDelta = buildPendingTask(persistentSessionConstraints) ?? nextPendingTaskDelta;
              }
              if (persistentSessionConstraints.length > 0) {
                turnActiveConstraints = persistentSessionConstraints;
                if (liveSessionConstraints) {
                  turnExecutionAuthority = constraintViolationAttempt ? "none" : "inspect_only";
                }
                if (turnConstraints.length > 0 || relatesToActiveTask) {
                  nextSessionConstraintsDelta = buildSessionConstraints(persistentSessionConstraints, turnTopicHashes.length ? turnTopicHashes : liveSessionConstraints?.topic_hashes);
                }
              }
            }
          }
        }
      } else if (!isTransientTurn && persistentSessionConstraints.length > 0) {
        turnActiveConstraints = persistentSessionConstraints;
        turnExecutionAuthority = "none";
        if (liveActiveTask?.status === "active") {
          if (turnConstraints.length > 0) {
            nextActiveTaskDelta = {
              ...liveActiveTask,
              turn: turnNo,
              updated_at: now,
              constraints: persistentSessionConstraints
            };
            nextSessionConstraintsDelta = buildSessionConstraints(persistentSessionConstraints, turnTopicHashes.length ? turnTopicHashes : liveActiveTask.topic_hashes);
          }
        } else if (!isScheduledResume && (turnConstraints.length > 0 || relatesToActiveTask)) {
          nextSessionConstraintsDelta = buildSessionConstraints(persistentSessionConstraints, turnTopicHashes.length ? turnTopicHashes : liveSessionConstraints?.topic_hashes);
        }
      }
    }
    const blockReason = suggestions.length ? null : exhausted ? "budget_exhausted" : domainAbstained ? "domain_abstained" : gated ? "weak_top_match" : paced ? "paced" : composeReport?.error ? "error" : window.length ? "deduped" : "filtered";
    let optInHint;
    let hintedSet;
    if (suggestions.length === 0 && !block && blockReason === "weak_top_match") {
      const hintRes = tryBuildOptInHint(blockReason, remaining);
      if (hintRes) {
        block = hintRes.block;
        blockTokens = hintRes.tokens;
        optInHint = hintRes.hint;
        hintedSet = hintRes.hint.set;
      }
    }
    const out = {
      ...base,
      ...domainAbstained ? { no_skill: true, no_skill_reason: "domain_abstained" } : {},
      budget_exhausted: exhausted,
      block_reason: blockReason,
      suggestions,
      block,
      block_tokens: blockTokens,
      deduped,
      ...composeReport ? { compose: composeReport } : {},
      ...appActive && vetoes.length > 0 ? { vetoes } : {},
      ...optInHint ? { opt_in_hint: optInHint } : {},
      ...activeTaskReport ? { active_task: activeTaskReport } : {},
      ...turnActiveConstraints?.length ? { active_constraints: turnActiveConstraints } : {},
      ...turnExecutionAuthority ? { execution_authority: turnExecutionAuthority } : {}
    };
    let explain;
    if (opts.explainTarget !== void 0) {
      const target = opts.explainTarget;
      let found = null;
      let displayFallback = null;
      let suppressedFallback = null;
      loaded.forEach((l, c) => {
        if (found || displayFallback)
          return;
        for (let d = 0; d < l.ix.n; d++) {
          const m = l.ix.meta(d);
          if (others && m.aud === 1 || isLessonDeniedDoc(c, d))
            continue;
          if (m.id === target) {
            if (!isSuppressedDoc(c, d)) {
              found = { c, doc: d };
              break;
            }
            if (!suppressedFallback)
              suppressedFallback = { c, doc: d };
          } else if (!displayFallback && l.receipt.catalog.source.kind === "claude_plugins" && !isSuppressedDoc(c, d) && displayPluginSkillId(m) === target) {
            displayFallback = { c, doc: d };
          }
        }
      });
      if (!found)
        found = displayFallback ?? suppressedFallback;
      const f = found;
      const pos = f ? ranks[f.c].ranked.findIndex((x) => x.doc === f.doc) : -1;
      const skip = loaded.map((l) => l.receipt.catalog.skipped.find((s) => s.id === target && !(s.path && /[\\/]lessons[\\/]vault[\\/]/.test(s.path)))).find(Boolean);
      const fKey = f ? `${f.c}:${f.doc}` : null;
      let explainVeto = fKey ? vetoByDoc.get(fKey) : void 0;
      let explainFm = fKey ? fmByDoc.get(fKey) : void 0;
      if (appActive && f && scoredText && !explainVeto && !explainFm) {
        const entry = appEntryOf(f.c, metaOf(f.c, f.doc).id);
        if (entry) {
          const fGs = ranks[f.c].gateStats(f.doc);
          const fDirectHit = ranks[f.c].nameHits.has(f.doc) || fGs.nameOrTrigger;
          const ev = evaluateSkillApplicability(entry, scoredText, {
            explicit: false,
            directNameOrTriggerHit: fDirectHit,
            weakBodyOnlyHit: !fDirectHit && fGs.bodyOnly && fGs.directMatches <= 1,
            userSkipChecks
          });
          if (ev.failureMode)
            explainFm = ev.failureMode;
          if (ev.vetoed) {
            explainVeto = {
              id: displayPluginSkillId(metaOf(f.c, f.doc)),
              catalog: loaded[f.c].name,
              reason: ev.vetoReason,
              ...ev.vetoMatched?.length ? { matched: ev.vetoMatched } : {}
            };
          }
        }
      }
      explain = {
        target,
        indexed: Boolean(f),
        catalog: f ? loaded[f.c].name : null,
        rank: pos >= 0 ? pos + 1 : null,
        score: pos >= 0 ? round4(ranks[f.c].ranked[pos].score) : null,
        fields: f ? ranks[f.c].matchedFields(f.doc).fields : {},
        excluded: excluded.has(target) || Boolean(f && (excluded.has(metaOf(f.c, f.doc).id) || isHostShadowedDoc(f.c, f.doc) || (() => {
          const c = canonicalPluginSkillId(metaOf(f.c, f.doc));
          return c !== null && excluded.has(c);
        })())),
        deduped: deduped.includes(target) || Boolean(f && dedupedDocs.has(`${f.c}:${f.doc}`)),
        in_block: suggestions.some((s) => s.id === target) || Boolean(f && keptDocs.has(`${f.c}:${f.doc}`)),
        skip_reason: skip?.reason ?? null,
        session: key ? { turn: state.turn, spent: state.spent, budget, remaining } : null,
        ...f && cos[f.c] ? { vector: { cosine: round4(cos[f.c][f.doc]), floor: floorFor } } : {},
        ...explainVeto ? { veto: explainVeto } : {},
        ...explainFm ? { failure_mode: { id: explainFm.id, invariant: explainFm.invariant, matched: explainFm.matched } } : {}
      };
    }
    return finish(out, {
      tokens: blockTokens,
      suggested: keptPrimaryIds,
      resuggested: resuggested.filter((id) => keptPrimaryIds.includes(id)),
      ...keptDepOnlyIds.length ? { dep_suggested: keptDepOnlyIds } : {},
      ...checksSurfaced.length ? { checks_surfaced: checksSurfaced } : {},
      ...checksResurfacedThisTurn > 0 ? { checks_resurfaced_inc: checksResurfacedThisTurn } : {},
      ...hintedSet ? { hinted_set: hintedSet } : {},
      ...nextActiveTaskDelta !== void 0 ? { active_task: nextActiveTaskDelta } : {},
      ...nextPendingTaskDelta !== void 0 ? { pending_task: nextPendingTaskDelta } : {},
      ...nextSessionConstraintsDelta !== void 0 ? { session_constraints: nextSessionConstraintsDelta } : {},
      ...skipCommit ? { skipCommit: true } : {}
    }, explain);
  } finally {
    source.done(loaded);
  }
}

export {
  STRUCTURAL_DISAMBIGUATOR_CONFIG,
  resolveStructuralDisambiguatorEnabled,
  extractStructuralQueryGroups,
  inspectStructuralCandidate,
  isInStructuralAmbiguityBand,
  isStructurallyWeakSupport,
  SCHEMA_VERSION,
  extractProhibitedSkillIds,
  MESSAGE_CAP_BYTES,
  RESUGGEST_AFTER_TURNS,
  capUtf8,
  normalizeTurnInput,
  openCatalogIndex,
  errorTurnOutput,
  resolveSkills,
  runTurn
};
