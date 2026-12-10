#!/usr/bin/env node
/**
 * Stage 1 zero-LLM README linter for skills/readme-craft.
 *
 * Usage:
 *   node readme-lint.mjs <path-to-README.md> [--repo-root <dir>] [--origin <owner/repo>] [--max-words 3000] [--json] [--strict]
 *
 * Exit codes:
 *   0 = clean (no hard fails; and with --strict, no warnings)
 *   1 = hard fail(s) found (or warning(s) with --strict)
 *   2 = CLI usage error or unreadable input
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_MAX_WORDS = 3000;
export const DEFAULT_MAX_OPENER_WORDS = 80;
export const DEFAULT_MAX_EM_DASHES = 3;

export const BANNED_SLOP_WORDS = {
  additionally: 'use "also" or start a new sentence',
  comprehensive: 'use "full", "complete", or state what is covered',
  crucial: 'cut the adjective or state the failure mode directly',
  delve: 'use "inspect", "read", or "check"',
  delves: 'use "inspects", "reads", or "checks"',
  delving: 'use "inspecting" or "checking"',
  elevate: 'state the concrete improvement',
  emphasizing: 'state the fact directly',
  empower: 'say what the user can run or build',
  empowers: 'say what the user can run or build',
  empowering: 'say what the user can run or build',
  enduring: 'cut or state a concrete duration',
  enhance: 'say what specifically improves',
  enhances: 'say what specifically improves',
  enhancing: 'say what specifically improves',
  fostering: 'use a direct verb',
  furthermore: 'use "also" or start a new sentence',
  garner: 'use "get" or "earn"',
  holistic: 'name the actual parts covered',
  interplay: 'say how A affects B',
  intricate: 'cut or name the specific moving parts',
  intricacies: 'name the specific details',
  landscape: 'name the actual tools or space',
  leverage: 'use "use" or "call"',
  leveraging: 'use "using"',
  moreover: 'use "also" or start a new sentence',
  multifaceted: 'list the concrete parts',
  nuanced: 'state the exact condition or edge case',
  pivotal: 'state what changed because of it',
  robust: 'say what failure mode it handles',
  seamless: 'state the exact step count or latency',
  seamlessly: 'state what happens automatically',
  showcase: 'use "show"',
  showcases: 'use "shows"',
  streamline: 'say which steps are removed',
  streamlining: 'say which steps are removed',
  synergy: 'say how the pieces work together',
  tapestry: 'cut the metaphor',
  testament: 'cut the metaphor and show the result',
  underscores: 'use "shows" or cut',
  underscoring: 'use "showing" or cut',
  underscored: 'use "showed" or cut',
  vibrant: 'cut or cite an active metric',
};

export const ADJECTIVE_SLOGANS = [
  "all-in-one",
  "best-in-class",
  "blazing fast",
  "blazingly fast",
  "cutting-edge",
  "effortless",
  "effortlessly",
  "enterprise-grade",
  "game changer",
  "game-changing",
  "magic",
  "magical",
  "next-gen",
  "next-generation",
  "production-grade",
  "revolutionary",
  "revolutionize",
  "revolutionizes",
  "state-of-the-art",
  "supercharge",
  "supercharged",
  "ultimate",
  "unmatched",
  "unparalleled",
  "world-class",
];

export const THROAT_CLEARING_PHRASES = [
  "at its core",
  "at the end of the day",
  "can't stress this enough",
  "cannot stress this enough",
  "due to the fact that",
  "exciting times",
  "going forward",
  "here's how it works",
  "here's the kicker",
  "here's the thing",
  "here's what you need to know",
  "here's why",
  "in order to",
  "in the ever-evolving",
  "in today's fast-paced",
  "it could be argued that",
  "it is worth noting",
  "it should be noted",
  "it's worth noting",
  "key takeaways",
  "let me break this down",
  "let us dive in",
  "let's dive in",
  "make no mistake",
  "needless to say",
  "plot twist",
  "put it plainly",
  "spoiler alert",
  "the bottom line",
  "the future looks bright",
  "to put it plainly",
  "welcome aboard",
  "what does this mean for you",
  "serves as",
  "functions as",
  "operates as",
  "marking a pivotal",
  "in the landscape of",
  "testament to",
  "indelible mark",
  "setting the stage",
  "key turning point",
  "represents a shift",
];

const DIARY_PATTERNS = [
  { re: /\bthis\s+(?:page|readme|document|file)\s+(?:has|contains|covers|is\s+organized|walks)\b/i, label: "meta-TOC narration" },
  { re: /\bin\s+this\s+(?:readme|repo|repository),?\s+we\b/i, label: "diary narration" },
  { re: /\bsince\s+(?:the|our)\s+last\s+(?:release|update|version)\b/i, label: "release diary narration" },
  { re: /\bas\s+of\s+(?:the|our)\s+latest\s+(?:release|update)\b/i, label: "release diary narration" },
  { re: /\bwe\s+set\s+out\s+to\b/i, label: "process diary narration" },
  { re: /\bbelow,?\s+we\s+walk\s+through\b/i, label: "meta-TOC narration" },
  { re: /\bin\s+the\s+sections\s+below\b/i, label: "meta-TOC narration" },
  { re: /\bour\s+journey\b/i, label: "diary narration" },
];

const TOKEN_SHAPE_RE = new RegExp(
  "\\b(?:" +
    [
      "gh[pousr]" + "_[A-Za-z0-9]{30,}",
      "github" + "_pat_[A-Za-z0-9_]{40,}",
      "sk" + "-ant-[A-Za-z0-9_-]{20,}",
      "sk" + "-(?:proj-)?[A-Za-z0-9_-]{32,}",
      "sk" + "_live_[A-Za-z0-9]{20,}",
      "rk" + "_live_[A-Za-z0-9]{20,}",
      "A(?:KIA|SIA)[0-9A-Z]{16}",
      "xox[abposr]" + "-[A-Za-z0-9-]{10,}",
      "AI" + "za[0-9A-Za-z_-]{35}",
      "gl" + "pat-[A-Za-z0-9_-]{20}",
      "npm" + "_[A-Za-z0-9]{36}",
      "hf" + "_[A-Za-z0-9]{30,}",
      "ts" + "key-[a-z]+-[A-Za-z0-9-]{10,}",
      "eyJ[A-Za-z0-9_-]{15,}\\.eyJ[A-Za-z0-9_-]{15,}\\.?[A-Za-z0-9_-]{10,}",
    ].join("|") +
    ")\\b",
  "g"
);

const SECRET_RULES = [
  {
    label: "a provider API key or token shape",
    re: TOKEN_SHAPE_RE,
    ok: (m) => /(x{6,}|0{8,}|EXAMPLE|PLACEHOLDER|DUMMY|YOUR_)/i.test(m),
  },
  {
    label: "a private key PEM header",
    re: new RegExp("-----BEGIN (?:[A-Z0-9]+ )?" + "PRIVATE KEY-----", "g"),
    ok: () => false,
  },
  {
    label: "a hard-coded credential assignment",
    re: /\b(?:api[_-]?key|secret|token|password|passwd|private[_-]?key)["']?\s*[:=]\s*["'][A-Za-z0-9+\/_=.-]{20,}["']/gi,
    ok: (m) => /(x{6,}|0{8,}|your[_-]|example|placeholder|dummy|changeme|replace|<|\$\{)/i.test(m),
  },
];

const PRIVATE_FS_PATH_RULES = [
  {
    label: "an absolute /data/ machine path",
    re: /(?<![\w.-])\/data\/[A-Za-z0-9_.-]+/g,
  },
  {
    label: "an absolute /Users/ home path",
    re: /(?<![\w.-])\/Users\/[A-Za-z0-9_.-]+/g,
  },
  {
    label: "an absolute /home/ user path",
    re: /(?<![\w.-])\/home\/[A-Za-z0-9_.-]+/g,
  },
  {
    label: "an absolute /root/ path",
    re: /(?<![\w.-])\/root\/[A-Za-z0-9_.-]+/g,
  },
  {
    label: "an absolute Windows user path",
    re: /(?<![\w.-])C:\\{1,2}Users\\{1,2}[A-Za-z0-9_.-]+/gi,
  },
];

const PRIVATE_RAW_RULES = [
  {
    label: "an internal workspace drive path",
    re: /\.capy\/drive\//g,
  },
  {
    label: "an internal mesh VPN hostname",
    re: new RegExp("\\b[a-z0-9-]+\\.[a-z0-9-]+\\." + "ts" + "\\." + "net\\b", "gi"),
  },
];

const QUICKSTART_HEADING_RE = /\b(?:quickstart|quick\s+start|install(?:ation)?|getting\s+started|setup|usage|run\s+it|first\s+\d+\s+minutes?)\b/i;
const EXAMPLE_CUE_RE = /\b(?:example|walkthrough|demo|sample|output|quickstart|usage|first\s+\d+\s+minutes?)\b/i;
const ORIGIN_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace inline code spans (`...` or ``...``) on a single line with spaces,
 * preserving line length and column positions.
 */
