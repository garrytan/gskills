import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, normalize, relative, resolve, sep } from "node:path";
import { finding, lineOf } from "../lib.mjs";
import { checkBytes } from "../../../lib/privacy-check.mjs";
import { isPrivateHostname, scanOutboundText } from "../../research/hygiene.mjs";
import { validateResearchDoc } from "../../research/schema.mjs";

export const id = "eval-and-research-hygiene";
export const description = "no evals/ references leak into installed docs, scripts, or manifests, RESEARCH.md lives at skills/<slug>/RESEARCH.md outside references/ and passes schema checks, evals/ stays clean of symlinks, secrets, and private host data, and evals/precheck.mjs plus its hashed-root imports follow the offline dual-mode contract";

export const CODE_EVAL_REF_LEAK = "GSKILLS_CHECK_EVAL_REF_LEAK";
export const CODE_RESEARCH_PLACEMENT = "GSKILLS_CHECK_RESEARCH_PLACEMENT";
export const CODE_RESEARCH_SCHEMA = "GSKILLS_CHECK_RESEARCH_SCHEMA";
export const CODE_EVAL_SYMLINK = "GSKILLS_CHECK_EVAL_SYMLINK";
export const CODE_EVAL_FIXTURE_SKILL_MD = "GSKILLS_CHECK_EVAL_FIXTURE_SKILL_MD";
export const CODE_EVAL_HYGIENE = "GSKILLS_CHECK_EVAL_HYGIENE";
export const CODE_EVAL_SCHEMA = "GSKILLS_CHECK_EVAL_SCHEMA";
export const CODE_EVAL_PRECHECK = "GSKILLS_CHECK_EVAL_PRECHECK";

const INSTALLED_ROOT_MANIFESTS = new Set([
  "sets.json",
  "levels.json",
  "gskills.json",
  "guard.json",
  "brain-modes.json",
]);

const SHIPPED_SCRIPT_RE = /\.(?:m?js|cjs|m?ts|cts|py|sh)$/i;
const JS_FILE_RE = /\.(?:m?js|cjs)$/i;
const EXPLICIT_EVAL_REF_RE = /(?:skills\/[^/\s"'\x60)]+\/evals\/|(?:^|[\s"'\x60(])\.{1,2}\/evals\/|(?:^|[\s"'\x60(./])evals\/(?:precheck\.mjs|manifest\.json|tasks\/|fixtures\/))/;
const PATH_JOIN_EVAL_RE = /\b(?:join|resolve)\s*\([^)\n]*["'\x60]evals["'\x60][^)\n]*\)/;
const URL_RE = /https?:\/\/[^\s"'\x60<>\)\]]+/gi;
const BARE_PRIVATE_HOST_RE = /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)*\.(?:ts\.net|internal)\b/i;
const CREDENTIAL_PATH_RE = /(?:~|\/(?:Users|home)\/[A-Za-z][\w.-]*)\/\.(?:ssh|aws|gnupg|netrc|kube)(?:\/|\b)/;

const FORBIDDEN_PRECHECK_MODULE_BASES = new Set([
  "http",
  "https",
  "http2",
  "net",
  "tls",
  "dns",
  "dgram",
  "undici",
  "node-fetch",
  "axios",
  "got",
  "ws",
]);

const PAID_API_KEY_RE = /\b(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|OPENROUTER_API_KEY|EXA_API_KEY|RIVER_API_KEY|XAI_API_KEY|DEEPSEEK_API_KEY)\b/;
const NETWORK_API_RE = /\b(?:globalThis\s*\.\s*fetch|fetch\s*\(|WebSocket\b|XMLHttpRequest\b)/;
const NETWORK_CLI_RE = /(?:(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*["'\x60](?:curl|wget)["'\x60]|(?:exec|execSync)\s*\(\s*["'\x60][^"'\x60]*\b(?:curl|wget)\b)/;
const DYNAMIC_EVAL_RE = /\b(?:eval\s*\(|new\s+Function\s*\()/;
const CREATE_REQUIRE_RE = /\bcreateRequire\b/;

function stripMarkdownCode(text) {
  return text
    .replace(/^(\x60{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\x60[^\x60\n]*\x60/g, (m) => " ".repeat(m.length));
}

// Strip JS comments (//, /* */, Annex B <!-- / -->, #!) using the regex- and template-aware
// tokenizer while preserving newlines so line numbers remain exact and /[/*]/ never blanks code.
function stripJsComments(source) {
  const { commentSpans } = tokenizeJsForImports(source, true);
  if (commentSpans.length === 0) return source;
  let out = "";
  let pos = 0;
  for (const [start, end] of commentSpans) {
    if (start > pos) out += source.slice(pos, start);
    for (let j = start; j < end; j++) {
      const ch = source[j];
      out += (ch === "\n" || ch === "\r") ? ch : " ";
    }
    pos = end;
  }
  if (pos < source.length) out += source.slice(pos);
  return out;
}

function isSymlinkPath(root, rel) {
  const parts = rel.split("/");
  let cur = root;
  for (const part of parts) {
    cur = join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) return true;
  }
  return false;
}

function isEvalRepoPath(repoRel) {
  const norm = repoRel.replace(/\\/g, "/").replace(/^\.\//, "");
  return /^skills\/[^/]+\/evals(?:\/|$)/.test(norm) && !norm.startsWith("skills/conventions/");
}

function isInsideRepoRoot(root, absPath) {
  const rel = relative(resolve(root), resolve(absPath));
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !rel.startsWith("/"));
}

// Relative grader imports must stay inside roots hashed by evaluated_digest
// (skills/<slug>/, lib/, config/, or test/skills/<slug>/) so changing an imported
// helper always invalidates the release manifest evaluated_digest.
function isHashedGraderRoot(targetRel, slug) {
  return (
    targetRel.startsWith(`skills/${slug}/`) ||
    targetRel.startsWith("lib/") ||
    targetRel.startsWith("config/") ||
    targetRel.startsWith(`test/skills/${slug}/`)
  );
}

function isForbiddenNetworkModule(spec) {
  const base = spec.replace(/^node:/, "").split("/")[0];
  return FORBIDDEN_PRECHECK_MODULE_BASES.has(base);
}

function readUtf8EvenIfLarge(ctx, rel) {
  const cached = ctx.text(rel);
  if (cached != null) return cached;
  const buf = readFileSync(join(ctx.root, rel));
  return buf.includes(0) ? null : buf.toString("utf8");
}

// Walk skills/<slug>/evals and research-doc locations directly on disk without
// following links, because tools/check/lib.mjs listFiles() omits symlinks.
function scanSidecarSymlinks(root, slug, out) {
  const skillDir = join(root, "skills", slug);
  const skillDirsToCheck = ["", "references", "sections"];
  for (const subDir of skillDirsToCheck) {
    const absDir = subDir ? join(skillDir, subDir) : skillDir;
    const st = lstatSync(absDir, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
    for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.toLowerCase() === "research.md" && entry.isSymbolicLink()) {
        const rel = subDir ? `skills/${slug}/${subDir}/${entry.name}` : `skills/${slug}/${entry.name}`;
        out.push(finding(id, rel, 0, CODE_RESEARCH_PLACEMENT + ": research doc must not be a symbolic link"));
      }
    }
  }

  const evalsRel = "skills/" + slug + "/evals";
  const evalsAbs = join(root, evalsRel);
  const evalsStat = lstatSync(evalsAbs, { throwIfNoEntry: false });
  if (!evalsStat) return;
  if (evalsStat.isSymbolicLink()) {
    out.push(finding(id, evalsRel, 0, CODE_EVAL_SYMLINK + ": skills/" + slug + "/evals must not be a symbolic link"));
    return;
  }
  if (!evalsStat.isDirectory()) return;

  const walk = (absDir, relDir) => {
    for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRel = relDir + "/" + entry.name;
      const childAbs = join(absDir, entry.name);
      if (entry.isSymbolicLink()) {
        out.push(finding(id, childRel, 0, CODE_EVAL_SYMLINK + ": symbolic link is forbidden inside skills/<slug>/evals/"));
      } else if (entry.isDirectory()) {
        walk(childAbs, childRel);
      }
    }
  };
  walk(evalsAbs, evalsRel);
}

function checkInstalledSkillDocForEvalLeaks(rel, raw, out) {
  const stripped = stripMarkdownCode(raw);
  const strippedLines = stripped.split(/\r?\n/);
  const reportedLines = new Set();

  strippedLines.forEach((line, i) => {
    const targets = [...line.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)].map((m) => m[1]);
    const ref = /^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(\s|$)/.exec(line);
    if (ref) targets.push(ref[1]);
    for (const t of targets) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith("#") || t.startsWith("//")) continue;
      let p = t.split("#")[0].split("?")[0];
      if (!p) continue;
      try { p = decodeURI(p); } catch {}
      const resolved = (p.startsWith("/") ? normalize(p.slice(1)) : normalize(join(dirname(rel), p))).split(sep).join("/");
      if (isEvalRepoPath(resolved)) {
        reportedLines.add(i + 1);
        out.push(finding(id, rel, i + 1, CODE_EVAL_REF_LEAK + ": installed skill doc links to non-distributed evals/ path (" + resolved + ")"));
      }
    }
  });

  raw.split(/\r?\n/).forEach((line, i) => {
    if (reportedLines.has(i + 1)) return;
    if (EXPLICIT_EVAL_REF_RE.test(line)) {
      out.push(finding(id, rel, i + 1, CODE_EVAL_REF_LEAK + ": installed skill doc references non-distributed evals/ content; evals/ is never installed on user machines"));
    }
  });
}

function decodeJsStringLiteral(raw, allowLegacyOctal = false) {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c !== "\\" || i + 1 >= raw.length) {
      out += c;
      continue;
    }
    const n = raw[++i];
    if (n === "n") out += "\n";
    else if (n === "r") out += "\r";
    else if (n === "t") out += "\t";
    else if (n === "b") out += "\b";
    else if (n === "f") out += "\f";
    else if (n === "v") out += "\v";
    else if (allowLegacyOctal && n >= "0" && n <= "7") {
      const oct = (n + raw.slice(i + 1, i + 3)).match(/^(?:[0-3][0-7]{0,2}|[4-7][0-7]?)/)[0];
      out += String.fromCharCode(parseInt(oct, 8));
      i += oct.length - 1;
    } else if (n === "0") out += "\0";
    else if (n === "\n" || n === "\u2028" || n === "\u2029") continue;
    else if (n === "\r") { if (raw[i + 1] === "\n") i++; continue; }
    else if (n === "x" && /^[0-9a-fA-F]{2}/.test(raw.slice(i + 1, i + 3))) {
      out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (n === "u") {
      if (raw[i + 1] === "{") {
        const end = raw.indexOf("}", i + 2);
        if (end > i + 2 && /^[0-9a-fA-F]+$/.test(raw.slice(i + 2, end))) {
          const cp = parseInt(raw.slice(i + 2, end), 16);
          if (cp <= 0x10ffff) out += String.fromCodePoint(cp);
          i = end;
          continue;
        }
      } else if (/^[0-9a-fA-F]{4}/.test(raw.slice(i + 1, i + 5))) {
        out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 5), 16));
        i += 4;
        continue;
      }
      out += n;
    } else {
      out += n;
    }
  }
  return out;
}

