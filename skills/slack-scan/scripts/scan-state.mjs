#!/usr/bin/env node
// Keeps the state behind the Slack digest: which channel pages are new since
// the last scan, and which messages the user already dismissed, so a
// dismissed message is not raised again. Reads the Slack pages GBrain's slack
// source writes; it never talks to Slack.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyRunResult,
  cursorKeyForConnection,
  formatUnavailableStderr,
  makeScriptRunner,
  SKILL_EXIT_UNAVAILABLE,
} from "../../../lib/gbrain-bin.mjs";

const DAY = 86_400_000;
const CLOCK_SKEW_MS = 60_000;
const shellWord = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'");
const KEEP_DISMISSED_DAYS = 60;
const KEEP_SHOWN_DAYS = 14;
const HEX16 = /^[a-f0-9]{16}$/;

export const statePath = (env = process.env, scope = null) => {
  const home = (env === process.env ? process.env.GSKILLS_HOME : env?.GSKILLS_HOME)?.trim() || join(homedir(), ".gskills");
  let baseName = "slack-scan.json";
  if (scope != null) {
    const raw = String(scope).trim();
    if (!raw) throw new Error("--scope cannot be empty");
    const slug = raw.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);
    const hash = createHash("sha256").update(raw).digest("hex").slice(0, 12);
    const suffix = slug ? slug + "-" + hash : hash;
    baseName = "slack-scan-" + suffix + ".json";
  }
  return join(home, "skill-state", cursorKeyForConnection(baseName, null, env));
};

