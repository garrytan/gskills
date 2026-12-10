#!/usr/bin/env node
// Deterministic offline engineering spec-sheet parameter linter and SVG/PDF
// blueprint generator for skills/spec-sheet-pdf-generator.
// Zero third-party dependencies; runs on Node.js 20.11+ or Bun 1.4+.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const OPEN_NOFOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

export const SHEET_FORMATS = Object.freeze({
  A4: { width: 297, height: 210, margin: 10, leftMargin: 20, tbWidth: 170, tbHeight: 42 },
  A3: { width: 420, height: 297, margin: 10, leftMargin: 20, tbWidth: 180, tbHeight: 46 },
  A2: { width: 594, height: 420, margin: 10, leftMargin: 20, tbWidth: 180, tbHeight: 48 },
  A1: { width: 841, height: 594, margin: 20, leftMargin: 20, tbWidth: 180, tbHeight: 50 },
  'ANSI-A': { width: 279.4, height: 215.9, margin: 12.7, leftMargin: 12.7, tbWidth: 165, tbHeight: 42 },
  'ANSI-B': { width: 431.8, height: 279.4, margin: 12.7, leftMargin: 12.7, tbWidth: 175, tbHeight: 46 },
  'ANSI-C': { width: 558.8, height: 431.8, margin: 19.0, leftMargin: 19.0, tbWidth: 175, tbHeight: 48 },
  'ANSI-D': { width: 863.6, height: 558.8, margin: 19.0, leftMargin: 19.0, tbWidth: 175, tbHeight: 50 },
});

export const PREFERRED_SCALES = Object.freeze(new Set(['1:1', '1:2', '1:5', '1:10', '1:20', '2:1', '5:1', '10:1']));
export const VALID_PROJECTIONS = Object.freeze(new Set(['THIRD-ANGLE-ANSI', 'FIRST-ANGLE-ISO']));
export const VALID_UNITS = Object.freeze(new Set(['mm', 'in']));
export const VALID_TOLERANCE_CLASSES = Object.freeze(new Set(['f', 'm', 'c']));
const PLANAR_NON_SIZE_CONTROLS = new Set(['flatness', 'surface_profile', 'straightness_surface', 'perpendicularity_plane']);
const VALID_FEATURE_KINDS = new Set(['bore', 'slot', 'boss']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SYSTEM_ROOT_SYMLINKS = new Set(['/tmp', '/var', '/etc']);

const USAGE = [
  'Usage:',
  '  node spec-sheet.mjs init <out-spec.json> [--force] [--json]',
  '  node spec-sheet.mjs lint <spec.json> [--json]',
  '  node spec-sheet.mjs build <spec.json> --out <dir> [--force-draft] [--json]',
  '',
  'Options:',
  '  --out <dir>       Output directory for SVG, PDF, and lint JSON artifacts',
  '  --force           Allow init to overwrite an existing spec file',
  '  --force-draft     Allow building watermarked draft artifacts despite lint errors',
  '  --json            Emit structured JSON output',
  '  --help, -h        Show this usage text',
].join('\n');

function isAllowedOsSystemSymlink(cur) {
  if (SYSTEM_ROOT_SYMLINKS.has(cur)) {
    try {
      if (fs.realpathSync(cur) === '/private' + cur) return true;
    } catch {}
  }
  try {
    const tmpAbs = path.resolve(os.tmpdir());
    if (tmpAbs === cur || tmpAbs.startsWith(cur + path.sep)) {
      const tmpReal = fs.realpathSync(tmpAbs);
      const curReal = fs.realpathSync(cur);
      if (tmpReal === curReal || tmpReal.startsWith(curReal + path.sep)) return true;
    }
  } catch {}
  return false;
}

function hasSymlinkComponent(targetPath) {
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  const rel = path.relative(root, resolved);
  if (!rel) return null;
  let cur = root;
  for (const part of rel.split(path.sep)) {
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isSymbolicLink() && !isAllowedOsSystemSymlink(cur)) return cur;
  }
  return null;
}

