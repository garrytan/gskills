import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_CONFIG, LIMITS, RULES, RULES_VERSION,
  auditCss, auditHtml, auditSources, blend, colorsIn, contrastRatio, estimateTextWidth, formatReport, meetsThreshold,
  mergeRenderResults, parseColor, parseCss, relativeLuminance, resolveConfig, rgbToHsl, scanHtml, sourceKind, splitTop, toHex, toPx, wrapText,
} from "../../lib/css-audit.mjs";

const REPO = join(import.meta.dirname, "..", "..");
const ids = (r) => [...new Set(r.findings.map((f) => f.rule_id))];
const CLEAN_CSS = "body{color:#222222;background:#ffffff;font:16px/1.5 system-ui,sans-serif}";

// One small source per static rule that must make that rule fire.
const FIRES_CSS = {
  "slop/gradient-text": ".h{background:linear-gradient(90deg,#f00,#00f);-webkit-background-clip:text;background-clip:text;color:transparent}",
  "slop/purple-gradient": ".hero{background:linear-gradient(135deg,#6366f1,#a855f7 50%,#ec4899)}",
  "slop/glass-everywhere": ".a{backdrop-filter:blur(8px)}.b{backdrop-filter:blur(8px)}.c{backdrop-filter:blur(12px)}.d{backdrop-filter:blur(4px)}",
  "slop/glow-shadow": ".card{box-shadow:0 0 40px rgba(168,85,247,0.6)}",
  "slop/accent-stripe-card": ".card{border-left:4px solid #a855f7;border-radius:12px}",
  "slop/centered-body": "body{text-align:center}",
  "type/font-size-floor": ".fine{font-size:9px}",
  "type/body-size": "body{font-size:12px}",
  "type/line-height-tight": "p{line-height:1.1}",
  "type/heading-line-height-loose": "h1{font-size:48px;line-height:1.8}",
  "type/line-height-unit": "p{font-size:16px;line-height:20px}",
  "type/justify-no-hyphens": "p{text-align:justify}",
  "type/uppercase-no-tracking": ".label{text-transform:uppercase;font-size:12px}",
  "type/tight-tracking-small": ".small{font-size:12px;letter-spacing:-0.05em}",
  "type/no-fallback": "body{font-family:Poppins}",
  "type/too-many-families": ".a{font-family:Aa,serif}.b{font-family:Bb,serif}.c{font-family:Cc,serif}.d{font-family:Dd,serif}",
  "type/font-display": "@font-face{font-family:Brand;src:url(brand.woff2)}",
  "type/root-px": "html{font-size:14px}",
  "motion/transition-all": ".btn{transition:all 200ms ease-out}",
  "motion/layout-property": ".panel{transition:height 200ms ease-out}",
  "motion/duration-long": ".drawer{transition:transform 900ms ease-out}",
  "motion/linear-easing": ".drawer{transition:transform 200ms linear}",
  "motion/ease-in-ui": ".drawer{transition:transform 200ms ease-in}",
  "motion/overshoot": ".pop{transition:transform 300ms cubic-bezier(0.34,2.2,0.64,1)}",
  "motion/no-reduced-motion": "@keyframes spin{to{transform:rotate(360deg)}}.s{animation:spin 1s linear infinite}",
  "motion/infinite-decorative": "@keyframes bob{50%{transform:translateY(-4px)}}.blob{animation:bob 3s ease-in-out infinite}@media (prefers-reduced-motion: reduce){.blob{animation:none}}",
  "motion/hover-scale": ".card:hover{transform:scale(1.25)}",
  "motion/will-change-sprawl": ".a{will-change:transform}.b{will-change:opacity}.c{will-change:transform}.d{will-change:transform}.e{will-change:transform}.f{will-change:transform}",
  "motion/smooth-scroll-unguarded": "html{scroll-behavior:smooth}",
  "a11y/outline-none": ".btn:focus{outline:none}",
  "a11y/no-focus-style": ".btn:hover{background:#eee}.link:hover{color:#000}",
  "a11y/contrast-text": ".note{color:#aaaaaa;background:#ffffff}",
  "a11y/tap-target-small": "button.close{width:16px;height:16px}",
  "tokens/undefined-var": ".a{color:var(--brand)}",
  "tokens/color-sprawl": Array.from({ length: 20 }, (_, i) => `.c${i}{color:hsl(${i * 18} 60% 30%)}`).join(""),
  "tokens/near-duplicate-colors": ".a{color:#333333}.b{color:#343434}.c{color:#323232}",
  "tokens/font-size-sprawl": Array.from({ length: 10 }, (_, i) => `.f${i}{font-size:${13 + i}px}`).join(""),
  "tokens/spacing-off-grid": ".a{padding:13px}.b{margin:7px}.c{gap:11px}.d{padding:5px 9px}.e{margin:16px 8px}",
  "tokens/radius-sprawl": Array.from({ length: 7 }, (_, i) => `.r${i}{border-radius:${3 + i * 2}px}`).join(""),
  "tokens/duration-sprawl": Array.from({ length: 7 }, (_, i) => `.d${i}{transition:opacity ${110 + i * 30}ms ease-out}`).join(""),
  "tokens/z-index-magic": ".modal{z-index:99999}",
  "tokens/important-overuse": Array.from({ length: 9 }, (_, i) => `.i${i}{margin:${i * 4}px !important}`).join("") + ".c{padding:0}",
  "layout/fixed-width": ".wrap{width:1200px}",
  "layout/viewport-width": ".full{width:100vw}",
  "layout/viewport-height": ".hero{height:100vh}",
};
const FIRES_HTML = {
  "slop/placeholder-copy": "<p>Lorem ipsum dolor sit amet</p>",
  "slop/emoji-icons": "<ul><li>\u{1F680} Fast</li><li>\u{1F512} Safe</li><li>\u2728 Nice</li><li>\u{1F4A1} Smart</li></ul>",
  "a11y/viewport-zoom-locked": '<html lang="en"><head><meta name="viewport" content="width=device-width, user-scalable=no"></head><body><p>Hi</p></body></html>',
  "a11y/missing-viewport": "<html lang=\"en\"><head><title>x</title></head><body><p>Hi</p></body></html>",
  "a11y/html-lang": "<html><head><meta name=\"viewport\" content=\"width=device-width\"></head><body><p>Hi</p></body></html>",
  "a11y/img-alt": '<img src="a.png">',
  "a11y/control-no-name": '<button><svg viewBox="0 0 1 1"></svg></button>',
  "a11y/input-no-label": '<input type="text" name="q">',
  "a11y/click-nonbutton": '<div onclick="go()">Go</div>',
  "a11y/positive-tabindex": '<a href="/x" tabindex="3">x</a>',
  "tokens/inline-style-sprawl": Array.from({ length: 18 }, (_, i) => `<p style="margin-top:${i}px">x</p>`).join(""),
  "layout/not-responsive": "<html lang=\"en\"><head><meta name=\"viewport\" content=\"width=device-width\"><style>" + Array.from({ length: 45 }, (_, i) => `.x${i}{padding:8px}`).join("") + "</style></head><body><p>Hi</p></body></html>",
  "type/no-font-family": "<html lang=\"en\"><head><meta name=\"viewport\" content=\"width=device-width\"><style>body{color:#111}</style></head><body><p>Hi</p></body></html>",
};

