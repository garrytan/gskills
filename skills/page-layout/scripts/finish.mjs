#!/usr/bin/env node
// finish.mjs: crop and size a picture to the exact box it fills, optionally in grayscale or two inks. Runs in headless Chrome's canvas (no Python or ImageMagick).
// usage: node finish.mjs IN OUT.png|OUT.jpg --size 8.625x11.125in [--ppi 300] [--focus 0.5,0.4] [--mode keep|gray|duotone]
//                        [--ink #111111] [--paper #ffffff] [--contrast 1] [--grain 0.025] [--no-trim] [--no-sandbox]
//   --size   final size in inches (bleed included) or pixels (2550x3300px); the picture is cropped to that shape, never stretched
//   --focus  x,y from 0 to 1: which part of the picture survives the crop (0.5,0.5 is the centre; 0.5,0.3 keeps the top)
//   --mode   duotone maps tone onto two inks (ink and paper); gray writes press grayscale; keep leaves colour, only crops and sizes
//   trim     removes a flat margin or drawn frame around the picture (on by default; --no-trim to keep it)
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, resolve, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launch } from './cdp.mjs';

const a = process.argv.slice(2);
const opt = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : d; };
const overwrite = a.includes('--overwrite');
const [inp, outp] = a.filter((x, i) => !x.startsWith('--') && !(i && a[i - 1].startsWith('--') && !['--no-trim', '--no-sandbox', '--overwrite'].includes(a[i - 1])));
if (!inp || !outp || !opt('--size')) { console.error('usage: node finish.mjs IN OUT.png --size 8.625x11.125in [--ppi 300] [--focus 0.5,0.5] [--mode keep|gray|duotone] [--ink #111111] [--paper #ffffff] [--contrast 1] [--grain 0.025] [--no-trim] [--overwrite] [--no-sandbox]'); process.exit(2); }
const failArg = (msg) => { console.error('finish.mjs: ' + msg); process.exit(2); };
if (!existsSync(resolve(inp))) failArg('input image not found: ' + resolve(inp));
if (resolve(inp) === resolve(outp)) failArg('input and output paths must be different');
if (existsSync(resolve(outp)) && !overwrite) failArg('output file already exists: ' + resolve(outp) + ' (pass --overwrite to replace it)');
const ppi = Number(opt('--ppi', '300'));
if (!Number.isFinite(ppi) || ppi <= 0) failArg('--ppi must be a positive number');
const m = opt('--size').match(/^([\d.]+)x([\d.]+)(in|px|mm)?$/);
if (!m) failArg('--size must look like 8.625x11.125in, 210x297mm or 2550x3300px');
const k = m[3] === 'px' ? 1 : m[3] === 'mm' ? ppi / 25.4 : ppi;
const W = Math.round(+m[1] * k), H = Math.round(+m[2] * k);
if (!(W > 0 && H > 0)) failArg('--size produced zero width or height');
const focusParts = opt('--focus', '0.5,0.5').split(',').map(Number);
if (focusParts.length !== 2 || focusParts.some((v) => !Number.isFinite(v) || v < 0 || v > 1)) failArg('--focus must be two numbers between 0 and 1, e.g. 0.5,0.4');
const [fx, fy] = focusParts;
const mode = opt('--mode', 'keep');
if (!['keep', 'gray', 'duotone'].includes(mode)) failArg('--mode must be keep, gray or duotone');
const normHex = (val, flag) => {
  const s = String(val || '').trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s;
  if (/^#[0-9a-f]{3}$/i.test(s)) return '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
  failArg(flag + ' must be a hex colour like #111111 or #fff');
};
const ink = normHex(opt('--ink', '#111111'), '--ink');
const paper = normHex(opt('--paper', '#ffffff'), '--paper');
const contrast = Number(opt('--contrast', '1'));
if (!Number.isFinite(contrast) || contrast <= 0) failArg('--contrast must be a positive number');
const grain = Number(opt('--grain', '0.025'));
if (!Number.isFinite(grain) || grain < 0) failArg('--grain must be a non-negative number');
const cfg = { W, H, fx, fy, mode, ink, paper, contrast, grain, trim: !a.includes('--no-trim'), jpeg: /\.jpe?g$/i.test(outp) };
const mime = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }[extname(inp).toLowerCase()] || 'image/png';
const dataUrl = 'data:' + mime + ';base64,' + readFileSync(resolve(inp)).toString('base64');

