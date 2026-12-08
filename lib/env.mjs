import { existsSync, readFileSync } from "node:fs";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export class MissingEnvError extends Error {
  constructor(names, { skill, backend = "env" } = {}) {
    const plural = names.length > 1;
    const prefix = skill
      ? "Skill " + skill + " is missing environment variable"
      : "Missing environment variable";
    const fix = "Set " + names.join(", ") + " in your shell or host environment (or load your .env file before running; backend: " + backend + ").";
    super(prefix + (plural ? "s" : "") + ": " + names.join(", ") + ". " + fix);
    this.name = "MissingEnvError";
    this.missing = [...names];
    this.skill = skill ?? null;
    this.backend = backend;
    this.fix = fix;
  }
}

function checkName(name) {
  if (typeof name !== "string" || !NAME.test(name)) throw new TypeError("environment variable names use only letters, digits and underscores, and do not start with a digit");
}

export function readEnv(name, { env = process.env } = {}) {
  checkName(name);
  const value = env[name];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

export function requireEnv(name, options) {
  const value = readEnv(name, options);
  if (value === undefined) throw new MissingEnvError([name], options);
  return value;
}

export function checkEnv(names, options) {
  const missing = names.filter((name) => readEnv(name, options) === undefined);
  return { ok: missing.length === 0, missing };
}

function unquote(raw) {
  const v = raw.trim();
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.at(-1) === v[0]) {
    const inner = v.slice(1, -1);
    return v[0] === '"' ? inner.replace(/\\n/g, "\n").replace(/\\"/g, '"') : inner;
  }
  return v.replace(/\s+#.*$/, "");
}

export function loadEnvFile(path, { env = process.env, override = false } = {}) {
  if (!existsSync(path)) return { found: false, loaded: [], kept: [], invalidLines: [] };
  const loaded = [], kept = [], invalidLines = [];
  readFileSync(path, "utf8").split(/\r?\n/).forEach((line, i) => {
    const text = line.trim();
    if (!text || text.startsWith("#")) return;
    const m = /^(?:export\s+)?([^=\s]+)\s*=(.*)$/.exec(text);
    if (!m || !NAME.test(m[1])) { invalidLines.push(i + 1); return; }
    if (!override && readEnv(m[1], { env }) !== undefined) { kept.push(m[1]); return; }
    env[m[1]] = unquote(m[2]);
    loaded.push(m[1]);
  });
  return { found: true, loaded, kept, invalidLines };
}
