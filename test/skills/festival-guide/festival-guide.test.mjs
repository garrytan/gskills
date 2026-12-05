import { describe, expect, test } from "bun:test";
import { check, score } from "../../../skills/festival-guide/scripts/itinerary.mjs";

const pick = (title, venue, start, end, over = {}) => ({ title, venue, start, end, state: "ADVANCE BUZZ", reviews: [], scores: { taste: 1, reviews: 0.5, makers: 1, cast: 1, festival: 1, schedule: 1 }, ...over });

describe("festival-guide", () => {
  test("a walkable day passes and comes back in time order with scores", () => {
    const r = check({ picks: [pick("B", "Hall", "2030-09-06T21:00", "2030-09-06T22:40"), pick("A", "Theatre", "2030-09-06T18:00", "2030-09-06T19:50", { state: "REVIEWED", reviews: ["https://example.com/review"] })] });
    expect(r.ok).toBe(true);
    expect(r.itinerary.map((p) => p.title)).toEqual(["A", "B"]);
    expect(r.itinerary[0].score).toBe(90);
  });

  test("overlaps, a short walk between venues and a duplicate screening fail", () => {
    const r = check({ picks: [
      pick("A", "Theatre", "2030-09-06T18:00", "2030-09-06T19:50"),
      pick("B", "Hall", "2030-09-06T19:30", "2030-09-06T21:00"),
      pick("C", "Theatre", "2030-09-06T21:20", "2030-09-06T23:00"),
      pick("C", "Theatre", "2030-09-06T21:20", "2030-09-06T23:00"),
    ] });
    const p = r.problems.join(" | ");
    expect(p).toContain("A and B overlap");
    expect(p).toContain("only 20 minutes from B (Hall) to C (Theatre); allow 40");
    expect(p).toContain("C at 2030-09-06T21:20 is listed twice");
  });

  test("a review state must be one of the four, and REVIEWED needs a review link", () => {
    const r = check({ picks: [pick("A", "Theatre", "2030-09-06T18:00", "2030-09-06T19:50", { state: "REVIEWED" }), pick("B", "Theatre", "2030-09-07T18:00", "2030-09-07T19:50", { state: "GREAT REVIEWS" })] });
    expect(r.problems).toContain("A: REVIEWED needs at least one review link");
    expect(r.problems.some((x) => x.startsWith("B: state must be one of"))).toBe(true);
  });

  test("weights add to 100, missing reviews count as neutral, and a bad score is refused", () => {
    expect(score({ taste: 1, reviews: 1, makers: 1, cast: 1, festival: 1, schedule: 1 })).toBe(100);
    expect(score({ taste: 0, makers: 0, cast: 0, festival: 0, schedule: 0 })).toBe(10);
    expect(() => score({ taste: 2 })).toThrow("between 0 and 1");
  });
});
