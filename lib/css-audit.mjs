// Static CSS and HTML craft linter shared by skills that check web pages.
// No packages and no browser: it reads source text only. Every rule says
// whether it can be decided from source ("static_certain") or needs a rendered
// page ("needs_render"). A needs_render rule is never reported as passed here.

export const RULES_VERSION = "2026-12-08";

export const SEVERITIES = Object.freeze(["low", "medium", "high"]);
const RANK = { low: 1, medium: 2, high: 3 };

export const DEFAULT_CONFIG = Object.freeze({
  minFontPx: 12,
  minBodyFontPx: 14,
  minBodyLineHeight: 1.3,
  maxHeadingLineHeight: 1.4,
  contrastNormal: 4.5,
  contrastLarge: 3,
  maxTransitionMs: 500,
  hoverScaleMax: 1.1,
  bezierOvershootMax: 1.3,
  maxFontFamilies: 3,
  maxFontSizes: 8,
  maxColors: 16,
  maxRadii: 5,
  maxDurations: 5,
  nearColorDistance: 6,
  spacingGridPx: 4,
  maxOffGridShare: 0.3,
  maxZIndex: 999,
  maxImportantShare: 0.05,
  minTapTargetPx: 24,
  maxFixedWidthPx: 480,
  glassRuleCount: 3,
  emojiIconCount: 3,
  inlineStyleCount: 15,
  maxFindingsPerRule: 40,
});

export const LIMITS = Object.freeze({ sourceBytes: 2 * 1024 * 1024, rules: 20000, depth: 32 });

const rule = (id, severity, title, fix, tier = "static_certain") => Object.freeze({ id, family: id.split("/")[0], tier, severity, title, fix });

