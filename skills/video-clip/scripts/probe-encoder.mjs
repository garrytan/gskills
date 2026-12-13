#!/usr/bin/env node
import { EXIT_CODES, SkillError, runCli, runSubprocess, subprocessError } from "../../../lib/skill-cli.mjs";

const skill = "video-clip";
const usage = "node probe-encoder.mjs [--json]  List local ffmpeg support for regular and vertical cuts. No media is opened.";
const timeoutMs = 5000;

async function list(kind) {
  const result = await runSubprocess("ffmpeg", ["-nostdin", "-hide_banner", `-${kind}`], { timeoutMs, maxOutputBytes: 1024 * 1024 });
  if (!result.ok) throw subprocessError(result, { skill, cmd: "ffmpeg", timeoutMs, sideEffects: "none", context: { kind } });
  return result.stdout;
}

function capabilities(encoders, filters) {
  const video = /^ *V[A-Z.]{5}\s+libx264\s/m.test(encoders);
  const audio = /^ *A[A-Z.]{5}\s+aac\s/m.test(encoders);
  const available = new Set(Array.from(filters.matchAll(/^ *[A-Z.]{3}\s+(\w+)\s+V->V\s/gm), match => match[1]));
  const checks = { libx264: video, aac: audio, crop: available.has("crop"), scale: available.has("scale"), setsar: available.has("setsar") };
  return { checks, missing: Object.keys(checks).filter(name => !checks[name]) };
}

process.exitCode = await runCli({
  skill, usage,
  selftest: [{ name: "Match encoder and filter names, not descriptions", run: () => {
    const r = capabilities(" V....D libx264 AVC\n A..... aac audio\n", " ..C crop V->V crop\n ... scale2ref VV->VV scale\n ... setsar V->V ratio\n");
    return { ok: r.missing.join() === "scale" };
  } }],
  async main({ positionals, flags }) {
    if (positionals.length || flags.config !== undefined || flags.disable.length || flags["fail-on"] !== undefined || flags.force) {
      throw new SkillError("GSKILLS_VIDEO_USAGE", "This probe takes no inputs.", { skill, exitCode: EXIT_CODES.USAGE, fix: usage });
    }
    const result = capabilities(await list("encoders"), await list("filters"));
    if (result.missing.length) throw new SkillError("GSKILLS_VIDEO_CAPABILITY_MISSING", `Not listed by ffmpeg: ${result.missing.join(", ")}.`, {
      skill, exitCode: EXIT_CODES.UNAVAILABLE, context: result, fix: "Use a build with libx264 and aac. Vertical cuts also need crop, scale and setsar.",
    });
    return {
      data: { ok: true, source: "ffmpeg -encoders / -filters", ...result },
      text: `ffmpeg lists ${Object.keys(result.checks).join(", ")}. No test encode was run.\n`,
    };
  },
});