export function stripInlineCode(line) {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      let tickLen = 0;
      while (i + tickLen < line.length && line[i + tickLen] === "`") tickLen++;
      const closer = "`".repeat(tickLen);
      let j = i + tickLen;
      let found = -1;
      while (j < line.length) {
        const idx = line.indexOf(closer, j);
        if (idx === -1) break;
        const beforeOk = idx === 0 || line[idx - 1] !== "`";
        const afterOk = idx + tickLen >= line.length || line[idx + tickLen] !== "`";
        if (beforeOk && afterOk) {
          found = idx;
          break;
        }
        j = idx + 1;
      }
      if (found !== -1) {
        out += " ".repeat(found + tickLen - i);
        i = found + tickLen;
        continue;
      }
      out += line.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }
    out += line[i];
    i++;
  }
  return out;
}

function cleanProseLine(noCodeLine) {
  if (/^\s{0,3}\[[^\]]+\]:\s*\S/.test(noCodeLine)) return "";
  if (/^\s*\|?[\s:-]+\|[\s|:-]*$/.test(noCodeLine)) return "";
  let s = noCodeLine;
  // Remove markdown images ![alt](dest) and ![alt][ref]
  s = s.replace(/!\[(?:[^\]\\]|\\.)*\]\([^)]*\)/g, " ");
  s = s.replace(/!\[(?:[^\]\\]|\\.)*\]\[[^\]]*\]/g, " ");
  // Convert links [label](dest) and [label][ref] to label text only
  s = s.replace(/\[((?:[^\]\\]|\\.)*)\]\([^)]*\)/g, "$1");
  s = s.replace(/\[((?:[^\]\\]|\\.)*)\]\[[^\]]*\]/g, "$1");
  // Remove autolinks and raw URLs
  s = s.replace(/<https?:\/\/[^>]+>/gi, " ");
  s = s.replace(/https?:\/\/\S+/gi, " ");
  // Remove HTML tags
  s = s.replace(/<\/?[A-Za-z][^>]*>/g, " ");
  // Strip blockquote and list markers
  s = s.replace(/^\s*(?:>\s*)+/, "");
  s = s.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "");
  return s;
}