const JS_IDENT_START_RE = /[\p{ID_Start}_$]/u;
const JS_IDENT_CONT_RE = /[\p{ID_Continue}$\u200C\u200D]/u;
const JS_WS_RE = /[\uFEFF \t\v\f\p{Zs}]/u;
const REGEX_PRECEDING_KW_RE = /^(?:return|case|throw|in|typeof|void|delete|new|yield|await|else|do|default|break|continue|debugger|instanceof|extends)$/;
const NON_ASI_KW_RE = /^(?:in|instanceof|of|extends|typeof|void|delete|new|await|case|throw|export|import|default|else|do|try|catch|finally|if|while|for|with|switch|const|let|var|class|function)$/;

// O(N) linear JS/TS token scanner with ECMAScript delimiter/expression context tracking.
// Covers comments (//, /* */, Annex B <!-- / -->, #!), strings, templates (incl. nested ${...}),
// numeric/private/regex literals, Unicode \p{Zs} whitespace, and \uXXXX identifiers.
function tokenizeJsForImports(code, recordComments = false) {
  const tokens = [];
  const commentSpans = recordComments ? [] : null;
  const n = code.length;
  let i = 0;
  let line = 1;
  let sawLineBreak = true;

  // Delimiter context stack: paren | brace | tpl_brace | bracket
  const stack = [];
  let pendingFnBodyIsBlock = null;
  const pendingClassAtDepth = new Map();

  const isLineBreak = (ch) => ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
  const isDigit = (ch) => ch >= "0" && ch <= "9";
  const isPropNameAt = (idx) => {
    const pp = idx > 0 ? tokens[idx - 1] : null;
    return Boolean(pp && pp.type === "punct" && (pp.value === "." || pp.value === "?."));
  };
  const topContainer = () => {
    for (let k = stack.length - 1; k >= 0; k--) {
      if (stack[k].kind === "brace" || stack[k].kind === "tpl_brace" || stack[k].kind === "paren" || stack[k].kind === "bracket") return stack[k];
    }
    return null;
  };
  const isInsideBlock = () => {
    const top = topContainer();
    return !top || (top.kind === "brace" && top.isBlock);
  };
  const isInsideClassBody = () => {
    const top = topContainer();
    return Boolean(top && top.kind === "brace" && top.isClassBody);
  };
  const inForHeader = () => {
    const top = stack.length > 0 ? stack[stack.length - 1] : null;
    return Boolean(top && top.kind === "paren" && top.isFor);
  };

  // Determine whether a token starting at index `idx` (with lineBreakBefore = hadBreak) is in
  // statement-start position (e.g. function/class declaration or block statement vs expression).
  const isStmtStartBefore = (idx, hadBreak, forDecl = false) => {
    if (idx === 0) return true;
    const b = tokens[idx - 1];
    if (b.type === "punct") {
      if (b.value === ";") return true;
      if (b.value === "}" && b.endsBlock) return true;
      if (b.value === ")" && b.isControl) return true;
      if (b.value === "{" && b.isBlock) return true;
      if (b.value === ":" && isInsideBlock()) return true;
    }
    if (b.type === "ident" && !isPropNameAt(idx - 1)) {
      if (b.value === "else" || b.value === "do") return true;
      if (forDecl && b.value === "export") return true;
      if (forDecl && b.value === "default" && idx >= 2 && tokens[idx - 2].type === "ident" && tokens[idx - 2].value === "export" && !isPropNameAt(idx - 2)) return true;
    }
    if (hadBreak) {
      if (b.type === "number" || b.type === "string" || b.type === "template" || b.type === "private_ident" || b.type === "other") return true;
      if (b.type === "punct" && (b.value === ")" || b.value === "]" || b.value === "}" || b.value === "++" || b.value === "--")) return true;
      if (b.type === "ident" && (isPropNameAt(idx - 1) || !NON_ASI_KW_RE.test(b.value))) return true;
    }
    return false;
  };

  const skipComment = () => {
    const start = i;
    if (code[i] === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < n && !isLineBreak(code[i])) i++;
      if (commentSpans) commentSpans.push([start, i]);
      return true;
    }
    if (code[i] === "/" && code[i + 1] === "*") {
      i += 2;
      while (i + 1 < n && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\n" || code[i] === "\u2028" || code[i] === "\u2029") { line++; sawLineBreak = true; }
        else if (code[i] === "\r") { line++; sawLineBreak = true; if (code[i + 1] === "\n") i++; }
        i++;
      }
      if (i + 1 < n) i += 2;
      else i = n;
      if (commentSpans) commentSpans.push([start, i]);
      return true;
    }
    // Annex B HTML single-line comments (legal in CJS scripts; rejected in ESM by node --check)
    if (code[i] === "<" && code[i + 1] === "!" && code[i + 2] === "-" && code[i + 3] === "-") {
      i += 4;
      while (i < n && !isLineBreak(code[i])) i++;
      if (commentSpans) commentSpans.push([start, i]);
      return true;
    }
    if (sawLineBreak && code[i] === "-" && code[i + 1] === "-" && code[i + 2] === ">") {
      i += 3;
      while (i < n && !isLineBreak(code[i])) i++;
      if (commentSpans) commentSpans.push([start, i]);
      return true;
    }
    return false;
  };

  const scanTemplateChunk = (startLine, hadBreak, fromDollarBrace) => {
    const rawStart = i;
    let hasInterp = false;
    while (i < n) {
      const ch = code[i];
      if (ch === "\\") {
        i++;
        if (i < n) {
          if (code[i] === "\r") { line++; if (code[i + 1] === "\n") i++; }
          else if (code[i] === "\n" || code[i] === "\u2028" || code[i] === "\u2029") line++;
          i++;
        }
        continue;
      }
      if (ch === "$" && code[i + 1] === "{") {
        hasInterp = true;
        const raw = code.slice(rawStart, i);
        tokens.push({ type: "template_part", value: raw, line: startLine, lineBreakBefore: hadBreak, interp: true });
        i += 2;
        stack.push({ kind: "tpl_brace" });
        return;
      }
      if (ch === "\x60") {
        const raw = code.slice(rawStart, i);
        i++;
        if (!fromDollarBrace && !hasInterp) {
          tokens.push({ type: "template", raw, value: decodeJsStringLiteral(raw, false), line: startLine, lineBreakBefore: hadBreak });
        } else {
          tokens.push({ type: "template_part", value: raw, line: startLine, lineBreakBefore: hadBreak, interp: false });
        }
        return;
      }
      if (ch === "\r") { line++; if (code[i + 1] === "\n") i++; i++; continue; }
      if (ch === "\n" || ch === "\u2028" || ch === "\u2029") line++;
      i++;
    }
    tokens.push({ type: "template_part", value: code.slice(rawStart), line: startLine, lineBreakBefore: hadBreak, interp: true });
  };

  if (code.startsWith("#!")) {
    const start = i;
    while (i < n && !isLineBreak(code[i])) i++;
    if (commentSpans) commentSpans.push([start, i]);
  }

  while (i < n) {
    const ch = code[i];
    if (ch === "\r") {
      line++;
      sawLineBreak = true;
      if (code[i + 1] === "\n") i++;
      i++;
      continue;
    }
    if (ch === "\n" || ch === "\u2028" || ch === "\u2029") {
      line++;
      sawLineBreak = true;
      i++;
      continue;
    }
    if (JS_WS_RE.test(ch)) {
      i++;
      continue;
    }
    if (skipComment()) continue;

    const tokLine = line;
    const hadBreak = sawLineBreak;
    sawLineBreak = false;

    // Clear stale pendingFnBodyIsBlock if next non-trivia token isn't "{"
    const fnBodyPending = ch === "{" ? pendingFnBodyIsBlock : null;
    pendingFnBodyIsBlock = null;

    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      const start = i;
      let closed = false;
      while (i < n) {
        const c = code[i];
        if (c === "\\") {
          i++;
          if (i < n) {
            if (code[i] === "\r") { line++; if (code[i + 1] === "\n") i++; }
            else if (code[i] === "\n" || code[i] === "\u2028" || code[i] === "\u2029") line++;
            i++;
          }
          continue;
        }
        if (c === q) { closed = true; break; }
        if (isLineBreak(c)) break;
        i++;
      }
      const raw = code.slice(start, i);
      if (closed) i++;
      tokens.push({ type: "string", raw, closed, line: tokLine, lineBreakBefore: hadBreak });
      continue;
    }

    if (ch === "\x60") {
      i++;
      scanTemplateChunk(tokLine, hadBreak, false);
      continue;
    }

    // Numeric literals (decimal, .5, 1., exponent, 0x/0b/0o, _ separators, n BigInt)
    if (isDigit(ch) || (ch === "." && i + 1 < n && isDigit(code[i + 1]))) {
      const start = i;
      if (ch === "0" && i + 1 < n && (code[i + 1] === "x" || code[i + 1] === "X" || code[i + 1] === "b" || code[i + 1] === "B" || code[i + 1] === "o" || code[i + 1] === "O")) {
        i += 2;
        while (i < n && /[0-9a-fA-F_]/.test(code[i])) i++;
        if (i < n && code[i] === "n") i++;
      } else {
        while (i < n && (isDigit(code[i]) || code[i] === "_")) i++;
        if (i < n && code[i] === ".") {
          i++;
          while (i < n && (isDigit(code[i]) || code[i] === "_")) i++;
        }
        if (i < n && (code[i] === "e" || code[i] === "E")) {
          const expStart = i;
          i++;
          if (i < n && (code[i] === "+" || code[i] === "-")) i++;
          const dStart = i;
          while (i < n && (isDigit(code[i]) || code[i] === "_")) i++;
          if (i === dStart) i = expStart;
        }
        if (i < n && code[i] === "n") i++;
      }
      tokens.push({ type: "number", value: code.slice(start, i), line: tokLine, lineBreakBefore: hadBreak });
      continue;
    }

    // Regex literal disambiguation using delimiter/expression context
    if (ch === "/") {
      const prev = tokens.length > 0 ? tokens[tokens.length - 1] : null;
      let canBeRegex = false;
      if (!prev) {
        canBeRegex = true;
      } else if (prev.type === "template_part" && prev.interp) {
        canBeRegex = true;
      } else if (prev.type === "punct") {
        if (prev.value === "]") canBeRegex = false;
        else if (prev.value === ")") canBeRegex = prev.isControl === true;
        else if (prev.value === "}") canBeRegex = prev.endsBlock === true;
        else if (prev.value === "++" || prev.value === "--") canBeRegex = false;
        else canBeRegex = true;
      } else if (prev.type === "ident" && !isPropNameAt(tokens.length - 1)) {
        if (prev.value === "of") canBeRegex = inForHeader();
        else canBeRegex = REGEX_PRECEDING_KW_RE.test(prev.value);
      }
      if (canBeRegex) {
        const slashStart = i;
        i++;
        let inClass = false;
        let closed = false;
        while (i < n && !isLineBreak(code[i])) {
          const c = code[i];
          if (c === "\\") {
            if (i + 1 < n && !isLineBreak(code[i + 1])) { i += 2; continue; }
            break;
          }
          if (c === "[") inClass = true;
          else if (c === "]") inClass = false;
          else if (c === "/" && !inClass) { closed = true; i++; break; }
          i++;
        }
        if (closed) {
          while (i < n && /[a-z]/i.test(code[i])) i++;
          tokens.push({ type: "other", value: "/re/", line: tokLine, lineBreakBefore: hadBreak });
          continue;
        }
        i = slashStart;
      }
      if (code[i + 1] === "=") {
        tokens.push({ type: "punct", value: "/=", line: tokLine, lineBreakBefore: hadBreak });
        i += 2;
      } else {
        tokens.push({ type: "punct", value: "/", line: tokLine, lineBreakBefore: hadBreak });
        i++;
      }
      continue;
    }

    // Private identifiers (#foo)
    if (ch === "#" && i + 1 < n && ((code[i + 1] === "\\" && code[i + 2] === "u") || JS_IDENT_START_RE.test(String.fromCodePoint(code.codePointAt(i + 1))))) {
      const start = i;
      i++;
      while (i < n) {
        if (code[i] === "\\" && code[i + 1] === "u") {
          if (code[i + 2] === "{") {
            const end = code.indexOf("}", i + 3);
            if (end > i + 3 && /^[0-9a-fA-F]+$/.test(code.slice(i + 3, end))) { i = end + 1; continue; }
            break;
          }
          if (/^[0-9a-fA-F]{4}$/.test(code.slice(i + 2, i + 6))) { i += 6; continue; }
          break;
        }
        const cp = code.codePointAt(i);
        const charStr = String.fromCodePoint(cp);
        if (i === start + 1 ? JS_IDENT_START_RE.test(charStr) : JS_IDENT_CONT_RE.test(charStr)) i += charStr.length;
        else break;
      }
      tokens.push({ type: "private_ident", value: code.slice(start, i), line: tokLine, lineBreakBefore: hadBreak });
      continue;
    }

    // Delimiters: (, ), [, ], {, }
    if (ch === "(") {
      const prevIdx = tokens.length - 1;
      const prev = prevIdx >= 0 ? tokens[prevIdx] : null;
      const prevIsKw = prev && prev.type === "ident" && !isPropNameAt(prevIdx);
      const isControl = Boolean(prevIsKw && (prev.value === "if" || prev.value === "while" || prev.value === "for" || prev.value === "with"));
      const isFor = Boolean(prevIsKw && prev.value === "for");
      const isBlockHeader = Boolean(isControl || (prevIsKw && (prev.value === "switch" || prev.value === "catch")));

      // Check if "(" begins a function parameter list: function [*]? [name]? (
      let fnIsBlock = null;
      let fIdx = prevIdx;
      if (fIdx >= 0 && tokens[fIdx].type === "ident" && tokens[fIdx].value !== "function" && !isPropNameAt(fIdx)) fIdx--;
      if (fIdx >= 0 && tokens[fIdx].type === "punct" && tokens[fIdx].value === "*") fIdx--;
      if (fIdx >= 0 && tokens[fIdx].type === "ident" && tokens[fIdx].value === "function" && !isPropNameAt(fIdx)) {
        fnIsBlock = tokens[fIdx].isDecl === true;
      }

      // Check if "(" begins a class or object method parameter list: m(...) {
      const top = topContainer();
      const inMemberContainer = Boolean(top && top.kind === "brace" && (!top.isBlock || top.isClassBody));
      const isMethodParams = fnIsBlock === null && !isBlockHeader && inMemberContainer && Boolean(
        prev && (prev.type === "ident" || prev.type === "private_ident" || prev.type === "string" || prev.type === "number" || (prev.type === "punct" && prev.value === "]"))
      );

      stack.push({ kind: "paren", isControl, isFor, isBlockHeader, fnIsBlock, isMethodParams });
      tokens.push({ type: "punct", value: "(", line: tokLine, lineBreakBefore: hadBreak });
      i++;
      continue;
    }
    if (ch === ")") {
      const popped = stack.length > 0 && stack[stack.length - 1].kind === "paren" ? stack.pop() : null;
      if (popped && popped.fnIsBlock !== null) pendingFnBodyIsBlock = popped.fnIsBlock;
      tokens.push({
        type: "punct",
        value: ")",
        line: tokLine,
        lineBreakBefore: hadBreak,
        isControl: popped?.isControl === true,
        isBlockHeader: popped?.isBlockHeader === true,
        isMethodParams: popped?.isMethodParams === true,
      });
      i++;
      continue;
    }
    if (ch === "[") {
      stack.push({ kind: "bracket" });
      tokens.push({ type: "punct", value: "[", line: tokLine, lineBreakBefore: hadBreak });
      i++;
      continue;
    }
    if (ch === "]") {
      if (stack.length > 0 && stack[stack.length - 1].kind === "bracket") stack.pop();
      tokens.push({ type: "punct", value: "]", line: tokLine, lineBreakBefore: hadBreak });
      i++;
      continue;
    }
    if (ch === "{") {
      const prevIdx = tokens.length - 1;
      const prev = prevIdx >= 0 ? tokens[prevIdx] : null;
      const prevIsKw = prev && prev.type === "ident" && !isPropNameAt(prevIdx);
      const prevBlocksClassBody = Boolean(
        prev && prev.type === "punct" && prev.value !== ")" && prev.value !== "]" && prev.value !== "}"
      );
      let isBlock = false;
      let isClassBody = false;
      if (fnBodyPending !== null) {
        isBlock = fnBodyPending;
      } else if (pendingClassAtDepth.has(stack.length) && !prevBlocksClassBody) {
        isBlock = pendingClassAtDepth.get(stack.length);
        isClassBody = true;
        pendingClassAtDepth.delete(stack.length);
      } else if (prev && prev.type === "punct" && (prev.value === "=>" || (prev.value === ")" && (prev.isBlockHeader || prev.isMethodParams)))) {
        isBlock = true;
      } else if (prevIsKw && (prev.value === "try" || prev.value === "catch" || prev.value === "finally" || prev.value === "else" || prev.value === "do" || (prev.value === "static" && isInsideClassBody()))) {
        isBlock = true;
      } else if (isStmtStartBefore(tokens.length, hadBreak)) {
        isBlock = true;
      }
      stack.push({ kind: "brace", isBlock, isClassBody });
      tokens.push({ type: "punct", value: "{", line: tokLine, lineBreakBefore: hadBreak, isBlock, isClassBody });
      i++;
      continue;
    }
    if (ch === "}") {
      const top = stack.length > 0 ? stack[stack.length - 1] : null;
      if (top && top.kind === "tpl_brace") {
        stack.pop();
        i++;
        scanTemplateChunk(tokLine, false, true);
        continue;
      }
      const popped = top && top.kind === "brace" ? stack.pop() : null;
      pendingClassAtDepth.delete(stack.length + 1);
      tokens.push({
        type: "punct",
        value: "}",
        line: tokLine,
        lineBreakBefore: hadBreak,
        endsBlock: popped ? popped.isBlock : true,
      });
      i++;
      continue;
    }

    if (ch === "?" && code[i + 1] === "." && !(code[i + 2] >= "0" && code[i + 2] <= "9")) {
      tokens.push({ type: "punct", value: "?.", line: tokLine, lineBreakBefore: hadBreak });
      i += 2;
      continue;
    }
    if (ch === "=" && code[i + 1] === ">") {
      tokens.push({ type: "punct", value: "=>", line: tokLine, lineBreakBefore: hadBreak });
      i += 2;
      continue;
    }
    if (ch === "." && code[i + 1] === "." && code[i + 2] === ".") {
      tokens.push({ type: "punct", value: "...", line: tokLine, lineBreakBefore: hadBreak });
      i += 3;
      continue;
    }

    if ((ch === "\\" && code[i + 1] === "u") || JS_IDENT_START_RE.test(String.fromCodePoint(code.codePointAt(i)))) {
      const start = i;
      while (i < n) {
        if (code[i] === "\\" && code[i + 1] === "u") {
          if (code[i + 2] === "{") {
            const end = code.indexOf("}", i + 3);
            if (end > i + 3 && /^[0-9a-fA-F]+$/.test(code.slice(i + 3, end))) {
              i = end + 1;
              continue;
            }
            break;
          }
          if (/^[0-9a-fA-F]{4}$/.test(code.slice(i + 2, i + 6))) {
            i += 6;
            continue;
          }
          break;
        }
        const cp = code.codePointAt(i);
        const charStr = String.fromCodePoint(cp);
        if (i === start ? JS_IDENT_START_RE.test(charStr) : JS_IDENT_CONT_RE.test(charStr)) {
          i += charStr.length;
        } else {
          break;
        }
      }
      if (i > start) {
        const rawId = code.slice(start, i);
        const val = rawId.includes("\\u") ? decodeJsStringLiteral(rawId, false) : rawId;
        const tokIdx = tokens.length;
        const tok = { type: "ident", value: val, line: tokLine, lineBreakBefore: hadBreak };
        if ((val === "function" || val === "class") && !isPropNameAt(tokIdx)) {
          let checkIdx = tokIdx;
          let checkBreak = hadBreak;
          if (val === "function" && !hadBreak && tokIdx > 0 && tokens[tokIdx - 1].type === "ident" && tokens[tokIdx - 1].value === "async" && !isPropNameAt(tokIdx - 1)) {
            checkIdx = tokIdx - 1;
            checkBreak = tokens[checkIdx].lineBreakBefore;
          }
          tok.isDecl = isStmtStartBefore(checkIdx, checkBreak, true);
          if (val === "class") pendingClassAtDepth.set(stack.length, tok.isDecl);
        }
        tokens.push(tok);
        continue;
      }
    }

    if ((ch === "+" && code[i + 1] === "+") || (ch === "-" && code[i + 1] === "-")) {
      tokens.push({ type: "punct", value: ch + ch, line: tokLine, lineBreakBefore: hadBreak });
      i += 2;
      continue;
    }

    tokens.push({ type: "punct", value: ch, line: tokLine, lineBreakBefore: hadBreak });
    i++;
  }
  return { tokens, commentSpans };
}

