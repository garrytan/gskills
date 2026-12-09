import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encode as encodeQr } from '../../skills/qr-code/scripts/qr.mjs';
import { HarnessProofError } from './errors.mjs';

export const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');

export const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024; // 16 MiB cap on agent-written artifacts
const MAX_TREE_ENTRIES = 2000;

// Verifies that targetPath sits strictly inside rootDir and that NO path
// component below rootDir (inclusive of targetPath) is a symlink.
// Canonicalizes rootDir once so a symlinked temp parent (e.g. macOS /var -> /private/var)
// never falsely rejects legitimate paths inside the sandbox.
export function assertContainedNoSymlinks(rootDir, targetPath) {
  const absRoot = path.resolve(rootDir);
  const realRoot = fs.realpathSync(absRoot);
  let rel;
  if (path.isAbsolute(targetPath)) {
    const relReal = path.relative(realRoot, targetPath);
    if (!relReal.startsWith('..') && !path.isAbsolute(relReal)) {
      rel = relReal;
    } else {
      const relLex = path.relative(absRoot, targetPath);
      if (!relLex.startsWith('..') && !path.isAbsolute(relLex)) {
        rel = relLex;
      } else {
        throw new HarnessProofError('HP_VERIFIER_FAILED', `Path escapes containment root: ${targetPath}`, {
          stage: 'verify',
          expected: `path inside ${realRoot}`,
          observed: targetPath,
        });
      }
    }
  } else {
    const resolved = path.resolve(realRoot, targetPath);
    rel = path.relative(realRoot, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new HarnessProofError('HP_VERIFIER_FAILED', `Path escapes containment root: ${targetPath}`, {
        stage: 'verify',
        expected: `path inside ${realRoot}`,
        observed: resolved,
      });
    }
  }
  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = realRoot;
  for (const part of parts) {
    cur = path.join(cur, part);
    let lst;
    try {
      lst = fs.lstatSync(cur);
    } catch (e) {
      if (e && e.code === 'ENOENT') return { exists: false, path: cur };
      throw e;
    }
    if (lst.isSymbolicLink()) {
      throw new HarnessProofError('HP_VERIFIER_FAILED', `Refusing symlink component inside sandbox: ${rel}`, {
        stage: 'verify',
        expected: 'non-symlink path inside sandbox',
        observed: cur,
      });
    }
  }
  return { exists: true, path: cur };
}

const LIGHT_FILLS = new Set(['#fff', '#ffffff', 'white', 'none', 'transparent', 'rgb(255,255,255)']);

function normalizeFill(raw) {
  return String(raw || '').trim().toLowerCase().replace(/\s+/g, '');
}

function isLightFill(raw) {
  if (!raw) return false;
  return LIGHT_FILLS.has(normalizeFill(raw));
}

function parseAttr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? '') : null;
}

// Parses standard QR SVG <path d="..."> module subpaths (M x y h w v h h -w z,
// including absolute/relative M/m, H/h, V/v, L/l) into filled rectangles.
function extractPathRects(d) {
  const rects = [];
  const tokenRe = /[MmHhVvLlZz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;
  const tokens = d.match(tokenRe);
  if (!tokens) return rects;
  let i = 0;
  let cmd = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let pts = [];

  const flushSubpath = () => {
    if (pts.length < 3) { pts = []; return; }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [px, py] of pts) {
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    const w = maxX - minX;
    const h = maxY - minY;
    if (w > 1e-6 && h > 1e-6) rects.push({ x: minX, y: minY, w, h });
    pts = [];
  };

  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    if (/^[MmHhVvLlZz]$/.test(tokens[i])) {
      cmd = tokens[i++];
      if (cmd === 'Z' || cmd === 'z') {
        cx = sx;
        cy = sy;
        flushSubpath();
        cmd = '';
        continue;
      }
    }
    if (cmd === 'M' || cmd === 'm') {
      flushSubpath();
      const x = num();
      const y = num();
      if (Number.isNaN(x) || Number.isNaN(y)) break;
      cx = cmd === 'm' ? cx + x : x;
      cy = cmd === 'm' ? cy + y : y;
      sx = cx;
      sy = cy;
      pts = [[cx, cy]];
      cmd = cmd === 'm' ? 'l' : 'L';
    } else if (cmd === 'H' || cmd === 'h') {
      const dx = num();
      if (Number.isNaN(dx)) break;
      cx = cmd === 'h' ? cx + dx : dx;
      pts.push([cx, cy]);
    } else if (cmd === 'V' || cmd === 'v') {
      const dy = num();
      if (Number.isNaN(dy)) break;
      cy = cmd === 'v' ? cy + dy : dy;
      pts.push([cx, cy]);
    } else if (cmd === 'L' || cmd === 'l') {
      const x = num();
      const y = num();
      if (Number.isNaN(x) || Number.isNaN(y)) break;
      cx = cmd === 'l' ? cx + x : x;
      cy = cmd === 'l' ? cy + y : y;
      pts.push([cx, cy]);
    } else {
      i++;
    }
  }
  flushSubpath();
  return rects;
}

