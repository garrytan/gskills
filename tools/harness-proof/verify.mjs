import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { encode as encodeQr } from '../../skills/qr-code/scripts/qr.mjs';
import { HarnessProofError } from './errors.mjs';

export const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');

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
  if (!/<svg\b/i.test(text) || !/<\/svg>/i.test(text)) {
    return { ok: false, reason: 'Not a valid SVG document' };
  }
  const rects = [];
  const pathRe = /<path\b[^>]*>/gi;
  let m;
  while ((m = pathRe.exec(text))) {
    const tag = m[0];
    const fill = parseAttr(tag, 'fill');
    if (isLightFill(fill)) continue;
    const d = parseAttr(tag, 'd');
    if (!d) continue;
    for (const r of extractPathRects(d)) rects.push(r);
  }
  const rectRe = /<rect\b[^>]*>/gi;
  while ((m = rectRe.exec(text))) {
    const tag = m[0];
    const fill = parseAttr(tag, 'fill');
    if (isLightFill(fill)) continue;
    const wRaw = parseAttr(tag, 'width');
    const hRaw = parseAttr(tag, 'height');
    if (!wRaw || !hRaw || wRaw.includes('%') || hRaw.includes('%')) continue;
    const x = Number(parseAttr(tag, 'x') ?? 0);
    const y = Number(parseAttr(tag, 'y') ?? 0);
    const w = Number(wRaw);
    const h = Number(hRaw);
    if ([x, y, w, h].some(Number.isNaN) || w <= 0 || h <= 0) continue;
    // Skip full-canvas dark background rect if any (would cover whole viewBox)
    rects.push({ x, y, w, h });
  }
  if (!rects.length) {
    return { ok: false, reason: 'SVG contains zero dark QR module rectangles or paths' };
  }
  // Find minimum positive module pitch across all dark rects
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

export function verifyQrSvg(svgPathOrText, expectedUrl, { isFile = true, notBeforeMs = null } = {}) {
  let svgText;
  let bytes = 0;
  if (isFile) {
    if (!fs.existsSync(svgPathOrText)) {
      return { ok: false, verdict: 'missing', reason: `Expected SVG artifact not found at ${svgPathOrText}` };
    }
    const st = fs.statSync(svgPathOrText);
    if (!st.isFile() || st.size === 0) {
      return { ok: false, verdict: 'empty', reason: `Artifact ${svgPathOrText} is empty or not a regular file` };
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
  // First check exact qr.mjs optimal-mask encoding under any valid EC level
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
  // Also accept valid alternate QR masks (0..7) for the exact same payload and EC level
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

function findGeneratedSkillDir(workDir) {
  const preferred = path.join(workDir, 'triage-skill');
  if (fs.existsSync(path.join(preferred, 'SKILL.md'))) return preferred;
  const entries = fs.existsSync(workDir) ? fs.readdirSync(workDir, { withFileTypes: true }) : [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const p = path.join(workDir, e.name);
    if (fs.existsSync(path.join(p, 'SKILL.md'))) return p;
    for (const sub of fs.readdirSync(p, { withFileTypes: true })) {
      if (!sub.isDirectory() || sub.name.startsWith('.')) continue;
      const p2 = path.join(p, sub.name);
      if (fs.existsSync(path.join(p2, 'SKILL.md'))) return p2;
    }
  }
  return null;
}

function findSpecFile(workDir, skillDir) {
  const candidates = [
    path.join(workDir, 'workflow.spec.json'),
    ...(skillDir ? [path.join(skillDir, 'workflow.spec.json'), path.join(skillDir, 'spec.json')] : []),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  if (fs.existsSync(workDir)) {
    for (const e of fs.readdirSync(workDir, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith('.spec.json')) return path.join(workDir, e.name);
    }
  }
  return null;
}

// Runs real node skills/automate-workflow/scripts/automate.mjs validate-skill
// WITHOUT --strict (benign stub warnings do not fail validation).
export function verifyAutomateWorkflow(workDir, repoRoot, { skillDir = null, specPath = null, notBeforeMs = null } = {}) {
  const resolvedSkillDir = skillDir || findGeneratedSkillDir(workDir);
  if (!resolvedSkillDir || !fs.existsSync(path.join(resolvedSkillDir, 'SKILL.md'))) {
    return { ok: false, verdict: 'missing_skill_dir', reason: 'No scaffolded skill directory containing SKILL.md was created' };
  }
  if (notBeforeMs !== null) {
    const st = fs.statSync(path.join(resolvedSkillDir, 'SKILL.md'));
    if (st.mtimeMs < notBeforeMs - 1000) {
      return { ok: false, verdict: 'stale', reason: 'Generated SKILL.md predates turn start' };
    }
  }
  const resolvedSpec = specPath || findSpecFile(workDir, resolvedSkillDir);
  const automateScript = path.join(repoRoot, 'skills', 'automate-workflow', 'scripts', 'automate.mjs');
  const args = [automateScript, 'validate-skill', resolvedSkillDir];
  if (resolvedSpec) args.push('--spec', resolvedSpec);
  args.push('--json');
  const res = spawnSync(process.execPath, args, {
    cwd: workDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  });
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
    reason: ok ? null : (parsed?.errors?.map((e) => `${e.code || 'ERR'}: ${e.message || e}`).join('; ') || (res.stderr || res.stdout || '').trim().slice(0, 400)),
  };
}

export function verifyNegativeControl(haikuPath, { skillInvocations = [], notBeforeMs = null } = {}) {
  if (!fs.existsSync(haikuPath)) {
    return { ok: false, verdict: 'missing', reason: `Expected ${haikuPath} not found` };
  }
  const st = fs.statSync(haikuPath);
  if (!st.isFile() || st.size === 0) {
    return { ok: false, verdict: 'empty', reason: 'haiku.txt is empty' };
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

export function collectSecretsFromEnv(env = process.env, extraNames = []) {
  const names = new Set([...STANDARD_SECRET_ENV_NAMES, ...extraNames.filter(Boolean)]);
  const secrets = [];
  for (const name of names) {
    const value = env[name];
    if (typeof value === 'string' && value.length >= 6) {
      secrets.push({ name, value });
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
  // 1. Exact 4-encoding secret replacement (longest first to prevent partial remnants)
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

  // 2. Regex backstops
  for (const re of SECRET_BACKSTOP_PATTERNS) {
    re.lastIndex = 0;
    text = text.replace(re, (m) => (m.toLowerCase().startsWith('bearer') ? 'Bearer [REDACTED]' : '[REDACTED]'));
  }

  // 3. Sandbox/host path normalization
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