function scanAllImports(code) {
  const { tokens } = tokenizeJsForImports(code, false);
  const staticSpecs = [];
  const computedLines = [];
  const len = tokens.length;

  const isStmtBoundary = (idx) => {
    if (idx === 0) return true;
    const prev = tokens[idx - 1];
    if (prev.type === "punct" && (prev.value === ";" || prev.value === "}" || prev.value === ")")) return true;
    if (tokens[idx].lineBreakBefore && prev.type !== "punct") return true;
    if (tokens[idx].lineBreakBefore && prev.type === "punct" && prev.value !== "." && prev.value !== "?.") return true;
    return false;
  };

  const skipBraceList = (idx) => {
    if (idx >= len || tokens[idx].type !== "punct" || tokens[idx].value !== "{") return -1;
    let j = idx + 1;
    while (j < len) {
      const t = tokens[j];
      if (t.type === "punct" && t.value === "}") return j + 1;
      if (t.type === "ident" || t.type === "string" || (t.type === "punct" && t.value === ",")) { j++; continue; }
      return -1;
    }
    return -1;
  };

  for (let idx = 0; idx < len; idx++) {
    const t = tokens[idx];
    if (t.type !== "ident") continue;

    // 1. Dynamic import(...) or CJS require(...) / require?.(...)
    if (t.value === "import" || t.value === "require") {
      const prev = idx > 0 ? tokens[idx - 1] : null;
      const isPropAccess = prev && prev.type === "punct" && (prev.value === "." || prev.value === "?.");
      const isFnDeclName = t.value === "require" && prev && (
        (prev.type === "ident" && prev.value === "function") ||
        (prev.type === "punct" && prev.value === "*" && idx >= 2 && tokens[idx - 2].type === "ident" && tokens[idx - 2].value === "function")
      );
      if (!isPropAccess && !isFnDeclName) {
        let openIdx = idx + 1;
        if (t.value === "require" && openIdx < len && tokens[openIdx].type === "punct" && tokens[openIdx].value === "?.") {
          openIdx++;
        }
        if (openIdx < len && tokens[openIdx].type === "punct" && tokens[openIdx].value === "(") {
          const argIdx = openIdx + 1;
          const afterArg = argIdx + 1;
          const arg = argIdx < len ? tokens[argIdx] : null;
          const next = afterArg < len ? tokens[afterArg] : null;
          const endsArg = next && next.type === "punct" && (next.value === ")" || next.value === ",");
          if (arg && endsArg && arg.type === "string" && arg.closed) {
            staticSpecs.push({
              kind: t.value === "require" ? "cjs" : "esm",
              spec: decodeJsStringLiteral(arg.raw, true),
              line: t.line,
            });
            continue;
          }
          if (arg && endsArg && arg.type === "template") {
            staticSpecs.push({
              kind: t.value === "require" ? "cjs" : "esm",
              spec: arg.value,
              line: t.line,
            });
            continue;
          }
          computedLines.push(t.line);
          continue;
        }
      }
    }

    // 2. Static ESM import ... [from "..."] or import "..."
    if (t.value === "import" && isStmtBoundary(idx)) {
      let j = idx + 1;
      if (j < len && tokens[j].type === "string" && tokens[j].closed) {
        staticSpecs.push({ kind: "esm", spec: decodeJsStringLiteral(tokens[j].raw, false), line: t.line });
        continue;
      }
      if (
        j < len &&
        tokens[j].type === "ident" &&
        (tokens[j].value === "type" || tokens[j].value === "defer" || tokens[j].value === "source") &&
        j + 1 < len &&
        (tokens[j + 1].type === "ident" || (tokens[j + 1].type === "punct" && (tokens[j + 1].value === "{" || tokens[j + 1].value === "*")))
      ) {
        if (!(tokens[j + 1].value === "from" && j + 2 < len && tokens[j + 2].type === "string")) j++;
      }
      let okClause = false;
      if (j < len && tokens[j].type === "ident") {
        j++;
        okClause = true;
        if (j < len && tokens[j].type === "punct" && tokens[j].value === ",") {
          j++;
          okClause = false;
          if (j < len && tokens[j].type === "punct" && tokens[j].value === "*") {
            if (j + 2 < len && tokens[j + 1].type === "ident" && tokens[j + 1].value === "as" && tokens[j + 2].type === "ident") {
              j += 3;
              okClause = true;
            }
          } else {
            const afterB = skipBraceList(j);
            if (afterB > 0) { j = afterB; okClause = true; }
          }
        }
      } else if (j < len && tokens[j].type === "punct" && tokens[j].value === "*") {
        if (j + 2 < len && tokens[j + 1].type === "ident" && tokens[j + 1].value === "as" && tokens[j + 2].type === "ident") {
          j += 3;
          okClause = true;
        }
      } else {
        const afterB = skipBraceList(j);
        if (afterB > 0) { j = afterB; okClause = true; }
      }
      if (okClause && j + 1 < len && tokens[j].type === "ident" && tokens[j].value === "from" && tokens[j + 1].type === "string" && tokens[j + 1].closed) {
        staticSpecs.push({ kind: "esm", spec: decodeJsStringLiteral(tokens[j + 1].raw, false), line: t.line });
      }
      continue;
    }

    // 3. Static ESM re-export: export [type] (* [as <id|str>] | { ... }) from "..."
    if (t.value === "export" && isStmtBoundary(idx)) {
      let j = idx + 1;
      if (j < len && tokens[j].type === "ident" && tokens[j].value === "type") j++;
      let okClause = false;
      if (j < len && tokens[j].type === "punct" && tokens[j].value === "*") {
        j++;
        okClause = true;
        if (j + 1 < len && tokens[j].type === "ident" && tokens[j].value === "as" && (tokens[j + 1].type === "ident" || (tokens[j + 1].type === "string" && tokens[j + 1].closed))) {
          j += 2;
        }
      } else {
        const afterB = skipBraceList(j);
        if (afterB > 0) { j = afterB; okClause = true; }
      }
      if (okClause && j + 1 < len && tokens[j].type === "ident" && tokens[j].value === "from" && tokens[j + 1].type === "string" && tokens[j + 1].closed) {
        staticSpecs.push({ kind: "esm", spec: decodeJsStringLiteral(tokens[j + 1].raw, false), line: t.line });
      }
    }
  }

  return { staticSpecs, computedLines };
}

