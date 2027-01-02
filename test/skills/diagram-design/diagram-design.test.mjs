import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { testDir } from "../../install/helpers.mjs";
import { lintSkillFolder } from "../../../lib/install/mine-lint.mjs";
import { checkBytes } from "../../../lib/privacy-check.mjs";
import { contrastRatio, parseColor } from "../../../lib/css-audit.mjs";
import { brainMode } from "../../../tools/check/rules/brain-modes.mjs";
import { envReads } from "../../../tools/check/rules/env-keys.mjs";
import { parseRows } from "../../../bench/lib/rows.ts";
import { TYPES, buildDiagram, palette, validateSpec } from "../../../skills/diagram-design/scripts/diagram.mjs";
import { DEFAULT_CONFIG, RULES, auditFigureText, auditSvg, exitFor, formatAudit, parseXml, pathPoints } from "../../../skills/diagram-design/scripts/svg-audit.mjs";

const REPO = path.resolve(import.meta.dirname, "..", "..", "..");
const SKILL = "diagram-design";
const SKILL_DIR = path.join(REPO, "skills", SKILL);
const BUILD = path.join(SKILL_DIR, "scripts", "diagram.mjs");
const AUDIT = path.join(SKILL_DIR, "scripts", "svg-audit.mjs");
const example = (name) => JSON.parse(fs.readFileSync(path.join(SKILL_DIR, "examples", name + ".json"), "utf8"));

function run(cli, args, { cwd = REPO } = {}) {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, env: { ...process.env, GSKILLS_TRACES_DIR: path.join(cwd, ".traces") }, encoding: "utf8" });
  let json = null, err = null;
  try { json = JSON.parse(r.stdout); } catch {}
  try { err = JSON.parse(r.stderr.trim().split("\n").pop()).error; } catch {}
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json, err };
}
const write = (dir, rel, text) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
const svg = (body, attrs = 'viewBox="0 0 400 200"') => '<svg xmlns="http://www.w3.org/2000/svg" ' + attrs + "><title>t</title>" + body + "</svg>";
const ids = (r) => [...new Set(r.findings.map((f) => f.rule_id))];
const TEXT = 'font-size="16" font-family="Arial, sans-serif" fill="#111111"';

// One figure per rule that must make that rule fire.
const FIRES = {
  "svg/xml-malformed": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><g><text>a</g></svg>',
  "svg/entity-declaration": '<!DOCTYPE svg [<!ENTITY a "aaaa">]><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>t</title></svg>',
  "svg/no-viewbox": '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><title>t</title></svg>',
  "svg/out-of-viewbox": svg('<text x="330" y="40" ' + TEXT + ">Fulfilment centre</text>"),
  "svg/text-overlap": svg('<text x="20" y="40" ' + TEXT + '>Order received</text><text x="60" y="44" ' + TEXT + ">Payment taken</text>"),
  "svg/label-overflow": svg('<rect x="20" y="20" width="60" height="40" fill="none" stroke="#333333"/><text x="50" y="45" text-anchor="middle" ' + TEXT + ">Reconciliation</text>"),
  "svg/text-on-edge": svg('<rect x="20" y="20" width="120" height="60" fill="none" stroke="#333333"/><rect x="200" y="20" width="120" height="60" fill="none" stroke="#333333"/><text x="150" y="55" ' + TEXT + ">Handoff desk</text>"),
  "svg/line-through-text": svg('<line x1="0" y1="35" x2="300" y2="35" stroke="#333333"/><text x="20" y="40" ' + TEXT + ">Retry</text>"),
  "svg/shape-overlap": svg('<rect x="20" y="20" width="120" height="60" fill="#ffffff" stroke="#333333"/><rect x="100" y="50" width="120" height="60" fill="#ffffff" stroke="#333333"/>'),
  "svg/text-too-small": svg('<text x="20" y="40" font-size="12" font-family="Arial, sans-serif" fill="#111111">note</text>', 'viewBox="0 0 1600 800"'),
  "svg/low-contrast": svg('<text x="20" y="40" font-size="16" font-family="Arial, sans-serif" fill="#bbbbbb">Pending</text>'),
  "svg/faint-connector": svg('<defs><marker id="a" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0 0L6 3L0 6z"/></marker></defs><line x1="20" y1="100" x2="300" y2="100" stroke="#e6e6e6" stroke-width="2" marker-end="url(#a)"/>'),
  "svg/hairline": svg('<line x1="20" y1="100" x2="1500" y2="100" stroke="#333333" stroke-width="0.5"/>', 'viewBox="0 0 1600 800"'),
  "svg/external-ref": svg('<image href="https://example.com/a.png" x="0" y="0" width="10" height="10"/>'),
  "svg/script": svg("<script>1</script>"),
  "svg/foreign-object": svg('<foreignObject x="0" y="0" width="100" height="40"><div xmlns="http://www.w3.org/1999/xhtml">Hi</div></foreignObject>'),
  "svg/mojibake": svg('<text x="20" y="40" ' + TEXT + ">caf\u00C3\u00A9</text>"),
  "svg/no-title": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5" fill="#333333"/></svg>',
  "svg/token-undefined": svg('<style>.a{fill:var(--ink)}</style><text class="a" x="20" y="40" font-size="16" font-family="Arial, sans-serif">Ink</text>'),
  "svg/token-missing-dark": svg('<style>svg{--ink:#111111;--paper:#ffffff}@media (prefers-color-scheme: dark){svg{--paper:#111111}}.bg{fill:var(--paper)}.a{fill:var(--ink)}</style><rect class="bg" width="400" height="200"/><text class="a" x="20" y="40" font-size="16" font-family="Arial, sans-serif">Ink</text>'),
  "svg/font-no-fallback": svg('<text x="20" y="40" font-size="16" font-family="Poppins" fill="#111111">Ink</text>'),
  "svg/too-dense": svg(Array.from({ length: 70 }, (_, i) => '<text x="' + (10 + (i % 7) * 110) + '" y="' + (30 + Math.floor(i / 7) * 40) + '" ' + TEXT + ">L" + i + "</text>").join(""), 'viewBox="0 0 800 460"'),
};
const CLEAN = svg('<rect x="20" y="20" width="160" height="60" fill="#ffffff" stroke="#333333"/><text x="100" y="56" text-anchor="middle" ' + TEXT + ">Queue</text>");

