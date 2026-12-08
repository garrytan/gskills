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
    expect(problems).toContain('slot "9:00", which isn\'t in the slots list');
  });

  test("catches cross-slot room splits, missing titles, non-boolean confirmed, empty talks and null roots", () => {
    expect(check(null).ok).toBe(false);
    expect(check({ rooms: ["A"], slots: ["10:00"], talks: [] }).problems).toContain("the plan needs at least one talk");
    const p = plan();
    p.talks[1].room = "Room 2";
    p.talks[1].slot = "11:30";
    p.slots.push("11:30");
    const split = check(p);
    expect(split.ok).toBe(false);
    expect(split.clashes).toEqual([]);
    expect(split.room_splits).toEqual([{ interest: "data teams", rooms: ["Main hall", "Room 2"] }]);

    const bad = plan();
    bad.talks[0].title = " ";
    bad.talks[1].confirmed = "no";
    const probs = check(bad).problems.join(" | ");
    expect(probs).toContain("t1 has no title");
    expect(probs).toContain("t2 needs a boolean confirmed status");
  });

  test("grid includes folded secondary audiences, escapes pipes and shows double-booked talks", () => {
    const p = plan();
    p.talks[1].interests = ["data teams", "analytics leads"];
    p.talks[0].title = "A | B testing";
    p.talks.push({ id: "t5", title: "Double booked", interests: ["data teams"], room: "Main hall", slot: "10:00", confirmed: false });
    const g = grid(p);
    expect(g).toContain("Main hall (data teams, analytics leads)");
    expect(g).toContain("A \\| B testing; Double booked (unconfirmed)");
  });

  test("rejects duplicate rooms/slots/ids and non-string tags, and supports primary_interest and allow_split", () => {
    const bad = {
      rooms: ["Main", "Main", ""],
      slots: ["10:00", "10:00"],
      talks: [
        { id: "t1", title: "A", interests: [null, "data"], room: "Main", slot: "10:00", confirmed: true },
        { id: "t1", title: "B", interests: ["data"], room: "Ghost", slot: "Bad", confirmed: true },
      ],
    };
    const br = check(bad);
    expect(br.ok).toBe(false);
    const joined = br.problems.join(" | ");
    expect(joined).toContain("duplicate room");
    expect(joined).toContain("duplicate slot");
    expect(joined).toContain("duplicate talk id");
    expect(joined).toContain("non-string audience interest");
    expect(joined).not.toContain("undefined");

    const cross = {
      rooms: ["Main hall", "Room 2"],
      slots: ["10:00", "10:45"],
      talks: [
        { id: "t1", title: "A", interests: ["data teams"], room: "Main hall", slot: "10:00", confirmed: true },
        { id: "t2", title: "B", interests: ["founders", "data teams"], primary_interest: "founders", room: "Room 2", slot: "10:45", confirmed: true },
      ],
    };
    expect(check(cross).ok).toBe(true);
    const allowed = plan();
    allowed.allow_split = ["data teams"];
    allowed.talks[1].room = "Room 2";
    allowed.talks[1].slot = "11:30";
    allowed.slots.push("11:30");
    expect(check(allowed).ok).toBe(true);
  });

  test("requires id unconditionally, rejects empty tags in mixed lists, and escapes HTML/Markdown in grid cells", () => {
    const missingId = plan();
    delete missingId.talks[0].id;
    expect(check(missingId).problems.some((x) => x.includes("missing a non-empty string id"))).toBe(true);
    const mixedEmpty = plan();
    mixedEmpty.talks[0].interests = ["data teams", "   "];
    expect(check(mixedEmpty).problems.some((x) => x.includes("empty audience interest"))).toBe(true);
    const xss = plan();
    xss.talks[0].title = "[Click](https://evil.example) <img src=x>";
    const g = grid(xss);
    expect(g).toContain("\\[Click\\]");
    expect(g).toContain("&lt;img src=x&gt;");
  });
});
