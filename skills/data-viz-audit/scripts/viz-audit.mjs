#!/usr/bin/env node
// Pure-Node deterministic chart and visualization spec auditor for Vega-Lite JSON,
// SVG charts, and HTML chart embeds. Catches truncated y-axis distortion, dual-axis
// traps, missing titles/axis labels/units, overplotting, label overlap, and
// colorblind-unsafe palettes (Vienot 1999 deuteranopia/protanopia CIE Lab delta-E).

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT_CODES,
  SkillError,
  makeErrorCode,
  runCli,
  writeFileAtomic,
  writeJsonAtomic,
} from "../../../lib/skill-cli.mjs";

export const SKILL = "data-viz-audit";
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

export const DEFAULT_CONFIG = Object.freeze({
  max_points: 500,
  max_categories: 30,
  max_series: 8,
  min_cb_delta_e: 12,
  min_text_contrast: 4.5,
  require_units: true,
});

const SEVERITY_RANK = Object.freeze({ info: 0, low: 1, medium: 2, high: 3 });

const UNSAFE_SCHEMES = new Set([
  "rainbow",
  "jet",
  "hsv",
  "redgreen",
  "redyellowgreen",
  "rdylgn",
  "ryg",
]);

const NAMED_COLORS = Object.freeze({
  red: [255, 0, 0],
  crimson: [220, 20, 60],
  darkred: [139, 0, 0],
  green: [0, 128, 0],
  lime: [0, 255, 0],
  forestgreen: [34, 139, 34],
  darkgreen: [0, 100, 0],
  blue: [0, 0, 255],
  navy: [0, 0, 128],
  royalblue: [65, 105, 225],
  steelblue: [70, 130, 180],
  orange: [255, 165, 0],
  darkorange: [255, 140, 0],
  yellow: [255, 255, 0],
  gold: [255, 215, 0],
  purple: [128, 0, 128],
  magenta: [255, 0, 255],
  cyan: [0, 255, 255],
  teal: [0, 128, 128],
  brown: [165, 42, 42],
  pink: [255, 192, 203],
  black: [0, 0, 0],
  white: [255, 255, 255],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  lightgray: [211, 211, 211],
  lightgrey: [211, 211, 211],
  darkgray: [169, 169, 169],
  silver: [192, 192, 192],
});

const UNIT_HINT_RE = /(?:[%$€£¥]|\b(?:usd|eur|gbp|ms|sec|seconds?|min|minutes?|hrs?|hours?|days?|weeks?|months?|years?|kb|mb|gb|tb|bytes?|km|mi|m|cm|mm|kg|lb|lbs|deg|°[cf]|celsius|fahrenheit|hz|ghz|bps|mbps|req\/s|rps|qps|ppm|count|users?|orders?|rows?|items?|sessions?|events?|visits?|clicks?|rate|ratio|share|pct|percent|percentage|index|score|points?|ratio|multiple|x)\b|\([^)]{1,24}\))/i;

function vizError(reason, message, opts = {}) {
  return new SkillError(makeErrorCode("VIZ", reason), message, {
    skill: SKILL,
    exitCode: opts.exitCode ?? EXIT_CODES.USAGE,
    side_effects: "none",
    retries_safe: 0,
    fix: opts.fix || "Check the chart file path and flags, then rerun.",
    context: opts.context || {},
  });
}

// ---------- Color Math: sRGB -> Vienot 1999 CVD Simulation -> CIE Lab Delta-E ----------

export function parseColor(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (!s || s === "none" || s === "transparent" || s.startsWith("url(")) return null;
  if (Object.hasOwn(NAMED_COLORS, s)) return [...NAMED_COLORS[s]];
  let m;
  if ((m = /^#([0-9a-f]{3})$/.exec(s))) {
    return [
      parseInt(m[1][0] + m[1][0], 16),
      parseInt(m[1][1] + m[1][1], 16),
      parseInt(m[1][2] + m[1][2], 16),
    ];
  }
  if ((m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(s))) {
    return [
      parseInt(m[1].slice(0, 2), 16),
      parseInt(m[1].slice(2, 4), 16),
      parseInt(m[1].slice(4, 6), 16),
    ];
  }
  if ((m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/.exec(s))) {
    return [
      Math.min(255, Number(m[1])),
      Math.min(255, Number(m[2])),
      Math.min(255, Number(m[3])),
    ];
  }
  return null;
}

export function rgbToHex([r, g, b]) {
  return "#" + [r, g, b].map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, "0")).join("");
}