describe("diagram-design: svg audit rules", () => {
  test("every rule has an id, a severity, a title and a fix, and a figure that fires it", () => {
    expect(new Set(RULES.map((r) => r.id)).size).toBe(RULES.length);
    for (const r of RULES) {
      expect(r.id).toMatch(/^svg\/[a-z-]+$/);
      expect(["low", "medium", "high"]).toContain(r.severity);
      expect(r.fix.length).toBeGreaterThan(10);
    }
    expect(RULES.map((r) => r.id).filter((id) => !Object.hasOwn(FIRES, id))).toEqual([]);
  });

  for (const [id, figure] of Object.entries(FIRES)) {
    test("fires " + id, () => {
      const r = auditFigureText(figure, { file: "figure.svg" }).figures[0];
      expect(ids(r), "findings: " + ids(r).join(", ")).toContain(id);
      const f = r.findings.find((x) => x.rule_id === id);
      expect(f.fix).toBe(RULES.find((x) => x.id === id).fix);
      expect(f.message.length).toBeGreaterThan(5);
    });
  }

  test("a clean figure has no finding and says which colour sets were checked", () => {
    const r = auditSvg(CLEAN);
    expect(r.findings).toEqual([]);
    expect(r.verdict).toBe("clean");
    expect(r.summary).toMatchObject({ high: 0, medium: 0, low: 0, labels: 1, shapes: 1, colour_sets: ["light"] });
    expect(formatAudit({ file: "a.svg", figures: [r] })).toContain("a.svg: clean");
  });

  test("near misses stay quiet", () => {
    const quiet = {
      "svg/text-overlap": svg('<text x="20" y="40" ' + TEXT + '>Order received</text><text x="20" y="62" ' + TEXT + ">Payment taken</text>"),
      "svg/label-overflow": svg('<rect x="20" y="20" width="160" height="40" fill="none" stroke="#333333"/><text x="100" y="45" text-anchor="middle" ' + TEXT + ">Reconciliation</text>"),
      "svg/low-contrast": svg('<text x="20" y="40" font-size="16" font-family="Arial, sans-serif" fill="#595959">Pending</text>'),
      "svg/external-ref": svg('<defs><linearGradient id="g"><stop offset="0" stop-color="#ffffff"/></linearGradient></defs><rect width="10" height="10" fill="url(#g)"/><a href="#top"><text x="20" y="40" ' + TEXT + ">Top</text></a>"),
      "svg/line-through-text": svg('<line x1="0" y1="60" x2="300" y2="60" stroke="#333333"/><text x="20" y="40" ' + TEXT + ">Retry</text>"),
      "svg/shape-overlap": svg('<rect x="20" y="20" width="200" height="120" fill="#ffffff" stroke="#333333"/><rect x="40" y="40" width="80" height="40" fill="#ffffff" stroke="#333333"/>'),
      "svg/font-no-fallback": svg('<text x="20" y="40" font-size="16" font-family="Inter, sans-serif" fill="#111111">Ink</text>'),
      "svg/mojibake": svg('<text x="20" y="40" ' + TEXT + ">caf\u00e9 \u2013 \u00dcberpr\u00fcfung \u30c7\u30fc\u30bf</text>"),
    };
    for (const [id, figure] of Object.entries(quiet)) expect(auditSvg(figure).findings.filter((f) => f.rule_id === id).map((f) => id + ": " + f.message)).toEqual([]);
  });

  test("type is judged at the width the figure is shown", () => {
    const fig = svg('<text x="20" y="40" font-size="14" font-family="Arial, sans-serif" fill="#111111">note</text>', 'viewBox="0 0 800 400"');
    expect(ids(auditSvg(fig, { config: { displayWidth: 800 } }))).not.toContain("svg/text-too-small");
    const narrow = auditSvg(fig, { config: { displayWidth: 400 } });
    expect(narrow.findings.find((f) => f.rule_id === "svg/text-too-small").message).toContain("shows at 7px when the figure is 400px wide");
    expect(narrow.findings.find((f) => f.rule_id === "svg/text-too-small").severity).toBe("high");
  });

  describe("contrast and see-through fills", () => {
    const low = (figure) => auditSvg(figure).findings.filter((f) => f.rule_id === "svg/low-contrast").map((f) => f.evidence);
    const onBlack = (rect, text = "") => svg('<style>:root{--clear:0}</style><rect width="400" height="200" fill="#ffffff"/><rect x="10" y="10" width="200" height="60" fill="#000000" ' + rect + '/><text x="20" y="40" font-size="16" font-family="Arial, sans-serif" fill="#ffffff" ' + text + '>Pending</text>');

    test.each(['fill-opacity="0"', 'fill-opacity="0%"', 'fill-opacity="-1"', 'style="fill-opacity:var(--clear)"', 'opacity="0"', 'opacity="0.0"'])("white text on a black box with %s stands on the white page", (rect) => {
      expect(low(onBlack(rect))).toMatchObject([{ foreground: "#ffffff", background: "#ffffff", ratio: 1 }]);
    });

    test("a box that lets most of the page through is mixed with it", () => {
      expect(low(onBlack('fill-opacity="10%"'))).toMatchObject([{ background: "#e6e6e6" }]);
    });

    test.each(["", 'fill-opacity="1"', 'opacity="100%"', 'fill-opacity="90%"', 'opacity="bogus"', 'opacity="0oops"'])("white text on a black box with %p reads", (rect) => {
      expect(low(onBlack(rect))).toEqual([]);
    });

    test.each(['fill="transparent"', 'fill-opacity="0"', 'fill-opacity="0%"', 'style="fill-opacity:0"'])("text with %s, as Visio lays over the letters it draws, is counted as not checked", (text) => {
      const r = auditSvg(onBlack("", text).replace('fill="#ffffff" fill="transparent"', 'fill="transparent"'));
      expect({ low: r.findings.filter((f) => f.rule_id === "svg/low-contrast"), labels: r.summary.labels, unchecked: r.summary.contrast_unchecked }).toEqual({ low: [], labels: 1, unchecked: 1 });
    });

    test("faint text is measured as faint", () => {
      expect(low(onBlack("", 'fill-opacity="20%"'))).toMatchObject([{ background: "#000000", ratio: 1.66 }]);
    });

    test.each(['opacity="0"', 'opacity="0.0"', 'opacity="0%"'])("text with %s is hidden on purpose and not checked", (text) => {
      const r = auditSvg(onBlack("", text));
      expect({ labels: r.summary.labels, findings: r.findings.filter((f) => f.rule_id === "svg/low-contrast") }).toEqual({ labels: 0, findings: [] });
    });
  });

  test("contrast uses the shape under the label, the page colour, and both colour sets", () => {
    const onDark = svg('<rect x="0" y="0" width="400" height="200" fill="#111111"/><text x="20" y="40" font-size="16" font-family="Arial, sans-serif" fill="#222222">Hidden</text>');
    expect(auditSvg(onDark).findings.find((f) => f.rule_id === "svg/low-contrast").message).toContain("#222222 on #111111");
    const bare = svg('<text x="20" y="40" font-size="16" font-family="Arial, sans-serif" fill="#eeeeee">Light text</text>');
    expect(ids(auditSvg(bare))).toContain("svg/low-contrast");
    expect(ids(auditSvg(bare, { background: "#111111" }))).not.toContain("svg/low-contrast");
    const themed = svg('<style>svg{--ink:#111111;--paper:#ffffff}@media (prefers-color-scheme: dark){svg{--ink:#f5f5f5;--paper:#111111}}.bg{fill:var(--paper)}.a{fill:var(--ink)}</style><rect class="bg" width="400" height="200"/><text class="a" x="20" y="40" font-size="16" font-family="Arial, sans-serif">Ink</text>');
    const r = auditSvg(themed);
    expect(r.findings).toEqual([]);
    expect(r.summary.colour_sets).toEqual(["light", "dark"]);
  });

  test("transforms and nested groups are followed", () => {
    const moved = svg('<g transform="translate(300 0)"><g transform="scale(2)"><text x="20" y="20" font-size="10" font-family="Arial, sans-serif" fill="#111111">Fulfilment centre</text></g></g>');
    expect(ids(auditSvg(moved))).toContain("svg/out-of-viewbox");
    expect(pathPoints("M10 10 L 20 10 l 0 10 H 5 v -5 z").lines[0].slice(0, 5)).toEqual([[10, 10], [20, 10], [20, 20], [5, 20], [5, 15]]);
  });

  test("rules switch off, thresholds change, and exit codes follow severity", () => {
    const fig = FIRES["svg/low-contrast"];
    expect(ids(auditSvg(fig, { disable: ["svg/low-contrast"] }))).not.toContain("svg/low-contrast");
    expect(ids(auditSvg(fig, { config: { contrastNormal: 1.5 } }))).not.toContain("svg/low-contrast");
    expect(auditSvg(CLEAN).effective_config.displayWidth).toBe(DEFAULT_CONFIG.displayWidth);
    expect(exitFor([auditSvg(CLEAN)])).toBe(0);
    expect(exitFor([auditSvg(FIRES["svg/font-no-fallback"])])).toBe(3);
    expect(exitFor([auditSvg(FIRES["svg/font-no-fallback"])], "low")).toBe(5);
    expect(exitFor([auditSvg(fig)])).toBe(5);
    expect(exitFor([auditSvg(fig)], "none")).toBe(3);
  });

  test("every inline figure of an HTML page is audited at its own lines", () => {
    const page = "<!doctype html>\n<html><head><style>body{--ink:#111111}</style></head><body>\n<p>One</p>\n" + CLEAN + "\n<p>Two</p>\n" + FIRES["svg/low-contrast"] + "\n</body></html>";
    const r = auditFigureText(page, { file: "page.html" });
    expect(r.figures.length).toBe(2);
    expect(r.figures[0].findings).toEqual([]);
    expect(r.figures[1].findings.find((f) => f.rule_id === "svg/low-contrast").line).toBe(6);
    expect(auditFigureText("<p>No figure</p>", { file: "page.html" }).figures).toEqual([]);
  });

  test("the XML reader is strict and reports where", () => {
    expect(parseXml('<a x="1"><b/>text</a>').errors).toEqual([]);
    expect(parseXml('<a x="1"><b/>text</a>').root).toMatchObject({ tag: "a", attrs: { x: "1" } });
    const bad = { '<a><b></a>': /does not close/, '<a x=1/>': /bad attribute/, '<a x="1" x="2"/>': /duplicate attribute/, "<a>": /never closed/, "<a/><b/>": /more than one root/, "<a>&nope;</a>": /entity/i, '<a b="<"/>': /unescaped </ };
    for (const [text, why] of Object.entries(bad)) expect(parseXml(text).errors.map((e) => e.message).join("; "), text).toMatch(why);
    expect(parseXml("<a>\n<b>\n</c></a>").errors[0].line).toBe(3);
    expect(parseXml('<a constructor="1" __proto__="2"/>').errors).toEqual([]);
  });

  test("hostile figures finish quickly and are reported, never thrown", () => {
    const wrap = (b) => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600">' + b + "</svg>";
    const hostile = [
      wrap("<g>".repeat(50000) + "</g>".repeat(50000)),
      wrap("<g ".repeat(200000)),
      wrap("<".repeat(300000)),
      wrap('<rect a="' + '" b="'.repeat(100000) + '"/>'),
      wrap("<rect " + Array.from({ length: 40000 }, (_, i) => "a" + i + '="1"').join(" ") + "/>"),
      wrap('<path d="M0 0 ' + "L 10 10 ".repeat(150000) + '" stroke="#000"/>'),
      wrap("<style>" + ".a{fill:var(--x)}".repeat(50000) + "</style>"),
      wrap(Array.from({ length: 4000 }, (_, i) => '<text x="' + (i % 80) * 10 + '" y="' + (Math.floor(i / 80) * 12 + 10) + '" font-size="10">label ' + i + "</text>").join("")),
      '<!DOCTYPE svg [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;">]>' + wrap("<text x='1' y='20'>&c;&c;&c;</text>"),
    ];
    for (const figure of hostile) {
      const t = performance.now();
      const r = auditFigureText(figure, { file: "x.svg" }).figures[0];
      expect(performance.now() - t, figure.slice(60, 90)).toBeLessThan(3000);
      expect(r.findings.length).toBeGreaterThan(0);
      expect(r.findings.length).toBeLessThan(500);
    }
    const deep = auditSvg(hostile[0]);
    expect(deep.findings.find((f) => f.rule_id === "svg/xml-malformed").message).toMatch(/nested more than/);
    const many = auditSvg(hostile[7]);
    expect(many.summary.not_listed["svg/text-overlap"]).toBeGreaterThan(0);
  });
});

