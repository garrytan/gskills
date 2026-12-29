import {
  CJK_SLUG_CHARS,
  acquireLease,
  releaseLease,
  releaseLeaseAsync,
  tryAcquireLeaseAsync
} from "./chunk-XHYTU7XH.js";
import {
  logsDir,
  sessionsDir
} from "./chunk-RMTLTUJJ.js";
import {
  ResolverError,
  formatCliPrefix,
  shellQuote
} from "./chunk-OK4363PQ.js";
import {
  ensureDir,
  writeFileDurable
} from "./chunk-DJ35NZBS.js";

// dist/resolver/intent-cues.js
var CUE_MAX_CHARS = 600;
var PAST = String.raw`(?:last|past|previous|earlier|recent|old)`;
var MINE = String.raw`(?:my|our|(?:the|these|those) (?:last|past|previous|earlier) (?:two|three|four|five|few|\d+)?|last (?:\w+['’]s|week|month|quarter|year|spring|summer|fall|winter)(?:['’]s)?|yesterday['’]s)`;
var KEPT = String.raw`(?:notes?|notebooks?|journals?|diary|logs?|minutes|transcripts?|records?|recaps?|retros?|debriefs?|entries|archives?|interviews?|conversations?|calls?|meetings?|proposals?|messages|updates|history|saved [\w'’-]+)`;
var KEEP_VERB = "saved|wrote|written|noted|decided|discussed|promised|agreed|collected|recorded|listed|bookmarked|clipped|mentioned|talked about|learned|tried|planned|kept";
var MINE_RE = new RegExp(String.raw`(?<!\b(?:into|to|with|under|for|as|before|after|until) )\b${MINE} `, "g");
var KEPT_RE = new RegExp(String.raw`^${KEPT}\b`);
var WORD_RE = /^[\w'’-]+ /;
function namesOwnKept(t) {
  for (const m of t.matchAll(MINE_RE)) {
    let rest = t.slice(m.index + m[0].length);
    for (let skipped = 0; skipped <= 3; skipped++) {
      if (KEPT_RE.test(rest))
        return true;
      const word = WORD_RE.exec(rest);
      if (!word)
        break;
      rest = rest.slice(word[0].length);
    }
  }
  return false;
}
var NOTES_ON_RE = new RegExp(String.raw`\bnotes (?:from|on|about) (?:my|our|the) (?:${PAST} )?`);
var PERSON_RE = /\b(?:i|we)\b/;
var PERSON_KEPT_RES = [
  /\bwhat (?:do|did) (?:we|i) (?:already )?(?:know|have|say|think|decide)\b/,
  new RegExp(String.raw`\b(?:did|have) (?:we|i) (?:\w+ )?(?:decide|agree|say|discuss|promise|settle|write|save|conclude|talk about|mention|note|${KEEP_VERB})\b`),
  new RegExp(String.raw`(?<!\bthis [\w-]{1,20} )\b(?:i|we)(?:['’]ve| have|['’]d| had)? (?:already |once |previously |last |ever )?(?:${KEEP_VERB})\b`)
];
var asksForOwnNotes = (t) => namesOwnKept(t) || NOTES_ON_RE.test(t) || PERSON_RE.test(t) && PERSON_KEPT_RES.some((re) => re.test(t));
var CUES = [
  {
    re: { test: asksForOwnNotes },
    names: ["query", "recall", "lookup"],
    words: ["notes", "brain", "answer"]
  },
  {
    re: /(?:^|[.!?;:,]\s*|\b(?:please|and|then|can you|could you) )(?:save|log(?! (?:in|into|out|on)\b)|record|note|jot|capture|write (?:this|that|it)? ?down|keep (?:this|that)|hang on to (?:this|that)|quick note|make a (?:quick )?note|remember (?:this|that)|add (?:this|that|a note|a short|a quick))\b/,
    names: ["capture", "journal", "inbox"],
    words: ["save", "thought"]
  },
  {
    re: /\b(?:remind me|don['’]t let me forget|mark (?:[\w'’-]+ ){1,6}(?:done|complete|completed|finished|handled)|(?:on|to|from|off) my (?:to-?do )?list|(?:still|do i|i) owe|due (?:on|by|date)|(?:push|postpone|snooze|bump) (?:[\w'’-]+ ){1,6}(?:to|back|until|till)|follow up (?:on|with)|(?:check|checked|cross|crossed|tick|ticked) (?:[\w'’-]+ ){0,4}off|put it back in front of me|waiting on|close out|deadlines?|what(?:['’]s| is) (?:left|next) (?:to do|for me)|still (?:have|need) to do)\b/,
    names: ["task", "todo", "reminder"],
    words: ["add", "complete", "defer", "list"]
  },
  {
    re: /\b(?:find|look for|look into|search for|track down|dig up|gather|(?:are|is) there(?: any)?|what do|compare)\b[^.!?]{0,60}\b(?:stud(?:y|ies)|cases?|examples?|evidence|research|reporting|sources?|estimates?|papers?|data|products?|independent work|counterexamples?|statistics|reports|experts?|companies|competitors)\b/,
    names: ["research"],
    words: ["web", "current", "citation"]
  },
  {
    re: /\b(?:add|fill (?:in|out)|flesh out|annotate|update|merge|complete)\b[^.!?]{0,80}\b(?:entry|entries|profiles?|contacts?|records?|titles?|blank|person|people|company)\b/,
    names: ["enrich", "enrichment"],
    words: ["page", "update", "person"]
  },
  {
    re: /\b(?:this morning|before i start|my day|on my radar|ready for (?:today|tomorrow)|what(?:['’]s| is) (?:on|happening|coming up) (?:for )?(?:today|tomorrow|this week)|plan my (?:day|week))\b/,
    names: ["briefing", "daily"],
    words: ["morning", "today"]
  }
];
function intentCues(text) {
  if (text.length > CUE_MAX_CHARS)
    return [];
  const t = text.toLowerCase();
  return CUES.filter((c) => c.re.test(t));
}
var ASIDE_RE = new RegExp([
  String.raw`^(?:in (?:plain|simple) \w+, |in general, |ok(?:ay)?,? |so,? )?(?:what(?:['’]s| is| are| does| do| would| kind| makes)\b[^.!?]*\b(?:mean|means|difference|distinction|plural|opposite|stand for|rhymes?|word|term|usually|called|midpoint|halfway)\b)`,
  String.raw`^(?:translate|how (?:do|would|does) (?:you|i|one) (?:say|translate|pronounce|spell)|how (?:many|much|long|far)|why (?:do|does|is|are|can|don['’]t|might|would|did)|which (?:sounds?|reads?|feels?|(?:\w+ )?(?:word|spelling|phrase)))\b`,
  String.raw`^(?:is|are|does|do|if|would|can|could)\b(?! you\b)[^?]*\b(?:words?|sentences?|phrases?|phrasing|spell(?:ed|ing)?|grammatical|hyphenate|say|saying|says|said|mean|means|call|called|sound|sounds|label|title|same (?:as|thing)|considered|count as|technically)\b[^?]*\?\s*$`,
  String.raw`\b(?:sounds? (?:less|more|warm|friendl|like|cozier|too)|(?:less|more|friendlier|calmer|kinder|softer|gentler|shorter|clearer|simpler|better) (?:\w+ )?(?:way|version|word|alternative|phrase|sentence|label|headline)|joke|riddle|rhyme|a word for|one word|pun)\b`
].join("|"));
var OWN_RE = /\b(?:my|our|we|your|this|these|skills?|brain)\b|[\w-]\.[a-z]{2,5}\b|[`/]/;
var QUOTED_RE = /["“][^"”]*["”]|[‘'](?=\w)[^’'"”]*[’'](?!\w)/g;
function isAsideQuestion(text) {
  if (text.length > CUE_MAX_CHARS)
    return false;
  const t = text.trim().toLowerCase();
  return ASIDE_RE.test(t) && !OWN_RE.test(t.replace(QUOTED_RE, " "));
}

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
var CUE_NAME_WEIGHT = 0.8;
var PASSIVE_CONTEXT_WEIGHT = 0.05;
var NEGATION_FAST_RE = /\b(?:do\s+not|don['’]t|never|avoid|without|no\s+need\s+to|leave|keep|skip|rather\s+than|instead\s+of)\b|(?:[,;—–][ \t]*(?![ \t])(?:(?:and|or|nor)[ \t]+(?![ \t]))?not\b|\([ \t]*(?![ \t])not\b)/i;
var SUBJECT_BEFORE_NEG = /* @__PURE__ */ new Set([
  "i",
  "we",
  "you",
  "they",
  "he",
  "she",
  "it",
  "who",
  "that",
  "which"
]);
var NEG_POS_ACTION = "use|run|invoke|load|build|fix|write|create|generate|render|make|add|update|check|return|show|keep|draft|help|leave|just|only|instead|please|turn|convert|export|summarize|summarise|extract|transform|compile|format|produce";
var NEG_GOAL_VERB = "turn|convert|make|build|create|generate|render|export|compile|format|produce|transform|draft|write|summarize|summarise|extract|parse|read|process|save|analyze|analyse";
var NEG_CHAIN_OPEN = "(?:do\\s+not|don['\u2019]t|never|no\\s+need\\s+to|avoid|without|skip|rather\\s+than|instead\\s+of)";
var NEG_CLAUSE_TAIL = `(?:[^!?;:\u2014\u2013\\r\\n,.()\\s]+|[ \\t]+(?!(?:but|instead|however|otherwise|else|unless|just|when|while|${NEG_CHAIN_OPEN})\\b|(?:and|then)[ \\t]+(?:(?:${NEG_POS_ACTION}|${NEG_CHAIN_OPEN})\\b|[\`"'\u2018\u2019\u201C\u201D]?[$@\\/][\\p{L}\\p{N}])|to[ \\t]+(?:${NEG_GOAL_VERB})\\b)|,(?![ \\t]*(?:and|but|so|then|not|otherwise|else|unless|${NEG_POS_ACTION}|${NEG_CHAIN_OPEN})\\b)|[:.](?!\\s|$))*`;
var IMPERATIVE_NEG_RE = new RegExp(`(?<![A-Za-z-])([A-Za-z]+[ \\t]+)?(?<![\\p{L}\\p{N}_-])(?:do\\s+not|don['\u2019]t|never|no\\s+need\\s+to)\\s+(?:(?:ever|also|automatically|silently|directly)\\s+)?(?:(?:modif(?:y|ying)|touch(?:ing)?|edit(?:ing)?|chang(?:e|ing)|updat(?:e|ing)|rewrit(?:e|ing)|writ(?:e|ing)|creat(?:e|ing)|generat(?:e|ing)|render(?:ing)?|build(?:ing)?|export(?:ing)?|produc(?:e|ing)|mak(?:e|ing)|us(?:e|ing)|run(?:ning)?|invok(?:e|ing)|load(?:ing)?|call(?:ing)?|trigger(?:ing)?|open(?:ing)?|send(?:ing)?|publish(?:ing)?|install(?:ing)?|commit(?:ting)?|alter(?:ing)?|refactor(?:ing)?|format(?:ting)?|redraw(?:ing)?|add(?:ing)?|delet(?:e|ing)|remov(?:e|ing)|convert(?:ing)?|compil(?:e|ing)|deploy(?:ing)?|push(?:ing)?|print(?:ing)?|draw(?:ing)?|patch(?:ing)?|rebuild(?:ing)?|migrat(?:e|ing)|regenerat(?:e|ing)|overwrit(?:e|ing)|mutat(?:e|ing)|apply(?:ing)?|enable|activate|suggest|recommend|mention)\\b|[\`"'\u2018\u2019\u201C\u201D]?[$@\\/][\\p{L}\\p{N}][\\p{L}\\p{N}:_@.-]*)${NEG_CLAUSE_TAIL}`, "giu");
var GERUND_NEG_RE = new RegExp(`(?<![\\p{L}\\p{N}_-])(?:without|avoid|skip)\\s+(?:(?:modifying|touching|editing|changing|updating|rewriting|creating|generating|rendering|building|exporting|producing|using|running|invoking|loading|calling|triggering|opening|sending|publishing|installing|committing|altering|refactoring|formatting|redrawing|deleting|removing|converting|compiling|deploying|pushing|printing|drawing|patching|rebuilding|migrating|regenerating|applying)\\b|[\`"'\u2018\u2019\u201C\u201D]?[$@\\/][\\p{L}\\p{N}][\\p{L}\\p{N}:_@.-]*)${NEG_CLAUSE_TAIL}`, "giu");
var PRESERVE_NEG_RE = /\b(?:leave|keep)\s+(?!\s)(?:[^!?;—–\n,.]|,(?!\s*(?:and|but|just|only|instead|so|please|then)\b)|\.(?!\s|$)){1,120}?(?<=\S)\s+(?!\s)(?:untouched|unchanged|alone|as\s+is)\b/gi;
var CONTRAST_TAIL = `(?:[^!?;:\u2014\u2013\\r\\n,.()\\s]+|[ \\t]+(?!(?:but|instead|however|otherwise|else|unless|just|when|while|then)\\b|and(?![ \\t]+not\\b)\\b|to[ \\t]+(?:${NEG_GOAL_VERB})\\b)|[:.](?!\\s|$))*`;
var PAREN_CONTRAST_TAIL = `(?:[^!?;:\u2014\u2013\\r\\n,.()\\s]+|[ \\t]+(?![ \\t]|(?:but|instead|however|otherwise|else|unless|just|when|while|then)\\b|and(?![ \\t]+not\\b)\\b|to[ \\t]+(?:${NEG_GOAL_VERB})\\b)|,(?![ \\t]*(?![ \\t])(?:and(?![ \\t]+not\\b)|but|so|then|instead|otherwise|else|unless|prefer|try|pick|call|apply|${NEG_POS_ACTION})\\b)|[;\u2014\u2013](?=[ \\t]*(?![ \\t])(?:skip|avoid|without|never|no[ \\t]+(?![ \\t])need[ \\t]+(?![ \\t])to|do[ \\t]+(?![ \\t])not|don['\u2019]t)\\b)|[:.](?!\\s|$))*`;
var SKILL_TARGET_FOLLOW = "[ \\t]+(?![ \\t])(?:(?:the|a|an|this|that|my|your|any|our)[ \\t]+(?![ \\t]))?(?:(?:built-in|builtin|bundled|stock|local|custom|default)[ \\t]+(?![ \\t]))?(?:skills?[ \\t]+(?![ \\t])|[`\"'\u2018\u2019\u201C\u201D]?[$@][\\p{L}\\p{N}]|[`\"'\u2018\u2019\u201C\u201D]?/[\\p{L}\\p{N}_:@.-]{2,128}(?=$|[\\s),;:'\"`\u2018\u2019\u201C\u201D!?]|\\.(?=\\s|$))|[`\"'\u2018\u2019\u201C\u201D]?[\\p{L}\\p{N}]{1,64}(?:@[\\p{L}\\p{N}_-]{1,64})?[-_:][\\p{L}\\p{N}]|[`\"'\u2018\u2019\u201C\u201D]?[\\p{L}\\p{N}]{1,64}[`\"'\u2018\u2019\u201C\u201D]?[ \\t]+(?![ \\t])skills?\\b|`[\\p{L}\\p{N}_:@.-]{2,128}`|\"[\\p{L}\\p{N}_:@.-]{2,128}\"|'[\\p{L}\\p{N}_:@.-]{2,128}'|\u201C[\\p{L}\\p{N}_:@.-]{2,128}\u201D|\u2018[\\p{L}\\p{N}_:@.-]{2,128}\u2019)";
var CONTRAST_ALT_RE = new RegExp(`(?<![\\p{L}\\p{N}_-])(?:rather\\s+than|instead\\s+of)\\s+(?!\\s|(?:just\\s+)?(?!using\\b|invoking\\b|(?:running|loading|calling|triggering)\\b(?=${SKILL_TARGET_FOLLOW}))[a-z]+ing(?=$|[\\s,;.!?])(?![ \\t]+skills?\\b)|(?:on|in|at|by|for|from|with|to|of|under|over|about|into|through)\\b|[^\\s:]+:(?=\\s|$))${CONTRAST_TAIL}`, "giu");
var BARE_CONTRAST_SKIP = "only|just|merely|simply|necessarily|yet|even|sure|because|if|when|while|unless|until|since|though|although|that|whether|why|how|what|where|working|found|returning|matching|compiling|passing|failing";
var BARE_CONTRAST_GUARD = `(?:(?:${BARE_CONTRAST_SKIP})\\b|(?:running|loading)\\b(?!${SKILL_TARGET_FOLLOW}))`;
var BARE_CONTRAST_RE = new RegExp(`[,;\u2014\u2013][ \\t]*(?![ \\t])(?:(?:and|or|nor)[ \\t]+(?![ \\t]))?not\\s+(?!\\s|${BARE_CONTRAST_GUARD})${CONTRAST_TAIL}`, "giu");
var PAREN_CONTRAST_RE = new RegExp(`\\([ \\t]*(?![ \\t])not\\s+(?!\\s|${BARE_CONTRAST_GUARD})${PAREN_CONTRAST_TAIL}(?:[ \\t]*\\))?`, "giu");
var SKILL_PROHIB_CLAUSE_RE = /^(?:do\s+not|don['’]t|never|no\s+need\s+to|without|avoid|skip)\s+(?:(?:ever|also|automatically|silently|directly)\s+)?(?:(?:us(?:e|ing)|run(?:ning)?|invok(?:e|ing)|load(?:ing)?|call(?:ing)?|trigger(?:ing)?|enable|activate|suggest|recommend|mention)\b|[`"'‘’“”]?[$@\/][\p{L}\p{N}])/iu;
function stripNegatedClausesDetailed(text) {
  if (!NEGATION_FAST_RE.test(text))
    return { text, stripped: "", prohibited: "" };
  const removed = [];
  const prohibited = [];
  const recordClause = (clause, alwaysProhibit) => {
    removed.push(clause);
    if (alwaysProhibit || SKILL_PROHIB_CLAUSE_RE.test(clause.trimStart())) {
      prohibited.push(clause);
    }
  };
  let out = text.replace(IMPERATIVE_NEG_RE, (match, prevWord) => {
    if (prevWord) {
      const w = prevWord.trim().toLowerCase();
      if (SUBJECT_BEFORE_NEG.has(w))
        return match;
      recordClause(match.slice(prevWord.length), false);
      return prevWord;
    }
    recordClause(match, false);
    return " ";
  });
  out = out.replace(GERUND_NEG_RE, (match) => {
    recordClause(match, false);
    return " ";
  });
  out = out.replace(PRESERVE_NEG_RE, (match) => {
    removed.push(match);
    return " ";
  });
  const isDefinitionalQ = /^\s*(?:why|what|when|how|is|are|does|do)\b[^?!.]*\?\s*$/i.test(text);
  if (!isDefinitionalQ) {
    out = out.replace(CONTRAST_ALT_RE, (match) => {
      recordClause(match, true);
      return " ";
    });
    out = out.replace(PAREN_CONTRAST_RE, (match) => {
      recordClause(match, true);
      return " ";
    });
    out = out.replace(BARE_CONTRAST_RE, (match, offset, src) => {
      const before = src.slice(Math.max(0, offset - 40), offset);
      if (/\b(?:read|reads|sound|sounds|feel|feels|look|looks)\s+like\b[^.!?;\n]*$/i.test(before))
        return match;
      recordClause(match, true);
      return " ";
    });
  }
  return { text: out, stripped: removed.join(" ; "), prohibited: prohibited.join(" ; ") };
}
function stripNegatedClauses(text) {
  return stripNegatedClausesDetailed(text).text;
}
var CONTEXT_PREAMBLE_CUE = /\b(?:workspace\s+context|working\s+directory|open\s+files?|active\s+file|current\s+directory|files?\s+in\s+workspace|before\s+touching|project\s+sync|unit\s+test\s+suite|linter\s+warnings?|git\s+history|local\s+edits?)\b/i;
var PATH_TOKEN_RE = /(?:^|[\s(,;'"`])((?:~(?:\/[A-Za-z0-9_.-]+)+|\/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+|\.\.?(?:\/[A-Za-z0-9_.-]+)+|(?:[A-Za-z0-9_.-]+\/){2,}[A-Za-z0-9_.-]+(?:\.[A-Za-z0-9]{1,10})?|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}|[a-z][a-z0-9_.-]+\/[A-Za-z0-9_.-]+))(?=$|[\s),;:'"`!?]|\.(?=\s|$))/g;
var ARTIFACT_PATH_EXT_RE = /^(.+)\.([A-Za-z0-9_]{2,10})$/;
var ARTIFACT_EXTS = /* @__PURE__ */ new Set([
  "pdf",
  "xlsx",
  "xls",
  "ods",
  "csv",
  "tsv",
  "docx",
  "doc",
  "pptx",
  "ppt",
  "epub",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "mp4",
  "mov",
  "mp3",
  "wav",
  "m4a",
  "zip",
  "kicad_pcb",
  "kicad_sch",
  "stl",
  "step",
  "dxf",
  "html",
  "htm",
  "rtf"
]);
var CODE_FILENAME_RE = /(?:^|[\s(,;'"`])([A-Za-z0-9_.-]+\.(?:tsx|jsx|mjs|cjs|json|toml|ya?ml|lock|py|go|rs|rb|java|c|cpp|h|hpp|css|scss|sh|bash|zsh|env|sql|xml|ini|cfg)|[A-Za-z0-9_.-]+\.(?:test|spec|config)\.(?:ts|js)|[a-z0-9_][A-Za-z0-9_.-]*\.(?:ts|js))(?=$|[\s),;:'"`])/g;
var MD_FILENAME_RE = /(?:^|[\s(,;'"`])([A-Za-z0-9_.-]+\.md)(?=$|[\s),;:'"`])/gi;
var TRAILING_CONSTRAINT_RE = /\n[ \t]*(?:constraints?|notes?|rules?)[ \t]*:[ \t]*[^\n]+$/i;
var TASK_MARKER_RE = /(?:^|\n|[.;—–-][ \t]+)(?:request|main[ \t]+task|task|goal|please[ \t]+handle[ \t]+this|focus[ \t]+only[ \t]+on[ \t]+this[ \t]+task)[ \t]*:[ \t]*/gi;
function extractInlinePassiveSpans(text) {
  const ranges = [];
  const collect = (re, isSlashPath) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const rawTok = m[1];
      const start = m.index + m[0].length - rawTok.length;
      let tok = rawTok;
      if (isSlashPath) {
        let end = tok.length;
        while (end > 0 && tok.charCodeAt(end - 1) === 46)
          end--;
        if (end !== tok.length)
          tok = tok.slice(0, end);
      }
      if (!tok || isSlashPath && !tok.includes("/"))
        continue;
      ranges.push([start, start + tok.length, tok, isSlashPath]);
    }
  };
  collect(PATH_TOKEN_RE, true);
  collect(CODE_FILENAME_RE, false);
  if (ranges.length >= 1) {
    collect(MD_FILENAME_RE, false);
  }
  if (ranges.length === 0)
    return { cleaned: text, spans: [] };
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const r of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && r[0] < prev[1])
      continue;
    merged.push(r);
  }
  const splitArtifactPath = (tok, isSlashPath) => {
    if (!isSlashPath || !tok.includes("/"))
      return { keepExt: null, passivePart: tok };
    const m = ARTIFACT_PATH_EXT_RE.exec(tok);
    if (!m)
      return { keepExt: null, passivePart: tok };
    const ext = m[2].toLowerCase();
    if (!ARTIFACT_EXTS.has(ext))
      return { keepExt: null, passivePart: tok };
    return { keepExt: ext, passivePart: m[1] };
  };
  const applyMerged = (items) => {
    let cleaned = "";
    let cursor = 0;
    const spans = [];
    for (const [s, e, tok, isSlashPath] of items) {
      const { keepExt, passivePart } = splitArtifactPath(tok, isSlashPath);
      cleaned += text.slice(cursor, s) + (keepExt ? " " + keepExt + " " : " ");
      spans.push(passivePart);
      cursor = e;
    }
    cleaned += text.slice(cursor);
    return { cleaned, spans };
  };
  const full = applyMerged(merged);
  const fullProseTerms = new Set(lexWithWhole(full.cleaned));
  if (fullProseTerms.size >= 6)
    return full;
  const artifactPaths = merged.filter(([, , tok, isSlashPath]) => splitArtifactPath(tok, isSlashPath).keepExt !== null);
  if (artifactPaths.length === 0)
    return { cleaned: text, spans: [] };
  const artOnly = applyMerged(artifactPaths);
  const artProseTerms = new Set(lexWithWhole(artOnly.cleaned));
  if (artProseTerms.size < 2)
    return { cleaned: text, spans: [] };
  return artOnly;
}
function partitionWorkspaceNoise(text) {
  if (!text.includes(":") && !text.includes("/") && !text.includes(".")) {
    return { intent: text, context: "", passiveSpans: [] };
  }
  let working = text;
  const contextParts = [];
  for (let i = 0; i < 3; i++) {
    const m2 = TRAILING_CONSTRAINT_RE.exec(working);
    if (!m2 || m2.index < 20)
      break;
    const before = working.slice(0, m2.index).trimEnd();
    if (lexWithWhole(before).length < 4)
      break;
    contextParts.push(m2[0]);
    working = before;
  }
  let bestSplit = null;
  TASK_MARKER_RE.lastIndex = 0;
  let m;
  while ((m = TASK_MARKER_RE.exec(working)) !== null) {
    const before = working.slice(0, m.index);
    const after = working.slice(m.index + m[0].length).trim();
    if (!before.trim() || !after)
      continue;
    PATH_TOKEN_RE.lastIndex = 0;
    CODE_FILENAME_RE.lastIndex = 0;
    const beforeLooksPassive = CONTEXT_PREAMBLE_CUE.test(before) || PATH_TOKEN_RE.test(before) || CODE_FILENAME_RE.test(before);
    if (!beforeLooksPassive)
      continue;
    if (lexWithWhole(before).length < 4)
      continue;
    if (new Set(lexWithWhole(after)).size < 2)
      continue;
    bestSplit = { before, after };
  }
  let intent = working;
  if (bestSplit) {
    contextParts.push(bestSplit.before);
    intent = bestSplit.after;
  }
  const inline = extractInlinePassiveSpans(intent);
  return {
    intent: inline.cleaned,
    context: contextParts.join(" "),
    passiveSpans: inline.spans
  };
}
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
function queryTermsWithIntent(text) {
  const cleaned = stripNegatedClauses(text);
  const { intent, context, passiveSpans } = partitionWorkspaceNoise(cleaned);
  const intentText = !context && passiveSpans.length === 0 ? cleaned : intent.trim() || cleaned;
  const byTerm = /* @__PURE__ */ new Map();
  const wholeTerms = [];
  const rawWholeTerms = [];
  for (const t of lexWithWhole(intent, wholeTerms, rawWholeTerms)) {
    if (!byTerm.has(t))
      byTerm.set(t, { term: t, weight: 1, direct: true });
  }
  const passiveText = passiveSpans.length ? `${context} ${passiveSpans.join(" ")}` : context;
  if (byTerm.size === 0) {
    if (!passiveText.trim())
      return { terms: [], intentText };
    for (const t of lexWithWhole(cleaned, wholeTerms, rawWholeTerms)) {
      if (!byTerm.has(t))
        byTerm.set(t, { term: t, weight: 1, direct: true });
    }
    if (byTerm.size === 0)
      return { terms: [], intentText };
  } else if (passiveText.trim()) {
    for (const t of lexWithWhole(passiveText)) {
      if (!byTerm.has(t))
        byTerm.set(t, { term: t, weight: PASSIVE_CONTEXT_WEIGHT, direct: false, passive: true });
    }
  }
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
        if (prev.passive) {
          prev.weight = EXPANSION_WEIGHT;
          delete prev.passive;
          expFrom.set(a, new Set(parents));
        } else {
          const set = expFrom.get(a);
          if (set)
            for (const p of parents)
              set.add(p);
        }
      }
    }
  }
  for (const [a, set] of expFrom)
    byTerm.get(a).expandedFrom = [...set];
  return { terms: [...byTerm.values()], intentText };
}
function withIntentCues(query) {
  const byTerm = new Map(query.terms.map((t) => [t.term, t]));
  let added = false;
  intentCues(query.intentText).forEach((cue, group) => {
    const add = (word, name) => {
      const term = stem(word);
      const prev = byTerm.get(term);
      if (prev && !prev.passive)
        return;
      byTerm.set(term, { term, weight: name ? CUE_NAME_WEIGHT : EXPANSION_WEIGHT, direct: false, cue: { group, name } });
      added = true;
    };
    for (const w of cue.names)
      add(w, true);
    for (const w of cue.words)
      add(w, false);
  });
  return added ? { terms: [...byTerm.values()], intentText: query.intentText } : null;
}

// dist/resolver/index-format.js
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";

// dist/resolver/ngram.js
var NGRAM_BUCKETS = 4096;
var NGRAM_BUCKET_MASK = NGRAM_BUCKETS - 1;
var NGRAM_BETA = 2;
var NGRAM_FLOOR = 0.15;
var MAX_NGRAM_TEXT_CHARS = 32768;
var FNV_OFFSET = 2166136261;
var FNV_PRIME = 16777619;
var UNDERSCORE_CP = 95;
function sliceCodePoints(text, maxCodePoints) {
  if (maxCodePoints <= 0)
    return { text: "", truncated: text.length > 0 };
  if (text.length <= maxCodePoints)
    return { text, truncated: false };
  let count = 0;
  let i = 0;
  while (i < text.length && count < maxCodePoints) {
    const cp = text.codePointAt(i);
    i += cp > 65535 ? 2 : 1;
    count++;
  }
  return i < text.length ? { text: text.slice(0, i), truncated: true } : { text, truncated: false };
}
function ngramSkillText(s) {
  const parts = [];
  if (s.name)
    parts.push(s.name);
  for (const tr of s.triggers)
    if (tr)
      parts.push(tr);
  for (const rt of s.routing)
    if (rt)
      parts.push(rt);
  if (s.description)
    parts.push(s.description);
  if (s.whenToUse)
    parts.push(s.whenToUse);
  return sliceCodePoints(parts.join(" "), MAX_NGRAM_TEXT_CHARS);
}
function fnv1aUtf8CodePoints(cps, start, len) {
  let h = FNV_OFFSET;
  for (let i = start, end = start + len; i < end; i++) {
    let cp = cps[i];
    if (cp >= 55296 && cp <= 57343)
      cp = 65533;
    if (cp <= 127) {
      h = Math.imul(h ^ cp, FNV_PRIME) >>> 0;
    } else if (cp <= 2047) {
      h = Math.imul(h ^ (192 | cp >> 6), FNV_PRIME) >>> 0;
      h = Math.imul(h ^ (128 | cp & 63), FNV_PRIME) >>> 0;
    } else if (cp <= 65535) {
      h = Math.imul(h ^ (224 | cp >> 12), FNV_PRIME) >>> 0;
      h = Math.imul(h ^ (128 | cp >> 6 & 63), FNV_PRIME) >>> 0;
      h = Math.imul(h ^ (128 | cp & 63), FNV_PRIME) >>> 0;
    } else {
      h = Math.imul(h ^ (240 | cp >> 18), FNV_PRIME) >>> 0;
      h = Math.imul(h ^ (128 | cp >> 12 & 63), FNV_PRIME) >>> 0;
      h = Math.imul(h ^ (128 | cp >> 6 & 63), FNV_PRIME) >>> 0;
      h = Math.imul(h ^ (128 | cp & 63), FNV_PRIME) >>> 0;
    }
  }
  return h;
}
function toCodePoints(word) {
  const cps = [];
  for (let i = 0; i < word.length; ) {
    const cp = word.codePointAt(i);
    cps.push(cp);
    i += cp > 65535 ? 2 : 1;
  }
  return cps;
}
function emitNgramBuckets(text, onBucket) {
  if (!text)
    return;
  const capped = sliceCodePoints(text, MAX_NGRAM_TEXT_CHARS).text;
  const normalized = capped.normalize("NFKC").toLowerCase();
  const kept = [];
  for (const w of normalized.split(WORD_SPLIT)) {
    if (!w || STOPWORDS.has(w))
      continue;
    const cps = toCodePoints(w);
    if (cps.length < 2 && !HAS_CJK.test(w))
      continue;
    kept.push(cps);
  }
  if (kept.length === 0)
    return;
  const padded = [];
  for (let wi = 0; wi < kept.length; wi++) {
    const cps = kept[wi];
    padded.length = cps.length + 2;
    padded[0] = UNDERSCORE_CP;
    for (let i = 0; i < cps.length; i++)
      padded[i + 1] = cps[i];
    padded[cps.length + 1] = UNDERSCORE_CP;
    const plen = padded.length;
    for (let i = 0; i + 3 <= plen; i++) {
      onBucket(fnv1aUtf8CodePoints(padded, i, 3) & NGRAM_BUCKET_MASK);
    }
    for (let i = 0; i + 4 <= plen; i++) {
      onBucket(fnv1aUtf8CodePoints(padded, i, 4) & NGRAM_BUCKET_MASK);
    }
  }
  const joinBuf = [];
  for (let wi = 0; wi + 1 < kept.length; wi++) {
    const prev = kept[wi];
    const next = kept[wi + 1];
    const tLen = Math.min(3, prev.length);
    const hLen = Math.min(3, next.length);
    const jLen = tLen + hLen;
    joinBuf.length = jLen;
    const prevStart = prev.length - tLen;
    for (let i = 0; i < tLen; i++)
      joinBuf[i] = prev[prevStart + i];
    for (let i = 0; i < hLen; i++)
      joinBuf[tLen + i] = next[i];
    for (let winLen = 3; winLen <= 4; winLen++) {
      const minStart = Math.max(0, tLen - winLen + 1);
      const maxStart = Math.min(tLen - 1, jLen - winLen);
      for (let i = minStart; i <= maxStart; i++) {
        onBucket(fnv1aUtf8CodePoints(joinBuf, i, winLen) & NGRAM_BUCKET_MASK);
      }
    }
  }
}
function ngramBucketIdf(bdf, totalDocs) {
  if (totalDocs <= 0)
    return 0;
  return Math.log(1 + (totalDocs - bdf + 0.5) / (bdf + 0.5));
}
function buildDocNgramBuckets(text, counts, touched) {
  let count = 0;
  emitNgramBuckets(text, (b) => {
    const prev = counts[b];
    if (prev === 0) {
      counts[b] = 1;
      touched[count++] = b;
    } else if (prev < 65535) {
      counts[b] = prev + 1;
    }
  });
  let sumSq = 0;
  for (let i = 0; i < count; i++) {
    const v = counts[touched[i]];
    sumSq += v * v;
  }
  return { count, norm: count > 0 ? Math.fround(Math.sqrt(sumSq)) : 0 };
}

// dist/resolver/index-format.js
var INDEX_FORMAT = 1;
var RANKER_ID = "bm25f-a5";
var RANKER_VERSION = 4;
var SUPPORTED_READ_RANKER_VERSIONS = [3, 4];
var INDEX_COMPATIBILITY_DOCS = "docs/skill-resolver.md#index-compatibility";
var DEFAULT_IN_MEM_MAX_BYTES = 16 * 1024 * 1024;
var FIELDS = ["name", "description", "triggers", "routing", "body"];
var VARIANT_PARAMS = {
  D: { k1: 1.2, b: 0.35, w: { name: 2.2, description: 1.1, triggers: 2.2, routing: 2.2, body: 0.2 } },
  T: { k1: 1.2, b: 0.35, w: { name: 1.8, description: 1.1, triggers: 2.4, routing: 2.4, body: 0.2 } }
};
var CALIBRATION_SPLIT_SHA256 = "39afe9e106746247e9f8079fe515bc1edcfbd290911f3ba72158ca8b7bd721fe";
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
  const hasComposes = records.some((s) => Boolean(s.composes?.length));
  const metaLines = records.map((s) => JSON.stringify({
    id: s.id,
    name: s.name,
    summary: summaryOf(s.description),
    ...s.path ? { path: s.path } : {},
    ...s.namespace ? { ns: s.namespace } : {},
    t: s.triggers.length || s.routing.length ? 1 : 0,
    ...s.deprecated ? { dep: 1, ...s.replacedBy ? { rep: s.replacedBy } : {} } : {},
    ...s.audience === "owner" ? { aud: 1 } : {},
    ...s.jobs ? { jobs: s.jobs } : {},
    ...s.composes?.length ? { cmp: s.composes.map((c) => ({ id: c.skill, req: c.mode === "required" ? 1 : 0, ...c.sections?.length ? { sec: c.sections } : {}, ...c.role ? { role: c.role } : {} })) } : {},
    ...hasComposes && s.tok !== void 0 ? { tok: s.tok } : {},
    ...hasComposes && s.tokTrunc ? { tok_trunc: 1 } : {},
    ...s.mutating === true ? { mut: 1 } : {},
    ...s.provider ? { prov: s.provider } : {},
    ...s.hardeningDocs?.length ? { hdocs: s.hardeningDocs } : {},
    ...s.lesson ? { les: s.lesson } : {}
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
  const ngramBucketDocs = Array.from({ length: NGRAM_BUCKETS }, () => []);
  const ngramBucketTfs = Array.from({ length: NGRAM_BUCKETS }, () => []);
  const ngramNorm = new Float32Array(n);
  const ngramNormSq = new Float64Array(n);
  const ngCounts = new Uint16Array(NGRAM_BUCKETS);
  const ngTouched = new Uint32Array(NGRAM_BUCKETS);
  let ngramTruncatedSkills = 0;
  for (let doc = 0; doc < n; doc++) {
    const { text, truncated } = ngramSkillText(records[doc]);
    if (truncated)
      ngramTruncatedSkills++;
    const { count } = buildDocNgramBuckets(text, ngCounts, ngTouched);
    for (let i = 0; i < count; i++) {
      const b = ngTouched[i];
      ngramBucketDocs[b].push(doc);
      ngramBucketTfs[b].push(ngCounts[b]);
      ngCounts[b] = 0;
    }
  }
  const ngramOff = new Uint32Array(NGRAM_BUCKETS + 1);
  let nNgramPost = 0;
  for (let b = 0; b < NGRAM_BUCKETS; b++) {
    ngramOff[b] = nNgramPost;
    nNgramPost += ngramBucketDocs[b].length;
  }
  ngramOff[NGRAM_BUCKETS] = nNgramPost;
  const ngramDoc = new Uint32Array(nNgramPost);
  const ngramTf = new Uint16Array(nNgramPost);
  let kn = 0;
  for (let b = 0; b < NGRAM_BUCKETS; b++) {
    const docs = ngramBucketDocs[b];
    const tfs = ngramBucketTfs[b];
    const bdf = docs.length;
    if (bdf === 0)
      continue;
    const idf = ngramBucketIdf(bdf, n);
    const idfSq = idf * idf;
    for (let j = 0; j < bdf; j++, kn++) {
      const d = docs[j];
      const tf = tfs[j];
      ngramDoc[kn] = d;
      ngramTf[kn] = tf;
      ngramNormSq[d] = ngramNormSq[d] + tf * idfSq;
    }
  }
  for (let doc = 0; doc < n; doc++) {
    const sq = ngramNormSq[doc];
    ngramNorm[doc] = sq > 0 ? Math.fround(Math.sqrt(sq)) : 0;
  }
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
    ["meta", meta],
    ["ngramOff", new Uint8Array(ngramOff.buffer)],
    ["ngramDoc", new Uint8Array(ngramDoc.buffer)],
    ["ngramTf", new Uint8Array(ngramTf.buffer)],
    ["ngramNorm", new Uint8Array(ngramNorm.buffer)]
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
      n_ngram_postings: nNgramPost,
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
  return { bytes: out, truncatedSkills, ngramTruncatedSkills };
}
function buildIndexFix(opts, isCorrupt) {
  const cli = formatCliPrefix(opts.prefix);
  const catFlag = opts.catalog ? ` --catalog ${shellQuote(opts.catalog)}` : "";
  if (opts.fixArgv) {
    return {
      suggestion: `Rebuild the index with the recorded build command (see ${INDEX_COMPATIBILITY_DOCS}).`,
      argv: opts.fixArgv
    };
  }
  const cmd = opts.hintCmd || `${cli}skills index build${catFlag}`;
  return {
    suggestion: isCorrupt ? `Preserve existing files and rebuild the damaged index with ${cmd}, or ask the owning tool to rebuild it (see ${INDEX_COMPATIBILITY_DOCS}).` : `Rebuild the index with ${cmd} (see ${INDEX_COMPATIBILITY_DOCS}).`
  };
}
function incompatibleIndexError(why, opts = {}) {
  const catLabel = opts.catalog ? ` for catalog "${opts.catalog}"` : "";
  const supported = SUPPORTED_READ_RANKER_VERSIONS.join(", ");
  const cli = formatCliPrefix(opts.prefix);
  const catFlag = opts.catalog ? ` --catalog ${shellQuote(opts.catalog)}` : "";
  const rebuildCmd = opts.fixArgv?.length ? opts.fixArgv.map(shellQuote).join(" ") : opts.hintCmd || `${cli}skills index build${catFlag}`;
  const ctx = {
    reason: "unsupported_version",
    supported_versions: SUPPORTED_READ_RANKER_VERSIONS,
    docs: INDEX_COMPATIBILITY_DOCS,
    ...opts.catalog ? { catalog: opts.catalog } : {},
    ...opts.foundVersion !== void 0 ? { found_version: opts.foundVersion } : {}
  };
  return new ResolverError("skill_index_incompatible", `The skill index${catLabel} uses an unsupported format or ranker (${why}; supported ranker versions: [${supported}]; rebuild with: ${rebuildCmd}; see ${INDEX_COMPATIBILITY_DOCS}).`, buildIndexFix(opts, false), ctx);
}
function corruptIndexError(why, opts = {}) {
  const catLabel = opts.catalog ? ` for catalog "${opts.catalog}"` : "";
  const ctx = {
    reason: "corrupt",
    supported_versions: SUPPORTED_READ_RANKER_VERSIONS,
    docs: INDEX_COMPATIBILITY_DOCS,
    ...opts.catalog ? { catalog: opts.catalog } : {},
    ...opts.foundVersion !== void 0 ? { found_version: opts.foundVersion } : {}
  };
  return new ResolverError("skill_index_incompatible", `The skill index${catLabel} is damaged or corrupt (${why}; see ${INDEX_COMPATIBILITY_DOCS}).`, buildIndexFix(opts, true), ctx);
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
var NGRAM_SECTIONS = ["ngramOff", "ngramDoc", "ngramTf", "ngramNorm"];
var ALIGN8_SECTIONS = ["avg", "phraseIdf", "refAvg"];
var ALIGN4_BASE_SECTIONS = [
  "lens",
  "termOff",
  "termDf",
  "postOff",
  "postDoc",
  "docPhraseCount",
  "phraseDoc",
  "phraseRef",
  "phrasePostOff",
  "phrasePostId",
  "docRefCount",
  "refDoc",
  "refLens",
  "refPostOff",
  "refPostId",
  "metaOff"
];
var ALIGN2_BASE_SECTIONS = ["postTf", "refPostTf"];
var EMPTY_U32 = new Uint32Array(0);
var EMPTY_U16 = new Uint16Array(0);
var EMPTY_F32 = new Float32Array(0);
function readExactFd(fd, offset, length, errOpts, label) {
  const b = new Uint8Array(length);
  let got = 0;
  while (got < length) {
    const r = readSync(fd, b, got, length - got, offset + got);
    if (r === 0)
      throw corruptIndexError(`short read on ${label} (expected ${length} bytes at offset ${offset}, got ${got})`, errOpts);
    got += r;
  }
  return b;
}
var IndexReader = class _IndexReader {
  header;
  n;
  hasNgrams;
  avg;
  lens;
  docPhraseCount;
  docParentPhraseCount;
  phraseDoc;
  phraseRef;
  phraseKind;
  phraseIdf;
  docRefCount;
  refAvg;
  refDoc;
  refLens;
  ngramNorm;
  _ngramOff;
  _ngramDocMem;
  _ngramTfMem;
  _ngramBucketIdf;
  termOff;
  termDf;
  postOff;
  phrasePostOff;
  refPostOff;
  ngramOff;
  terms;
  metaOff;
  fd;
  buf;
  metaOnly;
  errOpts;
  validatedNgramBuckets;
  metaCache = /* @__PURE__ */ new Map();
  decoder = new TextDecoder();
  readIds = /* @__PURE__ */ new Map();
  idMap = null;
  idLookups = 0;
  _readBytes = 0;
  _digest = null;
  diskComposesCache = /* @__PURE__ */ new Map();
  diskMutatingCache = /* @__PURE__ */ new Map();
  claudePluginProvidersCache;
  claudePluginInstallRootsCache;
  constructor(fd, buf, header, metaOnly, errOpts, initialBytesRead) {
    this.fd = fd;
    this.buf = buf;
    this.header = header;
    this.n = header.n_skills;
    this.metaOnly = metaOnly;
    this.hasNgrams = !metaOnly && header.ranker.version === 4;
    this.errOpts = { ...errOpts, foundVersion: header.ranker?.version };
    this._readBytes = initialBytesRead;
    const s = header.sections;
    this.metaOff = this.viewU32(...s.metaOff);
    if (metaOnly) {
      this.avg = new Float64Array(0);
      this.lens = EMPTY_U32;
      this.docPhraseCount = EMPTY_U32;
      this.docParentPhraseCount = EMPTY_U32;
      this.phraseDoc = EMPTY_U32;
      this.phraseRef = EMPTY_U32;
      this.phraseKind = new Uint8Array(0);
      this.phraseIdf = new Float64Array(0);
      this.docRefCount = EMPTY_U32;
      this.refAvg = new Float64Array(0);
      this.refDoc = EMPTY_U32;
      this.refLens = EMPTY_U32;
      this.termOff = EMPTY_U32;
      this.termDf = EMPTY_U32;
      this.postOff = EMPTY_U32;
      this.phrasePostOff = EMPTY_U32;
      this.refPostOff = EMPTY_U32;
      this.ngramOff = EMPTY_U32;
      this._ngramOff = EMPTY_U32;
      this.ngramNorm = EMPTY_F32;
      this._ngramDocMem = null;
      this._ngramTfMem = null;
      this._ngramBucketIdf = EMPTY_F32;
      this.validatedNgramBuckets = null;
      this.terms = "";
    } else {
      this.avg = this.viewF64(...s.avg);
      this.lens = this.viewU32(...s.lens);
      this.termOff = this.viewU32(...s.termOff);
      this.termDf = this.viewU32(...s.termDf);
      this.postOff = this.viewU32(...s.postOff);
      this.docPhraseCount = this.viewU32(...s.docPhraseCount);
      this.phraseDoc = this.viewU32(...s.phraseDoc);
      this.phraseRef = this.viewU32(...s.phraseRef);
      this.phraseKind = this.viewU8(...s.phraseKind);
      this.phraseIdf = this.viewF64(...s.phraseIdf);
      this.phrasePostOff = this.viewU32(...s.phrasePostOff);
      this.docRefCount = this.viewU32(...s.docRefCount);
      this.refAvg = this.viewF64(...s.refAvg);
      this.refDoc = this.viewU32(...s.refDoc);
      this.refLens = this.viewU32(...s.refLens);
      this.refPostOff = this.viewU32(...s.refPostOff);
      this.terms = this.decoder.decode(this.viewU8(...s.terms));
      for (let f = 0; f < this.avg.length; f++) {
        if (!Number.isFinite(this.avg[f]) || this.avg[f] <= 0)
          throw corruptIndexError("damaged avg field-length table (non-positive or non-finite)", this.errOpts);
      }
      for (let f = 0; f < this.refAvg.length; f++) {
        if (!Number.isFinite(this.refAvg[f]) || this.refAvg[f] <= 0)
          throw corruptIndexError("damaged refAvg table (non-positive or non-finite)", this.errOpts);
      }
      for (let c = 0; c < header.n_refs; c++) {
        if (this.refDoc[c] >= this.n)
          throw corruptIndexError(`damaged refDoc[${c}]=${this.refDoc[c]} >= n_skills=${this.n}`, this.errOpts);
      }
      const parentPhraseCount = new Uint32Array(this.n);
      for (let u = 0; u < header.n_phrases; u++) {
        const doc = this.phraseDoc[u];
        const rp = this.phraseRef[u];
        if (doc >= this.n || rp > header.n_refs || this.phraseKind[u] > 1 || rp > 0 && this.refDoc[rp - 1] !== doc) {
          throw corruptIndexError(`damaged phrase metadata at unit ${u}`, this.errOpts);
        }
        if (rp === 0)
          parentPhraseCount[doc] = parentPhraseCount[doc] + 1;
      }
      for (let d = 0; d < this.n; d++) {
        if (parentPhraseCount[d] > this.docPhraseCount[d])
          parentPhraseCount[d] = this.docPhraseCount[d];
      }
      this.docParentPhraseCount = parentPhraseCount;
      if (this.hasNgrams) {
        this.ngramOff = this.viewU32(...s.ngramOff);
        this.ngramNorm = this.viewF32(...s.ngramNorm);
        const nNgramPost = header.n_ngram_postings;
        if (this.ngramOff[0] !== 0 || this.ngramOff[NGRAM_BUCKETS] !== nNgramPost) {
          throw corruptIndexError(`damaged ngramOff endpoints (start=${this.ngramOff[0]}, end=${this.ngramOff[NGRAM_BUCKETS]}, expected 0..${nNgramPost})`, this.errOpts);
        }
        for (let b = 0; b < NGRAM_BUCKETS; b++) {
          if (this.ngramOff[b] > this.ngramOff[b + 1]) {
            throw corruptIndexError(`non-monotonic ngramOff at bucket ${b} (${this.ngramOff[b]} > ${this.ngramOff[b + 1]})`, this.errOpts);
          }
        }
        for (let d = 0; d < this.n; d++) {
          const norm = this.ngramNorm[d];
          if (!Number.isFinite(norm) || norm < 0) {
            throw corruptIndexError(`damaged ngramNorm[${d}]=${norm} (must be finite >= 0)`, this.errOpts);
          }
        }
        this._ngramOff = this.ngramOff;
        this._ngramDocMem = buf ? this.viewU32(...s.ngramDoc) : null;
        this._ngramTfMem = buf ? this.viewU16(...s.ngramTf) : null;
        const bIdf = new Float32Array(NGRAM_BUCKETS);
        for (let b = 0; b < NGRAM_BUCKETS; b++) {
          bIdf[b] = ngramBucketIdf(this.ngramOff[b + 1] - this.ngramOff[b], this.n);
        }
        this._ngramBucketIdf = bIdf;
        this.validatedNgramBuckets = buf ? new Uint8Array(NGRAM_BUCKETS) : null;
      } else {
        this.ngramOff = EMPTY_U32;
        this._ngramOff = EMPTY_U32;
        this.ngramNorm = EMPTY_F32;
        this._ngramDocMem = null;
        this._ngramTfMem = null;
        this._ngramBucketIdf = EMPTY_F32;
        this.validatedNgramBuckets = null;
      }
    }
  }
  get _diskBytesRead() {
    return this._readBytes;
  }
  get _isInMemory() {
    return this.buf !== null;
  }
  get fileSize() {
    return this.buf !== null ? this.buf.byteLength : fstatSync(this.fd).size;
  }
  static open(path, fixArgv, prefix, inMemMaxBytes = DEFAULT_IN_MEM_MAX_BYTES, catalog, hintCmd) {
    return _IndexReader.openInternal(path, true, fixArgv, prefix, inMemMaxBytes, catalog, hintCmd);
  }
  static openMeta(path, fixArgv, prefix, catalog, hintCmd) {
    return _IndexReader.openInternal(path, false, fixArgv, prefix, 0, catalog, hintCmd);
  }
  fileDigest(check) {
    check?.();
    if (this.buf !== null) {
      if (this._digest === null) {
        this._digest = { size: this.buf.byteLength, sha256: createHash("sha256").update(this.buf).digest("hex") };
      }
      return this._digest;
    }
    const size = fstatSync(this.fd).size;
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let pos = 0;
    while (pos < size) {
      check?.();
      const n = readSync(this.fd, chunk, 0, Math.min(chunk.length, size - pos), pos);
      if (n <= 0)
        throw corruptIndexError(`short read during fileDigest (expected ${size} bytes, got ${pos})`, this.errOpts);
      this._readBytes += n;
      hash.update(chunk.subarray(0, n));
      pos += n;
    }
    return { size, sha256: hash.digest("hex") };
  }
  static openInternal(path, requireSupportedRanker, fixArgv, prefix, inMemMaxBytes = DEFAULT_IN_MEM_MAX_BYTES, catalog, hintCmd) {
    let fd;
    try {
      fd = openSync(path, "r");
    } catch (e) {
      if (e.code === "ENOENT") {
        throw new ResolverError("skill_index_missing", "The skill index file is missing.", {
          suggestion: `Build it with ${hintCmd || `${formatCliPrefix(prefix)}skills index build`}.`,
          ...fixArgv ? { argv: fixArgv } : {}
        }, catalog ? { catalog } : {});
      }
      throw e;
    }
    const baseErr = { catalog, fixArgv, ...hintCmd ? { hintCmd } : {}, prefix };
    let bytesRead = 0;
    try {
      const size = fstatSync(fd).size;
      if (size < PREFIX)
        throw corruptIndexError(`file too small (${size} bytes < ${PREFIX} byte prefix; version unknown)`, baseErr);
      const pre = readExactFd(fd, 0, PREFIX, baseErr, "prefix");
      bytesRead += PREFIX;
      if (new TextDecoder().decode(pre.subarray(0, 8)) !== MAGIC) {
        throw corruptIndexError("invalid magic prefix (not a skill index; version unknown)", baseErr);
      }
      const hl = new DataView(pre.buffer).getUint32(8, true);
      if (hl === 0 || hl > size - PREFIX || hl > 16 * 1024 * 1024) {
        throw corruptIndexError(`invalid header length ${hl} for file size ${size} (version unknown)`, baseErr);
      }
      const hb = readExactFd(fd, PREFIX, hl, baseErr, "header");
      bytesRead += hl;
      if (!Buffer.from(createHash("sha256").update(hb).digest()).equals(Buffer.from(pre.subarray(12, 44)))) {
        throw corruptIndexError("header sha256 checksum mismatch (version unknown)", baseErr);
      }
      let header;
      try {
        header = JSON.parse(new TextDecoder().decode(hb));
      } catch {
        throw corruptIndexError("header is not valid JSON (version unknown)", baseErr);
      }
      if (!header || typeof header !== "object" || Array.isArray(header)) {
        throw corruptIndexError("header JSON is not an object (version unknown)", baseErr);
      }
      const foundVer = typeof header.ranker?.version === "number" ? header.ranker.version : "unknown";
      const errWithVer = { ...baseErr, foundVersion: foundVer };
      if (header.format !== INDEX_FORMAT || header.endian !== "le") {
        throw incompatibleIndexError(`format=${String(header.format)}, endian=${String(header.endian)}`, errWithVer);
      }
      if (requireSupportedRanker) {
        if (header.ranker?.id !== RANKER_ID) {
          throw incompatibleIndexError(`ranker.id="${String(header.ranker?.id)}" (expected "${RANKER_ID}")`, errWithVer);
        }
        if (header.tokenizer !== TOKENIZER_ID) {
          throw incompatibleIndexError(`tokenizer="${String(header.tokenizer)}" (expected "${TOKENIZER_ID}")`, errWithVer);
        }
        if (!SUPPORTED_READ_RANKER_VERSIONS.includes(header.ranker.version)) {
          throw incompatibleIndexError(`ranker.version=${String(header.ranker.version)}`, errWithVer);
        }
      }
      const validRange = (v) => Array.isArray(v) && v.length === 2 && Number.isSafeInteger(v[0]) && v[0] >= 0 && Number.isSafeInteger(v[1]) && v[1] >= 0;
      const nonNegInt = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
      const s = header.sections;
      const sectionEntries = s && typeof s === "object" && !Array.isArray(s) ? Object.entries(s) : [];
      if (!nonNegInt(header.n_skills) || sectionEntries.length === 0 || !sectionEntries.every(([, v]) => validRange(v)) || !validRange(s?.metaOff) || !validRange(s?.meta) || s.metaOff[1] !== (header.n_skills + 1) * 4) {
        throw corruptIndexError(`damaged metadata section bounds (n_skills=${String(header.n_skills)})`, errWithVer);
      }
      if (s.metaOff[0] % 4 !== 0) {
        throw corruptIndexError(`misaligned metaOff offset ${s.metaOff[0]} (must be 4-byte aligned)`, errWithVer);
      }
      const minSectionOff = PREFIX + hl;
      for (const [secName, span] of sectionEntries) {
        if (span[0] < minSectionOff || span[0] + span[1] > size) {
          throw corruptIndexError(`section "${secName}" span [${span[0]}, ${span[0] + span[1]}] outside valid body [${minSectionOff}, ${size}]`, errWithVer);
        }
      }
      if (requireSupportedRanker) {
        if (!nonNegInt(header.n_terms) || !nonNegInt(header.n_postings) || !nonNegInt(header.n_phrases) || !nonNegInt(header.n_phrase_postings) || !nonNegInt(header.n_refs) || !nonNegInt(header.n_ref_postings) || !RANK_SECTIONS.every((k) => validRange(s?.[k]))) {
          throw corruptIndexError("missing or invalid ranker section descriptors", errWithVer);
        }
        const sec = header.sections;
        if (sec.avg[1] !== 24 || sec.lens[1] !== header.n_skills * 12 || sec.termOff[1] !== (header.n_terms + 1) * 4 || sec.termDf[1] !== header.n_terms * 4 || sec.postOff[1] !== (header.n_terms + 1) * 4 || sec.postDoc[1] !== header.n_postings * 4 || sec.postTf[1] !== header.n_postings * 6 || sec.docPhraseCount[1] !== header.n_skills * 4 || sec.phraseDoc[1] !== header.n_phrases * 4 || sec.phraseRef[1] !== header.n_phrases * 4 || sec.phraseKind[1] !== header.n_phrases || sec.phraseIdf[1] !== header.n_phrases * 8 || sec.phrasePostOff[1] !== (header.n_terms + 1) * 4 || sec.phrasePostId[1] !== header.n_phrase_postings * 4 || sec.docRefCount[1] !== header.n_skills * 4 || sec.refAvg[1] !== 16 || sec.refDoc[1] !== header.n_refs * 4 || sec.refLens[1] !== header.n_refs * 8 || sec.refPostOff[1] !== (header.n_terms + 1) * 4 || sec.refPostId[1] !== header.n_ref_postings * 4 || sec.refPostTf[1] !== header.n_ref_postings * 4) {
          throw corruptIndexError("index section byte lengths do not match header counts", errWithVer);
        }
        for (const k of ALIGN8_SECTIONS) {
          if (sec[k][0] % 8 !== 0)
            throw corruptIndexError(`misaligned 8-byte section "${k}" at offset ${sec[k][0]}`, errWithVer);
        }
        for (const k of ALIGN4_BASE_SECTIONS) {
          if (sec[k][0] % 4 !== 0)
            throw corruptIndexError(`misaligned 4-byte section "${k}" at offset ${sec[k][0]}`, errWithVer);
        }
        for (const k of ALIGN2_BASE_SECTIONS) {
          if (sec[k][0] % 2 !== 0)
            throw corruptIndexError(`misaligned 2-byte section "${k}" at offset ${sec[k][0]}`, errWithVer);
        }
        if (header.ranker.version === 4) {
          if (!nonNegInt(header.n_ngram_postings) || !NGRAM_SECTIONS.every((k) => validRange(s?.[k]))) {
            throw corruptIndexError("missing required v4 n-gram section descriptors", errWithVer);
          }
          const nOff = sec.ngramOff;
          const nDoc = sec.ngramDoc;
          const nTf = sec.ngramTf;
          const nNorm = sec.ngramNorm;
          if (nOff[1] !== (NGRAM_BUCKETS + 1) * 4 || nDoc[1] !== header.n_ngram_postings * 4 || nTf[1] !== header.n_ngram_postings * 2 || nNorm[1] !== header.n_skills * 4) {
            throw corruptIndexError(`v4 n-gram section lengths mismatch (n_ngram_postings=${header.n_ngram_postings}, n_skills=${header.n_skills})`, errWithVer);
          }
          if (nOff[0] % 4 !== 0 || nDoc[0] % 4 !== 0 || nNorm[0] % 4 !== 0 || nTf[0] % 2 !== 0) {
            throw corruptIndexError(`misaligned v4 n-gram section offsets (off=${nOff[0]}, doc=${nDoc[0]}, tf=${nTf[0]}, norm=${nNorm[0]})`, errWithVer);
          }
        }
      }
      const end = Math.max(...sectionEntries.map(([, [o, l]]) => o + l));
      if (!Number.isFinite(end) || end > size || size - end > 8) {
        throw corruptIndexError(`truncated or oversized file (sections end at ${end}, file size ${size})`, errWithVer);
      }
      if (requireSupportedRanker && size <= inMemMaxBytes) {
        const buf = new Uint8Array(size);
        let got = 0;
        while (got < size) {
          const r = readSync(fd, buf, got, size - got, got);
          if (r === 0)
            throw corruptIndexError(`short read while loading index into memory (expected ${size} bytes, got ${got})`, errWithVer);
          got += r;
        }
        bytesRead += got;
        const openFd = fd;
        fd = -1;
        closeSync(openFd);
        return new _IndexReader(-1, buf, header, false, errWithVer, bytesRead);
      }
      return new _IndexReader(fd, null, header, !requireSupportedRanker, errWithVer, bytesRead);
    } catch (e) {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
        }
      }
      throw e;
    }
  }
  close() {
    if (this.fd >= 0) {
      const fd = this.fd;
      this.fd = -1;
      try {
        closeSync(fd);
      } catch {
      }
    }
  }
  read(offset, length) {
    if (this.buf !== null) {
      if (offset < 0 || length < 0 || offset + length > this.buf.byteLength) {
        throw corruptIndexError(`section read [${offset}, ${offset + length}] out of bounds for buffer size ${this.buf.byteLength}`, this.errOpts);
      }
      return this.buf.subarray(offset, offset + length);
    }
    const b = new Uint8Array(length);
    let got = 0;
    while (got < length) {
      const r = readSync(this.fd, b, got, length - got, offset + got);
      if (r === 0)
        throw corruptIndexError(`short read at offset ${offset} (expected ${length} bytes, got ${got})`, this.errOpts);
      this._readBytes += r;
      got += r;
    }
    return b;
  }
  viewU8(offset, length) {
    return this.read(offset, length);
  }
  viewU16(offset, length) {
    if (this.buf !== null)
      return new Uint16Array(this.buf.buffer, this.buf.byteOffset + offset, length >>> 1);
    return new Uint16Array(this.read(offset, length).buffer);
  }
  viewU32(offset, length) {
    if (this.buf !== null)
      return new Uint32Array(this.buf.buffer, this.buf.byteOffset + offset, length >>> 2);
    return new Uint32Array(this.read(offset, length).buffer);
  }
  viewF32(offset, length) {
    if (this.buf !== null)
      return new Float32Array(this.buf.buffer, this.buf.byteOffset + offset, length >>> 2);
    return new Float32Array(this.read(offset, length).buffer);
  }
  viewF64(offset, length) {
    if (this.buf !== null)
      return new Float64Array(this.buf.buffer, this.buf.byteOffset + offset, length >>> 3);
    return new Float64Array(this.read(offset, length).buffer);
  }
  get isMetaOnly() {
    return this.metaOnly;
  }
  termIndex(term) {
    if (this.metaOnly)
      throw corruptIndexError("metadata-only index reader", this.errOpts);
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
      throw corruptIndexError("metadata-only index reader", this.errOpts);
    const d = this.termDf[ti];
    if (d < 1 || d > this.n)
      throw corruptIndexError(`damaged termDf=${d} (expected 1..${this.n}) at term index ${ti}`, this.errOpts);
    return d;
  }
  _postingsView(ti) {
    if (this.metaOnly)
      throw corruptIndexError("metadata-only index reader", this.errOpts);
    const a = this.postOff[ti];
    const b = this.postOff[ti + 1];
    if (a > b || b > this.header.n_postings)
      throw corruptIndexError(`damaged core posting offset [${a}, ${b}] > ${this.header.n_postings}`, this.errOpts);
    const c = b - a;
    if (c === 0)
      return { docs: EMPTY_U32, tfs: EMPTY_U16 };
    const s = this.header.sections;
    const docs = this.viewU32(s.postDoc[0] + a * 4, c * 4);
    for (let i = 0; i < docs.length; i++)
      if (docs[i] >= this.n)
        throw corruptIndexError(`damaged core posting doc id ${docs[i]} >= n_skills=${this.n}`, this.errOpts);
    return {
      docs,
      tfs: this.viewU16(s.postTf[0] + a * 6, c * 6)
    };
  }
  postings(ti) {
    const view = this._postingsView(ti);
    if (view.docs.length === 0)
      return { docs: new Uint32Array(0), tfs: new Uint16Array(0) };
    return this.buf !== null ? { docs: view.docs.slice(), tfs: view.tfs.slice() } : view;
  }
  _phrasePostingsView(ti) {
    if (this.metaOnly)
      throw corruptIndexError("metadata-only index reader", this.errOpts);
    const a = this.phrasePostOff[ti];
    const b = this.phrasePostOff[ti + 1];
    if (a > b || b > this.header.n_phrase_postings)
      throw corruptIndexError(`damaged phrase posting offset [${a}, ${b}] > ${this.header.n_phrase_postings}`, this.errOpts);
    const c = b - a;
    if (c === 0)
      return EMPTY_U32;
    const ids = this.viewU32(this.header.sections.phrasePostId[0] + a * 4, c * 4);
    for (let i = 0; i < ids.length; i++)
      if (ids[i] >= this.header.n_phrases)
        throw corruptIndexError(`damaged phrase posting id ${ids[i]} >= n_phrases=${this.header.n_phrases}`, this.errOpts);
    return ids;
  }
  phrasePostings(ti) {
    const view = this._phrasePostingsView(ti);
    if (view.length === 0)
      return new Uint32Array(0);
    return this.buf !== null ? view.slice() : view;
  }
  _refPostingsView(ti) {
    if (this.metaOnly)
      throw corruptIndexError("metadata-only index reader", this.errOpts);
    const a = this.refPostOff[ti];
    const b = this.refPostOff[ti + 1];
    if (a > b || b > this.header.n_ref_postings)
      throw corruptIndexError(`damaged ref posting offset [${a}, ${b}] > ${this.header.n_ref_postings}`, this.errOpts);
    const c = b - a;
    if (c === 0)
      return { refs: EMPTY_U32, tfs: EMPTY_U16 };
    const s = this.header.sections;
    const refs = this.viewU32(s.refPostId[0] + a * 4, c * 4);
    for (let i = 0; i < refs.length; i++)
      if (refs[i] >= this.header.n_refs)
        throw corruptIndexError(`damaged ref posting id ${refs[i]} >= n_refs=${this.header.n_refs}`, this.errOpts);
    return {
      refs,
      tfs: this.viewU16(s.refPostTf[0] + a * 4, c * 4)
    };
  }
  refPostings(ti) {
    const view = this._refPostingsView(ti);
    if (view.refs.length === 0)
      return { refs: new Uint32Array(0), tfs: new Uint16Array(0) };
    return this.buf !== null ? { refs: view.refs.slice(), tfs: view.tfs.slice() } : view;
  }
  _validateNgramBucketMem(bucket, a, b) {
    if (!this.validatedNgramBuckets || this.validatedNgramBuckets[bucket] !== 0)
      return;
    const docs = this._ngramDocMem;
    const tfs = this._ngramTfMem;
    for (let k = a; k < b; k++) {
      const d = docs[k];
      const tf = tfs[k];
      if (d >= this.n)
        throw corruptIndexError(`damaged n-gram posting doc id ${d} >= n_skills=${this.n} in bucket ${bucket}`, this.errOpts);
      if (k > a && d <= docs[k - 1])
        throw corruptIndexError(`duplicate or unsorted n-gram posting doc id ${d} in bucket ${bucket}`, this.errOpts);
      if (tf === 0)
        throw corruptIndexError(`zero n-gram posting tf at doc ${d} in bucket ${bucket}`, this.errOpts);
      const norm = this.ngramNorm[d];
      if (!Number.isFinite(norm) || norm <= 0)
        throw corruptIndexError(`posted n-gram doc ${d} has non-positive or non-finite ngramNorm=${norm}`, this.errOpts);
    }
    this.validatedNgramBuckets[bucket] = 1;
  }
  _ngramPostingsView(bucket) {
    if (this.metaOnly)
      throw corruptIndexError("metadata-only index reader", this.errOpts);
    if (!this.hasNgrams)
      return { docs: EMPTY_U32, tfs: EMPTY_U16 };
    if (!Number.isInteger(bucket) || bucket < 0 || bucket >= NGRAM_BUCKETS) {
      throw corruptIndexError(`invalid n-gram bucket ${bucket} (expected 0..${NGRAM_BUCKETS - 1})`, this.errOpts);
    }
    const a = this.ngramOff[bucket];
    const b = this.ngramOff[bucket + 1];
    const maxP = this.header.n_ngram_postings;
    if (a > b || b > maxP)
      throw corruptIndexError(`damaged n-gram posting offset [${a}, ${b}] > ${maxP}`, this.errOpts);
    const c = b - a;
    if (c === 0)
      return { docs: EMPTY_U32, tfs: EMPTY_U16 };
    if (this._ngramDocMem !== null && this._ngramTfMem !== null) {
      this._validateNgramBucketMem(bucket, a, b);
      return { docs: this._ngramDocMem.subarray(a, b), tfs: this._ngramTfMem.subarray(a, b) };
    }
    const s = this.header.sections;
    const docs = this.viewU32(s.ngramDoc[0] + a * 4, c * 4);
    const tfs = this.viewU16(s.ngramTf[0] + a * 2, c * 2);
    for (let i = 0; i < c; i++) {
      const d = docs[i];
      const tf = tfs[i];
      if (d >= this.n)
        throw corruptIndexError(`damaged n-gram posting doc id ${d} >= n_skills=${this.n} in bucket ${bucket}`, this.errOpts);
      if (i > 0 && d <= docs[i - 1])
        throw corruptIndexError(`duplicate or unsorted n-gram posting doc id ${d} in bucket ${bucket}`, this.errOpts);
      if (tf === 0)
        throw corruptIndexError(`zero n-gram posting tf at doc ${d} in bucket ${bucket}`, this.errOpts);
      const norm = this.ngramNorm[d];
      if (!Number.isFinite(norm) || norm <= 0)
        throw corruptIndexError(`posted n-gram doc ${d} has non-positive or non-finite ngramNorm=${norm}`, this.errOpts);
    }
    return { docs, tfs };
  }
  ngramDf(bucket) {
    if (!this.hasNgrams || bucket < 0 || bucket >= NGRAM_BUCKETS)
      return 0;
    const a = this.ngramOff[bucket];
    const b = this.ngramOff[bucket + 1];
    const maxP = this.header.n_ngram_postings;
    if (a > b || b > maxP)
      throw corruptIndexError(`damaged n-gram posting offset [${a}, ${b}] > ${maxP}`, this.errOpts);
    const bdf = b - a;
    if (bdf > this.n)
      throw corruptIndexError(`damaged n-gram bucket df ${bdf} > n_skills=${this.n} in bucket ${bucket}`, this.errOpts);
    return bdf;
  }
  ngramPostings(bucket) {
    const view = this._ngramPostingsView(bucket);
    if (view.docs.length === 0)
      return { docs: new Uint32Array(0), tfs: new Uint16Array(0) };
    return this.buf !== null ? { docs: view.docs.slice(), tfs: view.tfs.slice() } : view;
  }
  meta(doc) {
    let m = this.metaCache.get(doc);
    if (!m) {
      const a = this.metaOff[doc];
      const b = this.metaOff[doc + 1];
      if (a > b || b > this.header.sections.meta[1]) {
        throw corruptIndexError(`damaged metadata offsets [${a}, ${b}] for doc ${doc}`, this.errOpts);
      }
      try {
        m = JSON.parse(this.decoder.decode(this.read(this.header.sections.meta[0] + a, b - a)));
      } catch {
        throw corruptIndexError(`malformed metadata JSON for doc ${doc}`, this.errOpts);
      }
      this.metaCache.set(doc, m);
      this.readIds.set(m.id, doc);
    }
    return m;
  }
  docOfId(id, check) {
    if (this.n === 0)
      return -1;
    if (this.idMap)
      return this.idMap.get(id) ?? -1;
    const read = this.readIds.get(id);
    if (read !== void 0)
      return read;
    if (this.header.ids_sorted === false || ++this.idLookups > 64)
      return this.loadIdMap(check).get(id) ?? -1;
    let lo = 0;
    let hi = this.n - 1;
    let loId = null;
    let hiId = null;
    while (lo <= hi) {
      const mid = lo + hi >>> 1;
      const midId = this.meta(mid).id;
      if (loId !== null && midId < loId || hiId !== null && midId > hiId)
        return this.loadIdMap(check).get(id) ?? -1;
      if (midId === id)
        return mid;
      if (midId < id) {
        lo = mid + 1;
        loId = midId;
      } else {
        hi = mid - 1;
        hiId = midId;
      }
    }
    return -1;
  }
  hasId(id, check) {
    return this.docOfId(id, check) >= 0;
  }
  allIds(check) {
    return this.idMap ?? this.loadIdMap(check);
  }
  loadIdMap(check) {
    const ids = /* @__PURE__ */ new Map();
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
          throw corruptIndexError(`damaged metadata offsets [${a}, ${b}] for doc ${d}`, this.errOpts);
        try {
          m = JSON.parse(this.decoder.decode(raw.subarray(a, b)));
        } catch {
          throw corruptIndexError(`malformed metadata JSON for doc ${d}`, this.errOpts);
        }
        this.metaCache.set(d, m);
      }
      if (!ids.has(m.id))
        ids.set(m.id, d);
    }
    this.idMap = ids;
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
function actorDigest(actorId) {
  if (typeof actorId !== "string")
    return void 0;
  const trimmed = actorId.trim();
  if (!trimmed)
    return void 0;
  return createHash2("sha256").update(JSON.stringify(["gbrain-skill-resolver-actor", 1, trimmed])).digest("hex").slice(0, 32);
}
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
    return { v: 1, turn: s.turn, spent: s.spent, last: s.last, again: s.again && typeof s.again === "object" ? s.again : {}, ...depLastOf(s), ...activatedOf(s), ...historyOf(s), ...applicabilitySessionOf(s), picker_cache: s.picker_cache };
  } catch {
    return freshState();
  }
}
var MAX_ACTIVATED_CONTEXTS = 64;
var MAX_ACTIVATED_IDS_PER_CTX = 256;
var historyOf = (s) => Number.isSafeInteger(s.history) && s.history >= 0 ? { history: s.history } : {};
function sanitizeSkillId(raw) {
  if (typeof raw !== "string")
    return "";
  const s = raw.trim();
  if (s.length > 256 || /[\u0000-\u001f\u007f<>]/.test(s))
    return "";
  return s;
}
function sanitizeSkillIdList(raw, maxLen = 8) {
  if (!Array.isArray(raw))
    return [];
  return [...new Set(raw.map(sanitizeSkillId).filter(Boolean))].slice(0, maxLen);
}
function sanitizeTopicHashes(raw) {
  if (!Array.isArray(raw))
    return [];
  return [...new Set(raw.filter((x) => typeof x === "string" && /^[0-9a-f]{12}$/.test(x)))].slice(0, 24);
}
function sanitizeGuardrails(raw) {
  if (!Array.isArray(raw))
    return [];
  return raw.filter((x) => typeof x === "string" && x.trim().length > 0 && x.trim().length <= 96 && !/[\u0000-\u001f\u007f<>]/.test(x)).map((x) => x.trim()).slice(0, 4);
}
function sanitizeCatalogName(raw) {
  return typeof raw === "string" && raw.length > 0 && raw.length <= 128 && !/[\u0000-\u001f\u007f<>]/.test(raw) ? raw : void 0;
}
function sanitizeActiveTask(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return void 0;
  const o = raw;
  const skillId = typeof o.skill_id === "string" ? o.skill_id.trim() : "";
  if (skillId.length > 256 || /[\u0000-\u001f\u007f<>]/.test(skillId))
    return void 0;
  const status = o.status === "active" || o.status === "paused" || o.status === "cancelled" ? o.status : null;
  if (!status)
    return void 0;
  if (!skillId && status !== "cancelled")
    return void 0;
  const topicHashes = sanitizeTopicHashes(o.topic_hashes);
  const turn = typeof o.turn === "number" && Number.isSafeInteger(o.turn) && o.turn >= 0 ? o.turn : 0;
  const updatedAt = typeof o.updated_at === "number" && Number.isFinite(o.updated_at) && o.updated_at >= 0 ? o.updated_at : 0;
  const ttlMs = typeof o.ttl_ms === "number" && Number.isFinite(o.ttl_ms) && o.ttl_ms > 0 ? Math.min(o.ttl_ms, SESSION_TTL_MS) : 30 * 60 * 1e3;
  const catalog = sanitizeCatalogName(o.catalog);
  const guardrails = sanitizeGuardrails(o.guardrails);
  const confirmedSkills = sanitizeSkillIdList(o.confirmed_skills, 8);
  const cohortSkills = sanitizeSkillIdList(o.cohort_skills, 8);
  const actorHash = typeof o.actor_hash === "string" && /^[0-9a-f]{32}$/.test(o.actor_hash) ? o.actor_hash : void 0;
  const audience = o.audience === "owner" || o.audience === "others" ? o.audience : void 0;
  return {
    skill_id: skillId,
    ...catalog ? { catalog } : {},
    turn,
    updated_at: updatedAt,
    ttl_ms: ttlMs,
    status,
    ...guardrails.length ? { guardrails } : {},
    ...topicHashes.length ? { topic_hashes: topicHashes } : {},
    ...o.read_confirmed === true ? { read_confirmed: true } : {},
    ...confirmedSkills.length ? { confirmed_skills: confirmedSkills } : {},
    ...cohortSkills.length ? { cohort_skills: cohortSkills } : {},
    ...o.confirmed_mandatory === true ? { confirmed_mandatory: true } : {},
    ...actorHash ? { actor_hash: actorHash } : {},
    ...audience ? { audience } : {}
  };
}
function sanitizePendingTask(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return void 0;
  const o = raw;
  if (!Array.isArray(o.candidates))
    return void 0;
  const seen = /* @__PURE__ */ new Set();
  const candidates = [];
  for (const item of o.candidates) {
    if (candidates.length >= 8)
      break;
    if (!item || typeof item !== "object" || Array.isArray(item))
      continue;
    const rec = item;
    const skillId = sanitizeSkillId(rec.skill_id);
    if (!skillId || seen.has(skillId))
      continue;
    seen.add(skillId);
    const catalog = sanitizeCatalogName(rec.catalog);
    const guardrails = sanitizeGuardrails(rec.guardrails);
    candidates.push({
      skill_id: skillId,
      ...catalog ? { catalog } : {},
      ...guardrails.length ? { guardrails } : {},
      ...rec.mandatory_check === true ? { mandatory_check: true } : {}
    });
  }
  if (candidates.length === 0)
    return void 0;
  const turn = typeof o.turn === "number" && Number.isSafeInteger(o.turn) && o.turn >= 0 ? o.turn : 0;
  const updatedAt = typeof o.updated_at === "number" && Number.isFinite(o.updated_at) && o.updated_at >= 0 ? o.updated_at : 0;
  const ttlMs = typeof o.ttl_ms === "number" && Number.isFinite(o.ttl_ms) && o.ttl_ms > 0 ? Math.min(o.ttl_ms, SESSION_TTL_MS) : 30 * 60 * 1e3;
  const topicHashes = sanitizeTopicHashes(o.topic_hashes);
  const actorHash = typeof o.actor_hash === "string" && /^[0-9a-f]{32}$/.test(o.actor_hash) ? o.actor_hash : void 0;
  const audience = o.audience === "owner" || o.audience === "others" ? o.audience : void 0;
  return {
    candidates,
    turn,
    updated_at: updatedAt,
    ttl_ms: ttlMs,
    ...topicHashes.length ? { topic_hashes: topicHashes } : {},
    ...actorHash ? { actor_hash: actorHash } : {},
    ...audience ? { audience } : {}
  };
}
function applicabilitySessionOf(s) {
  const out = {};
  if (s.checks_seen && typeof s.checks_seen === "object" && !Array.isArray(s.checks_seen)) {
    const clean = {};
    let count = 0;
    for (const [k, v] of Object.entries(s.checks_seen)) {
      if (count >= 256 || !k || k.length > 256 || !Array.isArray(v))
        continue;
      const list = v.filter((x) => typeof x === "string" && x.length > 0 && x.length <= 64).slice(0, 32);
      if (list.length) {
        clean[k] = list;
        count++;
      }
    }
    if (count > 0)
      out.checks_seen = clean;
  }
  if (typeof s.checks_resurfaced === "number" && Number.isSafeInteger(s.checks_resurfaced) && s.checks_resurfaced > 0) {
    out.checks_resurfaced = Math.min(s.checks_resurfaced, 64);
  }
  if (Array.isArray(s.hinted_sets)) {
    const sets = [...new Set(s.hinted_sets.filter((x) => typeof x === "string" && x.length > 0 && x.length <= 64))].slice(0, 32);
    if (sets.length)
      out.hinted_sets = sets;
  }
  const activeTask = sanitizeActiveTask(s.active_task);
  if (activeTask)
    out.active_task = activeTask;
  const pendingTask = sanitizePendingTask(s.pending_task);
  if (pendingTask)
    out.pending_task = pendingTask;
  if (typeof s.active_task_rev === "number" && Number.isSafeInteger(s.active_task_rev) && s.active_task_rev > 0) {
    out.active_task_rev = s.active_task_rev;
  }
  return out;
}
function depLastOf(s) {
  const raw = s.dep_last;
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return {};
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= MAX_SESSION_IDS)
      break;
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      out[k] = v;
      count++;
    }
  }
  return count > 0 ? { dep_last: out } : {};
}
function activatedOf(s) {
  const raw = s.activated;
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return {};
  const out = {};
  let contexts = 0;
  for (const [ctx, list] of Object.entries(raw)) {
    if (contexts >= MAX_ACTIVATED_CONTEXTS)
      break;
    if (!Array.isArray(list))
      continue;
    const clean = list.filter((x) => typeof x === "string" && x.length > 0 && x.length <= 256).slice(0, MAX_ACTIVATED_IDS_PER_CTX);
    if (clean.length > 0) {
      out[ctx] = clean;
      contexts++;
    }
  }
  return contexts > 0 ? { activated: out } : {};
}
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
async function reserveActivationSession(home, key, opts) {
  const noop = async () => {
  };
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
        return { ok: false, rollback: noop };
    } catch {
      return { ok: false, rollback: noop };
    }
  }
  let lease;
  try {
    lease = await acquireLease(`${p}.lock`, { purpose: "session-reserve", leaseMs: 2e3, retries: 15, waitMs: 5 });
  } catch {
    return { ok: false, rollback: noop };
  }
  try {
    const cur = loadSession(home, key);
    if (opts.tokens > 0 && cur.spent + opts.tokens > opts.budget)
      return { ok: false, rollback: noop };
    const now = Date.now();
    const readMatch = Boolean(cur.active_task && cur.active_task.status === "active" && cur.active_task.actor_hash === void 0 && opts.ids.includes(cur.active_task.skill_id));
    const pendingMatch = !readMatch && cur.pending_task && cur.pending_task.actor_hash === void 0 && now - cur.pending_task.updated_at <= cur.pending_task.ttl_ms && (!cur.active_task || cur.active_task.status === "active" || cur.pending_task.turn > cur.active_task.turn) ? cur.pending_task.candidates.find((c) => opts.ids.includes(c.skill_id)) ?? null : null;
    const promotedTask = pendingMatch && cur.pending_task ? {
      skill_id: pendingMatch.skill_id,
      ...pendingMatch.catalog ? { catalog: pendingMatch.catalog } : {},
      turn: cur.pending_task.turn,
      updated_at: now,
      ttl_ms: cur.pending_task.ttl_ms,
      status: "active",
      ...pendingMatch.guardrails?.length ? { guardrails: pendingMatch.guardrails } : {},
      ...cur.pending_task.topic_hashes?.length ? { topic_hashes: cur.pending_task.topic_hashes } : {},
      read_confirmed: true,
      confirmed_skills: [pendingMatch.skill_id],
      cohort_skills: cur.pending_task.candidates.map((c) => c.skill_id),
      ...pendingMatch.mandatory_check ? { confirmed_mandatory: true } : {},
      ...cur.pending_task.audience ? { audience: cur.pending_task.audience } : {}
    } : void 0;
    const next = applyDelta(cur, {
      tokens: opts.tokens,
      suggested: [],
      resuggested: [],
      activated: { ctx: opts.ctx, ids: opts.ids },
      ...readMatch && cur.active_task ? {
        active_task: {
          ...cur.active_task,
          read_confirmed: true,
          confirmed_skills: [.../* @__PURE__ */ new Set([...cur.active_task.confirmed_skills ?? [], cur.active_task.skill_id])].slice(0, 8)
        },
        expected_active_task_rev: cur.active_task_rev ?? 0
      } : promotedTask ? {
        active_task: promotedTask,
        pending_task: null,
        expected_active_task_rev: cur.active_task_rev ?? 0
      } : {},
      activationOnly: true,
      reset: false
    });
    writeFileDurable(p, JSON.stringify(next));
  } finally {
    releaseLease(lease);
  }
  scheduleSessionGc(home);
  const rollback = async () => {
    if (opts.tokens <= 0)
      return;
    let rLease;
    try {
      rLease = await acquireLease(`${p}.lock`, { purpose: "session-rollback", leaseMs: 2e3, retries: 10, waitMs: 5 });
    } catch {
      return;
    }
    try {
      const cur = loadSession(home, key);
      cur.spent = Math.max(0, cur.spent - opts.tokens);
      writeFileDurable(p, JSON.stringify(cur));
    } finally {
      releaseLease(rLease);
    }
  };
  return { ok: true, rollback };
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
  if (!delta.activationOnly)
    s.turn += 1;
  s.spent += delta.tokens;
  for (const id of delta.forget_suggested ?? []) {
    delete s.last[id];
    delete s.again[id];
  }
  for (const id of delta.resuggested)
    s.again[id] = 1;
  for (const id of delta.suggested)
    if (id in s.last || Object.keys(s.last).length < MAX_SESSION_IDS)
      s.last[id] = s.turn;
  if (delta.dep_suggested?.length) {
    const dep = s.dep_last ??= {};
    for (const id of delta.dep_suggested) {
      if (id in dep || Object.keys(dep).length < MAX_SESSION_IDS)
        dep[id] = s.turn;
    }
  }
  if (delta.activated && delta.activated.ids.length > 0) {
    const act = s.activated ??= {};
    const ctx = delta.activated.ctx.slice(0, 256);
    if (!(ctx in act)) {
      const keys = Object.keys(act);
      if (keys.length >= MAX_ACTIVATED_CONTEXTS)
        delete act[keys[0]];
      act[ctx] = [];
    }
    const existing = new Set(act[ctx]);
    for (const id of delta.activated.ids) {
      if (!existing.has(id) && act[ctx].length < MAX_ACTIVATED_IDS_PER_CTX) {
        existing.add(id);
        act[ctx].push(id);
      }
    }
  }
  if (delta.checks_surfaced?.length) {
    const seen = s.checks_seen ??= {};
    for (const [id, fmId] of delta.checks_surfaced) {
      if (!(id in seen) && Object.keys(seen).length >= 256)
        continue;
      const list = seen[id] ??= [];
      if (!list.includes(fmId) && list.length < 32)
        list.push(fmId);
    }
  }
  if (delta.checks_resurfaced_inc && delta.checks_resurfaced_inc > 0) {
    s.checks_resurfaced = (s.checks_resurfaced ?? 0) + delta.checks_resurfaced_inc;
  }
  if (delta.hinted_set) {
    const sets = s.hinted_sets ??= [];
    if (!sets.includes(delta.hinted_set) && sets.length < 32)
      sets.push(delta.hinted_set);
  }
  const currentRev = s.active_task_rev ?? 0;
  const revMatches = delta.expected_active_task_rev === void 0 || delta.expected_active_task_rev === currentRev;
  let casAllowed = revMatches;
  let protectedMutated = false;
  if (delta.active_task !== void 0) {
    const incoming = delta.active_task;
    const diskTask = s.active_task;
    const sameTaskScope = Boolean(diskTask) && incoming !== null && diskTask.skill_id === incoming.skill_id && (diskTask.actor_hash ?? "") === (incoming.actor_hash ?? "");
    const isMonotonicStopUpgrade = !revMatches && sameTaskScope && incoming !== null && (incoming.status === "cancelled" && (diskTask.status === "active" || diskTask.status === "paused") || incoming.status === "paused" && diskTask.status === "active");
    casAllowed = revMatches || isMonotonicStopUpgrade;
    if (casAllowed) {
      if (incoming === null) {
        delete s.active_task;
        protectedMutated = true;
      } else {
        const mergedIncoming = isMonotonicStopUpgrade && diskTask?.read_confirmed && !incoming.read_confirmed ? { ...incoming, read_confirmed: true } : incoming;
        const cleanTask = sanitizeActiveTask(mergedIncoming);
        if (cleanTask) {
          s.active_task = cleanTask;
          protectedMutated = true;
        }
      }
    }
  }
  if (casAllowed && delta.pending_task !== void 0) {
    if (delta.pending_task === null) {
      delete s.pending_task;
      protectedMutated = true;
    } else {
      const cleanPending = sanitizePendingTask(delta.pending_task);
      if (cleanPending) {
        s.pending_task = cleanPending;
        protectedMutated = true;
      }
    }
  }
  if (protectedMutated) {
    s.active_task_rev = currentRev + 1;
  }
  if (delta.picker_cache)
    s.picker_cache = delta.picker_cache;
  if (delta.history !== void 0)
    s.history = delta.history;
  return s;
}
function getSessionActiveTask(home, key, now = Date.now()) {
  const s = loadSession(home, key);
  const t = s.active_task;
  if (!t)
    return null;
  if (t.status === "cancelled")
    return null;
  if (t.status === "active" && (t.read_confirmed !== true || !t.skill_id))
    return null;
  if (t.status === "active" && now - t.updated_at > t.ttl_ms)
    return null;
  return t;
}
async function setSessionActiveTaskStatus(home, key, status, now = Date.now()) {
  const dir = sessionsDir(home);
  ensureDir(dir);
  const p = statePath(home, key);
  let exists = true;
  try {
    statSync(p);
  } catch {
    exists = false;
  }
  if (!exists)
    return false;
  let lease;
  try {
    lease = await acquireLease(`${p}.lock`, { purpose: "session-task-status", leaseMs: 2e3, retries: 5, waitMs: 5 });
  } catch {
    return false;
  }
  try {
    const cur = loadSession(home, key);
    const expectedRev = cur.active_task_rev ?? 0;
    if (status === "paused") {
      const t = cur.active_task;
      if (!t || t.status !== "active" || t.read_confirmed !== true || !t.skill_id)
        return false;
      const next2 = applyDelta(cur, {
        tokens: 0,
        suggested: [],
        resuggested: [],
        activationOnly: true,
        reset: false,
        active_task: { ...t, status: "paused", updated_at: now },
        pending_task: null,
        expected_active_task_rev: expectedRev
      });
      writeFileDurable(p, JSON.stringify(next2));
      return true;
    }
    const scopeSrc = cur.active_task ?? cur.pending_task;
    if (!scopeSrc)
      return false;
    const cancelledTombstone = {
      skill_id: cur.active_task?.skill_id ?? cur.pending_task?.candidates[0]?.skill_id ?? "",
      turn: cur.turn,
      updated_at: now,
      ttl_ms: scopeSrc.ttl_ms,
      status: "cancelled",
      ...scopeSrc.actor_hash ? { actor_hash: scopeSrc.actor_hash } : {},
      ...scopeSrc.audience ? { audience: scopeSrc.audience } : {}
    };
    const next = applyDelta(cur, {
      tokens: 0,
      suggested: [],
      resuggested: [],
      activationOnly: true,
      reset: false,
      active_task: cancelledTombstone,
      pending_task: null,
      expected_active_task_rev: expectedRev
    });
    writeFileDurable(p, JSON.stringify(next));
    return true;
  } finally {
    releaseLease(lease);
  }
}
async function confirmSessionTaskRead(home, key, skillId, opts = {}) {
  const cleanId = sanitizeSkillId(skillId);
  if (!cleanId)
    return false;
  const dir = sessionsDir(home);
  const p = statePath(home, key);
  let exists = true;
  try {
    statSync(p);
  } catch {
    exists = false;
  }
  if (!exists) {
    if (!opts.allowEstablish)
      return false;
    ensureDir(dir);
    try {
      if (readdirSync(dir).length >= MAX_SESSION_FILES)
        return false;
    } catch {
      return false;
    }
  }
  let lease;
  try {
    lease = await acquireLease(`${p}.lock`, { purpose: "session-task-read", leaseMs: 2e3, retries: 5, waitMs: 5 });
  } catch {
    return false;
  }
  try {
    const cur = exists ? loadSession(home, key) : freshState();
    const now = opts.now ?? Date.now();
    const reqActorHash = actorDigest(opts.actorId);
    const reqAudience = opts.audience;
    const actorMatches = (rec) => {
      if (rec.audience === "owner" && reqAudience === "others")
        return false;
      if (rec.actor_hash !== void 0 && reqActorHash !== rec.actor_hash)
        return false;
      if (rec.actor_hash === void 0 && reqActorHash !== void 0)
        return false;
      return true;
    };
    const isExpired = (rec) => now - rec.updated_at > rec.ttl_ms;
    const task = cur.active_task;
    const liveTask = task && !isExpired(task) ? task : null;
    const pending = cur.pending_task;
    const livePending = pending && !isExpired(pending) ? pending : null;
    if (liveTask && !actorMatches(liveTask))
      return false;
    const pendingMatchesActor = Boolean(livePending && actorMatches(livePending));
    const pendingCand = pendingMatchesActor ? livePending.candidates.find((c) => c.skill_id === cleanId) ?? null : null;
    const pendingForeignConflict = Boolean(livePending && !actorMatches(livePending));
    if (liveTask && (liveTask.status === "cancelled" || liveTask.status === "paused")) {
      if (!pendingCand || !livePending || livePending.turn <= liveTask.turn)
        return false;
    }
    const expectedRev = cur.active_task_rev ?? 0;
    const writeConfirmed = (nextTask, clearPending) => {
      const next = applyDelta(cur, {
        tokens: 0,
        suggested: [],
        resuggested: [],
        activationOnly: true,
        reset: false,
        active_task: nextTask,
        ...clearPending ? { pending_task: null } : {},
        expected_active_task_rev: expectedRev
      });
      writeFileDurable(p, JSON.stringify(next));
      return true;
    };
    const promotePending = (cand, pend) => {
      const guardrails = cand.guardrails?.length ? cand.guardrails : opts.guardrails?.length ? opts.guardrails : [];
      const nextTask = {
        skill_id: cand.skill_id,
        ...opts.catalog ?? cand.catalog ? { catalog: opts.catalog ?? cand.catalog } : {},
        turn: pend.turn,
        updated_at: now,
        ttl_ms: opts.ttlMs ?? pend.ttl_ms,
        status: "active",
        ...guardrails.length ? { guardrails } : {},
        ...pend.topic_hashes?.length ? { topic_hashes: pend.topic_hashes } : {},
        read_confirmed: true,
        confirmed_skills: [cand.skill_id],
        cohort_skills: pend.candidates.map((c) => c.skill_id).slice(0, 8),
        ...opts.mandatoryCheck || cand.mandatory_check ? { confirmed_mandatory: true } : {},
        ...pend.actor_hash ? { actor_hash: pend.actor_hash } : {},
        ...pend.audience ? { audience: pend.audience } : {}
      };
      return writeConfirmed(nextTask, true);
    };
    if (liveTask && liveTask.status === "active" && liveTask.read_confirmed === true && liveTask.skill_id) {
      if (liveTask.skill_id === cleanId) {
        const mergedConfirmed = [.../* @__PURE__ */ new Set([...liveTask.confirmed_skills ?? [liveTask.skill_id], cleanId])].slice(0, 8);
        const nextTask = {
          ...liveTask,
          read_confirmed: true,
          updated_at: now,
          confirmed_skills: mergedConfirmed,
          ...opts.mandatoryCheck || pendingCand?.mandatory_check || liveTask.confirmed_mandatory ? { confirmed_mandatory: true } : {},
          ...opts.guardrails?.length && !liveTask.guardrails?.length ? { guardrails: opts.guardrails } : {}
        };
        return writeConfirmed(nextTask, Boolean(pendingCand));
      }
      if (liveTask.cohort_skills?.includes(cleanId)) {
        const mergedConfirmed = [.../* @__PURE__ */ new Set([...liveTask.confirmed_skills ?? [liveTask.skill_id], cleanId])].slice(0, 8);
        const nextTask = {
          ...liveTask,
          read_confirmed: true,
          updated_at: now,
          confirmed_skills: mergedConfirmed,
          ...opts.mandatoryCheck || pendingCand?.mandatory_check || liveTask.confirmed_mandatory ? { confirmed_mandatory: true } : {}
        };
        return writeConfirmed(nextTask, Boolean(pendingCand));
      }
      if (pendingCand && livePending && livePending.turn >= liveTask.turn) {
        return promotePending(pendingCand, livePending);
      }
      return false;
    }
    if (pendingCand && livePending) {
      return promotePending(pendingCand, livePending);
    }
    if (pendingForeignConflict)
      return false;
    if (!opts.allowEstablish)
      return false;
    const establishedTask = {
      skill_id: cleanId,
      ...opts.catalog ? { catalog: opts.catalog } : {},
      turn: cur.turn,
      updated_at: now,
      ttl_ms: opts.ttlMs ?? 30 * 60 * 1e3,
      status: "active",
      ...opts.guardrails?.length ? { guardrails: opts.guardrails } : {},
      read_confirmed: true,
      confirmed_skills: [cleanId],
      ...opts.mandatoryCheck ? { confirmed_mandatory: true } : {},
      ...reqActorHash ? { actor_hash: reqActorHash } : {},
      ...reqAudience ? { audience: reqAudience } : {}
    };
    return writeConfirmed(establishedTask, false);
  } finally {
    releaseLease(lease);
  }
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
              s = { v: 1, turn: raw.turn, spent: raw.spent, last: raw.last, again: raw.again && typeof raw.again === "object" ? raw.again : {}, ...depLastOf(raw), ...activatedOf(raw), ...historyOf(raw), ...applicabilitySessionOf(raw), picker_cache: raw.picker_cache };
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

export {
  isAsideQuestion,
  TOKENIZER_ID,
  lexTerms,
  stripNegatedClausesDetailed,
  stripNegatedClauses,
  queryTermsWithIntent,
  withIntentCues,
  NGRAM_BUCKETS,
  NGRAM_BETA,
  NGRAM_FLOOR,
  emitNgramBuckets,
  ngramBucketIdf,
  RANKER_ID,
  RANKER_VERSION,
  SUPPORTED_READ_RANKER_VERSIONS,
  INDEX_COMPATIBILITY_DOCS,
  FIELDS,
  VARIANT_PARAMS,
  CALIBRATION_SPLIT_SHA256,
  HINT_CHARS,
  EXACT_NAME_PREFIX,
  encodeIndex,
  incompatibleIndexError,
  corruptIndexError,
  IndexReader,
  LANE_GC_FILES,
  actorDigest,
  freshState,
  sessionKey,
  loadSession,
  historyShrank,
  commitSession,
  reserveActivationSession,
  getSessionActiveTask,
  setSessionActiveTaskStatus,
  confirmSessionTaskRead,
  commitSessionAsync,
  resetSession,
  gcSessions,
  gcSessionsAsync,
  sessionGcSettled,
  HERMES_PIN_EPOCH_MAX,
  shouldDeliverHermesPins
};
