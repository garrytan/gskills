#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PLACEHOLDER = /\{\{cite:([^}]*)\}\}/g;
const URL_IN_TEXT = /https?:\/\/[^\s<>\[\]"'`]+/gi;
const TRACKING = /^(?:utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid)$/i;
const BENIGN_PARAM = /^(?:tokenizer|max[_-]?tokens|min[_-]?tokens|total[_-]?tokens|token[_-]?count|token[_-]?limit|author|authority|keyboard|keyword|keywords|keyframe|keynote|keystone|primary[_-]?key|foreign[_-]?key|sort[_-]?key|cache[_-]?key|s3[_-]?key|object[_-]?key|row[_-]?key|routing[_-]?key|lookup[_-]?key|idempotency[_-]?key|code[_-]?block|code[_-]?lang|zip[_-]?code|postal[_-]?code|country[_-]?code|currency[_-]?code|status[_-]?code|error[_-]?code|lang[_-]?code|language[_-]?code)$/i;
const SECRET_PARAM = /(?:token|secret|passw(?:or)?d|passwd|signature|credential|apikey|api[_-]?key|auth)|^(?:pwd|sig|jwt|key|code|session(?:[_-]?id)?|sid|x-amz-[a-z-]+|x-goog-[a-z-]+)$|[_-](?:key|sig|jwt|pwd|sid)$/i;

// A footnote gets published, so an address that carries a login or a token is never recorded.
export function secretInUrl(url) {
  const u = new URL(url);
  if (u.username || u.password) return "a login (a name or password before the @)";
  const hash = u.hash.slice(1);
  const names = [...u.searchParams.keys()];
  const qIdx = hash.indexOf("?");
  if (qIdx !== -1) names.push(...new URLSearchParams(hash.slice(qIdx + 1)).keys());
  if (hash.includes("=")) names.push(...new URLSearchParams(hash).keys());
  const hit = names.find((k) => !BENIGN_PARAM.test(k) && SECRET_PARAM.test(k));
  return hit ? "a token in its \"" + hit + "\" parameter" : null;
}

export function sourceKey(url) {
  const u = new URL(url);
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
  return u.href;
}

export function trimUrl(raw) {
  let url = raw.replace(/[.,;:!?*_~\u2013\u2014\u2018\u2019\u201C\u201D]+$/, "");
  while (url.endsWith(")") && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) url = url.slice(0, -1).replace(/[.,;:!?*_~\u2013\u2014\u2018\u2019\u201C\u201D]+$/, "");
  return url;
}

const escapeText = (s) => s.replace(/[\[\]\\]/g, (c) => "\\" + c);
const escapeDest = (s) => s.replace(/[()<>\s]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));

function writeAtomic(path, data, mode = 0o600) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  const tmp = path + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp";
  writeFileSync(tmp, data, { mode, flag: "wx" });
  try { chmodSync(tmp, mode); } catch {}
  renameSync(tmp, path);
}

function validateRegistry(reg) {
  if (!reg || typeof reg !== "object" || !Array.isArray(reg.sources)) throw new Error("registry file must be a JSON object with a sources array");
  for (const s of reg.sources) {
    if (!s || typeof s !== "object" || typeof s.key !== "string" || typeof s.url !== "string") throw new Error("registry contains a malformed source entry");
    if (!KEY.test(s.key)) throw new Error("registry contains an invalid key: " + s.key);
    let norm; try { norm = sourceKey(s.url); } catch { throw new Error("registry contains an invalid URL for key " + s.key); }
    if (!/^https?:/i.test(norm)) throw new Error("registry entry " + s.key + " is not an http/https URL");
    const secret = secretInUrl(s.url);
    if (secret) throw new Error("registry entry " + s.key + " carries " + secret + "; remove it before continuing");
  }
  return reg;
}

export function loadRegistry(path, { validate = true } = {}) {
  if (!existsSync(path)) return { sources: [] };
  const reg = JSON.parse(readFileSync(path, "utf8"));
  return validate ? validateRegistry(reg) : reg;
}