describe("diagram-design: building figures", () => {
  for (const type of Object.keys(TYPES)) {
    test("the " + type + " example builds clean, well-formed and self-contained", () => {
      const built = buildDiagram(example(type));
      expect(built.audit.findings).toEqual([]);
      expect(built.audit.summary.colour_sets).toEqual(["light", "dark"]);
      const xml = parseXml(built.text);
      expect(xml.errors).toEqual([]);
      expect(xml.root.attrs.viewBox).toBe("0 0 " + built.width + " " + built.height);
      expect(xml.root.attrs.role).toBe("img");
      expect(built.text).toMatch(/<title id="fig-title">[^<]+<\/title>/);
      expect(built.text).toContain("prefers-color-scheme: dark");
      expect(built.text).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/);
      expect(built.text).not.toMatch(/<script|<foreignObject|<image|@import|url\((?!#)/);
      expect(buildDiagram(example(type)).text).toBe(built.text);
    });
  }

  test("themes: auto carries both colour sets, light and dark carry one", () => {
    const spec = example("flow");
    expect(buildDiagram({ ...spec, theme: "light" }).text).not.toContain("prefers-color-scheme");
    const dark = buildDiagram({ ...spec, theme: "dark" });
    expect(dark.text).not.toContain("prefers-color-scheme");
    expect(dark.text).toContain("--paper:#161513");
    expect(dark.audit.findings).toEqual([]);
  });

  test("any accent is moved until it reads on every surface, in both colour sets", () => {
    for (const accent of ["#ffee00", "#fafafa", "#101010", "#00ff88", "#1f4fd8", "#ff00ff", "#808080"]) {
      const { light, dark } = palette(accent);
      for (const p of [light, dark]) {
        for (const surface of [p.paper, p.surface, p["accent-soft"]]) expect(contrastRatio(parseColor(p.accent), parseColor(surface)), accent + " accent on " + surface).toBeGreaterThanOrEqual(4.5);
        for (const ink of [p.ink, p["ink-soft"]]) expect(contrastRatio(parseColor(ink), parseColor(p["accent-soft"])), accent + " ink on tint").toBeGreaterThanOrEqual(4.5);
      }
      for (const type of ["flow", "layers", "compare"]) expect(buildDiagram({ ...example(type), accent }).audit.summary.high, type + " " + accent).toBe(0);
    }
  });

  test("labels are escaped, long words are cut to fit, and wide scripts are measured", () => {
    const built = buildDiagram({ type: "flow", title: 'Tom & Jerry <fast> "quoted"', alt: "a < b & c", width: 420, steps: [{ label: "Internationalisationalisationalisation", detail: "\u30c7\u30fc\u30bf\u30d9\u30fc\u30b9\u306e\u79fb\u884c\u8a08\u753b\u3092\u78ba\u8a8d\u3059\u308b" }, { label: "A & B", detail: "x < y" }, "Third" ] });
    expect(parseXml(built.text).errors).toEqual([]);
    expect(built.audit.summary.high).toBe(0);
    for (const part of ["Tom &amp; Jerry", "&lt;fast&gt;", "&quot;quoted&quot;", "A &amp; B", "x &lt; y"]) expect(built.text).toContain(part);
    expect(built.text).toContain("<title id=\"fig-title\">a &lt; b &amp; c</title>");
    expect(built.text).toMatch(/>Internation[a-z]*-<\/text>/);
  });

  test("a narrow layer stack puts items under the label and wraps long items", () => {
    const built = buildDiagram({ type: "layers", width: 380, alt: "stack", layers: [{ label: "Application", detail: "Rules and workflows", items: ["Accounts", "Notifications and reminders sent by post"] }, { label: "Data", items: ["Relational store"] }] });
    expect(built.audit.findings.filter((f) => f.severity !== "low")).toEqual([]);
    expect(built.width).toBe(380);
  });

  test("a timeline with long dates or many events turns vertical instead of colliding", () => {
    const events = Array.from({ length: 10 }, (_, i) => ({ when: "Week " + (i + 1), label: "Milestone number " + (i + 1), detail: "What has to be true by then" }));
    const auto = buildDiagram({ type: "timeline", alt: "t", events });
    expect(auto.audit.summary.high).toBe(0);
    expect(auto.height).toBeGreaterThan(auto.width * 0.6);
    const forced = buildDiagram({ type: "timeline", alt: "t", orientation: "horizontal", events: events.slice(0, 5).map((e) => ({ ...e, when: "The first week of spring" })) });
    expect(forced.audit.findings.filter((f) => f.rule_id === "svg/text-overlap" || f.rule_id === "svg/out-of-viewbox")).toEqual([]);
  });

  test("a cycle of eight stays inside its canvas", () => {
    const built = buildDiagram({ type: "cycle", alt: "c", width: 640, center: "One release a week", steps: Array.from({ length: 8 }, (_, i) => ({ label: "Stage " + (i + 1), detail: "What happens here" })) });
    expect(built.audit.findings.filter((f) => f.rule_id === "svg/out-of-viewbox" || f.rule_id === "svg/text-overlap" || f.rule_id === "svg/shape-overlap")).toEqual([]);
    expect(built.audit.summary.high).toBe(0);
  });

  test("a graph with a loop and a branch draws every node once and every edge", () => {
    const built = buildDiagram(example("graph"));
    const spec = example("graph");
    for (const n of spec.nodes) expect(built.text).toContain(">" + n.label.split(" ")[0]);
    expect((built.text.match(/class="edge[ "]/g) ?? []).length).toBe(spec.edges.length);
    expect(built.audit.findings).toEqual([]);
  });

  test("seeded descriptions of every type: never a crash, never broken markup, and a refusal is always the audit's", () => {
    let seed = 20261208;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const pick = (a) => a[Math.floor(rnd() * a.length)], int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
    const WORDS = ["order", "payment", "reconciliation", "queue", "worker", "dispatch", "a", "of", "the", "API", "retry", "customer", "ledger", "refund", "\u00dcberpr\u00fcfung", "\u30c7\u30fc\u30bf", "check-in", "&", "<fast>", "\"quoted\"", "v2.1", "WWWW", "illi", "internationalisation"];
    const words = (lo, hi, max) => Array.from({ length: int(lo, hi) }, () => pick(WORDS)).join(" ").slice(0, max).trim() || "x";
    const base = (harsh) => ({ title: rnd() < 0.7 ? words(1, 6, 90) : undefined, kicker: rnd() < 0.3 ? words(1, 3, 40) : undefined, caption: rnd() < 0.4 ? words(4, 20, 240) : undefined, alt: "alt", theme: pick(["auto", "light", "dark"]), width: pick(harsh ? [360, 480, 800, 1600] : [640, 800, 960]), accent: rnd() < 0.3 ? pick(["#1f4fd8", "#ffee00", "#101010", "#fafafa"]) : undefined });
    const item = (harsh) => ({ label: words(1, harsh ? 7 : 3, 80), detail: rnd() < 0.5 ? words(2, harsh ? 14 : 6, 160) : undefined, emphasis: rnd() < 0.2 });
    const gens = {
      flow: (h) => ({ ...base(h), type: "flow", direction: pick(["auto", "right", "down"]), steps: Array.from({ length: int(2, 12) }, () => item(h)) }),
      cycle: (h) => ({ ...base(h), type: "cycle", center: rnd() < 0.5 ? words(1, 3, 60) : undefined, steps: Array.from({ length: int(3, 8) }, () => item(h)) }),
      layers: (h) => ({ ...base(h), type: "layers", layers: Array.from({ length: int(2, 8) }, () => ({ ...item(h), items: rnd() < 0.6 ? Array.from({ length: int(0, 10) }, () => words(1, 4, 40)) : undefined })) }),
      timeline: (h) => ({ ...base(h), type: "timeline", orientation: pick(["auto", "horizontal", "vertical"]), events: Array.from({ length: int(2, 12) }, () => ({ ...item(h), when: words(1, 3, 24) })) }),
      compare: (h) => ({ ...base(h), type: "compare", highlight: rnd() < 0.5 ? 0 : undefined, columns: Array.from({ length: int(2, 4) }, () => ({ title: words(1, 4, 48), points: Array.from({ length: int(1, 8) }, () => words(1, 10, 120)) })) }),
      graph: (h) => { const n = int(2, h ? 14 : 7); const edges = [], seen = new Set(); for (let k = 0; k < int(1, n + 2); k++) { const a = int(0, n - 1), b = int(0, n - 1); if (a !== b && !seen.has(a + "-" + b)) { seen.add(a + "-" + b); edges.push({ from: "n" + a, to: "n" + b, label: rnd() < 0.3 ? words(1, 2, 32) : undefined, dashed: rnd() < 0.2 }); } } if (!edges.length) edges.push({ from: "n0", to: "n1" }); return { ...base(h), type: "graph", direction: pick(["auto", "right", "down"]), nodes: Array.from({ length: n }, (_, i) => ({ ...item(h), id: "n" + i })), edges }; },
    };
    const refused = {};
    for (const [type, gen] of Object.entries(gens)) for (const harsh of [false, true]) for (let i = 0; i < 40; i++) {
      const spec = gen(harsh);
      const built = buildDiagram(structuredClone(spec));
      expect(parseXml(built.text).errors, JSON.stringify(spec).slice(0, 300)).toEqual([]);
      const high = built.audit.findings.filter((f) => f.severity === "high");
      if (high.length) refused[type + (harsh ? ":harsh" : "")] = (refused[type + (harsh ? ":harsh" : "")] ?? 0) + 1;
      // Everyday descriptions of these five types always build; a refusal elsewhere is only ever for type too small to read.
      if (!harsh && type !== "graph") expect(high.map((f) => f.rule_id + ": " + f.message), JSON.stringify(spec).slice(0, 400)).toEqual([]);
      if (["flow", "layers", "timeline", "compare"].includes(type)) expect(high.map((f) => f.rule_id), JSON.stringify(spec).slice(0, 400)).toEqual([]);
    }
    expect(Object.keys(refused).every((k) => k.startsWith("graph") || k === "cycle:harsh"), JSON.stringify(refused)).toBe(true);
  });
});

describe("diagram-design: descriptions that are refused", () => {
  const bad = [
    [null, "/"],
    [{ type: "pie" }, "/type"],
    [{ type: "flow", steps: [{ label: "Only one" }] }, "/steps"],
    [{ type: "flow", steps: [{ label: "a" }, { label: "" }] }, "/steps/1/label"],
    [{ type: "flow", steps: [{ label: "a" }, { label: "x".repeat(81) }] }, "/steps/1/label"],
    [{ type: "flow", steps: ["a", "b"], theme: "neon" }, "/theme"],
    [{ type: "flow", steps: ["a", "b"], width: 100 }, "/width"],
    [{ type: "flow", steps: ["a", "b"], accent: "red" }, "/accent"],
    [{ type: "graph", nodes: [{ id: "a", label: "A" }, { id: "a", label: "B" }], edges: [{ from: "a", to: "a" }] }, "/nodes/1/id"],
    [{ type: "graph", nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }], edges: [{ from: "a", to: "c" }] }, "/edges/0/to"],
    [{ type: "graph", nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }], edges: [{ from: "a", to: "a" }] }, "/edges/0"],
    [{ type: "cycle", steps: ["a", "b"] }, "/steps"],
    [{ type: "timeline", events: [{ label: "a" }, { when: "May", label: "b" }] }, "/events/0/when"],
    [{ type: "compare", columns: [{ title: "A", points: ["x"] }, { title: "B", points: [] }] }, "/columns/1/points"],
    [{ type: "compare", columns: [{ title: "A", points: ["x"] }, { title: "B", points: ["y"] }], highlight: 2 }, "/highlight"],
    [{ type: "layers", layers: [{ label: "a" }] }, "/layers"],
  ];
  for (const [spec, pointer] of bad) {
    test("refuses " + pointer + " in " + JSON.stringify(spec).slice(0, 60), () => {
      let err;
      try { validateSpec(spec); } catch (e) { err = e; }
      expect(err?.code).toBe("GSKILLS_SVG_SCHEMA_INVALID");
      expect(err.exitCode).toBe(2);
      expect(JSON.stringify(err.context ?? {}) + err.message).toContain(pointer);
    });
  }
});

