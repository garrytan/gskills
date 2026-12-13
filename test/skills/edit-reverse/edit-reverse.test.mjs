import { describe, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyze, build, buildArgs, compare, parseCuts, parseSilences, parseSub, readEdl, shotsFrom, stats } from "../../../skills/edit-reverse/scripts/edit.mjs";

const filterOf = (args) => args[args.indexOf("-filter_complex") + 1];
const ok = (stdout = "", stderr = "") => ({ status: 0, stdout, stderr });
const probeJson = (audio) => JSON.stringify({ streams: [{ codec_type: "video" }, ...(audio ? [{ codec_type: "audio" }] : [])], format: { duration: "12.0" } });
function fakeRun({ audio = true, scene = ok("", "pts_time:4.0\npts_time:8.0"), quiet = ok("", "") } = {}) {
  const calls = [];
  const run = (bin, args) => {
    calls.push([bin, ...args]);
    if (bin === "ffprobe") return ok(probeJson(audio));
    if (args.includes("-filter:v")) return scene;
    if (args.includes("-af")) return quiet;
    if (args.includes("-frames:v") && args.at(-1).endsWith(".jpg")) writeFileSync(args.at(-1), "frame");
    if (args.includes("-filter_complex")) writeFileSync(args.at(-1), "cut");
    return ok();
  };
  return { run, calls };
}
function video() {
  const d = mkdtempSync(join(tmpdir(), "er-"));
  writeFileSync(join(d, "ref.mp4"), "not really a video");
  return d;
}