function srgbToLinear(c) {
  const x = c / 255;
  return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

function linearToSrgb(u) {
  const cl = Math.max(0, Math.min(1, u));
  const v = cl <= 0.0031308 ? 12.92 * cl : 1.055 * Math.pow(cl, 1 / 2.4) - 0.055;
  return Math.round(v * 255);
}

// Vienot, Brettel & Mollon (1999) linear-sRGB simulation matrices for dichromacy
const CVD_MATRICES = Object.freeze({
  deuteranopia: [
    [0.29275, 0.70725, 0.0],
    [0.29275, 0.70725, 0.0],
    [-0.02234, 0.02234, 1.0],
  ],
  protanopia: [
    [0.11238, 0.88762, 0.0],
    [0.11238, 0.88762, 0.0],
    [0.00401, -0.00401, 1.0],
  ],
});

export function simulateCvd(rgb, type) {
  const [lr, lg, lb] = rgb.map(srgbToLinear);
  const M = CVD_MATRICES[type];
  const r2 = M[0][0] * lr + M[0][1] * lg + M[0][2] * lb;
  const g2 = M[1][0] * lr + M[1][1] * lg + M[1][2] * lb;
  const b2 = M[2][0] * lr + M[2][1] * lg + M[2][2] * lb;
  return [linearToSrgb(r2), linearToSrgb(g2), linearToSrgb(b2)];
}

export function rgbToLab(rgb) {
  const [r, g, b] = rgb.map(srgbToLinear);
  // sRGB D65 -> XYZ
  const X = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
  const Y = (0.2126729 * r + 0.7151522 * g + 0.0721750 * b) / 1.00000;
  const Z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X);
  const fy = f(Y);
  const fz = f(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function deltaE76(lab1, lab2) {
  const dl = lab1[0] - lab2[0];
  const da = lab1[1] - lab2[1];
  const db = lab1[2] - lab2[2];
  return Math.sqrt(dl * dl + da * da + db * db);
}

function relativeLuminance(rgb) {
  const [r, g, b] = rgb.map(srgbToLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(rgb1, rgb2) {
  const l1 = relativeLuminance(rgb1);
  const l2 = relativeLuminance(rgb2);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

export const DEFAULT_MAX_PALETTE_COLORS = 64;
export const DEFAULT_MAX_PALETTE_PAIR_CHECKS = 2016;
export const DEFAULT_MAX_PALETTE_COLLISIONS = 50;

export function auditPaletteColors(
  rawColors,
  {
    minCbDeltaE = DEFAULT_CONFIG.min_cb_delta_e,
    maxColors = DEFAULT_MAX_PALETTE_COLORS,
    maxPairChecks = DEFAULT_MAX_PALETTE_PAIR_CHECKS,
    maxCollisions = DEFAULT_MAX_PALETTE_COLLISIONS,
  } = {}
) {
  // Keep distinct chromatic series colors (skip white/black/low-chroma grays) within strict bounds
  const seenRaw = new Set();
  const unique = new Map();
  let totalChromaticColors = 0;
  let paletteTruncated = false;
  for (const rc of rawColors) {
    if (typeof rc !== "string") continue;
    const key = rc.trim().toLowerCase();
    if (!key || seenRaw.has(key)) continue;
    seenRaw.add(key);
    const rgb = parseColor(key);
    if (!rgb) continue;
    const lab = rgbToLab(rgb);
    const chroma = Math.sqrt(lab[1] * lab[1] + lab[2] * lab[2]);
    if (chroma < 10) continue; // neutral gray/black/white
    const hex = rgbToHex(rgb);
    if (!unique.has(hex)) {
      totalChromaticColors += 1;
      if (unique.size < maxColors) {
        unique.set(hex, { hex, rgb, lab });
      } else {
        paletteTruncated = true;
      }
    }
  }
  const palette = [...unique.values()];
  const collisions = [];
  let pairChecks = 0;
  let pairLimitHit = false;
  let collisionsTruncated = false;
  outer: for (let i = 0; i < palette.length; i += 1) {
    for (let j = i + 1; j < palette.length; j += 1) {
      if (pairChecks >= maxPairChecks) {
        pairLimitHit = true;
        break outer;
      }
      pairChecks += 1;
      const a = palette[i];
      const b = palette[j];
      const normalDe = deltaE76(a.lab, b.lab);
      if (normalDe < 8) continue; // intentionally near-identical shades
      for (const cvd of ["deuteranopia", "protanopia"]) {
        const sa = rgbToLab(simulateCvd(a.rgb, cvd));
        const sb = rgbToLab(simulateCvd(b.rgb, cvd));
        const de = deltaE76(sa, sb);
        if (de < minCbDeltaE) {
          if (collisions.length >= maxCollisions) {
            collisionsTruncated = true;
            break outer;
          }
          collisions.push({
            color_a: a.hex,
            color_b: b.hex,
            cvd_type: cvd,
            normal_delta_e: Number(normalDe.toFixed(2)),
            simulated_delta_e: Number(de.toFixed(2)),
          });
          break;
        }
      }
    }
  }
  const incomplete = paletteTruncated || pairLimitHit || collisionsTruncated;
  return {
    palette: palette.map((p) => p.hex),
    collisions,
    audited_colors: palette.length,
    total_chromatic_colors: totalChromaticColors,
    pair_checks: pairChecks,
    incomplete,
    palette_truncated: paletteTruncated,
    pair_limit_hit: pairLimitHit,
    collisions_truncated: collisionsTruncated,
  };
}

// ---------- Vega-Lite Spec Auditor ----------

function markTypeOf(spec) {
  if (!spec || !spec.mark) return null;
  if (typeof spec.mark === "string") return spec.mark.toLowerCase();
  if (typeof spec.mark === "object" && typeof spec.mark.type === "string") return spec.mark.type.toLowerCase();
  return null;
}

function mergeVegaEncodings(parentEnc, childEnc) {
  if (!parentEnc && !childEnc) return undefined;
  if (!parentEnc) return childEnc;
  if (!childEnc) return { ...parentEnc };
  const merged = { ...parentEnc };
  for (const [ch, def] of Object.entries(childEnc)) {
    if (
      def && typeof def === "object" && !Array.isArray(def) &&
      parentEnc[ch] && typeof parentEnc[ch] === "object" && !Array.isArray(parentEnc[ch])
    ) {
      merged[ch] = {
        ...parentEnc[ch],
        ...def,
        ...(parentEnc[ch].scale || def.scale
          ? { scale: { ...(parentEnc[ch].scale || {}), ...(def.scale || {}) } }
          : {}),
      };
    } else {
      merged[ch] = def;
    }
  }
  return merged;
}

function collectVegaLayers(spec) {
  const layers = [];
  const walk = (node, inheritedData, inheritedEncoding) => {
    if (!node || typeof node !== "object") return;
    const data = node.data ?? inheritedData;
    const encoding = mergeVegaEncodings(inheritedEncoding, node.encoding);
    const hasChildren =
      (Array.isArray(node.layer) && node.layer.length > 0) ||
      (Array.isArray(node.hconcat) && node.hconcat.length > 0) ||
      (Array.isArray(node.vconcat) && node.vconcat.length > 0) ||
      (Array.isArray(node.concat) && node.concat.length > 0) ||
      Boolean(node.spec && typeof node.spec === "object");
    if (node.mark || (encoding && !hasChildren)) {
      layers.push({ ...node, data, ...(encoding ? { encoding } : {}) });
    }
    if (Array.isArray(node.layer)) {
      for (const child of node.layer) walk(child, data, encoding);
    }
    for (const key of ["hconcat", "vconcat", "concat"]) {
      if (Array.isArray(node[key])) {
        for (const child of node[key]) walk(child, data, undefined);
      }
    }
    if (node.spec && typeof node.spec === "object") walk(node.spec, data, encoding);
  };
  walk(spec, spec?.data, undefined);
  return layers;
}

export function auditVegaLite(spec, config = DEFAULT_CONFIG, findings = []) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw vizError("INVALID_SPEC", "Vega-Lite specification must be a JSON object.");
  }

  // 1. Missing title
  const titleText = typeof spec.title === "string" ? spec.title.trim() : (typeof spec.title?.text === "string" ? spec.title.text.trim() : "");
  if (!titleText) {
    findings.push({
      rule_id: "viz/missing-title",
      severity: "medium",
      message: "Chart is missing a descriptive top-level title.",
      fix: "Add a clear title stating what metric, scope, and time period the chart shows.",
    });
  }

  // 2. Dual-axis trap
  if (spec.resolve?.scale?.y === "independent") {
    findings.push({
      rule_id: "viz/dual-axis",
      severity: "high",
      message: "Dual independent y-axes detected (resolve.scale.y: 'independent'), which can create arbitrary visual correlations.",
      fix: "Split into aligned small multiples (vconcat) or normalize both series onto a shared y-axis.",
    });
  }

  const layers = collectVegaLayers(spec);
  const allColors = [];
  const checkedAxes = { x: false, y: false };

  for (const layer of layers) {
    const mType = markTypeOf(layer);
    const enc = layer.encoding || {};
    const yEnc = enc.y;
    const xEnc = enc.x;
    const rows = Array.isArray(layer.data?.values) ? layer.data.values : [];

    // 3. Truncated y-axis on bar/area/column charts
    if (yEnc && ["bar", "area", "rect"].includes(mType || "")) {
      const zeroFlag = yEnc.scale?.zero;
      const domain = Array.isArray(yEnc.scale?.domain) ? yEnc.scale.domain : null;
      const domainTruncated = domain && domain.length === 2
        && typeof domain[0] === "number" && typeof domain[1] === "number"
        && ((domain[0] > 0 && domain[1] > 0) || (domain[0] < 0 && domain[1] < 0));

      if (zeroFlag === false || domainTruncated) {
        let distortion = null;
        if (domainTruncated && rows.length && yEnc.field) {
          const vals = rows.map((r) => Number(r[yEnc.field])).filter(Number.isFinite);
          if (vals.length >= 2) {
            const minV = Math.min(...vals);
            const maxV = Math.max(...vals);
            const trueRatio = minV > 0 ? maxV / minV : null;
            const visRatio = (maxV - domain[0]) / Math.max(1e-9, minV - domain[0]);
            if (trueRatio && Number.isFinite(visRatio)) {
              distortion = Number((visRatio / trueRatio).toFixed(2));
            }
          }
        }
        findings.push({
          rule_id: "viz/truncated-y-axis",
          severity: "high",
          message: "Truncated y-axis on '" + mType + "' chart distorts bar/area length comparisons"
            + (domainTruncated ? " (domain starts at " + domain[0] + ")" : " (scale.zero: false)") + ".",
          ...(distortion !== null ? { distortion_factor: distortion } : {}),
          fix: "Start bar and area y-axes at zero (scale.zero: true) or switch to a dot/line plot with an explicit baseline note.",
        });
      }
    }

    // 4. Missing axis labels and missing units
    for (const axisKey of ["x", "y"]) {
      const aEnc = enc[axisKey];
      if (!aEnc || checkedAxes[axisKey]) continue;
      checkedAxes[axisKey] = true;
      const explicitNull = aEnc.axis === null || aEnc.axis?.title === null || aEnc.axis?.title === "" || aEnc.title === null || aEnc.title === "";
      const label = aEnc.axis?.title ?? aEnc.title ?? aEnc.field ?? "";
      const labelStr = typeof label === "string" ? label.trim() : "";
      if (explicitNull || !labelStr || /^[xy]$|^val(?:ue)?\d*$/i.test(labelStr)) {
        findings.push({
          rule_id: "viz/missing-axis-label",
          severity: "high",
          axis: axisKey,
          message: "Axis '" + axisKey + "' is missing a meaningful human-readable label.",
          fix: "Set encoding." + axisKey + ".title to a clear metric name with units.",
        });
      } else if (
        config.require_units
        && (aEnc.type === "quantitative" || aEnc.aggregate)
        && !UNIT_HINT_RE.test(labelStr)
        && !UNIT_HINT_RE.test(titleText)
      ) {
        findings.push({
          rule_id: "viz/missing-units",
          severity: "medium",
          axis: axisKey,
          label: labelStr,
          message: "Quantitative axis '" + axisKey + "' ('" + labelStr + "') does not state units.",
          fix: "Include explicit units in the axis title or chart title (e.g. 'Revenue (USD)' or 'Latency (ms)').",
        });
      }
    }

    // 5. Overplotting / dense categories / series clutter
    if (rows.length > 0) {
      if (["point", "circle", "square", "tick"].includes(mType || "")) {
        const markOpacity = typeof layer.mark === "object" ? (layer.mark.opacity ?? layer.mark.fillOpacity) : undefined;
        const encOpacity = enc.opacity?.value;
        const effOpacity = markOpacity ?? encOpacity ?? 1;
        const hasBinning = Boolean(xEnc?.bin || yEnc?.bin || xEnc?.aggregate || yEnc?.aggregate);
        if (rows.length > config.max_points && effOpacity >= 0.7 && !hasBinning) {
          findings.push({
            rule_id: "viz/overplotting",
            severity: "medium",
            points: rows.length,
            opacity: effOpacity,
            message: "Scatter/point chart plots " + rows.length + " opaque points (opacity=" + effOpacity + " > 0.7) without binning or aggregation.",
            fix: "Lower point opacity (<= 0.4), bin/hexbin points, or aggregate summary intervals.",
          });
        }
      }
      if (mType === "bar" && xEnc?.field && (xEnc.type === "nominal" || xEnc.type === "ordinal")) {
        const cats = new Set(rows.map((r) => String(r[xEnc.field] ?? "")));
        if (cats.size > config.max_categories) {
          findings.push({
            rule_id: "viz/overplotting",
            severity: "medium",
            categories: cats.size,
            message: "Bar chart displays " + cats.size + " categories (limit " + config.max_categories + "), causing visual clutter.",
            fix: "Group tail categories into 'Other', filter to top-N, or use a horizontal sorted dot plot.",
          });
        }
      }
      if (enc.color?.field) {
        const series = new Set(rows.map((r) => String(r[enc.color.field] ?? "")));
        if (series.size > config.max_series) {
          findings.push({
            rule_id: "viz/overplotting",
            severity: "medium",
            series: series.size,
            message: "Chart encodes " + series.size + " color series (limit " + config.max_series + "), reducing legibility.",
            fix: "Facet into small multiples or highlight key series against muted gray context lines.",
          });
        }
      }
    }

    // 6. Colorblind palette check
    const colorScale = enc.color?.scale;
    if (colorScale) {
      const schemeName = typeof colorScale.scheme === "string" ? colorScale.scheme : colorScale.scheme?.name;
      if (schemeName && UNSAFE_SCHEMES.has(schemeName.toLowerCase())) {
        findings.push({
          rule_id: "viz/colorblind-palette",
          severity: "high",
          scheme: schemeName,
          message: "Color scheme '" + schemeName + "' is not colorblind-safe or perceptually uniform.",
          fix: "Switch to a colorblind-safe palette (e.g. Okabe-Ito, viridis, cividis, or tableau10).",
        });
      }
      if (Array.isArray(colorScale.range)) {
        for (const c of colorScale.range) if (typeof c === "string") allColors.push(c);
      }
    }
    if (typeof enc.color?.value === "string") allColors.push(enc.color.value);
    if (typeof layer.mark === "object" && typeof layer.mark.color === "string") allColors.push(layer.mark.color);
  }

  if (allColors.length >= 2) {
    const palAudit = auditPaletteColors(allColors, { minCbDeltaE: config.min_cb_delta_e });
    for (const col of palAudit.collisions) {
      findings.push({
        rule_id: "viz/colorblind-palette",
        severity: "high",
        pair: [col.color_a, col.color_b],
        cvd_type: col.cvd_type,
        simulated_delta_e: col.simulated_delta_e,
        message: "Palette colors " + col.color_a + " and " + col.color_b + " collapse under " + col.cvd_type + " (simulated deltaE=" + col.simulated_delta_e + " < " + config.min_cb_delta_e + ").",
        fix: "Replace colliding colors with a CVD-safe palette such as Okabe-Ito (#0072B2, #E69F00, #009E73, #D55E00, #CC79A7).",
      });
    }
    if (palAudit.incomplete) {
      findings.push({
        rule_id: "viz/colorblind-palette-incomplete",
        severity: "medium",
        audited_colors: palAudit.audited_colors,
        total_chromatic_colors: palAudit.total_chromatic_colors,
        pair_checks: palAudit.pair_checks,
        collisions_reported: palAudit.collisions.length,
        palette_truncated: palAudit.palette_truncated,
        collisions_truncated: palAudit.collisions_truncated,
        message: "Colorblind palette audit was bounded (" + palAudit.audited_colors + " of " + palAudit.total_chromatic_colors + " chromatic colors, " + palAudit.pair_checks + " pair checks, " + palAudit.collisions.length + " collisions retained); full pairwise check is incomplete.",
        fix: "Reduce distinct categorical series colors (ideally <= 8) or audit the discrete legend palette separately from continuous fills.",
      });
    }
  }
}

// ---------- SVG Chart Auditor ----------

function parseAttrs(tagStr) {
  const attrs = {};
  const attrRe = /([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = attrRe.exec(tagStr)) !== null) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? "";
  }
  if (attrs.style) {
    for (const decl of attrs.style.split(";")) {
      const idx = decl.indexOf(":");
      if (idx > 0) {
        const k = decl.slice(0, idx).trim().toLowerCase();
        const v = decl.slice(idx + 1).trim();
        if (k && !(k in attrs)) attrs[k] = v;
      }
    }
  }
  return attrs;
}

function parseNumericTick(text) {
  const clean = text.trim().replace(/^[$€£¥]/, "").replace(/[%kKmMbB]$/, "").replaceAll(",", "");
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(clean)) return null;
  const n = Number(clean);
  return Number.isFinite(n) ? n : null;
}

export function auditSvg(svgText, config = DEFAULT_CONFIG, findings = []) {
  const svgOpenMatch = /<svg\b([^>]*)>/i.exec(svgText);
  const svgAttrs = svgOpenMatch ? parseAttrs(svgOpenMatch[1]) : {};
  let svgWidth = Number(svgAttrs.width) || 800;
  let svgHeight = Number(svgAttrs.height) || 500;
  if (svgAttrs.viewbox) {
    const parts = svgAttrs.viewbox.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite)) {
      svgWidth = parts[2];
      svgHeight = parts[3];
    }
  }

  // Extract <title> and <text> elements
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(svgText);
  const textEls = [];
  const textRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  let tm;
  while ((tm = textRe.exec(svgText)) !== null) {
    const attrs = parseAttrs(tm[1]);
    const content = tm[2].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    if (!content) continue;
    const x = Number(attrs.x ?? 0);
    const y = Number(attrs.y ?? 0);
    const fontSize = Number(String(attrs["font-size"] || "12").replace(/[^0-9.]/g, "")) || 12;
    textEls.push({ attrs, content, x, y, fontSize });
  }

  // Extract <rect> and <circle> marks
  const rects = [];
  const rectRe = /<rect\b([^>]*)\/?>/gi;
  let rm;
  while ((rm = rectRe.exec(svgText)) !== null) {
    const a = parseAttrs(rm[1]);
    const w = Number(a.width ?? 0);
    const h = Number(a.height ?? 0);
    const x = Number(a.x ?? 0);
    const y = Number(a.y ?? 0);
    const isBackground = (w >= svgWidth * 0.9 && h >= svgHeight * 0.9) || a.class?.includes("background");
    rects.push({ attrs: a, x, y, w, h, isBackground });
  }

  const circles = [];
  const circleRe = /<(?:circle|ellipse)\b([^>]*)\/?>/gi;
  let cm;
  while ((cm = circleRe.exec(svgText)) !== null) {
    circles.push({ attrs: parseAttrs(cm[1]) });
  }

  // Background color detection
  const bgRect = rects.find((r) => r.isBackground && r.attrs.fill);
  const bgRgb = parseColor(bgRect?.attrs.fill) || [255, 255, 255];

  // Data bars = non-background rects with positive area and not tiny legend swatches
  const dataBars = rects.filter((r) => !r.isBackground && r.w > 2 && r.h > 2 && !(r.w <= 16 && r.h <= 16));

  // Identify numeric tick labels grouped by approximate x-column (vertical axis ticks)
  const numericTexts = textEls
    .map((t) => ({ ...t, num: parseNumericTick(t.content) }))
    .filter((t) => t.num !== null);

  const yAxisCols = [];
  for (const nt of numericTexts) {
    let grp = yAxisCols.find((g) => Math.abs(g.xAvg - nt.x) <= Math.max(25, svgWidth * 0.04));
    if (!grp) {
      grp = { xAvg: nt.x, items: [] };
      yAxisCols.push(grp);
    }
    grp.items.push(nt);
    grp.xAvg = grp.items.reduce((a, b) => a + b.x, 0) / grp.items.length;
  }
  const verticalTickAxes = yAxisCols.filter((g) => {
    if (g.items.length < 3) return false;
    const ys = g.items.map((i) => i.y);
    return (Math.max(...ys) - Math.min(...ys)) > svgHeight * 0.15;
  });

  // 1. Truncated y-axis check on bar charts
  if (dataBars.length >= 2 && verticalTickAxes.length >= 1) {
    const leftAxis = [...verticalTickAxes].sort((a, b) => a.xAvg - b.xAvg)[0];
    const sortedByYDesc = [...leftAxis.items].sort((a, b) => b.y - a.y); // bottom tick has largest SVG y
    const bottomTick = sortedByYDesc[0];
    const topTick = sortedByYDesc[sortedByYDesc.length - 1];
    if (bottomTick && topTick && bottomTick.num > 0 && topTick.num > bottomTick.num) {
      findings.push({
        rule_id: "viz/truncated-y-axis",
        severity: "high",
        baseline_tick: bottomTick.num,
        top_tick: topTick.num,
        message: "SVG bar chart y-axis starts at " + bottomTick.num + " instead of 0, exaggerating bar differences.",
        fix: "Set the y-axis baseline to 0 for bar/column charts.",
      });
    }
  }

  // 2. Dual-axis trap detection in SVG (distinct vertical tick axes on left and right margins)
  if (verticalTickAxes.length >= 2) {
    const sortedAxes = [...verticalTickAxes].sort((a, b) => a.xAvg - b.xAvg);
    const leftmost = sortedAxes[0];
    const rightmost = sortedAxes[sortedAxes.length - 1];
    if (rightmost.xAvg - leftmost.xAvg > svgWidth * 0.45) {
      const leftRange = [Math.min(...leftmost.items.map((i) => i.num)), Math.max(...leftmost.items.map((i) => i.num))];
      const rightRange = [Math.min(...rightmost.items.map((i) => i.num)), Math.max(...rightmost.items.map((i) => i.num))];
      if (leftRange[0] !== rightRange[0] || leftRange[1] !== rightRange[1]) {
        findings.push({
          rule_id: "viz/dual-axis",
          severity: "high",
          left_range: leftRange,
          right_range: rightRange,
          message: "Dual independent y-axes detected in SVG (left [" + leftRange.join("..") + "] vs right [" + rightRange.join("..") + "]).",
          fix: "Split series into vertically stacked small multiples or plot on a shared normalized scale.",
        });
      }
    }
  }

  // 3. Missing title
  const hasTopTitleText = textEls.some((t) =>
    (t.attrs.class && /title/i.test(t.attrs.class))
    || (t.y <= svgHeight * 0.14 && t.fontSize >= 14 && parseNumericTick(t.content) === null && t.content.length >= 4)
  );
  const titleStr = (titleTag?.[1]?.trim() || textEls.find((t) => t.y <= svgHeight * 0.14 && t.fontSize >= 14)?.content || "");
  if (!titleTag?.[1]?.trim() && !hasTopTitleText) {
    findings.push({
      rule_id: "viz/missing-title",
      severity: "medium",
      message: "SVG chart has no <title> element or top heading text.",
      fix: "Add a descriptive chart title at the top of the SVG and in a <title> element.",
    });
  }

  // 4. Missing axis labels / units
  const nonTickTexts = textEls.filter((t) => parseNumericTick(t.content) === null);
  const hasYLabel = nonTickTexts.some((t) =>
    (t.attrs.class && /y[-_]?label|axis[-_]?title/i.test(t.attrs.class))
    || (t.attrs.transform && /rotate/i.test(t.attrs.transform))
    || (t.x <= svgWidth * 0.2 && t.y > svgHeight * 0.14 && t.y < svgHeight * 0.88)
  );
  const hasXLabel = nonTickTexts.some((t) =>
    (t.attrs.class && /x[-_]?label|axis[-_]?title/i.test(t.attrs.class))
    || (t.y >= svgHeight * 0.85 && t.x > svgWidth * 0.15 && t.x < svgWidth * 0.85)
  );
  if ((dataBars.length > 0 || circles.length > 0) && (!hasYLabel || !hasXLabel)) {
    findings.push({
      rule_id: "viz/missing-axis-label",
      severity: "high",
      missing_axes: [...(!hasXLabel ? ["x"] : []), ...(!hasYLabel ? ["y"] : [])],
      message: "SVG chart is missing axis label text for: " + [...(!hasXLabel ? ["x"] : []), ...(!hasYLabel ? ["y"] : [])].join(", ") + ".",
      fix: "Add clear x- and y-axis labels naming the variables and units.",
    });
  } else if (config.require_units && (dataBars.length > 0 || circles.length > 0)) {
    const combinedLabels = nonTickTexts.map((t) => t.content).join(" ") + " " + titleStr;
    if (!UNIT_HINT_RE.test(combinedLabels)) {
      findings.push({
        rule_id: "viz/missing-units",
        severity: "medium",
        message: "SVG chart axis labels and title do not mention measurement units.",
        fix: "Include explicit units (e.g. %, USD, ms, count) on the quantitative axis or title.",
      });
    }
  }

  // 5. Overplotting (opaque dense points or excessive bars) + text label overlap
  if (circles.length > config.max_points) {
    const opaqueCount = circles.filter((c) => {
      const op = Number(c.attrs.opacity ?? c.attrs["fill-opacity"] ?? 1);
      return !Number.isFinite(op) || op >= 0.7;
    }).length;
    if (opaqueCount > config.max_points) {
      findings.push({
        rule_id: "viz/overplotting",
        severity: "medium",
        points: circles.length,
        opaque_points: opaqueCount,
        message: "SVG scatter chart has " + opaqueCount + " opaque points (> " + config.max_points + "), causing severe overplotting.",
        fix: "Reduce point opacity (fill-opacity <= 0.35), bin density, or sample/aggregate points.",
      });
    }
  }
  if (dataBars.length > config.max_categories) {
    findings.push({
      rule_id: "viz/overplotting",
      severity: "medium",
      bars: dataBars.length,
      message: "SVG bar chart draws " + dataBars.length + " bars (> " + config.max_categories + ").",
      fix: "Consolidate smaller categories into 'Other' or split into small multiples.",
    });
  }

  // Estimate <text> label bounding-box collisions (skip rotated labels)
  const boxes = textEls
    .filter((t) => !t.attrs.transform || !/rotate/i.test(t.attrs.transform))
    .map((t) => {
      const w = t.content.length * t.fontSize * 0.56;
      const h = t.fontSize * 1.05;
      const anchor = (t.attrs["text-anchor"] || "start").toLowerCase();
      const x0 = anchor === "middle" ? t.x - w / 2 : (anchor === "end" ? t.x - w : t.x);
      return { content: t.content, x0, y0: t.y - h * 0.85, x1: x0 + w, y1: t.y + h * 0.15 };
    });
  let overlapPairs = 0;
  for (let i = 0; i < boxes.length && overlapPairs < 10; i += 1) {
    for (let j = i + 1; j < boxes.length && overlapPairs < 10; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      if (a.x0 < b.x1 - 2 && a.x1 > b.x0 + 2 && a.y0 < b.y1 - 2 && a.y1 > b.y0 + 2) {
        overlapPairs += 1;
      }
    }
  }
  if (overlapPairs > 0) {
    findings.push({
      rule_id: "viz/label-overlap",
      severity: "medium",
      overlapping_pairs: overlapPairs,
      message: "Detected " + overlapPairs + " overlapping SVG text label pair(s).",
      fix: "Increase chart spacing, thin tick frequency, or rotate/abbreviate crowded labels.",
    });
  }

  // 6. Colorblind palette check across series fills & strokes
  const seriesColors = [];
  for (const r of dataBars) {
    if (r.attrs.fill) seriesColors.push(r.attrs.fill);
  }
  for (const c of circles) {
    if (c.attrs.fill) seriesColors.push(c.attrs.fill);
    if (c.attrs.stroke) seriesColors.push(c.attrs.stroke);
  }
  const pathRe = /<(?:path|line|polyline|polygon)\b([^>]*)\/?>/gi;
  let pm;
  while ((pm = pathRe.exec(svgText)) !== null) {
    const a = parseAttrs(pm[1]);
    if (a.stroke) seriesColors.push(a.stroke);
    if (a.fill && a.fill !== "none") seriesColors.push(a.fill);
  }
  const palAudit = auditPaletteColors(seriesColors, { minCbDeltaE: config.min_cb_delta_e });
  for (const col of palAudit.collisions) {
    findings.push({
      rule_id: "viz/colorblind-palette",
      severity: "high",
      pair: [col.color_a, col.color_b],
      cvd_type: col.cvd_type,
      simulated_delta_e: col.simulated_delta_e,
      message: "Series colors " + col.color_a + " and " + col.color_b + " collide under " + col.cvd_type + " (simulated deltaE=" + col.simulated_delta_e + " < " + config.min_cb_delta_e + ").",
      fix: "Use a CVD-safe palette (e.g. Okabe-Ito: #0072B2, #E69F00, #009E73, #D55E00, #CC79A7) plus direct labels or line dashes.",
    });
  }
  if (palAudit.incomplete) {
    findings.push({
      rule_id: "viz/colorblind-palette-incomplete",
      severity: "medium",
      audited_colors: palAudit.audited_colors,
      total_chromatic_colors: palAudit.total_chromatic_colors,
      pair_checks: palAudit.pair_checks,
      collisions_reported: palAudit.collisions.length,
      palette_truncated: palAudit.palette_truncated,
      collisions_truncated: palAudit.collisions_truncated,
      message: "Colorblind palette audit was bounded (" + palAudit.audited_colors + " of " + palAudit.total_chromatic_colors + " chromatic colors, " + palAudit.pair_checks + " pair checks, " + palAudit.collisions.length + " collisions retained); full pairwise check is incomplete.",
      fix: "Reduce distinct categorical series colors (ideally <= 8) or audit the discrete legend palette separately from continuous fills.",
    });
  }

  // 7. Text contrast ratio check
  let lowContrastCount = 0;
  for (const t of textEls) {
    const fillRgb = parseColor(t.attrs.fill || "#000000");
    if (!fillRgb) continue;
    const ratio = contrastRatio(fillRgb, bgRgb);
    if (ratio < config.min_text_contrast) lowContrastCount += 1;
  }
  if (lowContrastCount > 0) {
    findings.push({
      rule_id: "viz/low-contrast-text",
      severity: "low",
      elements: lowContrastCount,
      message: lowContrastCount + " SVG text element(s) fall below " + config.min_text_contrast + ":1 contrast against the chart background.",
      fix: "Darken label text color to meet at least 4.5:1 WCAG contrast.",
    });
  }
}

