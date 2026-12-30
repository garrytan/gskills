/**
 * The skill resolver's word rule, shared with `scoreSkillMatch`
 * (src/core/skill-catalog.ts), which keeps its own stopword list so
 * `list_skills` ranks exactly as before.
 *
 * `splitWords` is the Unicode split both rankers use: lowercase, then cut on
 * every run that is not a letter or a number. `lexTerms` (gbrain-skill-lex-v2)
 * adds CamelCase sub-token splitting for mixed-case identifiers, iterative
 * morphological suffix stripping with consonant undoubling (so running/run,
 * shipping/ship, summarizing/summarize, reminders/remind and weekly/week
 * match), and preserves non-plural -s terms (news, status, postgres, redis).
 * CJK runs become overlapping bigrams (a lone CJK character stays a unigram).
 * `queryTerms` layers high-precision, zero-network conversational intent
 * expansions at a reduced weight on top of the direct query terms.
 *
 * Leaf module: imports only the CJK ranges and the intent cues.
 */
import { CJK_SLUG_CHARS } from '../util/cjk.js';
import { intentCues } from './intent-cues.js';

export const TOKENIZER_ID = 'gbrain-skill-lex-v2';

export const WORD_SPLIT = /[^\p{L}\p{N}]+/u;
export const HAS_CJK = new RegExp(`[${CJK_SLUG_CHARS}]`);
const CJK_SEGMENTS = new RegExp(`[${CJK_SLUG_CHARS}]+|[^${CJK_SLUG_CHARS}]+`, 'g');
const ASCII_ALNUM = /^[A-Za-z0-9]+$/;
const PLURAL_ALLCAPS = /^[A-Z]{2,}s$/;
const CAMEL_PARTS = /[A-Z]+(?=[A-Z][a-z]|\d|$)|[A-Z]?[a-z]+|\d+/g;
const HAS_LOWER = /[a-z]/;
const HAS_UPPER = /[A-Z]/;

/** Lowercased pieces between non-letter, non-number runs (empty pieces included). */
export function splitWords(text: string): string[] {
  return text.toLowerCase().split(WORD_SPLIT);
}

export const STOPWORDS: ReadonlySet<string> = new Set(('a an the and or of to for in on at by with my me is it be this that from as are was were i you your we our us can could ' +
  'would should will do does did have has had not no so if then than but about into over up out what which who how when where why please just also any all ' +
  'some them they their there here its am been being after before without within between through during very really much more most each every other another ' +
  'let might must shall onto').split(' '));

const NON_PLURAL_S_WORDS: ReadonlySet<string> = new Set([
  'news', 'status', 'alias', 'canvas', 'focus', 'bonus', 'virus', 'atlas', 'lens',
  'axis', 'basis', 'analysis', 'gas', 'bus', 'plus', 'macos', 'devops', 'postgres',
  'redis', 'kubernetes', 'cypress', 'pandas', 'cors', 'unix',
]);
const UNDOUBLING_SUFFIXES: ReadonlySet<string> = new Set(['ing', 'ed']);
const KEPT_DOUBLE_CONSONANTS: ReadonlySet<string> = new Set(['l', 's', 'f', 'z']);

function undoubleFinalConsonant(token: string): string {
  const last = token.at(-1);
  if (!last || last !== token.at(-2) || KEPT_DOUBLE_CONSONANTS.has(last) || 'aeiou'.includes(last) || token.length <= 3) return token;
  return token.slice(0, -1);
}

function stripOneSuffix(token: string): string {
  if (token.length <= 3 || NON_PLURAL_S_WORDS.has(token)) return token;
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 4 && token.endsWith('ily')) return `${token.slice(0, -3)}y`;
  for (const suffix of ['ing', 'ed', 'ly', 'es', 's', 'e'] as const) {
    if (!token.endsWith(suffix) || token.length - suffix.length < 3) continue;
    if (suffix === 's' && /(ss|us|is)$/.test(token)) continue;
    if (suffix === 'e' && token.endsWith('ee')) continue;
    if (suffix === 'es' && !/(s|x|z|ch|sh)es$/.test(token)) continue;
    const stripped = token.slice(0, -suffix.length);
    return UNDOUBLING_SUFFIXES.has(suffix) ? undoubleFinalConsonant(stripped) : stripped;
  }
  return token;
}