describe("edit-reverse", () => {
  test("reads cut times and silences from ffmpeg's log", () => {
    expect(parseCuts("[Parsed_showinfo_1] n:0 pts:60 pts_time:2.0 \n[Parsed_showinfo_1] n:1 pts:90 pts_time:3.5")).toEqual([2, 3.5]);
    expect(parseSilences("[silencedetect] silence_start: 4.2\n[silencedetect] silence_end: 5.0 | silence_duration: 0.8")).toEqual([{ start: 4.2, end: 5, length: 0.8 }]);
  });

  test("turns cuts into shots and folds flicker into the shot before", () => {
    const shots = shotsFrom([2, 2.05, 3, 6], 10);
    expect(shots.map((s) => s.length)).toEqual([2.05, 0.95, 3, 4]);
  });

  test("measures pacing, thirds and long holds", () => {
    const shots = shotsFrom([1, 2, 3, 7, 8, 9], 12);
    const s = stats(shots, 12);
    expect(s.shots).toBe(7);
    expect(s.cuts_per_minute).toBe(30);
    expect(s.median_shot).toBe(1);
    expect(s.long_holds.map((h) => h.start)).toEqual([3, 9]);
    expect(s.histogram["2-4s"]).toBe(1);
  });

  test("compares a new cut with the reference within 15%", () => {
    const ref = { cuts_per_minute: 30, median_shot: 2, median_by_third: [1.5, 2, 3] };
    expect(compare(ref, { cuts_per_minute: 33, median_shot: 2.2, median_by_third: [1.6, 2.1, 3.3] }).ok).toBe(true);
    const off = compare(ref, { cuts_per_minute: 20, median_shot: 2, median_by_third: [1.5, 2, 3] });
    expect(off.ok).toBe(false);
    expect(off.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(["cuts per minute"]);
  });

  test("reads an edit list and refuses a bad line", () => {
    expect(readEdl("# mine\na.mp4\t1\t2.5\tHello\nb.mp4\t0\t1\n")).toEqual([{ src: "a.mp4", in: 1, out: 2.5, caption: "Hello" }, { src: "b.mp4", in: 0, out: 1, caption: "" }]);
    expect(() => readEdl("a.mp4\t3\t2")).toThrow();
  });

  test("builds hard cuts, fills the frame, captions from files and fades the music", () => {
    const args = buildArgs([{ src: "a.mp4", in: 1, out: 2.5, caption: "Hi" }, { src: "b.mp4", in: 0, out: 1, caption: "" }], "out.mp4", { size: "1080x1920", music: "bed.mp3", captionDir: "/tmp/c" });
    const f = args[args.indexOf("-filter_complex") + 1];
    expect(f).toContain("scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920");
    expect(f).toContain("drawtext=textfile='/tmp/c/c0.txt'");
    expect(f).not.toContain("c1.txt");
    expect(f).toContain("afade=t=out:st=1.5:d=1");
    expect(args).toContain("yuv420p");
  });

  test("keeps each clip's own audio, gives a clip without audio silence of its length, and mixes music as a quieter bed", () => {
    const edl = [{ src: "a.mp4", in: 1, out: 2.5, caption: "" }, { src: "b.mp4", in: 0, out: 1, caption: "" }];
    const args = buildArgs(edl, "out.mp4", { music: "bed.mp3", audio: [true, false] });
    const f = filterOf(args);
    expect(f).toContain("[0:a]apad,atrim=0:1.5,asetpts=PTS-STARTPTS");
    expect(f).not.toContain("[1:a]");
    expect(f).toContain("anullsrc=r=48000:cl=stereo,atrim=0:1,asetpts=PTS-STARTPTS");
    expect(f).toContain("[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][speech]");
    expect(f).toContain("[2:a]volume=0.25,atrim=0:2.5,afade=t=out:st=1.5:d=1");
    expect(f).toContain("[speech][bed]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a]");
    expect(args.join(" ")).toContain("-map [v] -map [a] -c:a aac");
    const plain = filterOf(buildArgs(edl, "out.mp4", { audio: [true, true] }));
    expect(plain).toContain("[1:a]apad,atrim=0:1");
    expect(plain).toContain("concat=n=2:v=1:a=1[v][a]");
    expect(plain).not.toContain("amix");
  });

  test("build never overwrites unless asked", () => {
    const edl = [{ src: "a.mp4", in: 0, out: 1, caption: "" }];
    expect(buildArgs(edl, "out.mp4")).toContain("-n");
    expect(buildArgs(edl, "out.mp4")).not.toContain("-y");
    expect(buildArgs(edl, "out.mp4", { overwrite: true })).toContain("-y");
  });

  test("analyze writes into a fresh folder and refuses an existing one unless asked", () => {
    const d = video();
    mkdirSync(join(d, "taken"));
    writeFileSync(join(d, "taken", "stats.json"), "{}");
    const { run, calls } = fakeRun();
    expect(analyze(join(d, "ref.mp4"), join(d, "taken"), { run }).error).toContain("already exists");
    expect(calls.length).toBe(0);
    const r = analyze(join(d, "ref.mp4"), join(d, "fresh"), { run, frames: true });
    expect(r.ok).toBe(true);
    expect(r.shots).toBe(3);
    expect(existsSync(join(d, "fresh", "stats.json"))).toBe(true);
    expect(calls.filter((c) => c.includes("-frames:v")).every((c) => c.includes("-n") && !c.includes("-y"))).toBe(true);
    expect(analyze(join(d, "ref.mp4"), join(d, "taken"), { run, overwrite: true }).ok).toBe(true);
  });

  test("analyze reports a failed ffmpeg step instead of reading it as one shot", () => {
    const d = video();
    const scene = fakeRun({ scene: { status: 1, stdout: "", stderr: "Invalid data found when processing input" } });
    const r = analyze(join(d, "ref.mp4"), join(d, "out"), { run: scene.run });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("scene detection failed: Invalid data");
    expect(existsSync(join(d, "out"))).toBe(false);
    const quiet = fakeRun({ quiet: { status: 1, stdout: "", stderr: "boom" } });
    expect(analyze(join(d, "ref.mp4"), join(d, "out2"), { run: quiet.run }).error).toContain("silence detection failed");
    const probeFails = (bin) => (bin === "ffprobe" ? { status: 1, stdout: "", stderr: "moov atom not found" } : ok());
    expect(analyze(join(d, "ref.mp4"), join(d, "out3"), { run: probeFails }).error).toContain("ffprobe failed");
  });

  test("a reference without audio skips silence detection and says so", () => {
    const d = video();
    const { run, calls } = fakeRun({ audio: false });
    const r = analyze(join(d, "ref.mp4"), join(d, "out"), { run });
    expect(r.ok).toBe(true);
    expect(r.audio).toBe(false);
    expect(r.silences).toBe(null);
    expect(calls.some((c) => c.includes("-af"))).toBe(false);
  });

  test("build stops on a shot past its clip's end, on music with no sound and on an existing output, and cleans up its captions", () => {
    const d = video();
    const a = join(d, "ref.mp4"), bed = join(d, "bed.mp3");
    writeFileSync(bed, "music");
    const { run, calls } = fakeRun();
    const edl = [{ src: a, in: 1, out: 6, caption: "" }];
    expect(build([{ src: a, in: 10, out: 14, caption: "" }], join(d, "o.mp4"), { run }).error).toContain("runs past its end");
    expect(build([{ src: a, in: 1, out: 13, caption: "" }], join(d, "o.mp4"), { run }).error).toContain("shot 1: " + a + " is 12 s long");
    expect(calls.some((c) => c[0] === "ffmpeg")).toBe(false);
    const silent = fakeRun({ audio: false });
    expect(build(edl, join(d, "o.mp4"), { music: bed, run: silent.run }).error).toContain("bed.mp3 has no audio stream");
    writeFileSync(join(d, "taken.mp4"), "old");
    expect(build(edl, join(d, "taken.mp4"), { run }).error).toContain("already exists");
    let captionDir = "";
    const r = build([{ src: a, in: 1, out: 6, caption: "50% off" }], join(d, "o.mp4"), { run: (bin, args) => { if (args.includes("-filter_complex")) captionDir = /textfile='([^']+)\/c0\.txt'/.exec(args.join(" "))[1]; return run(bin, args); } });
    expect(r).toMatchObject({ ok: true, shots: 1 });
    expect(captionDir).not.toBe("");
    expect(existsSync(captionDir)).toBe(false);
  });

  test("build refuses an output that is one of its sources or the music, under another spelling or through a symlink", () => {
    const d = video();
    writeFileSync(join(d, "bed.mp3"), "music");
    symlinkSync(join(d, "ref.mp4"), join(d, "link.mp4"));
    const { run, calls } = fakeRun();
    const edl = [{ src: "ref.mp4", in: 0, out: 2, caption: "" }];
    const cwd = process.cwd();
    try {
      process.chdir(d);
      expect(build(edl, "./ref.mp4", { overwrite: true, run }).error).toContain("is one of the inputs");
      expect(build(edl, "link.mp4", { overwrite: true, run }).error).toContain("is one of the inputs");
      expect(build(edl, "./bed.mp3", { music: "bed.mp3", overwrite: true, run }).error).toContain("is one of the inputs");
    } finally {
      process.chdir(cwd);
    }
    expect(calls.length).toBe(0);
  });

  test("build takes local files only and refuses an empty edit list", () => {
    const d = video();
    const { run, calls } = fakeRun();
    expect(build([{ src: "https://example.com/a.mp4", in: 0, out: 2, caption: "" }], join(d, "o.mp4"), { run }).error).toContain("not a local file");
    expect(build([{ src: join(d, "missing.mp4"), in: 0, out: 2, caption: "" }], join(d, "o.mp4"), { run }).error).toContain("not a local file");
    expect(build([{ src: join(d, "ref.mp4"), in: 0, out: 2, caption: "" }], join(d, "o.mp4"), { music: "concat:a.mp3|b.mp3", run }).error).toContain("not a local file");
    expect(build([], join(d, "o.mp4"), { run }).error).toContain("empty");
    expect(calls.length).toBe(0);
    const r = build([{ src: join(d, "ref.mp4"), in: 0, out: 2, caption: "" }], join(d, "o.mp4"), { run });
    expect(r.ok).toBe(true);
    expect(calls.filter((c) => c[0] === "ffmpeg")[0]).toContain(join(d, "ref.mp4"));
  });

  test("build treats an unreadable clip length as unknown instead of refusing every shot", () => {
    const d = video();
    const fake = fakeRun();
    const run = (bin, args) => (bin === "ffprobe" ? ok(JSON.stringify({ streams: [{ codec_type: "video" }, { codec_type: "audio" }], format: { duration: "N/A" } })) : fake.run(bin, args));
    expect(build([{ src: join(d, "ref.mp4"), in: 0, out: 2, caption: "" }], join(d, "o.mp4"), { run })).toMatchObject({ ok: true });
    expect(readFileSync(join(d, "o.mp4"), "utf8")).toBe("cut");
  });

  test("a successful render with no video frame cannot replace a prior cut", () => {
    const d = video();
    const src = join(d, "ref.mp4"), out = join(d, "cut.mp4");
    const edl = [{ src, in: 1, out: 2 }];
    let staged;
    const run = (bin, args) => {
      if (bin === "ffprobe") return ok(JSON.stringify({ streams: [{ codec_type: "video" }] }));
      if (args.includes("-filter_complex")) {
        staged = args.at(-1);
        writeFileSync(staged, "audio only");
        return ok();
      }
      expect(args[args.indexOf("-i") + 1]).toBe(staged);
      expect(args[args.indexOf("-map") + 1]).toBe("0:V:0");
      expect(args).toContain("empty_output");
      return { status: 1, stderr: "no matching video stream" };
    };
    expect(build(edl, out, { run }).error).toContain("video frame");
    expect(readdirSync(d)).toEqual(["ref.mp4"]);
    writeFileSync(out, "prior cut");
    expect(build(edl, out, { run, overwrite: true }).ok).toBe(false);
    expect(readFileSync(out, "utf8")).toBe("prior cut");
    expect(readdirSync(d).sort()).toEqual(["cut.mp4", "ref.mp4"]);
  });

  test("captions are drawn as written, with no % expansion", () => {
    const f = filterOf(buildArgs([{ src: "a.mp4", in: 0, out: 1, caption: "Save 20%" }], "out.mp4", { captionDir: "/tmp/c" }));
    expect(f).toContain("drawtext=textfile='/tmp/c/c0.txt':expansion=none:");
  });

  test("an edit list error names the real line, counting comments and blank lines", () => {
    expect(() => readEdl("# mine\n\na.mp4\t1\t2\nb.mp4\t3\t2\n")).toThrow("EDL line 4");
  });

  test("a third with no shot starting in it has no median, and compare skips it", () => {
    const s = stats(shotsFrom([], 9), 9);
    expect(s.median_by_third).toEqual([9, null, null]);
    expect(compare(s, { cuts_per_minute: 0, median_shot: 9, median_by_third: [9, 2, 2] }).checks.map((c) => c.name)).toEqual(["cuts per minute", "median shot", "median shot, part 1"]);
  });

  test("analyze with frames replaces the old frame set when overwriting", () => {
    const d = video();
    const { run } = fakeRun();
    mkdirSync(join(d, "out", "frames"), { recursive: true });
    writeFileSync(join(d, "out", "frames", "009.jpg"), "old shot");
    expect(analyze(join(d, "ref.mp4"), join(d, "out"), { run, frames: true, overwrite: true }).ok).toBe(true);
    expect(existsSync(join(d, "out", "frames", "009.jpg"))).toBe(false);
  });
});

describe("edit-reverse: an output that is an input under another name", () => {
  test("build refuses a hard link to a source clip even with --overwrite", () => {
    const d = video();
    const a = join(d, "ref.mp4");
    linkSync(a, join(d, "cut.mp4"));
    const { run, calls } = fakeRun();
    const r = build([{ src: a, in: 1, out: 6, caption: "" }], join(d, "cut.mp4"), { run, overwrite: true });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("is one of the inputs");
    expect(calls.some((c) => c[0] === "ffmpeg")).toBe(false);
  });

  test("build compares the path ffmpeg will open, not only the path as typed", () => {
    const d = video();
    mkdirSync(join(d, "real", "sub"), { recursive: true });
    writeFileSync(join(d, "real", "ref.mp4"), "another clip");
    symlinkSync(join(d, "real", "sub"), join(d, "link"));
    linkSync(join(d, "ref.mp4"), join(d, "cut.mp4"));
    const { run, calls } = fakeRun();
    const r = build([{ src: join(d, "link") + "/../ref.mp4", in: 1, out: 6, caption: "" }], join(d, "cut.mp4"), { run, overwrite: true });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("is one of the inputs");
    expect(calls.some((c) => c[0] === "ffmpeg")).toBe(false);
  });
});

describe("edit-reverse: no partial numbers, and nothing fetched", () => {
  for (const artwork of [false, true]) {
    test(`rejects audio ${artwork ? "with" : "without"} cover art before running ffmpeg`, () => {
      const d = video();
      const src = join(d, "ref.mp4");
      const streams = [{ codec_type: "audio" }];
      if (artwork) streams.push({ codec_type: "video", disposition: { attached_pic: 1 } });
      const calls = [];
      const run = (bin, args) => {
        calls.push([bin, ...args]);
        if (bin === "ffprobe") return ok(JSON.stringify({ streams, format: { duration: "3" } }));
        return ok();
      };
      expect(analyze(src, join(d, "out"), { run, frames: true }).error).toContain("no video stream");
      expect(analyze(src, join(d, "out"), { run }).error).toContain("no video stream");
      expect(build([{ src, in: 0, out: 2 }], join(d, "cut.mp4"), { run }).error).toContain("no video stream");
      expect(calls.map(([bin]) => bin)).toEqual(["ffprobe", "ffprobe", "ffprobe"]);
      expect(calls[0].join(" ")).toContain("stream_disposition=attached_pic");
      expect(readdirSync(d)).toEqual(["ref.mp4"]);
    });
  }

  test("uses the video timeline for duration, cuts and frames even when cover art comes first", () => {
    const d = video();
    const fake = fakeRun({ scene: ok() });
    const run = (bin, args) => bin === "ffprobe" ? ok(JSON.stringify({ streams: [
      { codec_type: "video", duration: "90", disposition: { attached_pic: 1 } },
      { codec_type: "video", duration: "3", disposition: { attached_pic: 0 } },
    ] })) : fake.run(bin, args);
    const out = join(d, "out");
    const result = analyze(join(d, "ref.mp4"), out, { run, frames: true });
    expect(result.duration).toBe(3);
    for (const flag of ["-filter:v", "-frames:v"]) {
      const args = fake.calls.find((c) => c.includes(flag));
      expect(args[args.indexOf("-map") + 1]).toBe("0:V:0");
    }
    expect(JSON.parse(readFileSync(join(out, "frames", ".edit-reverse-frames.json"))).files).toEqual(["001.jpg"]);
    expect(readFileSync(join(out, "frames", "001.jpg"), "utf8")).toBe("frame");
  });

  test("build skips clip artwork but accepts audio-only music", () => {
    const d = video();
    const music = join(d, "bed.mp3");
    writeFileSync(music, "music");
    const fake = fakeRun();
    const run = (bin, args) => {
      if (bin !== "ffprobe") return fake.run(bin, args);
      const streams = args.at(-1) === music ? [{ codec_type: "audio" }] : [
        { codec_type: "video", disposition: { attached_pic: 1 } },
        { codec_type: "video", duration: "3" },
      ];
      return ok(JSON.stringify({ streams }));
    };
    const edl = [{ src: join(d, "ref.mp4"), in: 0, out: 2 }];
    expect(build(edl, join(d, "cut.mp4"), { music, run }).ok).toBe(true);
    const graph = filterOf(fake.calls.find(c => c.includes("-filter_complex")));
    expect(graph).toContain("[0:V:0]scale");
    expect(graph).toContain("[1:a]volume");
  });

  for (const problem of ["missing", "empty", "undecodable"]) {
    test(`a zero exit cannot publish or reuse stale files when frame two is ${problem}`, () => {
      const d = video();
      const src = join(d, "ref.mp4");
      const out = join(d, "out");
      const fake = fakeRun();
      const run = (bin, args) => {
        if (args.includes("-frames:v") && args.at(-1).endsWith("002.jpg")) {
          if (problem !== "missing") writeFileSync(args.at(-1), problem === "empty" ? "" : "broken");
          return ok();
        }
        if (args.includes("-i") && args[args.indexOf("-i") + 1].endsWith("002.jpg") && problem === "undecodable") {
          return { status: 1, stderr: "invalid image" };
        }
        return fake.run(bin, args);
      };
      expect(analyze(src, out, { run, frames: true }).error).toContain("shot 2");
      expect(readdirSync(d)).toEqual(["ref.mp4"]);
      mkdirSync(join(out, "frames"), { recursive: true });
      writeFileSync(join(out, "frames", "002.jpg"), "prior");
      writeFileSync(join(out, "stats.json"), "prior stats");
      expect(analyze(src, out, { run, frames: true, overwrite: true }).ok).toBe(false);
      expect(readFileSync(join(out, "frames", "002.jpg"), "utf8")).toBe("prior");
      expect(readFileSync(join(out, "stats.json"), "utf8")).toBe("prior stats");
      expect(readdirSync(join(out, "frames"))).toEqual(["002.jpg"]);
      expect(readdirSync(out).sort()).toEqual(["frames", "stats.json"]);
      expect(readdirSync(d).sort()).toEqual(["out", "ref.mp4"]);
    });
  }

  test("a failed frame leaves no numbers behind in a new folder, and keeps the last good report in an overwritten one", () => {
    const d = video();
    const calls = [];
    const run = (bin, args) => { calls.push(args); if (bin === "ffprobe") return ok(probeJson(true)); if (args.includes("-filter:v")) return ok("", "pts_time:4.0\npts_time:8.0"); if (args.includes("-frames:v")) return { status: 1, stdout: "", stderr: "frame failed" }; return ok("", ""); };
    const r = analyze(join(d, "ref.mp4"), join(d, "out"), { run, frames: true });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("the frame for shot 1 failed");
    expect(existsSync(join(d, "out"))).toBe(false);
    mkdirSync(join(d, "again"));
    writeFileSync(join(d, "again", "stats.json"), "{\"from\": \"an earlier run\"}");
    writeFileSync(join(d, "again", "notes.txt"), "mine");
    mkdirSync(join(d, "again", "frames"));
    writeFileSync(join(d, "again", "frames", "001.jpg"), "earlier frame");
    expect(analyze(join(d, "ref.mp4"), join(d, "again"), { run, frames: true, overwrite: true }).ok).toBe(false);
    expect(readFileSync(join(d, "again", "stats.json"), "utf8")).toBe("{\"from\": \"an earlier run\"}");
    expect(readFileSync(join(d, "again", "frames", "001.jpg"), "utf8")).toBe("earlier frame");
    for (const f of ["shots.tsv", "silences.json"]) expect(existsSync(join(d, "again", f))).toBe(false);
    expect(existsSync(join(d, "again", "notes.txt"))).toBe(true);
    expect(analyze(join(d, "ref.mp4"), join(d, "new", "deeper", "out"), { run, frames: true }).ok).toBe(false);
    expect(existsSync(join(d, "new"))).toBe(false);
    expect(readdirSync(d).filter((n) => n.startsWith("."))).toEqual([]);
  });

  test("every ffprobe and ffmpeg input is limited to local files", () => {
    const d = video();
    const { run, calls } = fakeRun();
    expect(analyze(join(d, "ref.mp4"), join(d, "out"), { run, frames: true }).ok).toBe(true);
    const probe = calls.find((c) => c[0] === "ffprobe");
    expect(probe.join(" ")).toContain("-protocol_whitelist file");
    const ffmpeg = [...calls.filter((c) => c[0] === "ffmpeg").map((c) => c.slice(1)), buildArgs([{ src: "a.mp4", in: 0, out: 1, caption: "" }, { src: "b.mp4", in: 0, out: 1, caption: "" }], "out.mp4", { music: "bed.mp3" })];
    for (const c of ffmpeg) {
      const inputs = c.flatMap((a, i) => (a === "-i" ? [i] : []));
      expect(inputs.length).toBeGreaterThan(0);
      for (const i of inputs) expect(c.slice(i - 2, i)).toEqual(["-protocol_whitelist", "file"]);
    }
  });
});

describe("edit-reverse: safety and input validation", () => {
  test("rejects invalid size, missing binaries, and clears stale frames on overwrite without --frames", () => {
    const d = video();
    const a = join(d, "ref.mp4");
    const { run } = fakeRun();
    expect(build([{ src: a, in: 0, out: 2, caption: "" }], join(d, "out.mp4"), { size: "1080:1920", run }).ok).toBe(false);
    expect(build([{ src: a, in: 0, out: 2, caption: "" }], join(d, "out.mp4"), { size: "1081x1920", run }).ok).toBe(false);
    expect(analyze(a, join(d, "bad-t"), { threshold: 2, run }).ok).toBe(false);
    const missingBin = () => ({ status: null, stdout: "", stderr: "", error: Object.assign(new Error("not found"), { code: "ENOENT" }) });
    expect(analyze(a, join(d, "no-bin"), { run: missingBin }).error).toContain("ffprobe is not installed");

    expect(analyze(a, join(d, "stale"), { run, frames: true }).ok).toBe(true);
    expect(analyze(a, join(d, "stale"), { run, frames: false, overwrite: true }).ok).toBe(true);
    expect(existsSync(join(d, "stale", "frames"))).toBe(false);
  });

  test("failed build with --overwrite leaves the existing output untouched", () => {
    const d = video();
    const a = join(d, "ref.mp4");
    const out = join(d, "existing.mp4");
    writeFileSync(out, "GOOD-PRIOR-CUT");
    const run = (bin, args) => {
      if (bin === "ffprobe") return ok(probeJson(true));
      writeFileSync(args[args.length - 1], "PARTIAL");
      return { status: 1, stdout: "", stderr: "encode boom" };
    };
    const r = build([{ src: a, in: 0, out: 2, caption: "" }], out, { overwrite: true, run });
    expect(r.ok).toBe(false);
    expect(readFileSync(out, "utf8")).toBe("GOOD-PRIOR-CUT");
  });

  test("escapes Windows colons and quotes in caption drawtext paths", () => {
    const f = filterOf(buildArgs([{ src: "a.mp4", in: 0, out: 1, caption: "Hi" }], "out.mp4", { captionDir: "C:\\tmp\\it's" }));
    expect(f).toContain("textfile='C\\:\\\\tmp\\\\it'\\\\''s");
  });
});

describe("edit-reverse: loop 2 hardening", () => {
  test("refuses input inside analyze outDir, validates compare stats & short shots, supports --font and strict flags", () => {
    const d = mkdtempSync(join(tmpdir(), "er-sub-"));
    mkdirSync(join(d, "out", "frames"), { recursive: true });
    const inside = join(d, "out", "frames", "ref.mp4");
    writeFileSync(inside, "video");
    const blocked = analyze(inside, join(d, "out"), { overwrite: true, run: () => ok() });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("lives inside output folder");
    expect(() => compare({}, { cuts_per_minute: 1, median_shot: 1, median_by_third: [1, 1, 1] })).toThrow("not a stats.json");
    expect(() => compare({ cuts_per_minute: 10, median_shot: 1, median_by_third: ["1", 1, 1] }, { cuts_per_minute: 10, median_shot: 1, median_by_third: [1, 1, 1] })).toThrow("not a stats.json");
    expect(() => readEdl("a.mp4\t\t2\thi")).toThrow("EDL line 1");
    expect(readEdl("a.mp4\t1\t2\tcol1\tcol2")[0].caption).toBe("col1\tcol2");
    const refVid = join(d, "ref.mp4");
    writeFileSync(refVid, "video");
    const refBlocked = build([{ src: refVid, in: 0, out: 2, caption: "" }], join(d, "newcut.mp4"), { references: [refVid], run: () => ok() });
    expect(refBlocked.ok).toBe(false);
    expect(refBlocked.error).toContain("matches reference");
    expect(analyze(refVid, join(d, "userframes"), { run: fakeRun().run, frames: true }).ok).toBe(true);
    writeFileSync(join(d, "userframes", "frames", "keep-me.txt"), "user");
    writeFileSync(join(d, "userframes", "frames", "999.jpg"), "user-photo");
    const keepRes = analyze(refVid, join(d, "userframes"), { run: fakeRun().run, frames: false, overwrite: true });
    expect(keepRes.ok).toBe(true);
    expect(keepRes.threshold).toBe(0.3);
    expect(existsSync(join(d, "userframes", "frames", "keep-me.txt"))).toBe(true);
    expect(existsSync(join(d, "userframes", "frames", "999.jpg"))).toBe(true);
    expect(existsSync(join(d, "userframes", "frames", "001.jpg"))).toBe(false);
    // Failed build preserves concurrent sibling files in newly created parent dir
    const nestedOut = join(d, "concurrent", "sub", "out.mp4");
    const sibling = join(d, "concurrent", "sub", "sibling.mp4");
    const failConcurrent = build([{ src: refVid, in: 0, out: 2, caption: "" }], nestedOut, {
      run: (bin) => {
        if (bin === "ffprobe") return ok(probeJson(true));
        writeFileSync(sibling, "CONCURRENT-OK");
        return { status: 1, stdout: "", stderr: "fail" };
      },
    });
    expect(failConcurrent.ok).toBe(false);
    expect(readFileSync(sibling, "utf8")).toBe("CONCURRENT-OK");
    expect(() => readEdl("a.mp4\t1.0\t1.002")).toThrow("at least 0.05 s");
    expect(() => parseSub(["--bogus"], { valueFlags: ["threshold"] })).toThrow("unknown option");
    expect(parseSub(["ref.mp4", "--threshold=0.2"], { valueFlags: ["threshold"] }).values.threshold).toBe("0.2");
    const args = buildArgs([{ src: "a.mp4", in: 0, out: 2, caption: "Hi" }], "out.mp4", { captionDir: "/tmp/c", font: "/tmp/font.ttf" });
    expect(filterOf(args)).toContain("fontfile=");
  });
});