// Sources that look close to a fault and must stay quiet for that rule.
const QUIET = {
  "a11y/outline-none": [".btn:focus{outline:none;box-shadow:0 0 0 3px #1d4ed8}", ".btn:focus{outline:none}.btn:focus-visible{outline:2px solid #1d4ed8}", ".btn:focus:not(:focus-visible){outline:none}"],
  "a11y/contrast-text": [".note{color:#595959;background:#ffffff}", ".btn:disabled{color:#aaaaaa;background:#ffffff}", ".hero{color:#ffffff;background:url(photo.jpg)}"],
  "motion/no-reduced-motion": ["@keyframes spin{to{transform:rotate(360deg)}}.s{animation:spin 1s linear infinite}@media (prefers-reduced-motion: reduce){.s{animation:none}}"],
  "motion/infinite-decorative": ["@keyframes spin{to{transform:rotate(360deg)}}.spinner{animation:spin 1s linear infinite}@media (prefers-reduced-motion: reduce){.spinner{animation-duration:4s}}"],
  "type/font-size-floor": [".sr-only{font-size:1px}", ".fine{font-size:12px}"],
  "type/no-fallback": ["body{font-family:Inter,system-ui,sans-serif}", "body{font-family:var(--font-body)}", "code{font-family:inherit}"],
  "layout/viewport-height": [".hero{min-height:100vh;min-height:100dvh}"],
  "layout/fixed-width": [".wrap{width:1200px;max-width:100%}", ".icon{width:24px}"],
  "tokens/undefined-var": [":root{--brand:#123456}.a{color:var(--brand)}", ".a{color:var(--brand, #123456)}"],
  "motion/transition-all": [".btn{transition:background-color 150ms ease-out}"],
  "motion/linear-easing": [".bar{transition:opacity 150ms linear}"],
  "slop/purple-gradient": [".hero{background:linear-gradient(180deg,#0f172a,#1e293b)}"],
  "type/uppercase-no-tracking": [".label{text-transform:uppercase;letter-spacing:0.06em;font-size:12px}"],
  "tokens/z-index-magic": [".modal{z-index:100}"],
};

