import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO, testDir } from "../../install/helpers.mjs";

const scripts = join(REPO, "skills/video-clip/scripts");
function pack(ext, text, ...args) {
  const file = join(testDir("sheet"), `cuts.${ext}`);
  writeFileSync(file, text);
  return spawnSync("node", [join(scripts, "timeline-pack.mjs"), file, "--json", ...args], { encoding: "utf8" });
}

test("SRT, WebVTT and JSON produce the same millisecond cuts, preserving gaps", () => {
  for (const [ext, text] of [
    ["srt", "\uFEFF1\r\n00:00:00,001 --> 00:00:01,001\r\nOne\r\n\r\n2\r\n00:00:02,000 --> 00:00:03,000\r\nTwo"],
    ["vtt", "WEBVTT\n\nNOTE A note\n\nIntro\n00:00.001 --> 00:01.001 align:start\nOne\n\n00:02.000 --> 00:03.000\nTwo"],
    ["json", '[{"start":0.001,"end":1.001,"text":"One"},{"start":2,"end":3,"text":"Two"}]'],
  ]) {
    const result = pack(ext, text, "--duration", "4");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, duration_ms: 4000, cues: [{ start_ms: 1, end_ms: 1001 }, { start_ms: 2000, end_ms: 3000 }] });
  }
});

test("reject malformed, overlapping and out-of-bounds sheets before writing", () => {
  const file = join(testDir("invalid"), "preview.svg");
  for (const [ext, text] of [
    ["vtt", "WEBVTT\n00:00.000 --> 00:01.000\nMissing blank line"],
    ["srt", "1\n00:60:00,000 --> 00:61:00,000\nInvalid minutes"],
    ["srt", "1\n00:00:00,000 --> 00:00:01,000\nOne\n2\n00:00:01,000 --> 00:00:02,000\nTwo"],
    ["json", "[]"], ["json", '[{"start":0,"end":0,"text":"Zero"}]'],
    ["json", '[{"start":0,"end":1,"text":"   "}]'],
    ["json", '[{"start":0,"end":1,"text":"A"},{"start":0.5,"end":2,"text":"B"}]'],
    ["json", '[{"start":-1,"end":2,"text":"A"}]'], ["json", '[{"start":"0","end":2,"text":"A"}]'],
    ["json", '[{"start":0,"end":2.001,"text":"A"}]'],
  ]) {
    const result = pack(ext, text, "--svg", file, "--duration", "2");
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr).error.code).toBe("GSKILLS_VIDEO_SCHEMA_INVALID");
    expect(existsSync(file)).toBe(false);
  }
});

test("the strip contains timings, never cue text, and refuses accidental overwrite", () => {
  const svg = join(testDir("strip"), "cuts.svg");
  const run = () => pack("json", '[{"start":1,"end":2,"text":"<unsafe>private line"}]', "--svg", svg, "--duration", "4");
  const first = run();
  expect(first.stdout).not.toContain("private line");
  const preview = readFileSync(svg, "utf8");
  expect(preview).toContain('x="250" y="30" width="230"');
  expect(preview).not.toContain("<unsafe>");
  expect(JSON.parse(run().stderr).error.code).toBe("GSKILLS_VIDEO_DEST_EXISTS");
  expect(readFileSync(svg, "utf8")).toBe(preview);
});