export function stem(w: string): string {
  let cur = w;
  for (let pass = 0; pass < 3; pass++) {
    const next = stripOneSuffix(cur);
    if (next === cur) return cur;
    cur = next;
  }
  return cur;
}

function pushWord(out: string[], w: string): string | null {
  if (w.length < 2 || STOPWORDS.has(w)) return null;
  const s = stem(w);
  out.push(s);
  return s;
}

function pushRawWord(out: string[], raw: string, wholeOut?: string[], rawWholeOut?: string[]): void {
  const lower = raw.toLowerCase();
  const whole = pushWord(out, lower);
  if (whole) {
    if (wholeOut) wholeOut.push(whole);
    if (rawWholeOut) rawWholeOut.push(lower);
  }
  if (PLURAL_ALLCAPS.test(raw)) {
    const singular = raw.slice(0, -1).toLowerCase();
    if (singular.length >= 2 && !STOPWORDS.has(singular)) {
      const singStem = stem(singular);
      if (singStem !== whole) {
        out.push(singStem);
        if (wholeOut) wholeOut.push(singStem);
      }
    }
    return;
  }
  if (ASCII_ALNUM.test(raw) && HAS_LOWER.test(raw) && HAS_UPPER.test(raw)) {
    const parts = raw.match(CAMEL_PARTS);
    if (parts && parts.length >= 2) {
      for (const p of parts) {
        const pl = p.toLowerCase();
        if (pl.length < 2 || STOPWORDS.has(pl)) continue;
        const ps = stem(pl);
        if (ps !== whole) out.push(ps);
      }
    }
  }
}

function lexWithWhole(text: string, wholeOut?: string[], rawWholeOut?: string[]): string[] {
  const out: string[] = [];
  for (const piece of text.split(WORD_SPLIT)) {
    if (!piece) continue;
    if (!HAS_CJK.test(piece)) { pushRawWord(out, piece, wholeOut, rawWholeOut); continue; }
    for (const seg of piece.match(CJK_SEGMENTS) ?? []) {
      if (!HAS_CJK.test(seg)) { pushRawWord(out, seg, wholeOut, rawWholeOut); continue; }
      if (seg.length === 1) { out.push(seg); if (wholeOut) wholeOut.push(seg); if (rawWholeOut) rawWholeOut.push(seg); continue; }
      for (let i = 0; i + 1 < seg.length; i++) {
        const bi = seg.slice(i, i + 2);
        out.push(bi);
        if (wholeOut) wholeOut.push(bi);
        if (rawWholeOut) rawWholeOut.push(bi);
      }
    }
  }
  return out;
}

/** BM25F terms of a text, in order (duplicates kept). */
export function lexTerms(text: string): string[] {
  return lexWithWhole(text);
}

export interface QueryTerm { term: string; weight: number; direct: boolean; passive?: boolean; expandedFrom?: readonly string[]; cue?: { group: number; name: boolean; confirm?: readonly string[] } }

export const EXPANSION_WEIGHT = 0.55;
/** An intent cue's word in a skill's name, as a share of the most one query word can weigh. */
export const CUE_NAME_WEIGHT = 0.8;
export const PASSIVE_CONTEXT_WEIGHT = 0.05;