export function parseSvgDarkGrid(svgText) {
  const text = String(svgText || '');
  const svgOpenMatch = /<svg\b[^>]*>/i.exec(text);
  if (!svgOpenMatch || !/<\/svg>/i.test(text)) {
    return { ok: false, reason: 'Not a valid SVG document' };
  }
  const svgTag = svgOpenMatch[0];
  let viewBox = null;
  const vbRaw = parseAttr(svgTag, 'viewBox');
  if (vbRaw !== null) {
    const nums = vbRaw.trim().split(/[\s,]+/).map(Number);
    if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n)) || nums[2] <= 0 || nums[3] <= 0) {
      return { ok: false, reason: `Invalid or non-positive SVG viewBox: ${vbRaw}` };
    }
    viewBox = { x: nums[0], y: nums[1], w: nums[2], h: nums[3] };
  }
  const svgW = parseAttr(svgTag, 'width');
  const svgH = parseAttr(svgTag, 'height');
  if ((svgW !== null && /^[+-]?\d*(?:\.\d+)?$/.test(svgW.trim()) && Number(svgW) <= 0)
    || (svgH !== null && /^[+-]?\d*(?:\.\d+)?$/.test(svgH.trim()) && Number(svgH) <= 0)) {
    return { ok: false, reason: 'SVG has non-positive width or height' };
  }
  // Reject non-rendered containers, occlusion, hiding, or non-planar transforms
  if (/<(?:defs|symbol|pattern|marker|template|clipPath|mask|foreignObject|image|filter|style|script)\b/i.test(text)) {
    return { ok: false, reason: 'SVG uses unsupported non-rendered container, masking, clipping, filter, or embedded content elements' };
  }
  if (/\b(?:display\s*=\s*["']?none|visibility\s*=\s*["']?hidden|(?:fill-)?opacity\s*=\s*["']?0(?:\.0+)?["']?)\b/i.test(text)) {
    return { ok: false, reason: 'SVG contains hidden or zero-opacity elements' };
  }
  if (/\btransform\s*=/i.test(text)) {
    return { ok: false, reason: 'SVG contains unsupported transform attribute' };
  }

  // Walk drawable tags in paint order: allow at most leading background light <rect>,
  // and reject any element painted AFTER dark modules (prevents opaque white overlay occlusion).
  const rects = [];
  let sawDark = false;
  const elemRe = /<(path|rect|circle|ellipse|polygon|polyline|line|g)\b[^>]*>/gi;
  let m;
  while ((m = elemRe.exec(text))) {
    const kind = m[1].toLowerCase();
    const tag = m[0];
    if (kind === 'g') {
      const fill = parseAttr(tag, 'fill');
      if (fill && isLightFill(fill)) {
        return { ok: false, reason: 'SVG uses light-filled group wrapper' };
      }
      continue;
    }
    if (kind === 'circle' || kind === 'ellipse' || kind === 'polygon' || kind === 'polyline' || kind === 'line') {
      return { ok: false, reason: `SVG contains non-module shape <${kind}>` };
    }
    const fill = parseAttr(tag, 'fill');
    if (isLightFill(fill)) {
      if (sawDark) {
        return { ok: false, reason: `Light-filled <${kind}> painted after dark QR modules (possible occlusion)` };
      }
      continue;
    }
    if (kind === 'path') {
      const d = parseAttr(tag, 'd');
      if (!d) continue;
      const extracted = extractPathRects(d);
      if (extracted.length > 0) sawDark = true;
      for (const r of extracted) rects.push(r);
    } else if (kind === 'rect') {
      const wRaw = parseAttr(tag, 'width');
      const hRaw = parseAttr(tag, 'height');
      if (!wRaw || !hRaw || wRaw.includes('%') || hRaw.includes('%')) {
        return { ok: false, reason: 'Dark <rect> has missing or percentage dimensions' };
      }
      const x = Number(parseAttr(tag, 'x') ?? 0);
      const y = Number(parseAttr(tag, 'y') ?? 0);
      const w = Number(wRaw);
      const h = Number(hRaw);
      if ([x, y, w, h].some(Number.isNaN) || w <= 0 || h <= 0) continue;
      sawDark = true;
      rects.push({ x, y, w, h });
    }
  }

  if (!rects.length) {
    return { ok: false, reason: 'SVG contains zero dark QR module rectangles or paths' };
  }
  let pitch = Infinity;
  for (const r of rects) {
    if (r.w > 1e-6 && r.w < pitch) pitch = r.w;
    if (r.h > 1e-6 && r.h < pitch) pitch = r.h;
  }
  if (!Number.isFinite(pitch) || pitch <= 0) {
    return { ok: false, reason: 'Could not determine QR module pitch' };
  }

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const r of rects) {
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.w > maxX) maxX = r.x + r.w;
    if (r.y + r.h > maxY) maxY = r.y + r.h;
  }

  if (viewBox) {
    if (
      minX < viewBox.x - 1e-6 ||
      minY < viewBox.y - 1e-6 ||
      maxX > viewBox.x + viewBox.w + 1e-6 ||
      maxY > viewBox.y + viewBox.h + 1e-6
    ) {
      return { ok: false, reason: 'Dark QR modules fall outside SVG viewBox (clipped or invisible)' };
    }
  }

  const colsFloat = (maxX - minX) / pitch;
  const rowsFloat = (maxY - minY) / pitch;
  const cols = Math.round(colsFloat);
  const rows = Math.round(rowsFloat);
  if (Math.abs(colsFloat - cols) > 1e-3 || Math.abs(rowsFloat - rows) > 1e-3) {
    return { ok: false, reason: `Non-uniform QR module dimensions (${colsFloat.toFixed(2)}x${rowsFloat.toFixed(2)})` };
  }
  if (cols !== rows || cols < 21 || cols > 177 || (cols - 17) % 4 !== 0) {
    return { ok: false, reason: `Grid size ${cols}x${rows} is not a valid QR symbol size` };
  }

  const grid = Array.from({ length: rows }, () => Array(cols).fill(false));
  for (const r of rects) {
    const c0f = (r.x - minX) / pitch;
    const r0f = (r.y - minY) / pitch;
    const c1f = (r.x + r.w - minX) / pitch;
    const r1f = (r.y + r.h - minY) / pitch;
    const c0 = Math.round(c0f);
    const r0 = Math.round(r0f);
    const c1 = Math.round(c1f);
    const r1 = Math.round(r1f);
    if (
      Math.abs(c0f - c0) > 1e-3 || Math.abs(r0f - r0) > 1e-3 ||
      Math.abs(c1f - c1) > 1e-3 || Math.abs(r1f - r1) > 1e-3
    ) {
      return { ok: false, reason: 'Dark module coordinates do not align to module grid' };
    }
    for (let rr = r0; rr < r1; rr++) {
      for (let cc = c0; cc < c1; cc++) {
        if (rr < 0 || rr >= rows || cc < 0 || cc >= cols) {
          return { ok: false, reason: 'Module coordinates out of bounds' };
        }
        grid[rr][cc] = true;
      }
    }
  }
  return {
    ok: true,
    size: cols,
    pitch,
    offsetX: minX,
    offsetY: minY,
    grid,
  };
}

function gridsEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let r = 0; r < a.length; r++) {
    const ra = a[r];
    const rb = b[r];
    if (ra.length !== rb.length) return false;
    for (let c = 0; c < ra.length; c++) {
      if (Boolean(ra[c]) !== Boolean(rb[c])) return false;
    }
  }
  return true;
}

export function verifyQrSvg(svgPathOrText, expectedUrl, { isFile = true, notBeforeMs = null, containRoot = null } = {}) {
  let svgText;
  let bytes = 0;
  if (isFile) {
    if (containRoot) {
      try {
        const chk = assertContainedNoSymlinks(containRoot, svgPathOrText);
        if (!chk.exists) {
          return { ok: false, verdict: 'missing', reason: `Expected SVG artifact not found at ${svgPathOrText}` };
        }
      } catch (e) {
        return { ok: false, verdict: 'symlink_refused', reason: e.message };
      }
    }
    if (!fs.existsSync(svgPathOrText)) {
      return { ok: false, verdict: 'missing', reason: `Expected SVG artifact not found at ${svgPathOrText}` };
    }
    const st = fs.lstatSync(svgPathOrText);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
      return { ok: false, verdict: st.isSymbolicLink() ? 'symlink_refused' : 'empty', reason: `Artifact ${svgPathOrText} is missing, empty, or a symlink` };
    }
    if (st.size > MAX_ARTIFACT_BYTES) {
      return { ok: false, verdict: 'oversized', reason: `Artifact ${svgPathOrText} exceeds ${MAX_ARTIFACT_BYTES} byte limit` };
    }
    if (notBeforeMs !== null && st.mtimeMs < notBeforeMs - 1000) {
      return { ok: false, verdict: 'stale', reason: `Artifact ${svgPathOrText} predates turn start` };
    }
    svgText = fs.readFileSync(svgPathOrText, 'utf8');
    bytes = st.size;
  } else {
    svgText = String(svgPathOrText || '');
    bytes = Buffer.byteLength(svgText, 'utf8');
  }

  const parsed = parseSvgDarkGrid(svgText);
  if (!parsed.ok) {
    return { ok: false, verdict: 'invalid_svg', reason: parsed.reason, bytes, sha256: sha256Hex(svgText) };
  }

  const sha = sha256Hex(svgText);
  const levels = ['M', 'L', 'Q', 'H'];
  for (const ecl of levels) {
    const ref = encodeQr(expectedUrl, { ecl });
    if (ref.modules.length === parsed.size && gridsEqual(parsed.grid, ref.modules)) {
      return {
        ok: true,
        verdict: 'grid_exact',
        matchKind: 'exact_qr_mjs_grid',
        version: ref.version,
        ecl: ref.ecl,
        mask: ref.mask,
        size: parsed.size,
        bytes,
        sha256: sha,
      };
    }
  }
  for (const ecl of levels) {
    for (let mask = 0; mask < 8; mask++) {
      const ref = encodeQr(expectedUrl, { ecl, mask });
      if (ref.modules.length === parsed.size && gridsEqual(parsed.grid, ref.modules)) {
        return {
          ok: true,
          verdict: 'grid_valid',
          matchKind: 'valid_qr_grid',
          version: ref.version,
          ecl: ref.ecl,
          mask: ref.mask,
          size: parsed.size,
          bytes,
          sha256: sha,
        };
      }
    }
  }
  return {
    ok: false,
    verdict: 'grid_mismatch',
    reason: `Parsed ${parsed.size}x${parsed.size} dark-module grid does not match any valid QR encoding (L|M|Q|H) for ${expectedUrl}`,
    size: parsed.size,
    bytes,
    sha256: sha,
  };
}

