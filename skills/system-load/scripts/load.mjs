#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statfsSync } from "node:fs";
import { availableParallelism, freemem, homedir, loadavg, totalmem } from "node:os";
import { fileURLToPath } from "node:url";

const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let cachedPageSize = null;
function pageSizeBytes() {
  if (cachedPageSize != null) return cachedPageSize;
  try {
    const n = Number(execFileSync("getconf", ["PAGESIZE"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
    if (Number.isFinite(n) && n >= 4096) { cachedPageSize = n; return n; }
  } catch {}
  cachedPageSize = 4096;
  return 4096;
}

function physicalHostCores() {
  const stat = read("/proc/stat");
  if (stat) {
    const n = (stat.match(/^cpu\d+\s/gm) || []).length;
    if (n > 0) return n;
  }
  const cpuinfo = read("/proc/cpuinfo");
  if (cpuinfo) {
    const n = (cpuinfo.match(/^processor\s*:/gm) || []).length;
    if (n > 0) return n;
  }
  return availableParallelism();
}

export function parseStat(text) {
  // Linux guest and guest_nice (fields 9-10) are already included in user and nice; sum only the first 8 columns.
  const f = text.split("\n")[0].trim().split(/\s+/).slice(1, 9).map(Number);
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
  let cpuDir, memDir;
  if (typeof dirs === "string") dirs = [dirs];
  for (const d of dirs) {
    const cpuMax = read(d + "/cpu.max");
    if (cpuMax) {
      const [q, p] = cpuMax.trim().split(/\s+/);
      const cpus = q !== "max" && Number(p) > 0 ? Number(q) / Number(p) : null;
      if (cpus && (!out.cpus || cpus < out.cpus)) {
        out.cpus = cpus;
        cpuDir = d;
      }
    }
    const memMax = read(d + "/memory.max"), memCur = read(d + "/memory.current");
    if (memMax && memMax.trim() !== "max" && memCur) {
      const total = Number(memMax);
      const inactive = Number(/^inactive_file (\d+)/m.exec(read(d + "/memory.stat") || "")?.[1] || 0);
      const available = Math.max(0, total - (Number(memCur) - inactive));
      if (!out.memory || available < out.memory.available || (available === out.memory.available && total < out.memory.total)) {
        out.memory = { total, available };
        memDir = d;
      }
    }
    const memEvents = read(d + "/memory.events");
    if (memEvents) {
      const oomKill = Number(/^oom_kill (\d+)/m.exec(memEvents)?.[1] || 0);
      const oom = Number(/^oom (\d+)/m.exec(memEvents)?.[1] || 0);
      if (oomKill > 0 || oom > 0) {
        out.oomEvents = { oom: Math.max(out.oomEvents?.oom || 0, oom), oomKill: Math.max(out.oomEvents?.oomKill || 0, oomKill) };
      }
    }
  }
  if (dirs.length) out.dir = dirs[0];
  if (cpuDir) Object.defineProperty(out, "cpuDir", { value: cpuDir, enumerable: false });
  if (memDir) Object.defineProperty(out, "memDir", { value: memDir, enumerable: false });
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

export function classify({ loadPerCore, cgroupCpuPct, memAvailablePct, diskUsedPct = [] }) {
  const load = Number.isFinite(cgroupCpuPct)
    ? (cgroupCpuPct < 70 ? "ok" : cgroupCpuPct <= 90 ? "watch" : "alert")
    : (!Number.isFinite(loadPerCore) ? null : loadPerCore < 0.7 ? "ok" : loadPerCore <= 1.5 ? "watch" : "alert");
  const mem = !Number.isFinite(memAvailablePct) ? null : memAvailablePct > 30 ? "ok" : memAvailablePct >= 15 ? "watch" : "alert";
  const disk = diskUsedPct.map((d) => (!Number.isFinite(d.pct) ? "unknown" : d.pct < 80 ? "ok" : d.pct <= 90 ? "watch" : "alert"));
  const all = [load, mem, ...disk.filter((s) => s !== "unknown")].filter(Boolean);
  const overall = all.includes("alert") ? "alert" : all.includes("watch") ? "watch" : all.length ? "ok" : "unknown";
  return { load: load ?? "unknown", memory: mem ?? "unknown", disk, overall };
}

export async function snapshot({ intervalMs = 1000, top = 10, disks = [homedir()], dirs } = {}) {
  const linux = existsSync("/proc/stat");
  const cg = linux ? cgroupLimits(dirs ?? cgroupDirs()) : {};
  const hostCores = linux ? physicalHostCores() : availableParallelism();
  const effectiveCores = linux ? Math.max(1, Math.min(hostCores, availableParallelism())) : hostCores;
  const loadDivisor = !cg.cpus && effectiveCores < hostCores ? effectiveCores : hostCores;
  const cpuRoot = cg.cpuDir || cg.dir || "/sys/fs/cgroup";
  const [l1, l5, l15] = loadavg();
  const r = {
    at: new Date().toISOString(),
    linux,
    cores: hostCores,
    ...(effectiveCores < hostCores ? { effectiveCores } : {}),
    containerCpus: cg.cpus ? Math.round(cg.cpus * 100) / 100 : null,
    load: { "1m": l1, "5m": l5, "15m": l15 },
    loadPerCore: Math.round((l1 / loadDivisor) * 100) / 100,
    ...(cg.oomEvents ? { oomEvents: cg.oomEvents } : {}),
  };
  if (linux) {
    const t0 = performance.now();
    const s1 = parseStat(read("/proc/stat")), p1 = processes();
    const cgu1 = Number(/^usage_usec (\d+)/m.exec(read(cpuRoot + "/cpu.stat") || "")?.[1]);
    await sleep(intervalMs);
    const s2 = parseStat(read("/proc/stat")), p2 = processes();
    const cgu2 = Number(/^usage_usec (\d+)/m.exec(read(cpuRoot + "/cpu.stat") || "")?.[1]);
    const elapsedMs = Math.max(1, performance.now() - t0);
    const dt = s2.total - s1.total;
    r.cpuPct = dt > 0 ? Math.round((1 - (s2.idle - s1.idle) / dt) * 1000) / 10 : null;
    if (cg.cpus && Number.isFinite(cgu1) && Number.isFinite(cgu2)) {
      r.cgroupCpuPct = Math.round(((cgu2 - cgu1) / 1000 / elapsedMs / cg.cpus) * 1000) / 10;
    }
    const page = pageSizeBytes();
    r.top = [...p2].map(([pid, p]) => { const b = p1.get(pid); return { pid: Number(pid), name: p.name, cpuPct: b && dt > 0 ? Math.round(((p.ticks - b.ticks) / dt) * hostCores * 1000) / 10 : 0, rssMB: Math.round((p.rssPages * page) / 1048576) }; })
      .sort((a, b) => b.cpuPct - a.cpuPct || b.rssMB - a.rssMB).slice(0, top);
    const hostMem = parseMeminfo(read("/proc/meminfo") || "");
    const mem = cg.memory && hostMem
      ? { total: Math.min(cg.memory.total, hostMem.total), available: Math.min(cg.memory.available, hostMem.available) }
      : (cg.memory || hostMem);
    if (mem) r.memory = { totalGB: Math.round((mem.total / 1073741824) * 10) / 10, availableGB: Math.round((mem.available / 1073741824) * 10) / 10, availablePct: Math.round((mem.available / mem.total) * 1000) / 10, from: cg.memory ? "cgroup limit" : "host" };
  } else {
    r.memory = { totalGB: Math.round((totalmem() / 1073741824) * 10) / 10, availableGB: Math.round((freemem() / 1073741824) * 10) / 10, availablePct: Math.round((freemem() / totalmem()) * 1000) / 10, from: "free memory only (understates what is available on this system)" };
  }
  r.disks = disks.map((d) => {
    try {
      const s = statfsSync(d);
      const used = (s.blocks - s.bfree) * s.bsize, avail = s.bavail * s.bsize, total = used + avail;
      if (!(Number.isFinite(total) && total > 0)) return { path: d, pct: null, error: "zero-size filesystem" };
      return { path: d, pct: Math.round((used / total) * 1000) / 10, freeGB: Math.round((avail / 1073741824) * 10) / 10 };
    } catch (err) {
      return { path: d, error: err.code || err.message };
    }
  });
  r.status = classify({ loadPerCore: r.loadPerCore, cgroupCpuPct: r.cgroupCpuPct, memAvailablePct: r.memory?.availablePct, diskUsedPct: r.disks });
  return r;
}

export function underLimits(snap, { maxLoad = 1.0, minMem = 15, maxCpu, maxDisk } = {}) {
  const why = [];
  if (snap.containerCpus) {
    const limit = maxCpu ?? maxLoad * 100;
    if (!Number.isFinite(snap.cgroupCpuPct)) why.push("this container's CPU use could not be measured");
    else if (snap.cgroupCpuPct > limit) why.push("container CPU " + snap.cgroupCpuPct + "% of its " + snap.containerCpus + "-CPU limit is above " + limit + "%");
  } else {
    if (!Number.isFinite(snap.loadPerCore)) why.push("host load could not be measured");
    else if (snap.loadPerCore > maxLoad) why.push("load " + snap.loadPerCore + " per core is above " + maxLoad);
    if (maxCpu != null) {
      if (!Number.isFinite(snap.cpuPct)) why.push("current CPU could not be measured on this system");
      else if (snap.cpuPct > maxCpu) why.push("CPU " + snap.cpuPct + "% is above " + maxCpu + "%");
    }
  }
  if (!snap.memory || !Number.isFinite(snap.memory.availablePct)) why.push("memory could not be measured");
  else if (snap.memory.availablePct < minMem) why.push("available memory " + snap.memory.availablePct + "% is below " + minMem + "%");
  if (maxDisk != null) {
    const checked = snap.disks || [];
    if (!checked.length) why.push("disk usage could not be measured");
    for (const d of checked) {
      if (d.error || !Number.isFinite(d.pct)) why.push("disk " + d.path + " could not be measured (" + (d.error || "non-finite reading") + ")");
      else if (d.pct > maxDisk) why.push("disk " + d.path + " is " + d.pct + "% full (above " + maxDisk + "%)");
    }
  }
  return { ok: why.length === 0, why };
}

export async function waitForCapacity(limits = {}, { timeoutMs = 600000, firstDelayMs = 5000, maxDelayMs = 60000, take = () => snapshot({ top: 0, disks: limits.disks ?? (limits.maxDisk != null ? [homedir()] : []) }), pause = sleep, log = () => {} } = {}) {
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
  const out = ["# System load, " + r.at, "Host cores: " + r.cores + (r.containerCpus ? " | This container's limit: " + r.containerCpus + " CPUs" : "") + " | Status: " + MARK[r.status.overall], "", "Host load: " + r.load["1m"].toFixed(2) + " / " + r.load["5m"].toFixed(2) + " / " + r.load["15m"].toFixed(2) + " (1m/5m/15m), " + r.loadPerCore + " per host core" + (r.containerCpus ? " (container CPU status: " + MARK[r.status.load] + ")" : ", " + MARK[r.status.load])];
  if (r.cpuPct != null) out.push("CPU now: " + r.cpuPct + "% of the host" + (r.cgroupCpuPct != null ? ", " + r.cgroupCpuPct + "% of this container's limit" : ""));
  if (r.memory) out.push("Memory: " + r.memory.availableGB + " GB free of " + r.memory.totalGB + " GB (" + r.memory.availablePct + "% available, " + r.memory.from + "), " + MARK[r.status.memory]);
  if (r.oomEvents && (r.oomEvents.oomKill > 0 || r.oomEvents.oom > 0)) out.push("OOM events (cgroup memory.events): oom=" + r.oomEvents.oom + ", oom_kill=" + r.oomEvents.oomKill);
  r.disks.forEach((d, i) => out.push("Disk " + d.path + ": " + (d.error ? "unreadable (" + d.error + ")" : d.pct + "% used, " + d.freeGB + " GB free, " + MARK[r.status.disk[i]])));
  if (r.top?.length) {
    out.push("", "| PID | CPU% now | RSS MB | Process |", "|---|---|---|---|");
    for (const p of r.top) out.push("| " + p.pid + " | " + p.cpuPct + " | " + p.rssMB + " | " + p.name + " |");
  } else if (!r.linux) out.push("", "Per-process CPU needs Linux /proc; on this system use top or Activity Monitor and read the current column.");
  return out.join("\n");
}

async function main(argv) {
  const usage = "usage: load.mjs [report] [--top N] [--disk PATH...] [--json]\n       load.mjs check [--max-load N] [--min-mem PCT] [--max-cpu PCT] [--disk PATH --max-disk PCT] [--json]\n       load.mjs wait [--max-load N] [--min-mem PCT] [--max-cpu PCT] [--disk PATH --max-disk PCT] [--timeout SEC] [--json]";
  if (argv.includes("--help") || argv.includes("-h")) { console.log(usage); return 0; }
  const mode = ["report", "check", "wait"].includes(argv[0]) ? argv.shift() : "report";
  const opt = { top: 10, disks: [], limits: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) { throw new Error(a + " needs a value"); } return argv[++i]; };
    if (a === "--json") opt.json = true;
    else if (a === "--top") opt.top = Number(next());
    else if (a === "--disk") opt.disks.push(next());
    else if (a === "--max-load") opt.limits.maxLoad = Number(next());
    else if (a === "--min-mem") opt.limits.minMem = Number(next());
    else if (a === "--max-cpu") opt.limits.maxCpu = Number(next());
    else if (a === "--max-disk") opt.limits.maxDisk = Number(next());
    else if (a === "--timeout") opt.timeoutMs = Number(next()) * 1000;
    else { console.error("unknown option " + a + "\n" + usage); return 2; }
  }
  const nums = [...Object.values(opt.limits), opt.top, ...(opt.timeoutMs != null ? [opt.timeoutMs] : [])];
  if (nums.some((n) => !(Number.isFinite(n) && n >= 0))) { console.error("limits, --top and --timeout must be non-negative numbers"); return 2; }
  if (opt.disks.length && opt.limits.maxDisk == null && mode !== "report") opt.limits.maxDisk = 90;
  const diskList = opt.disks.length ? opt.disks : (opt.limits.maxDisk != null || mode === "report" ? [homedir()] : []);
  if (mode === "wait") {
    const r = await waitForCapacity(opt.limits, {
      timeoutMs: opt.timeoutMs ?? 600000,
      take: () => snapshot({ top: 0, disks: diskList }),
      log: (m) => console.error(m),
    });
    console.log(opt.json ? JSON.stringify(r, null, 2) : r.ok ? "capacity available after " + Math.round(r.waitedMs / 1000) + "s" : "still busy after " + Math.round(r.waitedMs / 1000) + "s: " + r.why.join("; "));
    return r.ok ? 0 : 1;
  }
  const snap = await snapshot({ top: mode === "check" ? 0 : opt.top, disks: diskList });
  if (mode === "check") {
    const r = underLimits(snap, opt.limits);
    console.log(opt.json ? JSON.stringify({ ...r, snapshot: snap }, null, 2) : r.ok ? "under limits" : "busy: " + r.why.join("; "));
    return r.ok ? 0 : 1;
  }
  console.log(opt.json ? JSON.stringify(snap, null, 2) : render(snap));
  return 0;
}

const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  main(process.argv.slice(2)).then((c) => (process.exitCode = c)).catch((err) => { console.error(err.message); process.exitCode = 2; });
}