const NEGATION_FAST_RE = /\b(?:do\s+not|don['’]t|never|avoid|without|no\s+need\s+to|leave|keep|skip|rather\s+than|instead\s+of)\b|(?:[,;—–][ \t]*(?![ \t])(?:(?:and|or|nor)[ \t]+(?![ \t]))?not\b|\([ \t]*(?![ \t])not\b)/i;
const SUBJECT_BEFORE_NEG: ReadonlySet<string> = new Set([
  'i', 'we', 'you', 'they', 'he', 'she', 'it', 'who', 'that', 'which',
]);
const NEG_POS_ACTION = 'use|run|invoke|load|build|fix|write|create|generate|render|make|add|update|check|return|show|keep|draft|help|leave|just|only|instead|please|turn|convert|export|summarize|summarise|extract|transform|compile|format|produce';
const NEG_GOAL_VERB = 'turn|convert|make|build|create|generate|render|export|compile|format|produce|transform|draft|write|summarize|summarise|extract|parse|read|process|save|analyze|analyse';
// Never consume \r or \n inside a prohibition clause: a line break always terminates the clause.
const NEG_CHAIN_OPEN = "(?:do\\s+not|don['’]t|never|no\\s+need\\s+to|avoid|without|skip|rather\\s+than|instead\\s+of)";
const NEG_CLAUSE_TAIL = `(?:[^!?;:—–\\r\\n,.()\\s]+|[ \\t]+(?!(?:but|instead|however|otherwise|else|unless|just|when|while|${NEG_CHAIN_OPEN})\\b|(?:and|then)[ \\t]+(?:(?:${NEG_POS_ACTION}|${NEG_CHAIN_OPEN})\\b|[\`"'‘’“”]?[$@\\/][\\p{L}\\p{N}])|to[ \\t]+(?:${NEG_GOAL_VERB})\\b)|,(?![ \\t]*(?:and|but|so|then|not|otherwise|else|unless|${NEG_POS_ACTION}|${NEG_CHAIN_OPEN})\\b)|[:.](?!\\s|$))*`;
const IMPERATIVE_NEG_RE = new RegExp(
  `(?<![A-Za-z-])([A-Za-z]+[ \\t]+)?(?<![\\p{L}\\p{N}_-])(?:do\\s+not|don['’]t|never|no\\s+need\\s+to)\\s+(?:(?:ever|also|automatically|silently|directly)\\s+)?(?:(?:modif(?:y|ying)|touch(?:ing)?|edit(?:ing)?|chang(?:e|ing)|updat(?:e|ing)|rewrit(?:e|ing)|writ(?:e|ing)|creat(?:e|ing)|generat(?:e|ing)|render(?:ing)?|build(?:ing)?|export(?:ing)?|produc(?:e|ing)|mak(?:e|ing)|us(?:e|ing)|run(?:ning)?|invok(?:e|ing)|load(?:ing)?|call(?:ing)?|trigger(?:ing)?|open(?:ing)?|send(?:ing)?|publish(?:ing)?|install(?:ing)?|commit(?:ting)?|alter(?:ing)?|refactor(?:ing)?|format(?:ting)?|redraw(?:ing)?|add(?:ing)?|delet(?:e|ing)|remov(?:e|ing)|convert(?:ing)?|compil(?:e|ing)|deploy(?:ing)?|push(?:ing)?|print(?:ing)?|draw(?:ing)?|patch(?:ing)?|rebuild(?:ing)?|migrat(?:e|ing)|regenerat(?:e|ing)|overwrit(?:e|ing)|mutat(?:e|ing)|apply(?:ing)?|enable|activate|suggest|recommend|mention)\\b|[\`"'‘’“”]?[$@\\/][\\p{L}\\p{N}][\\p{L}\\p{N}:_@.-]*)${NEG_CLAUSE_TAIL}`,
  'giu',
);
const GERUND_NEG_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_-])(?:without|avoid|skip)\\s+(?:(?:modifying|touching|editing|changing|updating|rewriting|creating|generating|rendering|building|exporting|producing|using|running|invoking|loading|calling|triggering|opening|sending|publishing|installing|committing|altering|refactoring|formatting|redrawing|deleting|removing|converting|compiling|deploying|pushing|printing|drawing|patching|rebuilding|migrating|regenerating|applying)\\b|[\`"'‘’“”]?[$@\\/][\\p{L}\\p{N}][\\p{L}\\p{N}:_@.-]*)${NEG_CLAUSE_TAIL}`,
  'giu',
);
const PRESERVE_NEG_RE = /\b(?:leave|keep)\s+(?!\s)(?:[^!?;—–\n,.]|,(?!\s*(?:and|but|just|only|instead|so|please|then)\b)|\.(?!\s|$)){1,120}?(?<=\S)\s+(?!\s)(?:untouched|unchanged|alone|as\s+is)\b/gi;
const CONTRAST_TAIL = `(?:[^!?;:—–\\r\\n,.()\\s]+|[ \\t]+(?!(?:but|instead|however|otherwise|else|unless|just|when|while|then)\\b|and(?![ \\t]+not\\b)\\b|to[ \\t]+(?:${NEG_GOAL_VERB})\\b)|[:.](?!\\s|$))*`;
const PAREN_CONTRAST_TAIL = `(?:[^!?;:—–\\r\\n,.()\\s]+|[ \\t]+(?![ \\t]|(?:but|instead|however|otherwise|else|unless|just|when|while|then)\\b|and(?![ \\t]+not\\b)\\b|to[ \\t]+(?:${NEG_GOAL_VERB})\\b)|,(?![ \\t]*(?![ \\t])(?:and(?![ \\t]+not\\b)|but|so|then|instead|otherwise|else|unless|prefer|try|pick|call|apply|${NEG_POS_ACTION})\\b)|[;—–](?=[ \\t]*(?![ \\t])(?:skip|avoid|without|never|no[ \\t]+(?![ \\t])need[ \\t]+(?![ \\t])to|do[ \\t]+(?![ \\t])not|don['’]t)\\b)|[:.](?!\\s|$))*`;
const SKILL_TARGET_FOLLOW =
  '[ \\t]+(?![ \\t])(?:(?:the|a|an|this|that|my|your|any|our)[ \\t]+(?![ \\t]))?(?:(?:built-in|builtin|bundled|stock|local|custom|default)[ \\t]+(?![ \\t]))?(?:'
  + 'skills?[ \\t]+(?![ \\t])'
  + '|[`"\'‘’“”]?[$@][\\p{L}\\p{N}]'
  + '|[`"\'‘’“”]?/[\\p{L}\\p{N}_:@.-]{2,128}(?=$|[\\s),;:\'"`‘’“”!?]|\\.(?=\\s|$))'
  + '|[`"\'‘’“”]?[\\p{L}\\p{N}]{1,64}(?:@[\\p{L}\\p{N}_-]{1,64})?[-_:][\\p{L}\\p{N}]'
  + '|[`"\'‘’“”]?[\\p{L}\\p{N}]{1,64}[`"\'‘’“”]?[ \\t]+(?![ \\t])skills?\\b'
  + '|`[\\p{L}\\p{N}_:@.-]{2,128}`'
  + '|"[\\p{L}\\p{N}_:@.-]{2,128}"'
  + "|'[\\p{L}\\p{N}_:@.-]{2,128}'"
  + '|“[\\p{L}\\p{N}_:@.-]{2,128}”'
  + '|‘[\\p{L}\\p{N}_:@.-]{2,128}’'
  + ')';
const CONTRAST_ALT_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_-])(?:rather\\s+than|instead\\s+of)\\s+(?!\\s|(?:just\\s+)?(?!using\\b|invoking\\b|(?:running|loading|calling|triggering)\\b(?=${SKILL_TARGET_FOLLOW}))[a-z]+ing(?=$|[\\s,;.!?])(?![ \\t]+skills?\\b)|(?:on|in|at|by|for|from|with|to|of|under|over|about|into|through)\\b|[^\\s:]+:(?=\\s|$))${CONTRAST_TAIL}`,
  'giu',
);
const BARE_CONTRAST_SKIP = 'only|just|merely|simply|necessarily|yet|even|sure|because|if|when|while|unless|until|since|though|although|that|whether|why|how|what|where|working|found|returning|matching|compiling|passing|failing';
const BARE_CONTRAST_GUARD = `(?:(?:${BARE_CONTRAST_SKIP})\\b|(?:running|loading)\\b(?!${SKILL_TARGET_FOLLOW}))`;
const BARE_CONTRAST_RE = new RegExp(
  `[,;—–][ \\t]*(?![ \\t])(?:(?:and|or|nor)[ \\t]+(?![ \\t]))?not\\s+(?!\\s|${BARE_CONTRAST_GUARD})${CONTRAST_TAIL}`,
  'giu',
);
const PAREN_CONTRAST_RE = new RegExp(
  `\\([ \\t]*(?![ \\t])not\\s+(?!\\s|${BARE_CONTRAST_GUARD})${PAREN_CONTRAST_TAIL}(?:[ \\t]*\\))?`,
  'giu',
);

/**
 * Strip clause-scoped prohibitive negations and explicit contrasts (e.g. "Do not
 * modify README.md", "Make a PDF, not a slide deck", "rather than a slide deck",
 * "Don't use a browser to turn notes into a PDF", "Leave README.md untouched")
 * while preserving positive goals, additive phrasing ("not only ... but also"),
 * and non-prohibitive domain phrasing.
 */
// Only imperative/gerund clauses that forbid invoking/routing a skill (or name a direct sigil)
// ban a skill ID; file-preservation ("leave X untouched") and file-mutation ("don't edit X") clauses
// strip noise from BM25 without banning the skill itself.
const SKILL_PROHIB_CLAUSE_RE = /^(?:do\s+not|don['’]t|never|no\s+need\s+to|without|avoid|skip)\s+(?:(?:ever|also|automatically|silently|directly)\s+)?(?:(?:us(?:e|ing)|run(?:ning)?|invok(?:e|ing)|load(?:ing)?|call(?:ing)?|trigger(?:ing)?|enable|activate|suggest|recommend|mention)\b|[`"'‘’“”]?[$@\/][\p{L}\p{N}])/iu;