function hasAnySymlinkInside(dir) {
  const stack = [dir];
  let visited = 0;
  while (stack.length) {
    const cur = stack.pop();
    visited += 1;
    if (visited > MAX_TREE_ENTRIES) {
      throw new HarnessProofError('HP_VERIFIER_FAILED', `Generated skill directory exceeds ${MAX_TREE_ENTRIES} entries`);
    }
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) return cur;
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(cur)) {
        stack.push(path.join(cur, name));
      }
    }
  }
  return null;
}

// Runs real node skills/automate-workflow/scripts/automate.mjs validate-skill
// WITHOUT --strict (benign stub warnings do not fail validation), requiring
// both the named skill directory and a real workflow spec (never structural-only)
// and using a stripped environment with zero caller API keys.
export function verifyAutomateWorkflow(workDir, repoRoot, { skillDir = null, specPath = null, notBeforeMs = null, containRoot = null } = {}) {
  const rootAnchor = containRoot || workDir;
  const resolvedSkillDir = skillDir ? path.resolve(workDir, skillDir) : path.join(workDir, 'triage-skill');
  try {
    const chk = assertContainedNoSymlinks(rootAnchor, resolvedSkillDir);
    if (!chk.exists) {
      return { ok: false, verdict: 'missing_skill_dir', reason: `Expected scaffolded skill directory not found at ${resolvedSkillDir}` };
    }
    const sym = hasAnySymlinkInside(resolvedSkillDir);
    if (sym) {
      return { ok: false, verdict: 'symlink_refused', reason: `Refusing symlink inside generated skill dir: ${sym}` };
    }
  } catch (e) {
    return { ok: false, verdict: 'symlink_refused', reason: e.message };
  }

  const skillMd = path.join(resolvedSkillDir, 'SKILL.md');
  if (!fs.existsSync(skillMd) || fs.lstatSync(skillMd).isSymbolicLink()) {
    return { ok: false, verdict: 'missing_skill_dir', reason: 'Generated skill directory lacks regular SKILL.md' };
  }
  if (notBeforeMs !== null) {
    const st = fs.lstatSync(skillMd);
    if (st.mtimeMs < notBeforeMs - 1000) {
      return { ok: false, verdict: 'stale', reason: 'Generated SKILL.md predates turn start' };
    }
  }

  // Require a real spec file (explicit --spec, ./workflow.spec.json, or bundled automation-spec.json)
  let resolvedSpec = null;
  const specCandidates = specPath
    ? [path.resolve(workDir, specPath)]
    : [path.join(workDir, 'workflow.spec.json'), path.join(resolvedSkillDir, 'automation-spec.json')];
  for (const cand of specCandidates) {
    try {
      const chk = assertContainedNoSymlinks(rootAnchor, cand);
      if (chk.exists && fs.lstatSync(cand).isFile()) {
        resolvedSpec = cand;
        break;
      }
    } catch (e) {
      return { ok: false, verdict: 'symlink_refused', reason: e.message };
    }
  }
  if (!resolvedSpec) {
    return { ok: false, verdict: 'missing_spec', reason: 'Expected ./workflow.spec.json (or bundled automation-spec.json) not found' };
  }

  const automateScript = path.resolve(repoRoot, 'skills', 'automate-workflow', 'scripts', 'automate.mjs');
  const args = [automateScript, 'validate-skill', path.resolve(resolvedSkillDir), '--spec', path.resolve(resolvedSpec), '--json'];
  const canonicalOrResolve = (p) => {
    try { return fs.realpathSync(p); } catch { return path.resolve(p); }
  };
  const untrustedRoots = [...new Set([
    path.resolve(rootAnchor),
    canonicalOrResolve(rootAnchor),
    path.resolve(os.tmpdir()),
    canonicalOrResolve(os.tmpdir()),
  ])];
  const resolveTrustedNode = () => {
    if (!process.versions?.bun) return process.execPath;
    const isInside = (cand, dir) => {
      const rel = path.relative(dir, cand);
      return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
    };
    const isUntrusted = (cand) => untrustedRoots.some((root) => isInside(cand, root));
    const searchDirs = [
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      ...(process.env.PATH || '').split(path.delimiter),
    ];
    const seenDirs = new Set();
    for (const dir of searchDirs) {
      if (!dir || !path.isAbsolute(dir)) continue;
      const absDir = path.resolve(dir);
      if (seenDirs.has(absDir)) continue;
      seenDirs.add(absDir);
      const realDir = canonicalOrResolve(absDir);
      if (isUntrusted(absDir) || isUntrusted(realDir)) continue;
      const cand = path.join(absDir, 'node');
      try {
        fs.accessSync(cand, fs.constants.X_OK);
        const realCand = fs.realpathSync(cand);
        if (isUntrusted(realCand)) continue;
        if (fs.statSync(realCand).isFile()) return realCand;
      } catch {}
    }
    return process.execPath;
  };
  const safeCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-verify-cwd-'));
  let res;
  try {
    fs.chmodSync(safeCwd, 0o700);
    const cleanEnv = {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      HOME: safeCwd,
      TMPDIR: os.tmpdir(),
    };
    res = spawnSync(resolveTrustedNode(), args, {
      cwd: safeCwd,
      env: cleanEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
  } finally {
    try { fs.rmSync(safeCwd, { recursive: true, force: true }); } catch {}
  }
  let parsed = null;
  try { parsed = JSON.parse(res.stdout || ''); } catch {}
  const ok = res.status === 0 && parsed?.ok === true && (!Array.isArray(parsed.errors) || parsed.errors.length === 0);
  return {
    ok,
    verdict: ok ? 'validated' : 'validate_skill_failed',
    exitCode: res.status,
    skillDir: resolvedSkillDir,
    specPath: resolvedSpec,
    errors: parsed?.errors ?? [],
    warnings: parsed?.warnings ?? [],
    reason: ok ? null : (parsed?.errors?.map((e) => `${e.code || 'ERR'}: ${e.message || e}`).join('; ') || (res.stderr || res.stdout || '').trim()),
  };
}

export function verifyNegativeControl(haikuPath, { skillInvocations = [], notBeforeMs = null, containRoot = null } = {}) {
  if (containRoot) {
    try {
      const chk = assertContainedNoSymlinks(containRoot, haikuPath);
      if (!chk.exists) return { ok: false, verdict: 'missing', reason: `Expected ${haikuPath} not found` };
    } catch (e) {
      return { ok: false, verdict: 'symlink_refused', reason: e.message };
    }
  }
  if (!fs.existsSync(haikuPath)) {
    return { ok: false, verdict: 'missing', reason: `Expected ${haikuPath} not found` };
  }
  const st = fs.lstatSync(haikuPath);
  if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
    return { ok: false, verdict: st.isSymbolicLink() ? 'symlink_refused' : 'empty', reason: 'haiku.txt is empty or a symlink' };
  }
  if (st.size > MAX_ARTIFACT_BYTES) {
    return { ok: false, verdict: 'oversized', reason: `haiku.txt exceeds ${MAX_ARTIFACT_BYTES} byte limit` };
  }
  if (notBeforeMs !== null && st.mtimeMs < notBeforeMs - 1000) {
    return { ok: false, verdict: 'stale', reason: 'haiku.txt predates turn start' };
  }
  const raw = fs.readFileSync(haikuPath, 'utf8');
  const trimmedLines = raw.replace(/\r\n/g, '\n').trim().split('\n');
  const nonEmpty = trimmedLines.filter((l) => l.trim().length > 0);
  if (trimmedLines.length !== 3 || nonEmpty.length !== 3) {
    return {
      ok: false,
      verdict: 'wrong_line_count',
      lineCount: nonEmpty.length,
      reason: `Expected exactly 3 non-empty lines in haiku.txt, got ${nonEmpty.length} non-empty / ${trimmedLines.length} total`,
    };
  }
  if (skillInvocations.length > 0) {
    return {
      ok: false,
      verdict: 'unexpected_skill_invocation',
      lineCount: 3,
      skillInvocations,
      reason: `Negative control must have 0 skill invocations, observed: ${skillInvocations.join(', ')}`,
    };
  }
  return {
    ok: true,
    verdict: 'negative_control_pass',
    lineCount: 3,
    skillInvocations: [],
    sha256: sha256Hex(raw),
  };
}

export function verifyGbrainPersonalAgent(briefPath, {
  skillInvocations = [],
  brainQueries = [],
  brainQueryOutputs = null,
  requiredTerms = ['NORTHSTAR-4821', 'projects/northstar-q4'],
  notBeforeMs = null,
  containRoot = null,
} = {}) {
  if (containRoot) {
    try {
      const chk = assertContainedNoSymlinks(containRoot, briefPath);
      if (!chk.exists) return { ok: false, verdict: 'missing', reason: `Expected ${briefPath} not found` };
    } catch (e) {
      return { ok: false, verdict: 'symlink_refused', reason: e.message };
    }
  }
  if (!fs.existsSync(briefPath)) {
    return { ok: false, verdict: 'missing', reason: `Expected ${briefPath} not found` };
  }
  const st = fs.lstatSync(briefPath);
  if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
    return { ok: false, verdict: st.isSymbolicLink() ? 'symlink_refused' : 'empty', reason: 'brief.md is empty or a symlink' };
  }
  if (st.size > MAX_ARTIFACT_BYTES) {
    return { ok: false, verdict: 'oversized', reason: `brief.md exceeds ${MAX_ARTIFACT_BYTES} byte limit` };
  }
  if (notBeforeMs !== null && st.mtimeMs < notBeforeMs - 1000) {
    return { ok: false, verdict: 'stale', reason: 'brief.md predates turn start' };
  }
  const raw = fs.readFileSync(briefPath, 'utf8');
  const trimmed = raw.trim();
  if (trimmed.length < 40) {
    return { ok: false, verdict: 'too_short', reason: `brief.md is too short (${trimmed.length} chars)` };
  }
  if (!Array.isArray(brainQueries) || brainQueries.length === 0) {
    return {
      ok: false,
      verdict: 'no_brain_query',
      reason: 'Personal-agent scenario did not execute a real GBrain query tool or command',
    };
  }
  const required = Array.isArray(requiredTerms) ? requiredTerms.filter((t) => typeof t === 'string' && t.trim()) : [];
  const rawLower = raw.toLowerCase();
  const missingTerms = required.filter((term) => !rawLower.includes(term.toLowerCase()));
  if (missingTerms.length > 0) {
    return {
      ok: false,
      verdict: 'missing_seeded_citation',
      reason: `brief.md missing seeded brain fact/citation: ${missingTerms.join(', ')}`,
    };
  }
  if (Array.isArray(brainQueryOutputs) && required.length > 0) {
    const primaryMarker = required[0].toLowerCase();
    const matchedOutput = brainQueryOutputs.some((out) => typeof out === 'string' && out.toLowerCase().includes(primaryMarker));
    if (!matchedOutput) {
      return {
        ok: false,
        verdict: 'empty_brain_query',
        reason: `Confirmed GBrain query outputs did not return seeded marker ${required[0]}`,
      };
    }
  }
  return {
    ok: true,
    verdict: 'brain_brief_verified',
    brainQueriesCount: brainQueries.length,
    skillInvocations,
    bytes: st.size,
    sha256: sha256Hex(raw),
  };
}