export function stripCodeKeepLines(text) {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n");
  const rawLines = normalized.split("\n");
  let startIdx = 0;

  // Strip YAML frontmatter only when properly closed.
  if (rawLines[0] === "---") {
    for (let i = 1; i < rawLines.length; i++) {
      if (rawLines[i] === "---" || rawLines[i] === "...") {
        startIdx = i + 1;
        break;
      }
    }
  }

  const lines = [];
  const codeBlocks = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let currentBlock = null;

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const lineNum = i + 1;
    if (i < startIdx) {
      lines.push({ line: lineNum, raw, inFrontmatter: true, inCode: false, noInlineCode: "", prose: "" });
      continue;
    }

    if (!inFence) {
      const open = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/.exec(raw);
      if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
        inFence = true;
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        currentBlock = { startLine: lineNum, endLine: lineNum, info: open[2].trim(), contentLines: [] };
        lines.push({ line: lineNum, raw, inFrontmatter: false, inCode: true, isFence: true, noInlineCode: "", prose: "" });
        continue;
      }
    } else {
      const closeRe = new RegExp("^[ \\t]{0,3}" + escapeRe(fenceChar) + "{" + fenceLen + ",}[ \\t]*$");
      if (closeRe.test(raw)) {
        inFence = false;
        if (currentBlock) {
          currentBlock.endLine = lineNum;
          codeBlocks.push(currentBlock);
          currentBlock = null;
        }
        lines.push({ line: lineNum, raw, inFrontmatter: false, inCode: true, isFence: true, noInlineCode: "", prose: "" });
        continue;
      }
      if (currentBlock) currentBlock.contentLines.push(raw);
      lines.push({ line: lineNum, raw, inFrontmatter: false, inCode: true, isFence: false, noInlineCode: "", prose: "" });
      continue;
    }

    const noInlineCode = stripInlineCode(raw);
    const prose = cleanProseLine(noInlineCode);
    lines.push({ line: lineNum, raw, inFrontmatter: false, inCode: false, noInlineCode, prose });
  }

  if (currentBlock) {
    currentBlock.endLine = rawLines.length;
    codeBlocks.push(currentBlock);
  }

  return { lines, codeBlocks };
}

