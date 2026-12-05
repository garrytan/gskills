#!/usr/bin/env node
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

export function decodePng(buf) {
  if (!buf.subarray(0, 8).equals(SIGNATURE)) throw new Error("not a PNG file");
  let pos = 8, width = 0, height = 0, depth = 0, type = 0, interlace = 0, palette = null, alphaTable = null;
  const data = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), kind = buf.toString("ascii", pos + 4, pos + 8), body = buf.subarray(pos + 8, pos + 8 + len);
    if (kind === "IHDR") { width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]; type = body[9]; interlace = body[12]; }
    else if (kind === "PLTE") palette = body;
    else if (kind === "tRNS") alphaTable = body;
    else if (kind === "IDAT") data.push(body);
    else if (kind === "IEND") break;
    pos += 12 + len;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  if (depth !== 8 || !channels || interlace) throw new Error("only 8-bit, non-interlaced PNGs are supported (what browsers and screenshot tools write)");
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels, rows = Buffer.alloc(stride * height), rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? rows[y * stride + x - channels] : 0, b = y ? rows[(y - 1) * stride + x] : 0, c = x >= channels && y ? rows[(y - 1) * stride + x - channels] : 0;
      let pred = 0;
      if (filter === 1) pred = a; else if (filter === 2) pred = b; else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      rows[y * stride + x] = (line[x] + pred) & 255;
    }
  }
  for (let i = 0; i < width * height; i++) {
    const s = i * channels, d = i * 4;
    if (type === 6) rows.copy(rgba, d, s, s + 4);
    else if (type === 2) { rows.copy(rgba, d, s, s + 3); rgba[d + 3] = 255; }
    else if (type === 0) { rgba[d] = rgba[d + 1] = rgba[d + 2] = rows[s]; rgba[d + 3] = 255; }
    else if (type === 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = rows[s]; rgba[d + 3] = rows[s + 1]; }
    else { const p = rows[s]; palette.copy(rgba, d, p * 3, p * 3 + 3); rgba[d + 3] = alphaTable && p < alphaTable.length ? alphaTable[p] : 255; }
  }
  return { width, height, data: rgba };
}

export function encodePng({ width, height, data }) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) data.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  const chunk = (kind, body) => { const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write(kind, 4, "ascii"); const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0); return Buffer.concat([head, body, tail]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const over = (img, i) => { const a = img.data[i + 3] / 255; return [0, 1, 2].map((k) => img.data[i + k] * a + 255 * (1 - a)); };

export function compare(ref, ours, { grid = [3, 3], threshold = 1, tolerance = 32 } = {}) {
  const dims = { reference: [ref.width, ref.height], ours: [ours.width, ours.height] };
  if (ref.width !== ours.width || ref.height !== ours.height) return { dim_match: false, dims, converged: false, next: "make the render the same size as the reference first (" + ref.width + "x" + ref.height + " against " + ours.width + "x" + ours.height + "); check the width, padding and device scale. Nothing else is worth tuning until the sizes match" };
  const { width, height } = ref;
  const [cols, rows] = grid;
  const overlay = Buffer.alloc(width * height * 4), diff = Buffer.alloc(width * height * 4);
  const bad = Array(cols * rows).fill(0), total = Array(cols * rows).fill(0);
  let mismatched = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4, r = over(ref, i), o = over(ours, i);
    const region = Math.min(rows - 1, Math.floor((y * rows) / height)) * cols + Math.min(cols - 1, Math.floor((x * cols) / width));
    total[region]++;
    const differs = Math.max(...[0, 1, 2].map((k) => Math.abs(r[k] - o[k]))) > tolerance;
    const lr = 0.299 * r[0] + 0.587 * r[1] + 0.114 * r[2], lo = 0.299 * o[0] + 0.587 * o[1] + 0.114 * o[2];
    if (differs) {
      mismatched++; bad[region]++;
      const rInk = lr < lo;
      overlay.set(rInk ? [220, 40, 40, 255] : [0, 180, 200, 255], i);
      diff.set([255, 0, 0, 255], i);
    } else {
      const g = Math.round(255 - (255 - (lr + lo) / 2) * 0.35);
      overlay.set([g, g, g, 255], i);
      const f = Math.round(255 - (255 - lr) * 0.15);
      diff.set([f, f, f, 255], i);
    }
  }
  const regions = bad.map((n, k) => {
    const col = k % cols, row = Math.floor(k / cols);
    const x0 = Math.floor((col * width) / cols), y0 = Math.floor((row * height) / rows);
    return { index: k, row, col, rect: { x: x0, y: y0, w: Math.floor(((col + 1) * width) / cols) - x0, h: Math.floor(((row + 1) * height) / rows) - y0 }, mismatch_pct: Math.round((n / total[k]) * 10000) / 100 };
  });
  const next = regions.find((r) => r.mismatch_pct > threshold) || null;
  const worst = regions.reduce((a, b) => (b.mismatch_pct > a.mismatch_pct ? b : a));
  return { dim_match: true, dims, mismatch_pct: Math.round((mismatched / (width * height)) * 10000) / 100, threshold, converged: !next, next_region: next, worst_region: worst, regions, images: { overlay: { width, height, data: overlay }, diff: { width, height, data: diff } } };
}

export function parseArgs(argv) {
  const o = { grid: [3, 3], threshold: 1, tolerance: 32, out: "pixel-match-out" };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(a + " needs a value"); return argv[++i]; };
    if (a === "--grid") { const m = next().match(/^(\d+)x(\d+)$/); if (!m || +m[1] < 1 || +m[2] < 1 || +m[1] > 12 || +m[2] > 12) throw new Error("--grid looks like 3x3, at most 12x12"); o.grid = [+m[1], +m[2]]; }
    else if (a === "--threshold") o.threshold = Number(next());
    else if (a === "--tolerance") o.tolerance = Number(next());
    else if (a === "--out") o.out = next();
    else if (a.startsWith("--")) throw new Error("unknown option " + a);
    else rest.push(a);
  }
  if (rest.length !== 2) throw new Error("give the reference PNG and your render PNG");
  if (!(o.threshold >= 0 && o.threshold <= 100)) throw new Error("--threshold is a percentage from 0 to 100");
  if (!(o.tolerance >= 0 && o.tolerance <= 255)) throw new Error("--tolerance is a colour difference from 0 to 255");
  [o.reference, o.ours] = rest;
  return o;
}

function main() {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message + "\nusage: compare.mjs <reference.png> <render.png> [--grid 3x3] [--threshold 1] [--tolerance 32] [--out dir]"); process.exit(2); }
  const r = compare(decodePng(readFileSync(o.reference)), decodePng(readFileSync(o.ours)), o);
  const out = resolve(o.out);
  mkdirSync(out, { recursive: true });
  if (r.images) { writeFileSync(join(out, "overlay.png"), encodePng(r.images.overlay)); writeFileSync(join(out, "diff.png"), encodePng(r.images.diff)); }
  const { images, ...report } = r;
  if (images) report.files = { overlay: join(out, "overlay.png"), diff: join(out, "diff.png") };
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  process.exit(report.converged ? 0 : 3);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (e) { console.error(e.message); process.exit(1); }
}