export const RULES = Object.freeze([
  rule("slop/gradient-text", "medium", "Gradient-filled text", "Set headings in one solid colour; keep gradients for surfaces, if anywhere."),
  rule("slop/purple-gradient", "medium", "Stock violet-to-pink or violet-to-blue gradient", "Pick one brand colour and a neutral; use a flat fill or a tonal step of the same hue."),
  rule("slop/glass-everywhere", "low", "Blurred glass panels used as the default surface", "Keep backdrop blur for one overlay at most; use opaque surfaces elsewhere."),
  rule("slop/glow-shadow", "low", "Saturated glow shadow", "Use a short neutral shadow or a hairline border to separate surfaces."),
  rule("slop/accent-stripe-card", "low", "Rounded card with a thick coloured left edge", "Drop the stripe; signal status with a label, an icon or the heading colour."),
  rule("slop/placeholder-copy", "medium", "Placeholder copy left in the page", "Replace it with the real words, or remove the block."),
  rule("slop/emoji-icons", "low", "Emoji standing in for icons", "Use one icon set drawn at one weight, or no icons."),
  rule("slop/centered-body", "low", "Body text centred", "Left-align running text; centre only short display lines."),
  rule("type/font-size-floor", "medium", "Type below the legible floor", "Raise it to 12px or more; body text to 16px."),
  rule("type/body-size", "medium", "Body text set too small", "Set body text at 16px (1rem) or larger."),
  rule("type/line-height-tight", "medium", "Running text set too tight", "Use a unitless line-height of 1.4 to 1.6 for running text."),
  rule("type/heading-line-height-loose", "low", "Large heading set too loose", "Tighten large headings to a line-height of 1.05 to 1.25."),
  rule("type/line-height-unit", "low", "Line-height fixed in px", "Use a unitless line-height so it scales with the type size."),
  rule("type/justify-no-hyphens", "low", "Justified text without hyphenation", "Left-align, or add hyphens: auto with a language set."),
  rule("type/uppercase-no-tracking", "low", "Capitals set without letter-spacing", "Add 0.04em to 0.1em letter-spacing to uppercase labels."),
  rule("type/tight-tracking-small", "low", "Negative letter-spacing on small text", "Keep negative tracking for display sizes of 24px and up."),
  rule("type/no-fallback", "medium", "Font stack without a generic fallback", "End every font-family with serif, sans-serif, monospace or a system keyword."),
  rule("type/too-many-families", "medium", "Too many typefaces", "Use one or two families and get contrast from size and weight."),
  rule("type/no-font-family", "low", "No typeface chosen", "Set a font-family on the page; browser defaults read as unstyled."),
  rule("type/font-display", "low", "Web font without font-display", "Add font-display: swap (or optional) to each @font-face."),
  rule("type/root-px", "low", "Root font size fixed in px", "Leave the root size to the reader's setting; size in rem from there."),
  rule("motion/transition-all", "medium", "transition: all", "Name the properties that change, such as opacity and transform."),
  rule("motion/layout-property", "medium", "Animating a layout property", "Animate transform and opacity; they skip layout and paint."),
  rule("motion/duration-long", "low", "Interface transition slower than half a second", "Keep interface transitions between 120ms and 300ms."),
  rule("motion/linear-easing", "low", "Linear easing on movement", "Use an ease-out curve for things entering and ease-in-out for things moving."),
  rule("motion/ease-in-ui", "low", "ease-in on an interface transition", "Use ease-out so the response starts at once."),
  rule("motion/overshoot", "low", "Heavy overshoot curve", "Keep cubic-bezier control values near 0 to 1; reserve bounce for play."),
  rule("motion/no-reduced-motion", "high", "Motion with no reduced-motion fallback", "Add @media (prefers-reduced-motion: reduce) that removes or shortens the motion."),
  rule("motion/infinite-decorative", "low", "Endless decorative animation", "Stop it after one or two runs, or keep it for loading states."),
  rule("motion/hover-scale", "low", "Large scale-up on hover", "Keep hover scale at 1.02 to 1.05, or change colour instead."),
  rule("motion/will-change-sprawl", "low", "will-change used widely", "Set will-change just before an animation and remove it after."),
  rule("motion/smooth-scroll-unguarded", "low", "Smooth scrolling without a reduced-motion guard", "Wrap scroll-behavior: smooth in a prefers-reduced-motion: no-preference query."),
  rule("a11y/outline-none", "high", "Focus outline removed with no replacement", "Keep the outline, or add a :focus-visible style with at least 3:1 contrast."),
  rule("a11y/no-focus-style", "medium", "Hover styles but no focus styles", "Give every interactive element a :focus-visible style."),
  rule("a11y/contrast-text", "high", "Text contrast below WCAG AA", "Darken the text or lighten the surface until the ratio reaches 4.5:1 (3:1 for large text)."),
  rule("a11y/viewport-zoom-locked", "high", "Pinch zoom disabled", "Remove user-scalable=no and maximum-scale from the viewport tag."),
  rule("a11y/missing-viewport", "medium", "No viewport meta tag", "Add <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">."),
  rule("a11y/html-lang", "low", "No lang on <html>", "Add lang, such as <html lang=\"en\">."),
  rule("a11y/img-alt", "medium", "Image without alt", "Add alt text, or alt=\"\" for a decorative image."),
  rule("a11y/control-no-name", "medium", "Control without an accessible name", "Add visible text, or aria-label for an icon-only control."),
  rule("a11y/input-no-label", "medium", "Form field without a label", "Tie a <label for> to the field, wrap it in a label, or add aria-label."),
  rule("a11y/click-nonbutton", "medium", "Click handler on a non-interactive element", "Use a <button>, or add role, tabindex=\"0\" and key handling."),
  rule("a11y/positive-tabindex", "low", "Positive tabindex", "Use tabindex=\"0\" and let source order set the tab order."),
  rule("a11y/tap-target-small", "medium", "Control smaller than 24px", "Make controls at least 24px, and 44px on touch layouts."),
  rule("tokens/undefined-var", "medium", "Custom property used but never defined", "Define it, add a fallback, or correct the name."),
  rule("tokens/color-sprawl", "low", "Too many one-off colours", "Collect colours into a small named palette of custom properties."),
  rule("tokens/near-duplicate-colors", "low", "Near-identical colours", "Merge colours that differ by a hair into one token."),
  rule("tokens/font-size-sprawl", "low", "Too many font sizes", "Set a type scale of five to eight steps and use only those."),
  rule("tokens/spacing-off-grid", "low", "Spacing off the grid", "Use multiples of 4px (0.25rem) for margin, padding and gap."),
  rule("tokens/radius-sprawl", "low", "Too many corner radii", "Use two or three radii across the interface."),
  rule("tokens/duration-sprawl", "low", "Too many durations", "Use two or three named durations."),
  rule("tokens/z-index-magic", "low", "Very large z-index", "Use a short scale of named layers."),
  rule("tokens/important-overuse", "low", "!important used heavily", "Lower selector specificity instead of forcing declarations."),
  rule("tokens/inline-style-sprawl", "low", "Many inline style attributes", "Move repeated inline styles into classes."),
  rule("layout/fixed-width", "medium", "Wide fixed width", "Use max-width with width: 100%, or a fluid unit."),
  rule("layout/viewport-width", "low", "width: 100vw", "Use width: 100%; 100vw includes the scrollbar and causes sideways scroll."),
  rule("layout/viewport-height", "low", "100vh without a dynamic-viewport fallback", "Add a 100dvh or 100svh declaration after the 100vh one."),
  rule("layout/not-responsive", "low", "No responsive rules found", "Add media or container queries, or fluid sizes with clamp()."),
  rule("audit/source-skipped", "low", "Source too large or unreadable; skipped", "Audit the unminified source instead."),
  rule("render/overflow-375", "medium", "Sideways scroll at a 375px viewport", "Render the page at 375px wide and check for horizontal overflow.", "needs_render"),
  rule("render/computed-font-size", "medium", "Computed font size after the cascade", "Render the page and read the computed size of body text and labels.", "needs_render"),
  rule("render/focus-indicator", "high", "Visible focus indicator on every control", "Tab through the rendered page and check each stop shows a clear indicator.", "needs_render"),
  rule("render/contrast-computed", "high", "Contrast of text over inherited, layered or image backgrounds", "Measure contrast on the rendered page for text whose background is not set in the same rule.", "needs_render"),
  rule("render/tap-target", "medium", "Rendered size of touch targets", "Measure rendered controls; 24px minimum, 44px on touch layouts.", "needs_render"),
  rule("render/line-measure", "low", "Characters per line of running text", "Measure rendered paragraphs; aim for 45 to 90 characters a line.", "needs_render"),
]);

const RULE_BY_ID = new Map(RULES.map((r) => [r.id, r]));

// ---------------------------------------------------------------- colour

const NAMED = Object.fromEntries("aliceblue:f0f8ff,antiquewhite:faebd7,aqua:00ffff,aquamarine:7fffd4,azure:f0ffff,beige:f5f5dc,bisque:ffe4c4,black:000000,blanchedalmond:ffebcd,blue:0000ff,blueviolet:8a2be2,brown:a52a2a,burlywood:deb887,cadetblue:5f9ea0,chartreuse:7fff00,chocolate:d2691e,coral:ff7f50,cornflowerblue:6495ed,cornsilk:fff8dc,crimson:dc143c,cyan:00ffff,darkblue:00008b,darkcyan:008b8b,darkgoldenrod:b8860b,darkgray:a9a9a9,darkgreen:006400,darkgrey:a9a9a9,darkkhaki:bdb76b,darkmagenta:8b008b,darkolivegreen:556b2f,darkorange:ff8c00,darkorchid:9932cc,darkred:8b0000,darksalmon:e9967a,darkseagreen:8fbc8f,darkslateblue:483d8b,darkslategray:2f4f4f,darkslategrey:2f4f4f,darkturquoise:00ced1,darkviolet:9400d3,deeppink:ff1493,deepskyblue:00bfff,dimgray:696969,dimgrey:696969,dodgerblue:1e90ff,firebrick:b22222,floralwhite:fffaf0,forestgreen:228b22,fuchsia:ff00ff,gainsboro:dcdcdc,ghostwhite:f8f8ff,gold:ffd700,goldenrod:daa520,gray:808080,green:008000,greenyellow:adff2f,grey:808080,honeydew:f0fff0,hotpink:ff69b4,indianred:cd5c5c,indigo:4b0082,ivory:fffff0,khaki:f0e68c,lavender:e6e6fa,lavenderblush:fff0f5,lawngreen:7cfc00,lemonchiffon:fffacd,lightblue:add8e6,lightcoral:f08080,lightcyan:e0ffff,lightgoldenrodyellow:fafad2,lightgray:d3d3d3,lightgreen:90ee90,lightgrey:d3d3d3,lightpink:ffb6c1,lightsalmon:ffa07a,lightseagreen:20b2aa,lightskyblue:87cefa,lightslategray:778899,lightslategrey:778899,lightsteelblue:b0c4de,lightyellow:ffffe0,lime:00ff00,limegreen:32cd32,linen:faf0e6,magenta:ff00ff,maroon:800000,mediumaquamarine:66cdaa,mediumblue:0000cd,mediumorchid:ba55d3,mediumpurple:9370db,mediumseagreen:3cb371,mediumslateblue:7b68ee,mediumspringgreen:00fa9a,mediumturquoise:48d1cc,mediumvioletred:c71585,midnightblue:191970,mintcream:f5fffa,mistyrose:ffe4e1,moccasin:ffe4b5,navajowhite:ffdead,navy:000080,oldlace:fdf5e6,olive:808000,olivedrab:6b8e23,orange:ffa500,orangered:ff4500,orchid:da70d6,palegoldenrod:eee8aa,palegreen:98fb98,paleturquoise:afeeee,palevioletred:db7093,papayawhip:ffefd5,peachpuff:ffdab9,peru:cd853f,pink:ffc0cb,plum:dda0dd,powderblue:b0e0e6,purple:800080,rebeccapurple:663399,red:ff0000,rosybrown:bc8f8f,royalblue:4169e1,saddlebrown:8b4513,salmon:fa8072,sandybrown:f4a460,seagreen:2e8b57,seashell:fff5ee,sienna:a0522d,silver:c0c0c0,skyblue:87ceeb,slateblue:6a5acd,slategray:708090,slategrey:708090,snow:fffafa,springgreen:00ff7f,steelblue:4682b4,tan:d2b48c,teal:008080,thistle:d8bfd8,tomato:ff6347,turquoise:40e0d0,violet:ee82ee,wheat:f5deb3,white:ffffff,whitesmoke:f5f5f5,yellow:ffff00,yellowgreen:9acd32".split(",").map((p) => p.split(":")));

const clamp01 = (n) => Math.min(1, Math.max(0, n));
const num = (s, scale = 1) => (String(s).trim().endsWith("%") ? (parseFloat(s) / 100) * scale : parseFloat(s));

function hslToRgb(h, s, l) {
  h = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

export function rgbToHsl({ r, g, b }) {
  const R = r / 255, G = g / 255, B = b / 255, max = Math.max(R, G, B), min = Math.min(R, G, B), d = max - min;
  const l = (max + min) / 2;
  if (!d) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === R ? 60 * (((G - B) / d) % 6) : max === G ? 60 * ((B - R) / d + 2) : 60 * ((R - G) / d + 4);
  return { h: (h + 360) % 360, s, l };
}

// Returns { r, g, b, a } with channels 0..255 and alpha 0..1, or null when the
// value is not a colour this reader can resolve from source (currentColor,
// var(), color-mix(), oklch() and friends).
export function parseColor(value) {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  if (!v) return null;
  if (v === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (Object.hasOwn(NAMED, v)) return parseColor("#" + NAMED[v]);
  let m = /^#([0-9a-f]{3,8})$/.exec(v);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
    if (h.length !== 6 && h.length !== 8) return null;
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
  }
  m = /^(rgba?|hsla?)\(([^()]*)\)$/.exec(v);
  if (!m) return null;
  const parts = m[2].replace(/\//g, " ").split(/[\s,]+/).filter(Boolean);
  if (parts.length < 3 || parts.some((p) => !/^-?[\d.]+(?:%|deg|turn|rad)?$/.test(p))) return null;
  const a = parts[3] === undefined ? 1 : clamp01(num(parts[3], 1));
  if (m[1].startsWith("rgb")) {
    const [r, g, b] = parts.slice(0, 3).map((p) => Math.min(255, Math.max(0, num(p, 255))));
    return { r, g, b, a };
  }
  const hue = parts[0].endsWith("turn") ? parseFloat(parts[0]) * 360 : parts[0].endsWith("rad") ? (parseFloat(parts[0]) * 180) / Math.PI : parseFloat(parts[0]);
  const [r, g, b] = hslToRgb(hue, clamp01(parseFloat(parts[1]) / 100), clamp01(parseFloat(parts[2]) / 100));
  return { r, g, b, a };
}

export function toHex(c) {
  const h = (n) => Math.round(n).toString(16).padStart(2, "0");
  return "#" + h(c.r) + h(c.g) + h(c.b) + (c.a < 1 ? h(c.a * 255) : "");
}

export function blend(fg, bg) {
  const a = fg.a ?? 1;
  return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
}

export function relativeLuminance(c) {
  const f = (v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
}

// WCAG 2 contrast ratio of text colour fg over an opaque background bg.
export function contrastRatio(fg, bg) {
  const top = (fg.a ?? 1) < 1 ? blend(fg, bg) : fg;
  const a = relativeLuminance(top), b = relativeLuminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const COLOR_TOKEN = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\([^()]*\)|\b[a-zA-Z]+\b/g;
export function colorsIn(value) {
  const out = [];
  for (const m of String(value).matchAll(COLOR_TOKEN)) {
    const c = parseColor(m[0]);
    if (c && m[0].toLowerCase() !== "transparent") out.push({ text: m[0], color: c });
  }
  return out;
}

// ------------------------------------------------------------ typography

// Advance widths in thousandths of an em for a neutral sans-serif face.
const W = { " ": 278, "!": 278, '"': 355, "#": 556, $: 556, "%": 889, "&": 667, "'": 191, "(": 333, ")": 333, "*": 389, "+": 584, ",": 278, "-": 333, ".": 278, "/": 278, ":": 278, ";": 278, "<": 584, "=": 584, ">": 584, "?": 556, "@": 1015, A: 667, B: 667, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278, J: 500, K: 667, L: 556, M: 833, N: 722, O: 778, P: 667, Q: 778, R: 722, S: 667, T: 611, U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611, "[": 278, "\\": 278, "]": 278, "^": 469, _: 556, "`": 333, a: 556, b: 556, c: 500, d: 556, e: 556, f: 278, g: 556, h: 556, i: 222, j: 222, k: 500, l: 222, m: 833, n: 556, o: 556, p: 556, q: 556, r: 333, s: 500, t: 278, u: 556, v: 500, w: 722, x: 500, y: 500, z: 500, "{": 334, "|": 260, "}": 334, "~": 584, "\u2013": 556, "\u2014": 1000, "\u2018": 222, "\u2019": 222, "\u201c": 333, "\u201d": 333, "\u2022": 350, "\u2026": 1000, "\u00a0": 278, "\u2192": 1000, "\u2190": 1000, "\u00d7": 584, "\u00b7": 278 };
const FAMILY_FACTOR = { sans: 1, serif: 1.04, mono: 1 };

function charWidth(ch, family) {
  if (family === "mono") return 600;
  if (ch >= "0" && ch <= "9") return 556;
  const w = W[ch];
  if (w !== undefined) return w;
  const cp = ch.codePointAt(0);
  if (cp < 0x20) return 0;
  if (cp >= 0x300 && cp <= 0x36f) return 0;
  if (cp >= 0x1100 && (cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xff60) || cp >= 0x1f000)) return 1000;
  const base = ch.normalize("NFD")[0];
  if (base !== ch && W[base] !== undefined) return W[base];
  return ch.toUpperCase() === ch && ch.toLowerCase() !== ch ? 690 : 560;
}

// Estimated width in the unit of fontSize. No font files are read, so this is
// an estimate for a common system face; callers add their own safety margin.
export function estimateTextWidth(text, fontSize, { family = "sans", weight = 400, letterSpacing = 0 } = {}) {
  const chars = [...String(text ?? "")];
  let units = 0;
  for (const ch of chars) units += charWidth(ch, family);
  const bold = Number(weight) >= 600 ? 1.06 : 1;
  return (units / 1000) * fontSize * (FAMILY_FACTOR[family] ?? 1) * bold + letterSpacing * Math.max(0, chars.length - 1);
}

// Cuts one word that is wider than maxWidth into pieces that fit.
function breakWord(word, maxWidth, fontSize, opts, hyphen) {
  const dash = hyphen ? estimateTextWidth("-", fontSize, opts) : 0;
  const pieces = [];
  let cur = "", used = 0;
  for (const ch of word) {
    const w = estimateTextWidth(ch, fontSize, opts) + (opts.letterSpacing ?? 0);
    if (cur && used + w + dash > maxWidth) { pieces.push(cur); cur = ""; used = 0; }
    cur += ch;
    used += w;
  }
  if (cur) pieces.push(cur);
  if (!hyphen) return pieces;
  const letter = /^[\p{L}\p{N}]$/u, wide = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60]/;
  return pieces.map((p, i) => { const last = [...p].pop(), next = [...(pieces[i + 1] ?? "")][0]; return next && letter.test(last) && letter.test(next) && !wide.test(last) ? p + "-" : p; });
}

// Greedy word wrap by estimated width. A word wider than maxWidth stays whole
// unless opts.breakLong is set: true cuts it where it runs out of room, as a
// browser does with overflow-wrap; "hyphen" also marks each cut with a hyphen.
export function wrapText(text, maxWidth, fontSize, opts = {}) {
  const lines = [];
  const cut = opts.breakLong && maxWidth > 0;
  for (const para of String(text ?? "").split(/\r?\n/)) {
    const words = para.split(/\s+/).filter(Boolean);
    let line = "";
    for (const word of words) {
      const next = line ? line + " " + word : word;
      if (estimateTextWidth(next, fontSize, opts) <= maxWidth) { line = next; continue; }
      if (cut && estimateTextWidth(word, fontSize, opts) > maxWidth) {
        if (line) lines.push(line);
        const pieces = breakWord(word, maxWidth, fontSize, opts, opts.breakLong === "hyphen");
        line = pieces.pop();
        lines.push(...pieces);
        continue;
      }
      if (line) lines.push(line);
      line = word;
    }
    lines.push(line);
  }
  return lines;
}

// ------------------------------------------------------------- CSS parse

const stripComments = (text, lineComments) => {
  let out = "", i = 0, quote = "";
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) { out += text[++i]; }
      else if (ch === quote || ch === "\n") quote = "";
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; i++; continue; }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const body = text.slice(i, end < 0 ? text.length : end + 2);
      out += body.replace(/[^\n]/g, " ");
      i += body.length;
      continue;
    }
    if (lineComments && ch === "/" && text[i + 1] === "/" && text[i - 1] !== ":") {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end;
      out += " ".repeat(stop - i);
      i = stop;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
};

function combineSelectors(parent, child) {
  if (!parent) return child;
  const out = [];
  for (const p of splitTop(parent, ",")) for (const c of splitTop(child, ",")) out.push(c.includes("&") ? c.replace(/&/g, p.trim()) : p.trim() + " " + c.trim());
  return out.join(", ");
}

export function splitTop(value, sep) {
  const out = [];
  let depth = 0, quote = "", cur = "";
  for (const ch of String(value)) {
    if (quote) { cur += ch; if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    if (depth === 0 && (sep === " " ? /\s/.test(ch) : ch === sep)) { if (cur.trim()) out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// Tolerant CSS reader: style rules (with native nesting), conditional groups,
// @keyframes and @font-face. Returns flat rules, each with its line number.
export function parseCss(source, { file = "", lineOffset = 0, syntax = "css" } = {}) {
  const text = stripComments(String(source ?? ""), syntax !== "css");
  const rules = [], keyframes = [], fontFaces = [], imports = [], properties = [], errors = [];
  const stack = [];
  let buf = "", bufLine = 0, blank = true, line = 1 + lineOffset, paren = 0, quote = "";
  const top = () => stack[stack.length - 1];
  const conditions = () => stack.filter((s) => s.kind === "group").map((s) => s.prelude);
  const flushDecl = () => {
    const raw = buf.trim();
    buf = ""; blank = true;
    if (!raw) return;
    const t = top();
    if (raw.startsWith("@")) { if (/^@import\b/i.test(raw)) imports.push({ value: raw.slice(7).trim(), line: bufLine, file }); return; }
    const colon = raw.indexOf(":");
    if (colon <= 0 || !t || !t.decls) return;
    let value = raw.slice(colon + 1).trim();
    const important = /!\s*important\s*$/i.test(value);
    if (important) value = value.replace(/!\s*important\s*$/i, "").trim();
    const prop = raw.slice(0, colon).trim();
    t.decls.push({ prop: prop.startsWith("--") ? prop : prop.toLowerCase(), value, important, line: bufLine });
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") line++;
    if (quote) { buf += ch; if (ch === "\\") { buf += text[++i] ?? ""; } else if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") { if (blank) { bufLine = line; blank = false; } quote = ch; buf += ch; continue; }
    if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    if (paren === 0 && ch === "{") {
      const prelude = buf.trim().replace(/\s+/g, " ");
      buf = ""; blank = true;
      if (stack.length >= LIMITS.depth) { errors.push({ line, message: "nesting too deep" }); break; }
      const at = /^@([\w-]+)\s*(.*)$/.exec(prelude);
      const parent = top();
      if (at) {
        const name = at[1].toLowerCase();
        if (/keyframes$/.test(name)) stack.push({ kind: "keyframes", name: at[2].trim(), line: bufLine || line, steps: [] });
        else if (name === "font-face") stack.push({ kind: "font-face", decls: [], line: bufLine || line });
        else if (name === "property") { properties.push(at[2].trim()); stack.push({ kind: "other", decls: [], line: bufLine || line }); }
        else if (name === "page" || name === "counter-style" || name === "font-feature-values") stack.push({ kind: "other", decls: [], line: bufLine || line });
        else stack.push({ kind: "group", prelude: "@" + name + " " + at[2].trim(), parentSelector: parent?.selector ?? (parent?.kind === "group" ? parent.parentSelector : ""), decls: parent?.decls && parent.kind === "style" ? [] : null, line: bufLine || line });
      } else if (parent?.kind === "keyframes") {
        stack.push({ kind: "step", step: prelude, decls: [], line: bufLine || line });
      } else {
        const parentSelector = parent?.kind === "style" ? parent.selector : parent?.kind === "group" ? parent.parentSelector : "";
        stack.push({ kind: "style", selector: combineSelectors(parentSelector, prelude), decls: [], line: bufLine || line });
      }
      continue;
    }
    if (paren === 0 && ch === "}") {
      flushDecl();
      const done = stack.pop();
      if (!done) { errors.push({ line, message: "unexpected }" }); continue; }
      if (done.kind === "style" && done.decls.length) rules.push({ selector: done.selector, decls: done.decls, line: done.line, media: conditions(), file });
      else if (done.kind === "group" && done.decls?.length && done.parentSelector) rules.push({ selector: done.parentSelector, decls: done.decls, line: done.line, media: [...conditions(), done.prelude], file });
      else if (done.kind === "step") top()?.steps?.push({ step: done.step, decls: done.decls, line: done.line });
      else if (done.kind === "keyframes") keyframes.push({ name: done.name, steps: done.steps, line: done.line, media: conditions(), file });
      else if (done.kind === "font-face") fontFaces.push({ decls: done.decls, line: done.line, file });
      if (rules.length > LIMITS.rules) { errors.push({ line, message: "too many rules" }); break; }
      continue;
    }
    if (paren === 0 && ch === ";") { flushDecl(); continue; }
    if (blank && ch !== " " && ch !== "\n" && ch !== "\t" && ch !== "\r" && ch !== "\f") { bufLine = line; blank = false; }
    buf += ch;
  }
  flushDecl();
  if (stack.length) errors.push({ line, message: "unclosed block" });
  return { rules, keyframes, fontFaces, imports, properties, errors, file };
}

// ------------------------------------------------------------ HTML scan

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "textarea", "title"]);

// Tolerant tag scanner. Returns elements (open tags with attributes and line),
// style blocks, inline style attributes and text runs with their parent tag.
export function scanHtml(source) {
  const html = String(source ?? "");
  const elements = [], styles = [], texts = [], stack = [], openEls = [];
  let i = 0, line = 1;
  const advance = (to) => { for (let k = i; k < to; k++) if (html.charCodeAt(k) === 10) line++; i = to; };
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) { pushText(html.slice(i)); break; }
    if (lt > i) { pushText(html.slice(i, lt)); advance(lt); }
    if (html.startsWith("<!--", i)) { const e = html.indexOf("-->", i + 4); advance(e < 0 ? html.length : e + 3); continue; }
    if (html[i + 1] === "!" || html[i + 1] === "?") { const e = html.indexOf(">", i); advance(e < 0 ? html.length : e + 1); continue; }
    const m = /^<(\/?)([a-zA-Z][\w:-]*)/.exec(html.slice(i, i + 80));
    if (!m) { pushText("<"); advance(i + 1); continue; }
    const tag = m[2].toLowerCase(), startLine = line;
    let k = i + m[0].length, quote = "";
    for (; k < html.length; k++) {
      const ch = html[k];
      if (quote) { if (ch === quote) quote = ""; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
    }
    const rawAttrs = html.slice(i + m[0].length, k);
    advance(Math.min(html.length, k + 1));
    if (m[1]) {
      const at = stack.lastIndexOf(tag);
      if (at >= 0) { for (let s = stack.length - 1; s >= at; s--) closeEl(stack[s]); stack.length = at; }
      continue;
    }
    const attrs = {};
    for (const a of rawAttrs.matchAll(/([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
      const name = a[1].toLowerCase();
      if (!(name in attrs)) attrs[name] = a[2] ?? a[3] ?? a[4] ?? "";
    }
    const el = { tag, attrs, line: startLine, parent: stack[stack.length - 1] ?? null, hasText: false, hasNamedChild: false };
    el.parentEl = openEls[openEls.length - 1] ?? null;
    elements.push(el);
    const selfClose = /\/\s*$/.test(rawAttrs) || VOID.has(tag);
    if (RAW.has(tag) && !selfClose) {
      const close = html.toLowerCase().indexOf("</" + tag, i);
      const end = close < 0 ? html.length : close;
      const body = html.slice(i, end);
      if (tag === "style") styles.push({ css: body, line });
      else if (tag !== "script" && body.trim()) { el.hasText = true; texts.push({ text: body, line, parent: tag, el }); }
      advance(end);
      const gt = html.indexOf(">", i);
      advance(gt < 0 ? html.length : gt + 1);
      continue;
    }
    if (!selfClose) { stack.push(tag); openEls.push(el); }
  }
  return { elements, styles, texts };

  function pushText(raw) {
    if (!raw.trim()) return;
    const el = openEls[openEls.length - 1] ?? null;
    for (let e = el; e; e = e.parentEl) e.hasText = true;
    texts.push({ text: raw.replace(/\s+/g, " ").trim(), line, parent: stack[stack.length - 1] ?? "", el });
  }
  function closeEl() { openEls.pop(); }
}

// ------------------------------------------------------------- helpers

const PX_PER = { px: 1, pt: 4 / 3, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, rem: 16, em: 16 };
export function toPx(value) {
  const v = String(value).trim().toLowerCase();
  if (/^[-+]?0+(\.0+)?$/.test(v)) return 0;
  const m = /^(-?(?:\d+\.?\d*|\.\d+))(px|pt|pc|in|cm|mm|rem|em)$/.exec(v);
  return m ? parseFloat(m[1]) * PX_PER[m[2]] : null;
}
const toMs = (value) => { const m = /^(-?(?:\d+\.?\d*|\.\d+))(ms|s)$/.exec(String(value).trim().toLowerCase()); return m ? parseFloat(m[1]) * (m[2] === "s" ? 1000 : 1) : null; };
const EASING = /^(ease|linear|ease-in|ease-out|ease-in-out|step-start|step-end|cubic-bezier\(.*\)|steps\(.*\)|linear\(.*\))$/i;
const LAYOUT_PROPS = new Set(["width", "height", "top", "left", "right", "bottom", "margin", "margin-top", "margin-left", "margin-right", "margin-bottom", "padding", "padding-top", "padding-left", "padding-right", "padding-bottom", "inset", "max-height", "max-width", "min-height", "min-width", "font-size", "line-height", "border-width", "gap"]);
const MOVE_PROPS = new Set(["transform", "translate", "scale", "rotate", "all", ...LAYOUT_PROPS]);
const GENERIC_FAMILY = new Set(["serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "ui-serif", "ui-sans-serif", "ui-monospace", "ui-rounded", "math", "emoji", "fangsong", "inherit", "initial", "unset", "revert"]);
const STATE = /:{1,2}(hover|focus-visible|focus-within|focus|active|visited|checked|target)\b/g;
const INTERACTIVE = /(^|[\s>+~,(])(a|button|input|select|textarea|summary)(?![\w-])|\.(btn|button|link|tab|chip|nav)[\w-]*|\[role=["']?(button|link|tab|menuitem)/i;
const LOADER = /spin|load|progress|skeleton|shimmer|pulse|busy|wait|marquee|ticker|caret|blink|cursor/i;
const PLACEHOLDER = /lorem ipsum|dolor sit amet|your (?:tagline|headline|title|text|company|name) here|placeholder text|\bfeature (?:one|two|three|[1-3])\b|\b(?:john|jane) doe\b|insert (?:text|title|copy) here|click (?:here )?to edit|sample text/i;
const EMOJI = /^\s*\p{Extended_Pictographic}/u;

function parseTransitions(value) {
  return splitTop(value, ",").map((layer) => {
    const out = { property: "all", duration: 0, delay: null, easing: "ease" };
    let times = 0;
    for (const tok of splitTop(layer, " ")) {
      const ms = toMs(tok);
      if (ms !== null) { if (times++ === 0) out.duration = ms; else out.delay = ms; }
      else if (EASING.test(tok)) out.easing = tok.toLowerCase();
      else if (/^[a-z-]+$/i.test(tok) || tok.startsWith("--")) out.property = tok.toLowerCase();
    }
    return out;
  });
}

function parseAnimations(value) {
  return splitTop(value, ",").map((layer) => {
    const out = { name: "", duration: 0, easing: "ease", infinite: false };
    let times = 0;
    for (const tok of splitTop(layer, " ")) {
      const ms = toMs(tok);
      if (ms !== null) { if (times++ === 0) out.duration = ms; }
      else if (EASING.test(tok)) out.easing = tok.toLowerCase();
      else if (/^infinite$/i.test(tok)) out.infinite = true;
      else if (!/^(none|normal|reverse|alternate|alternate-reverse|forwards|backwards|both|running|paused|\d+(\.\d+)?)$/i.test(tok)) out.name = tok;
    }
    return out;
  });
}

const bezier = (easing) => { const m = /^cubic-bezier\(([^)]*)\)$/.exec(easing); return m ? m[1].split(",").map((n) => parseFloat(n)) : null; };
const primaryFamily = (value) => splitTop(value, ",").map((f) => f.replace(/^["']|["']$/g, "").trim());
const isReduced = (media) => media.some((m) => /prefers-reduced-motion/i.test(m));
const baseSelector = (sel) => sel.replace(STATE, "").replace(/\s+/g, " ").trim();

export function sourceKind(path) {
  const ext = /\.([a-z0-9]+)$/i.exec(String(path))?.[1]?.toLowerCase() ?? "";
  if (ext === "css") return "css";
  if (ext === "scss" || ext === "less" || ext === "pcss" || ext === "postcss") return "scss";
  if (ext === "html" || ext === "htm" || ext === "vue" || ext === "svelte" || ext === "astro") return "html";
  if (ext === "jsx" || ext === "tsx" || ext === "js" || ext === "ts" || ext === "mdx") return "jsx";
  return null;
}

export function resolveConfig(config = {}) {
  const out = { ...DEFAULT_CONFIG };
  const unknown = [];
  for (const [k, v] of Object.entries(config ?? {})) {
    if (k === "disable") continue;
    if (!Object.hasOwn(DEFAULT_CONFIG, k) || typeof v !== "number" || !Number.isFinite(v)) unknown.push(k);
    else out[k] = v;
  }
  const disable = [...new Set([...(config?.disable ?? [])].map(String))];
  const badRules = disable.filter((id) => !RULE_BY_ID.has(id) && !RULES.some((r) => r.family === id));
  return { thresholds: out, disable, unknown, badRules };
}

// ---------------------------------------------------------------- audit

// sources: [{ path, text, kind? }] where kind is css, scss, html or jsx.
// Returns findings (static_certain rules that fired), render_checks (every
// needs_render rule, status "needs_render") and a token inventory.
export function auditSources(sources, { config = {}, disable = [], keepStrongest = false } = {}) {
  const cfg = resolveConfig({ ...config, disable: [...(config?.disable ?? []), ...disable] });
  const T = cfg.thresholds;
  const off = (id) => cfg.disable.includes(id) || cfg.disable.includes(id.split("/")[0]);
  const findings = [], perRule = new Map(), truncated = {};
  const strongest = new Map();
  const add = (id, file, line, message, evidence = {}, severity) => {
    if (off(id)) return;
    const meta = RULE_BY_ID.get(id);
    const n = (perRule.get(id) ?? 0) + 1;
    perRule.set(id, n);
    const level = severity ?? meta.severity;
    const capped = n > T.maxFindingsPerRule;
    if (capped) truncated[id] = n - T.maxFindingsPerRule;
    const peak = strongest.get(id);
    const higher = peak === undefined || RANK[level] > RANK[findings[peak].severity];
    if (capped && (!keepStrongest || !higher || peak === undefined)) return;
    const index = capped ? peak : findings.length;
    if (keepStrongest && higher) strongest.set(id, index);
    findings[index] = { rule_id: id, tier: meta.tier, severity: level, status: "fail", file, line, message, fix: meta.fix, ...(Object.keys(evidence).length ? { evidence } : {}) };
  };

  const sheets = [], docs = [], classLists = [];
  let audited = 0;
  for (const src of sources ?? []) {
    const path = String(src?.path ?? "(input)");
    const kind = src?.kind ?? sourceKind(path);
    const text = typeof src?.text === "string" ? src.text : null;
    if (text === null || !kind) { add("audit/source-skipped", path, 0, "Not a readable CSS, HTML or component source."); continue; }
    if (Buffer.byteLength(text) > LIMITS.sourceBytes) { add("audit/source-skipped", path, 0, "Source is larger than " + LIMITS.sourceBytes + " bytes."); continue; }
    audited++;
    if (kind === "css" || kind === "scss") sheets.push(parseCss(text, { file: path, syntax: kind }));
    else if (kind === "html") {
      const doc = scanHtml(text);
      doc.file = path;
      doc.full = /<html[\s>]|<!doctype html/i.test(text);
      docs.push(doc);
      for (const s of doc.styles) sheets.push(parseCss(s.css, { file: path, lineOffset: s.line - 1, syntax: /lang=["']?(scss|less)/i.test(text) ? "scss" : "css" }));
      for (const el of doc.elements) {
        if (el.attrs.style) sheets.push({ ...parseCss("[inline] {" + el.attrs.style + "}", { file: path, lineOffset: el.line - 1 }), inline: true });
        if (el.attrs.class) classLists.push({ classes: el.attrs.class.split(/\s+/).filter(Boolean), file: path, line: el.line });
      }
    } else {
      let line = 1, last = 0;
      for (const m of text.matchAll(/\bclass(?:Name)?\s*=\s*(?:\{\s*)?(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/g)) {
        for (let k = last; k < m.index; k++) if (text.charCodeAt(k) === 10) line++;
        last = m.index;
        classLists.push({ classes: (m[1] ?? m[2] ?? m[3] ?? "").replace(/\$\{[^}]*\}/g, " ").split(/\s+/).filter(Boolean), file: path, line });
      }
    }
  }

  const rules = sheets.flatMap((s) => s.rules.map((r) => ({ ...r, inline: Boolean(s.inline) })));
  const keyframes = sheets.flatMap((s) => s.keyframes);
  const fontFaces = sheets.flatMap((s) => s.fontFaces);
  const hasExternalCss = sheets.some((s) => s.imports.length) || docs.some((d) => d.elements.some((e) => e.tag === "link" && /stylesheet/i.test(e.attrs.rel ?? "")));

  // Custom properties: the default set comes from :root, html, body and *.
  const vars = new Map(), defined = new Set();
  for (const r of rules) for (const d of r.decls) if (d.prop.startsWith("--")) {
    defined.add(d.prop);
    if (!r.media.length && /^(:root|html|body|\*|:host)(\s*,\s*(:root|html|body|\*|:host))*$/.test(r.selector.trim()) && !vars.has(d.prop)) vars.set(d.prop, d.value);
  }
  for (const s of sheets) for (const name of s.properties) defined.add(name);
  const resolveVars = (value, depth = 0) => {
    if (depth > 8 || !value.includes("var(")) return value;
    let out = "", i = 0;
    while (i < value.length) {
      const at = value.indexOf("var(", i);
      if (at < 0) { out += value.slice(i); break; }
      out += value.slice(i, at);
      let k = at + 4, d = 1;
      for (; k < value.length && d; k++) { if (value[k] === "(") d++; else if (value[k] === ")") d--; }
      const inner = value.slice(at + 4, k - 1);
      const comma = splitTop(inner, ",");
      const name = comma[0]?.trim();
      const fallback = inner.includes(",") ? inner.slice(inner.indexOf(",") + 1).trim() : null;
      const got = vars.has(name) ? vars.get(name) : fallback;
      if (got == null) return null;
      const sub = resolveVars(got, depth + 1);
      if (sub == null) return null;
      out += sub;
      i = k;
    }
    return out;
  };
  const color = (value) => { const v = value == null ? null : resolveVars(String(value)); return v == null ? null : parseColor(v.trim()); };

  // Merge declarations by selector text (outside conditional groups).
  const merged = new Map();
  for (const r of rules) {
    if (r.inline) continue;
    for (const sel of splitTop(r.selector, ",")) {
      const key = sel.replace(/\s+/g, " ").trim();
      if (!merged.has(key)) merged.set(key, { selector: key, decls: new Map(), line: r.line, file: r.file });
      if (!r.media.length || !merged.get(key).decls.size) for (const d of r.decls) merged.get(key).decls.set(d.prop, { ...d, file: r.file });
    }
  }
  const get = (sel, prop) => merged.get(sel)?.decls.get(prop);
  const bgOf = (decls) => {
    const bc = decls.get("background-color")?.value;
    const sh = decls.get("background")?.value;
    if (bc) return color(bc);
    if (!sh) return undefined;
    if (/gradient\(|url\(/i.test(sh)) return null;
    const hit = splitTop(resolveVars(sh) ?? "", " ").map(parseColor).find(Boolean);
    return hit ?? null;
  };
  const pageBg = (() => {
    for (const sel of ["body", "html", ":root"]) { const d = merged.get(sel)?.decls; const c = d && bgOf(d); if (c && c.a === 1) return c; }
    return { r: 255, g: 255, b: 255, a: 1 };
  })();

  const tokens = { colors: new Map(), fontSizes: new Map(), spacing: new Map(), radii: new Map(), durations: new Map(), easings: new Map(), families: new Map(), zIndex: new Map() };
  const bump = (map, key, where) => { const e = map.get(key) ?? { count: 0, first: where }; e.count++; map.set(key, e); };
  const stats = { declarations: 0, important: 0, firstImportant: null, glass: [], willChange: [], varUses: [], unresolvedColor: 0, hover: 0, focus: 0, responsive: false, motion: null, smoothScroll: null, reducedGuard: false };
  const sizePx = (value) => { const v = resolveVars(String(value)); return v == null ? null : toPx(v.trim()); };

  for (const r of rules) {
    const sel = r.selector, where = { file: r.file, line: r.line };
    const D = new Map(r.decls.map((d) => [d.prop, d]));
    const reduced = isReduced(r.media);
    if (reduced) stats.reducedGuard = true;
    if (r.media.length) stats.responsive = true;
    if (/:hover\b/.test(sel) && INTERACTIVE.test(sel)) stats.hover++;
    if (/:focus(-visible|-within)?\b/.test(sel)) stats.focus++;
    const bodyLike = /^(html|body|p|li|article|main|\.prose|\.content|\.text|\.body)$/i.test(baseSelector(sel).split(/\s*,\s*/)[0] ?? "");
    const headingLike = /(^|[\s>,])h[1-3](?![\w-])|\.(title|headline|display|hero)/i.test(sel);
    const fontPx = D.has("font-size") ? sizePx(D.get("font-size").value) : null;

    for (const d of r.decls) {
      stats.declarations++;
      if (d.important) { stats.important++; stats.firstImportant ??= { file: r.file, line: d.line }; }
      const at = { file: r.file, line: d.line };
      const v = d.value, vl = v.toLowerCase();
      for (const m of v.matchAll(/var\(\s*(--[\w-]+)\s*(,)?/g)) stats.varUses.push({ name: m[1], fallback: Boolean(m[2]), ...at, selector: sel });
      if (/clamp\(|min\(|max\(|auto-fit|auto-fill|\d(vw|vh|cqw|cqi|dvh|svh)\b/i.test(vl) && !d.prop.startsWith("--")) stats.responsive = true;
      if (d.prop.startsWith("--")) continue;

      if (/^(color|background|background-color|border(-\w+)*-color|border(-\w+)?|outline(-color)?|fill|stroke|box-shadow|text-shadow|caret-color|accent-color|text-decoration(-color)?)$/.test(d.prop)) {
        for (const c of colorsIn(resolveVars(v) ?? "")) if (c.color.a > 0) bump(tokens.colors, toHex({ ...c.color, a: 1 }), at);
      }
      if (d.prop === "font-size") {
        const px = sizePx(v);
        bump(tokens.fontSizes, vl, at);
        if (px !== null && px > 0 && px < T.minFontPx && !/sr-only|visually-hidden|screen-reader/i.test(sel)) add("type/font-size-floor", r.file, d.line, sel + " sets font-size " + v + " (" + round(px) + "px); the floor is " + T.minFontPx + "px.", { selector: sel, value: v, px: round(px) });
        else if (px !== null && px > 0 && bodyLike && px < T.minBodyFontPx) add("type/body-size", r.file, d.line, sel + " sets body text at " + v + " (" + round(px) + "px).", { selector: sel, value: v, px: round(px) });
        if (px !== null && /^(html|:root)$/.test(sel.trim()) && /px$/.test(vl.trim())) add("type/root-px", r.file, d.line, sel + " fixes the root font size at " + v + ".", { selector: sel, value: v });
      }
      if (d.prop === "line-height") {
        const unitless = /^\d*\.?\d+$/.test(vl.trim()) ? parseFloat(vl) : null;
        if (unitless !== null && bodyLike && unitless < T.minBodyLineHeight) add("type/line-height-tight", r.file, d.line, sel + " sets line-height " + v + " on running text.", { selector: sel, value: v });
        if (unitless !== null && headingLike && fontPx !== null && fontPx >= 32 && unitless > T.maxHeadingLineHeight) add("type/heading-line-height-loose", r.file, d.line, sel + " sets line-height " + v + " at " + round(fontPx) + "px.", { selector: sel, value: v });
        if (/px$/.test(vl.trim()) && bodyLike) add("type/line-height-unit", r.file, d.line, sel + " fixes line-height at " + v + ".", { selector: sel, value: v });
      }
      if (d.prop === "text-align" && vl === "justify" && !/auto/.test(D.get("hyphens")?.value ?? "")) add("type/justify-no-hyphens", r.file, d.line, sel + " justifies text without hyphens: auto.", { selector: sel });
      if (d.prop === "text-align" && vl === "center" && /^(html|body|p|article|main)$/i.test(sel.trim())) add("slop/centered-body", r.file, d.line, sel + " centres running text.", { selector: sel });
      if (d.prop === "text-transform" && vl === "uppercase" && !D.has("letter-spacing")) add("type/uppercase-no-tracking", r.file, d.line, sel + " sets capitals with no letter-spacing.", { selector: sel });
      if (d.prop === "letter-spacing" && /^-/.test(vl) && fontPx !== null && fontPx < 16) add("type/tight-tracking-small", r.file, d.line, sel + " tightens tracking (" + v + ") at " + round(fontPx) + "px.", { selector: sel, value: v });
      if (d.prop === "font-family" || (d.prop === "font" && /,|serif|sans|mono/.test(vl))) {
        const stackText = d.prop === "font" ? v.replace(/^.*?\d[\w.%/]*\s+(?=["'\w])/, "") : v;
        const resolved = resolveVars(stackText);
        const fams = primaryFamily(resolved ?? stackText);
        const first = fams[0]?.toLowerCase();
        if (first && !/^(inherit|initial|unset|revert)$/.test(first)) {
          bump(tokens.families, resolved == null ? "(custom property)" : first, at);
          if (resolved != null && !fams.some((f) => GENERIC_FAMILY.has(f.toLowerCase()))) add("type/no-fallback", r.file, d.line, sel + " names " + fams.join(", ") + " with no generic fallback.", { selector: sel, value: v });
        }
      }
      if (/^(margin|padding|gap|row-gap|column-gap)(-(top|right|bottom|left|inline|block)(-(start|end))?)?$/.test(d.prop)) {
        for (const tok of splitTop(resolveVars(v) ?? "", " ")) { const px = toPx(tok); if (px !== null && px !== 0) bump(tokens.spacing, round(Math.abs(px)), at); }
      }
      if (/^border(-(top|bottom|start|end)-(left|right|start|end))?-radius$/.test(d.prop)) {
        for (const tok of splitTop((resolveVars(v) ?? "").replace("/", " "), " ")) { const px = toPx(tok); if (px !== null && px > 0 && px < 500) bump(tokens.radii, round(px), at); }
      }
      if (d.prop === "z-index" && /^-?\d+$/.test(vl.trim())) {
        bump(tokens.zIndex, vl.trim(), at);
        if (Math.abs(parseInt(vl, 10)) > T.maxZIndex) add("tokens/z-index-magic", r.file, d.line, sel + " sets z-index " + v + ".", { selector: sel, value: v });
      }
      if (d.prop === "transition" || d.prop === "transition-property") {
        const layers = d.prop === "transition" ? parseTransitions(resolveVars(v) ?? v) : splitTop(v, ",").map((p) => ({ property: p.toLowerCase(), duration: toMs(D.get("transition-duration")?.value ?? "") ?? 0, easing: (D.get("transition-timing-function")?.value ?? "ease").toLowerCase() }));
        for (const t of layers) {
          if (vl.trim() === "none" || t.property === "none") continue;
          if (t.duration) bump(tokens.durations, t.duration + "ms", at);
          bump(tokens.easings, t.easing, at);
          const moves = MOVE_PROPS.has(t.property);
          if (moves && !reduced && !stats.motion) stats.motion = { ...at, selector: sel, what: "transition on " + t.property, keyframes: false };
          if (t.property === "all") add("motion/transition-all", r.file, d.line, sel + " transitions every property.", { selector: sel, value: v });
          else if (LAYOUT_PROPS.has(t.property)) add("motion/layout-property", r.file, d.line, sel + " transitions " + t.property + ", which forces layout on every frame.", { selector: sel, property: t.property });
          if (t.duration > T.maxTransitionMs) add("motion/duration-long", r.file, d.line, sel + " takes " + t.duration + "ms.", { selector: sel, ms: t.duration }, t.duration > 2 * T.maxTransitionMs ? "medium" : undefined);
          if (t.easing === "linear" && moves && t.duration) add("motion/linear-easing", r.file, d.line, sel + " moves with linear easing.", { selector: sel });
          if (t.easing === "ease-in" && t.duration) add("motion/ease-in-ui", r.file, d.line, sel + " uses ease-in, which starts slowly.", { selector: sel });
          const bz = bezier(t.easing);
          if (bz && (bz[1] > T.bezierOvershootMax || bz[3] > T.bezierOvershootMax || bz[1] < -0.3 || bz[3] < -0.3)) add("motion/overshoot", r.file, d.line, sel + " uses " + t.easing + ".", { selector: sel, easing: t.easing });
        }
      }
      if ((d.prop === "animation" || d.prop === "animation-name") && vl.trim() !== "none") {
        const layers = d.prop === "animation" ? parseAnimations(resolveVars(v) ?? v) : splitTop(v, ",").map((n) => ({ name: n, duration: toMs(D.get("animation-duration")?.value ?? "") ?? 0, easing: (D.get("animation-timing-function")?.value ?? "ease").toLowerCase(), infinite: /infinite/i.test(D.get("animation-iteration-count")?.value ?? "") }));
        for (const a of layers) {
          if (a.duration) bump(tokens.durations, a.duration + "ms", at);
          if (!reduced && (!stats.motion || !stats.motion.keyframes)) stats.motion = { ...at, selector: sel, what: "animation " + (a.name || "(unnamed)"), keyframes: true };
          if (a.infinite && !reduced && !LOADER.test(sel + " " + a.name)) add("motion/infinite-decorative", r.file, d.line, sel + " runs " + (a.name || "an animation") + " forever.", { selector: sel, animation: a.name });
        }
      }
      if (d.prop === "will-change" && vl !== "auto") stats.willChange.push({ ...at, selector: sel });
      if (d.prop === "scroll-behavior" && vl === "smooth" && !r.media.some((m) => /prefers-reduced-motion/i.test(m))) stats.smoothScroll = { ...at, selector: sel };
      if ((d.prop === "backdrop-filter" || d.prop === "-webkit-backdrop-filter") && /blur\(/.test(vl)) { if (d.prop === "backdrop-filter" || !D.has("backdrop-filter")) stats.glass.push({ ...at, selector: sel }); }
      if (d.prop === "transform" || d.prop === "scale") {
        const m = /scale(?:3d|X|Y)?\(\s*([\d.]+)/i.exec(v) ?? (d.prop === "scale" ? /^([\d.]+)/.exec(vl) : null);
        if (m && /:hover\b/.test(sel) && parseFloat(m[1]) > T.hoverScaleMax) add("motion/hover-scale", r.file, d.line, sel + " scales to " + m[1] + " on hover.", { selector: sel, scale: parseFloat(m[1]) });
      }
      if ((d.prop === "background" || d.prop === "background-image") && /gradient\(/.test(vl)) {
        const hs = colorsIn(resolveVars(v) ?? v).map((c) => rgbToHsl(c.color)).filter((h) => h.s >= 0.45 && h.l >= 0.25 && h.l <= 0.82);
        const violet = hs.filter((h) => h.h >= 235 && h.h <= 320), partner = hs.filter((h) => (h.h >= 190 && h.h < 235) || (h.h > 320 && h.h <= 350));
        if (violet.length && (partner.length || violet.length >= 2)) add("slop/purple-gradient", r.file, d.line, sel + " fills with a violet gradient: " + clip(v) + ".", { selector: sel, value: clip(v) });
      }
      if (d.prop === "box-shadow" || d.prop === "text-shadow") {
        for (const layer of splitTop(resolveVars(v) ?? "", ",")) {
          const lens = splitTop(layer, " ").map(toPx).filter((n) => n !== null);
          const c = colorsIn(layer)[0]?.color;
          if (c && lens.length >= 3 && lens[2] >= 20) { const h = rgbToHsl(c); if (h.s >= 0.5 && c.a >= 0.3 && h.l > 0.2 && h.l < 0.85) { add("slop/glow-shadow", r.file, d.line, sel + " casts a " + round(lens[2]) + "px coloured glow.", { selector: sel, value: clip(layer) }); break; } }
        }
      }
      if ((d.prop === "border-left" || d.prop === "border-inline-start") && !r.inline) {
        const w = splitTop(v, " ").map(toPx).find((n) => n !== null);
        const c = colorsIn(resolveVars(v) ?? "")[0]?.color;
        const radius = D.get("border-radius")?.value;
        if (w >= 3 && w <= 10 && radius && toPx(splitTop(radius, " ")[0]) > 0 && (!c || rgbToHsl(c).s > 0.25 || v.includes("var("))) add("slop/accent-stripe-card", r.file, d.line, sel + " pairs a " + w + "px left edge with rounded corners.", { selector: sel });
      }
      if ((d.prop === "-webkit-background-clip" || d.prop === "background-clip") && vl === "text") {
        const paint = (D.get("background")?.value ?? "") + (D.get("background-image")?.value ?? "");
        if (/gradient\(/i.test(paint) && (d.prop === "background-clip" || !D.has("background-clip"))) add("slop/gradient-text", r.file, d.line, sel + " fills text with a gradient.", { selector: sel });
      }
      if (d.prop === "width" && !r.media.length) {
        const px = toPx(vl.trim());
        if (px !== null && px > T.maxFixedWidthPx && !D.has("max-width") && /px$/.test(vl.trim())) add("layout/fixed-width", r.file, d.line, sel + " is fixed at " + v + " wide.", { selector: sel, value: v });
        if (vl.trim() === "100vw") add("layout/viewport-width", r.file, d.line, sel + " is 100vw wide.", { selector: sel });
      }
      if ((d.prop === "height" || d.prop === "min-height") && vl.trim() === "100vh" && !r.decls.some((o) => o.prop === d.prop && /d?s?vh/.test(o.value) && /(dvh|svh|lvh)/.test(o.value))) add("layout/viewport-height", r.file, d.line, sel + " uses 100vh with no dvh or svh fallback.", { selector: sel });
      if ((d.prop === "height" || d.prop === "min-height" || d.prop === "width") && INTERACTIVE.test(sel) && /^(a|button|input|select|\.btn|\.button)/i.test(sel.trim().split(/[\s,]/).pop() ?? "")) {
        const px = toPx(vl.trim());
        if (px !== null && px > 0 && px < T.minTapTargetPx && !/checkbox|radio|icon|dot|badge|indicator/i.test(sel)) add("a11y/tap-target-small", r.file, d.line, sel + " is " + round(px) + "px in one dimension.", { selector: sel, px: round(px) });
      }
      if ((d.prop === "outline" && /^(none|0|0px)\b/.test(vl.trim())) || (d.prop === "outline-style" && vl.trim() === "none") || (d.prop === "outline-width" && /^0(px)?$/.test(vl.trim()))) {
        const replaced = (decls) => ["box-shadow", "border", "border-color", "background", "background-color", "text-decoration", "outline-offset"].some((p) => decls.has(p) && !/^(none|0)$/.test(decls.get(p).value.trim()));
        const base = baseSelector(sel);
        const focusRules = rules.filter((o) => /:focus(-visible|-within)?\b/.test(o.selector) && !o.inline);
        const covers = focusRules.some((o) => {
          const od = new Map(o.decls.map((x) => [x.prop, x]));
          const shows = (od.has("outline") && !/^(none|0|0px)\b/.test(od.get("outline").value.trim())) || replaced(od);
          if (!shows) return false;
          return splitTop(o.selector, ",").some((s) => { const b = baseSelector(s); return b === "" || b === "*" || /^:where\(|^:is\(/.test(b) || splitTop(base, ",").some((mine) => b === mine.trim() || mine.trim().endsWith(" " + b) || b.endsWith(mine.trim())); });
        });
        const own = /:focus/.test(sel) && replaced(D);
        const mouseOnly = splitTop(sel, ",").every((part) => /:focus:not\(\s*:focus-visible\s*\)/.test(part));
        if (!own && !covers && !mouseOnly && !r.inline) add("a11y/outline-none", r.file, d.line, sel + " removes the focus outline and nothing replaces it.", { selector: sel });
      }
    }
  }

  // Contrast: colour and background decided for the same selector.
  for (const m of merged.values()) {
    const sel = m.selector;
    if (/:disabled|\[disabled|aria-disabled|::placeholder|::selection|:visited/.test(sel)) continue;
    const base = merged.get(baseSelector(sel));
    const lookup = (p) => m.decls.get(p) ?? (base && base !== m ? base.decls.get(p) : undefined);
    const fgDecl = lookup("color");
    if (!fgDecl) continue;
    const both = new Map([...(base && base !== m ? base.decls : []), ...m.decls]);
    const ownBg = bgOf(both);
    const plain = /^(body|html|p|li|a|h[1-6]|small|label|blockquote|figcaption|td|th|dd|dt|span|strong|em)$/i.test(sel);
    const fg = color(fgDecl.value);
    let bg = ownBg === undefined ? (plain ? pageBg : null) : ownBg;
    if (!fg || !bg || /inherit|currentcolor/i.test(fgDecl.value)) { stats.unresolvedColor++; continue; }
    if (bg.a < 1) bg = blend(bg, pageBg);
    if (!(m.decls.has("color") || m.decls.has("background") || m.decls.has("background-color"))) continue;
    const ratio = contrastRatio(fg, bg);
    const px = both.has("font-size") ? sizePx(both.get("font-size").value) : null;
    const weight = parseInt(both.get("font-weight")?.value ?? "", 10) || (/bold/.test(both.get("font-weight")?.value ?? "") ? 700 : 400);
    const large = px !== null && (px >= 24 || (px >= 18.66 && weight >= 700));
    const need = large ? T.contrastLarge : T.contrastNormal;
    if (ratio < need) add("a11y/contrast-text", m.decls.get("color")?.file ?? m.file, (m.decls.get("color") ?? fgDecl).line, sel + " sets " + toHex(fg) + " on " + toHex(bg) + ": " + ratio.toFixed(2) + ":1, needs " + need + ":1.", { selector: sel, foreground: toHex(fg), background: toHex(bg), ratio: Number(ratio.toFixed(2)), required: need });
  }

  // Sheet-wide checks.
  const firstRule = rules.find((r) => !r.inline);
  const anyCss = rules.some((r) => !r.inline);
  if (stats.motion && !stats.reducedGuard) add("motion/no-reduced-motion", stats.motion.file, stats.motion.line, stats.motion.selector + " has " + stats.motion.what + ", and no prefers-reduced-motion rule exists in the audited styles.", { selector: stats.motion.selector }, stats.motion.keyframes ? "high" : "medium");
  if (stats.smoothScroll) add("motion/smooth-scroll-unguarded", stats.smoothScroll.file, stats.smoothScroll.line, stats.smoothScroll.selector + " turns on smooth scrolling for everyone.", { selector: stats.smoothScroll.selector });
  if (stats.glass.length >= T.glassRuleCount) add("slop/glass-everywhere", stats.glass[0].file, stats.glass[0].line, stats.glass.length + " rules blur their backdrop.", { count: stats.glass.length, selectors: stats.glass.slice(0, 5).map((g) => g.selector) });
  if (stats.willChange.length > 3 || stats.willChange.some((w) => w.selector.trim() === "*")) add("motion/will-change-sprawl", stats.willChange[0].file, stats.willChange[0].line, stats.willChange.length + " rules set will-change.", { count: stats.willChange.length });
  if (stats.hover >= 2 && !stats.focus) add("a11y/no-focus-style", firstRule.file, firstRule.line, stats.hover + " hover rules on interactive elements and no :focus or :focus-visible rule.", { hover_rules: stats.hover });
  for (const kf of keyframes) {
    if (isReduced(kf.media)) continue;
    const props = [...new Set(kf.steps.flatMap((s) => s.decls.map((d) => d.prop)).filter((p) => LAYOUT_PROPS.has(p)))];
    if (props.length) add("motion/layout-property", kf.file, kf.line, "@keyframes " + kf.name + " animates " + props.join(", ") + ".", { keyframes: kf.name, properties: props });
  }
  for (const ff of fontFaces) if (!ff.decls.some((d) => d.prop === "font-display")) add("type/font-display", ff.file, ff.line, "@font-face " + (ff.decls.find((d) => d.prop === "font-family")?.value ?? "") + " has no font-display.", {});
  const seenVar = new Set();
  for (const use of stats.varUses) {
    if (defined.has(use.name) || use.fallback || seenVar.has(use.name)) continue;
    seenVar.add(use.name);
    if (hasExternalCss) continue;
    add("tokens/undefined-var", use.file, use.line, use.selector + " reads " + use.name + ", which no audited source defines.", { name: use.name });
  }
  const sorted = (map) => [...map.entries()].sort((a, b) => b[1].count - a[1].count);
  const first = (map) => map.values().next().value?.first ?? { file: firstRule?.file ?? "", line: 0 };
  if (tokens.families.size > T.maxFontFamilies) add("type/too-many-families", first(tokens.families).file, first(tokens.families).line, tokens.families.size + " typefaces lead a font stack: " + [...tokens.families.keys()].join(", ") + ".", { families: [...tokens.families.keys()] });
  if (anyCss && !tokens.families.size && docs.some((d) => d.full) && !hasExternalCss) add("type/no-font-family", firstRule.file, firstRule.line, "No rule sets a font-family.", {});
  if (tokens.fontSizes.size > T.maxFontSizes) add("tokens/font-size-sprawl", first(tokens.fontSizes).file, first(tokens.fontSizes).line, tokens.fontSizes.size + " different font sizes.", { count: tokens.fontSizes.size, values: sorted(tokens.fontSizes).map(([k]) => k).slice(0, 16) });
  if (tokens.colors.size > T.maxColors) add("tokens/color-sprawl", first(tokens.colors).file, first(tokens.colors).line, tokens.colors.size + " different colours.", { count: tokens.colors.size });
  const cols = [...tokens.colors.keys()].map((h) => ({ h, c: parseColor(h) }));
  const near = [];
  for (let a = 0; a < cols.length && near.length < 8; a++) for (let b = a + 1; b < cols.length && near.length < 8; b++) {
    const d = Math.hypot(cols[a].c.r - cols[b].c.r, cols[a].c.g - cols[b].c.g, cols[a].c.b - cols[b].c.b);
    if (d > 0 && d <= T.nearColorDistance) near.push([cols[a].h, cols[b].h]);
  }
  if (near.length) add("tokens/near-duplicate-colors", tokens.colors.get(near[0][1]).first.file, tokens.colors.get(near[0][1]).first.line, near.length + " colour pairs differ by a hair, such as " + near[0].join(" and ") + ".", { pairs: near });
  const spacing = [...tokens.spacing.keys()];
  const offGrid = spacing.filter((px) => px > 2 && px % T.spacingGridPx !== 0);
  if (spacing.length >= 6 && offGrid.length / spacing.length > T.maxOffGridShare) add("tokens/spacing-off-grid", tokens.spacing.get(offGrid[0]).first.file, tokens.spacing.get(offGrid[0]).first.line, offGrid.length + " of " + spacing.length + " spacing values sit off the " + T.spacingGridPx + "px grid: " + offGrid.slice(0, 8).map((n) => n + "px").join(", ") + ".", { off_grid: offGrid.slice(0, 16) });
  if (tokens.radii.size > T.maxRadii) add("tokens/radius-sprawl", first(tokens.radii).file, first(tokens.radii).line, tokens.radii.size + " different corner radii: " + [...tokens.radii.keys()].map((n) => n + "px").join(", ") + ".", { values: [...tokens.radii.keys()] });
  if (tokens.durations.size > T.maxDurations) add("tokens/duration-sprawl", first(tokens.durations).file, first(tokens.durations).line, tokens.durations.size + " different durations: " + [...tokens.durations.keys()].join(", ") + ".", { values: [...tokens.durations.keys()] });
  if (stats.important >= 8 && stats.important / Math.max(1, stats.declarations) > T.maxImportantShare) {
    const impAt = stats.firstImportant ?? firstRule ?? rules[0] ?? { file: "", line: 0 };
    add("tokens/important-overuse", impAt.file, impAt.line, stats.important + " of " + stats.declarations + " declarations use !important.", { count: stats.important });
  }
  if (rules.filter((r) => !r.inline).length >= 40 && !stats.responsive) add("layout/not-responsive", firstRule.file, firstRule.line, "No media query, container query or fluid size in " + rules.length + " rules.", {});

  // Markup checks.
  for (const doc of docs) {
    const f = doc.file;
    if (doc.full) {
      const htmlEl = doc.elements.find((e) => e.tag === "html");
      if (htmlEl && !htmlEl.attrs.lang) add("a11y/html-lang", f, htmlEl.line, "<html> has no lang attribute.", {});
      const vp = doc.elements.find((e) => e.tag === "meta" && /^viewport$/i.test(e.attrs.name ?? ""));
      if (!vp) add("a11y/missing-viewport", f, htmlEl?.line ?? 1, "The page has no viewport meta tag.", {});
      else if (/user-scalable\s*=\s*(no|0)|maximum-scale\s*=\s*1(\.0*)?(\D|$)/i.test(vp.attrs.content ?? "")) add("a11y/viewport-zoom-locked", f, vp.line, "The viewport tag stops readers zooming: " + vp.attrs.content + ".", { content: vp.attrs.content });
    }
    const labelFor = new Set(doc.elements.filter((e) => e.tag === "label" && e.attrs.for).map((e) => e.attrs.for));
    const inlineStyles = doc.elements.filter((e) => e.attrs.style);
    if (inlineStyles.length > T.inlineStyleCount) add("tokens/inline-style-sprawl", f, inlineStyles[0].line, inlineStyles.length + " elements carry inline styles.", { count: inlineStyles.length });
    const within = (el, tag) => { for (let e = el.parentEl; e; e = e.parentEl) if (e.tag === tag) return true; return false; };
    for (const el of doc.elements) {
      const a = el.attrs;
      const named = a["aria-label"] || a["aria-labelledby"] || a.title;
      if (el.tag === "img" && !("alt" in a) && a.role !== "presentation" && a["aria-hidden"] !== "true") add("a11y/img-alt", f, el.line, "<img" + (a.src ? " src=\"" + clip(a.src, 40) + "\"" : "") + "> has no alt attribute.", {});
      if ((el.tag === "button" || (el.tag === "a" && "href" in a)) && !el.hasText && !named && !doc.elements.some((c) => c.parentEl === el && ((c.tag === "img" && c.attrs.alt) || c.attrs["aria-label"] || (c.tag === "svg" && c.attrs["aria-label"])))) add("a11y/control-no-name", f, el.line, "<" + el.tag + "> has no text and no aria-label.", {});
      if (el.tag === "input" && !/^(hidden|submit|button|reset|image)$/i.test(a.type ?? "") && !named && !(a.id && labelFor.has(a.id)) && !within(el, "label")) add("a11y/input-no-label", f, el.line, "<input" + (a.name ? " name=\"" + a.name + "\"" : "") + "> has no label.", {});
      if ((el.tag === "select" || el.tag === "textarea") && !named && !(a.id && labelFor.has(a.id)) && !within(el, "label")) add("a11y/input-no-label", f, el.line, "<" + el.tag + "> has no label.", {});
      if (("onclick" in a || "@click" in a || "on:click" in a) && /^(div|span|li|p|img|section|td|tr)$/.test(el.tag) && !a.role && !("tabindex" in a)) add("a11y/click-nonbutton", f, el.line, "<" + el.tag + "> handles clicks but is not focusable.", {});
      if (/^[1-9]\d*$/.test(a.tabindex ?? "")) add("a11y/positive-tabindex", f, el.line, "<" + el.tag + " tabindex=\"" + a.tabindex + "\"> overrides the tab order.", {});
    }
    const emoji = doc.texts.filter((t) => /^(h[1-6]|button|a|li|summary|dt|th|span|div|p|strong)$/.test(t.parent) && EMOJI.test(t.text));
    if (emoji.length >= T.emojiIconCount) add("slop/emoji-icons", f, emoji[0].line, emoji.length + " headings or labels open with an emoji.", { count: emoji.length });
    for (const t of doc.texts) { const m = PLACEHOLDER.exec(t.text); if (m) add("slop/placeholder-copy", f, t.line, "Placeholder copy: \"" + clip(t.text, 60) + "\".", { match: m[0] }); }
    for (const el of doc.elements) if (el.attrs.placeholder && /lorem ipsum/i.test(el.attrs.placeholder)) add("slop/placeholder-copy", f, el.line, "Placeholder copy in a field hint.", {});
  }

  // Utility-class checks (class and className strings).
  let glassClasses = 0, firstGlass = null;
  for (const { classes, file, line } of classLists) {
    const has = (re) => classes.some((c) => re.test(c));
    if (has(/^(focus:|focus-visible:)?outline-none$/) && !has(/^(focus|focus-visible|focus-within):(ring|outline-(?!none)|border|shadow|bg|underline)/)) add("a11y/outline-none", file, line, "outline-none with no focus-visible ring, outline or border utility.", { classes: clip(classes.join(" "), 120) });
    if (has(/^transition-all$/)) add("motion/transition-all", file, line, "transition-all animates every property.", {});
    if (has(/^bg-clip-text$/) && has(/^text-transparent$/) && has(/^bg-(gradient|linear|radial|conic)-/)) add("slop/gradient-text", file, line, "Text filled with a gradient.", {});
    if (has(/^bg-(gradient|linear)-to-/) && has(/^(from|via)-(purple|violet|indigo|fuchsia)-\d+/) && has(/^(via|to)-(pink|purple|blue|indigo|fuchsia|violet|sky|cyan)-\d+/)) add("slop/purple-gradient", file, line, "Violet gradient utilities: " + classes.filter((c) => /^(from|via|to)-/.test(c)).join(" ") + ".", {});
    for (const c of classes) {
      let m = /^(?:[\w-]+:)*text-\[(\d+(?:\.\d+)?)px\]$/.exec(c);
      if (m && parseFloat(m[1]) < T.minFontPx) add("type/font-size-floor", file, line, c + " sets type at " + m[1] + "px.", { px: parseFloat(m[1]) });
      m = /^(?:[\w-]+:)*duration-(?:\[(\d+)ms\]|(\d+))$/.exec(c);
      if (m && parseInt(m[1] ?? m[2], 10) > T.maxTransitionMs) add("motion/duration-long", file, line, c + " takes " + (m[1] ?? m[2]) + "ms.", { ms: parseInt(m[1] ?? m[2], 10) });
    }
    if (has(/^animate-(bounce|ping)$/) && !has(/^motion-(reduce|safe):/)) add("motion/infinite-decorative", file, line, "Endless " + classes.find((c) => /^animate-/.test(c)) + " with no motion-reduce variant.", {});
    if (has(/^backdrop-blur/)) { glassClasses++; firstGlass ??= { file, line }; }
  }
  if (glassClasses >= T.glassRuleCount && !stats.glass.length) add("slop/glass-everywhere", firstGlass.file, firstGlass.line, glassClasses + " elements blur their backdrop.", { count: glassClasses });

  findings.sort((a, b) => RANK[b.severity] - RANK[a.severity] || (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  const render_checks = RULES.filter((r) => r.tier === "needs_render" && !off(r.id)).map((r) => ({
    rule_id: r.id, tier: r.tier, severity: r.severity, status: "needs_render", title: r.title, how: r.fix,
    ...(r.id === "render/contrast-computed" ? { unresolved_static: stats.unresolvedColor } : {}),
  }));
  const count = (sev) => findings.filter((f) => f.severity === sev).length;
  const summary = { high: count("high"), medium: count("medium"), low: count("low"), needs_render: render_checks.length, sources: audited, rules: rules.length };
  const list = (map, n = 24) => sorted(map).slice(0, n).map(([value, e]) => ({ value, count: e.count }));
  return {
    rules_version: RULES_VERSION,
    mode: "static",
    verdict: summary.high ? "fail" : summary.medium || summary.low ? "warn" : "static_clean",
    summary,
    findings,
    render_checks,
    tokens: { colors: list(tokens.colors), font_sizes: list(tokens.fontSizes), spacing_px: list(tokens.spacing), radii_px: list(tokens.radii), durations: list(tokens.durations), easings: list(tokens.easings), font_families: list(tokens.families), z_index: list(tokens.zIndex), custom_properties: defined.size },
    ...(Object.keys(truncated).length ? { truncated } : {}),
    effective_config: { ...T, disable: cfg.disable },
    ...(cfg.unknown.length || cfg.badRules.length ? { config_problems: { unknown_keys: cfg.unknown, unknown_rules: cfg.badRules } } : {}),
  };
}

export const auditCss = (text, opts = {}) => auditSources([{ path: opts.file ?? "input.css", text, kind: opts.syntax === "scss" ? "scss" : "css" }], opts);
export const auditHtml = (text, opts = {}) => auditSources([{ path: opts.file ?? "input.html", text, kind: "html" }], opts);

// Folds measurements from a rendered page into a static result. Each
// measurement is { rule_id, status: "pass" | "fail", message?, evidence? } for
// a needs_render rule; rules with no measurement stay needs_render.
export function mergeRenderResults(result, measurements = []) {
  const byId = new Map(measurements.filter((m) => RULE_BY_ID.get(m.rule_id)?.tier === "needs_render" && (m.status === "pass" || m.status === "fail")).map((m) => [m.rule_id, m]));
  const render_checks = result.render_checks.map((c) => (byId.has(c.rule_id) ? { ...c, status: byId.get(c.rule_id).status, ...(byId.get(c.rule_id).message ? { message: byId.get(c.rule_id).message } : {}), ...(byId.get(c.rule_id).evidence ? { evidence: byId.get(c.rule_id).evidence } : {}) } : c));
  const failed = render_checks.filter((c) => c.status === "fail");
  const pending = render_checks.filter((c) => c.status === "needs_render").length;
  const high = result.summary.high + failed.filter((c) => c.severity === "high").length;
  const other = result.summary.medium + result.summary.low + failed.filter((c) => c.severity !== "high").length;
  return { ...result, mode: pending ? "static+partial_render" : "rendered", render_checks, summary: { ...result.summary, needs_render: pending, render_failed: failed.length }, verdict: high ? "fail" : other ? "warn" : pending ? "static_clean" : "clean" };
}

export function meetsThreshold(result, failOn = "high") {
  const floor = RANK[failOn] ?? RANK.high;
  return result.findings.some((f) => RANK[f.severity] >= floor) || result.render_checks.some((c) => c.status === "fail" && RANK[c.severity] >= floor);
}

export function formatReport(result, { title = "Craft audit" } = {}) {
  const s = result.summary;
  const lines = [title + ": " + result.verdict + " (" + s.high + " high, " + s.medium + " medium, " + s.low + " low; " + s.sources + " sources, " + s.rules + " rules)"];
  for (const f of result.findings) lines.push("  " + f.severity.toUpperCase().padEnd(6) + " " + f.rule_id + "  " + f.file + (f.line ? ":" + f.line : "") + "\n         " + f.message + "\n         Fix: " + f.fix);
  if (result.truncated) lines.push("  More of the same not listed: " + Object.entries(result.truncated).map(([k, v]) => k + " +" + v).join(", "));
  const pending = result.render_checks.filter((c) => c.status === "needs_render");
  if (pending.length) {
    lines.push("Not checked (needs a rendered page, so never counted as passed):");
    for (const c of pending) lines.push("  NEEDS_RENDER " + c.rule_id + "  " + c.title);
  }
  return lines.join("\n") + "\n";
}

function round(n) { return Math.round(n * 100) / 100; }
function clip(s, n = 80) { const t = String(s).replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "\u2026" : t; }
