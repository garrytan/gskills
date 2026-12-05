#!/usr/bin/env node
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readEnv } from "../../../lib/env.mjs";

const FOLDERS = { person: "people", company: "companies", concept: "concepts", project: "projects" };
export const slugify = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/['’]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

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
  mkdirSync(dirname(path), { recursive: true });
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

export function log(path, { source, summary, entities = [], query, dataHash, now = new Date() }) {
  if (!source || !summary) throw new Error("log needs --source and --summary");
  return locked(path, () => {
  const { entries } = read(path);
  if (dataHash && entries.some((e) => e.data_hash === dataHash && now - new Date(e.ts) < 86400000)) return { skipped: "same data logged in the last 24 hours" };
  const ts = now.toISOString();
  const entry = { id: createHash("sha256").update(ts + source + summary).digest("hex").slice(0, 12), ts, source, summary, entities, ...(query ? { query } : {}), ...(dataHash ? { data_hash: dataHash } : {}), processed: false, processed_at: null };
  appendFileSync(path, (endsCut(path) ? "\n" : "") + JSON.stringify(entry) + "\n", { mode: 0o600 });
  return { logged: entry.id };
  });
}

export function pending(path, brain) {
  const groups = new Map();
  for (const e of read(path).entries.filter((x) => !x.processed)) {
    for (const ent of e.entities?.length ? e.entities : [{ type: "unsorted", name: "(no entity)", slug: "" }]) {
      const k = ent.type + ":" + ent.slug;
      if (!groups.has(k)) groups.set(k, { ...ent, page: FOLDERS[ent.type] ? FOLDERS[ent.type] + "/" + ent.slug + ".md" : null, ids: [], summaries: [] });
      const g = groups.get(k);
      if (!g.ids.includes(e.id)) { g.ids.push(e.id); g.summaries.push("[" + e.source + ", " + e.ts.slice(0, 10) + "] " + e.summary); }
    }
  }
  return [...groups.values()].map((g) => ({ ...g, exists: brain && g.page ? existsSync(join(brain, g.page)) : null })).sort((a, b) => b.ids.length - a.ids.length);
}

export function done(path, ids, { pages = [], now = new Date() } = {}) {
  return locked(path, () => {
  const { entries, raw } = read(path);
  let n = 0;
  for (const e of entries) if (ids.includes(e.id) && !e.processed) { e.processed = true; e.processed_at = now.toISOString(); if (pages.length) e.pages_written = pages; n++; }
  write(path, entries, raw);
  return { marked: n };
  });
}

export function rotate(path, { days = 30, now = new Date() } = {}) {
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
  return { entries: entries.length, unprocessed: open.length, corruptLines: corrupt, oldestUnprocessedHours: open.length ? Math.round((now.getTime() - oldest) / 3600000) : 0 };
}

export function main(argv = process.argv.slice(2), { env = process.env, now = new Date() } = {}) {
  const [cmd, ...rest] = argv;
  const opt = (name) => { const i = rest.indexOf(name); return i === -1 ? undefined : rest.splice(i, 2)[1]; };
  const all = (name) => { const out = []; let v; while ((v = opt(name)) !== undefined) out.push(v); return out; };
  const path = opt("--log") || join(readEnv("GSKILLS_HOME", { env }) ?? join(homedir(), ".gskills"), "enrichment", "backlog.jsonl");
  try {
    let out;
    if (cmd === "log") out = log(path, { source: opt("--source"), summary: opt("--summary"), query: opt("--query"), dataHash: opt("--data-hash"), entities: all("--entity").map(parseEntity), now });
    else if (cmd === "pending") out = pending(path, opt("--brain") || readEnv("BRAIN_DIR", { env }));
    else if (cmd === "done") { const pages = (opt("--pages") || "").split(",").filter(Boolean); out = done(path, rest, { pages, now }); }
    else if (cmd === "rotate") out = rotate(path, { days: Number(opt("--days") || 30), now });
    else if (cmd === "check") out = check(path, { now });
    else { console.error("usage: backlog.mjs log --source <name> --summary <text> [--entity type:Name[:slug]]... | pending | done <id>... [--pages a.md,b.md] | rotate [--days 30] | check   (all take --log <file>)"); return 2; }
    console.log(JSON.stringify(out, null, 2));
    return 0;
  } catch (e) { console.error(e.message); return 2; }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) process.exitCode = main();
