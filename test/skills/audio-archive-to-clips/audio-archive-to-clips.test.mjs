import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkClip, clipText, clipWarnings, cutClips, nextBatch, srt } from "../../../skills/audio-archive-to-clips/scripts/clips.mjs";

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

  test("rejects missing transcripts, non-overlapping times, negative starts and silent overwrites", async () => {
    expect(checkClip(good, []).some((x) => x.includes("no transcript segments"))).toBe(true);
    expect(checkClip({ ...good, clip_start: 500, clip_end: 530 }, segs).some((x) => x.includes("no transcript segments overlap"))).toBe(true);
    expect(checkClip({ ...good, clip_start: -5, clip_end: 20 }, segs).some((x) => x.includes("clip_end must be after"))).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "aac-noclobber-"));
    const src = join(dir, "talk.m4a");
    writeFileSync(src, "SOURCE");
    const calls = [];
    const run = async (_f, args) => { calls.push(args); writeFileSync(args[args.length - 1], "clip"); return { code: 0 }; };
    const outDir = join(dir, "out");
    const first = await cutClips([{ ...good, source: src }], outDir, { run, transcripts: { [src]: segs } });
    expect(first[0].ok).toBe(true);
    expect(calls[0][2]).toBe("-n");
    const second = await cutClips([{ ...good, source: src }], outDir, { run, transcripts: { [src]: segs } });
    expect(second[0].ok).toBe(false);
    expect(second[0].problems[0]).toContain("already exists");
    expect(calls.length).toBe(1);
    const forced = await cutClips([{ ...good, source: src }], outDir, { run, transcripts: { [src]: segs }, overwrite: true });
    expect(forced[0].ok).toBe(true);
    expect(calls[1][2]).toBe("-y");
  });

  test("enforces Unicode whole-word quotes, score bounds, hms rounding carry, source duration probe, and boundary warnings", async () => {
    const nonLatinSegs = [{ start: 10, end: 25, text: "Привет мир, сегодня говорим о росте." }];
    const badQuote = { ...good, clip_start: 10, clip_end: 25, score_reason: 'says "неизвестное слово"' };
    expect(checkClip(badQuote, nonLatinSegs).some((x) => x.includes("quotes words"))).toBe(true);
    const okQuote = { ...good, clip_start: 10, clip_end: 25, score_reason: 'says "привет мир"' };
    expect(checkClip(okQuote, nonLatinSegs)).toEqual([]);
    expect(checkClip({ ...good, score: 150 }, segs).some((x) => x.includes("0 to 100"))).toBe(true);
    expect(srt([{ start: 0, end: 59.9999, text: "Carry" }], 0, 59.9999)).toContain("00:01:00,000");
    expect(clipWarnings(good, segs).some((w) => w.includes("straddling"))).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "aac-dur-"));
    const src = join(dir, "short.m4a");
    writeFileSync(src, "SOURCE");
    const res = await cutClips([{ ...good, source: src }], join(dir, "out"), {
      run: async () => ({ code: 0 }),
      probe: async () => ({ code: 0, stdout: "100.0\n" }),
      transcripts: { [src]: segs },
    });
    expect(res[0].ok).toBe(false);
    expect(res[0].problems[0]).toContain("exceeds source duration");
  });

  test("rejects inverted segments, whitespace titles, missing score/reason, overlapping coverage inflation, and unreadable duration", async () => {
    const inverted = [{ start: 9, end: 4, text: "backwards" }];
    expect(checkClip({ ...good, clip_start: 4, clip_end: 10 }, inverted).length).toBeGreaterThan(0);
    expect(srt(inverted, 4, 10)).toBe("");
    const blanks = checkClip({ ...good, short_title: "   ", hook_line: 42, score: undefined, score_reason: "line1\nline2" }, segs);
    expect(blanks.join("|")).toContain("short_title needs 1 to 6 words");
    expect(blanks.join("|")).toContain("hook_line needs 1 to 8 words");
    expect(blanks.join("|")).toContain("0 to 100");
    expect(blanks.join("|")).toContain("one-line score_reason");
    const dupSegs = [{ start: 0, end: 4, text: "hello" }, { start: 0, end: 4, text: "hello again" }];
    const warns = clipWarnings({ clip_start: 0, clip_end: 12 }, dupSegs);
    expect(warns.some((w) => w.includes("33%"))).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "aac-unreadable-"));
    const src = join(dir, "bad.m4a");
    writeFileSync(src, "BAD");
    const r = await cutClips([{ ...good, source: src }], join(dir, "out"), {
      run: async () => ({ code: 0 }),
      probe: async () => ({ code: 1, stdout: "" }),
      transcripts: { [src]: segs },
    });
    expect(r[0].ok).toBe(false);
    expect(r[0].problems[0]).toContain("could not read source duration");
    const mixDir = mkdtempSync(join(tmpdir(), "aac-nonstring-"));
    const okSrc = join(mixDir, "ok.m4a");
    writeFileSync(okSrc, "AUDIO");
    const mix = await cutClips(
      [{ ...good, source: okSrc }, { ...good, short_title: "Bad row", source: 12345 }],
      join(mixDir, "out"),
      { run: async (_b, args) => { writeFileSync(args[args.length - 1], "OUT"); return { code: 0 }; }, probe: null, transcripts: { [okSrc]: segs } }
    );
    expect(mix[0].ok).toBe(true);
    expect(mix[1].ok).toBe(false);
  });
});
