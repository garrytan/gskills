import {
  CJK_SLUG_CHARS,
  acquireLease,
  releaseLease,
  releaseLeaseAsync,
  tryAcquireLeaseAsync
} from "./chunk-UPOZWWT2.js";
import {
  logsDir,
  sessionsDir
} from "./chunk-TAJTC4PK.js";
import {
  ResolverError,
  formatCliPrefix
} from "./chunk-KHFIKT6P.js";
import {
  ensureDir,
  readBounded,
  writeFileDurable
} from "./chunk-DJ35NZBS.js";

// dist/resolver/tokenize.js
var TOKENIZER_ID = "gbrain-skill-lex-v2";
var WORD_SPLIT = /[^\p{L}\p{N}]+/u;
var HAS_CJK = new RegExp(`[${CJK_SLUG_CHARS}]`);
var CJK_SEGMENTS = new RegExp(`[${CJK_SLUG_CHARS}]+|[^${CJK_SLUG_CHARS}]+`, "g");
var ASCII_ALNUM = /^[A-Za-z0-9]+$/;
var PLURAL_ALLCAPS = /^[A-Z]{2,}s$/;
var CAMEL_PARTS = /[A-Z]+(?=[A-Z][a-z]|\d|$)|[A-Z]?[a-z]+|\d+/g;
var HAS_LOWER = /[a-z]/;
var HAS_UPPER = /[A-Z]/;
var STOPWORDS = new Set("a an the and or of to for in on at by with my me is it be this that from as are was were i you your we our us can could would should will do does did have has had not no so if then than but about into over up out what which who how when where why please just also any all some them they their there here its am been being after before without within between through during very really much more most each every other another let might must shall onto".split(" "));
var NON_PLURAL_S_WORDS = /* @__PURE__ */ new Set([
  "news",
  "status",
  "alias",
  "canvas",
  "focus",
  "bonus",
  "virus",
  "atlas",
  "lens",
  "axis",
  "basis",
  "analysis",
  "gas",
  "bus",
  "plus",
  "macos",
  "devops",
  "postgres",
  "redis",
  "kubernetes",
  "cypress",
  "pandas",
  "cors",
  "unix"
]);
var UNDOUBLING_SUFFIXES = /* @__PURE__ */ new Set(["ing", "ed"]);
var KEPT_DOUBLE_CONSONANTS = /* @__PURE__ */ new Set(["l", "s", "f", "z"]);
function undoubleFinalConsonant(token) {
  const last = token.at(-1);
  if (!last || last !== token.at(-2) || KEPT_DOUBLE_CONSONANTS.has(last) || "aeiou".includes(last) || token.length <= 3)
    return token;
  return token.slice(0, -1);
}
function stripOneSuffix(token) {
  if (token.length <= 3 || NON_PLURAL_S_WORDS.has(token))
    return token;
  if (token.length > 4 && token.endsWith("ies"))
    return `${token.slice(0, -3)}y`;
  if (token.length > 4 && token.endsWith("ily"))
    return `${token.slice(0, -3)}y`;
  for (const suffix of ["ing", "ed", "ly", "es", "s", "e"]) {
    if (!token.endsWith(suffix) || token.length - suffix.length < 3)
      continue;
    if (suffix === "s" && /(ss|us|is)$/.test(token))
      continue;
    if (suffix === "e" && token.endsWith("ee"))
      continue;
    if (suffix === "es" && !/(s|x|z|ch|sh)es$/.test(token))
      continue;
    const stripped = token.slice(0, -suffix.length);
    return UNDOUBLING_SUFFIXES.has(suffix) ? undoubleFinalConsonant(stripped) : stripped;
  }
  return token;
}
function stem(w) {
  let cur = w;
  for (let pass = 0; pass < 3; pass++) {
    const next = stripOneSuffix(cur);
    if (next === cur)
      return cur;
    cur = next;
  }
  return cur;
}
function pushWord(out, w) {
  if (w.length < 2 || STOPWORDS.has(w))
    return null;
  const s = stem(w);
  out.push(s);
  return s;
}
function pushRawWord(out, raw, wholeOut, rawWholeOut) {
  const lower = raw.toLowerCase();
  const whole = pushWord(out, lower);
  if (whole) {
    if (wholeOut)
      wholeOut.push(whole);
    if (rawWholeOut)
      rawWholeOut.push(lower);
  }
  if (PLURAL_ALLCAPS.test(raw)) {
    const singular = raw.slice(0, -1).toLowerCase();
    if (singular.length >= 2 && !STOPWORDS.has(singular)) {
      const singStem = stem(singular);
      if (singStem !== whole) {
        out.push(singStem);
        if (wholeOut)
          wholeOut.push(singStem);
      }
    }
    return;
  }
  if (ASCII_ALNUM.test(raw) && HAS_LOWER.test(raw) && HAS_UPPER.test(raw)) {
    const parts = raw.match(CAMEL_PARTS);
    if (parts && parts.length >= 2) {
      for (const p of parts) {
        const pl = p.toLowerCase();
        if (pl.length < 2 || STOPWORDS.has(pl))
          continue;
        const ps = stem(pl);
        if (ps !== whole)
          out.push(ps);
      }
    }
  }
}
function lexWithWhole(text, wholeOut, rawWholeOut) {
  const out = [];
  for (const piece of text.split(WORD_SPLIT)) {
    if (!piece)
      continue;
    if (!HAS_CJK.test(piece)) {
      pushRawWord(out, piece, wholeOut, rawWholeOut);
      continue;
    }
    for (const seg of piece.match(CJK_SEGMENTS) ?? []) {
      if (!HAS_CJK.test(seg)) {
        pushRawWord(out, seg, wholeOut, rawWholeOut);
        continue;
      }
      if (seg.length === 1) {
        out.push(seg);
        if (wholeOut)
          wholeOut.push(seg);
        if (rawWholeOut)
          rawWholeOut.push(seg);
        continue;
      }
      for (let i = 0; i + 1 < seg.length; i++) {
        const bi = seg.slice(i, i + 2);
        out.push(bi);
        if (wholeOut)
          wholeOut.push(bi);
        if (rawWholeOut)
          rawWholeOut.push(bi);
      }
    }
  }
  return out;
}
function lexTerms(text) {
  return lexWithWhole(text);
}
var EXPANSION_WEIGHT = 0.55;
var QUERY_EXPANSIONS = [
  { triggers: ["google", "lookup"], add: ["search", "web"] },
  { triggers: ["weather", "news", "price", "pricing"], add: ["search", "web"] },
  { triggers: ["link", "webpage", "website", "article"], add: ["url", "fetch", "web"] },
  { triggers: ["remember", "forgot", "previously"], add: ["memory", "recall"] },
  { triggers: ["remind", "reminder"], add: ["schedule", "reminder", "cron"] },
  { triggers: ["photo", "picture"], rawTriggers: ["meme", "memes"], add: ["image", "screenshot"] },
  { triggers: ["voice"], rawTriggers: ["recording", "recordings"], add: ["audio", "speech", "transcribe"] },
  { triggers: ["bash", "terminal"], add: ["shell", "exec", "command"] },
  { triggers: ["inbox", "mail", "gmail", "unread"], add: ["email", "inbox"] },
  { triggers: ["appointment", "invite", "standup"], add: ["calendar", "meeting"] },
  { triggers: ["prep", "recap", "tldr"], rawTriggers: ["briefing", "briefings"], add: ["prepare", "summary", "digest"] },
  { triggers: ["pr", "diff"], add: ["pull", "github", "review"] },
  { triggers: ["todo", "checklist"], add: ["task"] },
  { triggers: ["rollout", "ship"], add: ["deploy"] },
  { triggers: ["outage", "crash", "stacktrace", "traceback"], add: ["incident", "error", "debug"] },
  { triggers: ["ssl", "cert"], add: ["tls", "certificate"] },
  { triggers: ["snapshot"], add: ["backup"] }
];
var STEMMED_EXPANSIONS = QUERY_EXPANSIONS.map((g) => ({
  triggers: new Set(g.triggers.map(stem)),
  rawTriggers: new Set(g.rawTriggers ?? []),
  add: [...new Set(g.add.map(stem))]
}));
function queryTerms(text) {
  const byTerm = /* @__PURE__ */ new Map();
  const wholeTerms = [];
  const rawWholeTerms = [];
  for (const t of lexWithWhole(text, wholeTerms, rawWholeTerms)) {
    if (!byTerm.has(t))
      byTerm.set(t, { term: t, weight: 1, direct: true });
  }
  if (byTerm.size === 0)
    return [];
  const wholeSet = new Set(wholeTerms);
  const rawWholeSet = new Set(rawWholeTerms);
  const expFrom = /* @__PURE__ */ new Map();
  for (const g of STEMMED_EXPANSIONS) {
    const parents = [];
    for (const trig of g.triggers)
      if (wholeSet.has(trig))
        parents.push(trig);
    for (const trig of g.rawTriggers)
      if (rawWholeSet.has(trig)) {
        const s = stem(trig);
        if (!parents.includes(s))
          parents.push(s);
      }
    if (parents.length === 0)
      continue;
    for (const a of g.add) {
      const prev = byTerm.get(a);
      if (!prev) {
        const set = new Set(parents);
        expFrom.set(a, set);
        byTerm.set(a, { term: a, weight: EXPANSION_WEIGHT, direct: false });
      } else if (!prev.direct) {
        const set = expFrom.get(a);
        for (const p of parents)
          set.add(p);
      }
    }
  }
  for (const [a, set] of expFrom)
    byTerm.get(a).expandedFrom = [...set];
  return [...byTerm.values()];
}

