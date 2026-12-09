import { existsSync, statSync } from "node:fs";
import { join, dirname, normalize, relative, isAbsolute, sep } from "node:path";
import { finding, lineOf } from "../lib.mjs";

export const id = "helper-closure";
export const description = "every file a skill or helper references (imports, file reads, commands it runs, shell source lines, config/ paths and paths named in SKILL.md) exists in the tree";

const CODE = /\.(mjs|cjs|js|ts|mts|cts)$/;
const SHELL = /\.(sh|bash)$/;
const PY = /\.py$/;
const EXT = "(?:mjs|cjs|js|ts|mts|cts|sh|bash|py|json|jsonl|yaml|yml|md|txt|tsv|csv|toml)";
const PATHISH = new RegExp("(?<![\\w@~$/.-])((?:\\.{1,2}/|(?:scripts|lib|config|bin|references|assets|templates)/)[\\w./-]+\\." + EXT + ")(?![\\w/-])", "g");

function isEntry(rel) {
  return rel.startsWith("skills/") || rel.startsWith("lib/") || rel.startsWith("config/");
}

function rx(src) { return new RegExp(src, "g"); }
const STR = "([\"'\x60])([^\"'\x60$]+?)\\1";
const PATTERNS_CODE = [
  { kind: "import", re: rx("\\b(?:import|export)\\s[^;]*?\\sfrom\\s*" + STR) },
  { kind: "import", re: rx("\\bimport\\s*" + STR) },
  { kind: "import", re: rx("\\bimport\\(\\s*" + STR + "\\s*\\)") },
  { kind: "import", re: rx("\\brequire\\(\\s*" + STR + "\\s*\\)") },
  { kind: "url", re: rx("\\bnew URL\\(\\s*" + STR + "\\s*,\\s*import\\.meta\\.url") },
  { kind: "file", re: rx("\\b(?:readFileSync|readFile|createReadStream|existsSync|statSync|readdirSync|openSync|Bun\\.file)\\(\\s*" + STR) },
  { kind: "join", re: rx("\\b(?:join|resolve)\\(\\s*(?:__dirname|import\\.meta\\.dirname|HERE|DIR|ROOT|ROOT_DIR|SKILL_DIR)\\s*,((?:\\s*" + "[\"'\x60][^\"'\x60$]*[\"'\x60]" + "\\s*,?)+)\\)") },
];

function resolveCandidates(root, fromRel, p, skillDir) {
  const out = [];
  const base = dirname(fromRel);
  out.push(normalize(join(base, p)));
  if (!p.startsWith(".")) { out.push(normalize(p)); if (skillDir) out.push(normalize(join(skillDir, p))); }
  return out.map((c) => c.split(sep).join("/"));
}

function exists(root, rel, tryExt) {
  const abs = join(root, rel);
  if (existsSync(abs) && statSync(abs).isFile()) return rel;
  if (tryExt) {
    for (const e of [".mjs", ".js", ".ts", ".cjs", ".json"]) if (existsSync(abs + e)) return rel + e;
    for (const e of ["index.mjs", "index.js", "index.ts"]) if (existsSync(join(abs, e))) return rel + "/" + e;
  }
  if (existsSync(abs) && statSync(abs).isDirectory() && !tryExt) return rel;
  return null;
}

export function references(rel, text) {
  const refs = [];
  const add = (p, index, kind) => refs.push({ path: p, line: lineOf(text, index), kind });
  if (CODE.test(rel)) {
    for (const { kind, re } of PATTERNS_CODE) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text))) {
        if (kind === "join") {
          const parts = [...m[1].matchAll(/["'\x60]([^"'\x60$]*)["'\x60]/g)].map((x) => x[1]);
          add("./" + parts.join("/"), m.index, kind);
        } else add(m[2], m.index, kind);
      }
    }
  }
  if (SHELL.test(rel)) {
    for (const m of text.matchAll(/^\s*(?:source|\.)\s+["']?([^\s"'$;]+)["']?/gm)) add(m[1], m.index, "source");
  }
  if (CODE.test(rel) || SHELL.test(rel) || PY.test(rel) || rel.endsWith(".md")) {
    for (const m of text.matchAll(PATHISH)) add(m[1], m.index, "path");
    for (const m of text.matchAll(/["'\x60](config\/[\w./-]+)["'\x60]/g)) add(m[1], m.index, "config");
  }
  return refs;
}

export function closure(ctx, entries, { followDocs = true } = {}) {
  const seen = new Set(), missing = [], edges = new Map();
  const queue = [...entries];
  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const text = ctx.text(rel);
    if (text == null) continue;
    const skillDir = /^skills\/[^/]+/.exec(rel)?.[0];
    const targets = [];
    for (const ref of references(rel, text)) {
      const p = ref.path;
      if (ref.kind === "import" && !p.startsWith(".") && !p.startsWith("/")) continue;
      if (isAbsolute(p) || p.startsWith("~")) { if (ref.kind === "import" || ref.kind === "source") missing.push({ from: rel, line: ref.line, path: p, escapes: true }); continue; }
      if (/^[a-z]+:/i.test(p)) continue;
      if (!/[./]/.test(p)) continue;
      const tryExt = ref.kind === "import";
      let found = null, escapes = false;
      for (const c of resolveCandidates(ctx.root, rel, p, skillDir)) {
        if (c.startsWith("..")) { escapes = true; continue; }
        found = exists(ctx.root, c, tryExt);
        if (found) break;
      }
      if (found) {
        if (statSync(join(ctx.root, found)).isFile()) {
          if (!followDocs && /\.md$/i.test(found)) continue;
          targets.push(found);
          queue.push(found);
        }
      }
      else missing.push({ from: rel, line: ref.line, path: p, escapes });
    }
    edges.set(rel, targets);
  }
  return { seen, missing, edges };
}

export function run(ctx) {
  const entries = ctx.files.filter(isEntry);
  const seen = new Set();
  const missing = closure(ctx, entries).missing.filter((m) => { const k = m.from + ":" + m.line + ":" + m.path; if (seen.has(k)) return false; seen.add(k); return true; });
  return missing.map((m) => finding(id, m.from, m.line, (m.escapes ? "reference leaves the repository: " : "referenced file is missing from the tree: ") + m.path));
}
