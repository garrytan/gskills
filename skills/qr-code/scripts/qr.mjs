#!/usr/bin/env node
// The QR encoding here is a port of parts of Project Nayuki's QR Code generator
// library (https://github.com/nayuki/QR-Code-generator). Its notice, which also
// appears in THIRD_PARTY_NOTICES.md, travels with this file:
//
// QR Code generator library (TypeScript)
//
// Copyright (c) Project Nayuki. (MIT License)
// https://www.nayuki.io/page/qr-code-generator-library
//
// Permission is hereby granted, free of charge, to any person obtaining a copy of
// this software and associated documentation files (the "Software"), to deal in
// the Software without restriction, including without limitation the rights to
// use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
// the Software, and to permit persons to whom the Software is furnished to do so,
// subject to the following conditions:
// - The above copyright notice and this permission notice shall be included in
//   all copies or substantial portions of the Software.
// - The Software is provided "as is", without warranty of any kind, express or
//   implied, including but not limited to the warranties of merchantability,
//   fitness for a particular purpose and noninfringement. In no event shall the
//   authors or copyright holders be liable for any claim, damages or other
//   liability, whether in an action of contract, tort or otherwise, arising from,
//   out of or in connection with the Software or the use or other dealings in the
//   Software.
import { randomBytes } from "node:crypto";
import { chmodSync, constants, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const ECC_PER_BLOCK = {
  L: [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  M: [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  Q: [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  H: [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
};
const BLOCKS = {
  L: [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  M: [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  Q: [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  H: [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
};
const FORMAT_LEVEL = { L: 1, M: 0, Q: 3, H: 2 };

function rawModules(ver) {
  let n = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const a = Math.floor(ver / 7) + 2;
    n -= (25 * a - 10) * a - 55;
    if (ver >= 7) n -= 36;
  }
  return n;
}

export function dataCapacity(ver, ecl) {
  return Math.floor(rawModules(ver) / 8) - ECC_PER_BLOCK[ecl][ver] * BLOCKS[ecl][ver];
}

function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

function rsDivisor(degree) {
  const out = new Array(degree).fill(0);
  out[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      out[j] = gfMul(out[j], root);
      if (j + 1 < degree) out[j] ^= out[j + 1];
    }
    root = gfMul(root, 2);
  }
  return out;
}

function rsRemainder(data, divisor) {
  const out = divisor.map(() => 0);
  for (const b of data) {
    const factor = b ^ out.shift();
    out.push(0);
    divisor.forEach((coef, i) => { out[i] ^= gfMul(coef, factor); });
  }
  return out;
}

function alignmentPositions(ver) {
  if (ver === 1) return [];
  const count = Math.floor(ver / 7) + 2;
  const size = ver * 4 + 17;
  const step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (count * 2 - 2)) * 2;
  const out = [6];
  for (let pos = size - 7; out.length < count; pos -= step) out.splice(1, 0, pos);
  return out;
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function buildCodewords(bytes, ver, ecl) {
  const capacity = dataCapacity(ver, ecl);
  const bits = [];
  const put = (value, len) => { for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  put(4, 4);
  put(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, capacity * 8 - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);

  const numBlocks = BLOCKS[ecl][ver];
  const eccLen = ECC_PER_BLOCK[ecl][ver];
  const rawCodewords = Math.floor(rawModules(ver) / 8);
  const shortCount = numBlocks - (rawCodewords % numBlocks);
  const shortLen = Math.floor(rawCodewords / numBlocks);
  const divisor = rsDivisor(eccLen);
  const blocks = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const len = shortLen - eccLen + (i < shortCount ? 0 : 1);
    const dat = data.slice(k, k + len);
    k += len;
    blocks.push({ dat, ecc: rsRemainder(dat, divisor) });
  }
  const out = [];
  for (let i = 0; i <= shortLen - eccLen; i++) for (const b of blocks) if (i < b.dat.length) out.push(b.dat[i]);
  for (let i = 0; i < eccLen; i++) for (const b of blocks) out.push(b.ecc[i]);
  return out;
}

function formatBits(ecl, mask) {
  const data = (FORMAT_LEVEL[ecl] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(ver) {
  let rem = ver;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (ver << 12) | rem;
}

function drawMatrix(ver, ecl, codewords, mask) {
  const size = ver * 4 + 17;
  const dark = Array.from({ length: size }, () => new Array(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (r, c, v) => { dark[r][c] = v; fixed[r][c] = true; };

  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [r0, c0] of [[3, 3], [3, size - 4], [size - 4, 3]]) {
    for (let dr = -4; dr <= 4; dr++) for (let dc = -4; dc <= 4; dc++) {
      const r = r0 + dr, c = c0 + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const d = Math.max(Math.abs(dr), Math.abs(dc));
      set(r, c, d !== 2 && d !== 4);
    }
  }
  const align = alignmentPositions(ver);
  for (const r0 of align) for (const c0 of align) {
    if ((r0 === 6 && c0 === 6) || (r0 === 6 && c0 === size - 7) || (r0 === size - 7 && c0 === 6)) continue;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) set(r0 + dr, c0 + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
  }
  const drawFormat = (m) => {
    const bits = formatBits(ecl, m);
    const bit = (i) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(i, 8, bit(i));
    set(7, 8, bit(6));
    set(8, 8, bit(7));
    set(8, 7, bit(8));
    for (let i = 9; i < 15; i++) set(8, 14 - i, bit(i));
    for (let i = 0; i < 8; i++) set(8, size - 1 - i, bit(i));
    for (let i = 8; i < 15; i++) set(size - 15 + i, 8, bit(i));
    set(size - 8, 8, true);
  };
  drawFormat(0);
  if (ver >= 7) {
    const bits = versionBits(ver);
    for (let i = 0; i < 18; i++) {
      const v = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3), b = Math.floor(i / 3);
      set(b, a, v);
      set(a, b, v);
    }
  }

  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? size - 1 - vert : vert;
        if (fixed[r][c]) continue;
        if (i < codewords.length * 8) dark[r][c] = ((codewords[i >>> 3] >>> (7 - (i & 7))) & 1) === 1;
        i++;
      }
    }
  }
  const test = MASKS[mask];
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (!fixed[r][c] && test(r, c)) dark[r][c] = !dark[r][c];
  drawFormat(mask);
  return dark;
}

export function penalty(m) {
  const size = m.length;
  let score = 0;
  const line = (get) => {
    for (let a = 0; a < size; a++) {
      let run = 1;
      for (let b = 1; b <= size; b++) {
        if (b < size && get(a, b) === get(a, b - 1)) { run++; continue; }
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
      for (let b = 0; b + 10 < size; b++) {
        const s = Array.from({ length: 11 }, (_, k) => (get(a, b + k) ? 1 : 0)).join("");
        if (s === "10111010000" || s === "00001011101") score += 40;
      }
    }
  };
  line((r, c) => m[r][c]);
  line((c, r) => m[r][c]);
  let darkCount = 0;
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) {
    if (m[r][c]) darkCount++;
    if (r + 1 < size && c + 1 < size && m[r][c] === m[r][c + 1] && m[r][c] === m[r + 1][c] && m[r][c] === m[r + 1][c + 1]) score += 3;
  }
  const total = size * size;
  score += 10 * Math.max(0, Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1);
  return score;
}

export function encode(text, { ecl = "M", mask, minVersion = 1 } = {}) {
  if (!FORMAT_LEVEL.hasOwnProperty(ecl)) throw new Error("error correction level must be L, M, Q or H");
  const bytes = [...new TextEncoder().encode(String(text))];
  let ver = Math.max(1, minVersion);
  for (; ver <= 40; ver++) {
    const headerBits = 4 + (ver <= 9 ? 8 : 16);
    if (headerBits + bytes.length * 8 <= dataCapacity(ver, ecl) * 8) break;
  }
  if (ver > 40) throw new Error("too much data for one QR code (" + bytes.length + " bytes; the most at level " + ecl + " is " + (dataCapacity(40, ecl) - 3) + ")");
  const codewords = buildCodewords(bytes, ver, ecl);
  if (mask !== undefined) {
    if (!(mask >= 0 && mask <= 7)) throw new Error("mask must be 0 to 7");
    return { version: ver, ecl, mask, modules: drawMatrix(ver, ecl, codewords, mask) };
  }
  let best;
  for (let m = 0; m < 8; m++) {
    const modules = drawMatrix(ver, ecl, codewords, m);
    const p = penalty(modules);
    if (!best || p < best.p) best = { p, version: ver, ecl, mask: m, modules };
  }
  return { version: best.version, ecl, mask: best.mask, modules: best.modules };
}

const SENSITIVE_QUERY_KEYS = new Set([
  "accesstoken", "refreshtoken", "idtoken", "authtoken", "sessiontoken", "bearertoken", "apitoken",
  "token", "secret", "clientsecret", "apikey", "sig", "signature", "password", "passwd", "pwd",
  "xamzsignature", "xamzcredential", "xamzsecuritytoken",
  "xgoogsignature", "xgoogcredential", "xgoogsecuritytoken",
]);

function carriesQuerySecret(tail) {
  const idx = tail.search(/[?#]/);
  if (idx < 0) return false;
  for (const part of tail.slice(idx + 1).split(/[&?#]/)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    let rawKey = part.slice(0, eq).trim();
    try { rawKey = decodeURIComponent(rawKey); } catch {}
    const key = rawKey.trim().toLowerCase().replace(/[_-]/g, "");
    const val = part.slice(eq + 1).trim();
    if (val && SENSITIVE_QUERY_KEYS.has(key)) return true;
  }
  return false;
}

export function carriesLogin(text) {
  const m = /(?:[a-z][a-z0-9+.-]*:|^|[^\w./-])\/\/[^\s/?#@]+@/i.exec(text);
  return Boolean(m);
}

export function wifiPayload({ ssid, password = "", security = "WPA", hidden = false }) {
  if (!ssid) throw new Error("a Wi-Fi code needs the network name");
  const esc = (s) => String(s).replace(/([\\;,:"])/g, "\\$1");
  const type = security === "none" ? "nopass" : security;
  if (!["WPA", "WEP", "nopass"].includes(type)) throw new Error("security must be WPA, WEP or none");
  if (type !== "nopass" && !String(password)) throw new Error("a " + type + " Wi-Fi code requires a non-empty password (pipe via --password-stdin, or pass --security none for an open network)");
  return "WIFI:T:" + type + ";S:" + esc(ssid) + ";" + (type === "nopass" ? "" : "P:" + esc(password) + ";") + (hidden ? "H:true;" : "") + ";";
}

const withBorder = (modules, border) => (r, c) => {
  const n = modules.length;
  const rr = r - border, cc = c - border;
  return rr >= 0 && cc >= 0 && rr < n && cc < n && modules[rr][cc];
};

export function toText(modules, { border = 2, invert = false } = {}) {
  const n = modules.length + border * 2;
  const get = withBorder(modules, border);
  const ink = (r, c) => (r < n && get(r, c)) !== invert;
  const lines = [];
  for (let r = 0; r < n; r += 2) {
    let s = "";
    for (let c = 0; c < n; c++) {
      const top = ink(r, c), bottom = r + 1 < n ? ink(r + 1, c) : invert;
      s += top && bottom ? "\u2588" : top ? "\u2580" : bottom ? "\u2584" : " ";
    }
    lines.push(s);
  }
  return lines.join("\n");
}

export function toSvg(modules, { border = 4, scale = 10 } = {}) {
  const n = modules.length + border * 2;
  let path = "";
  modules.forEach((row, r) => row.forEach((d, c) => { if (d) path += "M" + (c + border) + " " + (r + border) + "h1v1h-1z"; }));
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + n + " " + n + '" width="' + n * scale + '" height="' + n * scale + '" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="' + path + '" fill="#000"/></svg>\n';
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

export function toPng(modules, { border = 4, scale = 10 } = {}) {
  const n = (modules.length + border * 2) * scale;
  const get = withBorder(modules, border);
  const raw = Buffer.alloc((n + 1) * n);
  for (let y = 0; y < n; y++) {
    raw[y * (n + 1)] = 0;
    for (let x = 0; x < n; x++) raw[y * (n + 1) + 1 + x] = get(Math.floor(y / scale), Math.floor(x / scale)) ? 0 : 255;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(n, 0);
  ihdr.writeUInt32BE(n, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

export function writeSafely(path, data, { ownerOnly = false, overwrite = true } = {}) {
  const target = resolve(path);
  if (!overwrite && existsSync(target)) throw new Error("output file already exists: " + target + " (pass --overwrite to replace it)");
  mkdirSync(dirname(target), { recursive: true });
  const tmp = target + ".tmp-" + randomBytes(8).toString("hex");
  writeFileSync(tmp, data, { flag: "wx", ...(ownerOnly ? { mode: 0o600 } : {}) });
  try {
    if (ownerOnly) chmodSync(tmp, 0o600);
    if (overwrite) {
      renameSync(tmp, target);
    } else {
      try {
        linkSync(tmp, target);
        unlinkSync(tmp);
      } catch (e) {
        if (e && e.code === "EEXIST") throw new Error("output file already exists: " + target + " (pass --overwrite to replace it)");
        if (e && (e.code === "EXDEV" || e.code === "EPERM" || e.code === "ENOSYS")) {
          try { copyFileSync(tmp, target, constants.COPYFILE_EXCL); } catch (ce) {
            if (ce && ce.code === "EEXIST") throw new Error("output file already exists: " + target + " (pass --overwrite to replace it)");
            throw ce;
          }
          if (ownerOnly) chmodSync(target, 0o600);
          unlinkSync(tmp);
        } else {
          throw e;
        }
      }
    }
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

const USAGE = [
  "usage: qr.mjs [--png out.png] [--svg out.svg] [--text] [--stdin] [--level L|M|Q|H] [--border n] [--scale n] [--invert] [--overwrite] [--] <text or URL>",
  "       qr.mjs --wifi <network name> [--password-stdin] [--security WPA|WEP|none] [--hidden] [same output flags]",
].join("\n");

export function parseArgs(argv, { readStdin = () => readFileSync(0, "utf8") } = {}) {
  const o = { level: "M", text: false, invert: false, hidden: false, overwrite: false, fromStdin: false };
  const rest = [];
  let literalOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const rawArg = argv[i];
    if (literalOnly) { rest.push(rawArg); continue; }
    if (rawArg === "--") { literalOnly = true; continue; }
    let a = rawArg, eqVal = null;
    if (rawArg.startsWith("--") && rawArg.includes("=")) {
      const idx = rawArg.indexOf("=");
      a = rawArg.slice(0, idx);
      eqVal = rawArg.slice(idx + 1);
    }
    const next = () => {
      if (eqVal !== null) return eqVal;
      if (i + 1 >= argv.length) throw new Error(a + " needs a value");
      return argv[++i];
    };
    if (a === "--png") o.png = next();
    else if (a === "--svg") o.svg = next();
    else if (a === "--text") o.text = true;
    else if (a === "--stdin") o.fromStdin = true;
    else if (a === "--level") o.level = next().toUpperCase();
    else if (a === "--border") o.border = Number(next());
    else if (a === "--scale") o.scale = Number(next());
    else if (a === "--invert") o.invert = true;
    else if (a === "--overwrite") o.overwrite = true;
    else if (a === "--wifi") o.wifi = next();
    else if (a === "--password") throw new Error("a password on the command line shows up in the process list, shell history and tool logs; pipe it in with --password-stdin");
    else if (a === "--password-stdin") o.password = readStdin().replace(/\r?\n$/, "");
    else if (a === "--security") o.security = next();
    else if (a === "--hidden") o.hidden = true;
    else if (a.startsWith("--") || (a.startsWith("-") && a.length > 1)) throw new Error("unknown option " + a);
    else rest.push(rawArg);
  }
  if (!["L", "M", "Q", "H"].includes(o.level)) throw new Error("--level must be L, M, Q or H");
  if (!o.wifi && (o.password !== undefined || o.security !== undefined || o.hidden)) throw new Error("--password-stdin, --security and --hidden require --wifi");
  if (o.wifi && rest.length) throw new Error("unexpected positional text with --wifi (pass --wifi alone without extra text)");
  if (o.wifi && o.fromStdin) throw new Error("--stdin cannot be combined with --wifi (use --password-stdin for Wi-Fi passwords)");
  if (o.fromStdin && rest.length) throw new Error("unexpected positional text with --stdin");
  const stdinPayload = o.fromStdin ? readStdin().replace(/\r?\n$/, "") : "";
  o.data = o.wifi ? wifiPayload({ ssid: o.wifi, password: o.password, security: o.security, hidden: o.hidden }) : (o.fromStdin ? stdinPayload : rest.join(" "));
  if (o.png && o.svg && resolve(o.png) === resolve(o.svg)) throw new Error("--png and --svg must write to different file paths");
  if (o.border !== undefined && !(Number.isInteger(o.border) && o.border >= 0 && o.border <= 20)) throw new Error("--border must be a whole number from 0 to 20");
  if (o.scale !== undefined && !(Number.isInteger(o.scale) && o.scale >= 1 && o.scale <= 100)) throw new Error("--scale must be a whole number from 1 to 100");
  if (!o.data) throw new Error("nothing to encode");
  const trimmedData = o.data.trimStart();
  const isOpenWifi = o.wifi ? (o.security === "none") : /^WIFI:[^;]*T:nopass;/i.test(trimmedData) && !/;P:[^;]+;/i.test(trimmedData);
  const hasWifiPass = !isOpenWifi && (Boolean(o.wifi) || /^WIFI:/i.test(trimmedData));
  o.secret = false;
  if (hasWifiPass) o.secret = true;
  o.ownerOnly = o.secret || o.fromStdin || /^(?:BEGIN:VCARD|MECARD:)/i.test(trimmedData);
  if (!o.wifi && carriesLogin(o.data)) throw new Error("the address carries a login (a name or password before the @); remove it, anyone who scans the code would see it");
  if (!o.wifi && carriesQuerySecret(o.data)) throw new Error("the address carries a secret token or password in its query string; remove it before encoding into a QR code");
  if (o.secret && (o.text || (!o.png && !o.svg))) throw new Error("a Wi-Fi code carries the password, so it is only written to a file: pass --png or --svg");
  if (!o.png && !o.svg) o.text = true;
  return o;
}

function main() {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message + "\n" + USAGE); process.exit(2); }
  if (!o.overwrite) {
    for (const p of [o.png, o.svg].filter(Boolean)) {
      if (existsSync(resolve(p))) { console.error("output file already exists: " + resolve(p) + " (pass --overwrite to replace it)"); process.exit(1); }
    }
  }
  const qr = encode(o.data, { ecl: o.level });
  const opts = { ...(o.border >= 0 ? { border: o.border } : {}), ...(o.scale > 0 ? { scale: o.scale } : {}) };
  if (o.png) writeSafely(o.png, toPng(qr.modules, opts), { ownerOnly: o.ownerOnly, overwrite: o.overwrite });
  if (o.svg) writeSafely(o.svg, toSvg(qr.modules, opts), { ownerOnly: o.ownerOnly, overwrite: o.overwrite });
  if (o.text) console.log(toText(qr.modules, { border: o.border >= 0 ? o.border : 4, invert: o.invert }));
  console.error(JSON.stringify({ version: qr.version, level: qr.ecl, size: qr.modules.length, png: o.png || null, svg: o.svg || null }));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (e) { console.error(e.message); process.exit(1); }
}