// dist/resolver/index-format.js
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
var INDEX_FORMAT = 1;
var RANKER_ID = "bm25f-a5";
var RANKER_VERSION = 3;
var FIELDS = ["name", "description", "triggers", "routing", "body"];
var VARIANT_PARAMS = {
  D: { k1: 1.2, b: 0.35, w: { name: 2.2, description: 1.1, triggers: 2.2, routing: 2.2, body: 0.35 } },
  T: { k1: 1.2, b: 0.35, w: { name: 1.8, description: 1.1, triggers: 2.4, routing: 2.4, body: 0.35 } }
};
var CALIBRATION_SPLIT_SHA256 = "7b39cb156940ea522d0d7053c67a550c40ef18170df4499f2961cf163742ba76";
var HINT_CHARS = 120;
var MAX_TERMS_PER_SKILL = 4096;
var MAGIC = "GBSKIDX1";
var PREFIX = 44;
var EXACT_NAME_PREFIX = "";
function summaryOf(description) {
  if (description.length <= HINT_CHARS)
    return description;
  const c = description.slice(0, HINT_CHARS);
  const sp = c.lastIndexOf(" ");
  return `${(sp > 40 ? c.slice(0, sp) : c).replace(/[\s,.;:]+$/, "")}\u2026`;
}
function splitRoutingPhrases(raw) {
  const s = raw.trim();
  if (!s)
    return [];
  const segments = [];
  let cur = "";
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"' && (inQuote || s.indexOf('"', i + 1) !== -1)) {
      inQuote = !inQuote;
      cur += ch;
    } else if (!inQuote && (ch === ";" || ch === "|")) {
      const t = cur.trim();
      if (t)
        segments.push(t);
      cur = "";
    } else
      cur += ch;
  }
  const tail = cur.trim();
  if (tail)
    segments.push(tail);
  const out = [];
  for (const part of segments) {
    if (part.includes('"')) {
      const quoted = [];
      const residual = part.replace(/"([^"]{2,})"/g, (_, inner) => {
        const t = inner.trim();
        if (t)
          quoted.push(t);
        return " ";
      });
      if (quoted.length >= 2) {
        const residualTerms = lexTerms(residual);
        if (residualTerms.length === 0 || quoted.every((q) => lexTerms(q).length >= 2)) {
          out.push(...quoted);
          if (residual.includes(",")) {
            for (const piece of residual.split(",")) {
              const extra = piece.replace(/\s+/g, " ").trim();
              if (extra && lexTerms(extra).length >= 1)
                out.push(extra);
            }
          } else if (residualTerms.length >= 2) {
            const extra = residual.replace(/\s+/g, " ").trim();
            if (extra)
              out.push(extra);
          }
          continue;
        }
      }
      if (/^"[^"]+"$/.test(part)) {
        const unwrapped = part.slice(1, -1).trim();
        if (unwrapped) {
          out.push(unwrapped);
          continue;
        }
      }
    }
    out.push(part);
  }
  return out;
}
var align8 = (n) => n + 7 & ~7;
function refDocsOf(s) {
  if (s.refs && s.refs.length > 0)
    return s.refs;
  if (s.refTriggers?.length || s.refDescription || s.refBody) {
    return [{ triggers: s.refTriggers ?? [], description: s.refDescription ?? "", body: s.refBody ?? "" }];
  }
  return [];
}
function collectIndexData(records) {
  const n = records.length;
  const lens = new Uint32Array(n * 3);
  const docPhraseCount = new Uint32Array(n);
  const docRefCount = new Uint32Array(n);
  const termDfMap = /* @__PURE__ */ new Map();
  const coreDocs = /* @__PURE__ */ new Map();
  const coreTfs = /* @__PURE__ */ new Map();
  const refPostIds = /* @__PURE__ */ new Map();
  const refPostTfs = /* @__PURE__ */ new Map();
  const rawPhrases = [];
  const rawRefs = [];
  let truncatedSkills = 0;
  records.forEach((s, doc) => {
    const skillTerms = /* @__PURE__ */ new Set();
    const perCore = /* @__PURE__ */ new Map();
    let truncated = false;
    const admitTerm = (t) => {
      if (skillTerms.has(t))
        return true;
      if (skillTerms.size >= MAX_TERMS_PER_SKILL) {
        truncated = true;
        return false;
      }
      skillTerms.add(t);
      return true;
    };
    const nameToks = lexTerms(s.name.replace(/[-_:]/g, " "));
    const descToks = lexTerms([s.description, s.whenToUse].filter(Boolean).join(" "));
    const bodyToks = lexTerms(s.body);
    const nameTokenSet = new Set(nameToks);
    const coreToks = [nameToks, descToks, bodyToks];
    for (let fi = 0; fi < 3; fi++) {
      const toks = coreToks[fi];
      lens[doc * 3 + fi] = toks.length;
      for (const t of toks) {
        if (!admitTerm(t))
          continue;
        let v = perCore.get(t);
        if (!v) {
          v = [0, 0, 0];
          perCore.set(t, v);
        }
        if (v[fi] < 65535)
          v[fi]++;
      }
    }
    const seenPhraseScope = /* @__PURE__ */ new Set();
    const uniqueSkillPhrases = /* @__PURE__ */ new Set();
    const addPhrase = (raw, kind, refPlus1) => {
      const toks = lexTerms(raw);
      if (toks.length === 0)
        return;
      const uniq = [];
      const localSeen = /* @__PURE__ */ new Set();
      for (const t of toks) {
        if (localSeen.has(t))
          continue;
        localSeen.add(t);
        uniq.push(t);
      }
      let newNeeded = 0;
      for (const t of uniq)
        if (!skillTerms.has(t))
          newNeeded++;
      if (skillTerms.size + newNeeded > MAX_TERMS_PER_SKILL) {
        truncated = true;
        return;
      }
      for (const t of uniq)
        skillTerms.add(t);
      const normKey = [...uniq].sort((a, b) => a < b ? -1 : a > b ? 1 : 0).join(" ");
      uniqueSkillPhrases.add(normKey);
      const scopeKey = `${kind}:${refPlus1}:${normKey}`;
      if (seenPhraseScope.has(scopeKey))
        return;
      seenPhraseScope.add(scopeKey);
      rawPhrases.push({ doc, refPlus1, kind, terms: uniq });
    };
    for (const tr of s.triggers)
      addPhrase(tr, 0, 0);
    for (const rt of s.routing)
      for (const sub of splitRoutingPhrases(rt))
        addPhrase(sub, 1, 0);
    const refDocs = refDocsOf(s);
    docRefCount[doc] = refDocs.length;
    const baseRefIdx = rawRefs.length;
    const parsedRefToks = [];
    for (let ri = 0; ri < refDocs.length; ri++) {
      const r = refDocs[ri];
      const refIdx = baseRefIdx + ri;
      const rdToks = lexTerms(r.description);
      const rbToks = lexTerms(r.body);
      rawRefs.push({ doc, descLen: rdToks.length, bodyLen: rbToks.length });
      parsedRefToks.push({ refIdx, rdToks, rbToks });
      for (const tr of r.triggers)
        addPhrase(tr, 0, refIdx + 1);
    }
    for (const { refIdx, rdToks, rbToks } of parsedRefToks) {
      const perRef = /* @__PURE__ */ new Map();
      for (const t of rdToks) {
        if (!admitTerm(t))
          continue;
        let v = perRef.get(t);
        if (!v) {
          v = [0, 0];
          perRef.set(t, v);
        }
        if (v[0] < 65535)
          v[0]++;
      }
      for (const t of rbToks) {
        if (!admitTerm(t))
          continue;
        let v = perRef.get(t);
        if (!v) {
          v = [0, 0];
          perRef.set(t, v);
        }
        if (v[1] < 65535)
          v[1]++;
      }
      for (const [t, tf] of perRef) {
        let ids = refPostIds.get(t);
        if (!ids) {
          ids = [];
          refPostIds.set(t, ids);
          refPostTfs.set(t, []);
        }
        ids.push(refIdx);
        refPostTfs.get(t).push(tf[0], tf[1]);
      }
    }
    docPhraseCount[doc] = uniqueSkillPhrases.size;
    for (const raw of /* @__PURE__ */ new Set([s.id.normalize("NFKC").toLowerCase(), s.name.normalize("NFKC").toLowerCase()])) {
      if (raw.length < 2 || raw.includes("\n"))
        continue;
      const rawTerms = lexTerms(raw);
      if (rawTerms.length === 0 || !rawTerms.some((t) => nameTokenSet.has(t))) {
        const key = `${EXACT_NAME_PREFIX}${raw}`;
        if (!perCore.has(key)) {
          perCore.set(key, [1, 0, 0]);
          skillTerms.add(key);
        }
      }
    }
    if (truncated)
      truncatedSkills++;
    for (const t of skillTerms)
      termDfMap.set(t, (termDfMap.get(t) ?? 0) + 1);
    for (const [t, tf] of perCore) {
      let d = coreDocs.get(t);
      if (!d) {
        d = [];
        coreDocs.set(t, d);
        coreTfs.set(t, []);
      }
      d.push(doc);
      coreTfs.get(t).push(tf[0], tf[1], tf[2]);
    }
  });
  return { lens, docPhraseCount, docRefCount, termDfMap, coreDocs, coreTfs, refPostIds, refPostTfs, rawPhrases, rawRefs, truncatedSkills };
}
function encodeIndex(records, variant) {
  const n = records.length;
  const { lens, docPhraseCount, docRefCount, termDfMap, coreDocs, coreTfs, refPostIds, refPostTfs, rawPhrases, rawRefs, truncatedSkills } = collectIndexData(records);
  const avg = new Float64Array(3);
  for (let fi = 0; fi < 3; fi++) {
    let sum = 0;
    let count = 0;
    for (let d = 0; d < n; d++) {
      const l = lens[d * 3 + fi];
      if (l > 0) {
        sum += l;
        count++;
      }
    }
    avg[fi] = Math.max(1e-9, count ? sum / count : 0);
  }
  const nRefs = rawRefs.length;
  const refDoc = new Uint32Array(nRefs);
  const refLens = new Uint32Array(nRefs * 2);
  let rdSum = 0, rdCnt = 0, rbSum = 0, rbCnt = 0;
  for (let c = 0; c < nRefs; c++) {
    const r = rawRefs[c];
    refDoc[c] = r.doc;
    refLens[c * 2] = r.descLen;
    refLens[c * 2 + 1] = r.bodyLen;
    if (r.descLen > 0) {
      rdSum += r.descLen;
      rdCnt++;
    }
    if (r.bodyLen > 0) {
      rbSum += r.bodyLen;
      rbCnt++;
    }
  }
  const refAvg = new Float64Array([
    Math.max(1e-9, rdCnt ? rdSum / rdCnt : 1),
    Math.max(1e-9, rbCnt ? rbSum / rbCnt : 1)
  ]);
  const nPhrases = rawPhrases.length;
  const phraseDoc = new Uint32Array(nPhrases);
  const phraseRef = new Uint32Array(nPhrases);
  const phraseKind = new Uint8Array(nPhrases);
  const phraseIdf = new Float64Array(nPhrases);
  const phrasePostMap = /* @__PURE__ */ new Map();
  for (let u = 0; u < nPhrases; u++) {
    const rp = rawPhrases[u];
    phraseDoc[u] = rp.doc;
    phraseRef[u] = rp.refPlus1;
    phraseKind[u] = rp.kind;
    let idfTotal = 0;
    for (const t of rp.terms) {
      const df = termDfMap.get(t);
      idfTotal += Math.log(1 + (n - df + 0.5) / (df + 0.5));
      let arr = phrasePostMap.get(t);
      if (!arr) {
        arr = [];
        phrasePostMap.set(t, arr);
      }
      arr.push(u);
    }
    phraseIdf[u] = idfTotal;
  }
  const terms = [...termDfMap.keys()].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const termStr = terms.join("\n");
  const termOff = new Uint32Array(terms.length + 1);
  const termDf = new Uint32Array(terms.length);
  const postOff = new Uint32Array(terms.length + 1);
  const phrasePostOff = new Uint32Array(terms.length + 1);
  const refPostOff = new Uint32Array(terms.length + 1);
  let pos = 0;
  let nPost = 0;
  let nPhrasePost = 0;
  let nRefPost = 0;
  terms.forEach((t, i) => {
    termOff[i] = pos;
    pos += t.length + 1;
    termDf[i] = termDfMap.get(t);
    postOff[i] = nPost;
    nPost += coreDocs.get(t)?.length ?? 0;
    phrasePostOff[i] = nPhrasePost;
    nPhrasePost += phrasePostMap.get(t)?.length ?? 0;
    refPostOff[i] = nRefPost;
    nRefPost += refPostIds.get(t)?.length ?? 0;
  });
  termOff[terms.length] = pos;
  postOff[terms.length] = nPost;
  phrasePostOff[terms.length] = nPhrasePost;
  refPostOff[terms.length] = nRefPost;
  const postDoc = new Uint32Array(nPost);
  const postTf = new Uint16Array(nPost * 3);
  const phrasePostId = new Uint32Array(nPhrasePost);
  const refPostId = new Uint32Array(nRefPost);
  const refPostTf = new Uint16Array(nRefPost * 2);
  let kc = 0;
  let kp = 0;
  let kr = 0;
  for (const t of terms) {
    const cd = coreDocs.get(t);
    if (cd) {
      const ct = coreTfs.get(t);
      for (let j = 0; j < cd.length; j++, kc++) {
        postDoc[kc] = cd[j];
        postTf[kc * 3] = ct[j * 3];
        postTf[kc * 3 + 1] = ct[j * 3 + 1];
        postTf[kc * 3 + 2] = ct[j * 3 + 2];
      }
    }
    const pp = phrasePostMap.get(t);
    if (pp) {
      for (let j = 0; j < pp.length; j++, kp++)
        phrasePostId[kp] = pp[j];
    }
    const rp = refPostIds.get(t);
    if (rp) {
      const rt = refPostTfs.get(t);
      for (let j = 0; j < rp.length; j++, kr++) {
        refPostId[kr] = rp[j];
        refPostTf[kr * 2] = rt[j * 2];
        refPostTf[kr * 2 + 1] = rt[j * 2 + 1];
      }
    }
  }
  const metaLines = records.map((s) => JSON.stringify({
    id: s.id,
    name: s.name,
    summary: summaryOf(s.description),
    ...s.path ? { path: s.path } : {},
    ...s.namespace ? { ns: s.namespace } : {},
    t: s.triggers.length || s.routing.length ? 1 : 0,
    ...s.deprecated ? { dep: 1, ...s.replacedBy ? { rep: s.replacedBy } : {} } : {},
    ...s.audience === "owner" ? { aud: 1 } : {},
    ...s.jobs ? { jobs: s.jobs } : {}
  }));
  const enc = new TextEncoder();
  const metaParts = metaLines.map((l) => enc.encode(l));
  const metaOff = new Uint32Array(n + 1);
  let mpos = 0;
  metaParts.forEach((p, i) => {
    metaOff[i] = mpos;
    mpos += p.length;
  });
  metaOff[n] = mpos;
  const meta = new Uint8Array(mpos);
  mpos = 0;
  for (const p of metaParts) {
    meta.set(p, mpos);
    mpos += p.length;
  }
  const termBytes = enc.encode(termStr);
  const parts = [
    ["avg", new Uint8Array(avg.buffer)],
    ["lens", new Uint8Array(lens.buffer)],
    ["termOff", new Uint8Array(termOff.buffer)],
    ["termDf", new Uint8Array(termDf.buffer)],
    ["postOff", new Uint8Array(postOff.buffer)],
    ["postDoc", new Uint8Array(postDoc.buffer)],
    ["postTf", new Uint8Array(postTf.buffer)],
    ["docPhraseCount", new Uint8Array(docPhraseCount.buffer)],
    ["phraseDoc", new Uint8Array(phraseDoc.buffer)],
    ["phraseRef", new Uint8Array(phraseRef.buffer)],
    ["phraseKind", phraseKind],
    ["phraseIdf", new Uint8Array(phraseIdf.buffer)],
    ["phrasePostOff", new Uint8Array(phrasePostOff.buffer)],
    ["phrasePostId", new Uint8Array(phrasePostId.buffer)],
    ["docRefCount", new Uint8Array(docRefCount.buffer)],
    ["refAvg", new Uint8Array(refAvg.buffer)],
    ["refDoc", new Uint8Array(refDoc.buffer)],
    ["refLens", new Uint8Array(refLens.buffer)],
    ["refPostOff", new Uint8Array(refPostOff.buffer)],
    ["refPostId", new Uint8Array(refPostId.buffer)],
    ["refPostTf", new Uint8Array(refPostTf.buffer)],
    ["metaOff", new Uint8Array(metaOff.buffer)],
    ["terms", termBytes],
    ["meta", meta]
  ];
  const rel = {};
  let off = 0;
  for (const [name, b] of parts) {
    rel[name] = [off, b.length];
    off = align8(off + b.length);
  }
  const bodyLen = off;
  let idsSorted = true;
  for (let i = 1; i < n; i++)
    if (records[i - 1].id > records[i].id) {
      idsSorted = false;
      break;
    }
  let headerJson = "";
  let base = 0;
  for (let i = 0; i < 4; i++) {
    const sections = Object.fromEntries(Object.entries(rel).map(([k2, [o, l]]) => [k2, [base + o, l]]));
    const header = {
      format: INDEX_FORMAT,
      endian: "le",
      ranker: { id: RANKER_ID, version: RANKER_VERSION, variant, params: VARIANT_PARAMS[variant] },
      tokenizer: TOKENIZER_ID,
      n_skills: n,
      n_terms: terms.length,
      n_postings: nPost,
      n_phrases: nPhrases,
      n_phrase_postings: nPhrasePost,
      n_refs: nRefs,
      n_ref_postings: nRefPost,
      truncated_skills: truncatedSkills,
      ...idsSorted ? {} : { ids_sorted: false },
      sections
    };
    headerJson = JSON.stringify(header);
    const nextBase = align8(PREFIX + enc.encode(headerJson).length);
    if (nextBase === base)
      break;
    base = nextBase;
  }
  const hb = enc.encode(headerJson);
  const out = new Uint8Array(base + bodyLen);
  out.set(enc.encode(MAGIC), 0);
  new DataView(out.buffer).setUint32(8, hb.length, true);
  out.set(createHash("sha256").update(hb).digest(), 12);
  out.set(hb, PREFIX);
  for (const [name, b] of parts)
    out.set(b, base + rel[name][0]);
  return { bytes: out, truncatedSkills };
}
function incompatible(why, fixArgv) {
  return new ResolverError("skill_index_incompatible", `The skill index cannot be read by this gbrain (${why}).`, { suggestion: "Rebuild the index with the command it was built with.", ...fixArgv ? { argv: fixArgv } : {} });
}
var RANK_SECTIONS = [
  "avg",
  "lens",
  "termOff",
  "termDf",
  "postOff",
  "postDoc",
  "postTf",
  "docPhraseCount",
  "phraseDoc",
  "phraseRef",
  "phraseKind",
  "phraseIdf",
  "phrasePostOff",
  "phrasePostId",
  "docRefCount",
  "refAvg",
  "refDoc",
  "refLens",
  "refPostOff",
  "refPostId",
  "refPostTf",
  "terms"
];
var IndexReader = class _IndexReader {
  header;
  n;
  avg;
  lens;
  docPhraseCount;
  phraseDoc;
  phraseRef;
  phraseKind;
  phraseIdf;
  docRefCount;
  refAvg;
  refDoc;
  refLens;
  termOff;
  termDf;
  postOff;
  phrasePostOff;
  refPostOff;
  terms;
  metaOff;
  fd;
  metaOnly;
  metaCache = /* @__PURE__ */ new Map();
  decoder = new TextDecoder();
  idSet = null;
  idLookups = 0;
  constructor(fd, header, metaOnly) {
    this.fd = fd;
    this.header = header;
    this.n = header.n_skills;
    this.metaOnly = metaOnly;
    const s = header.sections;
    this.metaOff = new Uint32Array(this.read(...s.metaOff).buffer);
    if (metaOnly) {
      this.avg = new Float64Array(0);
      this.lens = new Uint32Array(0);
      this.docPhraseCount = new Uint32Array(0);
      this.phraseDoc = new Uint32Array(0);
      this.phraseRef = new Uint32Array(0);
      this.phraseKind = new Uint8Array(0);
      this.phraseIdf = new Float64Array(0);
      this.docRefCount = new Uint32Array(0);
      this.refAvg = new Float64Array(0);
      this.refDoc = new Uint32Array(0);
      this.refLens = new Uint32Array(0);
      this.termOff = new Uint32Array(0);
      this.termDf = new Uint32Array(0);
      this.postOff = new Uint32Array(0);
      this.phrasePostOff = new Uint32Array(0);
      this.refPostOff = new Uint32Array(0);
      this.terms = "";
    } else {
      this.avg = new Float64Array(this.read(...s.avg).buffer);
      this.lens = new Uint32Array(this.read(...s.lens).buffer);
      this.termOff = new Uint32Array(this.read(...s.termOff).buffer);
      this.termDf = new Uint32Array(this.read(...s.termDf).buffer);
      this.postOff = new Uint32Array(this.read(...s.postOff).buffer);
      this.docPhraseCount = new Uint32Array(this.read(...s.docPhraseCount).buffer);
      this.phraseDoc = new Uint32Array(this.read(...s.phraseDoc).buffer);
      this.phraseRef = new Uint32Array(this.read(...s.phraseRef).buffer);
      this.phraseKind = this.read(...s.phraseKind);
      this.phraseIdf = new Float64Array(this.read(...s.phraseIdf).buffer);
      this.phrasePostOff = new Uint32Array(this.read(...s.phrasePostOff).buffer);
      this.docRefCount = new Uint32Array(this.read(...s.docRefCount).buffer);
      this.refAvg = new Float64Array(this.read(...s.refAvg).buffer);
      this.refDoc = new Uint32Array(this.read(...s.refDoc).buffer);
      this.refLens = new Uint32Array(this.read(...s.refLens).buffer);
      this.refPostOff = new Uint32Array(this.read(...s.refPostOff).buffer);
      this.terms = new TextDecoder().decode(this.read(...s.terms));
      for (let f = 0; f < this.avg.length; f++) {
        if (!Number.isFinite(this.avg[f]) || this.avg[f] <= 0)
          throw incompatible("a damaged field-length table");
      }
      for (let f = 0; f < this.refAvg.length; f++) {
        if (!Number.isFinite(this.refAvg[f]) || this.refAvg[f] <= 0)
          throw incompatible("a damaged reference-length table");
      }
      for (let c = 0; c < header.n_refs; c++) {
        if (this.refDoc[c] >= this.n)
          throw incompatible("a damaged reference metadata table");
      }
      for (let u = 0; u < header.n_phrases; u++) {
        const doc = this.phraseDoc[u];
        const rp = this.phraseRef[u];
        if (doc >= this.n || rp > header.n_refs || this.phraseKind[u] > 1 || rp > 0 && this.refDoc[rp - 1] !== doc) {
          throw incompatible("a damaged phrase metadata table");
        }
      }
    }
  }
  static open(path, fixArgv, prefix) {
    return _IndexReader.openInternal(path, true, fixArgv, prefix);
  }
  static openMeta(path, fixArgv, prefix) {
    return _IndexReader.openInternal(path, false, fixArgv, prefix);
  }
  static openInternal(path, requireCurrentRanker, fixArgv, prefix) {
    let fd;
    try {
      fd = openSync(path, "r");
    } catch (e) {
      if (e.code === "ENOENT")
        throw new ResolverError("skill_index_missing", "The skill index file is missing.", { suggestion: `Build it with ${formatCliPrefix(prefix)}skills index build.`, ...fixArgv ? { argv: fixArgv } : {} });
      throw e;
    }
    try {
      const size = fstatSync(fd).size;
      const pre = new Uint8Array(PREFIX);
      if (size < PREFIX || readSync(fd, pre, 0, PREFIX, 0) !== PREFIX || new TextDecoder().decode(pre.subarray(0, 8)) !== MAGIC)
        throw incompatible("not a skill index", fixArgv);
      const hl = new DataView(pre.buffer).getUint32(8, true);
      if (hl > size - PREFIX || hl > 16 * 1024 * 1024)
        throw incompatible("a damaged header", fixArgv);
      const hb = new Uint8Array(hl);
      readSync(fd, hb, 0, hl, PREFIX);
      if (!Buffer.from(createHash("sha256").update(hb).digest()).equals(Buffer.from(pre.subarray(12, 44))))
        throw incompatible("a damaged header", fixArgv);
      const header = JSON.parse(new TextDecoder().decode(hb));
      if (header.format !== INDEX_FORMAT || header.endian !== "le") {
        throw incompatible(`format ${header.format}, ranker ${header.ranker?.id} v${header.ranker?.version}`, fixArgv);
      }
      if (requireCurrentRanker && (header.ranker?.id !== RANKER_ID || header.ranker.version !== RANKER_VERSION || header.tokenizer !== TOKENIZER_ID)) {
        throw incompatible(`format ${header.format}, ranker ${header.ranker?.id} v${header.ranker?.version}`, fixArgv);
      }
      const validRange = (v) => Array.isArray(v) && v.length === 2 && Number.isSafeInteger(v[0]) && v[0] >= 0 && Number.isSafeInteger(v[1]) && v[1] >= 0;
      const nonNegInt = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
      const s = header.sections;
      const entries = s && typeof s === "object" ? Object.values(s) : [];
      if (!nonNegInt(header.n_skills) || entries.length === 0 || !entries.every(validRange) || !validRange(s?.metaOff) || !validRange(s?.meta) || s.metaOff[1] !== (header.n_skills + 1) * 4) {
        throw incompatible("a damaged metadata table", fixArgv);
      }
      if (requireCurrentRanker) {
        if (!nonNegInt(header.n_terms) || !nonNegInt(header.n_postings) || !nonNegInt(header.n_phrases) || !nonNegInt(header.n_phrase_postings) || !nonNegInt(header.n_refs) || !nonNegInt(header.n_ref_postings) || !RANK_SECTIONS.every((k) => validRange(s?.[k]))) {
          throw incompatible("a damaged index section table", fixArgv);
        }
        const sec = header.sections;
        if (sec.avg[1] !== 24 || sec.lens[1] !== header.n_skills * 12 || sec.termOff[1] !== (header.n_terms + 1) * 4 || sec.termDf[1] !== header.n_terms * 4 || sec.postOff[1] !== (header.n_terms + 1) * 4 || sec.postDoc[1] !== header.n_postings * 4 || sec.postTf[1] !== header.n_postings * 6 || sec.docPhraseCount[1] !== header.n_skills * 4 || sec.phraseDoc[1] !== header.n_phrases * 4 || sec.phraseRef[1] !== header.n_phrases * 4 || sec.phraseKind[1] !== header.n_phrases || sec.phraseIdf[1] !== header.n_phrases * 8 || sec.phrasePostOff[1] !== (header.n_terms + 1) * 4 || sec.phrasePostId[1] !== header.n_phrase_postings * 4 || sec.docRefCount[1] !== header.n_skills * 4 || sec.refAvg[1] !== 16 || sec.refDoc[1] !== header.n_refs * 4 || sec.refLens[1] !== header.n_refs * 8 || sec.refPostOff[1] !== (header.n_terms + 1) * 4 || sec.refPostId[1] !== header.n_ref_postings * 4 || sec.refPostTf[1] !== header.n_ref_postings * 4) {
          throw incompatible("a damaged index section table", fixArgv);
        }
      }
      const end = Math.max(...entries.map(([o, l]) => o + l));
      if (!Number.isFinite(end) || end > size || size - end > 8)
        throw incompatible("a truncated file", fixArgv);
      return new _IndexReader(fd, header, !requireCurrentRanker);
    } catch (e) {
      closeSync(fd);
      throw e;
    }
  }
  close() {
    try {
      closeSync(this.fd);
    } catch {
    }
  }
  read(offset, length) {
    const b = new Uint8Array(length);
    let got = 0;
    while (got < length) {
      const r = readSync(this.fd, b, got, length - got, offset + got);
      if (r === 0)
        throw incompatible("a truncated file");
      got += r;
    }
    return b;
  }
  termIndex(term) {
    if (this.metaOnly)
      throw incompatible("metadata-only index reader");
    let lo = 0;
    let hi = this.header.n_terms - 1;
    while (lo <= hi) {
      const mid = lo + hi >>> 1;
      const t = this.terms.slice(this.termOff[mid], this.termOff[mid + 1] - 1);
      if (t === term)
        return mid;
      if (t < term)
        lo = mid + 1;
      else
        hi = mid - 1;
    }
    return -1;
  }
  df(ti) {
    if (this.metaOnly)
      throw incompatible("metadata-only index reader");
    return this.termDf[ti];
  }
  postings(ti) {
    if (this.metaOnly)
      throw incompatible("metadata-only index reader");
    const a = this.postOff[ti];
    const b = this.postOff[ti + 1];
    if (a > b || b > this.header.n_postings)
      throw incompatible("a damaged posting offset");
    const c = b - a;
    if (c === 0)
      return { docs: new Uint32Array(0), tfs: new Uint16Array(0) };
    const s = this.header.sections;
    const docs = new Uint32Array(this.read(s.postDoc[0] + a * 4, c * 4).buffer);
    for (let i = 0; i < docs.length; i++)
      if (docs[i] >= this.n)
        throw incompatible("a damaged posting doc id");
    return {
      docs,
      tfs: new Uint16Array(this.read(s.postTf[0] + a * 6, c * 6).buffer)
    };
  }
  phrasePostings(ti) {
    if (this.metaOnly)
      throw incompatible("metadata-only index reader");
    const a = this.phrasePostOff[ti];
    const b = this.phrasePostOff[ti + 1];
    if (a > b || b > this.header.n_phrase_postings)
      throw incompatible("a damaged phrase posting offset");
    const c = b - a;
    if (c === 0)
      return new Uint32Array(0);
    const ids = new Uint32Array(this.read(this.header.sections.phrasePostId[0] + a * 4, c * 4).buffer);
    for (let i = 0; i < ids.length; i++)
      if (ids[i] >= this.header.n_phrases)
        throw incompatible("a damaged phrase posting id");
    return ids;
  }
  refPostings(ti) {
    if (this.metaOnly)
      throw incompatible("metadata-only index reader");
    const a = this.refPostOff[ti];
    const b = this.refPostOff[ti + 1];
    if (a > b || b > this.header.n_ref_postings)
      throw incompatible("a damaged reference posting offset");
    const c = b - a;
    if (c === 0)
      return { refs: new Uint32Array(0), tfs: new Uint16Array(0) };
    const s = this.header.sections;
    const refs = new Uint32Array(this.read(s.refPostId[0] + a * 4, c * 4).buffer);
    for (let i = 0; i < refs.length; i++)
      if (refs[i] >= this.header.n_refs)
        throw incompatible("a damaged reference posting id");
    return {
      refs,
      tfs: new Uint16Array(this.read(s.refPostTf[0] + a * 4, c * 4).buffer)
    };
  }
  meta(doc) {
    let m = this.metaCache.get(doc);
    if (!m) {
      const a = this.metaOff[doc];
      m = JSON.parse(this.decoder.decode(this.read(this.header.sections.meta[0] + a, this.metaOff[doc + 1] - a)));
      this.metaCache.set(doc, m);
    }
    return m;
  }
  hasId(id, check) {
    if (this.n === 0)
      return false;
    if (this.idSet)
      return this.idSet.has(id);
    if (this.header.ids_sorted === false || ++this.idLookups > 64)
      return this.loadIdSet(check).has(id);
    let lo = 0;
    let hi = this.n - 1;
    let loId = null;
    let hiId = null;
    while (lo <= hi) {
      const mid = lo + hi >>> 1;
      const midId = this.meta(mid).id;
      if (loId !== null && midId < loId || hiId !== null && midId > hiId)
        return this.loadIdSet(check).has(id);
      if (midId === id)
        return true;
      if (midId < id) {
        lo = mid + 1;
        loId = midId;
      } else {
        hi = mid - 1;
        hiId = midId;
      }
    }
    return false;
  }
  loadIdSet(check) {
    const ids = /* @__PURE__ */ new Set();
    const [off, len] = this.header.sections.meta;
    const raw = this.read(off, len);
    for (let d = 0; d < this.n; d++) {
      if ((d & 255) === 0)
        check?.();
      let m = this.metaCache.get(d);
      if (!m) {
        const a = this.metaOff[d];
        const b = this.metaOff[d + 1];
        if (a > b || b > len)
          throw incompatible("a damaged metadata table");
        m = JSON.parse(this.decoder.decode(raw.subarray(a, b)));
        this.metaCache.set(d, m);
      }
      ids.add(m.id);
    }
    this.idSet = ids;
    return ids;
  }
};

