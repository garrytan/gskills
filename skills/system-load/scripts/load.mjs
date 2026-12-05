#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, statfsSync } from "node:fs";
import { availableParallelism, freemem, homedir, loadavg, totalmem } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseStat(text) {
  const f = text.split("\n")[0].trim().split(/\s+/).slice(1).map(Number);
  const idle = f[3] + (f[4] || 0);
  return { total: f.reduce((a, b) => a + b, 0), idle };
}

export function parseProcStat(text) {
  const open = text.indexOf("("), close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const rest = text.slice(close + 2).split(" ");
  return { name: text.slice(open + 1, close), ticks: Number(rest[11]) + Number(rest[12]), rssPages: Number(rest[21]) };
}

export function parseMeminfo(text) {
  const kb = (k) => Number(new RegExp("^" + k + ":\\s+(\\d+)", "m").exec(text)?.[1]) * 1024;
  const total = kb("MemTotal"), available = kb("MemAvailable");
  return Number.isFinite(total) && Number.isFinite(available) ? { total, available } : null;
}

export function cgroupDirs(root = "/sys/fs/cgroup", selfCgroup = read("/proc/self/cgroup") || "") {
  const rel = /^0::(\/.*)$/m.exec(selfCgroup)?.[1] || "/";
  const parts = rel.split("/").filter(Boolean);
  const dirs = [];
  for (let i = parts.length; i >= 0; i--) dirs.push(root + (i ? "/" + parts.slice(0, i).join("/") : ""));
  return dirs.filter((d) => existsSync(d));
}

export function cgroupLimits(dirs = cgroupDirs()) {
  const out = {};
  if (typeof dirs === "string") dirs = [dirs];
  for (const d of dirs) {
    const cpuMax = read(d + "/cpu.max");
    if (cpuMax) {
      const [q, p] = cpuMax.trim().split(/\s+/);
      const cpus = q !== "max" && Number(p) > 0 ? Number(q) / Number(p) : null;
      if (cpus && (!out.cpus || cpus < out.cpus)) out.cpus = cpus;
    }
    const memMax = read(d + "/memory.max"), memCur = read(d + "/memory.current");
    if (memMax && memMax.trim() !== "max" && memCur && (!out.memory || Number(memMax) < out.memory.total)) {
      const inactive = Number(/^inactive_file (\d+)/m.exec(read(d + "/memory.stat") || "")?.[1] || 0);
      out.memory = { total: Number(memMax), available: Math.max(0, Number(memMax) - (Number(memCur) - inactive)) };
    }
  }
  if (dirs.length) out.dir = dirs[0];
  return out;
}

function processes() {
  const out = new Map();
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const s = read("/proc/" + pid + "/stat");
    const p = s && parseProcStat(s);
    if (p) out.set(pid, p);
  }
  return out;
}

export function classify({ loadPerCore, memAvailablePct, diskUsedPct = [] }) {
  const load = loadPerCore == null ? null : loadPerCore < 0.7 ? "ok" : loadPerCore <= 1.5 ? "watch" : "alert";
  const mem = memAvailablePct == null ? null : memAvailablePct > 30 ? "ok" : memAvailablePct >= 15 ? "watch" : "alert";
  const disk = diskUsedPct.map((d) => (d.pct < 80 ? "ok" : d.pct <= 90 ? "watch" : "alert"));
  const all = [load, mem, ...disk].filter(Boolean);
  const overall = all.includes("alert") ? "alert" : all.includes("watch") ? "watch" : all.length ? "ok" : "unknown";
  return { load: load ?? "unknown", memory: mem ?? "unknown", disk, overall };
}