function extractStaticImports(code) {
  return scanAllImports(code).staticSpecs;
}

function findComputedDynamicImports(code) {
  return scanAllImports(code).computedLines;
}

function checkInstalledSkillScriptForEvalLeaks(rel, raw, out) {
  const isJsLike = /\.(?:m?js|cjs|m?ts|cts)$/i.test(rel);
  const code = isJsLike ? stripJsComments(raw) : raw;
  const reportedLines = new Set();

  if (isJsLike) {
    for (const { spec, line } of extractStaticImports(raw)) {
      if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
      const cleaned = spec.split("#")[0].split("?")[0];
      const resolved = normalize(join(dirname(rel), cleaned)).split(sep).join("/");
      if (isEvalRepoPath(resolved)) {
        reportedLines.add(line);
        out.push(finding(id, rel, line, CODE_EVAL_REF_LEAK + ": installed skill script imports non-distributed evals/ path (" + resolved + ")"));
      }
    }
  }

  code.split(/\r?\n/).forEach((line, i) => {
    if (reportedLines.has(i + 1)) return;
    if (EXPLICIT_EVAL_REF_RE.test(line) || PATH_JOIN_EVAL_RE.test(line)) {
      out.push(finding(id, rel, i + 1, CODE_EVAL_REF_LEAK + ": installed skill script references non-distributed evals/ content; evals/ is never installed on user machines"));
    }
  });
}