// dist/resolver/session.js
import { createHash as createHash2 } from "node:crypto";
import { promises, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
var { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } = promises;
var MAX_SESSION_FILES = 1e4;
var MAX_SESSION_IDS = 1e4;
var SESSION_TTL_MS = 7 * 24 * 3600 * 1e3;
var GC_WORK_BOUND = 1e3;
var GC_INTERVAL_MS = 10 * 60 * 1e3;
var LANE_GC_FILES = 64;
var gcStamp = (home) => join(logsDir(home), "session-gc.stamp");
var STATE_CAP_BYTES = 2 * 1024 * 1024;
var freshState = () => ({ v: 1, turn: 0, spent: 0, last: {}, again: {} });
function sessionKey(scope, harness, sessionId) {
  return createHash2("sha256").update(JSON.stringify(["gbrain-skill-resolver-session", 1, scope, harness ?? "", sessionId])).digest("hex");
}
var statePath = (home, key) => join(sessionsDir(home), `${key}.json`);
function loadSession(home, key) {
  try {
    const p = statePath(home, key);
    if (statSync(p).size > STATE_CAP_BYTES)
      return freshState();
    const s = JSON.parse(readFileSync(p, "utf8"));
    if (s?.v !== 1 || typeof s.turn !== "number" || typeof s.spent !== "number" || !s.last || typeof s.last !== "object")
      return freshState();
    return { v: 1, turn: s.turn, spent: s.spent, last: s.last, again: s.again && typeof s.again === "object" ? s.again : {}, ...historyOf(s), picker_cache: s.picker_cache };
  } catch {
    return freshState();
  }
}
var historyOf = (s) => Number.isSafeInteger(s.history) && s.history >= 0 ? { history: s.history } : {};
async function historyShrank(home, key, length) {
  if (length === void 0)
    return false;
  try {
    const p = statePath(home, key);
    if ((await stat(p)).size > STATE_CAP_BYTES)
      return false;
    const stored = historyOf(JSON.parse(await readFile(p, "utf8"))).history;
    return stored !== void 0 && length < stored;
  } catch {
    return false;
  }
}
async function commitSession(home, key, delta) {
  try {
    return await commitSync(home, key, delta);
  } finally {
    scheduleSessionGc(home);
  }
}
async function commitSync(home, key, delta) {
  const dir = sessionsDir(home);
  ensureDir(dir);
  const p = statePath(home, key);
  let exists = true;
  try {
    statSync(p);
  } catch {
    exists = false;
  }
  if (!exists) {
    try {
      if (readdirSync(dir).length >= MAX_SESSION_FILES)
        return false;
    } catch {
      return false;
    }
  }
  let lease;
  try {
    lease = await acquireLease(`${p}.lock`, { purpose: "session-commit", leaseMs: 2e3, retries: 3, waitMs: 5 });
  } catch {
    return false;
  }
  try {
    writeFileDurable(p, JSON.stringify(applyDelta(delta.reset ? freshState() : loadSession(home, key), delta)));
    return true;
  } finally {
    releaseLease(lease);
  }
}
function applyDelta(s, delta) {
  s.turn += 1;
  s.spent += delta.tokens;
  for (const id of delta.resuggested)
    s.again[id] = 1;
  for (const id of delta.suggested)
    if (id in s.last || Object.keys(s.last).length < MAX_SESSION_IDS)
      s.last[id] = s.turn;
  if (delta.picker_cache)
    s.picker_cache = delta.picker_cache;
  if (delta.history !== void 0)
    s.history = delta.history;
  return s;
}
async function commitSessionAsync(home, key, delta, hold = {}, gc) {
  try {
    return await commitAsync(home, key, delta, hold);
  } finally {
    scheduleSessionGc(home, gc);
  }
}
async function commitAsync(home, key, delta, hold) {
  const dir = sessionsDir(home);
  const p = statePath(home, key);
  try {
    await mkdir(dir, { recursive: true, mode: 448 });
    let exists = true;
    try {
      await stat(p);
    } catch {
      exists = false;
    }
    if (!exists && (await readdir(dir)).length >= MAX_SESSION_FILES)
      return false;
    let lease = null;
    for (let attempt = 0; attempt < 4 && !lease; attempt++) {
      lease = await tryAcquireLeaseAsync(`${p}.lock`, { purpose: "session-commit", leaseMs: 2e3 });
      if (!lease && attempt < 3)
        await new Promise((r) => setTimeout(r, 2 ** attempt * 2));
    }
    if (!lease)
      return false;
    hold.lease = lease;
    try {
      await hold.at?.("held");
      let s = freshState();
      if (!delta.reset) {
        try {
          if ((await stat(p)).size <= STATE_CAP_BYTES) {
            const raw = JSON.parse(await readFile(p, "utf8"));
            if (raw?.v === 1 && typeof raw.turn === "number" && typeof raw.spent === "number" && raw.last && typeof raw.last === "object")
              s = { v: 1, turn: raw.turn, spent: raw.spent, last: raw.last, again: raw.again && typeof raw.again === "object" ? raw.again : {}, ...historyOf(raw), picker_cache: raw.picker_cache };
          }
        } catch {
        }
      }
      const tmp = join(dir, `.${key}.json.tmp-${randomBytes(6).toString("hex")}`);
      hold.tmp = tmp;
      const fh = await open(tmp, "wx", 384);
      try {
        await fh.writeFile(JSON.stringify(applyDelta(s, delta)));
        await fh.sync();
      } finally {
        await fh.close();
      }
      await hold.at?.("written");
      try {
        await rename(tmp, p);
      } catch (e) {
        await unlink(tmp).catch(() => {
        });
        throw e;
      } finally {
        hold.tmp = null;
      }
      return true;
    } finally {
      await releaseLeaseAsync(lease);
      hold.lease = null;
    }
  } catch {
    return false;
  }
}
async function resetSession(home, key) {
  try {
    await unlink(statePath(home, key));
  } catch {
  }
}
function gcSlice(names, bound = GC_WORK_BOUND) {
  const start = names.length > bound ? Math.floor(Math.random() * names.length) : 0;
  return Array.from({ length: Math.min(names.length, bound) }, (_, i) => names[(start + i) % names.length]);
}
function gcSessions(home, now = Date.now()) {
  let removed = 0;
  let names;
  try {
    names = readdirSync(sessionsDir(home));
  } catch {
    return 0;
  }
  for (const name of gcSlice(names)) {
    const p = join(sessionsDir(home), name);
    try {
      if (now - statSync(p).mtimeMs > SESSION_TTL_MS) {
        unlinkSync(p);
        removed++;
      }
    } catch {
    }
  }
  return removed;
}
async function gcSessionsAsync(home, now = Date.now(), bound) {
  const dir = sessionsDir(home);
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  const idle = async (p) => now - (await stat(p)).mtimeMs > SESSION_TTL_MS;
  for (const name of gcSlice(names, bound?.files)) {
    if (bound && performance.now() > bound.until)
      return removed;
    const p = join(dir, name);
    try {
      if (!await idle(p))
        continue;
      if (!name.endsWith(".json")) {
        await unlink(p);
        removed++;
        continue;
      }
      const lease = await tryAcquireLeaseAsync(`${p}.lock`, { purpose: "session-gc", leaseMs: 2e3 });
      if (!lease)
        continue;
      try {
        if (await idle(p)) {
          await unlink(p);
          removed++;
        }
      } finally {
        await releaseLeaseAsync(lease);
      }
    } catch {
    }
  }
  try {
    await mkdir(logsDir(home), { recursive: true, mode: 448 });
    await writeFile(gcStamp(home), "", { mode: 384 });
  } catch {
  }
  return removed;
}
var gcPass = null;
function scheduleSessionGc(home, bound) {
  const prev = gcPass;
  gcPass = new Promise((r) => setImmediate(r)).then(async () => {
    await prev;
    try {
      if (Date.now() - (await stat(gcStamp(home))).mtimeMs < GC_INTERVAL_MS)
        return 0;
    } catch {
    }
    return gcSessionsAsync(home, Date.now(), bound);
  }).catch(() => 0);
}
var sessionGcSettled = async () => {
  await gcPass;
};
var HERMES_PIN_EPOCH_MAX = 64;
var HERMES_PIN_EPOCHS_FILE = "hermes-pin-epochs.json";
var HERMES_PIN_EPOCHS_CAP_BYTES = 64 * 1024;
var pinEpochsPath = (home) => join(sessionsDir(home), HERMES_PIN_EPOCHS_FILE);
function readPinEpochStoreSync(file) {
  try {
    if (statSync(file).size > HERMES_PIN_EPOCHS_CAP_BYTES)
      return { v: 1, sessions: {} };
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (raw?.v !== 1 || !raw.sessions || typeof raw.sessions !== "object" || Array.isArray(raw.sessions)) {
      return { v: 1, sessions: {} };
    }
    const clean = {};
    for (const [k, v] of Object.entries(raw.sessions)) {
      if (v && typeof v === "object" && Number.isSafeInteger(v.historyCount) && v.historyCount >= 0 && typeof v.updatedAt === "number") {
        clean[k] = { historyCount: v.historyCount, updatedAt: v.updatedAt };
      }
    }
    return { v: 1, sessions: clean };
  } catch {
    return { v: 1, sessions: {} };
  }
}
function pruneLru(sessions, maxEntries) {
  const entries = Object.entries(sessions);
  if (entries.length <= maxEntries)
    return sessions;
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  return Object.fromEntries(entries.slice(0, maxEntries));
}
async function shouldDeliverHermesPins(home, sessionId, opts = {}) {
  const historyCount = Number.isSafeInteger(opts.historyCount) && opts.historyCount >= 0 ? opts.historyCount : 0;
  const maxEntries = opts.maxEntries ?? HERMES_PIN_EPOCH_MAX;
  const nowMs = opts.nowMs ?? Date.now();
  if (!sessionId || !sessionId.trim()) {
    return { deliver: true, reason: "first_turn", commit: async () => true };
  }
  const key = sessionId.trim().slice(0, 256);
  const file = pinEpochsPath(home);
  const store = readPinEpochStoreSync(file);
  const prev = store.sessions[key];
  let deliver = false;
  let reason = "repeat";
  if (opts.isFirstTurn === true) {
    deliver = true;
    reason = "first_turn";
  } else if (!prev) {
    deliver = true;
    reason = "unseen_session";
  } else if (historyCount < prev.historyCount) {
    deliver = true;
    reason = "history_shrank";
  }
  const commit = async () => {
    const dir = sessionsDir(home);
    try {
      await mkdir(dir, { recursive: true, mode: 448 });
      let lease = null;
      for (let attempt = 0; attempt < 4 && !lease; attempt++) {
        lease = await tryAcquireLeaseAsync(`${file}.lock`, { purpose: "hermes-pin-epoch", leaseMs: 2e3 });
        if (!lease && attempt < 3)
          await new Promise((r) => setTimeout(r, 2 ** attempt * 2));
      }
      if (!lease)
        return false;
      try {
        const latest = readPinEpochStoreSync(file);
        const existing = latest.sessions[key];
        const nextCount = deliver ? historyCount : Math.max(existing?.historyCount ?? 0, historyCount);
        latest.sessions[key] = { historyCount: nextCount, updatedAt: nowMs };
        latest.sessions = pruneLru(latest.sessions, maxEntries);
        const tmp = join(dir, `.${HERMES_PIN_EPOCHS_FILE}.tmp-${randomBytes(6).toString("hex")}`);
        const fh = await open(tmp, "wx", 384);
        try {
          await fh.writeFile(JSON.stringify(latest) + "\n");
          await fh.sync();
        } finally {
          await fh.close();
        }
        try {
          await rename(tmp, file);
        } catch (e) {
          await unlink(tmp).catch(() => {
          });
          throw e;
        }
        return true;
      } finally {
        await releaseLeaseAsync(lease);
      }
    } catch {
      return false;
    }
  };
  return { deliver, reason, commit };
}

// dist/resolver/embed-http.js
import { readFileSync as readFileSync2 } from "node:fs";
var EMBED_PROVIDERS = ["voyage", "openai", "google"];
var testTransport = null;
var CONFIG_CAP_BYTES = 1024 * 1024;
var KEY = {
  voyage: ["voyage_api_key", "VOYAGE_API_KEY"],
  openai: ["openai_api_key", "OPENAI_API_KEY"],
  google: ["google_api_key", "GOOGLE_GENERATIVE_AI_API_KEY"]
};
var BASE_URL_ENV = { openai: "OPENAI_BASE_URL", google: "GOOGLE_GENERATIVE_AI_BASE_URL" };
var DEFAULT_BASE = { voyage: "https://api.voyageai.com", openai: "https://api.openai.com", google: "https://generativelanguage.googleapis.com" };
function readConfig(configFile) {
  try {
    const text = readFileSync2(configFile, "utf8");
    if (text.length > CONFIG_CAP_BYTES)
      return null;
    const j = JSON.parse(text);
    return j && typeof j === "object" && !Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
}
function readEmbedder(configFile, env) {
  const cfg = readConfig(configFile);
  const model = typeof cfg?.embedding_model === "string" ? cfg.embedding_model.trim() : "";
  if (!cfg || !model)
    return { skip: "no_embedder" };
  if (cfg.embedding_disabled === true)
    return { skip: "embedding_disabled" };
  const at = model.indexOf(":");
  const provider = model.slice(0, at).toLowerCase();
  const id = model.slice(at + 1);
  if (at < 1 || !id || !EMBED_PROVIDERS.includes(provider))
    return { skip: "unsupported_provider" };
  const p = provider;
  const dims = Number.isInteger(cfg.embedding_dimensions) && cfg.embedding_dimensions > 0 ? cfg.embedding_dimensions : null;
  const urls = cfg.provider_base_urls && typeof cfg.provider_base_urls === "object" ? cfg.provider_base_urls : {};
  const envName = BASE_URL_ENV[p];
  const fromEnv = envName ? env[envName] : void 0;
  const baseUrl = fromEnv || (typeof urls[p] === "string" && urls[p] ? urls[p] : null);
  return { provider: p, id, model: `${p}:${id}`, dims, baseUrl };
}
function embedKey(provider, configFile, env) {
  if (testTransport)
    return "test";
  const [configKey, name] = KEY[provider];
  const fromEnv = env[name] || (provider === "google" ? env.GEMINI_API_KEY : void 0);
  if (fromEnv)
    return fromEnv;
  const v = readConfig(configFile)?.[configKey];
  return typeof v === "string" && v ? v : null;
}
var EmbedHttpError = class extends Error {
  status;
  constructor(status) {
    super(`embedding provider answered HTTP ${status}`);
    this.status = status;
  }
};
var VOYAGE_DIMS = /* @__PURE__ */ new Set([256, 512, 1024, 2048]);
var VOYAGE_FLEX = /^voyage-(4|4-large|4-lite|code-4|3-large|3\.5|3\.5-lite|code-3)$/;
var OPENAI_FLEX = /^text-embedding-3-(small|large)$/;
async function post(url, headers, body, signal) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal, redirect: "error" });
  if (!res.ok)
    throw new EmbedHttpError(res.status);
  return await res.json();
}
var root = (baseUrl, provider) => (baseUrl || DEFAULT_BASE[provider]).replace(/\/+$/, "").replace(/\/v1(beta)?$/, "");
async function embedTexts(req, key) {
  const vectors = testTransport ? await testTransport(req) : await embedOverHttp(req, key);
  if (!Array.isArray(vectors) || vectors.length !== req.texts.length || vectors.some((v) => !Array.isArray(v) || v.length === 0 || v.length !== vectors[0].length || v.some((x) => typeof x !== "number" || !Number.isFinite(x))))
    throw new Error("bad_reply");
  return vectors;
}
async function embedOverHttp(req, key) {
  const base = root(req.baseUrl, req.provider);
  if (req.provider === "voyage") {
    const j2 = await post(`${base}/v1/embeddings`, { authorization: `Bearer ${key}` }, {
      model: req.id,
      input: req.texts,
      input_type: req.inputType,
      ...req.dims && VOYAGE_FLEX.test(req.id) && VOYAGE_DIMS.has(req.dims) ? { output_dimension: req.dims } : {}
    }, req.signal);
    return (j2.data ?? []).slice().sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0)).map((d) => d?.embedding);
  }
  if (req.provider === "openai") {
    const j2 = await post(`${base}/v1/embeddings`, { authorization: `Bearer ${key}` }, {
      model: req.id,
      input: req.texts,
      ...req.dims && OPENAI_FLEX.test(req.id) ? { dimensions: req.dims } : {}
    }, req.signal);
    return (j2.data ?? []).slice().sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0)).map((d) => d?.embedding);
  }
  const model = encodeURIComponent(req.id);
  const j = await post(`${base}/v1beta/models/${model}:batchEmbedContents`, { "x-goog-api-key": key }, {
    requests: req.texts.map((text) => ({
      model: `models/${req.id}`,
      content: { parts: [{ text }] },
      taskType: req.inputType === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT",
      ...req.dims ? { outputDimensionality: req.dims } : {}
    }))
  }, req.signal);
  return (j.embeddings ?? []).map((e) => e?.values);
}

