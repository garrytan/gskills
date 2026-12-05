import { describe, expect, test } from "bun:test";
import { check, grid } from "../../../skills/audience-track-planning/scripts/tracks.mjs";

const plan = () => ({
  rooms: ["Main hall", "Room 2"],
  slots: ["10:00", "10:45"],
  talks: [
    { id: "t1", title: "Hiring a data engineer", interests: ["data teams"], room: "Main hall", slot: "10:00", confirmed: true },
    { id: "t2", title: "Warehouse costs", interests: ["data teams"], room: "Main hall", slot: "10:45", confirmed: false },
    { id: "t3", title: "First pricing page", interests: ["first-time founders"], room: "Room 2", slot: "10:00", confirmed: true },
    { id: "t4", title: "Raising a seed round", interests: ["First-time founders"], room: "Room 2", slot: "10:45", confirmed: true },
  ],
});

describe("audience-track-planning", () => {
  test("a plan that keeps each audience in one room passes and prints the grid", () => {
    expect(check(plan()).ok).toBe(true);
    const g = grid(plan());
    expect(g).toContain("Main hall (data teams)");
    expect(g).toContain("Warehouse costs (unconfirmed)");
  });

  test("two talks for the same audience at the same time are a clash, whatever the case", () => {
    const p = plan();
    p.talks[3].slot = "10:00";
    p.talks[2].slot = "10:45";
    p.talks[3].interests.push("Data Teams");
    const r = check(p);
    expect(r.ok).toBe(false);
    expect(r.clashes).toEqual([{ slot: "10:00", talks: ["t1", "t4"], rooms: ["Main hall", "Room 2"], shared: ["data teams"] }]);
  });

  test("a talk with no audience, a double-booked room and an unknown slot all fail", () => {
    const p = plan();
    p.talks[0].interests = [" "];
    p.talks[1].slot = "10:00";
    p.talks[2].slot = "9:00";
    const problems = check(p).problems.join(" | ");
    expect(problems).toContain("t1 has no audience interests");
    expect(problems).toContain("t2 and t1 are both in Main hall at 10:00");
    expect(problems).toContain("slot \"9:00\", which isn't in the slots list");
  });
});
