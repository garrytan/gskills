#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const CODE = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts", ".py", ".rb", ".go", ".rs", ".java", ".kt", ".swift", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".php", ".scala", ".sh"]);
const SKIP = new Set(["node_modules", ".git", "dist", "build", "out", "vendor", "coverage", ".next", "target", "__pycache__", ".venv", "venv"]);
const BRACE_FN = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:public\s+|private\s+|protected\s+|static\s+)*function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[^=]+)?=\s*(?:async\s+)?(?:function\b|(?:<[^>]+>\s*)?\([^)]*\)\s*(?::\s*[^=>{]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
  /^\s*(?:public|private|protected|static|async|override|virtual|inline|extern|final|abstract|synchronized|constexpr|suspend|internal|\s)+[A-Za-z_][\w<>\[\]:,&*?\s]+\s+(?:[A-Za-z_]\w*::)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?:const\s*)?(?:throws\s+[\w,\s]+)?\{\s*$/,
  /^\s*(?:public|private|protected|static|async|override|\s)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/,
  /^\s*(?:public\s+|private\s+|protected\s+|internal\s+|override\s+|suspend\s+)*fun\s+(?:<[^>]+>\s*)?([A-Za-z_]\w*)\s*\(/,
  /^\s*(?:override\s+|private\s+|protected\s+)?def\s+([A-Za-z_]\w*)\s*(?:\[[^\]]+\])?\s*\([^)]*\).*\{\s*$/,
];
const NOT_FN = new Set(["if", "for", "while", "switch", "catch", "return", "function", "else", "do", "try", "class", "struct", "interface", "enum", "namespace"]);

function insideRoot(realRoot, targetPath) {
  try {
    const lst = lstatSync(targetPath);
    if (lst.isSymbolicLink()) return false;
    const rp = realpathSync(targetPath);
    return rp === realRoot || rp.startsWith(realRoot + sep);
  } catch {
    return false;
  }
}

export function listFiles(root, { includeUntracked = false } = {}) {
  const dir = resolve(root);
  if (!existsSync(dir)) throw new Error("folder not found: " + root);
  const st = statSync(dir);
  if (st.isFile()) {
    const base = relative(resolve(dir, ".."), dir);
    return Object.assign(CODE.has(extname(dir)) ? [base] : [], { mode: "single-file", singleFile: true });
  }
  const realRoot = realpathSync(dir);
  const nullDev = process.platform === "win32" ? "NUL" : "/dev/null";
  const gitSafe = ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + nullDev, "-c", "core.sshCommand=false", "-c", "protocol.allow=never"];
  const gitEnv = { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  let inGit = false;
  try {
    const probe = execFileSync("git", [...gitSafe, "rev-parse", "--is-inside-work-tree"], { cwd: dir, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    inGit = probe === "true";
  } catch {
    inGit = false;
  }
  let raw = [];
  let mode = "filesystem-walk";
  if (inGit) {
    const gitArgs = [...gitSafe, ...(includeUntracked ? ["ls-files", "-z", "-co", "--exclude-standard"] : ["ls-files", "-z"])];
    raw = execFileSync("git", gitArgs, { cwd: dir, env: gitEnv, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] })
      .split("\0")
      .filter((f) => f && CODE.has(extname(f)) && !f.split("/").some((p) => SKIP.has(p)));
    mode = includeUntracked ? "git-tracked-and-untracked" : "git-tracked";
  } else {
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (SKIP.has(e.name) || e.name.startsWith(".") || e.isSymbolicLink()) continue;
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (CODE.has(extname(e.name))) raw.push(relative(dir, p));
      }
    };
    walk(dir);
  }
  const files = raw.filter((f) => insideRoot(realRoot, join(dir, f)));
  return Object.assign(files, { mode });
}

function braceEnd(lines, start, ext) {
  let depth = 0, opened = false, inBlockComment = false, inTemplate = false;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    let inSingle = false, inDouble = false;
    for (let k = 0; k < line.length; k++) {
      const ch = line[k], next = line[k + 1];
      if (inBlockComment) { if (ch === "*" && next === "/") { inBlockComment = false; k++; } continue; }
      if (inTemplate) { if (ch === "\\") { k++; continue; } if (ch === "`") inTemplate = false; continue; }
      if (inSingle) { if (ch === "\\") { k++; continue; } if (ch === "'") inSingle = false; continue; }
      if (inDouble) { if (ch === "\\") { k++; continue; } if (ch === '"') inDouble = false; continue; }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") { inBlockComment = true; k++; continue; }
      if (ch === '"') { inDouble = true; continue; }
      if (ch === "`") { inTemplate = true; continue; }
      if (ch === "'") {
        // Avoid treating Rust lifetime annotations ('a, 'static) as single-quoted char literals.
        if (ext === ".rs" && !/^(?:\\.|[^'\\])'/.test(line.slice(k + 1))) continue;
        inSingle = true;
        continue;
      }
      if (ch === "{") { depth++; opened = true; }
      else if (ch === "}") depth--;
    }
    if (opened && depth <= 0) return i;
    if (!opened && i > start + 2) return null;
  }
  return null;
}

export function functions(text, ext) {
  const lines = text.split("\n");
  const found = [];
  if (ext === ".py") {
    lines.forEach((l, i) => {
      const m = l.match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)/);
      if (!m) return;
      let sigEnd = i;
      while (sigEnd < lines.length && !/:\s*(?:#.*)?$/.test(lines[sigEnd])) sigEnd++;
      let end = sigEnd;
      for (let j = sigEnd + 1; j < lines.length; j++) {
        if (!lines[j].trim() || /^\s*#/.test(lines[j])) continue;
        if (lines[j].match(/^\s*/)[0].length <= m[1].length) break;
        end = j;
      }
      found.push({ name: m[2], line: i + 1, lines: end - i + 1 });
    });
    return found;
  }
  if (ext === ".rb") {
    lines.forEach((l, i) => {
      const m = l.match(/^(\s*)def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/);
      if (!m) return;
      const indent = m[1];
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].match(new RegExp("^" + indent + "end\\b"))) { found.push({ name: m[2], line: i + 1, lines: j - i + 1 }); break; }
      }
    });
    return found;
  }
  lines.forEach((l, i) => {
    for (const re of BRACE_FN) {
      const m = l.match(re);
      if (!m || NOT_FN.has(m[1])) continue;
      const end = braceEnd(lines, i, ext);
      if (end !== null) found.push({ name: m[1], line: i + 1, lines: end - i + 1 });
      break;
    }
  });
  return found;
}