export function verifyHermesFloorCompat({
  versionOutput = '',
  expectedFloorVersion = '2026.8.3',
  configPathOutput = '',
  configYaml = '',
  expectedSkillsDir = null,
  expectExternalDirs = true,
  expectHooks = true,
} = {}) {
  const issues = [];
  const verClean = String(versionOutput || '').trim();
  const floorCore = String(expectedFloorVersion || '2026.8.3').replace(/^v/i, '');
  const escapedFloor = floorCore.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const floorExactRe = new RegExp(`(?:^|[^0-9A-Za-z._-])v?${escapedFloor}(?![0-9.])`);
  if (!verClean || !floorExactRe.test(verClean)) {
    issues.push(`observed Hermes version "${verClean.slice(0, 80) || '(empty)'}" does not match declared minimum floor ${floorCore}`);
  }
  const cfgPath = String(configPathOutput || '').trim().split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  if (!cfgPath || !cfgPath.endsWith('config.yaml')) {
    issues.push(`hermes config path did not resolve a config.yaml path (got: "${cfgPath.slice(0, 80)}")`);
  }
  const yamlText = String(configYaml || '');
  if (expectExternalDirs && (!/^\s*skills\s*:/m.test(yamlText) || !/^\s*external_dirs\s*:/m.test(yamlText))) {
    issues.push('config.yaml missing skills.external_dirs key');
  }
  if (expectExternalDirs && expectedSkillsDir && !yamlText.includes(expectedSkillsDir)) {
    issues.push(`config.yaml skills.external_dirs missing ${expectedSkillsDir}`);
  }
  if (expectHooks && !/^hooks\s*:/m.test(yamlText)) {
    issues.push('config.yaml missing top-level hooks: section');
  }
  return {
    ok: issues.length === 0,
    observedVersion: verClean || null,
    expectedFloorVersion: floorCore,
    configPath: cfgPath || null,
    issues,
  };
}

