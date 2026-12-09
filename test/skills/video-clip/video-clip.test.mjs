import { describe, expect, test } from "bun:test";
import { existsSync, linkSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { checkTranscript, cutArgs, parseSubArgs, seconds, transcribe } from "../../../skills/video-clip/scripts/clip.mjs";

function audioDir() {
  const d = mkdtempSync(join(tmpdir(), "vc-"));
  writeFileSync(join(d, "clip-1.wav"), "RIFF fake audio");
  return d;
}
function fakeFetch(status, body) {
  const calls = [];
  const fetchFn = async (url, init) => { calls.push({ url, init }); return { ok: status >= 200 && status < 300, status, text: async () => body }; };
  return { fetchFn, calls };
}

describe("video-clip", () => {
  test("reads seconds, mm:ss and hh:mm:ss", () => {
    expect(seconds("90")).toBe(90);
    expect(seconds("12:31.2")).toBeCloseTo(751.2);
    expect(seconds("1:02:03")).toBe(3723);
    expect(() => seconds("soon")).toThrow();
  });

  test("re-encodes instead of stream copying, with pre-roll and tail", () => {
    const c = cutArgs("in.mp4", "10", "20", "out.mp4");
    expect(c.from).toBeCloseTo(9.6);
    expect(c.to).toBeCloseTo(20.5);
    expect(c.args).not.toContain("copy");
    expect(c.args).toContain("libx264");
    expect(c.args.join(" ")).toContain("-pix_fmt yuv420p");
    expect(c.args.join(" ")).toContain("+faststart");
    expect(c.args.indexOf("-ss")).toBeLessThan(c.args.indexOf("-i"));
  });

  test("never seeks before zero and refuses an end before the start", () => {
    expect(cutArgs("in.mp4", 0.1, 3, "o.mp4").from).toBe(0);
    expect(() => cutArgs("in.mp4", 30, 10, "o.mp4", { pre: 0, tail: 0 })).toThrow();
  });

  test("checks the raw start and end before padding, and the pads themselves", () => {
    expect(() => cutArgs("in.mp4", 10.3, 10, "o.mp4")).toThrow("the end must come after the start");
    expect(() => cutArgs("in.mp4", 10, 10, "o.mp4")).toThrow("the end must come after the start");
    expect(() => cutArgs("in.mp4", -1, 10, "o.mp4")).toThrow("zero or more");
    expect(() => cutArgs("in.mp4", 1, Infinity, "o.mp4")).toThrow("zero or more");
    expect(() => cutArgs("in.mp4", 1, 2, "o.mp4", { pre: NaN })).toThrow("--pre and --tail");
    expect(() => cutArgs("in.mp4", 1, 2, "o.mp4", { tail: -0.5 })).toThrow("--pre and --tail");
  });

  test("vertical crops the largest centred 9:16 area any input has, then scales to 1080x1920", () => {
    expect(cutArgs("in.mp4", 1, 2, "o.mp4", { vertical: true }).args.join(" ")).toContain("-vf crop=w='min(iw,ih*9/16)':h='min(ih,iw*16/9)',scale=1080:1920,setsar=1");
  });

  test("never overwrites unless asked", () => {
    const plain = cutArgs("in.mp4", 1, 2, "o.mp4").args;
    expect(plain).toContain("-n");
    expect(plain).not.toContain("-y");
    expect(cutArgs("in.mp4", 1, 2, "o.mp4", { overwrite: true }).args).toContain("-y");
  });

  test("transcribe refuses to write the transcript over the input audio", async () => {
    const d = audioDir();
    const { fetchFn, calls } = fakeFetch(200, "text");
    const r = await transcribe(join(d, "clip-1.wav"), join(d, "clip-1.wav"), { key: "test-key", fetchFn, overwrite: true });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("is the input audio");
    expect(calls.length).toBe(0);
  });

  test("transcribe sends the audio with the key from the environment and writes the text on success", async () => {
    const d = audioDir();
    const { fetchFn, calls } = fakeFetch(200, "So the real reason we built it.\n");
    const r = await transcribe(join(d, "clip-1.wav"), join(d, "clip-1.txt"), { key: "test-key", yes: true, fetchFn });
    expect(r.ok).toBe(true);
    expect(readFileSync(join(d, "clip-1.txt"), "utf8")).toBe("So the real reason we built it.\n");
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers.Authorization).toBe("Bearer test-key");
    expect(calls[0].init.body.get("model")).toBe("gpt-transcribe");
    expect(calls[0].init.body.get("file").name).toBe("clip-1.wav");
    const other = fakeFetch(200, "x");
    await transcribe(join(d, "clip-1.wav"), join(d, "clip-1b.txt"), { key: "test-key", yes: true, fetchFn: other.fetchFn, model: "whisper-1" });
    expect(other.calls[0].init.body.get("model")).toBe("whisper-1");
  });

  test("transcribe writes nothing on an HTTP error, without a key, or over an existing file", async () => {
    const d = audioDir();
    const bad = fakeFetch(401, JSON.stringify({ error: { code: "invalid_api_key", message: "Incorrect API key provided: te**ey" } }));
    const r = await transcribe(join(d, "clip-1.wav"), join(d, "clip-1.txt"), { key: "test-key", yes: true, fetchFn: bad.fetchFn });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("HTTP 401 (invalid_api_key)");
    expect(r.error).not.toContain("te**ey");
    expect(existsSync(join(d, "clip-1.txt"))).toBe(false);
    const none = fakeFetch(200, "x");
    expect((await transcribe(join(d, "clip-1.wav"), join(d, "clip-1.txt"), { key: "", fetchFn: none.fetchFn })).error).toContain("OPENAI_API_KEY");
    writeFileSync(join(d, "taken.txt"), "keep me");
    expect((await transcribe(join(d, "clip-1.wav"), join(d, "taken.txt"), { key: "test-key", fetchFn: none.fetchFn })).error).toContain("already exists");
    expect(none.calls.length).toBe(0);
    expect(readFileSync(join(d, "taken.txt"), "utf8")).toBe("keep me");
  });

  test("checks the first and last words of the transcript", () => {
    const text = "So, the real reason we built it... and that changed everything.";
    expect(checkTranscript(text, { first: "so the real reason", last: "and that changed everything" }).ok).toBe(true);
    const cut = checkTranscript("eal reason we built it and that changed", { first: "the real reason", last: "changed everything" });
    expect(cut.ok).toBe(false);
    expect(cut.problems.length).toBe(2);
    expect(cut.problems[0]).toContain("start earlier");
  });

  test("refuses a check with no expected words", () => {
    const r = checkTranscript("anything at all", {});
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toContain("nothing to check");
    expect(checkTranscript("anything", { first: "...", last: " " }).ok).toBe(false);
  });

  test("compares words in any script, after Unicode normalisation", () => {
    expect(checkTranscript("Привет, мир!", { first: "пока" }).ok).toBe(false);
    expect(checkTranscript("Привет, мир!", { first: "привет", last: "мир" }).ok).toBe(true);
    expect(checkTranscript("ＨＥＬＬＯ world «again»", { first: "hello", last: "again" }).ok).toBe(true);
    expect(checkTranscript("¿Qué pasó? Nada.", { first: "qué pasó", last: "nada" }).ok).toBe(true);
    expect(checkTranscript("¿Que paso? Nada.", { first: "qué pasó" }).ok).toBe(false);
  });

  test("checks start and end in scripts written without spaces", () => {
    expect(checkTranscript("你好世界", { first: "你好", last: "世界" }).ok).toBe(true);
    expect(checkTranscript("こんにちは、世界。", { first: "こんにちは", last: "世界" }).ok).toBe(true);
    expect(checkTranscript("好世界", { first: "你好" }).ok).toBe(false);
    expect(checkTranscript("theory of the cat", { first: "the" }).ok).toBe(false);
  });

  test("refuses minutes or seconds past 59", () => {
    expect(() => seconds("1:75")).toThrow("up to 59");
    expect(() => seconds("1:60:00")).toThrow("up to 59");
    expect(seconds("75:30")).toBe(4530);
  });

  test("refuses an end past the source and trims only the tail padding to fit", () => {
    expect(() => cutArgs("in.mp4", 0.5, 3, "out.mp4", { duration: 1 })).toThrow("past it");
    const c = cutArgs("in.mp4", 0.5, 0.9, "out.mp4", { duration: 1 });
    expect(c.to).toBe(1);
    expect(c.length).toBeCloseTo(0.9, 5);
  });

  test("refuses an output that is the input under another spelling or through a symlink, even with --overwrite", () => {
    const d = mkdtempSync(join(tmpdir(), "vc-same-"));
    writeFileSync(join(d, "x.mp4"), "source footage");
    symlinkSync(join(d, "x.mp4"), join(d, "link.mp4"));
    const cwd = process.cwd();
    try {
      process.chdir(d);
      expect(() => cutArgs("x.mp4", 0, 2, "./x.mp4", { overwrite: true })).toThrow("is the input");
    } finally {
      process.chdir(cwd);
    }
    expect(() => cutArgs(join(d, "x.mp4"), 0, 2, join(d, "link.mp4"), { overwrite: true })).toThrow("is the input");
    expect(cutArgs(join(d, "x.mp4"), 0, 2, join(d, "clip.mp4")).args).toContain(join(d, "clip.mp4"));
  });

  test("an unreadable source length is treated as unknown, not NaN", () => {
    const c = cutArgs("in.mp4", 1, 2, "o.mp4", { duration: NaN });
    expect(c.to).toBe(2.5);
    expect(c.args.join(" ")).not.toContain("NaN");
  });

  test("transcribe never writes over a file that appears while the request runs, and reports a network failure", async () => {
    const d = audioDir();
    const racing = async () => { writeFileSync(join(d, "late.txt"), "a draft"); return { ok: true, status: 200, text: async () => "transcript" }; };
    const r = await transcribe(join(d, "clip-1.wav"), join(d, "late.txt"), { key: "test-key", yes: true, fetchFn: racing });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("appeared while the request ran");
    expect(readFileSync(join(d, "late.txt"), "utf8")).toBe("a draft");
    const down = async () => { throw new Error("getaddrinfo ENOTFOUND"); };
    const n = await transcribe(join(d, "clip-1.wav"), join(d, "never.txt"), { key: "test-key", yes: true, fetchFn: down });
    expect(n).toMatchObject({ ok: false });
    expect(n.error).toContain("nothing was written");
    expect(existsSync(join(d, "never.txt"))).toBe(false);
  });
});

