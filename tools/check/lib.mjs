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

export function finding(rule, path, line, message, extra = null) {
  return extra ? { rule, path, line, message, ...extra } : { rule, path, line, message };
}

export function warning(rule, code, path, line, message, extra = null) {
  return { rule, code, path, line, message, severity: "warning", ...(extra ?? {}) };
}

export function format(f) {
  const tag = f.code ? f.rule + "/" + f.code : f.rule;
  return (f.line ? f.path + ":" + f.line : f.path) + "  " + tag + "  " + f.message;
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