export async function snapshot({ intervalMs = 1000, top = 10, disks = [homedir()], dirs } = {}) {
  const linux = existsSync("/proc/stat");
  const cg = linux ? cgroupLimits(dirs ?? cgroupDirs()) : {};
  const hostCores = availableParallelism();
  const root = cg.dir || "/sys/fs/cgroup";
  const [l1, l5, l15] = loadavg();
  const r = { at: new Date().toISOString(), linux, cores: hostCores, containerCpus: cg.cpus ? Math.round(cg.cpus * 100) / 100 : null, load: { "1m": l1, "5m": l5, "15m": l15 }, loadPerCore: Math.round((l1 / hostCores) * 100) / 100 };
  if (linux) {
    const s1 = parseStat(read("/proc/stat")), p1 = processes();
    const cgu1 = Number(/^usage_usec (\d+)/m.exec(read(root + "/cpu.stat") || "")?.[1]);
    await sleep(intervalMs);
    const s2 = parseStat(read("/proc/stat")), p2 = processes();
    const cgu2 = Number(/^usage_usec (\d+)/m.exec(read(root + "/cpu.stat") || "")?.[1]);
    const dt = s2.total - s1.total;
    r.cpuPct = dt > 0 ? Math.round((1 - (s2.idle - s1.idle) / dt) * 1000) / 10 : null;
    if (cg.cpus && Number.isFinite(cgu1) && Number.isFinite(cgu2)) r.cgroupCpuPct = Math.round(((cgu2 - cgu1) / 1000 / intervalMs / cg.cpus) * 1000) / 10;
    const page = 4096;
    r.top = [...p2].map(([pid, p]) => { const b = p1.get(pid); return { pid: Number(pid), name: p.name, cpuPct: b && dt > 0 ? Math.round(((p.ticks - b.ticks) / dt) * hostCores * 1000) / 10 : 0, rssMB: Math.round((p.rssPages * page) / 1048576) }; })
      .sort((a, b) => b.cpuPct - a.cpuPct || b.rssMB - a.rssMB).slice(0, top);
    const mem = cg.memory || parseMeminfo(read("/proc/meminfo") || "");
    if (mem) r.memory = { totalGB: Math.round((mem.total / 1073741824) * 10) / 10, availableGB: Math.round((mem.available / 1073741824) * 10) / 10, availablePct: Math.round((mem.available / mem.total) * 1000) / 10, from: cg.memory ? "cgroup limit" : "host" };
  } else {
    r.memory = { totalGB: Math.round((totalmem() / 1073741824) * 10) / 10, availableGB: Math.round((freemem() / 1073741824) * 10) / 10, availablePct: Math.round((freemem() / totalmem()) * 1000) / 10, from: "free memory only (understates what is available on this system)" };
  }
  r.disks = disks.map((d) => { try { const s = statfsSync(d); const used = (s.blocks - s.bfree) * s.bsize, avail = s.bavail * s.bsize; return { path: d, pct: Math.round((used / (used + avail)) * 1000) / 10, freeGB: Math.round((avail / 1073741824) * 10) / 10 }; } catch (err) { return { path: d, error: err.code || err.message }; } });
  r.status = classify({ loadPerCore: r.loadPerCore, memAvailablePct: r.memory?.availablePct, diskUsedPct: r.disks.filter((d) => d.pct != null) });
  return r;
}

export function underLimits(snap, { maxLoad = 1.0, minMem = 15, maxCpu } = {}) {
  const why = [];
  if (snap.containerCpus) {
    const limit = maxCpu ?? maxLoad * 100;
    if (snap.cgroupCpuPct == null) why.push("this container's CPU use could not be measured");
    else if (snap.cgroupCpuPct > limit) why.push("container CPU " + snap.cgroupCpuPct + "% of its " + snap.containerCpus + "-CPU limit is above " + limit + "%");
  } else {
    if (snap.loadPerCore > maxLoad) why.push("load " + snap.loadPerCore + " per core is above " + maxLoad);
    if (maxCpu != null) {
      if (snap.cpuPct == null) why.push("current CPU could not be measured on this system");
      else if (snap.cpuPct > maxCpu) why.push("CPU " + snap.cpuPct + "% is above " + maxCpu + "%");
    }
  }
  if (!snap.memory) why.push("memory could not be measured");
  else if (snap.memory.availablePct < minMem) why.push("available memory " + snap.memory.availablePct + "% is below " + minMem + "%");
  return { ok: why.length === 0, why };
}