export function addSource(reg, key, url, title = "") {
  if (!KEY.test(key || "")) throw new Error("keys use letters, digits, dashes and underscores: " + key);
  let norm;
  try { norm = sourceKey(url); } catch { throw new Error("not a valid URL"); }
  if (!/^https?:/i.test(norm)) throw new Error("only http and https URLs can be cited");
  const secret = secretInUrl(url);
  if (secret) throw new Error("the address carries " + secret + ", and citations get published; cite the address without it");
  const sameUrl = reg.sources.find((s) => sourceKey(s.url) === norm);
  if (sameUrl) return { reg, key: sameUrl.key, existed: true };
  if (reg.sources.some((s) => s.key === key)) throw new Error("key " + key + " already names a different URL; choose another key");
  return { reg: { ...reg, sources: [...reg.sources, { key, url, title, addedAt: new Date().toISOString() }] }, key, existed: false };
}

export function render(text, reg, { inline = false } = {}) {
  const byKey = new Map(reg.sources.map((s) => [s.key, s]));
  const used = [];
  const seen = new Map();
  const missing = [];
  const refused = [];
  const body = text.replace(PLACEHOLDER, (whole, key) => {
    const s = byKey.get(key.trim());
    if (!s) { missing.push(key); return whole; }
    if (secretInUrl(s.url)) { refused.push(key); return whole; }
    if (inline) return "[" + escapeText(s.title || s.key) + "](" + escapeDest(s.url) + ")";
    const canon = sourceKey(s.url);
    let n = seen.get(canon);
    if (!n) { used.push(s); n = used.length; seen.set(canon, n); }
    return "[^" + n + "]";
  });
  const footnotes = used.map((s, i) => {
    const dest = escapeDest(s.url);
    return s.title ? "[^" + (i + 1) + "]: [" + escapeText(s.title) + "](" + dest + ")" : "[^" + (i + 1) + "]: <" + dest + ">";
  }).join("\n");
  return { text: footnotes ? body.trimEnd() + "\n\n" + footnotes + "\n" : body, missing, refused };
}

function extractInlineLinkDests(text) {
  const dests = [];
  let idx = 0;
  while ((idx = text.indexOf("](", idx)) !== -1) {
    let i = idx + 2;
    while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
    if (i >= text.length || text[i] === "\n") { idx += 2; continue; }
    if (text[i] === "<") {
      const end = text.indexOf(">", i + 1);
      if (end !== -1 && !text.slice(i + 1, end).includes("\n")) {
        dests.push(text.slice(i + 1, end));
        idx = end + 1;
        continue;
      }
    }
    let depth = 0;
    const start = i;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < text.length) { i += 2; continue; }
      if (ch === "(") depth++;
      else if (ch === ")") { if (depth === 0) break; depth--; }
      else if (/\s/.test(ch)) break;
      i++;
    }
    if (i > start) dests.push(text.slice(start, i));
    idx = i + 1;
  }
  return dests;
}

function redactUnsafeDest(url) {
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(url);
  if (schemeMatch) {
    try {
      const s = secretInUrl(url);
      if (s) return { secret: "a " + schemeMatch[1].toLowerCase() + " link that carries " + s };
    } catch {}
    return { label: "unsafe scheme (" + schemeMatch[1].toLowerCase() + ":)" };
  }
  if (/^\/\//.test(url)) {
    try {
      const s = secretInUrl("https:" + url);
      if (s) return { secret: "a protocol-relative link that carries " + s };
    } catch {}
    return { label: "protocol-relative link (//...)" };
  }
  return null;
}

export function check(text, reg) {
  const known = new Set(reg.sources.map((s) => sourceKey(s.url)));
  const decode = (u) => u.replace(/%2[89]/gi, (c) => (c.toUpperCase() === "%28" ? "(" : ")"));
  const unresolved = [...text.matchAll(PLACEHOLDER)].map((m) => m[1]);
  const uncaptured = [];
  const secrets = [];
  const checkRaw = (raw) => {
    const url = trimUrl(raw.trim());
    if (!url) return;
    if (/^\/\//.test(url) || /^(?:ftp|javascript|data|file):/i.test(url)) {
      const red = redactUnsafeDest(url);
      if (red?.secret) secrets.push(red.secret);
      else uncaptured.push(red?.label || "unsafe destination");
      return;
    }
    if (!/^https?:/i.test(url)) return;
    let norm;
    try { norm = sourceKey(url); } catch { uncaptured.push("malformed URL"); return; }
    const secret = secretInUrl(url);
    if (secret) { secrets.push("a link that carries " + secret); return; }
    if (!known.has(norm) && !known.has(sourceKey(decode(url)))) uncaptured.push(url);
  };
  for (const dest of extractInlineLinkDests(text)) checkRaw(dest);
  for (const m of text.matchAll(/^\s*\[[^\]]+\]:\s*(?:<([^>\n]+)>|(\S+))/gm)) checkRaw(m[1] || m[2] || "");
  const bareText = text
    .replace(/\[[^\]]*\]\((?:<[^>\n]+>|[^()\s]+(?:\([^()]*\)[^()\s]*)*)(?:\s+(?:"[^"]*"|'[^']*'))?\)/g, " ")
    .replace(/^\s*\[[^\]]+\]:\s*(?:<[^>\n]+>|\S+).*$/gm, " ");
  for (const m of bareText.matchAll(URL_IN_TEXT)) checkRaw(m[0]);
  return { ok: unresolved.length === 0 && uncaptured.length === 0 && secrets.length === 0, unresolved, uncaptured: [...new Set(uncaptured)], ...(secrets.length ? { secrets: [...new Set(secrets)] } : {}) };
}