export function stripNegatedClausesDetailed(text: string): { text: string; stripped: string; prohibited: string } {
  if (!NEGATION_FAST_RE.test(text)) return { text, stripped: '', prohibited: '' };
  const removed: string[] = [];
  const prohibited: string[] = [];
  const recordClause = (clause: string, alwaysProhibit: boolean) => {
    removed.push(clause);
    if (alwaysProhibit || SKILL_PROHIB_CLAUSE_RE.test(clause.trimStart())) {
      prohibited.push(clause);
    }
  };
  let out = text.replace(IMPERATIVE_NEG_RE, (match, prevWord?: string) => {
    if (prevWord) {
      const w = prevWord.trim().toLowerCase();
      if (SUBJECT_BEFORE_NEG.has(w)) return match;
      recordClause(match.slice(prevWord.length), false);
      return prevWord;
    }
    recordClause(match, false);
    return ' ';
  });
  out = out.replace(GERUND_NEG_RE, (match) => { recordClause(match, false); return ' '; });
  out = out.replace(PRESERVE_NEG_RE, (match) => { removed.push(match); return ' '; });
  const isDefinitionalQ = /^\s*(?:why|what|when|how|is|are|does|do)\b[^?!.]*\?\s*$/i.test(text);
  if (!isDefinitionalQ) {
    out = out.replace(CONTRAST_ALT_RE, (match) => { recordClause(match, true); return ' '; });
    out = out.replace(PAREN_CONTRAST_RE, (match) => { recordClause(match, true); return ' '; });
    out = out.replace(BARE_CONTRAST_RE, (match, offset: number, src: string) => {
      const before = src.slice(Math.max(0, offset - 40), offset);
      if (/\b(?:read|reads|sound|sounds|feel|feels|look|looks)\s+like\b[^.!?;\n]*$/i.test(before)) return match;
      recordClause(match, true);
      return ' ';
    });
  }
  return { text: out, stripped: removed.join(' ; '), prohibited: prohibited.join(' ; ') };
}