describe("rule table", () => {
  test("every rule has a unique id, a family, a tier, a severity and a fix", () => {
    expect(RULES_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new Set(RULES.map((r) => r.id)).size).toBe(RULES.length);
    for (const r of RULES) {
      expect(r.id).toMatch(/^[a-z0-9]+\/[a-z0-9-]+$/);
      expect(r.id.startsWith(r.family + "/")).toBe(true);
      expect(["static_certain", "needs_render"]).toContain(r.tier);
      expect(["low", "medium", "high"]).toContain(r.severity);
      expect(r.title.length).toBeGreaterThan(3);
      expect(r.fix.length).toBeGreaterThan(10);
    }
  });

  test("every static rule but the size guard has a source that fires it", () => {
    const covered = new Set([...Object.keys(FIRES_CSS), ...Object.keys(FIRES_HTML)]);
    const missing = RULES.filter((r) => r.tier === "static_certain" && !covered.has(r.id)).map((r) => r.id);
    expect(missing).toEqual(["audit/source-skipped"]);
  });

  for (const [id, css] of Object.entries(FIRES_CSS)) {
    test("fires " + id, () => {
      const r = auditCss(css);
      const hit = r.findings.find((f) => f.rule_id === id);
      expect(hit, "findings: " + ids(r).join(", ")).toBeDefined();
      expect(hit.line).toBeGreaterThan(0);
      expect(hit.tier).toBe("static_certain");
      expect(hit.fix).toBe(RULES.find((x) => x.id === id).fix);
    });
  }
  for (const [id, html] of Object.entries(FIRES_HTML)) {
    test("fires " + id, () => {
      const r = auditHtml(html);
      expect(ids(r), "findings: " + ids(r).join(", ")).toContain(id);
    });
  }
  for (const [id, list] of Object.entries(QUIET)) {
    test("stays quiet: " + id, () => {
      for (const css of list) expect(auditCss(css).findings.filter((f) => f.rule_id === id).map((f) => css + " -> " + f.message)).toEqual([]);
    });
  }
});

