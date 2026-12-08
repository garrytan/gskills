import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cgroupDirs, cgroupLimits, classify, parseMeminfo, parseProcStat, parseStat, render, snapshot, underLimits, waitForCapacity } from "../../../skills/system-load/scripts/load.mjs";

describe("system-load", () => {
  test("parses /proc files", () => {
    expect(parseStat("cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 1 2 3")).toEqual({ total: 1000, idle: 850 });
    const p = parseProcStat("42 (my (odd) proc) S 1 42 42 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 1 0 100 1000 300 18446744073709551615");
    expect(p).toEqual({ name: "my (odd) proc", ticks: 300, rssPages: 300 });
    expect(parseMeminfo("MemTotal:       16000000 kB\nMemFree: 1 kB\nMemAvailable:    8000000 kB\n")).toEqual({ total: 16384000000, available: 8192000000 });
    expect(parseMeminfo("nothing")).toBeNull();
  });

  test("reads cgroup v2 limits, ignoring 'max'", () => {
    const root = mkdtempSync(join(tmpdir(), "cg-"));
    writeFileSync(join(root, "cpu.max"), "200000 100000\n");
    writeFileSync(join(root, "memory.max"), String(4 * 1024 ** 3));
    writeFileSync(join(root, "memory.current"), String(3 * 1024 ** 3));
    writeFileSync(join(root, "memory.stat"), "anon 1\ninactive_file " + 1024 ** 3 + "\n");
    expect(cgroupLimits(root)).toEqual({ cpus: 2, memory: { total: 4 * 1024 ** 3, available: 2 * 1024 ** 3 }, dir: root });
    const open = mkdtempSync(join(tmpdir(), "cg-"));
    writeFileSync(join(open, "cpu.max"), "max 100000");
    writeFileSync(join(open, "memory.max"), "max");
    expect(cgroupLimits(open)).toEqual({ dir: open });
    mkdirSync(join(open, "app.slice", "job"), { recursive: true });
    writeFileSync(join(open, "app.slice", "cpu.max"), "50000 100000");
    const dirs = cgroupDirs(open, "0::/app.slice/job\n");
    expect(dirs).toEqual([join(open, "app.slice", "job"), join(open, "app.slice"), open]);
    expect(cgroupLimits(dirs)).toMatchObject({ cpus: 0.5, dir: join(open, "app.slice", "job") });
  });

  test("classifies load, memory and disk", () => {
    expect(classify({ loadPerCore: 0.2, memAvailablePct: 60, diskUsedPct: [{ pct: 40 }] }).overall).toBe("ok");
    expect(classify({ loadPerCore: 1.2, memAvailablePct: 60 }).overall).toBe("watch");
    expect(classify({ loadPerCore: 0.2, memAvailablePct: 10 }).memory).toBe("alert");
    expect(classify({ loadPerCore: 0.2, memAvailablePct: 50, diskUsedPct: [{ pct: 95 }] }).overall).toBe("alert");
  });

  test("limits and waiting with backoff", async () => {
    const busy = { loadPerCore: 2, memory: { availablePct: 50 } }, calm = { loadPerCore: 0.3, memory: { availablePct: 50 } };
    expect(underLimits(busy, { maxLoad: 1 })).toEqual({ ok: false, why: ["load 2 per core is above 1"] });
    expect(underLimits({ loadPerCore: 0.1, memory: { availablePct: 10 }, cpuPct: 95 }, { minMem: 15, maxCpu: 80 }).why.length).toBe(2);
    expect(underLimits({ loadPerCore: 0.1, memory: { availablePct: 50 } }, { maxCpu: 80 }).ok).toBe(false);
    const ctr = { loadPerCore: 9, containerCpus: 2, cgroupCpuPct: 30, memory: { availablePct: 50 } };
    expect(underLimits(ctr, { maxLoad: 1 }).ok).toBe(true);
    expect(underLimits({ ...ctr, cgroupCpuPct: 120 }, { maxLoad: 1 }).ok).toBe(false);
    expect(underLimits({ ...ctr, cgroupCpuPct: null }, {}).ok).toBe(false);
    await expect(waitForCapacity({}, { timeoutMs: NaN, take: async () => calm })).rejects.toThrow();
    const seq = [busy, busy, calm];
    const pauses = [];
    const r = await waitForCapacity({ maxLoad: 1 }, { take: async () => seq.shift(), pause: async (ms) => pauses.push(ms), firstDelayMs: 5000 });
    expect(r.ok).toBe(true);
    expect(pauses).toEqual([5000, 10000]);
    const never = await waitForCapacity({ maxLoad: 1 }, { take: async () => busy, pause: async () => {}, timeoutMs: 20000, firstDelayMs: 5000 });
    expect(never.ok).toBe(false);
    expect(never.waitedMs).toBe(15000);
  });

  test("a live snapshot renders without command lines", async () => {
    const s = await snapshot({ intervalMs: 200, top: 3, disks: [tmpdir()] });
    expect(s.cores).toBeGreaterThan(0);
    expect(s.status.overall).toMatch(/ok|watch|alert|unknown/);
    if (s.linux) expect(s.top.every((p) => typeof p.name === "string" && !("args" in p))).toBe(true);
    expect(render(s)).toContain("# System load");
  });

  test("non-finite disk usage blocks capacity checks and classifies as unknown", () => {
    expect(classify({ loadPerCore: 0.2, memAvailablePct: 50, diskUsedPct: [{ path: "/pseudo", pct: Number.NaN }] }).disk).toEqual(["unknown"]);
    const res = underLimits({ loadPerCore: 0.2, memory: { availablePct: 50 }, disks: [{ path: "/pseudo", pct: Number.NaN }] }, { maxDisk: 85 });
    expect(res.ok).toBe(false);
    expect(res.why[0]).toContain("could not be measured");
  });
});