export function stripNegatedClauses(text: string): string {
  return stripNegatedClausesDetailed(text).text;
}

const CONTEXT_PREAMBLE_CUE = /\b(?:workspace\s+context|working\s+directory|open\s+files?|active\s+file|current\s+directory|files?\s+in\s+workspace|before\s+touching|project\s+sync|unit\s+test\s+suite|linter\s+warnings?|git\s+history|local\s+edits?)\b/i;
// Match workspace, home (~/...), and multi-segment absolute paths while avoiding slash commands (/skill) and uppercase pairs (PDF/A, CI/CD, I/O, TCP/IP).
const PATH_TOKEN_RE = /(?:^|[\s(,;'"`])((?:~(?:\/[A-Za-z0-9_.-]+)+|\/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+|\.\.?(?:\/[A-Za-z0-9_.-]+)+|(?:[A-Za-z0-9_.-]+\/){2,}[A-Za-z0-9_.-]+(?:\.[A-Za-z0-9]{1,10})?|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}|[a-z][a-z0-9_.-]+\/[A-Za-z0-9_.-]+))(?=$|[\s),;:'"`!?]|\.(?=\s|$))/g;
// Document/media/artifact extensions kept as direct query terms when demoting a slash path's incidental directory/basename segments.
const ARTIFACT_PATH_EXT_RE = /^(.+)\.([A-Za-z0-9_]{2,10})$/;
const ARTIFACT_EXTS: ReadonlySet<string> = new Set([
  'pdf', 'xlsx', 'xls', 'ods', 'csv', 'tsv', 'docx', 'doc', 'pptx', 'ppt',
  'epub', 'svg', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'mov', 'mp3',
  'wav', 'm4a', 'zip', 'kicad_pcb', 'kicad_sch', 'stl', 'step', 'dxf', 'html', 'htm', 'rtf',
]);
// Match code filenames without demoting capitalized framework/library brand names (Next.js, Chart.js, Vue.js, Node.js).
const CODE_FILENAME_RE = /(?:^|[\s(,;'"`])([A-Za-z0-9_.-]+\.(?:tsx|jsx|mjs|cjs|json|toml|ya?ml|lock|py|go|rs|rb|java|c|cpp|h|hpp|css|scss|sh|bash|zsh|env|sql|xml|ini|cfg)|[A-Za-z0-9_.-]+\.(?:test|spec|config)\.(?:ts|js)|[a-z0-9_][A-Za-z0-9_.-]*\.(?:ts|js))(?=$|[\s),;:'"`])/g;
const MD_FILENAME_RE = /(?:^|[\s(,;'"`])([A-Za-z0-9_.-]+\.md)(?=$|[\s),;:'"`])/gi;
const TRAILING_CONSTRAINT_RE = /\n[ \t]*(?:constraints?|notes?|rules?)[ \t]*:[ \t]*[^\n]+$/i;
const TASK_MARKER_RE = /(?:^|\n|[.;—–-][ \t]+)(?:request|main[ \t]+task|task|goal|please[ \t]+handle[ \t]+this|focus[ \t]+only[ \t]+on[ \t]+this[ \t]+task)[ \t]*:[ \t]*/gi;

interface PartitionedQuery {
  intent: string;
  context: string;
  passiveSpans: string[];
}

function extractInlinePassiveSpans(text: string): { cleaned: string; spans: string[] } {
  const ranges: Array<[number, number, string, boolean]> = [];
  const collect = (re: RegExp, isSlashPath: boolean) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const rawTok = m[1]!;
      const start = m.index + m[0].length - rawTok.length;
      let tok = rawTok;
      if (isSlashPath) {
        let end = tok.length;
        while (end > 0 && tok.charCodeAt(end - 1) === 46) end--;
        if (end !== tok.length) tok = tok.slice(0, end);
      }
      if (!tok || (isSlashPath && !tok.includes('/'))) continue;
      ranges.push([start, start + tok.length, tok, isSlashPath]);
    }
  };
  collect(PATH_TOKEN_RE, true);
  collect(CODE_FILENAME_RE, false);
  if (ranges.length >= 1) {
    collect(MD_FILENAME_RE, false);
  }
  if (ranges.length === 0) return { cleaned: text, spans: [] };
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number, string, boolean]> = [];
  for (const r of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && r[0] < prev[1]) continue;
    merged.push(r);
  }
  const splitArtifactPath = (tok: string, isSlashPath: boolean): { keepExt: string | null; passivePart: string } => {
    if (!isSlashPath || !tok.includes('/')) return { keepExt: null, passivePart: tok };
    const m = ARTIFACT_PATH_EXT_RE.exec(tok);
    if (!m) return { keepExt: null, passivePart: tok };
    const ext = m[2]!.toLowerCase();
    if (!ARTIFACT_EXTS.has(ext)) return { keepExt: null, passivePart: tok };
    return { keepExt: ext, passivePart: m[1]! };
  };
  const applyMerged = (items: ReadonlyArray<[number, number, string, boolean]>): { cleaned: string; spans: string[] } => {
    let cleaned = '';
    let cursor = 0;
    const spans: string[] = [];
    for (const [s, e, tok, isSlashPath] of items) {
      const { keepExt, passivePart } = splitArtifactPath(tok, isSlashPath);
      cleaned += text.slice(cursor, s) + (keepExt ? ' ' + keepExt + ' ' : ' ');
      spans.push(passivePart);
      cursor = e;
    }
    cleaned += text.slice(cursor);
    return { cleaned, spans };
  };
  const full = applyMerged(merged);
  const fullProseTerms = new Set(lexWithWhole(full.cleaned));
  if (fullProseTerms.size >= 6) return full;

  // For shorter prompts (<6 prose terms), still demote incidental directory/basename segments
  // of home/absolute/relative file paths carrying a known artifact extension (keeping the extension direct).
  const artifactPaths = merged.filter(([, , tok, isSlashPath]) => splitArtifactPath(tok, isSlashPath).keepExt !== null);
  if (artifactPaths.length === 0) return { cleaned: text, spans: [] };
  const artOnly = applyMerged(artifactPaths);
  const artProseTerms = new Set(lexWithWhole(artOnly.cleaned));
  if (artProseTerms.size < 2) return { cleaned: text, spans: [] };
  return artOnly;
}

function partitionWorkspaceNoise(text: string): PartitionedQuery {
  if (!text.includes(':') && !text.includes('/') && !text.includes('.')) {
    return { intent: text, context: '', passiveSpans: [] };
  }
  let working = text;
  const contextParts: string[] = [];
  for (let i = 0; i < 3; i++) {
    const m = TRAILING_CONSTRAINT_RE.exec(working);
    if (!m || m.index < 20) break;
    const before = working.slice(0, m.index).trimEnd();
    if (lexWithWhole(before).length < 4) break;
    contextParts.push(m[0]);
    working = before;
  }

  let bestSplit: { before: string; after: string } | null = null;
  TASK_MARKER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TASK_MARKER_RE.exec(working)) !== null) {
    const before = working.slice(0, m.index);
    const after = working.slice(m.index + m[0].length).trim();
    if (!before.trim() || !after) continue;
    PATH_TOKEN_RE.lastIndex = 0;
    CODE_FILENAME_RE.lastIndex = 0;
    const beforeLooksPassive =
      CONTEXT_PREAMBLE_CUE.test(before)
      || PATH_TOKEN_RE.test(before)
      || CODE_FILENAME_RE.test(before);
    if (!beforeLooksPassive) continue;
    if (lexWithWhole(before).length < 4) continue;
    if (new Set(lexWithWhole(after)).size < 2) continue;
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
    context: contextParts.join(' '),
    passiveSpans: inline.spans,
  };
}

/** Return the primary intent text for character n-gram scoring, excluding negated clauses, passive workspace-context preambles, and file-list spans. */
export function intentTextForNgrams(text: string): string {
  const cleaned = stripNegatedClauses(text);
  if (cleaned !== text && !/[\p{L}\p{N}]/u.test(cleaned)) return '';
  const { intent, context, passiveSpans } = partitionWorkspaceNoise(cleaned);
  if (!context && passiveSpans.length === 0) return cleaned;
  return intent.trim() || cleaned;
}

/** One-way colloquial/abbreviation to canonical skill-vocabulary intent expansions (zero network, deterministic). */
const QUERY_EXPANSIONS: ReadonlyArray<{ triggers: readonly string[]; rawTriggers?: readonly string[]; add: readonly string[] }> = [
  { triggers: ['google', 'lookup'], add: ['search', 'web'] },
  { triggers: ['weather', 'news', 'price', 'pricing'], add: ['search', 'web'] },
  { triggers: ['link', 'webpage', 'website', 'article'], add: ['url', 'fetch', 'web'] },
  { triggers: ['remember', 'forgot', 'previously'], add: ['memory', 'recall'] },
  { triggers: ['remind', 'reminder'], add: ['schedule', 'reminder', 'cron'] },
  { triggers: ['photo', 'picture'], rawTriggers: ['meme', 'memes'], add: ['image', 'screenshot'] },
  { triggers: ['voice'], rawTriggers: ['recording', 'recordings'], add: ['audio', 'speech', 'transcribe'] },
  { triggers: ['bash', 'terminal'], add: ['shell', 'exec', 'command'] },
  { triggers: ['inbox', 'mail', 'gmail', 'unread'], add: ['email', 'inbox'] },
  { triggers: ['appointment', 'invite', 'standup'], add: ['calendar', 'meeting'] },
  { triggers: ['prep', 'recap', 'tldr'], rawTriggers: ['briefing', 'briefings'], add: ['prepare', 'summary', 'digest'] },
  { triggers: ['pr', 'diff'], add: ['pull', 'github', 'review'] },
  { triggers: ['todo', 'checklist'], add: ['task'] },
  { triggers: ['rollout', 'ship'], add: ['deploy'] },
  { triggers: ['outage', 'crash', 'stacktrace', 'traceback'], add: ['incident', 'error', 'debug'] },
  { triggers: ['ssl', 'cert'], add: ['tls', 'certificate'] },
  { triggers: ['snapshot'], add: ['backup'] },
];

const STEMMED_EXPANSIONS = QUERY_EXPANSIONS.map(g => ({
  triggers: new Set(g.triggers.map(stem)),
  rawTriggers: new Set(g.rawTriggers ?? []),
  add: [...new Set(g.add.map(stem))],
}));

/** Parse query terms alongside the cleaned intent text in a single pass (avoids reparsing for n-gram scoring). */
export function queryTermsWithIntent(text: string): { terms: QueryTerm[]; intentText: string } {
  const cleaned = stripNegatedClauses(text);
  const { intent, context, passiveSpans } = partitionWorkspaceNoise(cleaned);
  const intentText = !context && passiveSpans.length === 0 ? cleaned : (intent.trim() || cleaned);
  const byTerm = new Map<string, QueryTerm>();
  const wholeTerms: string[] = [];
  const rawWholeTerms: string[] = [];
  for (const t of lexWithWhole(intent, wholeTerms, rawWholeTerms)) {
    if (!byTerm.has(t)) byTerm.set(t, { term: t, weight: 1, direct: true });
  }
  const passiveText = passiveSpans.length ? `${context} ${passiveSpans.join(' ')}` : context;
  if (byTerm.size === 0) {
    if (!passiveText.trim()) return { terms: [], intentText };
    for (const t of lexWithWhole(cleaned, wholeTerms, rawWholeTerms)) {
      if (!byTerm.has(t)) byTerm.set(t, { term: t, weight: 1, direct: true });
    }
    if (byTerm.size === 0) return { terms: [], intentText };
  } else if (passiveText.trim()) {
    for (const t of lexWithWhole(passiveText)) {
      if (!byTerm.has(t)) byTerm.set(t, { term: t, weight: PASSIVE_CONTEXT_WEIGHT, direct: false, passive: true });
    }
  }
  const wholeSet = new Set(wholeTerms);
  const rawWholeSet = new Set(rawWholeTerms);
  const expFrom = new Map<string, Set<string>>();
  for (const g of STEMMED_EXPANSIONS) {
    const parents: string[] = [];
    for (const trig of g.triggers) if (wholeSet.has(trig)) parents.push(trig);
    for (const trig of g.rawTriggers) if (rawWholeSet.has(trig)) { const s = stem(trig); if (!parents.includes(s)) parents.push(s); }
    if (parents.length === 0) continue;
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
          if (set) for (const p of parents) set.add(p);
        }
      }
    }
  }
  for (const [a, set] of expFrom) byTerm.get(a)!.expandedFrom = [...set];
  return { terms: [...byTerm.values()], intentText };
}

