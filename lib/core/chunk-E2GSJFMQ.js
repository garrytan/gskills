// dist/resolver/errors.js
var USAGE_CODES = /* @__PURE__ */ new Set(["skill_catalog_unknown", "skill_resolve_no_input", "skill_resolve_invalid_input", "skill_source_invalid"]);
var ResolverError = class extends Error {
  code;
  fix;
  context;
  constructor(code, message, fix, context = {}) {
    super(message);
    this.name = "ResolverError";
    this.code = code;
    this.fix = fix;
    this.context = context;
  }
  get usage() {
    return USAGE_CODES.has(this.code);
  }
  toJSON() {
    return { code: this.code, message: this.message, fix: { suggestion: this.fix.suggestion, ...this.fix.argv ? { command: this.fix.argv.map(shellQuote).join(" ") } : {} } };
  }
};
function shellQuote(a) {
  return /^[A-Za-z0-9_\-./:=@,+]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
}
function formatCliPrefix(prefix) {
  return prefix?.length ? prefix.map(shellQuote).join(" ") + " " : "";
}

// dist/resolver/paths.js
import { join, resolve, sep } from "node:path";
var CATALOG_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
var CLAUDE_PLUGINS_CATALOG = "claude-code-plugins";
var RESERVED = /* @__PURE__ */ new Set(["sessions", "logs"]);
function skillIndexRoot(home) {
  return join(home, "skill-index");
}
function validCatalogName(name) {
  return typeof name === "string" && CATALOG_NAME_RE.test(name) && !RESERVED.has(name);
}
function assertCatalogName(name) {
  if (validCatalogName(name))
    return name;
  throw new ResolverError("skill_catalog_unknown", `Catalog names are 1-64 characters of a-z, 0-9, _ and -, starting with a letter or digit (and not "sessions" or "logs").`, { suggestion: "Pass --catalog with a name such as claude-user or openclaw-main." });
}
function catalogDir(home, name) {
  const root = skillIndexRoot(home);
  const dir = resolve(root, assertCatalogName(name));
  if (!dir.startsWith(root + sep))
    throw new ResolverError("skill_catalog_unknown", "The catalog path resolves outside the skill-index directory.", { suggestion: "Use a plain catalog name." });
  return dir;
}
var catalogFile = (home, name, file) => join(catalogDir(home, name), file);
var sessionsDir = (home) => join(skillIndexRoot(home), "sessions");
var logsDir = (home) => join(skillIndexRoot(home), "logs");

export {
  ResolverError,
  formatCliPrefix,
  CATALOG_NAME_RE,
  CLAUDE_PLUGINS_CATALOG,
  skillIndexRoot,
  validCatalogName,
  assertCatalogName,
  catalogDir,
  catalogFile,
  sessionsDir,
  logsDir
};