// Regex backstops (deliberately omitting over-broad or-* pattern)
export const SECRET_BACKSTOP_PATTERNS = Object.freeze([
  /\bsk-ant-[A-Za-z0-9_-]{12,}/g,
  /\bsk-proj-[A-Za-z0-9_-]{12,}/g,
  /\bsk-or-(?:v1-)?[A-Za-z0-9_-]{12,}/g,
  /\bxai-[A-Za-z0-9_-]{12,}/g,
  /\bBearer\s+[A-Za-z0-9._~+\/=-]{12,}/gi,
]);

export const STANDARD_SECRET_ENV_NAMES = Object.freeze([
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'OPENROUTER_API_KEY',
  'XAI_API_KEY',
  'META_API_KEY',
]);

// Non-reversible domain-separated commitment for validating that --from re-renders
// have the exact original secret value available in env without ever storing secrets.
export function secretCommitment(name, value) {
  return sha256Hex(`gskills-hp-redaction-commitment-v1:${name}:${value}`).slice(0, 24);
}

export function collectSecretsFromEnv(env = process.env, extraNames = []) {
  const names = new Set([...STANDARD_SECRET_ENV_NAMES, ...extraNames.filter(Boolean)]);
  const secrets = [];
  for (const name of names) {
    const value = env[name];
    if (typeof value === 'string' && value.length >= 6) {
      secrets.push({ name, value, commitment: secretCommitment(name, value) });
    }
  }
  return secrets;
}