export function parseGitHubOriginUrl(url) {
  const s = String(url ?? "").trim();
  const m = /^(?:https?:\/\/(?:[^/@]+@)?[A-Za-z0-9.-]+\/|ssh:\/\/[^/@]+@[A-Za-z0-9.-]+(?::\d+)?\/|[^/@:]+@[A-Za-z0-9.-]+:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(s);
  if (!m) return null;
  return { owner: m[1].toLowerCase(), repo: m[2].toLowerCase(), slug: (m[1] + "/" + m[2]).toLowerCase() };
}

export function detectGitOriginRepo(repoRoot) {
  if (!repoRoot || !existsSync(repoRoot)) return null;
  // Prefer --local config so host-wide git insteadOf rewrites do not mask a repo's configured origin.
  const local = spawnSync("git", ["-C", repoRoot, "config", "--local", "--get", "remote.origin.url"], {
    encoding: "utf8",
    timeout: 3000,
  });
  if (local.status === 0 && local.stdout && local.stdout.trim()) {
    const parsed = parseGitHubOriginUrl(local.stdout);
    if (parsed) return parsed;
  }
  const res = spawnSync("git", ["-C", repoRoot, "remote", "get-url", "origin"], {
    encoding: "utf8",
    timeout: 3000,
  });
  if (res.status !== 0 || !res.stdout) return null;
  return parseGitHubOriginUrl(res.stdout);
}

function readMarkdownDest(text, openParenIndex) {
  let i = openParenIndex + 1;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (i >= text.length) return null;

  let dest = "";
  if (text[i] === "<") {
    i++;
    while (i < text.length && text[i] !== ">" && text[i] !== "\n") {
      if (text[i] === "\\" && i + 1 < text.length) {
        dest += text[i + 1];
        i += 2;
      } else {
        dest += text[i++];
      }
    }
    if (text[i] !== ">") return null;
    i++;
  } else {
    let depth = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < text.length) {
        dest += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === "(") {
        depth++;
        dest += ch;
        i++;
        continue;
      }
      if (ch === ")") {
        if (depth === 0) break;
        depth--;
        dest += ch;
        i++;
        continue;
      }
      if (/\s/.test(ch)) break;
      dest += ch;
      i++;
    }
  }

  while (i < text.length && /\s/.test(text[i])) i++;
  if (i < text.length && (text[i] === '"' || text[i] === "'" || text[i] === "(")) {
    const closeChar = text[i] === "(" ? ")" : text[i];
    i++;
    while (i < text.length && text[i] !== closeChar) {
      if (text[i] === "\\" && i + 1 < text.length) i += 2;
      else i++;
    }
    if (text[i] !== closeChar) return null;
    i++;
    while (i < text.length && /\s/.test(text[i])) i++;
  }
  if (text[i] !== ")" || !dest) return null;
  return { dest, end: i + 1 };
}

function scanMarkdownInlineTargets(text, wantImage) {
  const targets = [];
  let rebuilt = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\\" && i + 1 < text.length) {
      rebuilt += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    const isImgStart = text[i] === "!" && text[i + 1] === "[";
    const isLinkStart = text[i] === "[";
    if ((wantImage && isImgStart) || (!wantImage && isLinkStart)) {
      let j = i + (wantImage ? 2 : 1);
      let bracketDepth = 1;
      while (j < text.length && bracketDepth > 0) {
        if (text[j] === "\\" && j + 1 < text.length) {
          j += 2;
          continue;
        }
        if (text[j] === "[") bracketDepth++;
        else if (text[j] === "]") bracketDepth--;
        j++;
      }
      if (bracketDepth === 0 && text[j] === "(") {
        const parsed = readMarkdownDest(text, j);
        if (parsed) {
          targets.push(parsed.dest);
          rebuilt += wantImage ? "IMG" : text.slice(i, parsed.end);
          i = parsed.end;
          continue;
        }
      }
    }
    rebuilt += text[i++];
  }
  return { targets, rebuilt };
}

