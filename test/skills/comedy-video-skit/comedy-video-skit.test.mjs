import { describe, expect, test } from "bun:test";
import { beats } from "../../../skills/comedy-video-skit/scripts/beats.mjs";

describe("comedy-video-skit", () => {
  test("ten seconds: a one-second pause right before the twist, reaction to the end", () => {
    const b = beats(10);
    expect(b.map((x) => x.beat)).toEqual(["HOOK", "SETUP", "ESCALATION", "PAUSE", "TWIST", "REACTION"]);
    const pause = b.find((x) => x.beat === "PAUSE");
    expect(pause.to - pause.from).toBe(1);
    expect(b[b.length - 1].to).toBe(10);
  });

  test("thirty seconds splits the same way", () => {
    expect(beats(30).map((x) => x.label)).toEqual(["00:00–00:05", "00:05–00:13", "00:13–00:21", "00:21–00:22", "00:22–00:25", "00:25–00:30"]);
  });

  test("refuses lengths a single prompt can't carry", () => {
    expect(() => beats(3)).toThrow();
    expect(() => beats(90)).toThrow();
  });

  test("every beat, the reaction included, gets at least a second at every allowed length", () => {
    for (let n = 6; n <= 60; n++) for (const b of beats(n)) expect(b.to - b.from).toBeGreaterThanOrEqual(1);
  });
});
