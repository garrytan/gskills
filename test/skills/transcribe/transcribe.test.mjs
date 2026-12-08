import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { durationMinutes, fromAssembly, fromDeepgram, fromGroq, parseArgs, toMarkdown, transcribe } from "../../../skills/transcribe/scripts/transcribe.mjs";

const probe = (minutes) => async (file) => (file === "ffprobe" ? { code: 0, stdout: String(minutes * 60) + "\n" } : { code: 1 });
const json = (data, status = 200) => ({ ok: status < 300, status, json: async () => data });

describe("transcribe", () => {
  test("takes only local files and checks its options", () => {
    expect(parseArgs(["a.m4a", "--speakers", "2"])).toMatchObject({ input: "a.m4a", engine: "assemblyai", speakers: 2, yes: false, maxMinutes: 180 });
    expect(() => parseArgs(["https://example.com/watch?v=1"])).toThrow(/never downloads/);
    expect(() => parseArgs(["a.m4a", "--engine", "other"])).toThrow(/--engine/);
    expect(() => parseArgs(["a.m4a", "--speakers", "0"])).toThrow(/--speakers/);
    expect(() => parseArgs([])).toThrow(/exactly one/);
  });

  test("uploads nothing without --yes, and refuses recordings over the cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tr-"));
    writeFileSync(join(dir, "a.mp3"), "audio");
    let calls = 0;
    const fetchImpl = async () => { calls++; return json({}); };
    const plan = await transcribe(parseArgs([join(dir, "a.mp3")]), { env: { ASSEMBLYAI_API_KEY: "k" }, fetchImpl, run: probe(12) });
    expect(plan).toMatchObject({ ok: false, needs_yes: true, plan: { engine: "assemblyai", uploads_to: "api.assemblyai.com", minutes: 12 } });
    const long = await transcribe(parseArgs([join(dir, "a.mp3"), "--yes"]), { env: { ASSEMBLYAI_API_KEY: "k" }, fetchImpl, run: probe(200) });
    expect(long.error).toContain("over the 180-minute limit");
    expect(calls).toBe(0);
  });

  test("runs an AssemblyAI job end to end and writes the transcript", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tr-"));
    writeFileSync(join(dir, "call.mp3"), "audio");
    const seen = [];
    let polls = 0;
    const fetchImpl = async (url, init = {}) => {
      seen.push(init.method || "GET");
      if (url.endsWith("/upload")) return json({ upload_url: "https://cdn.example.com/u1" });
      if (url.endsWith("/transcript")) { expect(JSON.parse(init.body)).toMatchObject({ speaker_labels: true, speakers_expected: 2 }); return json({ id: "j1" }); }
      polls++;
      return json(polls < 2 ? { status: "processing" } : { status: "completed", utterances: [{ speaker: "A", start: 0, text: "Hello there." }, { speaker: "B", start: 65000, text: "Hi." }] });
    };
    const out = join(dir, "out", "call.md");
    const r = await transcribe(parseArgs([join(dir, "call.mp3"), "--speakers", "2", "--yes", "--out", out]), { env: { ASSEMBLYAI_API_KEY: "k" }, fetchImpl, run: probe(3), sleep: async () => {}, pollMs: 0 });
    expect(r).toMatchObject({ ok: true, speakers_found: 2, turns: 2, warnings: [] });
    const md = readFileSync(out, "utf8");
    expect(md).toContain("**[0:00] Speaker A:** Hello there.");
    expect(md).toContain("**[1:05] Speaker B:** Hi.");
    expect(seen).toEqual(["POST", "POST", "GET", "GET"]);
  });

  test("warns when speakers were merged, and fails without retrying", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tr-"));
    writeFileSync(join(dir, "call.mp3"), "audio");
    const one = await transcribe(parseArgs([join(dir, "call.mp3"), "--engine", "deepgram", "--speakers", "3", "--yes"]), { env: { DEEPGRAM_API_KEY: "k" }, fetchImpl: async () => json({ results: { utterances: [{ speaker: 0, start: 1, transcript: "All me." }] } }), run: probe(1) });
    expect(one.ok).toBe(true);
    expect(one.warnings[0]).toContain("expected 3 speakers");
    let calls = 0;
    const bad = await transcribe(parseArgs([join(dir, "call.mp3"), "--engine", "groq", "--yes"]), { env: { GROQ_API_KEY: "k" }, fetchImpl: async () => { calls++; return json({}, 500); }, run: probe(1) });
    expect(bad).toMatchObject({ ok: false });
    expect(calls).toBe(1);
    const nokey = await transcribe(parseArgs([join(dir, "call.mp3"), "--yes"]), { env: {}, fetchImpl: async () => json({}), run: probe(1) });
    expect(nokey.error).toContain("ASSEMBLYAI_API_KEY is not set");
  });

  test("normalises each engine and renders timestamped Markdown", () => {
    expect(fromAssembly({ utterances: [{ speaker: "B", start: 1500, end: 2500, text: " x " }] })).toEqual([{ start: 1.5, end: 2.5, speaker: "Speaker B", text: "x" }]);
    expect(fromDeepgram({ results: { utterances: [{ speaker: 1, start: 2, end: 3, transcript: "y" }] } })).toEqual([{ start: 2, end: 3, speaker: "Speaker B", text: "y" }]);
    expect(fromGroq({ segments: [{ start: 3725, end: 3727, text: " z" }] })).toEqual([{ start: 3725, end: 3727, speaker: null, text: "z" }]);
    const md = toMarkdown([{ start: 3725, speaker: null, text: "z" }], { title: "T", source: "a.mp3", engine: "groq", minutes: 62 });
    expect(md).toContain("**[1:02:05]:** z");
    expect(md).toContain("speaker_labels: false");
  });

  test("converts large or video files with ffmpeg before upload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tr-"));
    writeFileSync(join(dir, "talk.mov"), "video");
    const ran = [];
    const run = async (file, args) => { ran.push(file); if (file === "ffprobe") return { code: 0, stdout: "60" }; writeFileSync(args[args.length - 1], "mp3"); return { code: 0 }; };
    const r = await transcribe(parseArgs([join(dir, "talk.mov"), "--engine", "groq", "--yes"]), { env: { GROQ_API_KEY: "k" }, fetchImpl: async () => json({ segments: [{ start: 0, text: "hi" }] }), run });
    expect(r.ok).toBe(true);
    expect(ran).toEqual(["ffprobe", "ffmpeg"]);
    expect(existsSync(join(dir, "talk.mov"))).toBe(true);
  });

  test("flags missing speakers against the number asked for, and saves segments with end times for clipping", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tr-"));
    writeFileSync(join(dir, "panel.mp3"), "audio");
    const fetchImpl = async (url) => {
      if (url.endsWith("/upload")) return json({ upload_url: "https://cdn.example.com/u2" });
      if (url.endsWith("/transcript")) return json({ id: "j2" });
      return json({ status: "completed", utterances: [{ speaker: "A", start: 0, end: 4000, text: "One." }, { speaker: "B", start: 4000, end: 9000, text: "Two." }] });
    };
    const seg = join(dir, "panel.segments.json");
    const r = await transcribe(parseArgs([join(dir, "panel.mp3"), "--speakers", "4", "--yes", "--out", join(dir, "panel.md"), "--segments", seg]), { env: { ASSEMBLYAI_API_KEY: "k" }, fetchImpl, run: probe(3), sleep: async () => {}, pollMs: 0 });
    expect(r.warnings[0]).toContain("expected 4 speakers but the engine labelled only 2");
    expect(JSON.parse(readFileSync(seg, "utf8")).segments).toEqual([{ start: 0, end: 4, speaker: "Speaker A", text: "One." }, { start: 4, end: 9, speaker: "Speaker B", text: "Two." }]);
  });

  test("lets ffprobe and ffmpeg open only local files", async () => {
    const ran = [];
    await durationMinutes("list.m3u", async (file, args) => { ran.push(args); return { code: 0, stdout: "60" }; });
    expect(ran[0].slice(ran[0].indexOf("-protocol_whitelist"), ran[0].indexOf("-protocol_whitelist") + 2)).toEqual(["-protocol_whitelist", "file"]);
  });
  test("prints a long transcript in full when its output goes to a pipe", () => {
    const url = new URL("../../../skills/transcribe/scripts/transcribe.mjs", import.meta.url).href;
    const code = "const m = await import(" + JSON.stringify(url) + "); await m.main([\"talk.m4a\"], { run: async () => ({ ok: true, warnings: [], markdown: \"x\".repeat(1 << 20) }) });";
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", maxBuffer: 1 << 22 });
    expect(r.status).toBe(0);
    expect(r.stdout.length).toBe(1 << 20);
  });

  test("preflights output collisions, overwrites, groq length cap, and deepgram speaker-hint warning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tr-safe-"));
    const inp = join(dir, "call.mp3");
    const out = join(dir, "call.md");
    const seg = join(dir, "call.json");
    writeFileSync(inp, "audio");
    writeFileSync(out, "existing");
    let calls = 0;
    const fetchImpl = async () => { calls++; return json({ results: { utterances: [{ speaker: 0, start: 0, end: 2, transcript: "Hi." }] } }); };
    const existing = await transcribe(parseArgs([inp, "--out", out, "--yes"]), { env: { ASSEMBLYAI_API_KEY: "k" }, fetchImpl, run: probe(2) });
    expect(existing.ok).toBe(false);
    expect(existing.error).toContain("already exists");
    const sameIn = await transcribe(parseArgs([inp, "--out", inp, "--overwrite", "--yes"]), { env: { ASSEMBLYAI_API_KEY: "k" }, fetchImpl, run: probe(2) });
    expect(sameIn.error).toContain("is the input file");
    const sameOutSeg = await transcribe(parseArgs([inp, "--out", seg, "--segments", seg, "--yes"]), { env: { ASSEMBLYAI_API_KEY: "k" }, fetchImpl, run: probe(2) });
    expect(sameOutSeg.error).toContain("cannot point to the same file");
    const groqLong = await transcribe(parseArgs([inp, "--engine", "groq"]), { env: { GROQ_API_KEY: "k" }, fetchImpl, run: probe(120) });
    expect(groqLong.ok).toBe(false);
    expect(groqLong.error).toContain("24 MB");
    const noKeyEarly = await transcribe(parseArgs([inp]), { env: {}, fetchImpl, run: probe(2) });
    expect(noKeyEarly.needs_yes).toBeUndefined();
    expect(noKeyEarly.error).toContain("ASSEMBLYAI_API_KEY is not set");
    expect(calls).toBe(0);
    const dg = await transcribe(parseArgs([inp, "--engine", "deepgram", "--speakers", "2", "--out", out, "--overwrite", "--yes"]), { env: { DEEPGRAM_API_KEY: "k" }, fetchImpl, run: probe(2) });
    expect(dg.ok).toBe(true);
    expect(dg.warnings[0]).toContain("deepgram ignores --speakers");
  });

  test("converts .webm and .opus via ffmpeg, preflights non-directory parents, supports --resume, and includes approx cost", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tr-l2-"));
    for (const ext of ["clip.webm", "voice.opus"]) {
      const f = join(dir, ext);
      writeFileSync(f, "small-bytes");
      const ran = [];
      const run = async (cmd, args) => {
        ran.push(cmd);
        if (cmd === "ffprobe") return { code: 0, stdout: "30\n" }; // pregate-literal: timeout=30 mock ffprobe audio duration in seconds, not a timeout
        writeFileSync(args[args.length - 1], "mp3");
        return { code: 0 };
      };
      const r = await transcribe(parseArgs([f, "--engine", "groq", "--yes"]), { env: { GROQ_API_KEY: "k" }, fetchImpl: async () => json({ segments: [{ start: 0, end: 2, text: "ok" }] }), run });
      expect(r.ok).toBe(true);
      expect(ran).toEqual(["ffprobe", "ffmpeg"]);
    }
    const blocker = join(dir, "not-a-dir");
    writeFileSync(blocker, "file");
    const mp3 = join(dir, "ok.mp3");
    writeFileSync(mp3, "audio");
    const badParent = await transcribe(parseArgs([mp3, "--out", join(blocker, "sub", "out.md")]), { env: { ASSEMBLYAI_API_KEY: "k" }, fetchImpl: async () => json({}), run: probe(5) });
    expect(badParent.ok).toBe(false);
    expect(badParent.error).toContain("not a directory");
    const plan = await transcribe(parseArgs([mp3, "--engine", "deepgram", "--speakers", "3"]), { env: { DEEPGRAM_API_KEY: "k" }, fetchImpl: async () => json({}), run: probe(10) });
    expect(plan.needs_yes).toBe(true);
    expect(typeof plan.plan.approx_cost_usd).toBe("number");
    expect(plan.plan.pre_warnings[0]).toContain("deepgram ignores --speakers");
    let pollHits = 0;
    const resumed = await transcribe(parseArgs(["--resume", "job-99", "--out", join(dir, "resumed.md")]), {
      env: { ASSEMBLYAI_API_KEY: "k" },
      fetchImpl: async () => {
        pollHits++;
        if (pollHits === 1) throw new Error("transient reset");
        return json({ status: "completed", audio_duration: 120, utterances: [{ speaker: "A", start: 0, end: 1000, text: "Recovered." }] });
      },
      sleep: async () => {},
      pollMs: 0,
    });
    expect(resumed.ok).toBe(true);
    expect(resumed.job_id).toBe("job-99");
    expect(readFileSync(join(dir, "resumed.md"), "utf8")).toContain("Recovered.");
    expect(() => parseArgs(["a.mp3", "--out", "--yes"])).toThrow("got flag");
    const outDir = join(dir, "existing-dir");
    mkdirSync(outDir);
    let uploaded = false;
    const dirRes = await transcribe(parseArgs([mp3, "--out", outDir, "--overwrite", "--yes"]), {
      env: { ASSEMBLYAI_API_KEY: "k" },
      fetchImpl: async () => { uploaded = true; return json({}); },
      run: probe(1),
    });
    expect(dirRes.ok).toBe(false);
    expect(dirRes.error).toContain("is a directory");
    expect(uploaded).toBe(false);
    const m4a = join(dir, "small.m4a");
    writeFileSync(m4a, "small-audio");
    const cmds = [];
    const probeFailVisual = async (bin, args) => {
      cmds.push(bin);
      if (bin === "ffprobe" && args.includes("v:0")) return { code: 1, stdout: "", stderr: "probe error" };
      if (bin === "ffprobe") return { code: 0, stdout: "60", stderr: "" };
      writeFileSync(args[args.length - 1], "stripped-mp3");
      return { code: 0, stdout: "", stderr: "" };
    };
    const safeRes = await transcribe(parseArgs([m4a, "--engine", "groq", "--yes"]), {
      env: { GROQ_API_KEY: "k" },
      fetchImpl: async () => json({ segments: [{ start: 0, end: 1, text: "hi" }] }),
      run: probeFailVisual,
    });
    expect(safeRes.ok).toBe(true);
    expect(cmds).toContain("ffmpeg");
  });
});
