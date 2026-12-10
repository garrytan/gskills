#!/usr/bin/env node
// Connection budget for a GBrain (or any Postgres) deployment on Supabase: sums every pool that can be open at once
// and compares it with the database's max_connections and the pooler's limits. Reads a JSON inventory.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parsePostgresUrl(url) {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  const schemeEnd = trimmed.indexOf("://");
  if (schemeEnd < 0) return null;
  const rest = trimmed.slice(schemeEnd + 3);
  if (rest.includes("#")) return null;
  const beforeQuery = rest.split("?")[0];
  const atMatches = beforeQuery.match(/@/g);
  if (atMatches && atMatches.length > 1) return null;
  try {
    const u = new URL(trimmed);
    if (!/^postgres(?:ql)?:$/i.test(u.protocol) || !/^\/[A-Za-z0-9_.-]*$/.test(u.pathname || "/")) return null;
    return u;
  } catch {
    return null;
  }
}

export function redact(url) {
  const u = parsePostgresUrl(url);
  if (!u) return "<unparseable url>";
  const user = decodeURIComponent(u.username || "");
  const host = /^db\.[^.]+\.supabase\.co$/i.test(u.hostname) ? "db.<project>.supabase.co" : /\.pooler\.supabase\.com$/i.test(u.hostname) ? u.hostname : "<host>";
  const shownUser = !user ? "" : /\.supabase\.(?:co|com)$/i.test(u.hostname) ? user.replace(/\..*$/, ".<project>") : "<user>";
  return u.protocol + "//" + (shownUser ? shownUser + "@" : "") + host + ":" + (u.port || "5432") + u.pathname;
}

export function lane(url) {
  const u = parsePostgresUrl(url);
  if (!u) return "unknown";
  const pooler = /\.pooler\.supabase\.com$/i.test(u.hostname);
  if (u.port === "6543") return "transaction-pool";
  if (pooler) return "session-pool";
  return "direct";
}

const LANES = ["direct", "session-pool", "transaction-pool"];
const CONTROL_LANES = ["direct", "session-pool"];
const LONG_RUNNING = /\b(serve|autopilot|jobs work|sync --watch)\b/;

