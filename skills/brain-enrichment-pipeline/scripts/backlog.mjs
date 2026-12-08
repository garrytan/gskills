#!/usr/bin/env node
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readEnv } from "../../../lib/env.mjs";
import { scanLine } from "../../../lib/privacy-check.mjs";

const FOLDERS = { person: "people", company: "companies", concept: "concepts", project: "projects" };
export const slugify = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/['’]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
export const enabledMarkerPath = (backlogPath) => join(dirname(backlogPath), "enabled");

export function read(path) {
  if (!existsSync(path)) return { entries: [], corrupt: [], raw: [] };
  const entries = [], corrupt = [], raw = [];
  readFileSync(path, "utf8").split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    try { entries.push(JSON.parse(line)); } catch { corrupt.push(i + 1); raw.push(line); }
  });
  return { entries, corrupt, raw };
}

const write = (path, entries, raw = []) => { const lines = [...entries.map((e) => JSON.stringify(e)), ...raw]; const tmp = path + ".tmp-" + process.pid; writeFileSync(tmp, lines.join("\n") + (lines.length ? "\n" : ""), { mode: 0o600 }); renameSync(tmp, path); };

function locked(path, fn) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = path + ".lock", until = Date.now() + 10000;
  for (;;) {
    try { closeSync(openSync(lock, "wx")); break; } catch (e) {
      if (e.code !== "EEXIST" || Date.now() > until) throw new Error("the backlog is locked by another run (" + lock + "); delete that file if no run is active");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try { return fn(); } finally { rmSync(lock, { force: true }); }
}

export function parseEntity(spec) {
  const i = spec.indexOf(":");
  const type = spec.slice(0, i), rest = spec.slice(i + 1);
  const m = /^(.+):([a-z0-9-]+)$/.exec(rest);
  const name = m ? m[1] : rest, slug = m ? m[2] : "";
  if (i < 1 || !FOLDERS[type] || !name) throw new Error("entity must look like person:Jordan Lee, company:Acme, concept:Network effects or project:Atlas (optionally :slug)");
  const final = slug || slugify(name);
  if (!final) throw new Error("no slug can be made from " + JSON.stringify(name) + "; add one, as in person:" + name + ":their-name");
  return { type, name, slug: final };
}

function endsCut(path) {
  if (!existsSync(path) || statSync(path).size === 0) return false;
  const fd = openSync(path, "r"), last = Buffer.alloc(1);
  try { readSync(fd, last, 0, 1, statSync(path).size - 1); } finally { closeSync(fd); }
  return last[0] !== 10;
}

function assertNoSecrets(fields) {
  for (const [label, value] of fields) {
    if (!value) continue;
    const hits = scanLine(String(value)).filter((r) => r.kind === "secret");
    if (hits.length) throw new Error("refusing to log " + label + ": detected " + hits[0].label + "; redact secrets before capturing");
  }
}

export function setEnabled(path, on) {
  const marker = enabledMarkerPath(path);
  if (on) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(marker, new Date().toISOString() + "\n", { mode: 0o600 });
    return { enabled: true, marker };
  }
  if (existsSync(marker)) rmSync(marker, { force: true });
  return { enabled: false, marker };
}

export function log(path, { source, summary, ref, entities = [], query, dataHash, passive = false, now = new Date() }) {
  if (!source || !summary) throw new Error("log needs --source and --summary");
  if (passive && !existsSync(enabledMarkerPath(path))) return { skipped: "passive capture is disabled (run backlog.mjs enable after user opt-in)" };
  assertNoSecrets([["--source", source], ["--summary", summary], ["--ref", ref], ["--query", query], ["--data-hash", dataHash], ...entities.flatMap((e) => [["--entity name", e.name], ["--entity slug", e.slug]])]);
  if (dataHash !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(String(dataHash))) throw new Error("--data-hash must be an alphanumeric hash string (e.g. 64-hex SHA-256)");
  return locked(path, () => {
    const { entries } = read(path);
    if (dataHash && entries.some((e) => e.data_hash === dataHash && now - new Date(e.ts) < 86400000)) return { skipped: "same data logged in the last 24 hours" };
    const ts = now.toISOString();
    const entry = { id: createHash("sha256").update(ts + source + summary + (ref || "")).digest("hex").slice(0, 12), ts, source, ...(ref ? { ref } : {}), summary, entities, ...(query ? { query } : {}), ...(dataHash ? { data_hash: dataHash } : {}), processed: false, processed_at: null };
    appendFileSync(path, (endsCut(path) ? "\n" : "") + JSON.stringify(entry) + "\n", { mode: 0o600 });
    return { logged: entry.id };
  });
}

