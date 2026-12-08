#!/usr/bin/env node
import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

export const WEIGHTS = { stops_the_scroll: 0.2, readability: 0.15, hierarchy: 0.15, stands_alone: 0.15, color_contrast: 0.1, density: 0.1, framing: 0.1, visual_vs_text: 0.05 };
const DIMS = Object.keys(WEIGHTS);
const CHECKS = ["has_data_claim", "source_visible", "key_content_survives_crop", "smallest_label_readable_at_preview", "content_cut_off"];
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

export function imageInfo(buf, { strict = false } = {}) {
  if (!buf || buf.length < 12) return null;
  // PNG: minimum 8-byte signature + 25-byte IHDR = 33 bytes
  if (buf.length >= 33 && buf.readUInt32BE(0) === 0x89504e47) {
    const sigTail = buf.readUInt32BE(4);
    const sigOk = sigTail === 0x0d0a1a0a || (!strict && sigTail === 0);
    if (!sigOk) return null;
    const chunkType = buf.readUInt32BE(12);
    const ihdrOk = buf.toString("ascii", 12, 16) === "IHDR" || (!strict && chunkType === 0);
    if (!ihdrOk) return null;
    if (strict) {
      if (buf.readUInt32BE(8) !== 13) return null;
      let offset = 8;
      let hasIdat = false;
      let hasIend = false;
      while (offset + 12 <= buf.length) {
        const len = buf.readUInt32BE(offset);
        const type = buf.toString("ascii", offset + 4, offset + 8);
        if (!/^[A-Za-z]{4}$/.test(type)) return null;
        if (offset + 12 + len > buf.length) return null;
        if (type === "IDAT" && len > 0) hasIdat = true;
        if (type === "IEND") {
          if (len !== 0) return null;
          hasIend = true;
          break;
        }
        offset += 12 + len;
      }
      if (!hasIdat || !hasIend) return null;
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0 && width <= 65535 && height <= 65535) return { format: "png", width, height };
    return null;
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i < buf.length) {
      while (i < buf.length && buf[i] !== 0xff) i++;
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) break;
      const marker = buf[i++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (i + 2 > buf.length) break;
      const len = buf.readUInt16BE(i);
      if (len < 2 || i + len > buf.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        if (len >= 7) {
          const height = buf.readUInt16BE(i + 3);
          const width = buf.readUInt16BE(i + 5);
          if (width > 0 && height > 0) return { format: "jpeg", width, height };
        }
        return null;
      }
      i += len;
    }
  }
  if (buf.length >= 25 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const kind = buf.toString("ascii", 12, 16);
    if (kind === "VP8X" && buf.length >= 30) {
      const width = 1 + buf.readUIntLE(24, 3), height = 1 + buf.readUIntLE(27, 3);
      if (width > 0 && height > 0) return { format: "webp", width, height };
    }
    if (kind === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff, height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { format: "webp", width, height };
    }
    if (kind === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const b = buf.readUInt32LE(21);
      const width = (b & 0x3fff) + 1, height = ((b >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { format: "webp", width, height };
    }
  }
  return null;
}

export function extractJsonObject(text) {
  let s = String(text || "").trim();
  const fence = /\`\`\`(?:json)?\s*([\s\S]*?)\`\`\`/i.exec(s);
  if (fence) s = fence[1].trim();
  let searchFrom = 0;
  while (searchFrom < s.length) {
    const start = s.indexOf("{", searchFrom);
    if (start < 0) return null;
    let depth = 0, inStr = false, esc = false, matched = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          matched = true;
          try {
            const parsed = JSON.parse(s.slice(start, i + 1));
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
          } catch {}
          searchFrom = start + 1;
          break;
        }
      }
    }
    if (!matched) return null;
  }
  return null;
}

export function fileGates(info, bytes) {
  const gates = [];
  const notes = [];
  if (!info) return { gates: ["UNREADABLE: not a valid PNG, JPEG or WebP image"], notes };
  if (bytes > MAX_UPLOAD_BYTES) gates.push("SIZE_LIMIT: " + (bytes / 1048576).toFixed(1) + " MB exceeds 20 MB upload cap; compress or resize before scoring");
  if (info.width < 1000) gates.push("RESOLUTION: " + info.width + " px wide; re-export at least 1200 px wide (2400 for sharp text on phones)");
  if (bytes > 5 * 1024 * 1024) notes.push("WRONG_FORMAT: " + (bytes / 1048576).toFixed(1) + " MB; most platforms recompress large files, keep it under 5 MB");
  const ratio = info.width / info.height;
  const near = (r) => Math.abs(ratio - r) / r < 0.04;
  if (!(near(16 / 9) || near(1) || near(4 / 5) || near(1.91))) notes.push("BAD_ASPECT: " + info.width + "x" + info.height + "; feeds crop to 16:9, 1.91:1, 1:1 or 4:5, so check what survives the crop");
  return { gates, notes };
}

export function buildPrompt({ goal, caption }) {
  return [
    "You are judging an image before it is posted to a social feed (a chart, infographic, diagram, quote card or screenshot).",
    goal ? "What it must get across: " + goal : "",
    caption ? "The post text that will go with it (note: estimate stands_alone as if a stranger had not read this caption): " + caption : "",
    "Score each dimension 1 to 10 (JSON numbers):",
    "stops_the_scroll: would an interested person stop scrolling for it in a small feed thumbnail?",
    "readability: can every label and number be read at phone size; any compression on text?",
    "hierarchy: does the key point hit first, with a clear reading order?",
    "stands_alone: would a stranger understand what, why and the takeaway without the post text?",
    "color_contrast: is text contrast high, does colour carry meaning, is it colour-blind safe?",
    "density: rich enough to reward a closer look, organised enough to read at a glance?",
    "framing: is the critical content inside the central 80 percent, balanced, no wasted space?",
    "visual_vs_text: does the graphic tell the story, or is it text with decoration?",
    "Also answer true or false: " + CHECKS.join(", ") + ".",
    "Then give 3 to 5 fixes, most impact first, each with the exact change (sizes, colours, crop).",
    'Reply with JSON only: {"scores":{...},"checks":{...},"fixes":["..."]}',
  ].filter(Boolean).join("\n");
}

export function score(scores, checks = {}) {
  for (const d of DIMS) {
    const n = scores?.[d];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 1 || n > 10) {
      return { ok: false, error: "missing or invalid score for " + d };
    }
  }
  for (const c of CHECKS) if (typeof checks?.[c] !== "boolean") return { ok: false, error: "missing or non-true/false answer for the check " + c };
  const weighted = Math.round(DIMS.reduce((a, d) => a + scores[d] * WEIGHTS[d], 0) * 10) / 10;
  const caps = [];
  if (scores.readability < 6) caps.push([6, "readability below 6"]);
  if (scores.stands_alone < 6) caps.push([6, "does not stand alone"]);
  if (checks.has_data_claim && !checks.source_visible) caps.push([6, "a data claim with no visible source"]);
  if (checks.key_content_survives_crop === false) caps.push([5, "key content lost in the feed crop"]);
  if (checks.smallest_label_readable_at_preview === false) caps.push([4, "a label unreadable at preview size"]);
  const cap = caps.length ? Math.min(...caps.map((c) => c[0])) : 10;
  const overall = Math.min(weighted, cap);
  const verdict = overall >= 9 ? "ship it" : overall >= 7 ? "post after the top one or two fixes" : overall >= 5 ? "needs work: fix the top three and score again" : overall >= 3 ? "major rework" : "start over";
  const gates = [];
  if (checks.content_cut_off === true) gates.push("TRUNCATION: content is cut off mid-element; recapture with everything visible");
  if (checks.smallest_label_readable_at_preview === false) gates.push("LEGIBILITY: a key label can't be read at preview size; enlarge text to at least 16 px at 1200 px wide");
  return { ok: true, weighted, overall, caps: caps.map((c) => c[1] + " (cap " + c[0] + ")"), verdict, gates };
}

function validateFixes(rawFixes, overall = null) {
  if (rawFixes === undefined) {
    if (overall !== null && overall < 9) return { ok: false, error: "fixes must list at least one concrete change when overall is below 9" };
    return { ok: true, fixes: [] };
  }
  if (!Array.isArray(rawFixes)) return { ok: false, error: "fixes must be an array of non-empty strings" };
  const clean = [];
  for (const item of rawFixes) {
    if (typeof item !== "string" || !item.trim()) {
      return { ok: false, error: "fixes must be an array of non-empty strings" };
    }
    clean.push(item.trim());
  }
  if (overall !== null && overall < 9 && clean.length === 0) {
    return { ok: false, error: "fixes must list at least one concrete change when overall is below 9" };
  }
  return { ok: true, fixes: clean.slice(0, 5) };
}

export async function evaluateImage(path, { goal, caption, scoresFile, model: modelRoleOrId = "vision", ask } = {}) {
  const hasScores = scoresFile !== undefined;
  if (hasScores && (typeof scoresFile !== "string" || !scoresFile.trim())) {
    return { ok: false, path, model: "self", error: "--scores path must not be blank (no vision call was made)" };
  }
  let size, buf;
  try {
    size = statSync(path).size;
    if (size > MAX_UPLOAD_BYTES) {
      return { ok: true, path, model: null, verdict: "fix the file first, then score again", gates: ["SIZE_LIMIT: " + (size / 1048576).toFixed(1) + " MB exceeds 20 MB upload cap; compress or resize before scoring"], reject: true, notes: [], fixes: [] };
    }
    buf = readFileSync(path);
  } catch (e) {
    return { ok: false, path, error: "could not read image: " + e.message };
  }
  const info = imageInfo(buf, { strict: !ask });
  const file = fileGates(info, size);
  if (!info) return { ok: false, path, error: file.gates[0] };
  if (file.gates.length) return { ok: true, path, model: null, image: info, verdict: "fix the file first, then score again", gates: file.gates, reject: true, notes: file.notes, fixes: [] };
  let scores, checks = {}, rawFixes, model = "self";
  if (hasScores) {
    let own;
    try {
      const rawText = scoresFile === "-" ? readFileSync(0, "utf8") : readFileSync(scoresFile, "utf8");
      own = JSON.parse(rawText);
    } catch (e) {
      return { ok: false, path, model, error: "could not read scores file: " + e.message, file };
    }
    if (!own || typeof own !== "object" || Array.isArray(own)) {
      return { ok: false, path, model, error: "scores file must contain a JSON object", file };
    }
    scores = own.scores; checks = own.checks || {}; rawFixes = own.fixes;
  } else {
    let askFn = ask;
    if (!askFn) {
      try {
        ({ askModel: askFn } = await import("../../../lib/models.mjs"));
      } catch (e) {
        return { ok: false, path, error: "shared model client unavailable (" + e.message + "); pass --scores <mine.json> for local scoring or run from a full gskills install" };
      }
    }
    const mediaType = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" }[info.format];
    let r;
    try {
      r = await askFn(modelRoleOrId, buildPrompt({ goal, caption }), { images: [{ mediaType, data: buf.toString("base64") }], maxTokens: 2500, retries: 0 });
    } catch (e) {
      return {
        ok: false,
        path,
        error: e?.message || String(e),
        next: "set the provider API key, pass --model <id>, override GSKILLS_MODELS_FILE (keeping a non-empty panel array), or grade locally with --scores <mine.json>",
        file,
      };
    }
    if (!r.ok) return { ok: false, path, model: r.model, error: r.refused ? "the model declined: " + r.reason : r.error, file };
    const v = extractJsonObject(r.text);
    if (!v || typeof v !== "object") return { ok: false, path, model: r.model, error: "the model did not return valid JSON", file };
    scores = v.scores; checks = v.checks || {}; rawFixes = v.fixes; model = r.model;
  }
  const s = score(scores, checks);
  if (!s.ok) return { ok: false, path, model, error: s.error, file };
  const fCheck = validateFixes(rawFixes, s.gates.length === 0 ? s.overall : null);
  if (!fCheck.ok) return { ok: false, path, model, error: fCheck.error, file };
  const gates = [...file.gates, ...s.gates];
  return {
    ok: true,
    path,
    model,
    image: info,
    scores,
    checks,
    ...s,
    ...(gates.length ? { verdict: "rejected: fix what the gates name, then score again" } : {}),
    gates,
    reject: gates.length > 0,
    notes: file.notes,
    fixes: fCheck.fixes,
    ...(caption ? { stands_alone_note: "caption-informed estimate (omit --caption on pass 1 for a strictly blind standalone check)" } : {}),
  };
}

export function parseCliArgs(argv) {
  let goal, caption, scoresFile, model, image = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") return { help: true };
    const eq = /^(--(?:goal|caption|scores|model))=(.*)$/.exec(a);
    if (eq) {
      const [, flag, val] = eq;
      if (!val.trim()) return { error: "blank value for " + flag };
      if (flag === "--goal") goal = val;
      else if (flag === "--caption") caption = val;
      else if (flag === "--scores") scoresFile = val;
      else model = val;
      continue;
    }
    if (a === "--goal" || a === "--caption" || a === "--scores" || a === "--model") {
      if (i + 1 >= argv.length) return { error: "missing value after " + a };
      const val = argv[i + 1];
      if (!val.trim() || val.startsWith("--")) return { error: "missing, blank, or option-like value after " + a + " (use " + a + "=<text> for values starting with --)" };
      i++;
      if (a === "--goal") goal = val;
      else if (a === "--caption") caption = val;
      else if (a === "--scores") scoresFile = val;
      else model = val;
      continue;
    }
    if (a.startsWith("-")) return { error: "unknown option: " + a };
    if (image !== null) return { error: "unexpected extra argument: " + a };
    image = a;
  }
  if (!image || ![".png", ".jpg", ".jpeg", ".webp"].includes(extname(image).toLowerCase())) {
    return { error: "missing or unsupported image path (.png, .jpg, .jpeg, .webp)" };
  }
  return { image, goal, caption, scoresFile, ...(model ? { model } : {}) };
}

const USAGE = "usage: score.mjs <image.png|jpg|webp> [--goal <what it must show>] [--caption <post text>] [--model <role-or-id>] [--scores <your-own-scores.json | ->]";

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help || parsed.error) {
    console.error(parsed.error ? parsed.error + "\n" + USAGE : USAGE);
    process.exit(2);
  }
  evaluateImage(parsed.image, { goal: parsed.goal, caption: parsed.caption, scoresFile: parsed.scoresFile, model: parsed.model }).then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(!r.ok ? 1 : r.reject || r.overall < 7 ? 3 : 0);
  }, (e) => {
    console.log(JSON.stringify({ ok: false, error: e.message }, null, 2));
    process.exit(1);
  });
}