function extractRelativeTargets(noCodeLine) {
  const targets = [];

  // 1. Markdown images ![alt](dest) — replace matched image spans so outer badge links [![alt](img)](dest) parse cleanly.
  const imgPass = scanMarkdownInlineTargets(noCodeLine, true);
  targets.push(...imgPass.targets);

  // 2. Markdown inline links [text](dest)
  const linkPass = scanMarkdownInlineTargets(imgPass.rebuilt, false);
  targets.push(...linkPass.targets);

  // 3. Markdown reference link definitions [ref]: dest
  const ref = /^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/.exec(noCodeLine);
  if (ref) targets.push(ref[1]);

  // 4. HTML img/media src and anchor href
  for (const m of noCodeLine.matchAll(/<(?:img|source|video|audio)\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
    targets.push(m[1] || m[2]);
  }
  for (const m of noCodeLine.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
    targets.push(m[1] || m[2]);
  }

  return targets;
}

function extractBadgeGithubRepos(noCodeLine, origin) {
  const found = [];
  const patterns = [
    { re: /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:actions\/workflows|workflows)\/[^\s)"']*badge\.svg/gi, kind: "workflow badge", forkOnly: false },
    { re: /https?:\/\/img\.shields\.io\/github\/(?:actions\/workflow\/status|v\/(?:release|tag)|workflow\/status|license|stars|forks|issues|last-commit|contributors|downloads|package-json\/v|release-date|tag)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/gi, kind: "shields.io badge", forkOnly: false },
    { re: /https?:\/\/codecov\.io\/gh\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/gi, kind: "codecov badge", forkOnly: false },
    { re: /https?:\/\/coveralls\.io\/repos\/github\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/gi, kind: "coveralls badge", forkOnly: false },
    { re: /https?:\/\/badge\.fury\.io\/gh\/([A-Za-z0-9_.-]+)%2F([A-Za-z0-9_.-]+)/gi, kind: "badge.fury badge", forkOnly: false },
    { re: /\[!\[[^\]]*\]\([^)]+\)\]\(\s*https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/[^\s)"']*)?\s*\)/gi, kind: "badge link", forkOnly: true },
  ];
  for (const { re, kind, forkOnly } of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(noCodeLine))) {
      const owner = m[1].toLowerCase();
      const repo = m[2].replace(/\.git$/i, "").toLowerCase();
      if (forkOnly && origin && repo !== origin.repo) continue;
      found.push({
        owner,
        repo,
        slug: owner + "/" + repo,
        kind,
      });
    }
  }
  return found;
}

function isBadgeOrHtmlOnlyLine(noCodeLine) {
  const stripped = noCodeLine
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/<\/?[A-Za-z][^>]*>/g, "")
    .trim();
  return stripped.length === 0;
}

function countWords(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

function findOpeningParagraph(parsedLines) {
  let startLine = 0;
  const parts = [];
  for (const row of parsedLines) {
    if (row.inFrontmatter) continue;
    if (row.inCode) {
      if (parts.length > 0) break;
      continue;
    }
    const trimmed = row.noInlineCode.trim();
    if (!trimmed) {
      if (parts.length > 0) break;
      continue;
    }
    // Skip headings, horizontal rules, HTML-only / badge-only lines, reference definitions, tables before first paragraph
    if (/^#{1,6}\s/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed) || /^\[[^\]]+\]:\s*\S/.test(trimmed)) {
      if (parts.length > 0) break;
      continue;
    }
    if (isBadgeOrHtmlOnlyLine(trimmed)) {
      if (parts.length > 0) break;
      continue;
    }
    if (/^\|/.test(trimmed)) {
      if (parts.length > 0) break;
      continue;
    }
    if (/^(?:[-*+]|\d+[.)])\s+/.test(trimmed)) {
      if (parts.length > 0) break;
      continue;
    }
    const p = row.prose.trim();
    if (!p) continue;
    if (startLine === 0) startLine = row.line;
    parts.push(p);
  }
  const text = parts.join(" ").replace(/\s+/g, " ").trim();
  return { line: startLine, text, words: countWords(text) };
}

