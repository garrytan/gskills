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

// Strip JS comments while preserving string literals and newlines so line numbers remain exact.
function stripJsComments(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '"' || ch === "'" || ch === "\x60") {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = source[i];
        out += c;
        i++;
        if (c === "\\" && i < n) {
          out += source[i];
          i++;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < n && source[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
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

// O(N) linear JS/TS token scanner covering comments, strings (incl. line continuations & escapes),
// template literals (incl. nested ${...} expressions), identifiers (incl. \uXXXX), and punctuation.
function tokenizeJsForImports(code) {
  const tokens = [];
  const n = code.length;
  let i = 0;
  let line = 1;
  let sawLineBreak = true;

  const isLineBreak = (ch) => ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
  const skipComment = () => {
    if (code[i] === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < n && !isLineBreak(code[i])) i++;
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
      return true;
    }
    return false;
  };

  // Track template-expression nesting stack: each entry is open brace depth inside a ${...} slot.
  const tplBraceStack = [];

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
        tplBraceStack.push(0);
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
    while (i < n && !isLineBreak(code[i])) i++;
  }

  while (i < n) {
    const ch = code[i];
    if (ch === "\uFEFF" || ch === " " || ch === "\t" || ch === "\v" || ch === "\f" || ch === "\u00A0") {
      i++;
      continue;
    }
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
    if (skipComment()) continue;

    const tokLine = line;
    const hadBreak = sawLineBreak;
    sawLineBreak = false;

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

    // Regex literal disambiguation: skip /.../flags when "/" starts an expression (not division)
    if (ch === "/") {
      const prev = tokens.length > 0 ? tokens[tokens.length - 1] : null;
      const canBeRegex = !prev
        || (prev.type === "punct" && prev.value !== ")" && prev.value !== "]" && prev.value !== "++" && prev.value !== "--")
        || (prev.type === "ident" && /^(?:return|case|throw|in|of|typeof|void|delete|new|yield|await|else|do)$/.test(prev.value));
      if (canBeRegex) {
        const slashStart = i;
        i++;
        let inClass = false;
        let closed = false;
        while (i < n && !isLineBreak(code[i])) {
          const c = code[i];
          if (c === "\\") { i += 2; continue; }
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
      tokens.push({ type: "punct", value: "/", line: tokLine, lineBreakBefore: hadBreak });
      i++;
      continue;
    }

    if (ch === "?" && code[i + 1] === "." && !(code[i + 2] >= "0" && code[i + 2] <= "9")) {
      tokens.push({ type: "punct", value: "?.", line: tokLine, lineBreakBefore: hadBreak });
      i += 2;
      continue;
    }

    if (ch === "{" && tplBraceStack.length > 0) {
      tplBraceStack[tplBraceStack.length - 1]++;
      tokens.push({ type: "punct", value: "{", line: tokLine, lineBreakBefore: hadBreak });
      i++;
      continue;
    }
    if (ch === "}" && tplBraceStack.length > 0) {
      if (tplBraceStack[tplBraceStack.length - 1] === 0) {
        tplBraceStack.pop();
        i++;
        scanTemplateChunk(tokLine, false, true);
        continue;
      }
      tplBraceStack[tplBraceStack.length - 1]--;
      tokens.push({ type: "punct", value: "}", line: tokLine, lineBreakBefore: hadBreak });
      i++;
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
        tokens.push({ type: "ident", value: rawId.includes("\\u") ? decodeJsStringLiteral(rawId, false) : rawId, line: tokLine, lineBreakBefore: hadBreak });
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
  return tokens;
}

function scanAllImports(code) {
  const tokens = tokenizeJsForImports(code);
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
      if (!isPropAccess) {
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
              spec: decodeJsStringLiteral(arg.raw, t.value === "require"),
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
      if (j < len && tokens[j].type === "ident" && tokens[j].value === "type" && j + 1 < len && (tokens[j + 1].type === "ident" || (tokens[j + 1].type === "punct" && (tokens[j + 1].value === "{" || tokens[j + 1].value === "*")))) {
        if (tokens[j + 1].value !== "from") j++;
      }
      let okClause = false;
      if (j < len && tokens[j].type === "ident" && tokens[j].value !== "from") {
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
