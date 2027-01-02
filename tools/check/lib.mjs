import { readFileSync, readdirSync, existsSync, lstatSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { extractFrontmatter, yamlFields } from "../../lib/core/yaml.js";

export { extractFrontmatter, yamlFields };

export const SKIP_DIRS = new Set([".git", "node_modules"]);

export function listFiles(root) {
  if (existsSync(join(root, ".git"))) {
    try {
      const out = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      return out.split("\0").filter(Boolean).filter((f) => { try { return lstatSync(join(root, f)).isFile(); } catch { return false; } }).sort();
    } catch {}
  }
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(relative(root, p).split(sep).join("/"));
    }
  };
  walk(root);
  return out.sort();
}

export function readText(root, rel) {
  const buf = readFileSync(join(root, rel));
  if (buf.length > 2 * 1024 * 1024 || buf.includes(0)) return null;
  return buf.toString("utf8");
}

const DISTINCT = new WeakMap();
// The archived bench results repeat the same lines over and over: 700 MB of
// text hold 40 MB of different lines. So each line gets a number, the same in
// every file that holds it, and blocks has each line once, where it first came.
function distinctLines(ctx) {
  if (DISTINCT.has(ctx)) return DISTINCT.get(ctx);
  const numbers = new Map(), files = new Map(), blocks = [];
  for (const rel of ctx.files) {
    const text = ctx.text(rel);
    if (text == null) continue;
    const first = numbers.size, lines = [];
    files.set(rel, Uint32Array.from(text.split("\n"), (line) => {
      let n = numbers.get(line);
      if (n === undefined) { numbers.set(line, n = numbers.size); lines.push(line); }
      return n;
    }));
    if (lines.length) blocks.push({ first, lines });
  }
  const all = { files, blocks };
  DISTINCT.set(ctx, all);
  return all;
}

/**
 * Every line of every text file for which judge(line, possible) says something,
 * as [file, line number, what it said], in file order. A line is judged once,
 * however many files repeat it. possible(text), when given, reads a block of
 * lines in one go and returns null when none of them can match.
 */
export function judgeLines(ctx, judge, { possible = () => true, skip = () => false } = {}) {
  const { files, blocks } = distinctLines(ctx);
  const said = new Map();
  for (const { first, lines } of blocks) {
    const may = possible(lines.join("\n"));
    if (may === null) continue;
    lines.forEach((line, i) => {
      const r = judge(line.endsWith("\r") ? line.slice(0, -1) : line, may);
      if (r) said.set(first + i, r);
    });
  }
  const out = [];
  if (said.size) for (const [rel, numbers] of files) {
    if (!skip(rel)) numbers.forEach((n, i) => { if (said.has(n)) out.push([rel, i + 1, said.get(n)]); });
  }
  return out;
}

export function finding(rule, path, line, message) {
  return { rule, path, line, message };
}

export function advise(ctx, f) {
  ctx.warnings.push({ ...f, advisory: true });
}

export function format(f) {
  return (f.line ? f.path + ":" + f.line : f.path) + "  " + f.rule + "  " + f.message;
}

export function lineOf(text, index) {
  let n = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

// Bounded YAML frontmatter reader backed by @gskills/core's bounded YAML parser
// (64 KiB cap, depth <= 8, aliases rejected). Supports scalars, block scalars,
// lists, and nested mappings such as credentials[].
export function parseFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (!/^---[ \t]*$/.test(lines[0] || "")) return { error: "the file does not start with a --- line", line: 1 };
  let end = -1;
  for (let i = 1; i < lines.length; i++) if (/^---[ \t]*$/.test(lines[i])) { end = i; break; }
  if (end < 0) return { error: "the frontmatter has no closing --- line", line: 1 };

  const lineOfKey = {};
  for (let i = 1; i < end; i++) {
    const m = /^([A-Za-z_][A-Za-z0-9_-]*):/.exec(lines[i]);
    if (m && !(m[1] in lineOfKey)) lineOfKey[m[1]] = i + 1;
  }

  const extracted = extractFrontmatter(text);
  if (extracted.error) {
    const markLine = extracted.error.mark?.line;
    const line = typeof markLine === "number" ? markLine + 2 : 1;
    return { error: extracted.error.reason || extracted.error.message, line };
  }
  if (!extracted.data) return { error: "frontmatter must be a YAML mapping", line: 1 };

  const data = { ...extracted.data };
  if (typeof data.description === "string") data.description = data.description.trim();
  return { data, lineOfKey, endLine: end + 1, body: extracted.body };
}

export function skillDirs(files) {
  const dirs = new Set();
  for (const f of files) { const m = /^skills\/([^/]+)\/SKILL\.md$/.exec(f); if (m) dirs.add(m[1]); }
  return [...dirs].sort();
}
