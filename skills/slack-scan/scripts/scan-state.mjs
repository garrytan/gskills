#!/usr/bin/env node
// Keeps the state behind the Slack digest: which channel pages are new since
// the last scan, and which messages the user already dismissed, so a
// dismissed message is not raised again. Reads the Slack pages GBrain's slack
// source writes; it never talks to Slack.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readEnv } from "../../../lib/env.mjs";

const DAY = 86_400_000;
const shellWord = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'");
const KEEP_DISMISSED_DAYS = 60;
const KEEP_SHOWN_DAYS = 14;

function defaultRun(cmd, args) {
  try { return { code: 0, out: execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 }) }; }
  catch (e) { return { code: e.code === "ENOENT" ? 127 : typeof e.status === "number" ? e.status : 1, out: String(e.stdout || "") }; }
}

export const statePath = (env = process.env) => join(readEnv("GSKILLS_HOME", { env }) ?? join(homedir(), ".gskills"), "skill-state", "slack-scan.json");

export function itemKey(channel, text) {
  const words = String(text).replace(/<[@#!]([A-Za-z0-9]+)[^>]*>/g, " $1 ").replace(/<[^>]*>/g, " ").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return createHash("sha256").update(String(channel).trim() + "\n" + words).digest("hex").slice(0, 16);
}

// A state file that exists but can't be parsed is an error, never an empty
// state: overwriting it would forget every dismissal.
export function load(path) {
  if (!existsSync(path)) return { last_scan: null, dismissed: [], shown: [] };
  const s = JSON.parse(readFileSync(path, "utf8"));
  return { last_scan: s.last_scan ?? null, ...(typeof s.last_slug === "string" ? { last_slug: s.last_slug } : {}), dismissed: Array.isArray(s.dismissed) ? s.dismissed : [], shown: Array.isArray(s.shown) ? s.shown : [] };
}

export function save(path, state, nowMs) {
  const kept = state.dismissed.filter((d) => nowMs - Date.parse(d.at) < KEEP_DISMISSED_DAYS * DAY);
  const shown = (state.shown ?? []).filter((d) => nowMs - Date.parse(d.at) < KEEP_SHOWN_DAYS * DAY);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify({ ...state, dismissed: kept, shown }, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

// dismiss, shown and done read, change and write the state file, so two at
// once could lose an update; each holds a lock file from its read to its write.
function locked(path, write, fn) {
  mkdirSync(dirname(path), { recursive: true });
  const lock = path + ".lock";
  let held = false;
  for (let i = 0; i < 40 && !held; i++) {
    try { writeFileSync(lock, String(process.pid), { flag: "wx" }); held = true; } catch (e) {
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

export function main(argv = process.argv.slice(2), { run = defaultRun, env = process.env, nowMs = Date.now(), write = (s) => process.stdout.write(s + "\n"), readStdin = () => readFileSync(0, "utf8") } = {}) {
  const [cmd, ...rest] = argv;
  if (cmd === "key") {
    const file = rest[1] === "--file" ? rest[2] : null;
    if (!(rest.length === 1 || (rest.length === 3 && file))) { write("usage: scan-state.mjs key <channel-id> --file <file holding the message text>"); return 2; }
    let text;
    try { text = file ? readFileSync(file, "utf8") : readStdin(); } catch { write("could not read the message text"); return 1; }
    write(itemKey(rest[0], text));
    return 0;
  }
  const path = statePath(env);
  const step = () => withState(cmd, rest, path, { run, nowMs, write });
  return ["dismiss", "shown", "done"].includes(cmd) ? locked(path, write, step) : step();
}

function withState(cmd, rest, path, { run, nowMs, write }) {
  let state;
  try { state = load(path); } catch { write(JSON.stringify({ ok: false, problem: "the state file exists but can't be read; fix or move it, nothing was changed", path })); return 1; }
  const live = state.dismissed.filter((d) => nowMs - Date.parse(d.at) < KEEP_DISMISSED_DAYS * DAY);
  if (cmd === "pages") {
    const since = state.last_scan ?? new Date(nowMs - DAY).toISOString();
    const r = run("gbrain", ["list", "--type", "slack", "--updated-after", since, ...(state.last_slug ? ["--updated-after-slug", state.last_slug] : []), "--sort", "updated_asc", "--limit", "100", "--json"]);
    let rows = null;
    try { rows = r.code === 0 ? JSON.parse(r.out) : null; } catch {}
    if (!Array.isArray(rows)) { write(JSON.stringify({ ok: false, problem: r.code === 127 ? "GBrain is not installed" : "GBrain could not list Slack pages" })); return 1; }
    const last = rows[rows.length - 1];
    const full = rows.length >= 100 && !!(last?.updated_at_iso ?? last?.updated_at);
    const next = full ? "--until " + shellWord(String(last.updated_at_iso ?? last.updated_at)) + " --after-slug " + shellWord(String(last.slug)) : "--until " + new Date(nowMs).toISOString();
    const pages = rows.map((p) => { const m = /^slack\/([^/]+)\/(\d{4}-\d{2}-\d{2})/.exec(p.slug); return { slug: p.slug, channel: m?.[1] ?? null, day: m?.[2] ?? null, title: p.title }; });
    write(JSON.stringify({ ok: true, since, first_scan: !state.last_scan, ...(full ? { truncated: true } : {}), pages, dismissed: live.length, after_delivery: "node " + shellWord(fileURLToPath(import.meta.url)) + " done " + next }, null, 2));
    return 0;
  }
  if (cmd === "check") {
    const set = new Set([...live, ...state.shown.filter((d) => nowMs - Date.parse(d.at) < KEEP_SHOWN_DAYS * DAY)].map((d) => d.key));
    write(JSON.stringify(Object.fromEntries(rest.map((k) => [k, set.has(k)]))));
    return 0;
  }
  if (cmd === "dismiss") {
    const key = rest[0];
    if (!/^[a-f0-9]{16}$/.test(key ?? "")) { write("dismiss needs a key from: scan-state.mjs key <channel> <text>"); return 2; }
    const why = rest.indexOf("--why") >= 0 ? String(rest[rest.indexOf("--why") + 1] ?? "").slice(0, 200) : "";
    const dismissed = state.dismissed.filter((d) => d.key !== key);
    dismissed.push({ key, at: new Date(nowMs).toISOString(), ...(why ? { why } : {}) });
    save(path, { ...state, dismissed }, nowMs);
    write("dismissed " + key);
    return 0;
  }
  if (cmd === "shown") {
    if (!rest.length || rest.some((k) => !/^[a-f0-9]{16}$/.test(k))) { write("shown needs the keys of the items the digest raised"); return 2; }
    const at = new Date(nowMs).toISOString();
    save(path, { ...state, shown: [...state.shown.filter((d) => !rest.includes(d.key)), ...rest.map((key) => ({ key, at }))] }, nowMs);
    write("recorded " + rest.length + " shown");
    return 0;
  }
  if (cmd === "done") {
    const at = (flag) => { const i = rest.indexOf(flag); return i >= 0 ? rest[i + 1] : undefined; };
    const until = at("--until"), slug = at("--after-slug");
    const ms = Date.parse(String(until ?? "").replace(/(\.\d{3})\d+/, "$1"));
    if (Number.isNaN(ms) || ms > nowMs) { write("done needs --until <time>, the value the pages command printed"); return 2; }
    const { last_slug, ...rest_ } = state;
    save(path, { ...rest_, last_scan: until, ...(slug ? { last_slug: slug } : {}) }, nowMs);
    write("scan recorded up to " + until + (slug ? " after " + slug : ""));
    return 0;
  }

  write("usage: scan-state.mjs pages | key <channel-id> --file <file> | check <key>... | shown <key>... | dismiss <key> [--why <reason>] | done --until <time> [--after-slug <slug>]");
  return cmd === "-h" || cmd === "--help" ? 0 : 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = main();
