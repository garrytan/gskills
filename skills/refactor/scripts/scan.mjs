#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CODE = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts", ".py", ".rb", ".go", ".rs", ".java", ".kt", ".swift", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".php", ".scala", ".sh"]);
const SKIP = new Set(["node_modules", ".git", "dist", "build", "out", "vendor", "coverage", ".next", "target", "__pycache__", ".venv", "venv"]);
const BRACE_FN = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/,
  /^\s*(?:public|private|protected|static|async|override|\s)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/,
  /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/,
];
const NOT_FN = new Set(["if", "for", "while", "switch", "catch", "return", "function", "else", "do", "try"]);

export function listFiles(root) {
  try {
    return execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter((f) => f && CODE.has(extname(f)) && !f.split("/").some((p) => SKIP.has(p)));
  } catch {
    const out = [];
    const walk = (dir) => { for (const e of readdirSync(dir, { withFileTypes: true })) { if (SKIP.has(e.name) || e.name.startsWith(".")) continue; const p = join(dir, e.name); if (e.isDirectory()) walk(p); else if (CODE.has(extname(e.name))) out.push(relative(root, p)); } };
    walk(root);
    return out;
  }
}

function braceEnd(lines, start) {
  let depth = 0, opened = false;
  for (let i = start; i < lines.length; i++) {
    const l = lines[i].replace(/(["'`])(?:\\.|(?!\1).)*\1/g, "").replace(/\/\/.*$/, "");
    for (const ch of l) { if (ch === "{") { depth++; opened = true; } else if (ch === "}") depth--; }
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
      let end = i;
      for (let j = i + 1; j < lines.length; j++) { if (!lines[j].trim()) continue; if (lines[j].match(/^\s*/)[0].length <= m[1].length) break; end = j; }
      found.push({ name: m[2], line: i + 1, lines: end - i + 1 });
    });
    return found;
  }
  lines.forEach((l, i) => {
    for (const re of BRACE_FN) {
      const m = l.match(re);
      if (!m || NOT_FN.has(m[1])) continue;
      const end = braceEnd(lines, i);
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
      seen.get(key).push({ file: f.path, start: rows[i].n, end: rows[i + window - 1].n });
    }
  }
  const pairs = new Map();
  for (const hits of seen.values()) {
    if (hits.length < 2) continue;
    const a = hits[0];
    for (const b of hits.slice(1)) {
      if (a.file === b.file && b.start <= a.end) continue;
      const id = a.file + "|" + b.file + "|" + (b.start - a.start);
      const p = pairs.get(id);
      if (p && a.start <= p.a.end + 1) { p.a.end = Math.max(p.a.end, a.end); p.b.end = Math.max(p.b.end, b.end); }
      else if (!p) pairs.set(id, { a: { ...a }, b: { ...b } });
    }
  }
  return [...pairs.values()].map(({ a, b }) => ({ lines: a.end - a.start + 1, first: a.file + ":" + a.start + "-" + a.end, second: b.file + ":" + b.start + "-" + b.end })).sort((x, y) => y.lines - x.lines);
}

export function scan(root, { top = 10, window = 6 } = {}) {
  const dir = resolve(root);
  const files = listFiles(dir).map((p) => ({ path: p, abs: join(dir, p) })).filter((f) => { try { return statSync(f.abs).size < 2_000_000; } catch { return false; } }).map((f) => ({ ...f, text: readFileSync(f.abs, "utf8") }));
  const largest = files.map((f) => ({ file: f.path, lines: f.text.split("\n").length })).sort((a, b) => b.lines - a.lines).slice(0, top);
  const longest = files.flatMap((f) => functions(f.text, extname(f.path)).map((fn) => ({ ...fn, file: f.path }))).sort((a, b) => b.lines - a.lines).slice(0, top).map((fn) => ({ function: fn.name, at: fn.file + ":" + fn.line, lines: fn.lines }));
  return { files_scanned: files.length, largest_files: largest, longest_functions: longest, duplicate_blocks: duplicates(files, { window }).slice(0, top) };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const o = { top: 10, window: 6 };
  let root = ".";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--top") o.top = Number(argv[++i]);
    else if (argv[i] === "--min-lines") o.window = Number(argv[++i]);
    else if (argv[i].startsWith("--")) { console.error("usage: scan.mjs [folder] [--top 10] [--min-lines 6]"); process.exit(2); }
    else root = argv[i];
  }
  if (!(o.top >= 1 && o.window >= 3)) { console.error("--top must be at least 1 and --min-lines at least 3"); process.exit(2); }
  process.stdout.write(JSON.stringify(scan(root, o), null, 2) + "\n");
}