export function itemKey(channel, text, { id = null, anchor = null } = {}) {
  const ch = String(channel).trim();
  if (id && String(id).trim()) {
    return createHash("sha256").update(ch + "\nid:" + String(id).trim()).digest("hex").slice(0, 16);
  }
  const preserved = String(text)
    .replace(/<[@#!]([A-Za-z0-9]+)[^>]*>/g, " $1 ")
    .replace(/<(https?:\/\/[^|>]+)(?:\|([^>]*))?>/gi, " $1 $2 ")
    .replace(/<[^>]*>/g, " ");
  const words = preserved.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const anchorPart = anchor && String(anchor).trim() ? "\nanchor:" + String(anchor).trim() : "";
  return createHash("sha256").update(ch + anchorPart + "\n" + words).digest("hex").slice(0, 16);
}

export function legacyItemKey(channel, text) {
  const ch = String(channel).trim();
  const words = String(text)
    .replace(/<[@#!]([A-Za-z0-9]+)[^>]*>/g, " $1 ")
    .replace(/<[^>]*>/g, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return createHash("sha256").update(ch + "\n" + words).digest("hex").slice(0, 16);
}

export function itemKeys(channel, text, { id = null, anchor = null } = {}) {
  const primary = itemKey(channel, text, { id, anchor });
  if (id && String(id).trim()) return [primary];
  const legacy = legacyItemKey(channel, text);
  return legacy === primary ? [primary] : [primary, legacy];
}

export function parsePreciseIso(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  const m = /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
  if (!m) {
    const ms = Date.parse(s.replace(/(\.\d{3})\d+/, "$1"));
    return Number.isNaN(ms) ? null : { ms, subNs: 0 };
  }
  const frac = (m[2] || "").slice(0, 9).padEnd(9, "0");
  const tz = m[3] || "Z";
  const baseMs = Date.parse(m[1].replace(" ", "T") + "." + frac.slice(0, 3) + tz);
  if (Number.isNaN(baseMs)) return null;
  return { ms: baseMs, subNs: Number(frac.slice(3)) };
}

function cmpPreciseIso(a, b) {
  if (a.ms !== b.ms) return a.ms < b.ms ? -1 : 1;
  if (a.subNs !== b.subNs) return a.subNs < b.subNs ? -1 : 1;
  return 0;
}

function cmpAscii(a, b) {
  const sa = String(a ?? ""), sb = String(b ?? "");
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function validEntry(entry) {
  return Boolean(
    entry &&
    typeof entry === "object" &&
    !Array.isArray(entry) &&
    typeof entry.key === "string" &&
    HEX16.test(entry.key) &&
    typeof entry.at === "string" &&
    !Number.isNaN(Date.parse(entry.at))
  );
}

// A state file that exists but can't be parsed or has an invalid schema is an
// error, never an empty state: overwriting it would forget every dismissal.
export function load(path) {
  if (!existsSync(path)) return { last_scan: null, dismissed: [], shown: [] };
  const s = JSON.parse(readFileSync(path, "utf8"));
  if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("state must be a JSON object");
  if (s.last_scan !== undefined && s.last_scan !== null) {
    if (typeof s.last_scan !== "string" || Number.isNaN(Date.parse(s.last_scan.replace(/(\.\d{3})\d+/, "$1")))) {
      throw new Error("invalid last_scan");
    }
  }
  if (s.last_slug !== undefined && typeof s.last_slug !== "string") throw new Error("invalid last_slug");
  if (s.dismissed !== undefined && !Array.isArray(s.dismissed)) throw new Error("dismissed must be an array");
  if (s.shown !== undefined && !Array.isArray(s.shown)) throw new Error("shown must be an array");
  const dismissed = s.dismissed ?? [];
  const shown = s.shown ?? [];
  if (dismissed.some((e) => !validEntry(e))) throw new Error("invalid dismissed entry");
  if (shown.some((e) => !validEntry(e))) throw new Error("invalid shown entry");
  return {
    last_scan: s.last_scan ?? null,
    ...(typeof s.last_slug === "string" ? { last_slug: s.last_slug } : {}),
    dismissed,
    shown,
  };
}

export function save(path, state, nowMs) {
  const kept = state.dismissed.filter((d) => nowMs - Date.parse(d.at) < KEEP_DISMISSED_DAYS * DAY);
  const shown = (state.shown ?? []).filter((d) => nowMs - Date.parse(d.at) < KEEP_SHOWN_DAYS * DAY);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify({ ...state, dismissed: kept, shown }, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

// dismiss, shown and done read, change and write the state file, so two at
// once could lose an update; each holds a lock file from its read to its write.
function locked(path, write, fn) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = path + ".lock";
  let held = false;
  for (let i = 0; i < 40 && !held; i++) {
    try { writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 }); held = true; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let stale = false;
      try { stale = Date.now() - statSync(lock).mtimeMs > 60_000; } catch {}
      if (stale) { write(JSON.stringify({ ok: false, problem: "a lock over a minute old is in the way, probably left by a run that crashed; nothing was changed. If no scan is running, delete the lock file and try again", path: lock })); return 1; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  if (!held) { write(JSON.stringify({ ok: false, problem: "another run is changing the state file; nothing was changed, try again", path })); return 1; }
  try { return fn(); } finally { rmSync(lock, { force: true }); }
}

const USAGE = "usage: scan-state.mjs [--scope <id>] pages [--pages-file <json>] | key <channel-id> [--id <native-id> | --id <slot> --file <file> | --file <file>] [--anchor <anchor>] [--with-legacy] | check <key[,legacy]>... | shown <key>... | dismiss <key>... [--why <reason>] | done --until <time> [--after-slug <slug>]";

export function main(argv = process.argv.slice(2), { run, env = process.env, nowMs = Date.now(), write = (s) => process.stdout.write(s + "\n"), writeErr = (s) => process.stderr.write(s + "\n"), readStdin = () => readFileSync(0, "utf8") } = {}) {
  const exec = run ?? makeScriptRunner({ env });
  if (argv.includes("-h") || argv.includes("--help")) {
    write(USAGE);
    return 0;
  }
  const args = [...argv];
  let scope = null;
  const si = args.indexOf("--scope");
  if (si >= 0) {
    scope = args[si + 1];
    if (!scope || !String(scope).trim() || scope.startsWith("-")) { write("--scope requires a non-empty workspace or brain identifier"); return 2; }
    args.splice(si, 2);
  }
  const [cmd, ...rest] = args;
  if (cmd === "key") {
    let channel = null, file = null, id = null, anchor = null, withLegacy = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--file") { file = rest[++i]; if (!file || file.startsWith("-")) { write(USAGE); return 2; } }
      else if (rest[i] === "--id") { id = rest[++i]; if (!id || id.startsWith("-")) { write(USAGE); return 2; } }
      else if (rest[i] === "--anchor") { anchor = rest[++i]; if (!anchor || anchor.startsWith("-")) { write(USAGE); return 2; } }
      else if (rest[i] === "--with-legacy") { withLegacy = true; }
      else if (!rest[i].startsWith("-") && !channel) channel = rest[i];
      else { write(USAGE); return 2; }
    }
    if (!channel) { write(USAGE); return 2; }
    let text = "";
    if (!id) {
      try { text = file ? readFileSync(file, "utf8") : readStdin(); } catch { write("could not read the message text"); return 1; }
      if (!String(text).trim()) { write("message text cannot be empty when --id is omitted (pass --file or pipe text on stdin)"); return 2; }
    } else if (file) {
      try { text = readFileSync(file, "utf8"); } catch { write("could not read the message text"); return 1; }
      // Explicit composite form (--id <slot> --file <file>) combines slot id with body hash so same-minute messages never collide.
      id = id + "|" + createHash("sha256").update(text.trim()).digest("hex").slice(0, 8);
    }
    const keys = itemKeys(channel, text, { id, anchor });
    if (withLegacy) {
      write(keys.join(","));
    } else {
      let chosen = keys[0];
      if (keys.length > 1) {
        try {
          const st = load(statePath(env, scope));
          const active = new Set([
            ...st.dismissed.filter((d) => nowMs - Date.parse(d.at) < KEEP_DISMISSED_DAYS * DAY),
            ...st.shown.filter((d) => nowMs - Date.parse(d.at) < KEEP_SHOWN_DAYS * DAY),
          ].map((d) => d.key));
          if (!active.has(keys[0]) && active.has(keys[1])) chosen = keys[1];
        } catch {}
      }
      write(chosen);
    }
    return 0;
  }
  let path;
  try { path = statePath(env, scope); } catch (e) { write(e.message); return 2; }
  const step = () => withState(cmd, rest, path, { exec, nowMs, write, writeErr, scope });
  return ["dismiss", "shown", "done"].includes(cmd) ? locked(path, write, step) : step();
}

function withState(cmd, rest, path, { exec, nowMs, write, writeErr, scope }) {
  let state;
  try { state = load(path); } catch { write(JSON.stringify({ ok: false, problem: "the state file exists but can't be read or has an invalid schema; fix or move it, nothing was changed", path })); return 1; }
  const live = state.dismissed.filter((d) => nowMs - Date.parse(d.at) < KEEP_DISMISSED_DAYS * DAY);
  const scopeFlag = scope ? " --scope " + shellWord(scope) : "";
  if (cmd === "pages") {
    let pagesFile = null;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--pages-file") {
        pagesFile = rest[++i];
        if (!pagesFile || pagesFile.startsWith("-")) { write("--pages-file requires a path"); return 2; }
      } else {
        write("unknown option for pages: " + rest[i]);
        return 2;
      }
    }
    const since = state.last_scan ?? new Date(nowMs - DAY).toISOString();
    let rows = null;
    let fileMeta = null;
    if (pagesFile) {
      let parsed = null;
      try { parsed = JSON.parse(readFileSync(pagesFile, "utf8")); } catch { write(JSON.stringify({ ok: false, problem: "could not read valid JSON from --pages-file" })); return 1; }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray(parsed.pages)) {
        fileMeta = {
          complete: typeof parsed.complete === "boolean" ? parsed.complete : null,
          limit: Number.isInteger(parsed.limit) && parsed.limit > 0 ? parsed.limit : null,
          fetchedAt: typeof parsed.fetched_at === "string" && !Number.isNaN(Date.parse(parsed.fetched_at)) ? parsed.fetched_at : null,
          order: typeof parsed.order === "string" ? parsed.order.toLowerCase() : null,
          rawCount: parsed.pages.length,
        };
        rows = parsed.pages;
      } else if (Array.isArray(parsed)) {
        fileMeta = { complete: null, limit: null, fetchedAt: null, order: null, rawCount: parsed.length };
        rows = parsed;
      }
      if (Array.isArray(rows)) {
        const sinceTs = parsePreciseIso(since);
        for (const p of rows) {
          const ts = p?.updated_at_iso ?? p?.updated_at;
          if (!ts || !parsePreciseIso(String(ts))) {
            write(JSON.stringify({ ok: false, problem: "every row in --pages-file must carry a valid updated_at timestamp; refusing to advance cursor on unparseable timestamps" }));
            return 1;
          }
        }
        rows = rows
          .filter((p) => {
            const pTs = parsePreciseIso(String(p.updated_at_iso ?? p.updated_at));
            const cmp = cmpPreciseIso(pTs, sinceTs);
            if (cmp > 0) return true;
            if (cmp === 0 && state.last_slug && typeof p.slug === "string") return cmpAscii(p.slug, state.last_slug) > 0;
            return !state.last_slug && cmp >= 0;
          })
          .sort((a, b) => {
            const cmp = cmpPreciseIso(parsePreciseIso(String(a.updated_at_iso ?? a.updated_at)), parsePreciseIso(String(b.updated_at_iso ?? b.updated_at)));
            if (cmp !== 0) return cmp;
            return cmpAscii(a?.slug ?? "", b?.slug ?? "");
          })
          .slice(0, 100);
      }
    } else {
      const r = exec("gbrain", ["list", "--type", "slack", "--updated-after", since, ...(state.last_slug ? ["--updated-after-slug", state.last_slug] : []), "--sort", "updated_asc", "--limit", "100", "--json"]);
      try { rows = r.code === 0 ? JSON.parse(r.out) : null; } catch {}
      if (!Array.isArray(rows)) {
        const refusal = classifyRunResult(r);
        if (refusal.unavailable) {
          const problem = r.code === 127 && (refusal.code === "launcher_missing" || refusal.code === "GSKILLS_GBRAIN_MISSING")
            ? "GBrain is not installed"
            : refusal.message;
          write(JSON.stringify({ ok: false, problem, code: refusal.code, kind: refusal.kind, ...(refusal.fixLine ? { fix: refusal.fixLine } : {}) }));
          writeErr(formatUnavailableStderr(refusal));
          return SKILL_EXIT_UNAVAILABLE;
        }
        write(JSON.stringify({ ok: false, problem: "GBrain could not list Slack pages" }));
        return 1;
      }
    }
    if (!Array.isArray(rows)) { write(JSON.stringify({ ok: false, problem: "pages list must be a JSON array" })); return 1; }
    const last = rows[rows.length - 1];
    const lastTs = last?.updated_at_iso ?? last?.updated_at ?? null;
    const hitLimit = fileMeta
      ? (fileMeta.complete === false || (fileMeta.complete !== true && fileMeta.limit != null && fileMeta.rawCount >= fileMeta.limit) || rows.length >= 100)
      : rows.length >= 100;
    if (hitLimit && rows.length > 0 && (!lastTs || typeof last?.slug !== "string" || !last.slug)) {
      write(JSON.stringify({ ok: false, problem: "capped batch is missing continuation timestamp or slug on the last row; refusing to emit cursor" }));
      return 1;
    }
    let nextArgs = null;
    let completeness = undefined;
    let cursorBlocked = null;
    if (fileMeta) {
      const oldestFirst = fileMeta.order === "updated_asc" || fileMeta.order === "asc";
      if (fileMeta.complete === true) {
        if (rows.length >= 100) {
          nextArgs = ["--until", String(lastTs), "--after-slug", String(last.slug)];
          completeness = "truncated";
        } else {
          const until = fileMeta.fetchedAt ?? (lastTs ? String(lastTs) : null);
          nextArgs = until ? ["--until", until] : null;
          completeness = "complete";
        }
      } else if (oldestFirst && rows.length > 0) {
        nextArgs = lastTs && typeof last?.slug === "string" && last.slug ? ["--until", String(lastTs), "--after-slug", String(last.slug)] : null;
        completeness = hitLimit ? "truncated" : "unknown";
      } else {
        // Partial or unknown-completeness export without guaranteed oldest-first contiguity: refuse advancing cursor so omitted older unread pages are never skipped.
        nextArgs = null;
        completeness = hitLimit ? "truncated" : "unknown";
        cursorBlocked = "refusing to emit cursor for partial/unverified --pages-file without order=updated_asc or complete=true (could skip omitted older pages)";
      }
    } else {
      nextArgs = hitLimit ? ["--until", String(lastTs), "--after-slug", String(last.slug)] : ["--until", new Date(nowMs).toISOString()];
    }
    const nextCmd = nextArgs ? nextArgs.map((v, i) => (i % 2 === 0 ? v : shellWord(v))).join(" ") : null;
    const pages = rows.map((p) => {
      const m = /^slack\/([^/]+)\/(\d{4}-\d{2}-\d{2})/.exec(p.slug ?? "");
      const updated = p.updated_at_iso ?? p.updated_at ?? null;
      return { slug: p.slug, channel: m?.[1] ?? null, day: m?.[2] ?? null, title: p.title, ...(updated ? { updated_at: String(updated) } : {}) };
    });
    write(JSON.stringify({
      ok: true,
      since,
      first_scan: !state.last_scan,
      ...(hitLimit ? { truncated: true } : {}),
      ...(completeness ? { completeness } : {}),
      ...(cursorBlocked ? { cursor_blocked: cursorBlocked } : {}),
      pages,
      dismissed: live.length,
      state_path: path,
      after_delivery: nextCmd ? "node " + shellWord(fileURLToPath(import.meta.url)) + scopeFlag + " done " + nextCmd : null,
      after_delivery_args: nextArgs ? [...(scope ? ["--scope", scope] : []), "done", ...nextArgs] : null,
    }, null, 2));
    return 0;
  }
  if (cmd === "check") {
    const groups = rest.map((arg) => arg.split(",").filter(Boolean));
    if (!rest.length || groups.some((g) => !g.length || g.some((k) => !HEX16.test(k)))) {
      write("check needs 16-hex keys (or comma-separated current,legacy key pairs) from: scan-state.mjs key <channel-id>");
      return 2;
    }
    const set = new Set([...live, ...state.shown.filter((d) => nowMs - Date.parse(d.at) < KEEP_SHOWN_DAYS * DAY)].map((d) => d.key));
    write(JSON.stringify(Object.fromEntries(groups.map((g) => [g[0], g.some((k) => set.has(k))]))));
    return 0;
  }
  if (cmd === "dismiss") {
    const keys = [];
    let why = "";
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--why") {
        const v = rest[++i];
        if (!v || v.startsWith("-")) { write("--why requires a non-empty reason"); return 2; }
        why = String(v).slice(0, 200);
      } else if (rest[i].startsWith("-")) {
        write("unknown option for dismiss: " + rest[i]);
        return 2;
      } else {
        keys.push(rest[i]);
      }
    }
    if (!keys.length || keys.some((k) => !HEX16.test(k))) { write("dismiss needs one or more 16-hex keys from: scan-state.mjs key"); return 2; }
    const at = new Date(nowMs).toISOString();
    const keySet = new Set(keys);
    const dismissed = state.dismissed.filter((d) => !keySet.has(d.key));
    for (const key of keys) dismissed.push({ key, at, ...(why ? { why } : {}) });
    save(path, { ...state, dismissed }, nowMs);
    write("dismissed " + keys.join(" "));
    return 0;
  }
  if (cmd === "shown") {
    if (!rest.length || rest.some((k) => !HEX16.test(k))) { write("shown needs the keys of the items the digest raised"); return 2; }
    const at = new Date(nowMs).toISOString();
    save(path, { ...state, shown: [...state.shown.filter((d) => !rest.includes(d.key)), ...rest.map((key) => ({ key, at }))] }, nowMs);
    write("recorded " + rest.length + " shown");
    return 0;
  }
  if (cmd === "done") {
    let until = undefined, slug = undefined;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--until") { until = rest[++i]; if (!until || until.startsWith("-")) { write("--until requires a timestamp"); return 2; } }
      else if (rest[i] === "--after-slug") { slug = rest[++i]; if (!slug || slug.startsWith("-")) { write("--after-slug requires a slug"); return 2; } }
      else { write("unknown option for done: " + rest[i]); return 2; }
    }
    const untilTs = parsePreciseIso(String(until ?? ""));
    if (!untilTs || untilTs.ms > nowMs + CLOCK_SKEW_MS) { write("done needs --until <time>, the value the pages command printed"); return 2; }
    if (state.last_scan) {
      const prevTs = parsePreciseIso(String(state.last_scan));
      if (prevTs) {
        const cmp = cmpPreciseIso(untilTs, prevTs);
        if (cmp < 0) { write("refusing backwards cursor move: --until (" + until + ") is earlier than current cursor (" + state.last_scan + ")"); return 2; }
        if (cmp === 0 && state.last_slug && slug && cmpAscii(slug, state.last_slug) < 0) {
          write("refusing backwards cursor slug: --after-slug (" + slug + ") precedes current (" + state.last_slug + ")");
          return 2;
        }
      }
    }
    const { last_slug, ...rest_ } = state;
    save(path, { ...rest_, last_scan: until, ...(slug ? { last_slug: slug } : {}) }, nowMs);
    write("scan recorded up to " + until + (slug ? " after " + slug : ""));
    return 0;
  }

  write(USAGE);
  return 2;
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isMain()) process.exitCode = main();
