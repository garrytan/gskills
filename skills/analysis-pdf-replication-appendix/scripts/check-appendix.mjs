#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PARTS = [
  { key: "definitions", label: "definitions and the choice that mattered", heading: /definition|signal|field/i },
  { key: "queries", label: "the exact queries", heading: /quer/i },
  { key: "arithmetic", label: "the arithmetic", heading: /arithmetic|derivation|pseudocode|calculation/i },
  { key: "rebuild", label: "rebuild command", heading: /rebuild|regenerat|render/i },
  { key: "drift", label: "drift and limits", heading: /drift|limit|gap/i },
];

const PLACEHOLDER = /(similar to (the )?above|<query>|^\s*(?:\.\.\.|…)\s*$|\b(?:SELECT|FROM|WHERE|JOIN|GROUP\s+BY|ORDER\s+BY)\s+(?:\.\.\.|…)|\s(?:\.\.\.|…)\s*(?:--|#|;|$))/im;
const TODO_MARKER = /(?:^\s*(?:--|#|\/\/|\/\*)\s*TODO\b|\s(?:--|#|\/\/|\/\*)\s*TODO\b|^\s*TODO\s*$)/m;
const CMD_PLACEHOLDER = /(?:^|\s)<[a-z][a-z0-9_-]{2,}>(?=\s|$)/i;
const STRICT_SECRET_PARAM = /^(?:(?:access|refresh|id|auth|session|bearer|api)[_-]?token|token|(?:client[_-]?)?secret|api[_-]?key|apikey|x-(?:amz|goog)-(?:signature|credential|security-token)|password|passwd|pwd|authorization|credentials?)$/i;
const GENERIC_SECRET_PARAM = /^(?:key|auth|sig|signature)$/i;
const TEMPLATE_VALUE = /^(?:\$\{?|\{\{|:[a-z_]|<[a-z_]|YOUR_|REPLACE_|EXAMPLE_|REDACTED)/i;
const SECRET_ASSIGN = /(?:^|[\s;'"`])(?:--?)?(?!(?:COST|PRICE|MAX|MIN|NUM|COUNT|LIMIT|AVG|PER|TOTAL)[A-Z0-9_]*_TOKENS?\b)(?:[A-Z0-9_]*_)?(?:PGPASSWORD|MYSQL_PWD|DB_PASSWORD|DATABASE_URL|API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY|PRIVATE_KEY|TOKEN|SECRET|PASSWORD|PASSWD)\s*[:=]\s*(?!\s*(?:\$|:[a-z_]|<[a-z_]|\{\{|(?:YOUR_|REPLACE_|EXAMPLE_|REDACTED|CHANGEME|DUMMY|FAKE|NONE|NULL|TRUE|FALSE)|['"]?\s*['"]?$))['"]?(?![0-9]+\.[0-9]+['"]?(?:\s|$|[,;)\]}]))[^\s'"]{4,}|\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/i;
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };

function maskFences(text) {
  const lines = text.split("\n");
  const out = [];
  let fence = null;
  for (const line of lines) {
    const f = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (f) {
      if (!fence) {
        fence = f[1];
        out.push(" ".repeat(line.length));
        continue;
      }
      if (f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) {
        fence = null;
        out.push(" ".repeat(line.length));
        continue;
      }
    }
    out.push(fence ? " ".repeat(line.length) : line);
  }
  return out.join("\n");
}

function sections(text, level, lineOffset = 1) {
  const masked = maskFences(text);
  const re = new RegExp("^" + "#".repeat(level) + "\\s+(.+)$", "gm");
  const hits = [...masked.matchAll(re)];
  return hits.map((m, i) => ({
    title: text.slice(m.index, m.index + m[0].length).replace(/^#+\s+/, "").trim(),
    line: lineOffset + text.slice(0, m.index).split("\n").length - 1,
    body: text.slice(m.index + m[0].length, i + 1 < hits.length ? hits[i + 1].index : text.length),
  }));
}

function codeBlocks(text) {
  const lines = text.split("\n");
  const blocks = [];
  let fence = null, lang = "", buf = [];
  for (const line of lines) {
    const f = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (f && !fence) { fence = f[1]; lang = f[2].trim().toLowerCase(); buf = []; continue; }
    if (f && fence && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) {
      blocks.push({ lang, body: buf.join("\n") + (buf.length ? "\n" : "") });
      fence = null; lang = ""; buf = [];
      continue;
    }
    if (fence) buf.push(line);
  }
  return blocks;
}

function hasExecutableContent(body) {
  const stripped = String(body || "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("--") && !l.startsWith("#") && !l.startsWith("//"));
  return stripped.length > 0;
}

function hasPlaceholder(body, { checkCmdPlaceholder = false } = {}) {
  if (PLACEHOLDER.test(body) || TODO_MARKER.test(body)) return true;
  if (checkCmdPlaceholder && CMD_PLACEHOLDER.test(body)) return true;
  return false;
}

function validYmd(y, m, d) {
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function hasValidDate(str) {
  const iso = str.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso && validYmd(Number(iso[1]), Number(iso[2]), Number(iso[3]))) return true;
  const MONTH = "(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";
  const mdy = str.match(new RegExp("\\b" + MONTH + "\\s+(\\d{1,2}),?\\s+(\\d{4})\\b", "i"));
  if (mdy && validYmd(Number(mdy[3]), MONTHS[mdy[1].toLowerCase()], Number(mdy[2]))) return true;
  const dmy = str.match(new RegExp("\\b(\\d{1,2})\\s+" + MONTH + "\\s+(\\d{4})\\b", "i"));
  if (dmy && validYmd(Number(dmy[3]), MONTHS[dmy[2].toLowerCase()], Number(dmy[1]))) return true;
  const slash = str.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (slash && (validYmd(Number(slash[3]), Number(slash[1]), Number(slash[2])) || validYmd(Number(slash[3]), Number(slash[2]), Number(slash[1])))) return true;
  return false;
}

function hasValidSnapshotDate(header) {
  const lines = header.split("\n");
  for (const line of lines) {
    const m = line.match(/snapshot\s+date\b\**\s*:?\s*(.*)$/i);
    if (m) return hasValidDate(m[1]);
  }
  for (const line of lines) {
    const m = line.match(/(?:snapshot|as\s+of|data\s+date|captured|pulled|run\s+date|date)\b\**\s*:?\s*(.*)$/i);
    if (m && hasValidDate(m[1])) return true;
  }
  return false;
}

function isSecretParam(k, v) {
  const val = String(v || "").trim();
  if (!val || TEMPLATE_VALUE.test(val)) return false;
  if (STRICT_SECRET_PARAM.test(k)) return true;
  if (GENERIC_SECRET_PARAM.test(k) && val.length >= 16) return true;
  return false;
}

function hasSecretInBlock(body) {
  for (const m of String(body || "").matchAll(/[a-z][a-z0-9+.-]*:\/\/(?:[^\s)<>"'`\/]*\[[^\]\s]+\][^\s)<>"'\]`]*|[^\s)<>"'\]`]+)/gi)) {
    const clean = m[0].replace(/[.,;:!?'")\]`]+$/, "");
    try {
      const u = new URL(clean);
      if (u.username || u.password) return true;
      const pairs = [...u.searchParams, ...(u.hash.includes("=") ? new URLSearchParams(u.hash.slice(1)) : [])];
      if (pairs.some(([k, v]) => isSecretParam(k, v))) return true;
    } catch {}
  }
  return SECRET_ASSIGN.test(String(body || ""));
}

export function checkAppendix(markdown) {
  const text = String(markdown).replace(/\r\n/g, "\n");
  const maskedAll = maskFences(text);
  const top = [...maskedAll.matchAll(/^(#{1,6})\s+replication appendix\b.*$/gim)][0];
  if (!top) return { ok: false, complete: false, missing: ["the Replication appendix heading"], warnings: [] };
  const level = top[1].length;
  const after = text.slice(top.index + top[0].length);
  const maskedAfter = maskedAll.slice(top.index + top[0].length);
  const end = maskedAfter.search(new RegExp("^#{1," + level + "}\\s", "m"));
  const topLine = text.slice(0, top.index).split("\n").length;
  const appendix = end >= 0 ? after.slice(0, end) : after;
  const maskedAppendix = end >= 0 ? maskedAfter.slice(0, end) : maskedAfter;
  const subs = sections(appendix, level + 1, topLine);
  const missing = [];
  const warnings = [];
  if (hasSecretInBlock(top[0])) missing.push("a Replication appendix heading (line " + topLine + ") without credentials, tokens, or login URLs");
  const firstSub = maskedAppendix.search(new RegExp("^#{" + (level + 1) + "}\\s", "m"));
  const header = firstSub >= 0 ? appendix.slice(0, firstSub) : appendix;
  if (!/access/i.test(header)) missing.push("an Access required line in the header");
  if (!hasValidSnapshotDate(header)) missing.push("a snapshot date in the header (a real date, such as 2026-03-31)");
  if (hasSecretInBlock(header)) missing.push("an appendix header without credentials, tokens, or login URLs");
  const found = {};
  for (const p of PARTS) {
    const s = subs.find((x) => p.heading.test(x.title));
    found[p.key] = s;
    if (!s) missing.push("a section for " + p.label);
  }
  if (found.definitions) {
    if (!/outcome sensitivity/i.test(found.definitions.body)) missing.push("an Outcome sensitivity line under definitions");
    if (hasSecretInBlock(found.definitions.body)) missing.push("a definitions section without credentials, tokens, or login URLs");
  }
  if (found.queries) {
    const blocks = codeBlocks(found.queries.body);
    if (!blocks.length) missing.push("at least one query in a code block");
    blocks.forEach((b, i) => {
      if (!hasExecutableContent(b.body)) missing.push("query block " + (i + 1) + " with an executable query (the block is empty or comments only)");
      else if (hasPlaceholder(b.body)) missing.push("query block " + (i + 1) + " exactly as it ran (it looks paraphrased or elided)");
      if (hasSecretInBlock(b.body)) missing.push("query block " + (i + 1) + " without credentials, tokens, or login URLs");
    });
    if (hasSecretInBlock(maskFences(found.queries.body))) missing.push("queries prose without credentials, tokens, or login URLs");
  }
  if (found.arithmetic) {
    const blocks = codeBlocks(found.arithmetic.body);
    if (!blocks.length) missing.push("the derivation in a code block");
    else if (!blocks.some((b) => /^[A-Z][A-Z0-9_]{2,}\s*=/m.test(b.body))) warnings.push("the derivation has no named constants (NAME = value)");
    if (hasSecretInBlock(found.arithmetic.body)) missing.push("an arithmetic section without credentials, tokens, or login URLs");
  }
  if (found.rebuild) {
    const blocks = codeBlocks(found.rebuild.body);
    if (!blocks.length) missing.push("the rebuild command in a code block");
    blocks.forEach((b, i) => {
      if (!hasExecutableContent(b.body)) missing.push("rebuild block " + (i + 1) + " with a runnable command (the block is empty or comments only)");
      else if (hasPlaceholder(b.body, { checkCmdPlaceholder: true })) missing.push("rebuild block " + (i + 1) + " with a literal command (replace placeholders)");
      if (hasSecretInBlock(b.body)) missing.push("rebuild block " + (i + 1) + " without credentials, tokens, or login URLs");
    });
    if (hasSecretInBlock(maskFences(found.rebuild.body))) missing.push("rebuild prose without credentials, tokens, or login URLs");
  }
  if (found.drift && hasSecretInBlock(found.drift.body)) missing.push("a drift and limits section without credentials, tokens, or login URLs");
  const maskedLines = maskedAppendix.split("\n");
  const rawLines = appendix.split("\n");
  for (let i = 0; i < maskedLines.length; i++) {
    if (/^#{1,6}\s+/.test(maskedLines[i]) && hasSecretInBlock(rawLines[i])) {
      missing.push("appendix heading at line " + (topLine + i) + " without credentials, tokens, or login URLs");
    }
  }
  for (const s of subs) {
    if (!Object.values(found).includes(s) && hasSecretInBlock(s.body)) {
      missing.push("appendix section at line " + s.line + " without credentials, tokens, or login URLs");
    }
  }
  const complete = missing.length === 0;
  return { ok: complete, complete, missing, warnings };
}

function main() {
  const file = process.argv[2];
  if (!file) { console.error("usage: check-appendix.mjs <document.md>"); process.exit(2); }
  const r = checkAppendix(readFileSync(file, "utf8"));
  console.log(JSON.stringify({ file, ...r }, null, 2));
  process.exit(r.complete ? 0 : 3);
}

const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  try { main(); } catch (e) { console.error(e.message); process.exit(1); }
}
