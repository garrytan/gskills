import { readFileSync, readdirSync, existsSync, lstatSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { execFileSync } from "node:child_process";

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

export function finding(rule, path, line, message) {
  return { rule, path, line, message };
}

export function format(f) {
  return (f.line ? f.path + ":" + f.line : f.path) + "  " + f.rule + "  " + f.message;
}

export function lineOf(text, index) {
  let n = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

// Minimal YAML frontmatter reader for SKILL.md files: scalars, quoted scalars,
// block scalars (| and >) and lists of scalars. Anything else is reported as unsupported.
export function parseFrontmatter(text) {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return { error: "the file does not start with a --- line", line: 1 };
  const lines = text.split(/\r?\n/);
  let end = -1;
  for (let i = 1; i < lines.length; i++) if (lines[i] === "---") { end = i; break; }
  if (end < 0) return { error: "the frontmatter has no closing --- line", line: 1 };
  const data = {}, lineOfKey = {};
  let i = 1;
  const unquote = (v) => {
    v = v.trim();
    if (v.startsWith('"')) { try { return JSON.parse(v); } catch { return { bad: true }; } }
    if (v.startsWith("'")) { if (!v.endsWith("'") || v.length < 2) return { bad: true }; return v.slice(1, -1).replace(/''/g, "'"); }
    return v.replace(/\s+#.*$/, "");
  };
  while (i < end) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith("#")) { i++; continue; }
    const m = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*))?$/.exec(line);
    if (!m) return { error: "line is not a top-level key: value pair", line: i + 1 };
    const key = m[1], rest = (m[2] ?? "").trim();
    lineOfKey[key] = i + 1;
    i++;
    if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
      const body = [];
      while (i < end && (lines[i].startsWith(" ") || !lines[i].trim())) { body.push(lines[i].trim()); i++; }
      data[key] = rest.startsWith("|") ? body.join("\n").trim() : body.join(" ").replace(/\s+/g, " ").trim();
    } else if (rest === "") {
      const items = [];
      while (i < end && /^\s+-\s/.test(lines[i])) { const v = unquote(lines[i].replace(/^\s+-\s/, "")); if (typeof v === "object") return { error: "a list item has broken quoting", line: i + 1 }; items.push(v); i++; }
      while (i < end && lines[i].startsWith(" ") && lines[i].trim()) i++;
      data[key] = items.length ? items : null;
    } else if (rest.startsWith("[")) {
      if (!rest.endsWith("]")) return { error: "an inline list is not closed", line: i };
      data[key] = rest.slice(1, -1).split(",").map((s) => unquote(s)).filter((s) => s !== "");
    } else {
      const v = unquote(rest);
      if (typeof v === "object") return { error: "a value has broken quoting", line: i };
      data[key] = v;
    }
  }
  return { data, lineOfKey, endLine: end + 1 };
}

export function skillDirs(files) {
  const dirs = new Set();
  for (const f of files) { const m = /^skills\/([^/]+)\/SKILL\.md$/.exec(f); if (m) dirs.add(m[1]); }
  return [...dirs].sort();
}