const job = async (src, c) => {
  const img = new Image(); img.src = src; await img.decode();
  let cv = new OffscreenCanvas(img.naturalWidth, img.naturalHeight), x = cv.getContext('2d', { willReadFrequently: true });
  x.drawImage(img, 0, 0);
  let w = cv.width, h = cv.height, d = x.getImageData(0, 0, w, h).data;
  const lum = i => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
  let L = 0, T = 0, R = w, B = h;
  if (c.trim) {
    const sample = []; for (let i = 0; i < w * h; i += 97) sample.push(lum(i * 4)); sample.sort((p, q) => p - q);
    const paper = sample[Math.floor(sample.length * 0.99)];
    const flat = (get, n) => { let s = 0, s2 = 0; for (let i = 0; i < n; i++) { const v = get(i); s += v; s2 += v * v; } const mu = s / n; return Math.sqrt(Math.max(0, s2 / n - mu * mu)) < 7 && Math.abs(mu - paper) < 22; };
    while (T < h / 5 && flat(i => lum((T * w + i) * 4), w)) T++;
    while (B > h * 4 / 5 && flat(i => lum(((B - 1) * w + i) * 4), w)) B--;
    while (L < w / 5 && flat(i => lum((i * w + L) * 4), h)) L++;
    while (R > w * 4 / 5 && flat(i => lum((i * w + R - 1) * 4), h)) R--;
    if (L || T || R < w || B < h) { const p = Math.round(Math.min(w, h) * 0.012); L += p; T += p; R -= p; B -= p; }
  }
  let cw = R - L, ch = B - T; const want = c.W / c.H;
  let sx = L, sy = T;
  if (cw / ch > want) { const nw = Math.round(ch * want); sx = L + Math.round((cw - nw) * c.fx); cw = nw; } else { const nh = Math.round(cw / want); sy = T + Math.round((ch - nh) * c.fy); ch = nh; }
  // Resize in halving or doubling steps; one big jump looks worse than several small ones.
  let cur = cv, curX = sx, curY = sy, curW = cw, curH = ch;
  while (true) {
    const nw = Math.abs(c.W - curW) / curW > 1 ? Math.round(curW * (c.W > curW ? 2 : 0.5)) : c.W;
    const nh = nw === c.W ? c.H : Math.round(nw / want);
    const nc = new OffscreenCanvas(nw, nh), nx = nc.getContext('2d', { willReadFrequently: true });
    nx.imageSmoothingEnabled = true; nx.imageSmoothingQuality = 'high';
    nx.drawImage(cur, curX, curY, curW, curH, 0, 0, nw, nh);
    cur = nc; curX = 0; curY = 0; curW = nw; curH = nh;
    if (nw === c.W) break;
  }
  x = cur.getContext('2d', { willReadFrequently: true });
  const id = x.getImageData(0, 0, c.W, c.H); d = id.data;
  const up = c.W / cw;
  if (c.mode !== 'keep') {
    const hist = new Uint32Array(256); const n = c.W * c.H;
    for (let i = 0; i < n; i++) hist[Math.round(lum(i * 4))]++;
    const pct = q => { let s = 0; for (let v = 0; v < 256; v++) { s += hist[v]; if (s >= n * q) return v; } return 255; };
    let lo = pct(0.01), hi = pct(0.97);
    if (hi - lo < 64) { const mid = (hi + lo) / 2; lo = Math.max(0, mid - 64 * 0.5 - (hi - lo) * 0.25); hi = Math.min(255, lo + Math.max(64, hi - lo)); }
    const hex = s => [1, 3, 5].map(i => parseInt(s.slice(i, i + 2), 16));
    const I = hex(c.ink), P = c.mode === 'gray' ? [255, 255, 255] : hex(c.paper), I2 = c.mode === 'gray' ? [0, 0, 0] : I;
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      let t = (lum(o) - lo) / (hi - lo); t = 0.5 + (t - 0.5) * c.contrast;
      if (c.grain) t += (Math.random() - 0.5) * c.grain;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      d[o] = I2[0] + (P[0] - I2[0]) * t; d[o + 1] = I2[1] + (P[1] - I2[1]) * t; d[o + 2] = I2[2] + (P[2] - I2[2]) * t; d[o + 3] = 255;
    }
    x.putImageData(id, 0, 0);
  }
  const blob = await cur.convertToBlob(c.jpeg ? { type: 'image/jpeg', quality: 0.9 } : { type: 'image/png' });
  const buf = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < buf.length; i += 32768) s += String.fromCharCode(...buf.subarray(i, i + 32768));
  return { png: btoa(s), trimmed: [L, T, w - R, h - B], crop: [sx, sy, cw, ch], source: [w, h], upscale: +up.toFixed(2) };
};

let b;
try { b = await launch({ noSandbox: a.includes('--no-sandbox') }); } catch (e) { failArg(e.message); }
try {
  await b.goto('about:blank');
  const r = await b.evaluate('(' + job.toString() + ')(' + JSON.stringify(dataUrl) + ',' + JSON.stringify(cfg) + ')');
  mkdirSync(dirname(resolve(outp)), { recursive: true });
  writeFileSync(resolve(outp), Buffer.from(r.png, 'base64'));
  console.log('wrote ' + outp + ' ' + W + 'x' + H + ' px (' + (W / ppi).toFixed(3) + 'x' + (H / ppi).toFixed(3) + ' in at ' + ppi + ' ppi), mode ' + cfg.mode + ', trimmed ' + r.trimmed.join('/') + ' px from ' + r.source.join('x') + ', upscaled ' + r.upscale + 'x' + (r.upscale > 2 ? '  NOTE: more than 2x upscale; detail will be soft in print, use a larger original or place it smaller' : ''));
} finally { await b.close(); }
