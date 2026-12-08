// dist/resolver/errors.js
var USAGE_CODES = /* @__PURE__ */ new Set(["skill_catalog_unknown", "skill_resolve_no_input", "skill_resolve_invalid_input", "skill_source_invalid", "credential_invalid_requirement"]);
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

export {
  ResolverError,
  shellQuote,
  formatCliPrefix
};
