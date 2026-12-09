import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { beats, shots } from "../../../skills/comedy-video-skit/scripts/beats.mjs";

describe("comedy-video-skit", () => {
  test("ten seconds: a one-second pause right before the twist, reaction to the end", () => {
    const b = beats(10);
    expect(b.map((x) => x.beat)).toEqual(["HOOK", "SETUP", "ESCALATION", "PAUSE", "TWIST", "REACTION"]);
    const pause = b.find((x) => x.beat === "PAUSE");
    expect(pause.to - pause.from).toBe(1);
    expect(b[b.length - 1].to).toBe(10);
  });

  test("thirty seconds splits the same way", () => {
    expect(beats(30).map((x) => x.label)).toEqual(["00:00\u201300:05", "00:05\u201300:13", "00:13\u201300:21", "00:21\u201300:22", "00:22\u201300:25", "00:25\u201300:30"]);
  });

  test("refuses lengths a single prompt can't carry", () => {
    expect(() => beats(3)).toThrow();
    expect(() => beats(90)).toThrow();
    expect(() => beats(12.5)).toThrow(/integer/);
  });

  test("every beat, the reaction included, gets at least a second at every allowed length", () => {
    for (let n = 6; n <= 60; n++) for (const b of beats(n)) expect(b.to - b.from).toBeGreaterThanOrEqual(1);
  });

  test("CLI prints a clean usage error and exits 2 on invalid input", () => {
    const script = join(import.meta.dirname, "../../../skills/comedy-video-skit/scripts/beats.mjs");
    const r = spawnSync("node", [script, "abc"], { encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("usage: beats.mjs");
  });

  test("shots() partitions any 6..60s skit into shots within --max-shot, each reset to 00:00", () => {
    for (const [total, cap] of [[15, 8], [30, 15], [60, 15], [60, 8]]) {
      const list = shots(total, cap);
      expect(list.reduce((a, s) => a + s.duration, 0)).toBe(total);
      for (const s of list) {
        expect(s.duration).toBeLessThanOrEqual(cap); // gstack-timing-ok: skit beat shot duration budget, not wall-clock elapsed time
        expect(s.beats[0].from).toBe(0);
      }
    }
    const script = join(import.meta.dirname, "../../../skills/comedy-video-skit/scripts/beats.mjs");
    const r = spawnSync("node", [script, "30", "--max-shot", "15"], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("SHOT 1");
    expect(r.stdout).toContain("SHOT 2");
    expect(r.stdout).toContain("PUNCHLINE CLOCK:");
  });

  test("caps REACTION on long skits (31..60s) and includes compiled timeline timestamps in shots()", () => {
    const b60 = beats(60);
    const rx = b60.find((x) => x.beat === "REACTION");
    const tw = b60.find((x) => x.beat === "TWIST");
    expect(rx.to - rx.from).toBeLessThanOrEqual(tw.to - tw.from + 2);
    expect(b60[b60.length - 1].to).toBe(60);
    const s30 = shots(30, 15);
    const lastShot = s30[s30.length - 1];
    const twist = lastShot.beats.find((b) => b.beat === "TWIST");
    expect(twist.globalFrom).toBe(22);
    expect(twist.from).toBeLessThan(twist.globalFrom);
  });
});