describe("verdicts never claim what was not checked", () => {
  test("a clean static run is static_clean and lists every render check as not run", () => {
    const r = auditCss(CLEAN_CSS);
    expect(r.findings).toEqual([]);
    expect(r.mode).toBe("static");
    expect(r.verdict).toBe("static_clean");
    const renderRules = RULES.filter((x) => x.tier === "needs_render").map((x) => x.id);
    expect(renderRules.length).toBeGreaterThanOrEqual(6);
    expect(r.render_checks.map((c) => c.rule_id)).toEqual(renderRules);
    expect(r.render_checks.every((c) => c.status === "needs_render")).toBe(true);
    expect(r.summary.needs_render).toBe(renderRules.length);
    const text = formatReport(r);
    expect(text).toContain("static_clean");
    expect(text).toContain("never counted as passed");
    expect(text.split("\n")[0]).toMatch(/^Craft audit: static_clean /);
    expect(text).not.toMatch(/\bPASS\b/);
  });

  test("no static result carries a passed status or a clean verdict", () => {
    for (const css of [CLEAN_CSS, ...Object.values(FIRES_CSS)]) {
      const r = auditCss(css);
      expect(["static_clean", "warn", "fail"]).toContain(r.verdict);
      expect(JSON.stringify(r)).not.toContain('"status":"pass"');
    }
  });

  test("render measurements turn the verdict clean only when all of them pass", () => {
    const base = auditCss(CLEAN_CSS);
    const all = mergeRenderResults(base, base.render_checks.map((c) => ({ rule_id: c.rule_id, status: "pass" })));
    expect(all.verdict).toBe("clean");
    expect(all.mode).toBe("rendered");
    expect(all.summary.needs_render).toBe(0);
    const some = mergeRenderResults(base, [{ rule_id: "render/tap-target", status: "pass" }]);
    expect(some.verdict).toBe("static_clean");
    expect(some.mode).toBe("static+partial_render");
    expect(some.summary.needs_render).toBe(base.render_checks.length - 1);
    expect(base.verdict).toBe("static_clean");
  });

  test("a failed render measurement fails at its severity", () => {
    const base = auditCss(CLEAN_CSS);
    const high = mergeRenderResults(base, [{ rule_id: "render/focus-indicator", status: "fail", message: "No ring on .btn" }]);
    expect(high.verdict).toBe("fail");
    expect(high.summary.render_failed).toBe(1);
    expect(high.render_checks.find((c) => c.rule_id === "render/focus-indicator").message).toBe("No ring on .btn");
    expect(meetsThreshold(high, "high")).toBe(true);
    const medium = mergeRenderResults(base, [{ rule_id: "render/tap-target", status: "fail" }]);
    expect(medium.verdict).toBe("warn");
    expect(meetsThreshold(medium, "high")).toBe(false);
    expect(meetsThreshold(medium, "medium")).toBe(true);
  });

  test("a measurement cannot pass a static rule or an unknown rule", () => {
    const base = auditCss(".btn:focus{outline:none}");
    const merged = mergeRenderResults(base, [{ rule_id: "a11y/outline-none", status: "pass" }, { rule_id: "render/made-up", status: "pass" }, { rule_id: "render/tap-target", status: "maybe" }]);
    expect(merged.verdict).toBe("fail");
    expect(ids(merged)).toContain("a11y/outline-none");
    expect(merged.summary.needs_render).toBe(base.render_checks.length);
  });

  test("contrast pairs that cannot be read from source are counted, not guessed", () => {
    const r = auditCss(".a{color:inherit;background:#fff}.b{color:#777}.c{color:var(--x)}");
    expect(ids(r)).not.toContain("a11y/contrast-text");
    expect(r.render_checks.find((c) => c.rule_id === "render/contrast-computed").unresolved_static).toBeGreaterThanOrEqual(2);
  });
});