function checkRootManifestForEvalLeaks(rel, raw, out) {
  raw.split(/\r?\n/).forEach((line, i) => {
    if (EXPLICIT_EVAL_REF_RE.test(line)) {
      out.push(finding(id, rel, i + 1, CODE_EVAL_REF_LEAK + ": installed manifest/config references non-distributed evals/ path"));
    }
  });
  try {
    const parsed = JSON.parse(raw);
    if (rel === "sets.json" && parsed?.sets && typeof parsed.sets === "object") {
      for (const [setName, setCfg] of Object.entries(parsed.sets)) {
        if (Array.isArray(setCfg?.skills) && setCfg.skills.some((s) => s === "evals" || String(s).includes("/evals"))) {
          out.push(finding(id, rel, 0, CODE_EVAL_REF_LEAK + ": set " + JSON.stringify(setName) + " references an evals/ entry"));
        }
      }
    }
    if (rel === "brain-modes.json" && parsed?.skills && typeof parsed.skills === "object") {
      for (const name of Object.keys(parsed.skills)) {
        if (name === "evals" || name.includes("/evals")) {
          out.push(finding(id, rel, 0, CODE_EVAL_REF_LEAK + ": brain-modes.json lists an evals/ entry (" + name + ")"));
        }
      }
    }
  } catch {
    // Malformed JSON is reported by existing dedicated rules.
  }
}

