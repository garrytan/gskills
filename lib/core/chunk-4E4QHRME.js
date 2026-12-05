// dist/resolver/daily-log.js
import { appendFileSync, closeSync, constants as fsConstants, fstatSync, openSync, readdirSync, readSync, statSync, unlinkSync } from "node:fs";
import { appendFile, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
var DAILY_LOG_KEEP_DAYS = 14;
var DAILY_LOG_DAY_CAP_BYTES = 2 * 1024 * 1024;
var LANE_LOG = { prefix: "lane", ext: ".jsonl" };
var RESOLVER_LOG = { prefix: "resolver", ext: ".log" };
var day = (ms) => new Date(ms).toISOString().slice(0, 10);
var dailyLogFile = (log, ms) => `${log.prefix}-${day(ms)}${log.ext}`;
function expired(log, names, ms) {
  const oldest = day(ms - (DAILY_LOG_KEEP_DAYS - 1) * 864e5);
  const dayOf = (n) => {
    const mid = n.startsWith(`${log.prefix}-`) && n.endsWith(log.ext) ? n.slice(log.prefix.length + 1, -log.ext.length) : null;
    return mid !== null && /^\d{4}-\d{2}-\d{2}$/.test(mid) ? mid : "9999";
  };
  return names.filter((n) => n === `${log.prefix}${log.ext}` || dayOf(n) < oldest);
}
async function appendDailyLog(dir, log, line, now = Date.now()) {
  const p = join(dir, dailyLogFile(log, now));
  let size = -1;
  try {
    size = (await stat(p)).size;
  } catch {
  }
  if (size >= DAILY_LOG_DAY_CAP_BYTES)
    return;
  if (size < 0)
    for (const n of expired(log, await readdir(dir).catch(() => []), now))
      await unlink(join(dir, n)).catch(() => {
      });
  await appendFile(p, line, { mode: 384 });
}
function appendDailyLogSync(dir, log, line, now = Date.now()) {
  const p = join(dir, dailyLogFile(log, now));
  let size = -1;
  try {
    size = statSync(p).size;
  } catch {
  }
  if (size >= DAILY_LOG_DAY_CAP_BYTES)
    return;
  if (size < 0) {
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
    }
    for (const n of expired(log, names, now)) {
      try {
        unlinkSync(join(dir, n));
      } catch {
      }
    }
  }
  appendFileSync(p, line, { mode: 384 });
}

export {
  LANE_LOG,
  RESOLVER_LOG,
  appendDailyLog,
  appendDailyLogSync
};