describe("thresholds, switches and limits", () => {
  test("meetsThreshold follows severity order", () => {
    const r = auditCss(".fine{font-size:9px}");
    expect(r.verdict).toBe("warn");
    expect(meetsThreshold(r, "high")).toBe(false);
    expect(meetsThreshold(r, "medium")).toBe(true);
    expect(meetsThreshold(r, "low")).toBe(true);
    expect(meetsThreshold(auditCss(CLEAN_CSS), "low")).toBe(false);
  });

  test("a threshold can be changed and is reported back", () => {
    expect(ids(auditCss(".fine{font-size:9px}", { config: { minFontPx: 8 } }))).not.toContain("type/font-size-floor");
    expect(auditCss(CLEAN_CSS, { config: { minFontPx: 8 } }).effective_config.minFontPx).toBe(8);
    expect(resolveConfig({}).thresholds).toEqual({ ...DEFAULT_CONFIG });
  });

  test("a rule or a whole family can be switched off", () => {
    const css = ".btn:focus{outline:none}.fine{font-size:9px}";
    expect(ids(auditCss(css))).toEqual(expect.arrayContaining(["a11y/outline-none", "type/font-size-floor"]));
    expect(ids(auditCss(css, { disable: ["a11y/outline-none"] }))).not.toContain("a11y/outline-none");
    expect(ids(auditCss(css, { disable: ["type"] })).filter((id) => id.startsWith("type/"))).toEqual([]);
    expect(auditCss(CLEAN_CSS, { disable: ["render"] }).render_checks).toEqual([]);
  });

  test("unknown thresholds and rule ids are reported, not ignored", () => {
    const r = auditCss(CLEAN_CSS, { config: { bogus: 1, minFontPx: "big" }, disable: ["nope/rule"] });
    expect(r.config_problems.unknown_keys).toEqual(expect.arrayContaining(["bogus"]));
    expect(r.config_problems.unknown_rules).toEqual(["nope/rule"]);
  });

  test("a source over the size limit is skipped with a finding, never audited as clean", () => {
    const big = ".a{color:red}".repeat(Math.ceil(LIMITS.sourceBytes / 13) + 10);
    const r = auditCss(big);
    expect(ids(r)).toEqual(["audit/source-skipped"]);
    expect(r.summary.sources).toBe(0);
    expect(r.verdict).not.toBe("static_clean");
  });

  test("findings of one rule are capped", () => {
    const r = auditCss(Array.from({ length: 300 }, (_, i) => ".f" + i + "{font-size:9px}").join(""));
    expect(r.findings.filter((f) => f.rule_id === "type/font-size-floor").length).toBeLessThanOrEqual(DEFAULT_CONFIG.maxFindingsPerRule + 1);
  });

  test("hostile input finishes quickly", () => {
    const hostile = [
      ".a{background:" + "url(".repeat(60000) + "}",
      ".a{" + "{".repeat(5000) + "color:red" + "}".repeat(5000),
      ".a{color:" + "var(--a,".repeat(20000) + "red" + ")".repeat(20000) + "}",
      "a".repeat(300000) + "{color:red}",
      ".a{font-family:" + "x,".repeat(100000) + "serif}",
      ".a{transition:" + "opacity 1s ease,".repeat(30000) + "color 1s}",
      "/*".repeat(100000),
      ".a{content:\"" + "\\".repeat(100001) + "}",
    ];
    for (const css of hostile) {
      const t = performance.now();
      auditCss(css);
      expect(performance.now() - t, css.slice(0, 24)).toBeLessThan(2000);
    }
    for (const html of ["<" + "div ".repeat(100000), "<p " + "a=".repeat(100000) + ">", "<style>" + "{".repeat(50000), "<!--".repeat(60000), "<p style=\"" + "color:".repeat(50000) + "\">x</p>"]) {
      const t = performance.now();
      auditHtml(html);
      expect(performance.now() - t, html.slice(0, 24)).toBeLessThan(2000);
    }
  });
});