export function budget(inv) {
  const problems = [];
  if (!inv || typeof inv !== "object" || Array.isArray(inv)) {
    return { rows: [], on_database: 0, on_session_pooler: 0, on_transaction_pooler: 0, reserved: 0, max_connections: 0, pooler_pool_size: 0, pooler_roles: 1, pooler_client_limit: 0, fits: false, problems: ["inventory must be a JSON object"] };
  }
  const intNum = (v, fallback, what) => {
    if ((v == null || (typeof v === "string" && !v.trim())) && fallback === undefined) { problems.push(what + " is missing"); return null; }
    if (typeof v === "string" && !v.trim()) { problems.push(what + " is blank"); return 0; }
    const raw = v ?? fallback;
    if (typeof raw === "boolean" || typeof raw === "object") { problems.push(what + " is not a number: " + JSON.stringify(v)); return 0; }
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(n) || n < 0) { problems.push(what + " is not a number: " + JSON.stringify(v)); return 0; }
    if (!Number.isSafeInteger(n)) { problems.push(what + " is not a nonnegative whole number: " + JSON.stringify(v)); return 0; }
    return n;
  };
  const floatNum = (v, fallback, what) => {
    const raw = v ?? fallback;
    if (typeof raw === "boolean" || typeof raw === "object" || (typeof raw === "string" && !raw.trim())) { problems.push(what + " is not a number: " + JSON.stringify(v)); return 0; }
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(n)) { problems.push(what + " is not a number: " + JSON.stringify(v)); return 0; }
    return n;
  };
  const used = { direct: 0, "session-pool": 0, "transaction-pool": 0 };
  if (!Array.isArray(inv.processes) || inv.processes.length === 0) {
    problems.push("processes is missing or empty, so workload connections can't be checked");
  }
  const rows = (Array.isArray(inv.processes) ? inv.processes : []).map((p) => {
    const name = String(p?.name ?? "unnamed");
    const count = intNum(p?.count, undefined, name + " count") ?? 0;
    const givenPool = intNum(p?.pool, undefined, name + " pool");
    const pool = givenPool ?? 0;
    const direct = intNum(p?.direct, 0, name + " direct");
    const workers = intNum(p?.import_workers, 0, name + " import_workers");
    const laneName = p?.lane ?? "transaction-pool", directLane = p?.direct_lane ?? "direct";
    for (const l of [laneName, directLane]) if (!LANES.includes(l)) problems.push(name + ": unknown lane " + JSON.stringify(l) + " (use " + LANES.join(", ") + ")");
    if (direct > 0 && LANES.includes(directLane) && !CONTROL_LANES.includes(directLane)) {
      problems.push(name + ": control/direct lane cannot use " + directLane + " (use direct or session-pool)");
    }
    const longRunning = p?.long_running ?? LONG_RUNNING.test(name);
    const isGbrain = p?.gbrain === true || (p?.gbrain !== false && inv.gbrain !== false && (inv.gbrain === true || /\bgbrain\b/i.test(name)));
    const reqMinPool = p?.min_pool !== undefined ? intNum(p.min_pool, 0, name + " min_pool") : 0;
    const minPool = isGbrain && longRunning ? Math.max(6, reqMinPool) : reqMinPool;
    if (longRunning && givenPool !== null && minPool > 0 && pool < minPool) {
      problems.push(name + ": a long-running " + (isGbrain ? "GBrain " : "") + "process needs a pool of at least " + minPool + ", not " + pool + "; run fewer processes or raise the limit instead");
    }
    if (direct > 3) problems.push(name + ": a direct pool of " + direct + " per process is more than the small control lane needs");
    if (used[laneName] !== undefined) used[laneName] += count * (pool + workers * 2);
    if (used[directLane] !== undefined) used[directLane] += count * direct;
    return { name, count, pool, direct, import_workers: workers, lane: laneName, direct_lane: directLane, long_running: longRunning };
  });
  const reserved = intNum(inv.reserved, undefined, "reserved") ?? 0;
  const maxConn = intNum(inv.max_connections, 0, "max_connections");
  const poolSize = intNum(inv.pooler_pool_size, 0, "pooler_pool_size");
  const sessionPoolSize = inv.session_pooler_pool_size !== undefined ? intNum(inv.session_pooler_pool_size, 0, "session_pooler_pool_size") : poolSize;
  const txPoolSize = inv.transaction_pooler_pool_size !== undefined ? intNum(inv.transaction_pooler_pool_size, 0, "transaction_pooler_pool_size") : poolSize;
  const separatePools = inv.session_pooler_pool_size !== undefined || inv.transaction_pooler_pool_size !== undefined;
  const roles = intNum(inv.pooler_roles, 1, "pooler_roles");
  if (!Number.isInteger(roles) || roles < 1) problems.push("pooler_roles must be a whole number of 1 or more, not " + JSON.stringify(inv.pooler_roles));
  const clientLimit = intNum(inv.pooler_client_limit, 0, "pooler_client_limit");
  const target = floatNum(inv.target_share, 0.7, "target_share");
  if (target <= 0 || target > 1) problems.push("target_share must be between 0 and 1, not " + JSON.stringify(inv.target_share));
  const onPooler = used["session-pool"] + used["transaction-pool"];
  const poolerServerSlots = onPooler === 0
    ? 0
    : separatePools
      ? ((used["session-pool"] > 0 ? sessionPoolSize : 0) + (used["transaction-pool"] > 0 ? txPoolSize : 0)) * roles
      : poolSize * roles;
  if (!maxConn) problems.push("max_connections is missing, so the database side can't be checked");
  else if (used.direct + poolerServerSlots + reserved > maxConn * target) problems.push("database: direct connections (" + used.direct + ") + pooler server connections (" + poolerServerSlots + ") + reserved (" + reserved + ") exceed " + Math.round(target * 100) + "% of max_connections (" + maxConn + ")");
  if (onPooler && !separatePools && !poolSize) problems.push("pooler_pool_size is missing, so the pooler can't be checked");
  if (separatePools && used["session-pool"] > 0 && !sessionPoolSize) problems.push("session_pooler_pool_size is missing or zero while session-pool traffic is active");
  if (separatePools && used["transaction-pool"] > 0 && !txPoolSize) problems.push("transaction_pooler_pool_size is missing or zero while transaction-pool traffic is active");
  if (onPooler && !clientLimit) problems.push("pooler_client_limit is missing, so the pooler's client count can't be checked");
  if (sessionPoolSize && used["session-pool"] > sessionPoolSize) problems.push("session pooler: " + used["session-pool"] + " sessions each hold a server connection and exceed the pool size (" + sessionPoolSize + ")");
  if (!separatePools && poolSize && used["session-pool"] > 0 && used["transaction-pool"] > 0 && used["session-pool"] >= poolSize) {
    problems.push("session pooler: " + used["session-pool"] + " persistent sessions occupy the entire pooler pool size (" + poolSize + "), leaving no server connections for transaction-pool traffic");
  } else if (!separatePools && poolSize && used["session-pool"] > 0 && used["transaction-pool"] > 0 && used["session-pool"] >= Math.max(1, poolSize - 2)) {
    problems.push("session pooler: " + used["session-pool"] + " persistent sessions leave insufficient server headroom in shared pool size (" + poolSize + ") for transaction-pool traffic");
  }
  if (clientLimit && onPooler > clientLimit) problems.push("pooler: " + onPooler + " client connections exceed its client limit (" + clientLimit + ")");
  return { rows, on_database: used.direct, on_session_pooler: used["session-pool"], on_transaction_pooler: used["transaction-pool"], pooler_server_connections: poolerServerSlots, reserved, max_connections: maxConn, pooler_pool_size: poolSize, pooler_roles: roles, pooler_client_limit: clientLimit, fits: problems.length === 0, problems };
}