function readRegularJsonFile(filePath) {
  const abs = path.resolve(filePath);
  const sym = hasSymlinkComponent(abs);
  if (sym) return { ok: false, code: 'SS_PATH_UNSAFE', error: 'Refusing symlinked path: ' + sym };
  let fd;
  try {
    fd = fs.openSync(abs, OPEN_NOFOLLOW);
  } catch (err) {
    return { ok: false, code: 'SS_IO_ERROR', error: 'Cannot open spec file: ' + abs + ' (' + (err?.code || 'error') + ')' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'SS_PATH_UNSAFE', error: 'Spec path is not a regular file: ' + abs };
    if (st.size > MAX_JSON_BYTES) return { ok: false, code: 'SS_SIZE_CAP', error: 'Spec file exceeds ' + MAX_JSON_BYTES + '-byte cap.' };
    const buf = Buffer.allocUnsafe(Math.min(65536, Math.max(1, MAX_JSON_BYTES + 1)));
    const chunks = [];
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > MAX_JSON_BYTES) return { ok: false, code: 'SS_SIZE_CAP', error: 'Spec file exceeded ' + MAX_JSON_BYTES + '-byte cap.' };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const text = Buffer.concat(chunks, total).toString('utf8');
    try {
      const data = JSON.parse(text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { ok: false, code: 'SS_INVALID_JSON', error: 'Component spec must be a JSON object.' };
      }
      return { ok: true, data };
    } catch (e) {
      return { ok: false, code: 'SS_INVALID_JSON', error: 'Invalid JSON in spec file: ' + e.message };
    }
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function writeAtomic(filePath, content) {
  const existing = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    throw new Error('Refusing symlinked output path: ' + filePath);
  }
  if (existing && !existing.isFile()) {
    throw new Error('Refusing non-regular output path: ' + filePath);
  }
  const existingMode = existing?.isFile() ? (existing.mode & 0o777) : null;
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, '.' + path.basename(filePath) + '.' + crypto.randomBytes(6).toString('hex') + '.tmp');
  try {
    // For existing targets stage at 0o600 and restore existing mode; for brand-new targets let openSync apply process umask.
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, existingMode !== null ? 0o600 : 0o644);
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
      if (existingMode !== null) fs.fchmodSync(fd, existingMode);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function writeStagedBundle(entries, lockPath) {
  // Serialize concurrent builds for the same output slug with an O_EXCL 0o600 lock,
  // stage each artifact to a unique 0o600 temp file with fsync, capture 0o600 rollback
  // backups for pre-existing targets, replace each file atomically (preserving mode),
  // and roll back on synchronous error. (Flat multi-file POSIX targets cannot commit
  // across SIGKILL in a single syscall; the lock prevents concurrent mixed revisions.)
  const staged = [];
  const token = crypto.randomBytes(6).toString('hex');
  let lockAcquired = false;
  if (lockPath) {
    const lockLst = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (lockLst?.isSymbolicLink()) {
      throw new Error('Refusing symlinked publish lock path: ' + lockPath);
    }
    try {
      const lfd = fs.openSync(lockPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      try {
        fs.writeFileSync(lfd, JSON.stringify({ pid: process.pid, token, started_at: new Date().toISOString() }) + '\n');
        fs.fsyncSync(lfd);
      } finally {
        fs.closeSync(lfd);
      }
      lockAcquired = true;
    } catch (err) {
      if (err?.code === 'EEXIST') {
        throw new Error('Concurrent build lock already held at ' + lockPath + ' (wait for the active build to finish or remove the stale lock).');
      }
      throw err;
    }
  }
  try {
    for (const { filePath, content } of entries) {
      const existing = fs.lstatSync(filePath, { throwIfNoEntry: false });
      if (existing?.isSymbolicLink()) {
        throw new Error('Refusing symlinked output path: ' + filePath);
      }
      if (existing && !existing.isFile()) {
        throw new Error('Refusing non-regular output path: ' + filePath);
      }
      const existingMode = existing?.isFile() ? (existing.mode & 0o777) : null;
      const dir = path.dirname(filePath);
      const tmp = path.join(dir, '.' + path.basename(filePath) + '.' + token + '.tmp');
      // Stage existing targets at 0o600 and restore their mode on commit; let new targets inherit process umask via openSync(0o644).
      const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, existingMode !== null ? 0o600 : 0o644);
      try {
        fs.writeFileSync(fd, content);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const item = { tmp, backup: null, filePath, existingMode, renamed: false };
      staged.push(item);
      if (existing?.isFile()) {
        const backup = path.join(dir, '.' + path.basename(filePath) + '.' + token + '.bak');
        const bfd = fs.openSync(backup, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
        try {
          fs.writeFileSync(bfd, fs.readFileSync(filePath));
          fs.fsyncSync(bfd);
        } finally {
          fs.closeSync(bfd);
        }
        item.backup = backup;
      }
    }
    for (const item of staged) {
      if (item.existingMode !== null) fs.chmodSync(item.tmp, item.existingMode);
      fs.renameSync(item.tmp, item.filePath);
      item.renamed = true;
    }
    for (const item of staged) {
      if (item.backup) {
        try { fs.unlinkSync(item.backup); } catch {}
      }
    }
  } catch (err) {
    for (const item of staged) {
      if (item.renamed) {
        if (item.backup) {
          if (item.existingMode !== null) {
            try { fs.chmodSync(item.backup, item.existingMode); } catch {}
          }
          try { fs.renameSync(item.backup, item.filePath); } catch {}
        } else {
          try { fs.unlinkSync(item.filePath); } catch {}
        }
      } else {
        try { fs.unlinkSync(item.tmp); } catch {}
        if (item.backup) {
          try { fs.unlinkSync(item.backup); } catch {}
        }
      }
    }
    throw err;
  } finally {
    if (lockAcquired) {
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
}

export function parseScaleRatio(scaleStr) {
  if (typeof scaleStr !== 'string') return null;
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(scaleStr.trim());
  if (!m) return null;
  const num = Number(m[1]);
  const den = Number(m[2]);
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return null;
  return num / den;
}

export function generalLinearToleranceMm(nominalMm, tolClass = 'm') {
  const table = {
    f: [0.05, 0.05, 0.10, 0.15, 0.20],
    m: [0.10, 0.10, 0.15, 0.20, 0.30],
    c: [0.20, 0.30, 0.50, 0.80, 1.20],
  }[tolClass] ?? [0.10, 0.10, 0.15, 0.20, 0.30];
  if (nominalMm <= 6) return table[0];
  if (nominalMm <= 30) return table[1];
  if (nominalMm <= 120) return table[2];
  if (nominalMm <= 400) return table[3];
  return table[4];
}

export function sampleSpec() {
  return {
    schema_version: 1,
    part: {
      part_number: 'PN-4020-A',
      revision: 'REV-A',
      title: 'ACTUATOR MOUNTING BRACKET',
      material: '6061-T6 ALUMINUM',
      finish: 'CLEAR ANODIZE TYPE II',
      author: 'Example Engineering',
      checker: 'QA Drafting Desk',
      date: '2026-12-08',
      sheet_index: 1,
      sheet_count: 1,
    },
    sheet: {
      size: 'A3',
      units: 'mm',
      scale: '1:1',
      projection: 'THIRD-ANGLE-ANSI',
      tolerance_class: 'm',
      font_height_mm: 3.0,
    },
    envelope: {
      width: 120,
      height: 60,
      depth: 40,
    },
    datums: [
      { label: 'A', feature: 'Bottom mounting face', view: 'front' },
      { label: 'B', feature: 'Primary bearing bore axis', feature_id: 'F1', view: 'front' },
      { label: 'C', feature: 'Left locating edge', view: 'front' },
    ],
    features: [
      {
        id: 'F1',
        kind: 'bore',
        label: 'MAIN BEARING BORE',
        x: 42,
        y: 30,
        diameter: 24,
        tol_plus: 0.02,
        tol_minus: 0.0,
        critical: true,
        ra_um: 0.8,
      },
      {
        id: 'F2',
        kind: 'bore',
        label: 'MOUNTING HOLE LEFT',
        x: 16,
        y: 16,
        diameter: 8.5,
        tol_plus: 0.1,
        tol_minus: 0.1,
        critical: false,
      },
      {
        id: 'F3',
        kind: 'bore',
        label: 'MOUNTING HOLE RIGHT',
        x: 104,
        y: 16,
        diameter: 8.5,
        tol_plus: 0.1,
        tol_minus: 0.1,
        critical: false,
      },
      {
        id: 'F4',
        kind: 'slot',
        label: 'ALIGNMENT SLOT',
        x: 84,
        y: 38,
        width: 18,
        height: 8,
        tol_plus: 0.05,
        tol_minus: 0.05,
        critical: true,
        ra_um: 1.6,
      },
    ],
    fcf: [
      {
        id: 'G1',
        control: 'flatness',
        symbol: 'FLAT',
        tolerance: 0.05,
        modifier: null,
        datums: [],
        applies_to: 'Datum A mounting face',
        feature_kind: 'planar',
      },
      {
        id: 'G2',
        control: 'position',
        symbol: 'POS',
        tolerance: 0.15,
        diameter_zone: true,
        modifier: 'M',
        datums: ['A', 'B', 'C'],
        applies_to: 'F2, F3 mounting holes',
        feature_kind: 'size',
      },
      {
        id: 'G3',
        control: 'perpendicularity',
        symbol: 'PERP',
        tolerance: 0.05,
        diameter_zone: true,
        modifier: 'M',
        datums: ['A'],
        applies_to: 'F1 bearing bore',
        feature_kind: 'size',
      },
    ],
    dimensions: [
      { id: 'D1', axis: 'x', view: 'front', nominal: 120, tol_plus: 0.15, tol_minus: 0.15, span: 'overall', reference: false, label_offset_mm: 12 },
      { id: 'D2', axis: 'x', view: 'front', nominal: 42, tol_plus: 0.1, tol_minus: 0.1, span: 'segment', reference: false, label_offset_mm: 20 },
      { id: 'D3', axis: 'x', view: 'front', nominal: 78, span: 'segment', reference: true, label_offset_mm: 20 },
      { id: 'D4', axis: 'y', view: 'front', nominal: 60, tol_plus: 0.15, tol_minus: 0.15, span: 'overall', reference: false, label_offset_mm: 12 },
      { id: 'D5', axis: 'z', view: 'top', nominal: 40, tol_plus: 0.15, tol_minus: 0.15, span: 'overall', reference: false, label_offset_mm: 12 },
    ],
    notes: [
      'BREAK ALL SHARP EDGES 0.5 MM MAX UNLESS OTHERWISE SPECIFIED.',
      'REMOVE ALL BURRS AND MACHINING CHIPS PRIOR TO ANODIZING.',
    ],
  };
}

function rectsOverlap(a, b, pad = 0) {
  return !(
    a.x + a.w + pad <= b.x ||
    b.x + b.w + pad <= a.x ||
    a.y + a.h + pad <= b.y ||
    b.y + b.h + pad <= a.y
  );
}

export function computeLayout(spec) {
  const fmt = SHEET_FORMATS[spec?.sheet?.size] ?? SHEET_FORMATS.A3;
  const ratio = parseScaleRatio(spec?.sheet?.scale) ?? 1;
  const unitFactor = spec?.sheet?.units === 'in' ? 25.4 : 1;
  const drawW = (Number(spec?.envelope?.width) || 0) * unitFactor * ratio;
  const drawH = (Number(spec?.envelope?.height) || 0) * unitFactor * ratio;
  const drawD = (Number(spec?.envelope?.depth) || 0) * unitFactor * ratio;

  const drawable = {
    x: fmt.leftMargin,
    y: fmt.margin,
    w: fmt.width - fmt.leftMargin - fmt.margin,
    h: fmt.height - 2 * fmt.margin,
  };
  const titleBlock = {
    x: drawable.x + drawable.w - fmt.tbWidth,
    y: drawable.y + drawable.h - fmt.tbHeight,
    w: fmt.tbWidth,
    h: fmt.tbHeight,
  };

  const viewGap = 32;
  const padLeft = 28;
  const padTop = 26;
  const isFirstAngle = spec?.sheet?.projection === 'FIRST-ANGLE-ISO';

  let front;
  let top;
  let side;

  if (!isFirstAngle) {
    // THIRD-ANGLE-ANSI: Top sits ABOVE Front; Right-Side sits TO THE RIGHT of Front.
    top = { x: drawable.x + padLeft, y: drawable.y + padTop, w: drawW, h: drawD };
    front = { x: drawable.x + padLeft, y: top.y + top.h + viewGap, w: drawW, h: drawH };
    side = { x: front.x + front.w + viewGap, y: front.y, w: drawD, h: drawH };
  } else {
    // FIRST-ANGLE-ISO: Right-Side sits TO THE LEFT of Front; Top sits BELOW Front.
    side = { x: drawable.x + padLeft, y: drawable.y + padTop, w: drawD, h: drawH };
    front = { x: side.x + side.w + viewGap, y: drawable.y + padTop, w: drawW, h: drawH };
    top = { x: front.x, y: front.y + front.h + viewGap, w: drawW, h: drawD };
  }

  return {
    format: fmt,
    scaleRatio: ratio,
    unitFactor,
    drawable,
    titleBlock,
    views: { front, top, side },
    projection: spec?.sheet?.projection ?? 'THIRD-ANGLE-ANSI',
  };
}

export function lintSpec(spec) {
  const errors = [];
  const warnings = [];
  const err = (code, field, message, fix) => errors.push({ code, severity: 'error', field, message, fix });
  const warn = (code, field, message, fix) => warnings.push({ code, severity: 'warning', field, message, fix });

  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    err('SS_SCHEMA', '$', 'Component spec must be a JSON object.', 'Run spec-sheet.mjs init <file> to create a valid spec.');
    return { ok: false, errors, warnings, layout: null };
  }
  if (spec.schema_version !== 1) {
    err('SS_SCHEMA_VERSION', '$.schema_version', 'schema_version must be 1.', 'Set schema_version: 1.');
  }

  // 1. Title-block completeness (§1)
  const p = spec.part ?? {};
  const requiredPartFields = ['part_number', 'revision', 'title', 'material', 'finish', 'author', 'checker', 'date'];
  for (const f of requiredPartFields) {
    if (typeof p[f] !== 'string' || !p[f].trim()) {
      err('SS_TITLE_BLOCK', '$.part.' + f, 'Mandatory title-block field "' + f + '" is missing or empty.', 'Populate part.' + f + ' per open-drafting-standard §1.');
    }
  }
  if (typeof p.date === 'string' && p.date.trim() && !ISO_DATE_RE.test(p.date.trim())) {
    err('SS_TITLE_BLOCK', '$.part.date', 'Title-block date must use ISO-8601 YYYY-MM-DD format.', 'Set part.date to YYYY-MM-DD.');
  }
  if (!Number.isInteger(p.sheet_index) || !Number.isInteger(p.sheet_count) || p.sheet_index < 1 || p.sheet_count < p.sheet_index) {
    err('SS_TITLE_BLOCK', '$.part.sheet_index', 'Invalid sheet pagination (sheet_index / sheet_count).', 'Set integers 1 <= sheet_index <= sheet_count.');
  }

  // 2. Sheet, scale, units, projection (§1, §2, §3)
  const s = spec.sheet ?? {};
  if (!SHEET_FORMATS[s.size]) {
    err('SS_SHEET_SIZE', '$.sheet.size', 'Unsupported sheet size "' + String(s.size) + '".', 'Use one of: ' + Object.keys(SHEET_FORMATS).join(', ') + '.');
  }
  if (!VALID_UNITS.has(s.units)) {
    err('SS_UNITS', '$.sheet.units', 'Primary units must be "mm" or "in".', 'Set sheet.units to "mm" or "in".');
  }
  if (typeof s.scale !== 'string' || !s.scale.trim()) {
    err('SS_SCALE', '$.sheet.scale', 'Sheet scale is required.', 'Set sheet.scale to a preferred ratio such as "1:1" or "1:2".');
  } else if (/^nts$/i.test(s.scale.trim())) {
    err('SS_SCALE_NTS', '$.sheet.scale', 'Scale "NTS" (Not To Scale) is forbidden on machined drawings.', 'Set a numeric scale ratio (e.g. "1:1", "1:2").');
  } else if (!parseScaleRatio(s.scale)) {
    err('SS_SCALE', '$.sheet.scale', 'Invalid scale ratio "' + s.scale + '".', 'Use numeric ratio syntax like "1:1", "1:2", or "2:1".');
  } else if (!PREFERRED_SCALES.has(s.scale.trim()) && (!s.scale_justification || typeof s.scale_justification !== 'string' || !s.scale_justification.trim())) {
    err('SS_SCALE_NONPREFERRED', '$.sheet.scale', 'Non-preferred scale "' + s.scale + '" requires scale_justification.', 'Use a preferred scale (' + [...PREFERRED_SCALES].join(', ') + ') or add sheet.scale_justification.');
  }
  if (!VALID_PROJECTIONS.has(s.projection)) {
    err('SS_PROJECTION', '$.sheet.projection', 'Projection must be "THIRD-ANGLE-ANSI" or "FIRST-ANGLE-ISO".', 'Set sheet.projection per open-drafting-standard §2.');
  }
  if (!VALID_TOLERANCE_CLASSES.has(s.tolerance_class)) {
    err('SS_TOLERANCE_CLASS', '$.sheet.tolerance_class', 'General tolerance class must be "f", "m", or "c".', 'Set sheet.tolerance_class per open-drafting-standard §5.');
  }
  const fontH = Number(s.font_height_mm ?? 3.0);
  if (!Number.isFinite(fontH) || fontH < 2.5) {
    err('SS_FONT_HEIGHT', '$.sheet.font_height_mm', 'Text height (' + fontH + ' mm) is below the 2.5 mm legibility floor.', 'Set sheet.font_height_mm >= 2.5 per open-drafting-standard §1.');
  }

  // 3. Envelope geometry
  const env = spec.envelope ?? {};
  for (const dim of ['width', 'height', 'depth']) {
    if (typeof env[dim] !== 'number' || !Number.isFinite(env[dim]) || env[dim] <= 0) {
      err('SS_ENVELOPE', '$.envelope.' + dim, 'Envelope ' + dim + ' must be a positive finite number.', 'Set envelope.' + dim + ' > 0.');
    }
  }

  // 4. Datums & GD&T Feature Control Frames (§4)
  const VALID_VIEWS = new Set(['front', 'top', 'side', 'right']);
  const featureById = new Map(
    (Array.isArray(spec.features) ? spec.features : [])
      .filter((feat) => feat && typeof feat.id === 'string' && feat.id.trim())
      .map((feat) => [feat.id.trim(), feat]),
  );
  const declaredDatums = new Set();
  if (spec.datums !== undefined && !Array.isArray(spec.datums)) {
    err('SS_DATUM_INVALID', '$.datums', 'datums must be an array.', 'Provide datums as an array of datum objects.');
  }
  if (Array.isArray(spec.datums)) {
    for (let i = 0; i < spec.datums.length; i++) {
      const d = spec.datums[i];
      if (!d || typeof d.label !== 'string' || !/^[A-Z]$/.test(d.label.trim())) {
        err('SS_DATUM_INVALID', '$.datums[' + i + ']', 'Datum label must be a single uppercase letter (A-Z).', 'Use uppercase letters such as A, B, C.');
      } else {
        declaredDatums.add(d.label.trim());
        if (d.view !== undefined && (typeof d.view !== 'string' || !VALID_VIEWS.has(d.view.trim().toLowerCase()))) {
          err('SS_DATUM_PLACEMENT', '$.datums[' + i + '].view', 'Datum "' + d.label.trim() + '" specifies unsupported view "' + String(d.view) + '".', 'Use view "front", "top", "side", or "right" so the datum can be rendered.');
        }
        if (d.feature_id !== undefined && (typeof d.feature_id !== 'string' || !featureById.has(d.feature_id.trim()))) {
          err('SS_DATUM_PLACEMENT', '$.datums[' + i + '].feature_id', 'Datum "' + d.label.trim() + '" references unknown feature_id "' + String(d.feature_id) + '".', 'Reference an existing feature id in features[] or omit feature_id.');
        } else {
          const featMatch = resolveDatumFeature(d, Array.isArray(spec.features) ? spec.features : []);
          if (featMatch.ambiguous) {
            err(
              'SS_DATUM_PLACEMENT',
              '$.datums[' + i + '].feature',
              'Datum "' + d.label.trim() + '" ("' + String(d.feature || '') + '") ambiguously matches multiple features (' + featMatch.candidates.map((c) => c.id || c.kind).join(', ') + ').',
              'Set datums[' + i + '].feature_id explicitly to target the intended feature.',
            );
          } else if (featMatch.missing) {
            err(
              'SS_DATUM_PLACEMENT',
              '$.datums[' + i + '].feature',
              'Datum "' + d.label.trim() + '" ("' + String(d.feature || '') + '") references a bore/hole/slot feature, but no matching feature exists in features[].',
              'Add the referenced feature to features[] or set feature_id explicitly.',
            );
          }
        }
      }
    }
  }
  if (spec.fcf !== undefined && !Array.isArray(spec.fcf)) {
    err('SS_FCF_INVALID', '$.fcf', 'fcf must be an array.', 'Provide fcf as an array of feature control frame objects.');
  }
  if (Array.isArray(spec.fcf)) {
    for (let i = 0; i < spec.fcf.length; i++) {
      const f = spec.fcf[i];
      const fPath = '$.fcf[' + i + ']';
      if (!f || typeof f !== 'object' || Array.isArray(f)) {
        err('SS_FCF_INVALID', fPath, 'Feature control frame entry must be an object.', 'Provide { control, tolerance, datums, applies_to }.');
        continue;
      }
      if (typeof f.tolerance !== 'number' || !Number.isFinite(f.tolerance) || f.tolerance <= 0) {
        err('SS_FCF_INVALID', fPath + '.tolerance', 'FCF tolerance zone must be a positive number.', 'Set a positive tolerance value.');
      }
      const mod = f.modifier ? String(f.modifier).trim().toUpperCase() : null;
      const isPlanar = PLANAR_NON_SIZE_CONTROLS.has(f.control) || f.feature_kind === 'planar';
      if ((mod === 'M' || mod === 'L') && isPlanar) {
        err('SS_MODIFIER_INVALID', fPath + '.modifier', 'Material modifier "' + mod + '" cannot be applied to planar/non-size control "' + String(f.control) + '".', 'Remove modifier M/L on planar controls per open-drafting-standard §4.');
      }
      if (f.datums !== undefined && !Array.isArray(f.datums)) {
        err('SS_FCF_INVALID', fPath + '.datums', 'Feature control frame datums must be an array of datum labels.', 'Provide datums as an array such as ["A", "B"].');
      }
      const refs = Array.isArray(f.datums) ? f.datums : [];
      for (const r of refs) {
        if (typeof r !== 'string' || !declaredDatums.has(r)) {
          err('SS_DATUM_MISSING', fPath + '.datums', 'Feature control frame references undeclared datum "' + String(r) + '".', 'Declare datum "' + String(r) + '" in datums[] per open-drafting-standard §4.');
        }
      }
      if (refs.length >= 2 && (refs.includes('B') || refs.includes('C')) && refs[0] !== 'A' && declaredDatums.has('A')) {
        err('SS_DATUM_ORDER', fPath + '.datums', 'Multi-datum frame [' + refs.join(', ') + '] must reference primary datum A first.', 'Order datums [A, B, C] per 3-2-1 hierarchy in open-drafting-standard §4.');
      }
    }
  }

  // 5. Features geometry, bounds, critical tolerances & surface roughness (§5)
  const validateOptionalTolPair = (obj, pathPrefix, code, label) => {
    if (obj.tol_plus === undefined && obj.tol_minus === undefined) return;
    const tpOk = typeof obj.tol_plus === 'number' && Number.isFinite(obj.tol_plus) && obj.tol_plus >= 0;
    const tmOk = typeof obj.tol_minus === 'number' && Number.isFinite(obj.tol_minus) && obj.tol_minus >= 0;
    if (!tpOk || !tmOk || (obj.tol_plus === 0 && obj.tol_minus === 0)) {
      err(
        code,
        pathPrefix,
        label + ' explicit tolerance requires finite non-negative tol_plus and tol_minus (not both zero).',
        'Provide both tol_plus >= 0 and tol_minus >= 0 with at least one positive value, or omit both to inherit general tolerance.',
      );
    }
  };
  const envW = Number(env.width);
  const envH = Number(env.height);
  if (spec.features !== undefined && !Array.isArray(spec.features)) {
    err('SS_FEATURE_INVALID', '$.features', 'features must be an array.', 'Provide features as an array of feature objects.');
  }
  if (Array.isArray(spec.features)) {
    for (let i = 0; i < spec.features.length; i++) {
      const feat = spec.features[i];
      const fp = '$.features[' + i + ']';
      if (!feat || typeof feat !== 'object' || Array.isArray(feat)) {
        err('SS_FEATURE_INVALID', fp, 'Feature entry must be a plain object.', 'Provide { id, kind, x, y, ... } for every feature.');
        continue;
      }
      const kind = typeof feat.kind === 'string' ? feat.kind : '';
      if (!VALID_FEATURE_KINDS.has(kind)) {
        err('SS_FEATURE_INVALID', fp + '.kind', 'Feature "' + String(feat.id || i) + '" specifies unsupported kind "' + String(feat.kind) + '".', 'Use kind "bore", "slot", or "boss".');
      }
      const fxVal = feat.x;
      const fyVal = feat.y;
      if (typeof fxVal !== 'number' || !Number.isFinite(fxVal) || typeof fyVal !== 'number' || !Number.isFinite(fyVal)) {
        err('SS_FEATURE_INVALID', fp, 'Feature "' + String(feat.id || i) + '" requires finite numeric x and y coordinates.', 'Provide numeric x and y inside the part envelope.');
      } else if (Number.isFinite(envW) && envW > 0 && Number.isFinite(envH) && envH > 0) {
        let halfW = 0;
        let halfH = 0;
        if (kind === 'bore' || kind === 'boss') {
          if (typeof feat.diameter !== 'number' || !Number.isFinite(feat.diameter) || feat.diameter <= 0) {
            err('SS_FEATURE_INVALID', fp + '.diameter', 'Feature "' + String(feat.id || i) + '" (' + kind + ') requires positive finite diameter.', 'Set diameter > 0.');
          } else {
            halfW = feat.diameter / 2;
            halfH = feat.diameter / 2;
          }
        } else if (kind === 'slot') {
          if (typeof feat.width !== 'number' || !Number.isFinite(feat.width) || feat.width <= 0 || typeof feat.height !== 'number' || !Number.isFinite(feat.height) || feat.height <= 0) {
            err('SS_FEATURE_INVALID', fp, 'Slot feature "' + String(feat.id || i) + '" requires positive finite width and height.', 'Set width > 0 and height > 0.');
          } else {
            halfW = feat.width / 2;
            halfH = feat.height / 2;
          }
        }
        if (fxVal - halfW < -1e-6 || fxVal + halfW > envW + 1e-6 || fyVal - halfH < -1e-6 || fyVal + halfH > envH + 1e-6) {
          err('SS_FEATURE_BOUNDS', fp, 'Feature "' + String(feat.id || i) + '" extends outside the part envelope (' + envW + ' x ' + envH + ').', 'Keep feature center and geometry within [0..envelope.width] x [0..envelope.height].');
        }
      }
      if (feat.critical) {
        if (typeof feat.tol_plus !== 'number' || typeof feat.tol_minus !== 'number' || !Number.isFinite(feat.tol_plus) || !Number.isFinite(feat.tol_minus) || feat.tol_plus < 0 || feat.tol_minus < 0 || (feat.tol_plus === 0 && feat.tol_minus === 0)) {
          err('SS_CRITICAL_TOLERANCE', fp, 'Critical feature "' + String(feat.id || i) + '" requires explicit feature tolerance.', 'Provide explicit tol_plus / tol_minus on critical features.');
        }
        if (typeof feat.ra_um !== 'number' || !Number.isFinite(feat.ra_um) || feat.ra_um <= 0) {
          err('SS_CRITICAL_FINISH', fp + '.ra_um', 'Critical feature "' + String(feat.id || i) + '" requires an explicit surface finish (ra_um).', 'Specify ra_um (e.g. 0.8 or 1.6) per open-drafting-standard §5.');
        }
      } else {
        validateOptionalTolPair(feat, fp, 'SS_FEATURE_INVALID', 'Feature "' + String(feat.id || i) + '"');
        if (feat.ra_um !== undefined && (typeof feat.ra_um !== 'number' || !Number.isFinite(feat.ra_um) || feat.ra_um <= 0)) {
          err('SS_FEATURE_INVALID', fp + '.ra_um', 'Feature "' + String(feat.id || i) + '" ra_um must be a positive finite number.', 'Set ra_um > 0 or omit it.');
        }
      }
    }
  }

  // 6. Dimensions & closed-chain over-constraining detection (§5, §6)
  if (spec.dimensions !== undefined && !Array.isArray(spec.dimensions)) {
    err('SS_DIM_INVALID', '$.dimensions', 'dimensions must be an array.', 'Provide dimensions as an array of dimension objects.');
  }
  if (Array.isArray(spec.dimensions)) {
    const groups = new Map();
    for (let i = 0; i < spec.dimensions.length; i++) {
      const d = spec.dimensions[i];
      const dp = '$.dimensions[' + i + ']';
      if (!d || typeof d !== 'object' || Array.isArray(d) || typeof d.nominal !== 'number' || !Number.isFinite(d.nominal) || d.nominal <= 0) {
        err('SS_DIM_INVALID', dp, 'Dimension nominal must be a positive number.', 'Set nominal > 0.');
        continue;
      }
      validateOptionalTolPair(d, dp, 'SS_DIM_INVALID', 'Dimension "' + String(d.id || i) + '"');
      if (d.view !== undefined && (typeof d.view !== 'string' || !VALID_VIEWS.has(d.view.trim().toLowerCase()))) {
        err('SS_DIM_INVALID', dp + '.view', 'Dimension "' + String(d.id || i) + '" specifies unsupported view "' + String(d.view) + '".', 'Use view "front", "top", "side", or "right".');
      }
      if (d.axis !== undefined && (typeof d.axis !== 'string' || !['x', 'y', 'z'].includes(d.axis.trim().toLowerCase()))) {
        err('SS_DIM_INVALID', dp + '.axis', 'Dimension "' + String(d.id || i) + '" specifies unsupported axis "' + String(d.axis) + '".', 'Use axis "x", "y", or "z".');
      } else {
        const vn = normalizeViewName(d.view);
        const ax = String(d.axis || 'x').trim().toLowerCase();
        const allowedAxes = { front: ['x', 'y'], top: ['x', 'z'], side: ['y', 'z'] }[vn];
        if (allowedAxes && !allowedAxes.includes(ax)) {
          err('SS_DIM_INVALID', dp + '.axis', 'Dimension "' + String(d.id || i) + '" axis "' + ax + '" is not projected on "' + vn + '" view (allowed: ' + allowedAxes.join(', ') + ').', 'Place axis "' + ax + '" on a view that projects it (front: x/y, top: x/z, side: y/z).');
        }
      }
      if (d.label_offset_mm !== undefined && Number(d.label_offset_mm) < 10) {
        warn('SS_DIM_SPACING', dp + '.label_offset_mm', 'Dimension offset (' + d.label_offset_mm + ' mm) is below the 10 mm minimum outline clearance.', 'Increase label_offset_mm to >= 10 mm per open-drafting-standard §6.');
      }
      const key = normalizeViewName(d.view) + ':' + String(d.axis || 'x').trim().toLowerCase();
      if (!groups.has(key)) groups.set(key, { overall: [], segments: [] });
      if (d.span === 'overall' && !d.reference) groups.get(key).overall.push(d);
      if (d.span === 'segment' && !d.reference) groups.get(key).segments.push(d);
    }
    const allSegmentsByKey = new Map();
    const axisEnvelope = (ax) => (ax === 'x' ? Number(env.width) : ax === 'y' ? Number(env.height) : ax === 'z' ? Number(env.depth) : NaN);
    for (let i = 0; i < spec.dimensions.length; i++) {
      const d = spec.dimensions[i];
      if (!d || typeof d.nominal !== 'number' || !Number.isFinite(d.nominal) || d.nominal <= 0) continue;
      const vn = normalizeViewName(d.view);
      const ax = String(d.axis || 'x').trim().toLowerCase();
      const envSpan = axisEnvelope(ax);
      if (!Number.isFinite(envSpan) || envSpan <= 0) continue;
      if (d.span === 'overall') {
        if (Math.abs(d.nominal - envSpan) > 1e-6) {
          err(
            'SS_DIM_SPAN_MISMATCH',
            '$.dimensions[' + i + '].nominal',
            'Overall dimension "' + String(d.id || i) + '" nominal (' + d.nominal + ') disagrees with envelope ' + ax + ' span (' + envSpan + ').',
            'Match overall dimension nominal to envelope.' + (ax === 'x' ? 'width' : ax === 'y' ? 'height' : 'depth') + ' or mark span as "segment".',
          );
        }
      } else {
        const k = vn + ':' + ax;
        const list = allSegmentsByKey.get(k) ?? [];
        list.push(d);
        allSegmentsByKey.set(k, list);
      }
    }
    for (const [key, segs] of allSegmentsByKey) {
      const ax = key.split(':')[1];
      const envSpan = axisEnvelope(ax);
      if (!Number.isFinite(envSpan) || envSpan <= 0) continue;
      const totalSeg = segs.reduce((acc, item) => acc + item.nominal, 0);
      if (totalSeg > envSpan + 1e-6) {
        err(
          'SS_DIM_SPAN_OVERFLOW',
          '$.dimensions',
          'Cumulative segment dimensions on ' + key + ' sum to ' + totalSeg + ', exceeding envelope span ' + envSpan + '.',
          'Ensure segment dimensions on ' + key + ' sum to <= ' + envSpan + ' so drawn geometry matches printed nominals.',
        );
      }
    }
    for (const [key, g] of groups) {
      if (g.overall.length > 0 && g.segments.length >= 2) {
        const segSum = g.segments.reduce((acc, item) => acc + item.nominal, 0);
        for (const ov of g.overall) {
          if (Math.abs(segSum - ov.nominal) <= 1e-6) {
            err(
              'SS_CHAIN_OVERCONSTRAINED',
              '$.dimensions',
              'Closed dimension chain on ' + key + ' over-constrains overall nominal ' + ov.nominal + ' (segments sum to ' + segSum + ' without marking one reference: true).',
              'Mark one non-critical segment with "reference": true (REF) or omit it per open-drafting-standard §5.',
            );
          }
        }
      }
    }
  }

  // 7. Layout clearance & title-block collision audit (§1, §6)
  const layout = computeLayout(spec);
  if (SHEET_FORMATS[s.size] && parseScaleRatio(s.scale) && env.width > 0 && env.height > 0 && env.depth > 0) {
    const { drawable, titleBlock, views } = layout;
    for (const [vName, rect] of Object.entries(views)) {
      if (
        rect.x < drawable.x + 8 ||
        rect.y < drawable.y + 8 ||
        rect.x + rect.w > drawable.x + drawable.w - 8 ||
        rect.y + rect.h > drawable.y + drawable.h - 8
      ) {
        err(
          'SS_LAYOUT_BOUNDS',
          '$.sheet',
          'Orthographic ' + vName + ' view overflows drawable sheet border at scale ' + s.scale + ' on ' + s.size + '.',
          'Reduce sheet.scale (e.g. 1:2) or increase sheet.size (e.g. A3/A2).',
        );
      }
      if (rectsOverlap(rect, titleBlock, 6)) {
        err(
          'SS_LAYOUT_COLLISION',
          '$.sheet',
          'Orthographic ' + vName + ' view collides with the lower-right title block.',
          'Reduce sheet.scale or pick a larger sheet format so all views stay clear of the title block.',
        );
      }
    }
    const pairs = [['front', 'top'], ['front', 'side'], ['top', 'side']];
    for (const [a, b] of pairs) {
      if (rectsOverlap(views[a], views[b], 12)) {
        err('SS_LAYOUT_COLLISION', '$.sheet', 'Orthographic views ' + a + ' and ' + b + ' overlap or lack dimension clearance.', 'Adjust sheet.scale or sheet.size.');
      }
    }
  }

  // 8. PDF text-encoding representability audit (reject silent '?' data loss)
  const checkPdfText = (val, fieldPath) => {
    if (typeof val !== 'string' || !val) return;
    const bad = findUnsupportedPdfChars(val);
    if (bad.length > 0) {
      const codes = bad.map((ch) => 'U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')).join(', ');
      err(
        'SS_UNSUPPORTED_TEXT',
        fieldPath,
        'Field contains character(s) not representable in built-in Helvetica PDF encoding: ' + codes + '.',
        'Use ASCII or supported engineering symbols (Ø, ±, °, µ, −, ×, ≤, ≥, GD&T glyphs) so PDF output never drops characters.',
      );
    }
  };
  for (const field of ['part_number', 'revision', 'title', 'material', 'finish', 'author', 'checker', 'date']) {
    checkPdfText(p[field], '$.part.' + field);
  }
  if (Array.isArray(spec.datums)) {
    for (let i = 0; i < spec.datums.length; i++) {
      if (spec.datums[i] && typeof spec.datums[i] === 'object') {
        checkPdfText(spec.datums[i].feature, '$.datums[' + i + '].feature');
      }
    }
  }
  if (Array.isArray(spec.fcf)) {
    for (let i = 0; i < spec.fcf.length; i++) {
      const f = spec.fcf[i];
      if (!f || typeof f !== 'object') continue;
      checkPdfText(f.symbol, '$.fcf[' + i + '].symbol');
      checkPdfText(f.control, '$.fcf[' + i + '].control');
      checkPdfText(f.applies_to, '$.fcf[' + i + '].applies_to');
    }
  }
  if (Array.isArray(spec.features)) {
    for (let i = 0; i < spec.features.length; i++) {
      const ft = spec.features[i];
      if (!ft || typeof ft !== 'object') continue;
      checkPdfText(ft.id, '$.features[' + i + '].id');
      checkPdfText(ft.label, '$.features[' + i + '].label');
    }
  }
  if (Array.isArray(spec.dimensions)) {
    for (let i = 0; i < spec.dimensions.length; i++) {
      const d = spec.dimensions[i];
      if (!d || typeof d !== 'object') continue;
      checkPdfText(d.id, '$.dimensions[' + i + '].id');
    }
  }
  if (spec.notes !== undefined && !Array.isArray(spec.notes)) {
    err('SS_NOTES_INVALID', '$.notes', 'notes must be an array of strings.', 'Provide notes as an array of note strings.');
  } else if (Array.isArray(spec.notes)) {
    for (let i = 0; i < spec.notes.length; i++) {
      checkPdfText(spec.notes[i], '$.notes[' + i + ']');
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    layout,
  };
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDecimalPlain(n) {
  if (!Number.isFinite(n)) return '0';
  if (Object.is(n, -0) || n === 0) return '0';
  if (Number.isInteger(n)) return String(n);
  const clean = Number(n.toPrecision(12));
  const raw = String(clean);
  if (!/[eE]/.test(raw)) return raw;
  const fixed = clean.toFixed(12).replace(/\.?0+$/, '');
  return fixed === '-0' ? '0' : fixed;
}

function formatMetric(val, units) {
  const n = Number(val);
  const s = formatDecimalPlain(n);
  if (units === 'in' && n > 0 && n < 1 && s.startsWith('0.')) return s.slice(1);
  return s;
}

function formatTolValue(val, units, minDecimals = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '0';
  let s = formatDecimalPlain(n);
  if (minDecimals > 0) {
    const dot = s.indexOf('.');
    const existingDec = dot < 0 ? 0 : s.length - dot - 1;
    if (existingDec < minDecimals) s = n.toFixed(minDecimals);
  }
  if (units === 'in' && n > 0 && n < 1 && s.startsWith('0.')) s = s.slice(1);
  return s;
}

function formatTolerancePair(tolPlus, tolMinus, units) {
  const tpValid = typeof tolPlus === 'number' && Number.isFinite(tolPlus) && tolPlus >= 0;
  const tmValid = typeof tolMinus === 'number' && Number.isFinite(tolMinus) && tolMinus >= 0;
  if (!tpValid && !tmValid) return '';
  const p = tpValid ? tolPlus : tolMinus;
  const m = tmValid ? tolMinus : tolPlus;
  const dec = (x) => {
    const plain = formatDecimalPlain(x);
    const dot = plain.indexOf('.');
    return dot < 0 ? 0 : plain.length - dot - 1;
  };
  const places = Math.max(dec(p), dec(m));
  return '+' + formatTolValue(p, units, places) + '/-' + formatTolValue(m, units, places);
}

function normalizeViewName(view) {
  const v = String(view || 'front').trim().toLowerCase();
  if (v === 'right') return 'side';
  return v;
}

function formatFeatureNominal(feat, units) {
  if (!feat || typeof feat !== 'object') return 'FEATURE';
  if (feat.kind === 'bore' && feat.diameter > 0) return 'DIA ' + formatMetric(feat.diameter, units);
  if (feat.kind === 'boss' && feat.diameter > 0) return 'BOSS DIA ' + formatMetric(feat.diameter, units);
  if (feat.kind === 'slot' && feat.width > 0 && feat.height > 0) return formatMetric(feat.width, units) + 'x' + formatMetric(feat.height, units);
  return feat.kind ? String(feat.kind).toUpperCase() : 'FEATURE';
}

function formatFeatureSummaryLine(feat, units) {
  const parts = [String(feat.id || 'F') + (feat.label ? ' ' + feat.label : '') + ': ' + formatFeatureNominal(feat, units)];
  const tol = formatTolerancePair(feat.tol_plus, feat.tol_minus, units);
  if (tol) parts.push(tol);
  parts.push(units);
  if (typeof feat.x === 'number' && Number.isFinite(feat.x) && typeof feat.y === 'number' && Number.isFinite(feat.y)) {
    parts.push('@ (' + formatMetric(feat.x, units) + ', ' + formatMetric(feat.y, units) + ') ' + units);
  }
  if (typeof feat.ra_um === 'number' && Number.isFinite(feat.ra_um)) parts.push('Ra ' + formatMetric(feat.ra_um, 'mm') + ' um');
  if (feat.critical) parts.push('[CRIT]');
  return parts.join(' ');
}

function formatDimensionLabel(d, units) {
  const nom = formatMetric(d.nominal, units);
  if (d.reference) return '(' + nom + ' ' + units + ')';
  const tol = formatTolerancePair(d.tol_plus, d.tol_minus, units);
  return tol ? (nom + ' ' + tol + ' ' + units) : (nom + ' ' + units);
}

function tokenizeLabel(str) {
  return new Set(
    String(str || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 2 && !new Set(['the', 'and', 'for', 'primary', 'secondary', 'tertiary', 'datum', 'axis', 'feature', 'face']).has(t)),
  );
}

function resolveDatumFeature(datum, features) {
  const list = Array.isArray(features) ? features : [];
  if (typeof datum?.feature_id === 'string' && datum.feature_id.trim()) {
    const exact = list.find((f) => f && f.id === datum.feature_id.trim()) ?? null;
    return { feature: exact, ambiguous: false, missing: !exact, candidates: exact ? [exact] : [] };
  }
  const desc = String(datum?.feature || '').toLowerCase();
  let kind = null;
  if (/\b(bore|hole|axis)\b/.test(desc)) kind = 'bore';
  else if (/\bslot\b/.test(desc)) kind = 'slot';
  else if (/\bboss\b/.test(desc)) kind = 'boss';
  if (!kind) return { feature: null, ambiguous: false, missing: false, candidates: [] };

  const candidates = list.filter((f) => f && f.kind === kind && ((kind === 'bore' || kind === 'boss') ? f.diameter > 0 : (f.width > 0 && f.height > 0)));
  if (candidates.length === 0) return { feature: null, ambiguous: false, missing: true, candidates: [] };
  if (candidates.length === 1) return { feature: candidates[0], ambiguous: false, missing: false, candidates };

  const byIdMention = candidates.filter((f) => f.id && new RegExp('(^|[^a-z0-9])' + String(f.id).toLowerCase().replace(/[.*+?^$()|[\]\\]/g, '\\$&') + '($|[^a-z0-9])').test(desc));
  if (byIdMention.length === 1) return { feature: byIdMention[0], ambiguous: false, missing: false, candidates: byIdMention };

  const descTokens = tokenizeLabel(desc);
  let bestScore = 0;
  let best = [];
  for (const cand of candidates) {
    const cTokens = tokenizeLabel(cand.label);
    let score = 0;
    for (const tok of cTokens) if (descTokens.has(tok)) score++;
    if (score > bestScore) {
      bestScore = score;
      best = [cand];
    } else if (score === bestScore && score > 0) {
      best.push(cand);
    }
  }
  if (bestScore > 0 && best.length === 1) {
    return { feature: best[0], ambiguous: false, missing: false, candidates: best };
  }
  return { feature: null, ambiguous: true, missing: false, candidates: best.length > 0 ? best : candidates };
}

export function resolveDatumPlacements(spec, layout) {
  const datums = Array.isArray(spec.datums) ? spec.datums : [];
  const features = Array.isArray(spec.features) ? spec.features : [];
  const { views, unitFactor, scaleRatio } = layout;
  const edgeOrder = ['bottom', 'left', 'right', 'top'];
  const edgeCounts = new Map();
  const placed = [];

  for (let i = 0; i < datums.length; i++) {
    const d = datums[i];
    if (!d || typeof d.label !== 'string' || !/^[A-Z]$/.test(d.label.trim())) continue;
    const label = d.label.trim();
    const viewName = normalizeViewName(d.view);
    const v = views[viewName];
    if (!v) continue;

    const desc = String(d.feature || '').toLowerCase();
    const featRes = resolveDatumFeature(d, features);
    const matchedFeature = featRes.feature;

    if (matchedFeature && (viewName === 'front' || viewName === 'top')) {
      const fx = v.x + (Number(matchedFeature.x) || 0) * unitFactor * scaleRatio;
      const fy = viewName === 'front'
        ? v.y + v.h - (Number(matchedFeature.y) || 0) * unitFactor * scaleRatio
        : v.y + v.h / 2;
      const r = (matchedFeature.kind === 'bore' || matchedFeature.kind === 'boss')
        ? ((Number(matchedFeature.diameter) || 0) * unitFactor * scaleRatio) / 2
        : ((Number(matchedFeature.height) || 0) * unitFactor * scaleRatio) / 2;
      placed.push({
        label,
        view: viewName,
        placement: 'feature:' + (matchedFeature.id || matchedFeature.kind),
        anchorX: fx,
        anchorY: viewName === 'front' ? Math.max(v.y, fy - r - 3) : v.y,
        boxX: fx,
        boxY: v.y - 12.5,
        kind: 'feature-top',
      });
      continue;
    }
    if (matchedFeature && viewName === 'side') {
      const fy = v.y + v.h - (Number(matchedFeature.y) || 0) * unitFactor * scaleRatio;
      placed.push({
        label,
        view: viewName,
        placement: 'feature:' + (matchedFeature.id || matchedFeature.kind),
        anchorX: v.x + v.w,
        anchorY: Math.max(v.y, Math.min(v.y + v.h, fy)),
        boxX: v.x + v.w + 6.5,
        boxY: Math.max(v.y, Math.min(v.y + v.h, fy)),
        kind: 'feature-right',
      });
      continue;
    }

    let edge = null;
    if (/\b(bottom|base|mounting face|lower)\b/.test(desc)) edge = 'bottom';
    else if (/\b(left)\b/.test(desc)) edge = 'left';
    else if (/\b(right)\b/.test(desc)) edge = 'right';
    else if (/\b(top|upper)\b/.test(desc)) edge = 'top';
    else edge = edgeOrder[i % edgeOrder.length];

    const slotKey = viewName + ':' + edge;
    const slotIdx = edgeCounts.get(slotKey) ?? 0;
    edgeCounts.set(slotKey, slotIdx + 1);
    const frac = Math.min(0.82, 0.22 + slotIdx * 0.24);

    if (edge === 'bottom') {
      placed.push({ label, view: viewName, placement: 'edge:bottom', anchorX: v.x + v.w * frac, anchorY: v.y + v.h, kind: 'edge-bottom' });
    } else if (edge === 'left') {
      placed.push({ label, view: viewName, placement: 'edge:left', anchorX: v.x, anchorY: v.y + v.h * (0.5 + (slotIdx % 2) * 0.2 - Math.floor(slotIdx / 2) * 0.2), kind: 'edge-left' });
    } else if (edge === 'right') {
      placed.push({ label, view: viewName, placement: 'edge:right', anchorX: v.x + v.w, anchorY: v.y + v.h * frac, kind: 'edge-right' });
    } else {
      placed.push({ label, view: viewName, placement: 'edge:top', anchorX: v.x + v.w * frac, anchorY: v.y, kind: 'edge-top' });
    }
  }
  return placed;
}

function renderDatumSymbolSvg(p) {
  const out = [];
  out.push('    <g class="datum-symbol" data-datum="' + escapeXml(p.label) + '" data-view="' + escapeXml(p.view) + '" data-placement="' + escapeXml(p.placement) + '">');
  if (p.kind === 'feature-top') {
    const dx = p.anchorX;
    const ay = p.anchorY;
    const by = p.boxY;
    out.push('      <line class="dim" x1="' + dx.toFixed(2) + '" y1="' + ay.toFixed(2) + '" x2="' + dx.toFixed(2) + '" y2="' + (by + 6.4).toFixed(2) + '" />');
    out.push('      <polygon points="' + dx.toFixed(2) + ',' + ay.toFixed(2) + ' ' + (dx - 2.0).toFixed(2) + ',' + (ay - 3.2).toFixed(2) + ' ' + (dx + 2.0).toFixed(2) + ',' + (ay - 3.2).toFixed(2) + '" fill="#111827" />');
    out.push('      <rect class="tb" x="' + (dx - 3.2).toFixed(2) + '" y="' + by.toFixed(2) + '" width="6.4" height="6.4" />');
    out.push('      <text x="' + dx.toFixed(2) + '" y="' + (by + 4.5).toFixed(2) + '" font-size="3.5" font-weight="bold" text-anchor="middle">' + escapeXml(p.label) + '</text>');
  } else if (p.kind === 'edge-bottom') {
    const dx = p.anchorX;
    const dy = p.anchorY;
    out.push('      <polygon points="' + dx.toFixed(2) + ',' + dy.toFixed(2) + ' ' + (dx - 2.2).toFixed(2) + ',' + (dy + 3.5).toFixed(2) + ' ' + (dx + 2.2).toFixed(2) + ',' + (dy + 3.5).toFixed(2) + '" fill="#111827" />');
    out.push('      <rect class="tb" x="' + (dx - 3.2).toFixed(2) + '" y="' + (dy + 3.5).toFixed(2) + '" width="6.4" height="6.4" />');
    out.push('      <text x="' + dx.toFixed(2) + '" y="' + (dy + 8.1).toFixed(2) + '" font-size="3.5" font-weight="bold" text-anchor="middle">' + escapeXml(p.label) + '</text>');
  } else if (p.kind === 'edge-left') {
    const dx = p.anchorX;
    const dy = p.anchorY;
    out.push('      <polygon points="' + dx.toFixed(2) + ',' + dy.toFixed(2) + ' ' + (dx - 3.5).toFixed(2) + ',' + (dy - 2.2).toFixed(2) + ' ' + (dx - 3.5).toFixed(2) + ',' + (dy + 2.2).toFixed(2) + '" fill="#111827" />');
    out.push('      <rect class="tb" x="' + (dx - 9.9).toFixed(2) + '" y="' + (dy - 3.2).toFixed(2) + '" width="6.4" height="6.4" />');
    out.push('      <text x="' + (dx - 6.7).toFixed(2) + '" y="' + (dy + 1.3).toFixed(2) + '" font-size="3.5" font-weight="bold" text-anchor="middle">' + escapeXml(p.label) + '</text>');
  } else if (p.kind === 'feature-right') {
    const dx = p.anchorX;
    const dy = p.anchorY;
    const bx = p.boxX;
    out.push('      <line class="dim" x1="' + dx.toFixed(2) + '" y1="' + dy.toFixed(2) + '" x2="' + bx.toFixed(2) + '" y2="' + dy.toFixed(2) + '" />');
    out.push('      <polygon points="' + dx.toFixed(2) + ',' + dy.toFixed(2) + ' ' + (dx + 3.2).toFixed(2) + ',' + (dy - 2.0).toFixed(2) + ' ' + (dx + 3.2).toFixed(2) + ',' + (dy + 2.0).toFixed(2) + '" fill="#111827" />');
    out.push('      <rect class="tb" x="' + bx.toFixed(2) + '" y="' + (dy - 3.2).toFixed(2) + '" width="6.4" height="6.4" />');
    out.push('      <text x="' + (bx + 3.2).toFixed(2) + '" y="' + (dy + 1.3).toFixed(2) + '" font-size="3.5" font-weight="bold" text-anchor="middle">' + escapeXml(p.label) + '</text>');
  } else if (p.kind === 'edge-right') {
    const dx = p.anchorX;
    const dy = p.anchorY;
    out.push('      <polygon points="' + dx.toFixed(2) + ',' + dy.toFixed(2) + ' ' + (dx + 3.5).toFixed(2) + ',' + (dy - 2.2).toFixed(2) + ' ' + (dx + 3.5).toFixed(2) + ',' + (dy + 2.2).toFixed(2) + '" fill="#111827" />');
    out.push('      <rect class="tb" x="' + (dx + 3.5).toFixed(2) + '" y="' + (dy - 3.2).toFixed(2) + '" width="6.4" height="6.4" />');
    out.push('      <text x="' + (dx + 6.7).toFixed(2) + '" y="' + (dy + 1.3).toFixed(2) + '" font-size="3.5" font-weight="bold" text-anchor="middle">' + escapeXml(p.label) + '</text>');
  } else {
    const dx = p.anchorX;
    const dy = p.anchorY;
    out.push('      <polygon points="' + dx.toFixed(2) + ',' + dy.toFixed(2) + ' ' + (dx - 2.2).toFixed(2) + ',' + (dy - 3.5).toFixed(2) + ' ' + (dx + 2.2).toFixed(2) + ',' + (dy - 3.5).toFixed(2) + '" fill="#111827" />');
    out.push('      <rect class="tb" x="' + (dx - 3.2).toFixed(2) + '" y="' + (dy - 9.9).toFixed(2) + '" width="6.4" height="6.4" />');
    out.push('      <text x="' + dx.toFixed(2) + '" y="' + (dy - 5.3).toFixed(2) + '" font-size="3.5" font-weight="bold" text-anchor="middle">' + escapeXml(p.label) + '</text>');
  }
  out.push('    </g>');
  return out;
}

export function collectDimensionGeometry(spec, layout, { draftWatermark = false } = {}) {
  const s = spec?.sheet ?? {};
  const units = s.units || 'mm';
  const views = layout?.views ?? {};
  const unitFactor = layout?.unitFactor ?? (units === 'in' ? 25.4 : 1);
  const scaleRatio = layout?.scaleRatio || parseScaleRatio(s.scale) || 1;
  const dims = Array.isArray(spec?.dimensions) ? spec.dimensions : [];
  let maxFrontBottomOffset = 12;
  let maxSideBottomOffset = 12;
  let maxTopBottomOffset = 12;
  const items = [];
  const segCursors = new Map();

  for (let i = 0; i < dims.length; i++) {
    const d = dims[i];
    if (!d || typeof d.nominal !== 'number' || !Number.isFinite(d.nominal) || d.nominal <= 0) continue;
    const vn = normalizeViewName(d.view);
    const v = views[vn];
    if (!v) continue;
    const ax = String(d.axis || 'x').trim().toLowerCase();
    const offset = Number(d.label_offset_mm) > 0 ? Number(d.label_offset_mm) : 12;
    const lenMm = d.nominal * unitFactor * scaleRatio;
    const label = formatDimensionLabel(d, units);
    const dimId = String(d.id || ('D' + (i + 1)));
    const cursorKey = vn + ':' + ax;
    const isHorizontal = (ax === 'x') || (vn === 'side' && ax === 'z');
    const maxSpan = isHorizontal ? v.w : v.h;
    const startOff = d.span === 'overall' ? 0 : (segCursors.get(cursorKey) ?? 0);
    const drawLen = draftWatermark
      ? Math.min(lenMm, Math.max(0, maxSpan - startOff))
      : lenMm;
    if (d.span !== 'overall') segCursors.set(cursorKey, startOff + drawLen);

    if (isHorizontal) {
      if (vn === 'front') maxFrontBottomOffset = Math.max(maxFrontBottomOffset, offset);
      else if (vn === 'side') maxSideBottomOffset = Math.max(maxSideBottomOffset, offset);
      else if (vn === 'top') maxTopBottomOffset = Math.max(maxTopBottomOffset, offset);
      const x1 = v.x + startOff;
      const x2 = x1 + drawLen;
      const dimY = v.y + v.h + offset;
      items.push({ id: dimId, view: vn, axis: ax, offset, reference: Boolean(d.reference), label, isHorizontal: true, v, x1, x2, dimY });
    } else {
      const y1 = v.y + startOff;
      const y2 = y1 + drawLen;
      const dimX = v.x + v.w + offset;
      const midY = (y1 + y2) / 2;
      items.push({ id: dimId, view: vn, axis: ax, offset, reference: Boolean(d.reference), label, isHorizontal: false, v, y1, y2, dimX, midY });
    }
  }
  return { items, maxFrontBottomOffset, maxSideBottomOffset, maxTopBottomOffset };
}

export function renderSvg(spec, layout, { draftWatermark = false } = {}) {
  const { format: fmt, drawable, titleBlock, views, scaleRatio, unitFactor, projection } = layout;
  const p = spec.part ?? {};
  const s = spec.sheet ?? {};
  const units = s.units ?? 'mm';
  const fontH = Math.max(2.5, Number(s.font_height_mm ?? 3.0));
  const out = [];

  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + fmt.width + ' ' + fmt.height + '" width="' + fmt.width + 'mm" height="' + fmt.height + 'mm" data-projection="' + escapeXml(projection) + '">');
  out.push('  <style>');
  out.push('    text { font-family: "Liberation Sans", "DejaVu Sans", Arial, sans-serif; fill: #111827; }');
  out.push('    .border { fill: none; stroke: #111827; stroke-width: 0.70; }');
  out.push('    .outer { fill: #ffffff; stroke: #374151; stroke-width: 0.35; }');
  out.push('    .obj { fill: #f9fafb; stroke: #111827; stroke-width: 0.50; }');
  out.push('    .hidden { fill: none; stroke: #4b5563; stroke-width: 0.25; stroke-dasharray: 3 1.5; }');
  out.push('    .center { fill: none; stroke: #dc2626; stroke-width: 0.25; stroke-dasharray: 6 1.5 1.5 1.5; }');
  out.push('    .dim { fill: none; stroke: #1d4ed8; stroke-width: 0.25; }');
  out.push('    .tb { fill: #ffffff; stroke: #111827; stroke-width: 0.45; }');
  out.push('    .tb-grid { stroke: #374151; stroke-width: 0.25; }');
  out.push('  </style>');

  // Sheet background & border frame (§1)
  out.push('  <rect class="outer" x="0" y="0" width="' + fmt.width + '" height="' + fmt.height + '" />');
  out.push('  <rect class="border" x="' + drawable.x + '" y="' + drawable.y + '" width="' + drawable.w + '" height="' + drawable.h + '" />');

  // Zone ticks on border
  const cols = 6;
  const rows = 4;
  for (let c = 1; c < cols; c++) {
    const zx = drawable.x + (drawable.w * c) / cols;
    out.push('  <line class="tb-grid" x1="' + zx.toFixed(2) + '" y1="' + drawable.y + '" x2="' + zx.toFixed(2) + '" y2="' + (drawable.y + 3) + '" />');
    out.push('  <line class="tb-grid" x1="' + zx.toFixed(2) + '" y1="' + (drawable.y + drawable.h - 3) + '" x2="' + zx.toFixed(2) + '" y2="' + (drawable.y + drawable.h) + '" />');
  }
  for (let c = 0; c < cols; c++) {
    const lx = drawable.x + (drawable.w * (c + 0.5)) / cols;
    out.push('  <text x="' + lx.toFixed(2) + '" y="' + (drawable.y - 2) + '" font-size="2.8" text-anchor="middle">' + (c + 1) + '</text>');
  }
  const letters = ['D', 'C', 'B', 'A'];
  for (let r = 0; r < rows; r++) {
    const ly = drawable.y + (drawable.h * (r + 0.5)) / rows;
    out.push('  <text x="' + (drawable.x - 4) + '" y="' + ly.toFixed(2) + '" font-size="2.8" text-anchor="middle">' + letters[r] + '</text>');
  }

  const datumPlacements = resolveDatumPlacements(spec, layout);
  const dimGeom = collectDimensionGeometry(spec, layout, { draftWatermark });
  const maxFrontBottomOffset = dimGeom.maxFrontBottomOffset;
  const maxSideBottomOffset = dimGeom.maxSideBottomOffset;

  // Front view
  const f = views.front;
  out.push('  <g id="view-front">');
  out.push('    <rect class="obj" x="' + f.x.toFixed(2) + '" y="' + f.y.toFixed(2) + '" width="' + f.w.toFixed(2) + '" height="' + f.h.toFixed(2) + '" />');
  const safeFeatures = (Array.isArray(spec.features) ? spec.features : []).filter((ft) => ft && typeof ft === 'object');
  for (const feat of safeFeatures) {
    const fx = f.x + (Number(feat.x) || 0) * unitFactor * scaleRatio;
    const fy = f.y + f.h - (Number(feat.y) || 0) * unitFactor * scaleRatio;
    if ((feat.kind === 'bore' || feat.kind === 'boss') && feat.diameter > 0) {
      const r = (feat.diameter * unitFactor * scaleRatio) / 2;
      out.push('    <circle class="obj" cx="' + fx.toFixed(2) + '" cy="' + fy.toFixed(2) + '" r="' + r.toFixed(2) + '" />');
      out.push('    <line class="center" x1="' + (fx - r - 3).toFixed(2) + '" y1="' + fy.toFixed(2) + '" x2="' + (fx + r + 3).toFixed(2) + '" y2="' + fy.toFixed(2) + '" />');
      out.push('    <line class="center" x1="' + fx.toFixed(2) + '" y1="' + (fy - r - 3).toFixed(2) + '" x2="' + fx.toFixed(2) + '" y2="' + (fy + r + 3).toFixed(2) + '" />');
    } else if (feat.kind === 'slot' && feat.width > 0 && feat.height > 0) {
      const sw = feat.width * unitFactor * scaleRatio;
      const sh = feat.height * unitFactor * scaleRatio;
      out.push('    <rect class="obj" x="' + (fx - sw / 2).toFixed(2) + '" y="' + (fy - sh / 2).toFixed(2) + '" width="' + sw.toFixed(2) + '" height="' + sh.toFixed(2) + '" rx="' + (sh / 2).toFixed(2) + '" />');
    }
    if (feat.critical) {
      const tag = String(feat.id || 'F') + ' ' + formatFeatureNominal(feat, units) + ' ' + formatTolerancePair(feat.tol_plus, feat.tol_minus, units) + (typeof feat.ra_um === 'number' ? ' Ra ' + formatMetric(feat.ra_um, 'mm') : '');
      out.push('    <text class="feature-callout" data-feature-id="' + escapeXml(feat.id || '') + '" x="' + fx.toFixed(2) + '" y="' + (fy - 2.0).toFixed(2) + '" font-size="2.5" text-anchor="middle">' + escapeXml(tag) + '</text>');
    }
  }
  for (const dp of datumPlacements.filter((d) => d.view === 'front')) {
    out.push(...renderDatumSymbolSvg(dp));
  }
  out.push('    <text x="' + (f.x + f.w / 2).toFixed(2) + '" y="' + (f.y + f.h + maxFrontBottomOffset + 10).toFixed(2) + '" font-size="3.6" font-weight="bold" text-anchor="middle">FRONT VIEW</text>');
  out.push('  </g>');

  // Top view
  const t = views.top;
  out.push('  <g id="view-top">');
  out.push('    <rect class="obj" x="' + t.x.toFixed(2) + '" y="' + t.y.toFixed(2) + '" width="' + t.w.toFixed(2) + '" height="' + t.h.toFixed(2) + '" />');
  for (const feat of safeFeatures) {
    if ((feat.kind === 'bore' || feat.kind === 'boss') && feat.diameter > 0) {
      const fx = t.x + (Number(feat.x) || 0) * unitFactor * scaleRatio;
      const r = (feat.diameter * unitFactor * scaleRatio) / 2;
      const cls = feat.kind === 'boss' ? 'obj' : 'hidden';
      out.push('    <line class="' + cls + '" x1="' + (fx - r).toFixed(2) + '" y1="' + t.y.toFixed(2) + '" x2="' + (fx - r).toFixed(2) + '" y2="' + (t.y + t.h).toFixed(2) + '" />');
      out.push('    <line class="' + cls + '" x1="' + (fx + r).toFixed(2) + '" y1="' + t.y.toFixed(2) + '" x2="' + (fx + r).toFixed(2) + '" y2="' + (t.y + t.h).toFixed(2) + '" />');
      out.push('    <line class="center" x1="' + fx.toFixed(2) + '" y1="' + (t.y - 2).toFixed(2) + '" x2="' + fx.toFixed(2) + '" y2="' + (t.y + t.h + 2).toFixed(2) + '" />');
    }
  }
  for (const dp of datumPlacements.filter((d) => d.view === 'top')) {
    out.push(...renderDatumSymbolSvg(dp));
  }
  out.push('    <text x="' + (t.x + t.w / 2).toFixed(2) + '" y="' + (t.y - 5).toFixed(2) + '" font-size="3.6" font-weight="bold" text-anchor="middle">TOP VIEW</text>');
  out.push('  </g>');

  // Right-side view
  const r = views.side;
  out.push('  <g id="view-side">');
  out.push('    <rect class="obj" x="' + r.x.toFixed(2) + '" y="' + r.y.toFixed(2) + '" width="' + r.w.toFixed(2) + '" height="' + r.h.toFixed(2) + '" />');
  for (const feat of safeFeatures) {
    if ((feat.kind === 'bore' || feat.kind === 'boss') && feat.diameter > 0) {
      const fy = r.y + r.h - (Number(feat.y) || 0) * unitFactor * scaleRatio;
      const rad = (feat.diameter * unitFactor * scaleRatio) / 2;
      const cls = feat.kind === 'boss' ? 'obj' : 'hidden';
      out.push('    <line class="' + cls + '" x1="' + r.x.toFixed(2) + '" y1="' + (fy - rad).toFixed(2) + '" x2="' + (r.x + r.w).toFixed(2) + '" y2="' + (fy - rad).toFixed(2) + '" />');
      out.push('    <line class="' + cls + '" x1="' + r.x.toFixed(2) + '" y1="' + (fy + rad).toFixed(2) + '" x2="' + (r.x + r.w).toFixed(2) + '" y2="' + (fy + rad).toFixed(2) + '" />');
      out.push('    <line class="center" x1="' + (r.x - 2).toFixed(2) + '" y1="' + fy.toFixed(2) + '" x2="' + (r.x + r.w + 2).toFixed(2) + '" y2="' + fy.toFixed(2) + '" />');
    }
  }
  for (const dp of datumPlacements.filter((d) => d.view === 'side')) {
    out.push(...renderDatumSymbolSvg(dp));
  }
  out.push('    <text x="' + (r.x + r.w / 2).toFixed(2) + '" y="' + (r.y + r.h + maxSideBottomOffset + 10).toFixed(2) + '" font-size="3.6" font-weight="bold" text-anchor="middle">RIGHT VIEW</text>');
  out.push('  </g>');

  // Render every supplied dimension record from spec.dimensions[] respecting view, axis, tolerance, reference flag, and label_offset_mm (§5, §6)
  if (dimGeom.items.length > 0) {
    out.push('  <g id="dimensions">');
    for (const item of dimGeom.items) {
      out.push('    <g class="dimension" data-dim-id="' + escapeXml(item.id) + '" data-view="' + escapeXml(item.view) + '" data-axis="' + escapeXml(item.axis) + '" data-label-offset-mm="' + item.offset.toFixed(2) + '" data-reference="' + (item.reference ? 'true' : 'false') + '">');
      if (item.isHorizontal) {
        out.push('      <line class="dim" x1="' + item.x1.toFixed(2) + '" y1="' + (item.v.y + item.v.h + 1.5).toFixed(2) + '" x2="' + item.x1.toFixed(2) + '" y2="' + (item.dimY + 2).toFixed(2) + '" />');
        out.push('      <line class="dim" x1="' + item.x2.toFixed(2) + '" y1="' + (item.v.y + item.v.h + 1.5).toFixed(2) + '" x2="' + item.x2.toFixed(2) + '" y2="' + (item.dimY + 2).toFixed(2) + '" />');
        out.push('      <line class="dim" x1="' + item.x1.toFixed(2) + '" y1="' + item.dimY.toFixed(2) + '" x2="' + item.x2.toFixed(2) + '" y2="' + item.dimY.toFixed(2) + '" />');
        out.push('      <text x="' + ((item.x1 + item.x2) / 2).toFixed(2) + '" y="' + (item.dimY - 1.2).toFixed(2) + '" font-size="' + fontH.toFixed(1) + '" text-anchor="middle">' + escapeXml(item.label) + '</text>');
      } else {
        out.push('      <line class="dim" x1="' + (item.v.x + item.v.w + 1.5).toFixed(2) + '" y1="' + item.y1.toFixed(2) + '" x2="' + (item.dimX + 2).toFixed(2) + '" y2="' + item.y1.toFixed(2) + '" />');
        out.push('      <line class="dim" x1="' + (item.v.x + item.v.w + 1.5).toFixed(2) + '" y1="' + item.y2.toFixed(2) + '" x2="' + (item.dimX + 2).toFixed(2) + '" y2="' + item.y2.toFixed(2) + '" />');
        out.push('      <line class="dim" x1="' + item.dimX.toFixed(2) + '" y1="' + item.y1.toFixed(2) + '" x2="' + item.dimX.toFixed(2) + '" y2="' + item.y2.toFixed(2) + '" />');
        out.push('      <text x="' + (item.dimX - 1.2).toFixed(2) + '" y="' + item.midY.toFixed(2) + '" font-size="' + fontH.toFixed(1) + '" text-anchor="middle" transform="rotate(-90 ' + (item.dimX - 1.2).toFixed(2) + ' ' + item.midY.toFixed(2) + ')">' + escapeXml(item.label) + '</text>');
      }
      out.push('    </g>');
    }
    out.push('  </g>');
  }

  // Feature Control Frame summary table (upper-right area)
  const fcfX = drawable.x + drawable.w - 140;
  let fcfY = drawable.y + 10;
  const safeFcf = (Array.isArray(spec.fcf) ? spec.fcf : []).filter((fc) => fc && typeof fc === 'object');
  if (safeFcf.length > 0) {
    out.push('  <g id="gdt-frames">');
    out.push('    <text x="' + fcfX.toFixed(2) + '" y="' + fcfY.toFixed(2) + '" font-size="3.4" font-weight="bold">GD&amp;T FEATURE CONTROL FRAMES</text>');
    fcfY += 4;
    for (const fc of safeFcf) {
      const cells = [
        fc.symbol || String(fc.control || 'CTRL').toUpperCase().slice(0, 4),
        (fc.diameter_zone ? 'DIA ' : '') + formatMetric(fc.tolerance, units) + (fc.modifier ? ' (' + fc.modifier + ')' : ''),
        ...(Array.isArray(fc.datums) ? fc.datums : []),
      ];
      let cx = fcfX;
      for (let ci = 0; ci < cells.length; ci++) {
        const cw = ci === 0 ? 16 : ci === 1 ? 30 : 9;
        out.push('    <rect class="tb" x="' + cx.toFixed(2) + '" y="' + fcfY.toFixed(2) + '" width="' + cw + '" height="7" />');
        out.push('    <text x="' + (cx + cw / 2).toFixed(2) + '" y="' + (fcfY + 4.9).toFixed(2) + '" font-size="2.7" text-anchor="middle">' + escapeXml(cells[ci]) + '</text>');
        cx += cw;
      }
      out.push('    <text x="' + (cx + 2.5).toFixed(2) + '" y="' + (fcfY + 4.9).toFixed(2) + '" font-size="2.6">' + escapeXml(fc.applies_to || '') + '</text>');
      fcfY += 9;
    }
    out.push('  </g>');
  }

  // Feature specifications & critical tolerances/surface finishes table (§5)
  let nextRightY = fcfY + 8;
  if (safeFeatures.length > 0) {
    out.push('  <g id="feature-specs">');
    out.push('    <text x="' + fcfX.toFixed(2) + '" y="' + nextRightY.toFixed(2) + '" font-size="3.4" font-weight="bold">FEATURE TOLERANCES &amp; SURFACE FINISH</text>');
    nextRightY += 5;
    for (const feat of safeFeatures) {
      const line = formatFeatureSummaryLine(feat, units);
      out.push('    <text data-feature-id="' + escapeXml(feat.id || '') + '" x="' + fcfX.toFixed(2) + '" y="' + nextRightY.toFixed(2) + '" font-size="2.6"' + (feat.critical ? ' font-weight="bold"' : '') + '>' + escapeXml(line) + '</text>');
      nextRightY += 5.2;
    }
    out.push('  </g>');
  }

  // General Notes rendered on SVG so no engineering requirement is omitted
  const safeNotes = (Array.isArray(spec.notes) ? spec.notes : []).filter((n) => n !== null && n !== undefined);
  if (safeNotes.length > 0) {
    let notesY = Math.max(drawable.y + drawable.h - titleBlock.h + 5, f.y + f.h + maxFrontBottomOffset + 18);
    const notesX = drawable.x + 6;
    out.push('  <g id="general-notes">');
    out.push('    <text x="' + notesX.toFixed(2) + '" y="' + notesY.toFixed(2) + '" font-size="3.2" font-weight="bold">GENERAL NOTES</text>');
    notesY += 4.5;
    for (let ni = 0; ni < safeNotes.length; ni++) {
      out.push('    <text data-note-index="' + ni + '" x="' + notesX.toFixed(2) + '" y="' + notesY.toFixed(2) + '" font-size="2.5">' + escapeXml((ni + 1) + '. ' + String(safeNotes[ni])) + '</text>');
      notesY += 4.2;
    }
    out.push('  </g>');
  }

  // Lower-right Title Block (§1) + Projection Symbol (§2)
  const tb = titleBlock;
  out.push('  <g id="title-block">');
  out.push('    <rect class="tb" x="' + tb.x.toFixed(2) + '" y="' + tb.y.toFixed(2) + '" width="' + tb.w.toFixed(2) + '" height="' + tb.h.toFixed(2) + '" />');
  out.push('    <line class="tb-grid" x1="' + tb.x.toFixed(2) + '" y1="' + (tb.y + 13).toFixed(2) + '" x2="' + (tb.x + tb.w).toFixed(2) + '" y2="' + (tb.y + 13).toFixed(2) + '" />');
  out.push('    <line class="tb-grid" x1="' + tb.x.toFixed(2) + '" y1="' + (tb.y + 26).toFixed(2) + '" x2="' + (tb.x + tb.w).toFixed(2) + '" y2="' + (tb.y + 26).toFixed(2) + '" />');
  out.push('    <line class="tb-grid" x1="' + (tb.x + 112).toFixed(2) + '" y1="' + tb.y.toFixed(2) + '" x2="' + (tb.x + 112).toFixed(2) + '" y2="' + (tb.y + tb.h).toFixed(2) + '" />');
  out.push('    <text x="' + (tb.x + 3).toFixed(2) + '" y="' + (tb.y + 5).toFixed(2) + '" font-size="2.6">TITLE</text>');
  out.push('    <text x="' + (tb.x + 3).toFixed(2) + '" y="' + (tb.y + 10.5).toFixed(2) + '" font-size="4.0" font-weight="bold">' + escapeXml(p.title) + '</text>');
  out.push('    <text x="' + (tb.x + 115).toFixed(2) + '" y="' + (tb.y + 5).toFixed(2) + '" font-size="2.6">PART NO. / REV</text>');
  out.push('    <text x="' + (tb.x + 115).toFixed(2) + '" y="' + (tb.y + 11).toFixed(2) + '" font-size="5.0" font-weight="bold">' + escapeXml(p.part_number + ' ' + p.revision) + '</text>');
  out.push('    <text x="' + (tb.x + 3).toFixed(2) + '" y="' + (tb.y + 18).toFixed(2) + '" font-size="2.6">MATERIAL: ' + escapeXml(p.material) + '</text>');
  out.push('    <text x="' + (tb.x + 3).toFixed(2) + '" y="' + (tb.y + 23.5).toFixed(2) + '" font-size="2.6">FINISH: ' + escapeXml(p.finish) + '</text>');
  out.push('    <text x="' + (tb.x + 115).toFixed(2) + '" y="' + (tb.y + 18).toFixed(2) + '" font-size="2.6">UNITS: ' + escapeXml(units) + ' | SCALE: ' + escapeXml(s.scale) + '</text>');
  out.push('    <text x="' + (tb.x + 115).toFixed(2) + '" y="' + (tb.y + 23.5).toFixed(2) + '" font-size="2.6">TOL CLASS: ' + escapeXml(s.tolerance_class) + ' | SHEET ' + escapeXml(p.sheet_index) + ' OF ' + escapeXml(p.sheet_count) + '</text>');
  out.push('    <text x="' + (tb.x + 3).toFixed(2) + '" y="' + (tb.y + 32).toFixed(2) + '" font-size="2.6">PROJECTION: ' + escapeXml(projection) + '</text>');
  out.push('    <text x="' + (tb.x + 3).toFixed(2) + '" y="' + (tb.y + 39).toFixed(2) + '" font-size="2.6">AUTHOR: ' + escapeXml(p.author) + ' | CHECKER: ' + escapeXml(p.checker) + ' | ' + escapeXml(p.date) + '</text>');

  // Standard ISO 128 / ASME Y14.3 Projection Symbol (truncated cone + concentric circles) matching open-drafting-standard §2:
  // Third-Angle (ANSI): truncated cone on LEFT (large end left, small end right facing circles), concentric circles on RIGHT.
  // First-Angle (ISO): concentric circles on LEFT, truncated cone on RIGHT (large end left facing circles, small end right).
  const symY = tb.y + 36;
  out.push('    <g id="projection-symbol" data-projection="' + escapeXml(projection) + '">');
  if (projection === 'THIRD-ANGLE-ANSI') {
    const coneX = tb.x + 124;
    const circX = tb.x + 150;
    out.push('      <polygon class="obj" points="' + coneX + ',' + (symY - 5) + ' ' + (coneX + 12) + ',' + (symY - 2.5) + ' ' + (coneX + 12) + ',' + (symY + 2.5) + ' ' + coneX + ',' + (symY + 5) + '" />');
    out.push('      <circle class="obj" cx="' + circX + '" cy="' + symY + '" r="5" />');
    out.push('      <circle class="obj" cx="' + circX + '" cy="' + symY + '" r="2.5" />');
  } else {
    const circX = tb.x + 128;
    const coneX = tb.x + 140;
    out.push('      <circle class="obj" cx="' + circX + '" cy="' + symY + '" r="5" />');
    out.push('      <circle class="obj" cx="' + circX + '" cy="' + symY + '" r="2.5" />');
    out.push('      <polygon class="obj" points="' + coneX + ',' + (symY - 5) + ' ' + (coneX + 12) + ',' + (symY - 2.5) + ' ' + (coneX + 12) + ',' + (symY + 2.5) + ' ' + coneX + ',' + (symY + 5) + '" />');
  }
  out.push('    </g>');
  out.push('  </g>');

  if (draftWatermark) {
    out.push('  <text x="' + (fmt.width / 2) + '" y="' + (fmt.height / 2) + '" font-size="24" fill="#dc2626" opacity="0.28" font-weight="bold" text-anchor="middle" transform="rotate(-20 ' + (fmt.width / 2) + ' ' + (fmt.height / 2) + ')">DRAFT - LINT ERRORS</text>');
  }

  out.push('</svg>');
  return out.join('\n') + '\n';
}

const PDF_ENGINEERING_ASCII_MAP = Object.freeze({
  'Ø': 'DIA ',
  'ø': 'DIA ',
  '⌀': 'DIA ',
  '∅': 'DIA ',
  '±': '+/-',
  '°': ' deg',
  'µ': 'u',
  'μ': 'u',
  '⌖': 'POS',
  '⊥': 'PERP',
  '∥': 'PAR',
  '⌒': 'PROF',
  '⏥': 'FLAT',
  '○': 'CIRC',
  '◎': 'CONC',
  '↗': 'RUNOUT',
  '×': 'x',
  '−': '-',
  '–': '-',
  '—': '-',
  '§': 'S',
  '≤': '<=',
  '≥': '>=',
  '’': "'",
  '‘': "'",
  '“': '"',
  '”': '"',
  '′': "'",
  '″': '"',
});

function findUnsupportedPdfChars(str) {
  const bad = new Set();
  for (const ch of String(str ?? '')) {
    if (Object.prototype.hasOwnProperty.call(PDF_ENGINEERING_ASCII_MAP, ch)) continue;
    const code = ch.codePointAt(0);
    if (code >= 0x20 && code <= 0x7e) continue;
    bad.add(ch);
  }
  return [...bad];
}

function transliterateEngineeringAscii(str) {
  let out = '';
  for (const ch of String(str ?? '')) {
    if (Object.prototype.hasOwnProperty.call(PDF_ENGINEERING_ASCII_MAP, ch)) {
      out += PDF_ENGINEERING_ASCII_MAP[ch];
    } else {
      out += ch;
    }
  }
  return out;
}

function escapePdfString(str) {
  return transliterateEngineeringAscii(str)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapTextLines(str, maxChars) {
  const s = transliterateEngineeringAscii(str).replace(/\s+/g, ' ').trim();
  if (!s) return [''];
  if (s.length <= maxChars) return [s];
  const out = [];
  let rem = s;
  while (rem.length > maxChars) {
    let cut = rem.lastIndexOf(' ', maxChars);
    if (cut < Math.floor(maxChars * 0.4)) cut = maxChars;
    out.push(rem.slice(0, cut).trim());
    rem = rem.slice(cut).trim();
  }
  if (rem) out.push(rem);
  return out;
}

export function renderPdf(spec, layout, lintResult, { draftWatermark = false } = {}) {
  // Pure-JS multi-page PDF 1.4 generator on A4 Landscape (842 x 595 pt), zero dependencies.
  const pageW = 842;
  const pageH = 595;
  const pages = [[]];
  const p = spec.part ?? {};
  const s = spec.sheet ?? {};
  const env = spec.envelope ?? { width: 0, height: 0, depth: 0 };

  const txtOn = (pageIdx, x, y, size, font, str) => {
    pages[pageIdx].push('BT /' + font + ' ' + size + ' Tf ' + x.toFixed(1) + ' ' + y.toFixed(1) + ' Td (' + escapePdfString(str) + ') Tj ET');
  };
  const rectOn = (pageIdx, x, y, w, h, lw = 0.8) => {
    pages[pageIdx].push(lw.toFixed(2) + ' w ' + x.toFixed(1) + ' ' + y.toFixed(1) + ' ' + w.toFixed(1) + ' ' + h.toFixed(1) + ' re S');
  };
  const drawFrame = (pageIdx, subtitle) => {
    rectOn(pageIdx, 28, 28, pageW - 56, pageH - 56, 1.4);
    rectOn(pageIdx, 32, 32, pageW - 64, pageH - 64, 0.5);
    txtOn(pageIdx, 44, pageH - 54, 15, 'F2', 'ENGINEERING SPECIFICATION SHEET - ' + p.part_number + ' (' + p.revision + ')');
    txtOn(pageIdx, 44, pageH - 72, 10, 'F1', subtitle);
    pages[pageIdx].push('0.6 w 32 ' + (pageH - 82) + ' m ' + (pageW - 32) + ' ' + (pageH - 82) + ' l S');
  };

  drawFrame(0, p.title + '  |  MATERIAL: ' + p.material + '  |  FINISH: ' + p.finish);

  // Vector orthographic schematic preview (left half of Page 1; explicitly marked fitted preview)
  const boxX = 44;
  const boxY = 170;
  const boxW = 390;
  const boxH = 330;
  rectOn(0, boxX, boxY, boxW, boxH, 0.6);
  txtOn(0, boxX + 8, boxY + boxH - 16, 8, 'F2', 'ORTHOGRAPHIC SCHEMATIC PREVIEW - FITTED (NOT TO SCALE; SVG SCALE ' + s.scale + ', ' + s.units + ')');

  const dimGeom = collectDimensionGeometry(spec, layout, { draftWatermark });
  const fv = layout.views.front;
  const tv = layout.views.top;
  const sv = layout.views.side;
  const isFirstAngle = layout.projection === 'FIRST-ANGLE-ISO';

  // Compute tight orthographic + dimension callout bounding box so views and stacked callouts center cleanly with balanced whitespace on all sheet sizes
  let minX = Math.min(fv.x, tv.x, sv.x);
  let maxX = Math.max(fv.x + fv.w, tv.x + tv.w, sv.x + sv.w);
  let minY = Math.min(fv.y, tv.y, sv.y) - 9;
  let maxY = Math.max(
    fv.y + fv.h + (isFirstAngle ? 4 : dimGeom.maxFrontBottomOffset + 12),
    sv.y + sv.h + (isFirstAngle ? 4 : dimGeom.maxSideBottomOffset + 12),
    tv.y + tv.h + (isFirstAngle ? dimGeom.maxTopBottomOffset + 12 : 4),
  );
  for (const item of dimGeom.items) {
    if (item.isHorizontal) {
      minX = Math.min(minX, item.x1, item.x2);
      maxX = Math.max(maxX, item.x1, item.x2);
      maxY = Math.max(maxY, item.dimY + 10);
    } else {
      minY = Math.min(minY, item.y1, item.y2);
      maxY = Math.max(maxY, item.y1, item.y2);
      maxX = Math.max(maxX, item.dimX + 8);
    }
  }
  minX -= 4;
  maxX += 4;
  const innerX = boxX + 14;
  const innerW = boxW - 28;
  const innerY = boxY + 12;
  const innerH = boxH - 36;
  const contentW = Math.max(1, maxX - minX);
  const contentH = Math.max(1, maxY - minY);
  const fitScale = Math.min(2.2, innerW / contentW, innerH / contentH);
  const padX = (innerW - contentW * fitScale) / 2;
  const padY = (innerH - contentH * fitScale) / 2;
  const toPdfX = (mmX) => innerX + padX + (mmX - minX) * fitScale;
  const toPdfY = (mmY, mmH = 0) => innerY + padY + (maxY - mmY - mmH) * fitScale;

  const centeredTxtOn = (pageIdx, cx, y, size, font, str) => {
    const escaped = escapePdfString(str);
    const approxW = escaped.length * size * 0.50;
    const minLeft = boxX + 6;
    const maxLeft = Math.max(minLeft, boxX + boxW - 6 - approxW);
    const x = Math.min(maxLeft, Math.max(minLeft, cx - approxW / 2));
    pages[pageIdx].push('BT /' + font + ' ' + size.toFixed(1) + ' Tf ' + x.toFixed(1) + ' ' + y.toFixed(1) + ' Td (' + escaped + ') Tj ET');
  };
  const rotatedTxtOn = (pageIdx, x, cy, size, font, str) => {
    const escaped = escapePdfString(str);
    const approxW = escaped.length * size * 0.50;
    const startY = Math.max(boxY + 6, Math.min(boxY + boxH - 22 - approxW, cy - approxW / 2));
    pages[pageIdx].push('BT /' + font + ' ' + size.toFixed(1) + ' Tf 0 1 -1 0 ' + x.toFixed(1) + ' ' + startY.toFixed(1) + ' Tm (' + escaped + ') Tj ET');
  };
  const circleOn = (pageIdx, cx, cy, r, lw = 0.7) => {
    const k = r * 0.5522847498;
    pages[pageIdx].push(
      lw.toFixed(2) + ' w ' +
      (cx + r).toFixed(1) + ' ' + cy.toFixed(1) + ' m ' +
      (cx + r).toFixed(1) + ' ' + (cy + k).toFixed(1) + ' ' + (cx + k).toFixed(1) + ' ' + (cy + r).toFixed(1) + ' ' + cx.toFixed(1) + ' ' + (cy + r).toFixed(1) + ' c ' +
      (cx - k).toFixed(1) + ' ' + (cy + r).toFixed(1) + ' ' + (cx - r).toFixed(1) + ' ' + (cy + k).toFixed(1) + ' ' + (cx - r).toFixed(1) + ' ' + cy.toFixed(1) + ' c ' +
      (cx - r).toFixed(1) + ' ' + (cy - k).toFixed(1) + ' ' + (cx - k).toFixed(1) + ' ' + (cy - r).toFixed(1) + ' ' + cx.toFixed(1) + ' ' + (cy - r).toFixed(1) + ' c ' +
      (cx + k).toFixed(1) + ' ' + (cy - r).toFixed(1) + ' ' + (cx + r).toFixed(1) + ' ' + (cy - k).toFixed(1) + ' ' + (cx + r).toFixed(1) + ' ' + cy.toFixed(1) + ' c S',
    );
  };
  const lineOn = (pageIdx, x1, y1, x2, y2, lw = 0.5, dashed = false) => {
    pages[pageIdx].push(
      (dashed ? '[2 1.5] 0 d ' : '') +
      lw.toFixed(2) + ' w ' + x1.toFixed(1) + ' ' + y1.toFixed(1) + ' m ' + x2.toFixed(1) + ' ' + y2.toFixed(1) + ' l S' +
      (dashed ? ' [] 0 d' : ''),
    );
  };
  const dimTickOn = (pageIdx, x, y) => {
    lineOn(pageIdx, x - 2.0, y - 2.0, x + 2.0, y + 2.0, 0.65, false);
  };

  for (const v of [fv, tv, sv]) {
    rectOn(0, toPdfX(v.x), toPdfY(v.y, v.h), v.w * fitScale, v.h * fitScale, 1.0);
  }
  if (!isFirstAngle) {
    centeredTxtOn(0, toPdfX(tv.x + tv.w / 2), toPdfY(tv.y) + 4, 7, 'F2', 'TOP VIEW');
    centeredTxtOn(0, toPdfX(fv.x + fv.w / 2), toPdfY(fv.y + fv.h + dimGeom.maxFrontBottomOffset) - 10, 7, 'F2', 'FRONT VIEW');
    centeredTxtOn(0, toPdfX(sv.x + sv.w / 2), toPdfY(sv.y + sv.h + dimGeom.maxSideBottomOffset) - 10, 7, 'F2', 'RIGHT VIEW');
  } else {
    centeredTxtOn(0, toPdfX(sv.x + sv.w / 2), toPdfY(sv.y) + 4, 7, 'F2', 'RIGHT VIEW');
    centeredTxtOn(0, toPdfX(fv.x + fv.w / 2), toPdfY(fv.y) + 4, 7, 'F2', 'FRONT VIEW');
    centeredTxtOn(0, toPdfX(tv.x + tv.w / 2), toPdfY(tv.y + tv.h + dimGeom.maxTopBottomOffset) - 10, 7, 'F2', 'TOP VIEW');
  }

  // Draw features onto PDF orthographic schematic (front view geometry + top/side hidden projections)
  const pdfUnitFactor = s.units === 'in' ? 25.4 : 1;
  const pdfScaleRatio = layout.scaleRatio || parseScaleRatio(s.scale) || 1;
  const pdfFeatures = (Array.isArray(spec.features) ? spec.features : []).filter((ft) => ft && typeof ft === 'object');
  for (const feat of pdfFeatures) {
    const fxMm = fv.x + (Number(feat.x) || 0) * pdfUnitFactor * pdfScaleRatio;
    const fyMm = fv.y + fv.h - (Number(feat.y) || 0) * pdfUnitFactor * pdfScaleRatio;
    if ((feat.kind === 'bore' || feat.kind === 'boss') && typeof feat.diameter === 'number' && feat.diameter > 0) {
      const rMm = (feat.diameter * pdfUnitFactor * pdfScaleRatio) / 2;
      const cx = toPdfX(fxMm);
      const cy = toPdfY(fyMm);
      circleOn(0, cx, cy, rMm * fitScale, 0.7);
      const isHidden = feat.kind !== 'boss';
      const txL = toPdfX(tv.x + (Number(feat.x) || 0) * pdfUnitFactor * pdfScaleRatio - rMm);
      const txR = toPdfX(tv.x + (Number(feat.x) || 0) * pdfUnitFactor * pdfScaleRatio + rMm);
      lineOn(0, txL, toPdfY(tv.y, tv.h), txL, toPdfY(tv.y), 0.45, isHidden);
      lineOn(0, txR, toPdfY(tv.y, tv.h), txR, toPdfY(tv.y), 0.45, isHidden);
      const syT = toPdfY(sv.y + sv.h - (Number(feat.y) || 0) * pdfUnitFactor * pdfScaleRatio - rMm);
      const syB = toPdfY(sv.y + sv.h - (Number(feat.y) || 0) * pdfUnitFactor * pdfScaleRatio + rMm);
      lineOn(0, toPdfX(sv.x), syT, toPdfX(sv.x + sv.w), syT, 0.45, isHidden);
      lineOn(0, toPdfX(sv.x), syB, toPdfX(sv.x + sv.w), syB, 0.45, isHidden);
    } else if (feat.kind === 'slot' && typeof feat.width === 'number' && feat.width > 0 && typeof feat.height === 'number' && feat.height > 0) {
      const swMm = feat.width * pdfUnitFactor * pdfScaleRatio;
      const shMm = feat.height * pdfUnitFactor * pdfScaleRatio;
      rectOn(0, toPdfX(fxMm - swMm / 2), toPdfY(fyMm - shMm / 2, shMm), swMm * fitScale, shMm * fitScale, 0.7);
    }
  }

  // Draw stacked dimension callout lines (extension lines, dimension lines, end ticks, and labels) on Page 1 schematic
  if (dimGeom.items.length > 0) {
    const dimFontSize = Math.max(5.5, Math.min(6.8, 4.8 * fitScale));
    pages[0].push('0.25 G 0.15 g');
    for (const item of dimGeom.items) {
      if (item.isHorizontal) {
        const px1 = toPdfX(item.x1);
        const px2 = toPdfX(item.x2);
        const extStartY = toPdfY(item.v.y + item.v.h + 1.5);
        const extEndY = toPdfY(item.dimY + 2.0);
        const dimY = toPdfY(item.dimY);
        lineOn(0, px1, extStartY, px1, extEndY, 0.4, false);
        lineOn(0, px2, extStartY, px2, extEndY, 0.4, false);
        lineOn(0, px1, dimY, px2, dimY, 0.5, false);
        dimTickOn(0, px1, dimY);
        dimTickOn(0, px2, dimY);
        centeredTxtOn(0, (px1 + px2) / 2, dimY + 2.2, dimFontSize, 'F1', item.label);
      } else {
        const py1 = toPdfY(item.y1);
        const py2 = toPdfY(item.y2);
        const extStartX = toPdfX(item.v.x + item.v.w + 1.5);
        const extEndX = toPdfX(item.dimX + 2.0);
        const dimX = toPdfX(item.dimX);
        lineOn(0, extStartX, py1, extEndX, py1, 0.4, false);
        lineOn(0, extStartX, py2, extEndX, py2, 0.4, false);
        lineOn(0, dimX, py1, dimX, py2, 0.5, false);
        dimTickOn(0, dimX, py1);
        dimTickOn(0, dimX, py2);
        rotatedTxtOn(0, dimX - 2.2, (py1 + py2) / 2, dimFontSize, 'F1', item.label);
      }
    }
    pages[0].push('0 G 0 g');
  }

  // Lower-right Title Block + Lint Status on Page 1
  const tbX = 452;
  const tbY = 40;
  const tbW = pageW - 452 - 36;
  const tbH = 92;
  rectOn(0, tbX, tbY, tbW, tbH, 1.0);
  txtOn(0, tbX + 8, tbY + 74, 10, 'F2', p.part_number + '  ' + p.revision + '  -  ' + p.title);
  txtOn(0, tbX + 8, tbY + 58, 8.5, 'F1', 'AUTHOR: ' + p.author + '   CHECKER: ' + p.checker + '   DATE: ' + p.date);
  txtOn(0, tbX + 8, tbY + 44, 8.5, 'F1', 'PROJECTION: ' + s.projection + '   SCALE: ' + s.scale + '   SHEET ' + p.sheet_index + ' OF ' + p.sheet_count);
  txtOn(0, tbX + 8, tbY + 28, 8.5, 'F2', 'COMPLIANCE LINT: ' + (lintResult.ok ? 'PASS (0 ERRORS)' : 'DRAFT (' + lintResult.errors.length + ' ERRORS)') + (draftWatermark ? ' [WATERMARKED DRAFT]' : ''));
  txtOn(0, tbX + 8, tbY + 12, 8, 'F1', 'COMPOSED STANDARD: open-drafting-standard (sections S1, S2, S4, S5, S6)');

  // Continuation page writer (never drops any requirement when Page 1 space fills)
  let contPageIdx = 0;
  let contY = 0;
  const ensureContSpace = (neededPt) => {
    if (contPageIdx === 0 || contY - neededPt < 48) {
      contPageIdx = pages.length;
      pages.push([]);
      drawFrame(contPageIdx, p.title + '  |  CONTINUATION SCHEDULE (PAGE ' + (contPageIdx + 1) + ')');
      contY = pageH - 102;
    }
  };
  const writeContSection = (heading, lines, font = 'F3') => {
    if (lines.length === 0) return;
    ensureContSpace(28);
    txtOn(contPageIdx, 44, contY, 9.5, 'F2', heading);
    contY -= 14;
    for (const line of lines) {
      for (const wrapped of wrapTextLines(line, 118)) {
        ensureContSpace(13);
        txtOn(contPageIdx, 48, contY, 8, font, wrapped);
        contY -= 11.5;
      }
    }
    contY -= 8;
  };

  // Right column on Page 1 with automatic overflow collection (zero silent drops)
  const rx = 452;
  let ry = pageH - 100;
  const floorY = 144;
  const overflowSections = [];
  const writeRightColumnSection = (heading, entries, font = 'F3') => {
    const overflow = [];
    if (ry - 24 < floorY) {
      overflow.push(...entries);
    } else {
      txtOn(0, rx, ry, 9.5, 'F2', heading);
      ry -= 13;
      let spilling = false;
      for (const entry of entries) {
        if (spilling) {
          overflow.push(entry);
          continue;
        }
        const wrapped = wrapTextLines(entry, 72);
        if (ry - wrapped.length * 11 < floorY) {
          spilling = true;
          overflow.push(entry);
          continue;
        }
        for (const wl of wrapped) {
          txtOn(0, rx, ry, 8, font, wl);
          ry -= 11;
        }
      }
      ry -= 8;
    }
    if (overflow.length > 0) overflowSections.push({ heading: heading + ' (CONTINUED)', entries: overflow, font });
  };

  const safeDatums = (Array.isArray(spec.datums) ? spec.datums : []).filter((d) => d && typeof d === 'object');
  const safeFcf = (Array.isArray(spec.fcf) ? spec.fcf : []).filter((fc) => fc && typeof fc === 'object');
  const safeDims = (Array.isArray(spec.dimensions) ? spec.dimensions : []).filter((d) => d && typeof d === 'object');
  const safeFeatures = (Array.isArray(spec.features) ? spec.features : []).filter((ft) => ft && typeof ft === 'object');
  const safeNotes = (Array.isArray(spec.notes) ? spec.notes : []).filter((n) => n !== null && n !== undefined);

  writeRightColumnSection('1. ENVELOPE & DRAFTING PARAMETERS', [
    'Envelope (' + s.units + '): ' + formatMetric(env.width, s.units) + ' W x ' + formatMetric(env.height, s.units) + ' H x ' + formatMetric(env.depth, s.units) + ' D',
    'Sheet: ' + s.size + ' | Tol Class: ' + s.tolerance_class + ' | Font Floor: ' + formatMetric(s.font_height_mm, 'mm') + ' mm',
    'Datums: ' + safeDatums.map((d) => String(d.label || '?') + '=' + String(d.feature || '')).join('; '),
  ]);

  writeRightColumnSection(
    '2. GD&T FEATURE CONTROL FRAMES',
    safeFcf.map((fc) => '[' + (fc.symbol || fc.control) + ' | ' + (fc.diameter_zone ? 'DIA ' : '') + formatMetric(fc.tolerance, s.units) + (fc.modifier ? ' ' + fc.modifier : '') + (Array.isArray(fc.datums) && fc.datums.length ? ' | ' + fc.datums.join(' | ') : '') + '] ' + (fc.applies_to || '')),
  );

  writeRightColumnSection(
    '3. KEY DIMENSIONS & TOLERANCES',
    safeDims.map((d) => {
      const pair = formatTolerancePair(d.tol_plus, d.tol_minus, s.units);
      const tol = d.reference ? '(REF)' : (pair || 'GEN-' + s.tolerance_class);
      return (d.id || 'D') + ' [' + normalizeViewName(d.view) + '/' + String(d.axis || 'x').trim().toLowerCase() + ']: ' + formatMetric(d.nominal, s.units) + ' ' + s.units + ' ' + tol;
    }),
  );

  writeRightColumnSection(
    '4. FEATURE TOLERANCES & SURFACE FINISH',
    safeFeatures.map((feat) => formatFeatureSummaryLine(feat, s.units)),
  );

  // Notes (bottom left of Page 1, overflowing cleanly to continuation page)
  txtOn(0, 44, 152, 9.5, 'F2', 'GENERAL NOTES');
  let ny = 139;
  const overflowNotes = [];
  let spillingNotes = false;
  for (let ni = 0; ni < safeNotes.length; ni++) {
    const noteLine = (ni + 1) + '. ' + String(safeNotes[ni]);
    if (spillingNotes) {
      overflowNotes.push(noteLine);
      continue;
    }
    const wrapped = wrapTextLines(noteLine, 84);
    if (ny - wrapped.length * 10.5 < 38) {
      spillingNotes = true;
      overflowNotes.push(noteLine);
      continue;
    }
    for (const wl of wrapped) {
      txtOn(0, 44, ny, 8, 'F1', wl);
      ny -= 10.5;
    }
  }
  if (overflowNotes.length > 0) {
    overflowSections.push({ heading: 'GENERAL NOTES (CONTINUED)', entries: overflowNotes, font: 'F1' });
  }

  for (const sec of overflowSections) {
    writeContSection(sec.heading, sec.entries, sec.font);
  }

  // Assemble valid multi-page PDF 1.4 objects
  // Obj 1: Catalog, Obj 2: Pages, Obj 3-5: Fonts (F1, F2, F3), then pairs of (Page, ContentStream)
  const objects = [];
  const pageObjNums = [];
  for (let pi = 0; pi < pages.length; pi++) {
    pageObjNums.push(6 + pi * 2);
  }
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push('2 0 obj\n<< /Type /Pages /Kids [' + pageObjNums.map((n) => n + ' 0 R').join(' ') + '] /Count ' + pages.length + ' >>\nendobj\n');
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  objects.push('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n');
  objects.push('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n');
  for (let pi = 0; pi < pages.length; pi++) {
    const pNum = 6 + pi * 2;
    const cNum = pNum + 1;
    const stream = pages[pi].join('\n') + '\n';
    const streamBytes = Buffer.byteLength(stream, 'utf8');
    objects.push(pNum + ' 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pageW + ' ' + pageH + '] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ' + cNum + ' 0 R >>\nendobj\n');
    objects.push(cNum + ' 0 obj\n<< /Length ' + streamBytes + ' >>\nstream\n' + stream + 'endstream\nendobj\n');
  }

  const chunks = ['%PDF-1.4\n'];
  const offsets = [0];
  let bytePos = Buffer.byteLength(chunks[0], 'utf8');

  for (const obj of objects) {
    offsets.push(bytePos);
    chunks.push(obj);
    bytePos += Buffer.byteLength(obj, 'utf8');
  }
  const xrefPos = bytePos;
  let xref = 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  const trailer = 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n';
  chunks.push(xref, trailer);
  return Buffer.from(chunks.join(''), 'utf8');
}

export function buildSpecSheet(spec, outDir, { forceDraft = false, sourcePath = null } = {}) {
  const absOut = path.resolve(outDir);
  const sym = hasSymlinkComponent(absOut);
  if (sym) {
    return { ok: false, code: 'SS_PATH_UNSAFE', error: 'Refusing symlinked --out path: ' + sym };
  }
  const lint = lintSpec(spec);
  if (!lint.ok && !forceDraft) {
    return {
      ok: false,
      code: 'SS_LINT_FAILED',
      error: 'Component spec failed deterministic lint (' + lint.errors.length + ' error(s)); fix errors before building or pass --force-draft.',
      lint,
    };
  }
  const rawPart = String(spec?.part?.part_number || 'spec-sheet').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const slug = SAFE_SLUG_RE.test(rawPart) ? rawPart : 'spec-sheet';
  fs.mkdirSync(absOut, { recursive: true });
  const svgPath = path.join(absOut, slug + '.svg');
  const pdfPath = path.join(absOut, slug + '.pdf');
  const lintPath = path.join(absOut, slug + '.lint.json');

  if (sourcePath) {
    const absSrc = path.resolve(sourcePath);
    const canon = (fp) => {
      try {
        return path.join(fs.realpathSync(path.dirname(fp)), path.basename(fp));
      } catch {
        return path.resolve(fp);
      }
    };
    const canonSrc = canon(absSrc);
    for (const target of [svgPath, pdfPath, lintPath]) {
      if (absSrc === target || canonSrc === canon(target)) {
        return {
          ok: false,
          code: 'SS_PATH_COLLISION',
          error: 'Refusing to overwrite input spec file with generated artifact: ' + absSrc,
        };
      }
    }
  }

  const draftWatermark = !lint.ok && forceDraft;
  const svg = renderSvg(spec, lint.layout, { draftWatermark });
  const pdf = renderPdf(spec, lint.layout, lint, { draftWatermark });
  const units = spec.sheet?.units ?? 'mm';
  const datumsRendered = resolveDatumPlacements(spec, lint.layout).map((d) => ({
    label: d.label,
    view: d.view,
    placement: d.placement,
  }));
  const featuresSummary = (Array.isArray(spec.features) ? spec.features : [])
    .filter((feat) => feat && typeof feat === 'object')
    .map((feat) => ({
      id: feat.id ?? null,
      label: feat.label ?? null,
      kind: feat.kind ?? null,
      critical: Boolean(feat.critical),
      nominal: formatFeatureNominal(feat, units),
      tolerance: formatTolerancePair(feat.tol_plus, feat.tol_minus, units) || null,
      ra_um: typeof feat.ra_um === 'number' ? feat.ra_um : null,
    }));
  const lintReport = {
    schema_version: 1,
    part_number: spec.part?.part_number ?? null,
    ok: lint.ok,
    draft_watermark: draftWatermark,
    error_count: lint.errors.length,
    warning_count: lint.warnings.length,
    errors: lint.errors,
    warnings: lint.warnings,
    features_summary: featuresSummary,
    datums_rendered: datumsRendered,
    dimensions_rendered: Array.isArray(spec.dimensions) ? spec.dimensions.filter((d) => d && typeof d === 'object').length : 0,
    layout: lint.layout,
    next_step: 'Open ' + slug + '.svg (or rasterized PNG) in a vision reader and inspect all 5 visual review criteria before delivery.',
  };

  const lockPath = path.join(absOut, '.' + slug + '.build.lock');
  try {
    writeStagedBundle([
      { filePath: svgPath, content: svg },
      { filePath: pdfPath, content: pdf },
      { filePath: lintPath, content: JSON.stringify(lintReport, null, 2) + '\n' },
    ], lockPath);
  } catch (err) {
    return {
      ok: false,
      code: 'SS_IO_ERROR',
      error: 'Failed to publish spec-sheet artifacts: ' + (err?.message || String(err)),
    };
  }

  return {
    ok: true,
    code: draftWatermark ? 'OK_DRAFT' : 'OK',
    slug,
    artifacts: { svg: svgPath, pdf: pdfPath, lint: lintPath },
    lint: { ok: lint.ok, error_count: lint.errors.length, warning_count: lint.warnings.length },
  };
}

export function runCli(argv = process.argv.slice(2)) {
  const json = argv.includes('--json');
  const forceDraft = argv.includes('--force-draft');
  const forceOverwrite = argv.includes('--force');
  try {
    if (argv.includes('--help') || argv.includes('-h') || argv.length === 0) {
      return { status: 0, stdout: USAGE + '\n', stderr: '' };
    }
    const cmd = argv[0];
    let outDir = null;
    const positional = [];
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === '--json' || a === '--force-draft' || a === '--force') continue;
      if (a === '--out') {
        const next = argv[++i];
        if (!next || next.startsWith('-')) {
          return { status: 2, stdout: json ? JSON.stringify({ ok: false, code: 'SS_USAGE', error: '--out requires a directory path.' }) + '\n' : '', stderr: json ? '' : '--out requires a directory path.\n' };
        }
        outDir = next;
        continue;
      }
      if (a.startsWith('-')) {
        return { status: 2, stdout: json ? JSON.stringify({ ok: false, code: 'SS_USAGE', error: 'Unknown flag: ' + a }) + '\n' : '', stderr: json ? '' : 'Unknown flag: ' + a + '\n' + USAGE + '\n' };
      }
      positional.push(a);
    }

    if (cmd === 'init') {
      if (positional.length !== 1) {
        return { status: 2, stdout: json ? JSON.stringify({ ok: false, code: 'SS_USAGE', error: 'init requires exactly one <out-spec.json> path.' }) + '\n' : '', stderr: json ? '' : 'init requires exactly one <out-spec.json> path.\n' };
      }
      const target = path.resolve(positional[0]);
      const sym = hasSymlinkComponent(target);
      if (sym) {
        const payload = { ok: false, code: 'SS_PATH_UNSAFE', error: 'Refusing symlinked path: ' + sym };
        return { status: 1, stdout: json ? JSON.stringify(payload, null, 2) + '\n' : '', stderr: json ? '' : payload.error + '\n' };
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const content = JSON.stringify(sampleSpec(), null, 2) + '\n';
      if (forceOverwrite) {
        writeAtomic(target, content);
      } else {
        try {
          fs.writeFileSync(target, content, { flag: 'wx' });
        } catch (err) {
          if (err?.code === 'EEXIST') {
            const payload = { ok: false, code: 'SS_FILE_EXISTS', error: 'Refusing to overwrite existing spec file: ' + target + ' (pass --force to overwrite).' };
            return { status: 1, stdout: json ? JSON.stringify(payload, null, 2) + '\n' : '', stderr: json ? '' : payload.error + '\n' };
          }
          throw err;
        }
      }
      const payload = { ok: true, command: 'init', path: target };
      return { status: 0, stdout: json ? JSON.stringify(payload, null, 2) + '\n' : 'Wrote sample spec to ' + target + '\n', stderr: '' };
    }

    if (cmd === 'lint') {
      if (positional.length !== 1) {
        return { status: 2, stdout: json ? JSON.stringify({ ok: false, code: 'SS_USAGE', error: 'lint requires exactly one <spec.json> path.' }) + '\n' : '', stderr: json ? '' : 'lint requires exactly one <spec.json> path.\n' };
      }
      const loaded = readRegularJsonFile(positional[0]);
      if (!loaded.ok) {
        return { status: 1, stdout: json ? JSON.stringify(loaded, null, 2) + '\n' : '', stderr: json ? '' : loaded.error + '\n' };
      }
      const res = lintSpec(loaded.data);
      const out = { ok: res.ok, command: 'lint', error_count: res.errors.length, warning_count: res.warnings.length, errors: res.errors, warnings: res.warnings };
      if (json) return { status: res.ok ? 0 : 1, stdout: JSON.stringify(out, null, 2) + '\n', stderr: '' };
      const lines = [(res.ok ? 'PASS' : 'FAIL') + ': ' + res.errors.length + ' error(s), ' + res.warnings.length + ' warning(s)'];
      for (const f of [...res.errors, ...res.warnings]) lines.push('  [' + f.severity + '] ' + f.code + ' (' + f.field + '): ' + f.message + ' | fix: ' + f.fix);
      return { status: res.ok ? 0 : 1, stdout: lines.join('\n') + '\n', stderr: '' };
    }

    if (cmd === 'build') {
      if (positional.length !== 1 || !outDir) {
        return { status: 2, stdout: json ? JSON.stringify({ ok: false, code: 'SS_USAGE', error: 'build requires <spec.json> and --out <dir>.' }) + '\n' : '', stderr: json ? '' : 'build requires <spec.json> and --out <dir>.\n' };
      }
      const loaded = readRegularJsonFile(positional[0]);
      if (!loaded.ok) {
        return { status: 1, stdout: json ? JSON.stringify(loaded, null, 2) + '\n' : '', stderr: json ? '' : loaded.error + '\n' };
      }
      const res = buildSpecSheet(loaded.data, outDir, { forceDraft, sourcePath: positional[0] });
      if (json) return { status: res.ok ? 0 : 1, stdout: JSON.stringify(res, null, 2) + '\n', stderr: '' };
      if (!res.ok) return { status: 1, stdout: '', stderr: res.error + '\n' };
      return { status: 0, stdout: 'Built ' + res.artifacts.svg + ', ' + res.artifacts.pdf + ', and ' + res.artifacts.lint + '\n', stderr: '' };
    }

    return { status: 2, stdout: json ? JSON.stringify({ ok: false, code: 'SS_USAGE', error: 'Unknown subcommand: ' + cmd }) + '\n' : '', stderr: json ? '' : 'Unknown subcommand: ' + cmd + '\n' + USAGE + '\n' };
  } catch (err) {
    const payload = { ok: false, code: 'SS_UNEXPECTED', error: err?.message || String(err) };
    return { status: 1, stdout: json ? JSON.stringify(payload, null, 2) + '\n' : '', stderr: json ? '' : payload.error + '\n' };
  }
}

function isMainScript() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(SCRIPT_FILE);
  } catch {
    return path.resolve(process.argv[1]) === SCRIPT_FILE;
  }
}

if (isMainScript()) {
  const res = runCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.status);
}