/** A message's terms plus the words its intent cues add, or null when it has no cue. */
export function withIntentCues(query: { terms: QueryTerm[]; intentText: string }): { terms: QueryTerm[]; intentText: string } | null {
  const byTerm = new Map(query.terms.map(t => [t.term, t]));
  let added = false;
  intentCues(query.intentText).forEach((cue, group) => {
    const add = (word: string, name: boolean) => {
      const term = stem(word);
      const prev = byTerm.get(term);
      if (prev && !prev.passive) return;
      byTerm.set(term, { term, weight: name ? CUE_NAME_WEIGHT : EXPANSION_WEIGHT, direct: false, cue: { group, name, ...(name && cue.confirm ? { confirm: cue.words.map(w => stem(w)) } : {}) } });
      added = true;
    };
    for (const w of cue.names) add(w, true);
    for (const w of cue.words) add(w, false);
  });
  return added ? { terms: [...byTerm.values()], intentText: query.intentText } : null;
}

/** Unique query terms in first-occurrence order: direct terms at weight 1, intent expansions (matched on whole direct tokens only) at EXPANSION_WEIGHT, and passive workspace-context/path terms at PASSIVE_CONTEXT_WEIGHT. */
export function queryTerms(text: string): QueryTerm[] {
  return queryTermsWithIntent(text).terms;
}