describe("colour", () => {
  test("parses the forms stylesheets use", () => {
    expect(parseColor("#fff")).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseColor("#FFFFFF80").a).toBeCloseTo(0.5, 2);
    expect(parseColor("rgb(0 0 0 / 50%)")).toEqual({ r: 0, g: 0, b: 0, a: 0.5 });
    expect(parseColor("rgba(255, 0, 0, 0.25)")).toEqual({ r: 255, g: 0, b: 0, a: 0.25 });
    expect(parseColor("hsl(0 100% 50%)")).toEqual({ r: 255, g: 0, b: 0, a: 1 });
    expect(parseColor("rebeccapurple")).toEqual({ r: 102, g: 51, b: 153, a: 1 });
    expect(parseColor("transparent").a).toBe(0);
    for (const bad of ["nope", "var(--x)", "", "#12", "rgb(", null, undefined]) expect(parseColor(bad)).toBeNull();
  });

  test("contrast follows WCAG", () => {
    const c = (a, b) => contrastRatio(parseColor(a), parseColor(b));
    expect(c("#000", "#fff")).toBeCloseTo(21, 5);
    expect(c("#fff", "#000")).toBeCloseTo(21, 5);
    expect(c("#767676", "#fff")).toBeGreaterThanOrEqual(4.5);
    expect(c("#777777", "#fff")).toBeLessThan(4.5);
    expect(c("#333", "#333")).toBeCloseTo(1, 5);
    expect(relativeLuminance(parseColor("#fff"))).toBeCloseTo(1, 5);
    expect(relativeLuminance(parseColor("#000"))).toBeCloseTo(0, 5);
  });

  test("blends, converts and finds colours inside a value", () => {
    expect(toHex(blend(parseColor("rgba(0,0,0,0.5)"), parseColor("#fff")))).toBe("#808080");
    expect(rgbToHsl(parseColor("#ff0000"))).toEqual({ h: 0, s: 1, l: 0.5 });
    expect(colorsIn("1px solid #fff, rgb(0,0,0) red").map((c) => c.text)).toEqual(["#fff", "rgb(0,0,0)", "red"]);
  });

  test("text on a translucent surface is judged against the blended colour", () => {
    const r = auditCss("body{background:#ffffff}.chip{color:#ffffff;background:rgba(0,0,0,0.25)}");
    expect(r.findings.find((f) => f.rule_id === "a11y/contrast-text")?.message).toMatch(/#ffffff on #bfbfbf/);
  });

  test("large bold text is held to 3:1", () => {
    expect(ids(auditCss("h1{font-size:32px;color:#8a8a8a;background:#fff}"))).not.toContain("a11y/contrast-text");
    expect(ids(auditCss("p{font-size:16px;color:#8a8a8a;background:#fff}"))).toContain("a11y/contrast-text");
  });

  test("custom properties resolve before colours are compared", () => {
    const r = auditCss(":root{--ink:#bbbbbb;--paper:#ffffff}.note{color:var(--ink);background:var(--paper)}");
    expect(ids(r)).toContain("a11y/contrast-text");
    expect(ids(r)).not.toContain("tokens/undefined-var");
  });
});