// ---------- HTML Embedded Chart Auditor ----------

export function auditHtml(htmlText, config = DEFAULT_CONFIG, findings = []) {
  let chartsFound = 0;

  // 1. Inline <svg> elements
  const svgRe = /<svg\b[\s\S]*?<\/svg>/gi;
  let sm;
  while ((sm = svgRe.exec(htmlText)) !== null) {
    chartsFound += 1;
    auditSvg(sm[0], config, findings);
  }

  // 2. Embedded JSON Vega-Lite specs in <script type="application/json">
  const scriptJsonRe = /<script\b[^>]*type\s*=\s*["']application\/(?:json|vnd\.vegalite[^"']*)["'][^>]*>([\s\S]*?)<\/script>/gi;
  let jm;
  while ((jm = scriptJsonRe.exec(htmlText)) !== null) {
    try {
      const parsed = JSON.parse(jm[1].trim());
      if (parsed && typeof parsed === "object" && (parsed.mark || parsed.layer || parsed.$schema?.includes("vega"))) {
        chartsFound += 1;
        auditVegaLite(parsed, config, findings);
      }
    } catch {
      // Ignore non-spec JSON blocks
    }
  }

  // 3. Chart.js / Plotly static config heuristics in inline scripts
  if (/new\s+Chart\s*\(|Chart\.register|Plotly\.newPlot/i.test(htmlText)) {
    chartsFound += 1;
    if (/type\s*:\s*['"]bar['"]/i.test(htmlText) && /beginAtZero\s*:\s*false/i.test(htmlText)) {
      findings.push({
        rule_id: "viz/truncated-y-axis",
        severity: "high",
        message: "Chart.js bar chart explicitly sets beginAtZero: false, truncating the y-axis baseline.",
        fix: "Set beginAtZero: true on bar chart y-axis scales.",
      });
    }
    if (/yaxis2\s*:/i.test(htmlText) || (/position\s*:\s*['"]left['"]/i.test(htmlText) && /position\s*:\s*['"]right['"]/i.test(htmlText))) {
      findings.push({
        rule_id: "viz/dual-axis",
        severity: "high",
        message: "Embedded chart script configures dual independent y-axes (yaxis2 or left+right y scales).",
        fix: "Replace dual y-axes with aligned stacked subplots or a shared normalized axis.",
      });
    }
  }

  if (chartsFound === 0) {
    throw vizError("NO_CHARTS_FOUND", "No inline <svg>, Vega-Lite JSON spec, Chart.js, or Plotly chart found in HTML file.", {
      fix: "Pass a Vega-Lite .json, standalone .svg, or HTML file containing an embedded chart.",
    });
  }
}

function detectFormat(filePath, explicitFormat) {
  if (explicitFormat && explicitFormat !== "auto") return explicitFormat;
  const ext = extname(filePath).toLowerCase();
  if (ext === ".svg") return "svg";
  if (ext === ".html" || ext === ".htm") return "html";
  if (ext === ".json") return "vegalite";
  return "svg";
}

export function auditChartFile(filePath, {
  format = "auto",
  config = {},
  disabled = [],
  failOn = "high",
} = {}) {
  const absPath = resolve(filePath);
  let real;
  let st;
  try {
    real = realpathSync(absPath);
    st = lstatSync(real);
  } catch (err) {
    throw vizError("INPUT_NOT_FOUND", "Chart file could not be read: " + absPath, {
      fix: "Verify the chart file path exists and rerun.",
      context: { path: absPath, code: err?.code },
    });
  }
  if (!st.isFile()) {
    throw vizError("INPUT_INVALID", "Chart path must be a regular file: " + absPath);
  }
  if (st.size > MAX_FILE_BYTES) {
    throw vizError("INPUT_TOO_LARGE", "Chart file exceeds " + MAX_FILE_BYTES + "-byte safety cap.", {
      exitCode: EXIT_CODES.UNAVAILABLE,
      context: { bytes: st.size, max_bytes: MAX_FILE_BYTES },
    });
  }

  const mergedCfg = { ...DEFAULT_CONFIG, ...config };
  const resolvedFormat = detectFormat(real, format);
  const content = readFileSync(real, "utf8");
  const rawFindings = [];

  if (resolvedFormat === "vegalite") {
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (err) {
      throw vizError("INVALID_JSON", "Vega-Lite file is not valid JSON: " + err.message, {
        fix: "Fix JSON syntax in " + basename(real) + " and rerun.",
      });
    }
    auditVegaLite(parsed, mergedCfg, rawFindings);
  } else if (resolvedFormat === "svg") {
    if (!/<svg\b/i.test(content)) {
      throw vizError("INVALID_SVG", "File does not contain an <svg> root element: " + basename(real));
    }
    auditSvg(content, mergedCfg, rawFindings);
  } else if (resolvedFormat === "html") {
    auditHtml(content, mergedCfg, rawFindings);
  } else {
    throw vizError("USAGE", "Unsupported format: " + resolvedFormat);
  }

  const disabledSet = new Set(disabled.map((d) => d.trim()).filter(Boolean));
  const findings = rawFindings.filter((f) => !disabledSet.has(f.rule_id));
  const suppressedCount = rawFindings.length - findings.length;

  const counts = { high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) {
    if (f.severity in counts) counts[f.severity] += 1;
  }

  let exitCode = EXIT_CODES.OK;
  if (failOn && failOn !== "none") {
    const minRank = failOn === "any" ? 0 : SEVERITY_RANK[failOn];
    if (minRank === undefined) {
      throw vizError("USAGE", "Invalid --fail-on threshold: " + failOn, {
        fix: "Use --fail-on high|medium|low|any|none.",
      });
    }
    const triggered = findings.some((f) => (SEVERITY_RANK[f.severity] ?? 0) >= minRank);
    if (triggered) exitCode = EXIT_CODES.FINDINGS;
    else if (findings.length > 0) exitCode = EXIT_CODES.WARNINGS;
  } else if (findings.length > 0) {
    exitCode = EXIT_CODES.WARNINGS;
  }

  return {
    ok: exitCode === EXIT_CODES.OK || exitCode === EXIT_CODES.WARNINGS,
    exitCode,
    file: basename(real),
    format: resolvedFormat,
    config: mergedCfg,
    disabled_rules: [...disabledSet],
    suppressed_count: suppressedCount,
    counts,
    findings,
  };
}

function formatHuman(res) {
  const lines = [
    "Data Viz Audit: " + res.file + " (" + res.format + ") — " + (res.findings.length === 0 ? "CLEAN" : res.findings.length + " finding(s)"),
    "Counts: high=" + res.counts.high + " medium=" + res.counts.medium + " low=" + res.counts.low + (res.suppressed_count ? " (suppressed=" + res.suppressed_count + ")" : ""),
  ];
  for (const f of res.findings) {
    lines.push("  [" + f.severity.toUpperCase() + "] " + f.rule_id + ": " + f.message);
    if (f.fix) lines.push("         Fix: " + f.fix);
  }
  return lines.join("\n") + "\n";
}

const USAGE = [
  "Usage: node scripts/viz-audit.mjs <chart-file> [options]",
  "  --format auto|vegalite|svg|html   Artifact format (default auto)",
  "  --config <config.json>            Override thresholds (max_points, max_categories, max_series, min_cb_delta_e, require_units)",
  "  --disable <rule-id>               Disable a rule (repeatable or comma-separated)",
  "  --fail-on high|medium|low|any|none Threshold for exit 5 (default high)",
  "  --out <file> [--force]            Write JSON report atomically",
  "  --json | --selftest",
].join("\n");

function buildSelftestCases() {
  return [
    {
      name: "clean-okabe-ito-vegalite-passes",
      run: async ({ tempDir }) => {
        const p = join(tempDir, "clean.json");
        const spec = {
          title: "Monthly Revenue by Plan (USD)",
          data: { values: [{ plan: "Starter", rev: 12000 }, { plan: "Pro", rev: 34000 }] },
          mark: "bar",
          encoding: {
            x: { field: "plan", type: "nominal", title: "Subscription Plan" },
            y: { field: "rev", type: "quantitative", title: "Revenue (USD)", scale: { zero: true } },
            color: { field: "plan", type: "nominal", scale: { range: ["#0072B2", "#E69F00"] } },
          },
        };
        writeJsonAtomic(p, spec, { skill: SKILL, prefix: "VIZ" });
        const r = auditChartFile(p);
        if (r.exitCode !== EXIT_CODES.OK || r.findings.length !== 0) {
          return { ok: false, reason: "expected clean pass, got " + JSON.stringify(r.findings) };
        }
        return { ok: true };
      },
    },
    {
      name: "catches-truncated-y-dual-axis-and-colorblind-palette",
      run: async ({ tempDir }) => {
        const p = join(tempDir, "bad.json");
        const spec = {
          resolve: { scale: { y: "independent" } },
          layer: [
            {
              data: { values: [{ k: "A", v: 92 }, { k: "B", v: 98 }] },
              mark: "bar",
              encoding: {
                x: { field: "k", type: "nominal", axis: { title: null } },
                y: { field: "v", type: "quantitative", scale: { domain: [90, 100] } },
                color: { field: "k", type: "nominal", scale: { range: ["#ff0000", "#00aa00"] } },
              },
            },
          ],
        };
        writeJsonAtomic(p, spec, { skill: SKILL, prefix: "VIZ" });
        const r = auditChartFile(p);
        const ids = new Set(r.findings.map((f) => f.rule_id));
        for (const req of ["viz/truncated-y-axis", "viz/dual-axis", "viz/missing-title", "viz/missing-axis-label", "viz/colorblind-palette"]) {
          if (!ids.has(req)) return { ok: false, reason: "missing expected rule " + req + " in " + JSON.stringify([...ids]) };
        }
        if (r.exitCode !== EXIT_CODES.FINDINGS) return { ok: false, reason: "expected exit 5, got " + r.exitCode };
        return { ok: true };
      },
    },
    {
      name: "svg-catches-overplotting-and-disable-flag-works",
      run: async ({ tempDir }) => {
        const p = join(tempDir, "dense.svg");
        const dots = Array.from({ length: 60 }, (_, i) => '<circle cx="' + (100 + i * 5) + '" cy="' + (100 + (i % 10) * 10) + '" r="3" fill="#0072B2" />').join("");
        const svg = '<svg width="600" height="400"><title>Latency (ms)</title><text x="300" y="380">Requests (count)</text><text x="20" y="200" transform="rotate(-90 20 200)">Latency (ms)</text>' + dots + "</svg>";
        writeFileAtomic(p, svg, { skill: SKILL, prefix: "VIZ" });
        const r1 = auditChartFile(p, { config: { max_points: 50 }, failOn: "medium" });
        if (!r1.findings.some((f) => f.rule_id === "viz/overplotting") || r1.exitCode !== EXIT_CODES.FINDINGS) {
          return { ok: false, reason: "expected viz/overplotting exit 5" };
        }
        const r2 = auditChartFile(p, { config: { max_points: 50 }, disabled: ["viz/overplotting"], failOn: "medium" });
        if (r2.findings.length !== 0 || r2.suppressed_count !== 1) {
          return { ok: false, reason: "expected --disable to suppress viz/overplotting" };
        }
        return { ok: true };
      },
    },
  ];
}

export async function runVizCli(argv = process.argv.slice(2), opts = {}) {
  return runCli({
    skill: SKILL,
    prefix: "VIZ",
    argv,
    usage: USAGE,
    spec: {
      format: { type: "string", choices: ["auto", "vegalite", "svg", "html"], default: "auto" },
      out: { type: "string" },
    },
    selftest: buildSelftestCases(),
    stdout: opts.stdout,
    stderr: opts.stderr,
    traceDir: opts.traceDir,
    main: async ({ flags, positionals }) => {
      const target = positionals[0];
      if (!target) {
        throw vizError("USAGE", "Missing chart file path.", {
          fix: "Run: node scripts/viz-audit.mjs <chart.json|chart.svg|chart.html> [--json]",
        });
      }
      let userConfig = {};
      if (flags.config) {
        try {
          const trimmed = String(flags.config).trim();
          if (trimmed.startsWith("{")) {
            userConfig = JSON.parse(trimmed);
          } else {
            const realCfg = realpathSync(resolve(trimmed));
            const cst = lstatSync(realCfg);
            if (!cst.isFile() || cst.size > 1024 * 1024) {
              throw new Error("--config must be a regular JSON file <= 1 MiB");
            }
            userConfig = JSON.parse(readFileSync(realCfg, "utf8"));
          }
          if (!userConfig || typeof userConfig !== "object" || Array.isArray(userConfig)) {
            throw new Error("--config must decode to a JSON object");
          }
        } catch (err) {
          throw vizError("CONFIG_INVALID", "Could not load --config JSON: " + err.message, {
            fix: "Pass a JSON object string or a regular JSON file path <= 1 MiB.",
          });
        }
      }
      const res = auditChartFile(target, {
        format: flags.format,
        config: userConfig,
        disabled: flags.disable || [],
        failOn: flags["fail-on"] || "high",
      });
      if (flags.out) {
        writeJsonAtomic(flags.out, res, { force: flags.force, skill: SKILL, prefix: "VIZ" });
      }
      return {
        data: res,
        text: formatHuman(res),
        exitCode: res.exitCode,
      };
    },
  });
}

function isMainModule() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const code = await runVizCli();
  process.exit(code);
}