export function probeUrl(raw, label, { run = spawnSync, env: baseEnv = process.env } = {}) {
  const u = parsePostgresUrl(raw);
  if (!u) return { ok: false, parseError: true, label, error: label + " is not a parseable postgres URL (percent-encode reserved characters like # or / in the password)" };
  let user = "", pass = "", db = "postgres";
  try {
    user = decodeURIComponent(u.username || "");
    pass = decodeURIComponent(u.password || "");
    db = decodeURIComponent((u.pathname || "/postgres").slice(1)) || "postgres";
  } catch {
    return { ok: false, parseError: true, label, error: label + " has invalid percent-encoding in credentials" };
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const port = u.port || "5432";
  const sslmode = u.searchParams.get("sslmode") || "require";
  const hostaddr = u.searchParams.get("hostaddr");
  const ALLOWED_PARAMS = new Set(["sslmode", "hostaddr", "connect_timeout", "pgbouncer", "application_name", "schema"]);
  for (const key of u.searchParams.keys()) {
    if (!ALLOWED_PARAMS.has(key.toLowerCase())) {
      return { ok: false, parseError: true, label, error: label + " contains unsupported connection query parameter: " + key };
    }
  }
  const fields = [host, port, db, user, pass, sslmode, ...(hostaddr != null ? [hostaddr] : [])];
  if (fields.some((v) => /[\0\r\n]/.test(String(v)))) {
    return { ok: false, parseError: true, label, error: label + " contains disallowed control or null characters in connection parameters" };
  }
  const cleanEnv = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (!/^PG/i.test(k) && v !== undefined) cleanEnv[k] = v;
  }
  cleanEnv.PGHOST = host;
  cleanEnv.PGPORT = port;
  cleanEnv.PGDATABASE = db;
  cleanEnv.PGUSER = user;
  cleanEnv.PGPASSWORD = pass;
  cleanEnv.PGSSLMODE = sslmode;
  cleanEnv.PGCONNECT_TIMEOUT = u.searchParams.get("connect_timeout") || "10";
  if (hostaddr) cleanEnv.PGHOSTADDR = hostaddr;
  const t0 = Date.now();
  let r;
  try {
    r = run("psql", ["-v", "ON_ERROR_STOP=1", "-tA", "-c", "select 1"], {
      env: cleanEnv,
      encoding: "utf8",
      timeout: 15000,
    });
  } catch (e) {
    const latency_ms = Date.now() - t0;
    return { ok: false, label, redacted: redact(raw), lane: lane(raw), latency_ms, error: e?.code === "ENOENT" ? "psql not installed" : "psql invocation failed (" + (e?.code || "error") + ")" };
  }
  const latency_ms = Date.now() - t0;
  if (r.error) return { ok: false, label, redacted: redact(raw), lane: lane(raw), latency_ms, error: r.error.code === "ENOENT" ? "psql not installed" : "psql invocation failed (" + (r.error.code || "error") + ")" };
  return { ok: r.status === 0, label, redacted: redact(raw), lane: lane(raw), status: r.status, latency_ms, result: (r.stdout || "").trim() || null };
}