export function pending(path, brain) {
  const groups = new Map();
  for (const e of read(path).entries.filter((x) => !x.processed)) {
    const handled = new Set(Array.isArray(e.handled_entities) ? e.handled_entities : []);
    const ents = e.entities?.length ? e.entities : [{ type: "unsorted", name: "(no entity)", slug: "" }];
    for (const ent of ents) {
      const k = ent.type + ":" + ent.slug;
      if (handled.has(k)) continue;
      if (!groups.has(k)) groups.set(k, { ...ent, page: FOLDERS[ent.type] ? FOLDERS[ent.type] + "/" + ent.slug + ".md" : null, ids: [], summaries: [] });
      const g = groups.get(k);
      const provenance = e.ref ? e.source + ", " + e.ts.slice(0, 10) + ", " + e.ref : e.source + ", " + e.ts.slice(0, 10);
      if (!g.ids.includes(e.id)) { g.ids.push(e.id); g.summaries.push("[" + provenance + "] " + e.summary); }
    }
  }
  return [...groups.values()].map((g) => ({ ...g, exists: brain && g.page ? existsSync(join(brain, g.page)) : null })).sort((a, b) => b.ids.length - a.ids.length);
}

export function done(path, ids, { pages = [], entity = null, skipReason = null, now = new Date() } = {}) {
  let entityKey = null;
  if (entity) {
    const parsed = parseEntity(entity);
    entityKey = parsed.type + ":" + parsed.slug;
  }
  return locked(path, () => {
    const { entries, raw } = read(path);
    let n = 0;
    let partial = 0;
    let matchedEntity = false;
    for (const e of entries) {
      if (!ids.includes(e.id) || e.processed) continue;
      if (entityKey) {
        const hasEnt = Array.isArray(e.entities) && e.entities.some((ent) => ent.type + ":" + ent.slug === entityKey);
        if (!hasEnt) continue;
        matchedEntity = true;
      }
      if (pages.length) {
        const merged = [...new Set([...(Array.isArray(e.pages_written) ? e.pages_written : []), ...pages])];
        e.pages_written = merged;
      }
      if (skipReason) e.skip_reason = skipReason;
      if (entityKey && Array.isArray(e.entities) && e.entities.length > 0) {
        const handled = new Set(Array.isArray(e.handled_entities) ? e.handled_entities : []);
        handled.add(entityKey);
        e.handled_entities = [...handled];
        const remaining = e.entities.filter((ent) => !handled.has(ent.type + ":" + ent.slug));
        if (remaining.length > 0) { partial++; continue; }
      }
      e.processed = true;
      e.processed_at = now.toISOString();
      n++;
    }
    if (entityKey && !matchedEntity) throw new Error("entity " + entityKey + " not found on any targeted open entry");
    write(path, entries, raw);
    return partial ? { marked: n, partial } : { marked: n };
  });
}

export function rotate(path, { days = 30, now = new Date() } = {}) {
  if (typeof days !== "number" || !Number.isFinite(days) || days < 0) throw new Error("--days must be a non-negative number");
  return locked(path, () => {
    const { entries, raw } = read(path);
    const cutoff = now.getTime() - days * 86400000;
    const keep = [], old = [];
    for (const e of entries) (e.processed && new Date(e.processed_at || e.ts).getTime() < cutoff ? old : keep).push(e);
    if (old.length) appendFileSync(path.replace(/\.jsonl$/, "") + "-archive-" + now.toISOString().slice(0, 7) + ".jsonl", old.map((e) => JSON.stringify(e)).join("\n") + "\n", { mode: 0o600 });
    write(path, keep, raw);
    return { archived: old.length, kept: keep.length };
  });
}

