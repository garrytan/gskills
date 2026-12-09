import { finding, lineOf, parseFrontmatter, skillDirs } from "../lib.mjs";
import { closure } from "./helper-closure.mjs";
import { lockedUpstreamSkills } from "./page-types.mjs";
import { parseCredentialRequirements } from "../../../lib/core/credentials.js";

export const id = "env-keys";
export const description = "the environment variables each skill reads are found by reading its code and its helpers, must match the env list in its SKILL.md, and secret-class env vars must map to credentials[]";

const COMMON = new Set(["HOME", "PATH", "PWD", "USER", "SHELL", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TERM", "CI", "NODE_ENV", "EDITOR", "VISUAL", "NO_COLOR", "FORCE_COLOR", "DEBUG", "OLDPWD", "HOSTNAME", "IFS", "RANDOM", "SECONDS", "LINENO", "BASH_SOURCE", "PPID", "UID", "EUID", "OSTYPE", "GBRAIN_BIN", "GBRAIN_HOME", "GBRAIN_ROOT", "BUN_INSTALL"]);
const OPTIONAL_AMBIENT = new Set(["GSKILLS_HOME"]);
const NON_SECRET_CONFIG = new Set([
  "BRAIN_DIR",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "PAGE_LAYOUT_SCRATCH",
  "PLAYWRIGHT_BROWSERS_PATH",
  "RESTIC_CACHE_DIR",
  "RESTIC_REPOSITORY",
  "RESTIC_REPOSITORY_FILE",
]);
const SECRET_VAR_RE = /(?:^|_)(?:API_KEY|KEY|KEY_ID|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS)(?:_|$)/;

export function isSecretEnvVar(name) {
  if (typeof name !== "string") return false;
  if (NON_SECRET_CONFIG.has(name)) return false;
  if (name.startsWith("GSKILLS_") && !SECRET_VAR_RE.test(name)) return false;
  return SECRET_VAR_RE.test(name);
}

const NAME = "([A-Z][A-Z0-9_]*[A-Z0-9])";
const CODE_PATTERNS = [
  new RegExp("\\b(?:process|Bun|Deno)\\.env\\." + NAME + "\\b", "g"),
  new RegExp("\\b(?:process|Bun)\\.env\\[\\s*[\"'\x60]" + NAME + "[\"'\x60]\\s*\\]", "g"),
  new RegExp("\\bimport\\.meta\\.env\\." + NAME + "\\b", "g"),
  new RegExp("\\bDeno\\.env\\.get\\(\\s*[\"']" + NAME + "[\"']", "g"),
  new RegExp("\\b(?:requireEnv|readEnv|getEnv|env)\\(\\s*[\"']" + NAME + "[\"']", "g"),
  new RegExp("\\bos\\.environ(?:\\.get)?[\\[(]\\s*[\"']" + NAME + "[\"']", "g"),
  new RegExp("\\bos\\.getenv\\(\\s*[\"']" + NAME + "[\"']", "g"),
];
const SHELL_PATTERN = new RegExp("\\$\\{?" + NAME + "(?=[}:\\-=?+\\s\"'/]|$)", "gm");

export function envReads(rel, text) {
  const reads = [];
  const isShell = /\.(sh|bash)$/.test(rel);
  const isCode = /\.(mjs|cjs|js|ts|mts|cts|py)$/.test(rel);
  if (isCode) {
    for (const re of CODE_PATTERNS) for (const m of text.matchAll(re)) reads.push({ name: m[1], line: lineOf(text, m.index) });
    for (const m of text.matchAll(/(?:const|let|var)\s*\{([^}]+)\}\s*=\s*(?:process|Bun)\.env\b/g)) for (const part of m[1].split(",")) {
      const n = part.split(":")[0].split("=")[0].trim();
      if (/^[A-Z][A-Z0-9_]*$/.test(n)) reads.push({ name: n, line: lineOf(text, m.index) });
    }
  }
  if (isShell) {
    const assignments = [...text.matchAll(/^\s*(?:export\s+|local\s+|readonly\s+)?([A-Z][A-Z0-9_]*)=(.*)$/gm)];
    const readsItself = (m) => new RegExp("\\$\\{?" + m[1] + "(?![A-Z0-9_])").test(m[2]);
    const selfRead = new Set(assignments.filter(readsItself).map((m) => m[1]));
    const assigned = new Set(assignments.map((m) => m[1]).filter((n) => !selfRead.has(n)));
    for (const m of text.matchAll(SHELL_PATTERN)) if (!assigned.has(m[1])) reads.push({ name: m[1], line: lineOf(text, m.index) });
  }
  return reads.filter((r) => !COMMON.has(r.name));
}

export function keysBySkill(ctx) {
  const result = {};
  for (const dir of skillDirs(ctx.files)) {
    const own = ctx.files.filter((f) => f.startsWith("skills/" + dir + "/"));
    const { seen } = closure(ctx, own, { followDocs: false });
    const reads = [];
    for (const rel of [...seen].sort()) { const t = ctx.text(rel); if (t != null) for (const r of envReads(rel, t)) reads.push({ ...r, path: rel }); }
    result[dir] = reads;
  }
  return result;
}

function declaredCredEnvVars(credentials, declaredSecretVars) {
  const covered = new Set();
  const direct = credentials.filter((c) => c.via !== "gbrain_connector");
  for (const c of direct) {
    if (typeof c.env_fallback === "string") covered.add(c.env_fallback);
    else if (Array.isArray(c.env_fallback)) for (const v of c.env_fallback) covered.add(v);
  }
  if (direct.length === 1 && direct[0].env_fallback === undefined && declaredSecretVars.length === 1) {
    covered.add(declaredSecretVars[0]);
  }
  return covered;
}

export function run(ctx) {
  const out = [];
  const locked = lockedUpstreamSkills(ctx);
  const all = keysBySkill(ctx);
  for (const [dir, reads] of Object.entries(all)) {
    const rel = "skills/" + dir + "/SKILL.md";
    const fm = parseFrontmatter(ctx.text(rel) || "");
    if (fm.error) continue;
    const declared = Array.isArray(fm.data.env) ? fm.data.env.filter((v) => typeof v === "string") : [];
    if (Array.isArray(fm.data.env) && declared.length !== fm.data.env.length) {
      out.push(finding(id, rel, fm.lineOfKey.env || 1, "env entries must be environment variable names"));
    }
    const read = new Set(reads.map((r) => r.name));
    const reported = new Set();
    for (const r of reads) if (!declared.includes(r.name) && !OPTIONAL_AMBIENT.has(r.name) && !reported.has(r.name)) { reported.add(r.name); out.push(finding(id, r.path, r.line, dir + " reads " + r.name + " but its SKILL.md env list does not name it")); }
    for (const name of declared) if (!read.has(name)) out.push(finding(id, rel, fm.lineOfKey.env || 1, "env lists " + name + " but no code reachable from " + dir + " reads it"));

    if (!locked.has(dir)) {
      const secretDeclared = declared.filter((name) => isSecretEnvVar(name));
      if (secretDeclared.length > 0) {
        const { credentials } = parseCredentialRequirements(fm.data.credentials, { skillEnv: declared });
        const covered = declaredCredEnvVars(credentials, secretDeclared);
        for (const name of secretDeclared) {
          if (!covered.has(name)) {
            out.push(finding(id, rel, fm.lineOfKey.credentials || fm.lineOfKey.env || 1, "secret env var " + name + " in " + dir + " must be mapped in credentials[]"));
          }
        }
      }
    }
  }
  return out;
}
