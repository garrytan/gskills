import { describe, expect, test } from "bun:test";
import { check, parseMinutes, rank, score } from "../../../skills/festival-guide/scripts/itinerary.mjs";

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

describe("festival-guide validation hardening", () => {
  test("catches non-adjacent overlaps, mixed timezone formats, empty picks, missing venue/title, negative buffers and bad score keys", () => {
    const overlap3 = check({
      picks: [
        pick("Long", "Theatre", "2030-09-06T18:00-04:00", "2030-09-06T21:30-04:00"),
        pick("Short", "Hall", "2030-09-06T18:15-04:00", "2030-09-06T19:00-04:00"),
        pick("Third", "Hall", "2030-09-06T19:45-04:00", "2030-09-06T21:00-04:00"),
      ],
    });
    expect(overlap3.ok).toBe(false);
    expect(overlap3.problems).toContain("Long and Short overlap");
    expect(overlap3.problems).toContain("Long and Third overlap");

    const mixed = check({
      picks: [
        pick("A", "Theatre", "2030-09-06T18:00", "2030-09-06T19:30"),
        pick("B", "Theatre", "2030-09-06T20:00-04:00", "2030-09-06T21:30-04:00"),
      ],
    });
    expect(mixed.ok).toBe(false);
    expect(mixed.problems.some((x) => x.includes("mix explicit timezone offsets"))).toBe(true);

    expect(check({ picks: [] }).ok).toBe(false);
    const badMeta = check({ buffers: { same_venue: -5, other_venue: 40 }, picks: [pick("", "", "2030-09-06T18:00", "2030-09-06T19:30")] });
    expect(badMeta.problems.some((x) => x.includes("same_venue"))).toBe(true);
    expect(badMeta.problems.some((x) => x.includes("title is required"))).toBe(true);
    expect(badMeta.problems.some((x) => x.includes("venue is required"))).toBe(true);

    expect(() => score({ director: 1, taste: 1, makers: 1, cast: 1, festival: 1, schedule: 1 })).toThrow(/unknown score key/);
    expect(() => score({})).toThrow(/missing required score parts/);
  });

  test("normalizes venue casing and whitespace for transfer buffers", () => {
    const r = check({
      picks: [
        pick("A", "Main Theatre", "2030-09-06T18:00-04:00", "2030-09-06T19:30-04:00"),
        pick("B", " main theatre ", "2030-09-06T19:50-04:00", "2030-09-06T21:00-04:00"),
      ],
    });
    expect(r.ok).toBe(true);
  });

  test("rejects impossible calendar dates, enforces state-aligned reviews score, flags duplicate films, and supports rank mode", () => {
    expect(Number.isNaN(parseMinutes("2030-02-30T18:00-04:00"))).toBe(true);
    expect(Number.isFinite(parseMinutes("2028-02-29T18:00-04:00"))).toBe(true);
    const buzzCheating = check({ picks: [pick("Buzz", "Hall", "2030-09-06T18:00", "2030-09-06T19:30", { state: "ADVANCE BUZZ", scores: { taste: 1, reviews: 0.95, makers: 1, cast: 1, festival: 1, schedule: 1 } })] });
    expect(buzzCheating.ok).toBe(false);
    expect(buzzCheating.problems.some((x) => x.includes("neutral scores.reviews = 0.5"))).toBe(true);
    const revMissing = check({ picks: [pick("Rev", "Hall", "2030-09-06T18:00", "2030-09-06T19:30", { state: "REVIEWED", reviews: ["https://example.com/r"], scores: { taste: 1, makers: 1, cast: 1, festival: 1, schedule: 1 } })] });
    expect(revMissing.ok).toBe(false);
    expect(revMissing.problems.some((x) => x.includes("explicit scores.reviews"))).toBe(true);
    const repeatFilm = check({ picks: [pick("Same Film", "Hall", "2030-09-06T18:00", "2030-09-06T19:30"), pick("Same Film", "Theatre", "2030-09-07T18:00", "2030-09-07T19:30")] });
    expect(repeatFilm.ok).toBe(false);
    expect(repeatFilm.problems.some((x) => x.includes("scheduled more than once"))).toBe(true);
    const ranked = rank({ picks: [
      { title: "Low", state: "ADVANCE BUZZ", scores: { taste: 0.2, reviews: 0.5, makers: 0.2, cast: 0.2, festival: 0.2, schedule: 0.2 } },
      { title: "High", state: "REVIEWED", reviews: ["https://example.com/r"], scores: { taste: 0.9, reviews: 0.9, makers: 0.9, cast: 0.9, festival: 0.9, schedule: 0.9 } },
    ] });
    expect(ranked.ok).toBe(true);
    expect(ranked.ranked.map((x) => x.title)).toEqual(["High", "Low"]);
  });

  test("validates review URLs strictly, enforces boolean allow_repeat, attendance windows, and candidates/array rank input", () => {
    const badUrl = check({ picks: [pick("Bad", "Hall", "2030-09-06T18:00", "2030-09-06T19:30", { state: "REVIEWED", reviews: ["https://"] })] });
    expect(badUrl.ok).toBe(false);
    expect(badUrl.problems.some((x) => x.includes("invalid review URL"))).toBe(true);
    const badRepeat = check({
      picks: [
        pick("Dup", "Hall", "2030-09-06T18:00", "2030-09-06T19:30"),
        pick("Dup", "Theatre", "2030-09-07T18:00", "2030-09-07T19:30", { allow_repeat: "false" }),
      ],
    });
    expect(badRepeat.ok).toBe(false);
    expect(badRepeat.problems.some((x) => x.includes("allow_repeat must be a boolean"))).toBe(true);
    const outWindow = check({
      arrival: "2030-09-06T19:00",
      departure: "2030-09-07T20:00",
      picks: [pick("Early", "Hall", "2030-09-06T18:00", "2030-09-06T19:30")],
    });
    expect(outWindow.ok).toBe(false);
    expect(outWindow.problems.some((x) => x.includes("before arrival"))).toBe(true);
    const rankedCand = rank({ candidates: [{ title: "NoSched", state: "ADVANCE BUZZ", scores: { taste: 0.8, makers: 0.8, cast: 0.8, festival: 0.8 } }] });
    expect(rankedCand.ok).toBe(true);
    expect(rankedCand.ranked[0].score).toBe(71);
    const fcReview = check({ picks: [pick("Good", "Hall", "2030-09-06T18:00", "2030-09-06T19:30", { state: "REVIEWED", reviews: ["https://fdic.gov/review", "https://fcnews.example.com/film"] })] });
    expect(fcReview.ok).toBe(true);
    const ulaReview = check({ picks: [pick("BadV6", "Hall", "2030-09-06T18:00", "2030-09-06T19:30", { state: "REVIEWED", reviews: ["https://[fd00::1]/review"] })] });
    expect(ulaReview.ok).toBe(false);
  });
});