describe("measuring and reading", () => {
  test("text width grows with size, weight and length", () => {
    const w = estimateTextWidth("Hello world", 16);
    expect(w).toBeGreaterThan(60);
    expect(w).toBeLessThan(110);
    expect(estimateTextWidth("Hello world", 32)).toBeCloseTo(w * 2, 5);
    expect(estimateTextWidth("Hello world", 16, { weight: 700 })).toBeGreaterThan(w);
    expect(estimateTextWidth("Hello world!", 16)).toBeGreaterThan(w);
    expect(estimateTextWidth("", 16)).toBe(0);
    expect(estimateTextWidth("WWWW", 16)).toBeGreaterThan(estimateTextWidth("iiii", 16));
  });

  test("wrapping keeps every word and every line inside the width", () => {
    const text = "one two three four five six seven";
    const lines = wrapText(text, 80, 16);
    expect(lines.join(" ")).toBe(text);
    for (const l of lines) expect(estimateTextWidth(l, 16)).toBeLessThanOrEqual(80);
    expect(wrapText("Supercalifragilisticexpialidocious", 40, 16)).toEqual(["Supercalifragilisticexpialidocious"]);
    expect(wrapText("first\nsecond", 500, 16)).toEqual(["first", "second"]);
    expect(wrapText("", 100, 16).join("")).toBe("");
  });

  test("lengths convert to pixels", () => {
    expect(toPx("1rem")).toBe(16);
    expect(toPx("12px")).toBe(12);
    expect(toPx("0.75em")).toBe(12);
    expect(toPx("10pt")).toBeCloseTo(13.333, 2);
    expect(toPx("0")).toBe(0);
    expect(toPx("-4px")).toBe(-4);
    for (const v of ["50%", "auto", "1.5", "calc(1px + 2px)", ""]) expect(toPx(v)).toBeNull();
  });

  test("splitTop respects brackets and quotes", () => {
    expect(splitTop("a, b(c, d), e", ",")).toEqual(["a", "b(c, d)", "e"]);
    expect(splitTop("0 0 4px rgb(0 0 0 / 20%)", " ")).toEqual(["0", "0", "4px", "rgb(0 0 0 / 20%)"]);
    expect(splitTop('"a, b", c', ",")).toEqual(['"a, b"', "c"]);
  });

  test("the stylesheet reader keeps line numbers through comments, nesting and media", () => {
    const css = parseCss("/* c */\n.a { color: red; }\n@media (min-width: 600px) {\n  .b:hover { margin: 0 !important }\n}\n.card {\n  & .title { font-weight: 700 }\n}\n@keyframes k { to { opacity: 1 } }\n@font-face { font-family: X; src: url(x.woff2) }\n@import url(other.css);\n");
    expect(css.errors).toEqual([]);
    expect(css.rules.map((r) => [r.selector, r.line, r.media])).toEqual([[".a", 2, []], [".b:hover", 4, ["@media (min-width: 600px)"]], [".card .title", 7, []]]);
    expect(css.rules[1].decls[0]).toEqual({ prop: "margin", value: "0", important: true, line: 4 });
    expect(css.keyframes.map((k) => k.name)).toEqual(["k"]);
    expect(css.fontFaces.length).toBe(1);
    expect(css.imports.length).toBe(1);
  });

  test("broken stylesheets are read as far as they go", () => {
    expect(parseCss(".a{color:red").errors.map((e) => e.message)).toEqual(["unclosed block"]);
    expect(parseCss("}.a{color:red}").rules.map((r) => r.selector)).toEqual([".a"]);
    expect(parseCss(".a{content:\"}\";color:red}").rules[0].decls.map((d) => d.prop)).toEqual(["content", "color"]);
    expect(parseCss(".a{b:url(data:image/png;base64,AA==);color:red}").rules[0].decls.map((d) => d.prop)).toEqual(["b", "color"]);
    expect(parseCss("// note\n.a{color:red}", { syntax: "scss" }).rules.length).toBe(1);
    expect(parseCss(null).rules).toEqual([]);
  });

  test("the markup reader returns tags, style blocks and text with lines", () => {
    const doc = scanHtml("<!doctype html>\n<html><head><style>\n.a{color:red}\n</style></head>\n<body><p class=\"a\">Hi <b>there</b></p><img src=x>\n<script>var s = '<p>not text</p>';</script></body></html>");
    expect(doc.elements.map((e) => e.tag)).toEqual(["html", "head", "style", "body", "p", "b", "img", "script"]);
    expect(doc.elements.find((e) => e.tag === "p")).toMatchObject({ line: 5, attrs: { class: "a" } });
    expect(doc.styles).toEqual([{ css: "\n.a{color:red}\n", line: 2 }]);
    expect(doc.texts.map((t) => [t.text, t.parent])).toEqual([["Hi", "p"], ["there", "b"]]);
  });

  test("files are routed by ending", () => {
    expect(["a.css", "a.scss", "a.less", "a.html", "a.vue", "a.svelte", "a.jsx", "a.tsx"].map(sourceKind)).toEqual(["css", "scss", "scss", "html", "html", "html", "jsx", "jsx"]);
    for (const p of ["a.md", "a.png", "Makefile", "a.css.map"]) expect(sourceKind(p)).toBeNull();
  });
});