export function main(argv = process.argv.slice(2), deps = {}) {
  const file = argv[0];
  const usage = "usage: budget.mjs <inventory.json> | budget.mjs --redact-env <VAR>... | budget.mjs --probe-env <VAR>... | budget.mjs --probe-config [~/.gbrain/config.json]";
  if (file === "-h" || file === "--help") {
    console.log(usage);
    return 0;
  }
  if (file === "--redact-env") {
    const names = argv.slice(1);
    if (names.length < 1) { console.error(usage); return 2; }
    if (names.some((n) => !ENV_NAME.test(n))) {
      console.error("budget.mjs: --redact-env expects environment variable names only (A-Z, 0-9, _), never URL values");
      return 2;
    }
    for (const name of names) console.log(name + "  " + (process.env[name] ? redact(process.env[name]) + "  " + lane(process.env[name]) : "(not set)"));
    return 0;
  }
  if (file === "--probe-env") {
    const names = argv.slice(1);
    if (names.length < 1 || names.some((n) => !ENV_NAME.test(n))) {
      console.error("budget.mjs: --probe-env expects environment variable names only (A-Z, 0-9, _), never URL values");
      return 2;
    }
    const envMap = deps.env ?? process.env;
    const results = names.map((name) => {
      const raw = envMap[name];
      if (!raw) return { ok: false, missing: true, label: name, error: name + " is not set" };
      return probeUrl(raw, name, deps);
    });
    if (results.length === 1) {
      const res = results[0];
      const { missing, ...out } = res;
      console.log(JSON.stringify(out, null, 2));
      return res.ok ? 0 : res.parseError || missing ? 2 : 1;
    }
    const sanitized = results.map(({ missing, ...out }) => out);
    console.log(JSON.stringify({ ok: results.every((r) => r.ok), probes: sanitized }, null, 2));
    if (results.every((r) => r.ok)) return 0;
    return results.some((r) => r.parseError || r.missing) ? 2 : 1;
  }
  if (file === "--probe-config") {
    const envMap = deps.env ?? process.env;
    const gbrainHome = typeof envMap.GBRAIN_HOME === "string" ? envMap.GBRAIN_HOME.trim() : "";
    const cfgPath = argv[1] || (gbrainHome ? join(gbrainHome, ".gbrain", "config.json") : join(homedir(), ".gbrain", "config.json"));
    if (argv.length > 2) { console.error(usage); return 2; }
    if (!existsSync(cfgPath)) { console.log(JSON.stringify({ ok: false, label: cfgPath, error: "config file not found" })); return 2; }
    let raw;
    try { raw = JSON.parse(readFileSync(cfgPath, "utf8"))?.database_url; } catch {
      console.log(JSON.stringify({ ok: false, label: cfgPath, error: "config file is not valid JSON" }));
      return 2;
    }
    if (!raw) { console.log(JSON.stringify({ ok: false, label: cfgPath, error: "database_url not set in config" })); return 2; }
    const res = probeUrl(raw, "config.database_url", deps);
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : res.parseError ? 2 : 1;
  }
  if (!file) { console.error(usage); return 2; }
  let inv;
  try { inv = JSON.parse(readFileSync(file, "utf8")); } catch (err) {
    console.error("budget.mjs: could not read valid JSON from " + file + ": " + err.message);
    return 2;
  }
  const out = budget(inv);
  console.log(JSON.stringify(out, null, 2));
  return out.fits ? 0 : 1;
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isMain()) process.exitCode = main();