test("timeline-pack infers duration, allows --force overwrite, blocks aliased targets, and validates flags", () => {
  const dir = testDir("guards");
  const sheet = join(dir, "cuts.json");
  writeFileSync(sheet, JSON.stringify([{ start: 0, end: 1.5, text: "Opening" }]));
  const inferred = spawnSync("node", [join(scripts, "timeline-pack.mjs"), sheet, "--json"], { encoding: "utf8" });
  expect(inferred.status).toBe(0);
  expect(JSON.parse(inferred.stdout).duration_ms).toBe(1500);

  const svg = join(dir, "preview.svg");
  writeFileSync(svg, "old");
  const forced = spawnSync("node", [join(scripts, "timeline-pack.mjs"), sheet, "--svg", svg, "--force", "--json"], { encoding: "utf8" });
  expect(forced.status).toBe(0);
  expect(readFileSync(svg, "utf8")).toContain("<svg ");

  for (const [name, linkFn] of [["sym.svg", symlinkSync], ["hard.svg", linkSync]]) {
    const alias = join(dir, name);
    linkFn(sheet, alias);
    const clobber = spawnSync("node", [join(scripts, "timeline-pack.mjs"), sheet, "--svg", alias, "--force", "--json"], { encoding: "utf8" });
    expect(clobber.status).toBe(2);
    expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_VIDEO_SCHEMA_INVALID");
  }

  for (const badDur of ["0", "-1", "1.0001"]) {
    const res = pack("json", '[{"start":0,"end":1,"text":"Hi"}]', "--duration", badDur);
    expect(res.status).toBe(2);
    expect(JSON.parse(res.stderr).error.code).toBe("GSKILLS_VIDEO_SCHEMA_INVALID");
  }

  const badForce = spawnSync("node", [join(scripts, "timeline-pack.mjs"), sheet, "--force", "--json"], { encoding: "utf8" });
  expect(badForce.status).toBe(2);
  expect(JSON.parse(badForce.stderr).error.code).toBe("GSKILLS_VIDEO_USAGE");
  const badExt = spawnSync("node", [join(scripts, "timeline-pack.mjs"), sheet, "--svg", join(dir, "out.png"), "--json"], { encoding: "utf8" });
  expect(badExt.status).toBe(2);
  expect(JSON.parse(badExt.stderr).error.code).toBe("GSKILLS_VIDEO_USAGE");
});

function probe(body, ...args) {
  const dir = testDir("encoder");
  if (body) writeFileSync(join(dir, "ffmpeg"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return spawnSync(process.execPath, [join(scripts, "probe-encoder.mjs"), "--json", ...args], { env: { PATH: dir, HOME: dir }, encoding: "utf8" });
}

test("probe matches actual capability rows across FFmpeg 7 and 8+ flag widths, never descriptions", () => {
  const lists7 = `case "$3" in
    -encoders) printf ' V....D libx264 AVC\\n A..... aac Audio\\n';;
    -filters) printf ' ..C crop V->V Trim\\n T.C scale V->V Resize\\n ... setsar V->V Ratio\\n';;
    *) exit 1;;
  esac`;
  const lists8 = `case "$3" in
    -encoders) printf ' V....D libx264 AVC\\n A....D aac Audio\\n';;
    -filters) printf ' .. crop              V->V Trim\\n T. scale             V->V Resize\\n .. setsar            V->V Ratio\\n';;
    *) exit 1;;
  esac`;
  expect(probe(lists7).status).toBe(0);
  expect(probe(lists7.replace("V....D", "V.....").replace("T.C", "...")).status).toBe(0);
  expect(probe(lists8).status).toBe(0);
  const missingFilter = probe(lists8.replace("scale             V->V Resize", "scale2ref         VV->VV scale"));
  expect(missingFilter.status).toBe(4);
  expect(JSON.parse(missingFilter.stderr).error.context.missing).toEqual(["scale"]);
  const missingEnc = probe(lists8.replace("libx264 AVC", "libvpx VP8").replace("aac Audio", "mp3 Audio"));
  expect(missingEnc.status).toBe(4);
  expect(JSON.parse(missingEnc.stderr).error.context.missing).toEqual(["libx264", "aac"]);
  expect(JSON.parse(probe().stderr).error.code).toBe("GSKILLS_VIDEO_BINARY_MISSING");
  expect(probe("exit 1").status).toBe(1);
  const badUsage = probe(lists8, "unexpected.mp4");
  expect(badUsage.status).toBe(2);
  expect(JSON.parse(badUsage.stderr).error.code).toBe("GSKILLS_VIDEO_USAGE");
});