describe("diagram-design: command line", () => {
  test("build writes the figure once, refuses to overwrite, and wraps it in a page for .html", () => {
    const dir = testDir("diagram-design");
    const spec = write(dir, "flow.json", JSON.stringify(example("flow")));
    const first = run(BUILD, ["build", spec, "out/flow.svg", "--json"], { cwd: dir });
    expect(first.status).toBe(0);
    expect(first.json).toMatchObject({ ok: true, type: "flow" });
    const bytes = fs.readFileSync(path.join(dir, "out", "flow.svg"), "utf8");
    expect(parseXml(bytes).errors).toEqual([]);
    const again = run(BUILD, ["build", spec, "out/flow.svg", "--json"], { cwd: dir });
    expect(again.status).toBe(2);
    expect(again.err.code).toBe("GSKILLS_SVG_DEST_EXISTS");
    expect(again.err.docs).toBe("skills/diagram-design/ERRORS.md#gskills_svg_dest_exists");
    expect(run(BUILD, ["build", spec, "out/flow.svg", "--force"], { cwd: dir }).status).toBe(0);
    expect(fs.readFileSync(path.join(dir, "out", "flow.svg"), "utf8")).toBe(bytes);
    expect(run(BUILD, ["build", spec, "out/flow.html"], { cwd: dir }).status).toBe(0);
    const page = fs.readFileSync(path.join(dir, "out", "flow.html"), "utf8");
    expect(page.startsWith("<!doctype html>")).toBe(true);
    expect(page).toContain("<svg xmlns=");
    expect(page).not.toMatch(/(src|href)=/);
    expect(run(AUDIT, [path.join("out", "flow.html")], { cwd: dir }).status).toBe(0);
  });

  test("a figure that fails its own audit is not written unless asked", () => {
    const dir = testDir("diagram-design");
    const nodes = Array.from({ length: 14 }, (_, i) => ({ id: "n" + i, label: "Service number " + i, detail: "Does one thing and passes it on" }));
    const edges = nodes.slice(1).map((n) => ({ from: "n0", to: n.id }));
    const spec = write(dir, "wide.json", JSON.stringify({ type: "graph", width: 480, direction: "down", alt: "wide", nodes, edges }));
    const r = run(BUILD, ["build", spec, "wide.svg", "--json"], { cwd: dir });
    expect(r.status).toBe(5);
    expect(r.err.code).toBe("GSKILLS_SVG_BUILD_FAILED_AUDIT");
    expect(r.err.message).toContain("svg/text-too-small");
    expect(r.err.fix).toContain("split the figure");
    expect(fs.existsSync(path.join(dir, "wide.svg"))).toBe(false);
    expect(run(BUILD, ["build", spec, "wide.svg", "--allow-findings"], { cwd: dir }).status).toBe(5);
    expect(fs.existsSync(path.join(dir, "wide.svg"))).toBe(true);
  });

  test("build usage, missing files and bad JSON are exit 2 with a code", () => {
    const dir = testDir("diagram-design");
    const spec = write(dir, "flow.json", JSON.stringify(example("flow")));
    expect(run(BUILD, ["build", spec, "out.png", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_SVG_USAGE");
    expect(run(BUILD, ["build", spec, "--json"], { cwd: dir }).err.code).toBe("GSKILLS_SVG_USAGE");
    expect(run(BUILD, ["draw", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_SVG_USAGE");
    expect(run(BUILD, ["build", "nope.json", "a.svg", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_SVG_NOT_FOUND");
    const broken = run(BUILD, ["build", write(dir, "bad.json", "{nope"), "a.svg", "--json"], { cwd: dir });
    expect(broken.status).toBe(2);
    expect(broken.err.code).toBe("GSKILLS_SVG_SCHEMA_INVALID");
    expect(run(BUILD, ["types"]).stdout).toContain("timeline");
    expect(Object.keys(run(BUILD, ["types", "--json"]).json.types)).toEqual(Object.keys(TYPES));
  });

  test("audit exit codes, switches and report file", () => {
    const dir = testDir("diagram-design");
    const clean = write(dir, "clean.svg", CLEAN), weak = write(dir, "weak.svg", FIRES["svg/low-contrast"]), soft = write(dir, "soft.svg", FIRES["svg/font-no-fallback"]);
    expect(run(AUDIT, [clean], { cwd: dir }).status).toBe(0);
    expect(run(AUDIT, [soft], { cwd: dir }).status).toBe(3);
    expect(run(AUDIT, [soft, "--fail-on", "low"], { cwd: dir }).status).toBe(5);
    const r = run(AUDIT, [weak, "--json"], { cwd: dir });
    expect(r.status).toBe(5);
    expect(r.json.figures[0].findings[0]).toMatchObject({ rule_id: "svg/low-contrast", severity: "high", file: weak });
    expect(run(AUDIT, [weak, "--background", "#111111"], { cwd: dir }).status).toBe(0);
    expect(run(AUDIT, [weak, "--disable", "svg/low-contrast"], { cwd: dir }).status).toBe(0);
    expect(run(AUDIT, [weak, "--fail-on", "none"], { cwd: dir }).status).toBe(3);
    const small = write(dir, "small.svg", svg('<text x="20" y="40" font-size="14" font-family="Arial, sans-serif" fill="#111111">note</text>', 'viewBox="0 0 800 400"'));
    expect(run(AUDIT, [small, "--display-width", "800"], { cwd: dir }).status).toBe(0);
    expect(run(AUDIT, [small, "--display-width", "400"], { cwd: dir }).status).toBe(5);
    expect(run(AUDIT, [small, "--config", write(dir, "cfg.json", JSON.stringify({ displayWidth: 400, minTextPx: 6, tinyTextPx: 5 }))], { cwd: dir }).status).toBe(0);
    expect(run(AUDIT, [weak, "--out", "report.json"], { cwd: dir }).status).toBe(5);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8")).figures[0].verdict).toBe("fail");
    expect(run(AUDIT, [weak, "--out", "report.json", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_SVG_DEST_EXISTS");
    expect(run(AUDIT, ["--rules"]).stdout).toContain("svg/text-overlap");
  });

  test("audit refusals: no file, no figure, bad settings", () => {
    const dir = testDir("diagram-design");
    expect(run(AUDIT, ["nope.svg", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_SVG_NOT_FOUND");
    const none = run(AUDIT, [write(dir, "page.html", "<p>No figure here</p>"), "--json"], { cwd: dir });
    expect(none.status).toBe(4);
    expect(none.err.code).toBe("GSKILLS_SVG_NO_FIGURE");
    expect(run(AUDIT, [write(dir, "a.svg", CLEAN), "--config", write(dir, "bad.json", "[1]"), "--json"], { cwd: dir }).err.code).toBe("GSKILLS_SVG_CONFIG_INVALID");
    expect(run(AUDIT, [path.join(dir, "a.svg"), "--fail-on", "maybe", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_SVG_USAGE");
    expect(run(AUDIT, [path.join(dir, "a.svg"), "--background", "nope", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_SVG_USAGE");
    expect(run(AUDIT, ["--json"], { cwd: dir }).err.code).toBe("GSKILLS_SVG_USAGE");
    expect(run(AUDIT, [dir, "--json"], { cwd: dir }).err.code).toBe("GSKILLS_SVG_TOO_LARGE");
  });

  test("both selftests pass", () => {
    for (const cli of [BUILD, AUDIT]) {
      const r = run(cli, ["--selftest"]);
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/selftest: PASS \(\d+ passed, 0 failed/);
    }
  });
});

describe("diagram-design: gskills checks", () => {
  test("the skill folder lints clean, is lean, and documents every error it can raise", () => {
    expect(lintSkillFolder(SKILL_DIR).errors).toBe(0);
    const skillMd = fs.readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8");
    expect(skillMd.split("\n").length - 1).toBeLessThanOrEqual(80);
    expect(skillMd.match(/\]\(ERRORS\.md\)/g)?.length).toBe(1);
    expect(skillMd).toMatch(/^name: diagram-design$/m);
    for (const type of Object.keys(TYPES)) expect(skillMd).toContain("`" + type + "`");
    const errors = fs.readFileSync(path.join(SKILL_DIR, "ERRORS.md"), "utf8");
    const documented = new Set([...errors.matchAll(/^## (GSKILLS_SVG_[A-Z_]+)$/gm)].map((m) => m[1]));
    const files = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
    walk(SKILL_DIR);
    expect(files.filter((f) => path.basename(f) === "SKILL.md")).toEqual([path.join(SKILL_DIR, "SKILL.md")]);
    const raised = new Set(["GSKILLS_SVG_DEST_EXISTS", "GSKILLS_SVG_DEST_IS_DIR", "GSKILLS_SVG_INTERNAL", "GSKILLS_SVG_SCHEMA_INVALID"]);
    const env = new Set();
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      expect(brainMode(text), f).toBe("none");
      expect(checkBytes(path.relative(REPO, f), Buffer.from(text)), f).toEqual([]);
      for (const k of envReads(path.relative(REPO, f), text)) env.add(k);
      if (f.endsWith(".mjs")) for (const m of text.matchAll(/"(GSKILLS_SVG_[A-Z_]+)"/g)) raised.add(m[1]);
    }
    expect([...env]).toEqual([]);
    expect([...raised].filter((c) => !documented.has(c))).toEqual([]);
    expect([...documented].filter((c) => !raised.has(c))).toEqual([]);
    expect(fs.readdirSync(path.join(SKILL_DIR, "examples")).sort()).toEqual(Object.keys(TYPES).map((t) => t + ".json").sort());
  });

  test("routing rows are strict: ten for the skill, ten against, both halves", () => {
    const text = fs.readFileSync(path.join(SKILL_DIR, "routing-eval.jsonl"), "utf8");
    expect(text.startsWith("{")).toBe(true);
    const rows = parseRows(text);
    expect(rows.length).toBe(20);
    expect(new Set(rows.map((r) => r.id)).size).toBe(20);
    for (const half of ["dev", "heldout"]) {
      expect(rows.filter((r) => r.half === half && r.expected_skill === SKILL).length).toBe(5);
      expect(rows.filter((r) => r.half === half && r.expected_skill !== SKILL).length).toBe(5);
    }
    for (const r of rows) if (r.expected_skill && r.expected_skill !== SKILL) expect(fs.existsSync(path.join(REPO, "skills", r.expected_skill, "SKILL.md")), r.expected_skill).toBe(true);
  });
});