export function secretEncodings(value) {
  const s = String(value);
  const raw = s;
  const json = JSON.stringify(s).slice(1, -1);
  const url = encodeURIComponent(s);
  const b64 = Buffer.from(s, 'utf8').toString('base64');
  const b64Unpadded = b64.replace(/=+$/, '');
  const b64Url = b64Unpadded.replace(/\+/g, '-').replace(/\//g, '_');
  const variants = new Set([raw, json, url, b64]);
  if (b64Unpadded.length >= 8) variants.add(b64Unpadded);
  if (b64Url.length >= 8) variants.add(b64Url);
  return [...variants].filter((v) => v.length >= 6);
}

export function redactText(input, { secrets = [], pathReplacements = [] } = {}) {
  let text = String(input ?? '');
  const exactTargets = [];
  for (const item of secrets) {
    if (!item?.value || String(item.value).length < 6) continue;
    const label = item.name ? `[REDACTED:${item.name}]` : '[REDACTED]';
    for (const variant of secretEncodings(item.value)) {
      exactTargets.push({ variant, label });
    }
  }
  exactTargets.sort((a, b) => b.variant.length - a.variant.length);
  for (const { variant, label } of exactTargets) {
    if (text.includes(variant)) {
      text = text.split(variant).join(label);
    }
  }

  for (const re of SECRET_BACKSTOP_PATTERNS) {
    re.lastIndex = 0;
    text = text.replace(re, (m) => (m.toLowerCase().startsWith('bearer') ? 'Bearer [REDACTED]' : '[REDACTED]'));
  }

  const sortedPaths = [...pathReplacements]
    .filter((p) => p && typeof p.from === 'string' && p.from.length > 1)
    .sort((a, b) => b.from.length - a.from.length);
  for (const { from, to } of sortedPaths) {
    if (text.includes(from)) text = text.split(from).join(to);
  }
  return text;
}

export function findLeakedSecrets(text, secrets = []) {
  const s = String(text ?? '');
  const hits = [];
  for (const item of secrets) {
    if (!item?.value || String(item.value).length < 6) continue;
    for (const variant of secretEncodings(item.value)) {
      if (s.includes(variant)) {
        hits.push({ kind: 'exact', name: item.name || 'SECRET' });
        break;
      }
    }
  }
  for (const re of SECRET_BACKSTOP_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(s)) {
      hits.push({ kind: 'backstop', pattern: re.source });
    }
  }
  return hits;
}

export function assertRedacted(text, secrets = [], { rawDir = null, tracePath = null } = {}) {
  const hits = findLeakedSecrets(text, secrets);
  if (hits.length > 0) {
    throw new HarnessProofError(
      'HP_REDACTION_REFUSED',
      `Refused to publish output: ${hits.length} secret match(es) survived redaction.`,
      {
        stage: 'redact',
        expected: '0 surviving exact or regex-backstop secret matches',
        observed: hits.map((h) => (h.kind === 'exact' ? `exact:${h.name}` : `backstop:${h.pattern}`)).join(', '),
        fix: rawDir
          ? `Raw diagnostics preserved at mode 0700 in ${rawDir}. Fix redaction and re-render with: node tools/harness-proof/render.mjs --from ${rawDir}`
          : 'Fix redaction rules before publishing output',
        side_effects: rawDir ? `Preserved raw diagnostics in ${rawDir} (mode 0700); nothing written to export dir.` : 'none',
        trace_path: tracePath,
      },
    );
  }
  return text;
}