describe("whole sources", () => {
  test("styles in a page are reported at their line in the page", () => {
    const r = auditHtml("<html lang=\"en\"><head><meta name=\"viewport\" content=\"width=device-width\">\n<style>\nbody{font-family:system-ui,sans-serif}\n.btn:focus{outline:none}\n</style></head><body><p>Hi</p></body></html>", { file: "page.html" });
    expect(r.findings.find((f) => f.rule_id === "a11y/outline-none")).toMatchObject({ file: "page.html", line: 4, severity: "high" });
  });

  test("several files are audited together, so a token defined in one counts in another", () => {
    const r = auditSources([{ path: "tokens.css", text: ":root{--brand:#1d4ed8}" }, { path: "button.css", text: ".btn{background:var(--brand);color:#ffffff}" }]);
    expect(ids(r)).not.toContain("tokens/undefined-var");
    expect(r.summary.sources).toBe(2);
    expect(ids(auditSources([{ path: "button.css", text: ".btn{background:var(--brand)}" }]))).toContain("tokens/undefined-var");
  });

  test("utility classes in component source are read", () => {
    const r = auditSources([{ path: "Button.tsx", text: "export const B = () => <button className=\"outline-none transition-all text-[9px]\">Go</button>;" }]);
    expect(ids(r)).toEqual(expect.arrayContaining(["a11y/outline-none"]));
    expect(ids(auditSources([{ path: "Button.tsx", text: "export const B = () => <button className=\"outline-none focus-visible:ring-2\">Go</button>;" }]))).not.toContain("a11y/outline-none");
  });

  test("the token inventory lists what the source uses", () => {
    const r = auditCss(".a{color:#111111;padding:8px 16px;border-radius:4px;font-size:14px;transition:opacity 150ms ease-out}.b{color:#111111}");
    expect(r.tokens.colors[0]).toMatchObject({ value: "#111111", count: 2 });
    expect(r.tokens.spacing_px.map((t) => t.value)).toEqual(expect.arrayContaining([8, 16]));
    expect(r.tokens.radii_px.map((t) => t.value)).toEqual([4]);
    expect(r.tokens.durations.map((t) => t.value)).toEqual(["150ms"]);
  });

  test("the shipped examples: one page of faults and one clean page", () => {
    const sloppy = auditHtml(readFileSync(join(REPO, "skills", "ui-craft", "examples", "sloppy.html"), "utf8"));
    expect(sloppy.verdict).toBe("fail");
    expect(sloppy.summary.high).toBeGreaterThanOrEqual(5);
    expect(ids(sloppy).length).toBeGreaterThanOrEqual(30);
    const clean = auditHtml(readFileSync(join(REPO, "skills", "ui-craft", "examples", "clean.html"), "utf8"));
    expect(clean.findings).toEqual([]);
    expect(clean.verdict).toBe("static_clean");
  });

  test("inline-only HTML with >=8 !important declarations reports tokens/important-overuse without crashing", () => {
    const html = '<!doctype html>\n<html lang="en"><head><meta name="viewport" content="width=device-width"></head><body>\n'
      + Array.from({ length: 9 }, (_, i) => '<p style="margin:' + (i * 4) + 'px !important">Item ' + i + '</p>').join("\n")
      + "\n</body></html>";
    const r = auditHtml(html, { file: "inline.html" });
    const f = r.findings.find((x) => x.rule_id === "tokens/important-overuse");
    expect(f).toBeDefined();
    expect(f.file).toBe("inline.html");
    expect(f.line).toBe(3);
  });

  test("the same input gives the same output", () => {
    const css = Object.values(FIRES_CSS).join("\n");
    expect(JSON.stringify(auditCss(css))).toBe(JSON.stringify(auditCss(css)));
  });
});