describe("video-clip: an output that is the input under another name", () => {
  test("refuses a hard link to the input even with --overwrite", () => {
    const d = mkdtempSync(join(tmpdir(), "vc-link-"));
    writeFileSync(join(d, "in.mp4"), "source");
    linkSync(join(d, "in.mp4"), join(d, "out.mp4"));
    expect(() => cutArgs(join(d, "in.mp4"), 0, 1, join(d, "out.mp4"), { overwrite: true })).toThrow("is the input file");
  });

  test("enforces protocol_whitelist, CLI --yes consent gate, safe missing-file check, and strict flag parsing", async () => {
    const c = cutArgs("in.mp4", 1, 2, "out.mp4");
    expect(c.args.slice(c.args.indexOf("-protocol_whitelist"), c.args.indexOf("-protocol_whitelist") + 2)).toEqual(["-protocol_whitelist", "file"]);
    const d = audioDir();
    const { fetchFn, calls } = fakeFetch(200, "hi");
    const plan = await transcribe(join(d, "clip-1.wav"), join(d, "out.txt"), { key: "test-key", yes: false, fetchFn });
    expect(plan).toMatchObject({ ok: false, needs_yes: true, plan: { uploads_to: "api.openai.com" } });
    expect(calls.length).toBe(0);
    const cli = spawnSync(process.execPath, ["skills/video-clip/scripts/clip.mjs", "transcribe", join(d, "clip-1.wav"), join(d, "out.txt")], { cwd: process.cwd(), env: { ...process.env, OPENAI_API_KEY: "test-key" }, encoding: "utf8" });
    expect(cli.status).toBe(4);
    const chk = spawnSync(process.execPath, ["skills/video-clip/scripts/clip.mjs", "check", join(d, "missing.txt"), "--first", "hello"], { cwd: process.cwd(), encoding: "utf8" });
    expect(chk.status).toBe(1);
    expect(chk.stderr).toContain("transcript file not found");
    expect(() => parseSubArgs(["--unknown"], { valueFlags: ["first"] })).toThrow("unknown option");
    expect(() => parseSubArgs(["--pre", "--vertical"], { valueFlags: ["pre"], boolFlags: ["vertical"] })).toThrow("needs a value");
  });

  test("fails closed on default fetchFn, handles JSON transcription responses, and validates punctuation-only check flags", async () => {
    const d = audioDir();
    const plan = await transcribe(join(d, "clip-1.wav"), join(d, "closed.txt"), { key: "test-key" });
    expect(plan).toMatchObject({ ok: false, needs_yes: true });
    // Even with a custom wrapped fetchFn, yes still defaults to false
    const wrapped = fakeFetch(200, "should not upload");
    const wrappedPlan = await transcribe(join(d, "clip-1.wav"), join(d, "wrapped.txt"), { key: "test-key", fetchFn: wrapped.fetchFn });
    expect(wrappedPlan).toMatchObject({ ok: false, needs_yes: true });
    expect(wrapped.calls.length).toBe(0);
    const jsonResp = fakeFetch(200, JSON.stringify({ text: "hello world" }));
    const okJson = await transcribe(join(d, "clip-1.wav"), join(d, "json.txt"), { key: "test-key", yes: true, fetchFn: jsonResp.fetchFn });
    expect(okJson.ok).toBe(true);
    expect(readFileSync(join(d, "json.txt"), "utf8")).toBe("hello world");
    if (process.platform !== "win32") {
      const { statSync } = await import("node:fs");
      const owResp = fakeFetch(200, "private speech");
      const ow = await transcribe(join(d, "clip-1.wav"), join(d, "json.txt"), { key: "test-key", yes: true, overwrite: true, fetchFn: owResp.fetchFn });
      expect(ow.ok).toBe(true);
      expect(statSync(join(d, "json.txt")).mode & 0o777).toBe(0o600);
    }
    const badCheck = checkTranscript("hello world", { first: "hello", last: "..." });
    expect(badCheck.ok).toBe(false);
    expect(badCheck.problems[0]).toContain("at least one word");
  });
});