function scanTextLinesForHygiene(rel, text, seenKeys, out, labelPrefix = "eval file") {
  const emit = (ln, key, msg) => {
    const dedup = ln + ":" + key;
    if (seenKeys.has(dedup)) return;
    seenKeys.add(dedup);
    out.push(finding(id, rel, ln, msg));
  };

  text.split(/\r?\n/).forEach((line, i) => {
    const ln = i + 1;
    const scan = scanOutboundText(line);
    if (!scan.ok) {
      for (const f of scan.findings) {
        emit(ln, "outbound:" + f.kind + ":" + f.label, CODE_EVAL_HYGIENE + ": " + labelPrefix + " contains " + f.label + "; use synthetic reserved values (example.com, 555-01xx, 192.0.2.x, /home/user)");
      }
    }
    URL_RE.lastIndex = 0;
    let m;
    while ((m = URL_RE.exec(line))) {
      const candidate = m[0].replace(/[.,;:'"]+$/, "");
      try {
        const u = new URL(candidate);
        if (u.username || u.password) {
          emit(ln, "url-cred", CODE_EVAL_HYGIENE + ": eval URL contains embedded credentials");
        } else if (isPrivateHostname(u.hostname)) {
          emit(ln, "url-private-host", CODE_EVAL_HYGIENE + ": eval URL targets a private, loopback, or tailnet host; use example.com or RFC 5737 test hosts");
        }
      } catch {
        // Ignore non-URL template snippets such as https://<host>/...
      }
    }
    if (BARE_PRIVATE_HOST_RE.test(line)) {
      emit(ln, "bare-private-host", CODE_EVAL_HYGIENE + ": " + labelPrefix + " contains a private or tailnet hostname (.ts.net / .internal)");
    }
    if (CREDENTIAL_PATH_RE.test(line)) {
      emit(ln, "cred-path", CODE_EVAL_HYGIENE + ": " + labelPrefix + " references a real-host credential or key directory (~/.ssh, ~/.aws, ~/.gnupg, ~/.netrc, ~/.kube)");
    }
  });
}

function checkEvalFileHygiene(ctx, rel, out) {
  if (isSymlinkPath(ctx.root, rel)) {
    out.push(finding(id, rel, 0, CODE_EVAL_SYMLINK + ": symbolic link is forbidden inside skills/<slug>/evals/"));
    return;
  }

  if (basename(rel).toLowerCase() === "skill.md") {
    out.push(finding(id, rel, 0, CODE_EVAL_FIXTURE_SKILL_MD + ": eval files and fixtures must never be named SKILL.md (rename so skill discovery tools never index them)"));
  }

  const buf = readFileSync(join(ctx.root, rel));
  const isBinary = buf.includes(0);
  const isStructuredJson = /^skills\/[^/]+\/evals\/(?:manifest\.json|tasks\.ext\.json|tasks\/[^/]+\.json)$/.test(rel);
  const seenKeys = new Set();

  if (isBinary) {
    if (isStructuredJson) {
      out.push(finding(id, rel, 0, CODE_EVAL_SCHEMA + ": must be a readable UTF-8 JSON object"));
    }
    // Encoding-aware byte scan catches UTF-16LE, UTF-16BE, and NUL-padded secrets.
    for (const hit of checkBytes(rel, buf)) {
      const dedup = hit.line + ":bytes:" + hit.kind;
      if (!seenKeys.has(dedup)) {
        seenKeys.add(dedup);
        out.push(finding(id, rel, hit.line, CODE_EVAL_HYGIENE + ": binary/encoded eval file contains " + hit.kind));
      }
    }
    const views = [
      buf.toString("latin1"),
      new TextDecoder("utf-16le").decode(buf).replaceAll("\0", ""),
      new TextDecoder("utf-16be").decode(buf).replaceAll("\0", ""),
    ];
    for (const view of views) {
      scanTextLinesForHygiene(rel, view, seenKeys, out, "binary/encoded eval file");
    }
    return;
  }

  // Decode UTF-8 in full even for files > 2 MiB where ctx.text(rel) returns null,
  // so large text fixtures never bypass credential, private-host, or JSON checks.
  const text = ctx.text(rel) ?? buf.toString("utf8");

  let decodedJsonStrings = null;
  if (isStructuredJson || rel.toLowerCase().endsWith(".json")) {
    let parseOk = false;
    let parsed;
    try {
      parsed = JSON.parse(text);
      parseOk = true;
    } catch {
      if (isStructuredJson) out.push(finding(id, rel, 0, CODE_EVAL_SCHEMA + ": invalid JSON"));
    }
    if (parseOk) {
      if (isStructuredJson && (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))) {
        out.push(finding(id, rel, 0, CODE_EVAL_SCHEMA + ": expected a JSON object"));
      } else if (isStructuredJson && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const isAnswerSource = (v) => v === "reply_only" || v === "workspace_and_reply";
        if (rel.endsWith("/evals/manifest.json")) {
          if (parsed.default_answer_source !== undefined && !isAnswerSource(parsed.default_answer_source)) {
            out.push(finding(id, rel, 0, CODE_EVAL_SCHEMA + ': invalid manifest default_answer_source (expected "reply_only" or "workspace_and_reply")'));
          }
          if (Array.isArray(parsed.tasks)) {
            for (const t of parsed.tasks) {
              if (t && typeof t === "object" && Object.hasOwn(t, "answer_source")) {
                out.push(finding(id, rel, 0, CODE_EVAL_SCHEMA + ": misplaced answer_source in manifest.json task entry (set root default_answer_source or tasks/<id>.json answer_source)"));
              }
            }
          }
        } else if (rel.endsWith("/evals/tasks.ext.json") && parsed.tasks && typeof parsed.tasks === "object") {
          for (const [tid, entry] of Object.entries(parsed.tasks)) {
            if (entry && typeof entry === "object" && Object.hasOwn(entry, "answer_source")) {
              out.push(finding(id, rel, 0, CODE_EVAL_SCHEMA + ': misplaced answer_source in tasks.ext.json entry "' + tid + '"'));
            }
          }
        } else if (/\/evals\/tasks\/[^/]+\.json$/.test(rel)) {
          if (parsed.answer_source !== undefined && !isAnswerSource(parsed.answer_source)) {
            out.push(finding(id, rel, 0, CODE_EVAL_SCHEMA + ': invalid task answer_source (expected "reply_only" or "workspace_and_reply")'));
          }
          const skillPrefix = rel.slice(0, rel.indexOf("/evals/"));
          const readSiblingJson = (sub) => {
            const r = skillPrefix + "/evals/" + sub;
            const st = lstatSync(join(ctx.root, r), { throwIfNoEntry: false });
            if (!st || st.isSymbolicLink() || !st.isFile()) return null;
            try { return JSON.parse(ctx.text(r) ?? ""); } catch { return null; }
          };
          const mf = readSiblingJson("manifest.json");
          const defaultAns = mf && isAnswerSource(mf.default_answer_source) ? mf.default_answer_source : "workspace_and_reply";
          const effectiveAns = isAnswerSource(parsed.answer_source) ? parsed.answer_source : defaultAns;
          if (effectiveAns === "reply_only") {
            if (Array.isArray(parsed.deliverables) && parsed.deliverables.length > 0) {
              out.push(finding(id, rel, 0, CODE_EVAL_SCHEMA + ": reply_only task must not declare non-empty deliverables"));
            }
            const chk = typeof parsed.check === "string" ? parsed.check.trim() : "";
            if (chk && chk !== "true" && chk !== "false # gskills-host-precheck") {
              out.push(finding(id, rel, 0, CODE_EVAL_SCHEMA + ": reply_only task must not declare a shell check command"));
            }
            const ext = typeof parsed.id === "string" ? readSiblingJson("tasks.ext.json") : null;
            const entry = ext?.tasks?.[parsed.id];
            if (entry && (entry.interactive === true || entry.user !== undefined)) {
              out.push(finding(id, rel, 0, CODE_EVAL_SCHEMA + ': reply_only task "' + parsed.id + '" must not declare interactive/user multi-turn sidecar config'));
            }
          }
        }
      }
      const vals = [];
      const collect = (node) => {
        if (typeof node === "string") { vals.push(node); return; }
        if (Array.isArray(node)) { for (const item of node) collect(item); return; }
        if (node && typeof node === "object") {
          for (const [k, v] of Object.entries(node)) { vals.push(k); collect(v); }
        }
      };
      collect(parsed);
      if (vals.length) decodedJsonStrings = vals.join("\n");
    }
  }

  scanTextLinesForHygiene(rel, text, seenKeys, out, "eval file");
  if (decodedJsonStrings) {
    // Scan decoded JSON keys and string values too so slash/unicode escapes (e.g. https:\/\/) cannot bypass checks.
    scanTextLinesForHygiene(rel, decodedJsonStrings, seenKeys, out, "eval JSON string");
  }
}

function checkJsSyntax(absPath, rel, out) {
  if (!JS_FILE_RE.test(rel)) return;
  const res = spawnSync("node", ["--check", absPath], { encoding: "utf8" });
  if (res.error) {
    out.push(finding(id, rel, 1, CODE_EVAL_PRECHECK + ": failed to run node --check on precheck module"));
  } else if (res.status !== 0) {
    out.push(finding(id, rel, 1, CODE_EVAL_PRECHECK + ": precheck module failed JavaScript syntax check (node --check)"));
  }
}

function resolveRelativeImportTarget(fromAbs, spec, kind) {
  const cleaned = spec.split("#")[0].split("?")[0];
  const baseAbs = resolve(dirname(fromAbs), cleaned);
  const candidates = kind === "cjs"
    ? [baseAbs, baseAbs + ".js", baseAbs + ".cjs", baseAbs + ".mjs", baseAbs + ".json", join(baseAbs, "index.js"), join(baseAbs, "index.cjs")]
    : [baseAbs];
  for (const cand of candidates) {
    const st = lstatSync(cand, { throwIfNoEntry: false });
    if (st && (st.isFile() || st.isSymbolicLink())) return cand;
  }
  return baseAbs;
}

function checkPrecheckModuleOffline(ctx, slug, rel, text, visited, out, isEntry) {
  const normRel = normalize(rel).split(sep).join("/");
  if (visited.has(normRel)) return;
  visited.add(normRel);

  const absPath = join(ctx.root, normRel);
  checkJsSyntax(absPath, normRel, out);

  const code = stripJsComments(text);
  const { staticSpecs, computedLines } = scanAllImports(text);

  for (const ln of computedLines) {
    out.push(finding(id, normRel, ln, CODE_EVAL_PRECHECK + ": precheck module must use static string specifiers for import()/require()"));
  }

  for (const { kind, spec, line } of staticSpecs) {
    if (isForbiddenNetworkModule(spec)) {
      out.push(finding(id, normRel, line, CODE_EVAL_PRECHECK + ": precheck.mjs must be strictly offline and may not import network module (" + spec.replace(/^node:/, "").split("/")[0] + ")"));
    } else if (spec.startsWith("node:")) {
      // Allowed offline Node built-in.
    } else if (spec.startsWith("./") || spec.startsWith("../")) {
      const targetAbs = resolveRelativeImportTarget(absPath, spec, kind);
      if (!isInsideRepoRoot(ctx.root, targetAbs)) {
        out.push(finding(id, normRel, line, CODE_EVAL_PRECHECK + ": relative import escapes repository root"));
        continue;
      }
      const targetRel = relative(resolve(ctx.root), targetAbs).split(sep).join("/");
      if (!isHashedGraderRoot(targetRel, slug)) {
        out.push(finding(id, normRel, line, CODE_EVAL_PRECHECK + ": precheck relative import must stay within evaluated_digest hashed roots (skills/" + slug + "/, lib/, config/, or test/skills/" + slug + "/)"));
        continue;
      }
      if (isSymlinkPath(ctx.root, targetRel)) {
        out.push(finding(id, normRel, line, CODE_EVAL_SYMLINK + ": precheck relative import target must not be a symbolic link (" + targetRel + ")"));
        continue;
      }
      const st = lstatSync(targetAbs, { throwIfNoEntry: false });
      if (!st || !st.isFile()) {
        out.push(finding(id, normRel, line, CODE_EVAL_PRECHECK + ": precheck relative import target not found (" + targetRel + ")"));
        continue;
      }
      if (/\.(?:m?js|cjs|m?ts|cts)$/i.test(targetRel)) {
        const targetBuf = readFileSync(targetAbs);
        if (targetBuf.includes(0)) {
          out.push(finding(id, normRel, line, CODE_EVAL_PRECHECK + ": precheck relative import target is not readable UTF-8 source (" + targetRel + ")"));
        } else {
          // diff-guard-ok: visited-set bounded recursion over static local precheck helper modules
          checkPrecheckModuleOffline(ctx, slug, targetRel, targetBuf.toString("utf8"), visited, out, false);
        }
      }
    } else {
      // Never echo raw rejected specifiers (which could be credential-bearing URLs).
      out.push(finding(id, normRel, line, CODE_EVAL_PRECHECK + ": precheck.mjs must be self-contained (offline node:* built-ins or relative imports only)"));
    }
  }

  code.split(/\r?\n/).forEach((line, i) => {
    const ln = i + 1;
    if (NETWORK_API_RE.test(line)) {
      out.push(finding(id, normRel, ln, CODE_EVAL_PRECHECK + ": precheck.mjs must not invoke network APIs (fetch, WebSocket, XMLHttpRequest)"));
    }
    if (NETWORK_CLI_RE.test(line)) {
      out.push(finding(id, normRel, ln, CODE_EVAL_PRECHECK + ": precheck.mjs must not invoke curl or wget"));
    }
    if (PAID_API_KEY_RE.test(line)) {
      out.push(finding(id, normRel, ln, CODE_EVAL_PRECHECK + ": precheck.mjs must remain a $0 deterministic grader and must not read paid model/search API keys"));
    }
    if (DYNAMIC_EVAL_RE.test(line)) {
      out.push(finding(id, normRel, ln, CODE_EVAL_PRECHECK + ": precheck.mjs must not use eval() or new Function()"));
    }
    if (CREATE_REQUIRE_RE.test(line)) {
      out.push(finding(id, normRel, ln, CODE_EVAL_PRECHECK + ": precheck.mjs must not use createRequire()"));
    }
  });

  if (isEntry) {
    const hasStaticMode = /["'\x60]static["'\x60]/.test(code);
    const hasGradeMode = /["'\x60]grade["'\x60]/.test(code);
    const hasJsonOut = /\bJSON\.stringify\b/.test(code);
    if (!hasStaticMode || !hasGradeMode) {
      out.push(finding(id, normRel, 1, CODE_EVAL_PRECHECK + ': precheck.mjs must implement the dual-mode offline contract ("static" and "grade" modes)'));
    }
    if (!hasJsonOut) {
      out.push(finding(id, normRel, 1, CODE_EVAL_PRECHECK + ": precheck.mjs must emit structured JSON via JSON.stringify"));
    }
  }
}

export function run(ctx) {
  const out = [];
  const fileSet = new Set(ctx.files);
  const skillSlugs = new Set();

  for (const rel of ctx.files) {
    const m = /^skills\/([^/]+)\/SKILL\.md$/.exec(rel);
    if (m) skillSlugs.add(m[1]);
  }

  for (const slug of [...skillSlugs].sort()) {
    scanSidecarSymlinks(ctx.root, slug, out);
  }

  for (const rel of ctx.files) {
    if (INSTALLED_ROOT_MANIFESTS.has(rel)) {
      const raw = ctx.text(rel);
      if (raw != null) checkRootManifestForEvalLeaks(rel, raw, out);
      continue;
    }

    const skillMatch = /^skills\/([^/]+)\/(.+)$/.exec(rel);
    if (!skillMatch) continue;
    const [, slug, sub] = skillMatch;
    if (slug === "conventions") continue;

    if (sub.startsWith("evals/")) {
      checkEvalFileHygiene(ctx, rel, out);
      if (sub === "evals/precheck.mjs") {
        const buf = readFileSync(join(ctx.root, rel));
        if (buf.includes(0)) {
          out.push(finding(id, rel, 1, CODE_EVAL_PRECHECK + ": precheck.mjs must be readable UTF-8 JavaScript"));
        } else {
          checkPrecheckModuleOffline(ctx, slug, rel, buf.toString("utf8"), new Set(), out, true);
        }
      }
      continue;
    }

    if (basename(sub).toLowerCase() === "research.md") {
      if (sub !== "RESEARCH.md") {
        const inIndexedDir = sub.startsWith("references/") || sub.startsWith("sections/");
        out.push(finding(
          id,
          rel,
          0,
          CODE_RESEARCH_PLACEMENT +
            ": research docs must live at skills/" + slug + "/RESEARCH.md" +
            (inIndexedDir
              ? " (never under references/ or sections/, which the skill resolver and contract-lines extractor index)"
              : " with exact uppercase filename RESEARCH.md at the skill root"),
        ));
      } else if (!fileSet.has("skills/" + slug + "/SKILL.md")) {
        out.push(finding(id, rel, 0, CODE_RESEARCH_PLACEMENT + ": RESEARCH.md has no sibling skills/" + slug + "/SKILL.md"));
      } else if (isSymlinkPath(ctx.root, rel)) {
        out.push(finding(id, rel, 0, CODE_RESEARCH_PLACEMENT + ": skills/" + slug + "/RESEARCH.md must not be a symbolic link"));
      } else {
        const text = ctx.text(rel);
        if (text == null) {
          out.push(finding(id, rel, 0, CODE_RESEARCH_SCHEMA + ": skills/" + slug + "/RESEARCH.md is not readable UTF-8 text"));
        } else {
          const check = validateResearchDoc(text, { expectedSkill: slug });
          if (!check.ok) {
            for (const err of check.errors) {
              const detail = typeof err === "string" ? err : [err?.code, err?.message].filter(Boolean).join(": ") || "invalid research document";
              out.push(finding(id, rel, 0, CODE_RESEARCH_SCHEMA + ": " + detail));
            }
          }
        }
      }
    }

    if (/\.mdx?$/i.test(sub)) {
      const raw = readUtf8EvenIfLarge(ctx, rel);
      if (raw != null) checkInstalledSkillDocForEvalLeaks(rel, raw, out);
    } else if (SHIPPED_SCRIPT_RE.test(sub)) {
      const raw = readUtf8EvenIfLarge(ctx, rel);
      if (raw != null) checkInstalledSkillScriptForEvalLeaks(rel, raw, out);
    }
  }

  return out;
}

export { extractStaticImports, findComputedDynamicImports, isHashedGraderRoot, stripJsComments };
