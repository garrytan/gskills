import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkClip, clipText, cutClips, nextBatch, srt } from "../../../skills/audio-archive-to-clips/scripts/clips.mjs";

const segs = [
  { start: 140, end: 150, text: "So the first hire matters more than you think." },
  { start: 150, end: 165, text: "We kept them two years too long." },
  { start: 165, end: 172, text: "That's the lesson." },
  { start: 200, end: 210, text: "Unrelated later bit." },
];
const good = { source: "talk.m4a", clip_start: 142.6, clip_end: 171.3, short_title: "Hire for the next year", hook_line: "Nobody fires the wrong first hire", score: 82, score_reason: 'ends in "we kept them two years too long"', rights: "own" };

describe("audio-archive-to-clips", () => {
  test("follows the fixed ladder", () => {
    expect([0, 1, 5, 10, 50, 100, 230].map((d) => nextBatch(d, 300))).toEqual([1, 4, 5, 40, 50, 200, 70]);
    expect(nextBatch(3, 3)).toBe(0);
    expect(nextBatch(0, 3)).toBe(1);
  });

  test("passes a well-formed, grounded clip", () => {
    expect(clipText(segs, 142.6, 171.3)).toBe("So the first hire matters more than you think. We kept them two years too long. That's the lesson.");
    expect(checkClip(good, segs)).toEqual([]);
  });

  test("catches long titles, punctuation, invented quotes, missing rights and keyword scores", () => {
    const bad = { ...good, short_title: "A title that is far too long here", hook_line: "Listen to this.", score_reason: 'about "the green room"', rights: undefined, virality_score: 99 };
    const p = checkClip(bad, segs);
    expect(p).toContain("short_title needs 1 to 6 words");
    expect(p).toContain("hook_line has no closing punctuation");
    expect(p.some((x) => x.includes("the green room"))).toBe(true);
    expect(p.some((x) => x.startsWith("rights must say"))).toBe(true);
    expect(p.some((x) => x.startsWith("virality_score"))).toBe(true);
    expect(checkClip({ ...good, clip_end: 140 }, segs)[0]).toContain("clip_end must be after");
  });

  test("writes captions timed from the clip start", () => {
    expect(srt(segs, 142.6, 171.3)).toBe("1\n00:00:00,000 --> 00:00:07,400\nSo the first hire matters more than you think.\n\n2\n00:00:07,400 --> 00:00:22,400\nWe kept them two years too long.\n\n3\n00:00:22,400 --> 00:00:28,700\nThat's the lesson.\n");
  });

  test("cuts only clips that pass, without touching the source", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aac-"));
    writeFileSync(join(dir, "talk.m4a"), "SOURCE");
    const src = join(dir, "talk.m4a");
    const calls = [];
    const run = async (file, args) => { calls.push(args); writeFileSync(args[args.length - 1], "clip"); return { code: 0 }; };
    const r = await cutClips([{ ...good, source: src }, { ...good, source: src, rights: "found it online" }], join(dir, "out"), { run, transcripts: { [src]: segs } });
    expect(r.map((x) => x.ok)).toEqual([true, false]);
    expect(calls.length).toBe(1);
    expect(calls[0].slice(3, 7)).toEqual(["-ss", "142.6", "-to", "171.3"]);
    expect(calls[0].slice(7, 10)).toEqual(["-protocol_whitelist", "file", "-i"]);
    expect(existsSync(r[0].captions)).toBe(true);
    expect(readFileSync(src, "utf8")).toBe("SOURCE");
  });
});