export function lintReadme(text, options = {}) {
  const readmePath = options.readmePath ? resolve(options.readmePath) : null;
  const repoRoot = options.repoRoot
    ? resolve(options.repoRoot)
    : readmePath
      ? dirname(readmePath)
      : null;
  const maxWords = options.maxWords ?? DEFAULT_MAX_WORDS;
  const maxOpenerWords = options.maxOpenerWords ?? DEFAULT_MAX_OPENER_WORDS;
  const maxEmDashes = options.maxEmDashes ?? DEFAULT_MAX_EM_DASHES;
  const origin = options.origin
    ? parseGitHubOriginUrl("https://github.com/" + options.origin)
    : repoRoot
      ? detectGitOriginRepo(repoRoot)
      : null;

  const { lines, codeBlocks } = stripCodeKeepLines(text);
  const errors = [];
  const warnings = [];

  const addError = (rule, line, message) => errors.push({ severity: "error", rule, line, message });
  const addWarn = (rule, line, message) => warnings.push({ severity: "warning", rule, line, message });

  // --- Stage 1 Hard Fails (exit 1) ---

  // 1. Secret & private-path leak scan across EVERY line (including code blocks).
  for (const row of lines) {
    for (const rule of SECRET_RULES) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(row.raw))) {
        if (!rule.ok(m[0])) {
          addError("secret-leak", row.line, "line contains " + rule.label + "; remove secrets and use placeholders or environment variables");
          break;
        }
      }
    }
    const withoutUrls = row.raw.replace(/https?:\/\/\S+/gi, " ");
    for (const rule of PRIVATE_FS_PATH_RULES) {
      rule.re.lastIndex = 0;
      if (rule.re.test(withoutUrls)) {
        addError("private-path-leak", row.line, "line contains " + rule.label + "; use repo-relative or ~/... placeholder paths");
      }
    }
    for (const rule of PRIVATE_RAW_RULES) {
      rule.re.lastIndex = 0;
      if (rule.re.test(row.raw)) {
        addError("private-path-leak", row.line, "line contains " + rule.label + "; remove internal host or workspace paths");
      }
    }
  }

  // 2. Broken relative local file/doc/image links (outside fenced code and inline code).
  if (repoRoot) {
    const readmeDir = readmePath ? dirname(readmePath) : repoRoot;
    for (const row of lines) {
      if (row.inFrontmatter || row.inCode) continue;
      for (const target of extractRelativeTargets(row.noInlineCode)) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#") || target.startsWith("//")) continue;
        let p = target.split("#")[0].split("?")[0];
        if (!p) continue;
        try { p = decodeURI(p); } catch {}
        const resolvedTarget = p.startsWith("/") ? resolve(repoRoot, p.slice(1)) : resolve(readmeDir, p);
        const relFromRoot = relative(repoRoot, resolvedTarget);
        if (relFromRoot === ".." || relFromRoot.startsWith(".." + sep) || isAbsolute(relFromRoot)) {
          addError("broken-relative-link", row.line, "relative link leaves repository root: " + target);
          continue;
        }
        if (!existsSync(resolvedTarget)) {
          addError("broken-relative-link", row.line, "relative link target does not exist: " + target);
        }
      }
    }
  }

  // 3. Stale upstream-fork badge or clone URL mismatch against git origin.
  if (origin) {
    const seenStale = new Set();
    for (const row of lines) {
      if (!row.inFrontmatter && !row.inCode) {
        for (const badge of extractBadgeGithubRepos(row.noInlineCode, origin)) {
          if (badge.slug !== origin.slug) {
            const key = row.line + ":" + badge.slug + ":" + badge.kind;
            if (!seenStale.has(key)) {
              seenStale.add(key);
              addError(
                "stale-fork-badge",
                row.line,
                badge.kind + " targets " + badge.slug + " but repository origin is " + origin.slug
              );
            }
          }
        }
      }
      // Clone commands live inside code blocks as well as prose.
      const cloneRe = /\bgit\s+clone\b[^\n]*?(?:https?:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?=[\s"'`]|$)/gi;
      let cm;
      while ((cm = cloneRe.exec(row.raw))) {
        const owner = cm[1].toLowerCase();
        const repo = cm[2].toLowerCase();
        if (repo === origin.repo && owner !== origin.owner) {
          const slug = owner + "/" + repo;
          const key = row.line + ":clone:" + slug;
          if (!seenStale.has(key)) {
            seenStale.add(key);
            addError(
              "stale-fork-badge",
              row.line,
              "git clone targets " + slug + " but repository origin is " + origin.slug
            );
          }
        }
      }
    }
  }

  // --- Stage 1 Warnings (exit 0 unless --strict) ---

  // 4. Prose-only anti-AI-slop, slogan spam, throat-clearing, diary/TOC meta-narration, and em-dash overuse.
  const proseEmDashLines = [];
  let paragraphEmDashes = 0;
  let paragraphStartLine = 0;
  let flaggedParagraphEmDash = false;
  const flushParagraphEmDash = () => {
    if (paragraphEmDashes >= 3 && !flaggedParagraphEmDash) {
      addWarn("em-dash-overuse", paragraphStartLine, paragraphEmDashes + " em-dashes in one paragraph; split into shorter sentences or commas");
      flaggedParagraphEmDash = true;
    }
    paragraphEmDashes = 0;
    paragraphStartLine = 0;
    flaggedParagraphEmDash = false;
  };

  for (const row of lines) {
    if (row.inFrontmatter || row.inCode) {
      flushParagraphEmDash();
      continue;
    }
    const prose = row.prose;
    if (!prose.trim()) {
      flushParagraphEmDash();
      continue;
    }

    const lower = prose.toLowerCase();

    for (const [word, fix] of Object.entries(BANNED_SLOP_WORDS)) {
      if (new RegExp("\\b" + escapeRe(word) + "\\b", "i").test(lower)) {
        addWarn("ai-slop-word", row.line, 'banned filler word "' + word + '": ' + fix);
      }
    }

    for (const slogan of ADJECTIVE_SLOGANS) {
      if (new RegExp("\\b" + escapeRe(slogan).replace(/\s+/g, "\\s+") + "\\b", "i").test(lower)) {
        addWarn("adjective-slogan-spam", row.line, 'hype adjective/slogan "' + slogan + '": replace with concrete numbers, commands, or capabilities');
      }
    }

    for (const phrase of THROAT_CLEARING_PHRASES) {
      if (new RegExp("\\b" + escapeRe(phrase).replace(/\s+/g, "\\s+") + "\\b", "i").test(lower)) {
        addWarn("throat-clearing", row.line, 'throat-clearing phrase "' + phrase + '": cut filler and state the fact directly');
      }
    }

    for (const d of DIARY_PATTERNS) {
      if (d.re.test(prose)) {
        addWarn("diary-meta-narration", row.line, d.label + ": write declaratively about what the software does");
      }
    }

    // Count em-dashes in prose (skip markdown table empty-cell em-dash like "| — |")
    const noTableDash = prose.replace(/\|\s*—\s*(?=\|)/g, "| ");
    const emMatches = noTableDash.match(/—/g);
    if (emMatches) {
      for (let k = 0; k < emMatches.length; k++) proseEmDashLines.push(row.line);
      if (paragraphStartLine === 0) paragraphStartLine = row.line;
      paragraphEmDashes += emMatches.length;
    }
  }
  flushParagraphEmDash();

  if (proseEmDashLines.length > maxEmDashes) {
    addWarn(
      "em-dash-overuse",
      proseEmDashLines[0],
      proseEmDashLines.length + " prose em-dashes exceed limit (" + maxEmDashes + "); replace with periods, colons, or parentheses"
    );
  }

  // 5. Structure checks: Quickstart/Install heading and worked example.
  const headings = lines
    .filter((r) => !r.inFrontmatter && !r.inCode && /^#{1,3}\s+/.test(r.noInlineCode.trim()))
    .map((r) => ({ line: r.line, text: r.noInlineCode.trim().replace(/^#{1,3}\s+/, "") }));

  const hasQuickstart = headings.some((h) => QUICKSTART_HEADING_RE.test(h.text));
  if (!hasQuickstart) {
    addWarn("missing-quickstart", 1, "missing Quickstart / Install / Usage heading");
  }

  const nonEmptyCodeBlocks = codeBlocks.filter((b) => b.contentLines.some((l) => l.trim().length > 0));
  if (nonEmptyCodeBlocks.length === 0) {
    addWarn("missing-example", 1, "missing fenced code block / worked example");
  } else if (nonEmptyCodeBlocks.length === 1) {
    const hasCueHeading = headings.some((h) => EXAMPLE_CUE_RE.test(h.text));
    const body = nonEmptyCodeBlocks[0].contentLines.join("\n");
    const hasOutputCue = /(?:->|=>|^#\s|\$\s|output:)/im.test(body);
    if (!hasCueHeading && !hasOutputCue) {
      addWarn("missing-example", nonEmptyCodeBlocks[0].startLine, "add a concrete worked input -> output example beyond a single setup command");
    }
  }

  // 6. Opening paragraph density (>80 words) and rhetorical-question opener.
  const opener = findOpeningParagraph(lines);
  if (opener.words > maxOpenerWords) {
    addWarn(
      "dense-opener",
      opener.line || 1,
      "opening prose paragraph is " + opener.words + " words (limit " + maxOpenerWords + "); tighten to 1-2 declarative sentences"
    );
  }
  if (opener.text) {
    const firstSentence = opener.text.split(/(?<=[.!?])\s+/)[0] || opener.text;
    if (firstSentence.trim().endsWith("?")) {
      addWarn(
        "rhetorical-question-opener",
        opener.line || 1,
        "opening sentence is a rhetorical question; lead with a direct declarative statement"
      );
    }
  }

  // 7. Word-count budget (matching wc -w).
  const totalWords = countWords(text);
  if (totalWords > maxWords) {
    addWarn(
      "word-count-budget",
      1,
      "README is " + totalWords + " words (budget " + maxWords + "); move long reference tables, handbooks, or changelogs to docs/"
    );
  }

  errors.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  warnings.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));

  const strict = Boolean(options.strict);
  const ok = errors.length === 0 && (!strict || warnings.length === 0);

  return {
    file: options.displayFile ?? options.readmePath ?? "<memory>",
    repoRoot: repoRoot ?? null,
    origin: origin ? origin.slug : null,
    ok,
    strict,
    metrics: {
      lines: (() => { const t = String(text ?? "").replace(/\r\n?/g, "\n"); if (!t) return 0; const body = t.endsWith("\n") ? t.slice(0, -1) : t; return body ? body.split("\n").length : 0; })(),
      words: totalWords,
      maxWords,
      openerWords: opener.words,
      proseEmDashes: proseEmDashLines.length,
      codeBlocks: nonEmptyCodeBlocks.length,
    },
    errors,
    warnings,
    summary: {
      errors: errors.length,
      warnings: warnings.length,
    },
  };
}

export function parseCliArgs(argv) {
  const USAGE = "usage: readme-lint.mjs <path-to-README.md> [--repo-root <dir>] [--origin <owner/repo>] [--max-words <N>] [--json] [--strict]";
  const opts = {
    file: null,
    repoRoot: null,
    origin: null,
    maxWords: DEFAULT_MAX_WORDS,
    json: false,
    strict: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") return { help: true, usage: USAGE };
    if (a === "--json") { opts.json = true; continue; }
    if (a === "--strict") { opts.strict = true; continue; }
    if (a === "--repo-root" || a.startsWith("--repo-root=")) {
      const val = a.includes("=") ? a.slice("--repo-root=".length) : argv[++i];
      if (!val || val.startsWith("--")) return { error: "--repo-root requires a directory path\n" + USAGE };
      opts.repoRoot = val;
      continue;
    }
    if (a === "--origin" || a.startsWith("--origin=")) {
      const val = a.includes("=") ? a.slice("--origin=".length) : argv[++i];
      if (!val || !ORIGIN_SLUG_RE.test(val)) return { error: "--origin requires owner/repo\n" + USAGE };
      opts.origin = val;
      continue;
    }
    if (a === "--max-words" || a.startsWith("--max-words=")) {
      const raw = a.includes("=") ? a.slice("--max-words=".length) : argv[++i];
      if (!raw || raw.startsWith("--") || !/^\d+$/.test(raw)) return { error: "--max-words requires a positive integer\n" + USAGE };
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || n < 50) return { error: "--max-words must be an integer >= 50\n" + USAGE };
      opts.maxWords = n;
      continue;
    }
    if (a.startsWith("-")) return { error: "unknown option: " + a + "\n" + USAGE };
    if (!opts.file) { opts.file = a; continue; }
    return { error: "unexpected argument: " + a + "\n" + USAGE };
  }

  if (!opts.file) return { error: USAGE };
  return { opts };
}

function main(argv) {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    console.log(parsed.usage);
    return 0;
  }
  if (parsed.error) {
    console.error(parsed.error);
    return 2;
  }

  const { file, repoRoot, origin, maxWords, json, strict } = parsed.opts;
  const resolvedFile = resolve(file);
  if (!existsSync(resolvedFile) || !statSync(resolvedFile).isFile()) {
    console.error("cannot read README file: " + file);
    return 2;
  }
  const resolvedRoot = repoRoot ? resolve(repoRoot) : dirname(resolvedFile);
  if (!existsSync(resolvedRoot) || !statSync(resolvedRoot).isDirectory()) {
    console.error("cannot read --repo-root directory: " + (repoRoot || resolvedRoot));
    return 2;
  }

  let text;
  try {
    text = readFileSync(resolvedFile, "utf8");
  } catch (e) {
    console.error("cannot read " + file + ": " + (e?.code || e?.message || String(e)));
    return 2;
  }

  const report = lintReadme(text, {
    displayFile: file,
    readmePath: resolvedFile,
    repoRoot: resolvedRoot,
    origin,
    maxWords,
    strict,
  });

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const verdict = report.ok ? "PASS" : "FAIL";
    console.log(
      verdict +
        " " +
        report.file +
        " (" +
        report.metrics.lines +
        " lines, " +
        report.metrics.words +
        " words; " +
        report.summary.errors +
        " error(s), " +
        report.summary.warnings +
        " warning(s))"
    );
    for (const f of report.errors) {
      console.log("  ERROR " + report.file + ":" + f.line + "  [" + f.rule + "]  " + f.message);
    }
    for (const f of report.warnings) {
      console.log("  WARN  " + report.file + ":" + f.line + "  [" + f.rule + "]  " + f.message);
    }
  }

  return report.ok ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
