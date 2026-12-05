#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCitations } from "../../../lib/citations.mjs";

const KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PLACEHOLDER = /\{\{cite:([^}]*)\}\}/g;
const URL_IN_TEXT = /https?:\/\/[^\s<>\[\]"'\x60]+/g;
const TRACKING = /^(?:utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid)$/i;
const SECRET_PARAM = /token|secret|passw(?:or)?d|signature|credential|^(?:pwd|key|api[_-]?key|auth|code|sig|jwt|session(?:[_-]?id)?|sid|x-amz-[a-z-]+|x-goog-[a-z-]+)$|[_-](?:api[_-]?)?key$/i;

// A footnote gets published, so an address that carries a login or a token is never recorded.
export function secretInUrl(url) {
  const u = new URL(url);
  if (u.username || u.password) return "a login (a name or password before the @)";
  const hash = u.hash.slice(1);
  const names = [...u.searchParams.keys(), ...(hash.includes("=") ? new URLSearchParams(hash).keys() : [])];
  const hit = names.find((k) => SECRET_PARAM.test(k));
  return hit ? "a token in its \"" + hit + "\" parameter" : null;
}

export function sourceKey(url) {
  const u = new URL(url);
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
  return u.href;
}

export function trimUrl(raw) {
  let url = raw.replace(/[.,;:!?]+$/, "");
  while (url.endsWith(")") && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) url = url.slice(0, -1).replace(/[.,;:!?]+$/, "");
  return url;
}

const escapeText = (s) => s.replace(/[\[\]\\]/g, (c) => "\\" + c);
const escapeDest = (s) => s.replace(/[()<>\s]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));

export function loadRegistry(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { sources: [] };
}

export function addSource(reg, key, url, title = "") {
  if (!KEY.test(key)) throw new Error("keys use letters, digits, dashes and underscores: " + key);
  let norm;
  try { norm = sourceKey(url); } catch { throw new Error("not a valid URL: " + url); }
  if (!/^https?:/.test(norm)) throw new Error("only http and https URLs can be cited");
  const secret = secretInUrl(url);
  if (secret) throw new Error("the address carries " + secret + ", and citations get published; cite the address without it");
  const sameUrl = reg.sources.find((s) => sourceKey(s.url) === norm);
  if (sameUrl) return { reg, key: sameUrl.key, existed: true };
  if (reg.sources.some((s) => s.key === key)) throw new Error("key " + key + " already names a different URL; choose another key");
  return { reg: { ...reg, sources: [...reg.sources, { key, url, title, addedAt: new Date().toISOString() }] }, key, existed: false };
}

export function render(text, reg, { inline = false } = {}) {
  const byKey = new Map(reg.sources.map((s) => [s.key, s]));
  const notes = createCitations();
  const missing = [];
  const refused = [];
  const body = text.replace(PLACEHOLDER, (whole, key) => {
    const s = byKey.get(key.trim());
    if (!s) { missing.push(key); return whole; }
    if (secretInUrl(s.url)) { refused.push(key); return whole; }
    if (inline) return "[" + escapeText(s.title || s.key) + "](" + escapeDest(s.url) + ")";
    return "[^" + notes.add(s.url, { title: s.title }) + "]";
  });
  const footnotes = notes.footnotes();
  return { text: footnotes ? body.trimEnd() + "\n\n" + footnotes + "\n" : body, missing, refused };
}

export function check(text, reg) {
  const known = new Set(reg.sources.map((s) => sourceKey(s.url)));
  const decode = (u) => u.replace(/%2[89]/gi, (c) => (c.toUpperCase() === "%28" ? "(" : ")"));
  const unresolved = [...text.matchAll(PLACEHOLDER)].map((m) => m[1]);
  const uncaptured = [];
  const secrets = [];
  for (const m of text.matchAll(URL_IN_TEXT)) {
    const url = trimUrl(m[0]);
    let norm;
    try { norm = sourceKey(url); } catch { uncaptured.push(url); continue; }
    const secret = secretInUrl(url);
    if (secret) { secrets.push("a link that carries " + secret); continue; }
    if (!known.has(norm) && !known.has(sourceKey(decode(url)))) uncaptured.push(url);
  }
  return { ok: unresolved.length === 0 && uncaptured.length === 0 && secrets.length === 0, unresolved, uncaptured: [...new Set(uncaptured)], ...(secrets.length ? { secrets } : {}) };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const registry = opt("--registry") || "cites.json";
  const title = opt("--title") || "";
  const out = opt("--out");
  const inline = args.includes("--inline");
  const [command, a, b] = args.filter((x) => !x.startsWith("--"));
  const reg = loadRegistry(registry);
  if (command === "add") {
    const r = addSource(reg, a, b, title);
    writeFileSync(registry, JSON.stringify(r.reg, null, 2) + "\n");
    console.log(JSON.stringify({ ok: true, key: r.key, existed: r.existed }));
  } else if (command === "list") {
    console.log(JSON.stringify(reg.sources, null, 2));
  } else if (command === "render") {
    const r = render(readFileSync(a, "utf8"), reg, { inline });
    if (r.missing.length) { console.error("unresolved placeholders, nothing written: " + r.missing.join(", ")); process.exit(1); }
    if (r.refused.length) { console.error("these sources carry a login or a token, so they are never published; nothing written: " + r.refused.join(", ")); process.exit(1); }
    if (out && resolve(out) === resolve(a)) { console.error("--out must not be the draft itself"); process.exit(2); }
    if (out) { writeFileSync(out + ".tmp", r.text); renameSync(out + ".tmp", out); } else process.stdout.write(r.text);
  } else if (command === "check") {
    const r = check(readFileSync(a, "utf8"), reg);
    console.log(JSON.stringify(r, null, 2));
    if (!r.ok) process.exit(1);
  } else {
    console.error("usage: cite.mjs add <key> <url> [--title t] | list | render <file> [--inline] [--out f] | check <file>  (all take --registry file)");
    process.exit(2);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