const USAGE = "usage: cite.mjs add <key> <url> [--title t] | list | render <file> [--inline] [--out f] | check <file>  (all take --registry file)";
const COMMANDS = new Set(["add", "list", "render", "check"]);

export function parseArgs(argv) {
  if (argv.includes("-h") || argv.includes("--help")) return { help: true };
  const out = { registry: "cites.json", title: "", out: undefined, inline: false, pos: [] };
  const need = (flag, i) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(flag + " requires a value");
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--registry") { out.registry = need(v, i); i++; }
    else if (v === "--title") { out.title = need(v, i); i++; }
    else if (v === "--out") { out.out = need(v, i); i++; }
    else if (v === "--inline") out.inline = true;
    else if (v.startsWith("--")) throw new Error("unknown option " + v);
    else out.pos.push(v);
  }
  const [command, a, b] = out.pos;
  return { ...out, command, a, b };
}

async function main() {
  let p;
  try { p = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  if (p.help) { console.log(USAGE); process.exit(0); }
  if (!p.command || !COMMANDS.has(p.command)) { console.error(USAGE); process.exit(2); }
  const reg = loadRegistry(p.registry);
  if (p.command === "add") {
    if (!p.a || !p.b || p.pos.length !== 3) { console.error(USAGE); process.exit(2); }
    let r;
    try { r = addSource(reg, p.a, p.b, p.title); } catch (e) { console.error(e.message); process.exit(2); }
    writeAtomic(p.registry, JSON.stringify(r.reg, null, 2) + "\n", 0o600);
    console.log(JSON.stringify({ ok: true, key: r.key, existed: r.existed }));
  } else if (p.command === "list") {
    if (p.pos.length !== 1) { console.error(USAGE); process.exit(2); }
    console.log(JSON.stringify(reg.sources, null, 2));
  } else if (p.command === "render") {
    if (!p.a || p.pos.length !== 2 || !existsSync(p.a)) { console.error(USAGE); process.exit(2); }
    const canonTarget = (target) => {
      const abs = resolve(target);
      if (existsSync(abs)) { try { return realpathSync(abs); } catch {} }
      const dir = dirname(abs);
      if (existsSync(dir)) { try { return resolve(realpathSync(dir), abs.slice(dir.length).replace(/^\/+/, "")); } catch {} }
      return abs;
    };
    if (p.out && canonTarget(p.out) === canonTarget(p.a)) { console.error("--out must not be the draft itself"); process.exit(2); }
    if (p.out && canonTarget(p.out) === canonTarget(p.registry)) { console.error("--out must not overwrite the registry file"); process.exit(2); }
    const r = render(readFileSync(p.a, "utf8"), reg, { inline: p.inline });
    if (r.missing.length) { console.error("unresolved placeholders, nothing written: " + r.missing.join(", ")); process.exit(1); }
    if (r.refused.length) { console.error("these sources carry a login or a token, so they are never published; nothing written: " + r.refused.join(", ")); process.exit(1); }
    if (p.out) writeAtomic(p.out, r.text, 0o600); else process.stdout.write(r.text);
  } else if (p.command === "check") {
    if (!p.a || p.pos.length !== 2 || !existsSync(p.a)) { console.error(USAGE); process.exit(2); }
    const r = check(readFileSync(p.a, "utf8"), reg);
    console.log(JSON.stringify(r, null, 2));
    if (!r.ok) process.exit(1);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