export function check(path, { now = new Date() } = {}) {
  const { entries, corrupt } = read(path);
  const open = entries.filter((e) => !e.processed);
  const oldest = open.reduce((m, e) => Math.min(m, new Date(e.ts).getTime()), Infinity);
  return { entries: entries.length, unprocessed: open.length, corruptLines: corrupt, oldestUnprocessedHours: open.length ? Math.round((now.getTime() - oldest) / 3600000) : 0, passiveEnabled: existsSync(enabledMarkerPath(path)) };
}

export function main(argv = process.argv.slice(2), { env = process.env, now = new Date() } = {}) {
  const [cmd, ...rest] = argv;
  const opt = (name) => {
    const i = rest.indexOf(name);
    if (i === -1) return undefined;
    const v = rest[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(name + " requires a value");
    rest.splice(i, 2);
    return v;
  };
  const flag = (name) => { const i = rest.indexOf(name); if (i === -1) return false; rest.splice(i, 1); return true; };
  const all = (name) => { const out = []; let v; while ((v = opt(name)) !== undefined) out.push(v); return out; };
  const assertNoFlags = (allowPositional = false) => {
    const bad = rest.find((a) => a.startsWith("--"));
    if (bad) throw new Error("unknown option " + bad);
    if (!allowPositional && rest.length) throw new Error("unexpected argument " + rest[0]);
  };
  try {
    const path = opt("--log") || join(readEnv("GSKILLS_HOME", { env }) ?? join(homedir(), ".gskills"), "enrichment", "backlog.jsonl");
    let out;
    if (cmd === "enable") { assertNoFlags(false); out = setEnabled(path, true); }
    else if (cmd === "disable") { assertNoFlags(false); out = setEnabled(path, false); }
    else if (cmd === "status") { assertNoFlags(false); out = { enabled: existsSync(enabledMarkerPath(path)), marker: enabledMarkerPath(path), backlog: path }; }
    else if (cmd === "log") {
      const passive = flag("--passive");
      const source = opt("--source"), summary = opt("--summary"), ref = opt("--ref"), query = opt("--query"), dataHash = opt("--data-hash"), entities = all("--entity").map(parseEntity);
      assertNoFlags(false);
      out = log(path, { source, summary, ref, query, dataHash, entities, passive, now });
    } else if (cmd === "pending") {
      const brain = opt("--brain") || readEnv("BRAIN_DIR", { env });
      assertNoFlags(false);
      out = pending(path, brain);
    } else if (cmd === "done") {
      const pages = (opt("--pages") || "").split(",").filter(Boolean);
      const entity = opt("--entity") || null;
      const skipReason = opt("--skip-reason") || null;
      assertNoFlags(true);
      if (!rest.length) throw new Error("done needs at least one entry id");
      out = done(path, rest, { pages, entity, skipReason, now });
    } else if (cmd === "rotate") {
      const rawDays = opt("--days");
      assertNoFlags(false);
      const days = rawDays === undefined ? 30 : Number(rawDays);
      if (rawDays !== undefined && (!/^\d+(?:\.\d+)?$/.test(rawDays) || !Number.isFinite(days))) throw new Error("--days must be a non-negative number");
      out = rotate(path, { days, now });
    } else if (cmd === "check") {
      assertNoFlags(false);
      out = check(path, { now });
    } else {
      console.error("usage: backlog.mjs enable | disable | status | log --source <name> --summary <text> [--ref <url-or-id>] [--query <q>] [--data-hash <sha>] [--passive] [--entity type:Name[:slug]]... | pending [--brain <dir>] | done <id>... [--entity type:NameOrSlug] [--pages a.md,b.md] [--skip-reason <why>] | rotate [--days 30] | check   (all take --log <file>)");
      return 2;
    }
    console.log(JSON.stringify(out, null, 2));
    return 0;
  } catch (e) { console.error(e.message); return 2; }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) process.exitCode = main();