const norm = (l) => l.trim().replace(/\s+/g, " ");
const trivial = (l) => l.length < 4 || /^[{}()\[\];,]+$/.test(l) || /^(\/\/|#|\*|\/\*)/.test(l) || /^(import|from|export \{|require\()/.test(l) || /^(else|return;?|break;?|end|pass)$/.test(l);

export function duplicates(files, { window = 6 } = {}) {
  const seen = new Map();
  for (const f of files) {
    const rows = f.text.split("\n").map((l, i) => ({ l: norm(l), n: i + 1 })).filter((r) => !trivial(r.l));
    for (let i = 0; i + window <= rows.length; i++) {
      const key = createHash("sha1").update(rows.slice(i, i + window).map((r) => r.l).join("\n")).digest("hex");
      if (!seen.has(key)) seen.set(key, []);
      seen.get(key).push({ file: f.path, rowStart: i, rowEnd: i + window - 1, start: rows[i].n, end: rows[i + window - 1].n });
    }
  }
  const groups = new Map();
  const MAX_HITS_PER_BUCKET = 20;
  for (const hits of seen.values()) {
    if (hits.length < 2) continue;
    const capped = hits.length > MAX_HITS_PER_BUCKET ? hits.slice(0, MAX_HITS_PER_BUCKET) : hits;
    for (let hi = 0; hi < capped.length; hi++) {
      for (let hj = hi + 1; hj < capped.length; hj++) {
        const a = capped[hi], b = capped[hj];
        if (a.file === b.file && b.start <= a.end) continue;
        const id = a.file + "|" + b.file + "|" + (b.rowStart - a.rowStart);
        let list = groups.get(id);
        if (!list) { list = []; groups.set(id, list); }
        const prev = list[list.length - 1];
        if (prev && a.rowStart <= prev.a.rowEnd + 1) {
          prev.a.rowEnd = Math.max(prev.a.rowEnd, a.rowEnd);
          prev.b.rowEnd = Math.max(prev.b.rowEnd, b.rowEnd);
          prev.a.end = Math.max(prev.a.end, a.end);
          prev.b.end = Math.max(prev.b.end, b.end);
        } else {
          list.push({ a: { ...a }, b: { ...b } });
        }
      }
    }
  }
  const out = [];
  for (const list of groups.values()) {
    for (const { a, b } of list) {
      out.push({ lines: a.end - a.start + 1, first: a.file + ":" + a.start + "-" + a.end, second: b.file + ":" + b.start + "-" + b.end });
    }
  }
  return out.sort((x, y) => y.lines - x.lines);
}

export function scan(root, { top = 10, window = 6, includeUntracked = false } = {}) {
  const dir = resolve(root);
  if (!existsSync(dir)) throw new Error("folder not found: " + root);
  const listed = listFiles(dir, { includeUntracked });
  const files = listed.map((p) => ({ path: p, abs: listed.singleFile ? dir : join(dir, p) })).filter((f) => { try { return statSync(f.abs).size < 2_000_000; } catch { return false; } }).map((f) => ({ ...f, text: readFileSync(f.abs, "utf8") }));
  const largest = files.map((f) => ({ file: f.path, lines: f.text.split("\n").length })).sort((a, b) => b.lines - a.lines).slice(0, top);
  const longest = files.flatMap((f) => functions(f.text, extname(f.path)).map((fn) => ({ ...fn, file: f.path }))).sort((a, b) => b.lines - a.lines).slice(0, top).map((fn) => ({ function: fn.name, at: fn.file + ":" + fn.line, lines: fn.lines }));
  return { enumeration_mode: listed.mode, files_scanned: files.length, largest_files: largest, longest_functions: longest, duplicate_blocks: duplicates(files, { window }).slice(0, top) };
}

const USAGE = "usage: scan.mjs [folder] [--top 10] [--min-lines 6] [--include-untracked]";

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) { console.log(USAGE); process.exit(0); }
  const o = { top: 10, window: 6, includeUntracked: false };
  let root = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--top") o.top = Number(argv[++i]);
    else if (argv[i] === "--min-lines") o.window = Number(argv[++i]);
    else if (argv[i] === "--include-untracked") o.includeUntracked = true;
    else if (argv[i].startsWith("-")) { console.error(USAGE); process.exit(2); }
    else if (root !== null) { console.error("unexpected extra argument: " + argv[i] + "\n" + USAGE); process.exit(2); }
    else root = argv[i];
  }
  if (root === null) root = ".";
  if (!(Number.isInteger(o.top) && o.top >= 1 && Number.isInteger(o.window) && o.window >= 3)) { console.error("--top must be an integer >= 1 and --min-lines an integer >= 3"); process.exit(2); }
  try {
    process.stdout.write(JSON.stringify(scan(root, o), null, 2) + "\n");
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
}