// dist/resolver/vectors.js
var RRF_K = 60;
var VECTOR_HARNESSES = ["claude-code", "codex"];
var VECTOR_TEXT_ID = "v1";
var VECTOR_TEXT_CHARS = 6e3;
var VECTOR_FILE_CAP_BYTES = 64 * 1024 * 1024;
var BUILD_BATCH = 64;
var BUILD_BATCH_CHARS = 6e4;
var BUILD_CONCURRENCY = 4;
var BUILD_EMBED_TIMEOUT_MS = 6e4;
var VECTOR_WAIT_MS = 1e3;
var VECTOR_DEADLINE_RESERVE_MS = 100;
var VECTOR_RETRY_MS = 10 * 6e4;
var VECTOR_RETRY_CODES = ["provider_error", "timeout", "bad_reply"];
var VECTOR_RETRY_MAX = 3;
var VECTOR_FLOOR = {
  "voyage:voyage-4": 0.26,
  "voyage:voyage-4-large": 0.22,
  "voyage:voyage-4-lite": 0.26,
  "voyage:voyage-3.5": 0.34,
  "openai:text-embedding-3-large": 0.26,
  "openai:text-embedding-3-small": 0.28,
  "google:gemini-embedding-001": 0.6,
  "google:gemini-embedding-2": 0.62
};
var floorOverride = null;
var vectorFloor = (model) => floorOverride ?? VECTOR_FLOOR[model] ?? null;
var MAGIC2 = "GSV1";
function skillVectorText(s) {
  return [s.name, s.description, s.whenToUse ?? "", s.triggers.join("; "), s.body].map((x) => x.split(/\s+/).filter(Boolean).join(" ")).filter(Boolean).join("\n").slice(0, VECTOR_TEXT_CHARS);
}
function unit(v) {
  let n = 0;
  for (const x of v)
    n += x * x;
  if (!(n > 0) || !Number.isFinite(n))
    throw new Error("bad_reply");
  const s = 1 / Math.sqrt(n);
  return Float32Array.from(v, (x) => x * s);
}
function vectorsHeader(catalogHash, model, dims, ids) {
  const header = Buffer.from(JSON.stringify({ v: 1, catalog_hash: catalogHash, model, dims, text: VECTOR_TEXT_ID, ids }), "utf8");
  const start = Math.ceil((8 + header.length) / 4) * 4;
  return { header, start, size: start + ids.length * dims * 4 };
}
function encodeVectors(catalogHash, model, dims, ids, vectors) {
  const { header, start, size } = vectorsHeader(catalogHash, model, dims, ids);
  const out = new Uint8Array(size);
  out.set(Buffer.from(MAGIC2, "ascii"), 0);
  new DataView(out.buffer).setUint32(4, header.length, true);
  out.set(header, 8);
  const f = new Float32Array(out.buffer, start, ids.length * dims);
  vectors.forEach((v, i) => f.set(v, i * dims));
  return out;
}
function readCatalogVectors(path, catalogHash, model) {
  try {
    const b = readBounded(path, VECTOR_FILE_CAP_BYTES);
    if (b === "too_large" || b.length < 8 || b.subarray(0, 4).toString("ascii") !== MAGIC2)
      return null;
    const len = b.readUInt32LE(4);
    const h = JSON.parse(b.subarray(8, 8 + len).toString("utf8"));
    if (h.v !== 1 || h.catalog_hash !== catalogHash || h.model !== model || h.text !== VECTOR_TEXT_ID || !Number.isInteger(h.dims) || !Array.isArray(h.ids))
      return null;
    const dims = h.dims;
    const ids = h.ids;
    const start = Math.ceil((8 + len) / 4) * 4;
    if (b.length !== start + ids.length * dims * 4)
      return null;
    const all = new Float32Array(b.buffer.slice(b.byteOffset + start, b.byteOffset + b.length));
    const rows = /* @__PURE__ */ new Map();
    ids.forEach((id, i) => rows.set(id, all.subarray(i * dims, (i + 1) * dims)));
    return { model, dims, rows };
  } catch {
    return null;
  }
}
function vectorsIneligible(harness, scope) {
  if (scope === "project")
    return "project_scope";
  return harness === void 0 || VECTOR_HARNESSES.includes(harness) ? null : "not_this_harness";
}
async function embedCatalog(records, catalogHash, ineligible, configFile, env) {
  if (ineligible)
    return { skipped: ineligible };
  const t = turnEmbedder(configFile, env);
  if ("skip" in t)
    return { skipped: t.skip };
  const { embedder: e, key } = t;
  if (vectorFloor(e.model) === null)
    return { skipped: "unmeasured_model" };
  if (records.length === 0)
    return { skipped: "not_needed" };
  const ids = records.map((r) => r.id);
  const tooBig = (dims) => vectorsHeader(catalogHash, e.model, dims, ids).size > VECTOR_FILE_CAP_BYTES;
  if (e.dims !== null && tooBig(e.dims))
    return { skipped: "too_many_skills" };
  const abort = new AbortController();
  let timedOut = false;
  let oversize = false, sized = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, BUILD_EMBED_TIMEOUT_MS);
  try {
    const texts = records.map(skillVectorText);
    const batches = [];
    for (let i = 0; i < texts.length; ) {
      let end = i + 1, chars = texts[i].length;
      while (end < texts.length && end - i < BUILD_BATCH && chars + texts[end].length <= BUILD_BATCH_CHARS)
        chars += texts[end++].length;
      batches.push([i, end]);
      i = end;
    }
    const out = new Array(texts.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(BUILD_CONCURRENCY, batches.length) }, async () => {
      while (next < batches.length && !abort.signal.aborted) {
        const [at, end] = batches[next++];
        try {
          const got = await embedTexts({ provider: e.provider, id: e.id, dims: e.dims, texts: texts.slice(at, end), inputType: "document", signal: abort.signal, baseUrl: e.baseUrl }, key);
          got.forEach((v, j) => {
            out[at + j] = unit(v);
          });
          if (!sized && got[0]) {
            sized = true;
            if (tooBig(got[0].length)) {
              oversize = true;
              abort.abort();
              return;
            }
          }
        } catch (err) {
          abort.abort();
          throw err;
        }
      }
    }));
    if (oversize)
      return { skipped: "too_many_skills" };
    if (abort.signal.aborted)
      return { skipped: timedOut ? "timeout" : "provider_error" };
    const dims = out[0].length;
    if (out.some((v) => v.length !== dims))
      return { skipped: "bad_reply" };
    if (tooBig(dims))
      return { skipped: "too_many_skills" };
    return { bytes: encodeVectors(catalogHash, e.model, dims, ids, out), receipt: { model: e.model, dims, count: records.length } };
  } catch (err) {
    return { skipped: oversize ? "too_many_skills" : timedOut ? "timeout" : err?.message === "bad_reply" ? "bad_reply" : "provider_error" };
  } finally {
    clearTimeout(timer);
  }
}
async function embedQuery(e, key, text, timeoutMs, cancel) {
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  if (timeoutMs < 1)
    return { ok: false, code: "timeout", ms: 0 };
  const abort = new AbortController();
  cancel?.addEventListener("abort", () => abort.abort(), { once: true });
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => {
      abort.abort();
      resolve({ ok: false, code: "timeout", ms: ms() });
    }, timeoutMs);
  });
  const call = embedTexts({ provider: e.provider, id: e.id, dims: e.dims, texts: [text], inputType: "query", signal: abort.signal, baseUrl: e.baseUrl }, key).then((v) => ({ ok: true, vector: unit(v[0]), ms: ms() })).catch((err) => ({ ok: false, code: abort.signal.aborted ? "timeout" : err?.message === "bad_reply" ? "bad_reply" : "provider_error", ms: ms() }));
  try {
    return await Promise.race([call, late]);
  } finally {
    clearTimeout(timer);
  }
}
function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++)
    s += a[i] * b[i];
  return s;
}
function turnEmbedder(configFile, env) {
  const e = readEmbedder(configFile, env);
  if ("skip" in e)
    return e;
  const key = embedKey(e.provider, configFile, env);
  return key === null ? { skip: "missing_key" } : { embedder: e, key };
}
function vectorsOutdated(receipt, now, want) {
  const v = receipt.vectors;
  if (!v || vectorsIneligible(receipt.catalog.harness ?? void 0, receipt.catalog.scope) !== null)
    return false;
  if ("skipped" in v && (v.skipped === "too_many_skills" || v.skipped === "not_needed"))
    return false;
  if ("skipped" in v && VECTOR_RETRY_CODES.includes(v.skipped) && ((v.attempts ?? 1) >= VECTOR_RETRY_MAX || now - Date.parse(receipt.build.built_at) < VECTOR_RETRY_MS))
    return false;
  const w = want();
  if (!w)
    return false;
  return "skipped" in v || v.model !== w;
}

export {
  TOKENIZER_ID,
  queryTerms,
  RANKER_ID,
  RANKER_VERSION,
  FIELDS,
  VARIANT_PARAMS,
  CALIBRATION_SPLIT_SHA256,
  HINT_CHARS,
  EXACT_NAME_PREFIX,
  encodeIndex,
  IndexReader,
  LANE_GC_FILES,
  freshState,
  sessionKey,
  loadSession,
  historyShrank,
  commitSession,
  commitSessionAsync,
  resetSession,
  gcSessions,
  gcSessionsAsync,
  sessionGcSettled,
  HERMES_PIN_EPOCH_MAX,
  shouldDeliverHermesPins,
  RRF_K,
  VECTOR_WAIT_MS,
  VECTOR_DEADLINE_RESERVE_MS,
  VECTOR_RETRY_CODES,
  vectorFloor,
  readCatalogVectors,
  vectorsIneligible,
  embedCatalog,
  embedQuery,
  cosine,
  turnEmbedder,
  vectorsOutdated
};
