#!/usr/bin/env node
// Connection budget for a GBrain (or any Postgres) deployment on Supabase: sums every pool that can be open at once
// and compares it with the database's max_connections and the pooler's limits. Reads a JSON inventory.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function redact(url) {
  try {
    const u = new URL(url);
    if (!/^postgres(?:ql)?:$/i.test(u.protocol) || !/^\/[A-Za-z0-9_.-]*$/.test(u.pathname || "/")) return "<unparseable url>";
    const user = decodeURIComponent(u.username || "");
    const host = /^db\.[^.]+\.supabase\.co$/i.test(u.hostname) ? "db.<project>.supabase.co" : /\.pooler\.supabase\.com$/i.test(u.hostname) ? u.hostname : "<host>";
    const shownUser = !user ? "" : /\.supabase\.(?:co|com)$/i.test(u.hostname) ? user.replace(/\..*$/, ".<project>") : "<user>";
    return u.protocol + "//" + (shownUser ? shownUser + "@" : "") + host + ":" + (u.port || "5432") + u.pathname;
  } catch {
    return "<unparseable url>";
  }
}

export function lane(url) {
  try {
    const u = new URL(url);
    const pooler = /pooler\.supabase\.com$/i.test(u.hostname);
    if (u.port === "6543") return "transaction-pool";
    if (pooler) return "session-pool";
    return "direct";
  } catch {
    return "unknown";
  }
}

const LANES = ["direct", "session-pool", "transaction-pool"];
const LONG_RUNNING = /\b(serve|autopilot|jobs work|sync --watch)\b/;

export function budget(inv) {
  const problems = [];
  const num = (v, fallback, what) => {
    if ((v == null || (typeof v === "string" && !v.trim())) && fallback === undefined) { problems.push(what + " is missing"); return null; }
    const n = Number(v ?? fallback);
    if (!Number.isFinite(n) || n < 0) { problems.push(what + " is not a number: " + JSON.stringify(v)); return 0; }
    return n;
  };
  const used = { direct: 0, "session-pool": 0, "transaction-pool": 0 };
  const rows = (inv.processes || []).map((p) => {
    const name = String(p.name ?? "unnamed");
    const count = num(p.count, undefined, name + " count") ?? 0;
    const givenPool = num(p.pool, undefined, name + " pool");
    const pool = givenPool ?? 0;
    const direct = num(p.direct, 0, name + " direct");
    const workers = num(p.import_workers, 0, name + " import_workers");
    const lane = p.lane ?? "transaction-pool", directLane = p.direct_lane ?? "direct";
    for (const l of [lane, directLane]) if (!LANES.includes(l)) problems.push(name + ": unknown lane " + JSON.stringify(l) + " (use " + LANES.join(", ") + ")");
    const longRunning = p.long_running ?? LONG_RUNNING.test(name);
    if (longRunning && givenPool !== null && pool < 6) problems.push(name + ": a long-running GBrain process needs a pool of at least 6, not " + pool + "; run fewer processes or raise the limit instead");
    if (direct > 3) problems.push(name + ": a direct pool of " + direct + " per process is more than the small control lane needs");
    if (used[lane] !== undefined) used[lane] += count * (pool + workers * 2);
    if (used[directLane] !== undefined) used[directLane] += count * direct;
    return { name, count, pool, direct, import_workers: workers, lane, direct_lane: directLane, long_running: longRunning };
  });
  const reserved = num(inv.reserved, 0, "reserved");
  const maxConn = num(inv.max_connections, 0, "max_connections");
  const poolSize = num(inv.pooler_pool_size, 0, "pooler_pool_size");
  const roles = num(inv.pooler_roles, 1, "pooler_roles");
  if (!Number.isInteger(roles) || roles < 1) problems.push("pooler_roles must be a whole number of 1 or more, not " + JSON.stringify(inv.pooler_roles));
  const clientLimit = num(inv.pooler_client_limit, 0, "pooler_client_limit");
  const target = num(inv.target_share, 0.7, "target_share");
  const onPooler = used["session-pool"] + used["transaction-pool"];
  if (!maxConn) problems.push("max_connections is missing, so the database side can't be checked");
  else if (used.direct + poolSize * roles + reserved > maxConn * target) problems.push("database: direct connections (" + used.direct + ") + pooler server connections (" + poolSize * roles + ") + reserved (" + reserved + ") exceed " + Math.round(target * 100) + "% of max_connections (" + maxConn + ")");
  if (onPooler && !poolSize) problems.push("pooler_pool_size is missing, so the pooler can't be checked");
  if (used["transaction-pool"] && !clientLimit) problems.push("pooler_client_limit is missing, so the transaction pooler's client count can't be checked");
  if (poolSize && used["session-pool"] > poolSize) problems.push("session pooler: " + used["session-pool"] + " sessions each hold a server connection and exceed the pool size (" + poolSize + ")");
  if (clientLimit && onPooler > clientLimit) problems.push("pooler: " + onPooler + " client connections exceed its client limit (" + clientLimit + ")");
  return { rows, on_database: used.direct, on_session_pooler: used["session-pool"], on_transaction_pooler: used["transaction-pool"], reserved, max_connections: maxConn, pooler_pool_size: poolSize, pooler_roles: roles, pooler_client_limit: clientLimit, fits: problems.length === 0, problems };
}

function main() {
  const file = process.argv[2];
  if (file === "--redact-env") {
    for (const name of process.argv.slice(3)) console.log(name + "  " + (process.env[name] ? redact(process.env[name]) + "  " + lane(process.env[name]) : "(not set)"));
    return;
  }
  if (!file) { console.error("usage: budget.mjs <inventory.json> | budget.mjs --redact-env <VARIABLE_NAME>..."); process.exit(2); }
  const out = budget(JSON.parse(readFileSync(file, "utf8")));
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.fits ? 0 : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