export async function waitForCapacity(limits = {}, { timeoutMs = 600000, firstDelayMs = 5000, maxDelayMs = 60000, take = () => snapshot({ top: 0, disks: [] }), pause = sleep, log = () => {} } = {}) {
  if (!(Number.isFinite(timeoutMs) && timeoutMs >= 0)) throw new Error("timeout must be a number of milliseconds");
  let delay = firstDelayMs, waited = 0;
  for (;;) {
    const s = await take();
    const r = underLimits(s, limits);
    if (r.ok) return { ok: true, waitedMs: waited, snapshot: s };
    if (waited + delay > timeoutMs) return { ok: false, waitedMs: waited, why: r.why, snapshot: s };
    log("busy (" + r.why.join("; ") + "); waiting " + Math.round(delay / 1000) + "s");
    await pause(delay);
    waited += delay;
    delay = Math.min(delay * 2, maxDelayMs);
  }
}

const MARK = { ok: "OK", watch: "WATCH", alert: "ALERT", unknown: "?" };

export function render(r) {
  const out = ["# System load, " + r.at, "Host cores: " + r.cores + (r.containerCpus ? " | This container's limit: " + r.containerCpus + " CPUs" : "") + " | Status: " + MARK[r.status.overall], "", "Host load: " + r.load["1m"].toFixed(2) + " / " + r.load["5m"].toFixed(2) + " / " + r.load["15m"].toFixed(2) + " (1m/5m/15m), " + r.loadPerCore + " per host core, " + MARK[r.status.load]];
  if (r.cpuPct != null) out.push("CPU now: " + r.cpuPct + "% of the host" + (r.cgroupCpuPct != null ? ", " + r.cgroupCpuPct + "% of this container's limit" : ""));
  if (r.memory) out.push("Memory: " + r.memory.availableGB + " GB free of " + r.memory.totalGB + " GB (" + r.memory.availablePct + "% available, " + r.memory.from + "), " + MARK[r.status.memory]);
  r.disks.forEach((d, i) => out.push("Disk " + d.path + ": " + (d.error ? "unreadable (" + d.error + ")" : d.pct + "% used, " + d.freeGB + " GB free, " + MARK[r.status.disk[i]])));
  if (r.top?.length) {
    out.push("", "| PID | CPU% now | RSS MB | Process |", "|---|---|---|---|");
    for (const p of r.top) out.push("| " + p.pid + " | " + p.cpuPct + " | " + p.rssMB + " | " + p.name + " |");
  } else if (!r.linux) out.push("", "Per-process CPU needs Linux /proc; on this system use top or Activity Monitor and read the current column.");
  return out.join("\n");
}

async function main(argv) {
  const mode = ["check", "wait"].includes(argv[0]) ? argv.shift() : "report";
  const opt = { top: 10, disks: [], limits: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opt.json = true;
    else if (a === "--top") opt.top = Number(argv[++i]);
    else if (a === "--disk") opt.disks.push(argv[++i]);
    else if (a === "--max-load") opt.limits.maxLoad = Number(argv[++i]);
    else if (a === "--min-mem") opt.limits.minMem = Number(argv[++i]);
    else if (a === "--max-cpu") opt.limits.maxCpu = Number(argv[++i]);
    else if (a === "--timeout") opt.timeoutMs = Number(argv[++i]) * 1000;
    else { console.error("unknown option " + a); return 2; }
  }
  const nums = [...Object.values(opt.limits), opt.top, ...(opt.timeoutMs != null ? [opt.timeoutMs] : [])];
  if (nums.some((n) => !(Number.isFinite(n) && n >= 0))) { console.error("limits, --top and --timeout must be non-negative numbers"); return 2; }
  if (mode === "wait") {
    const r = await waitForCapacity(opt.limits, { timeoutMs: opt.timeoutMs ?? 600000, log: (m) => console.error(m) });
    console.log(r.ok ? "capacity available after " + Math.round(r.waitedMs / 1000) + "s" : "still busy after " + Math.round(r.waitedMs / 1000) + "s: " + r.why.join("; "));
    return r.ok ? 0 : 1;
  }
  const snap = await snapshot({ top: mode === "check" ? 0 : opt.top, disks: opt.disks.length ? opt.disks : [homedir()] });
  if (mode === "check") {
    const r = underLimits(snap, opt.limits);
    console.log(opt.json ? JSON.stringify({ ...r, snapshot: snap }, null, 2) : r.ok ? "under limits" : "busy: " + r.why.join("; "));
    return r.ok ? 0 : 1;
  }
  console.log(opt.json ? JSON.stringify(snap, null, 2) : render(snap));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then((c) => (process.exitCode = c));
