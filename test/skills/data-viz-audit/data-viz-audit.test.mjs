import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkSkill } from "../../../lib/load-check.mjs";
import { copyLib } from "../../../lib/install/shared.mjs";
import { auditChartFile, auditPaletteColors, auditVegaLite } from "../../../skills/data-viz-audit/scripts/viz-audit.mjs";

const REPO = path.resolve(import.meta.dir, "..", "..", "..");
const SKILL_DIR = path.join(REPO, "skills", "data-viz-audit");
const SCRIPT = path.join(SKILL_DIR, "scripts", "viz-audit.mjs");

describe("data-viz-audit skill", () => {
  test("passes checkSkill cleanly with lean SKILL.md <= 80 lines", () => {
    const mdLines = fs.readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8").trimEnd().split("\n").length;
    expect(mdLines).toBeLessThanOrEqual(80);
    const files = [];
    const bytes = new Map();
    const walk = (d, relBase) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const abs = path.join(d, e.name);
        const rel = relBase ? relBase + "/" + e.name : e.name;
        if (e.isDirectory()) walk(abs, rel);
        else { const buf = fs.readFileSync(abs); files.push({ path: rel, kind: "file", size: buf.length }); bytes.set(rel, buf); }
      }
    };
    walk(SKILL_DIR, "");
    const ver = checkSkill({ name: "data-viz-audit", dir: "", files }, { bytes, lookup: (r) => (fs.existsSync(path.join(SKILL_DIR, r)) ? { type: "file" } : null), bundled: true });
    expect(ver.verdict).toBe("loads");
    expect(ver.refusals).toEqual([]);
  });

  test("--selftest --json exits 0", () => {
    const res = spawnSync(process.execPath, [SCRIPT, "--selftest", "--json"], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).ok).toBe(true);
  });

  test("palette audit distinguishes Okabe-Ito CVD-safe colors from colliding red/green pairs", () => {
    const safe = auditPaletteColors(["#0072B2", "#E69F00", "#009E73", "#D55E00", "#CC79A7"]);
    expect(safe.collisions).toEqual([]);

    const unsafe = auditPaletteColors(["#cc2222", "#229922"]);
    expect(unsafe.collisions.length).toBeGreaterThanOrEqual(1);
    expect(["deuteranopia", "protanopia"]).toContain(unsafe.collisions[0].cvd_type);
  });

  test("audits Vega-Lite specs for truncated y-axis, dual-axis, missing units/labels, overplotting, and unsafe schemes", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "viz-vl-"));
    try {
      const cleanPath = path.join(tmp, "clean.json");
      fs.writeFileSync(cleanPath, JSON.stringify({
        title: "Quarterly Active Users (count)",
        data: { values: [{ q: "Q1", users: 1200 }, { q: "Q2", users: 1550 }] },
        mark: "bar",
        encoding: {
          x: { field: "q", type: "nominal", title: "Quarter" },
          y: { field: "users", type: "quantitative", title: "Active Users (count)", scale: { zero: true } },
          color: { field: "q", type: "nominal", scale: { range: ["#0072B2", "#E69F00"] } },
        },
      }));
      const clean = auditChartFile(cleanPath);
      expect(clean.exitCode).toBe(0);
      expect(clean.findings).toEqual([]);

      const badPath = path.join(tmp, "traps.json");
      const pts = Array.from({ length: 600 }, (_, i) => ({ x: i, y: 95 + (i % 5), g: "s" + (i % 10) }));
      fs.writeFileSync(badPath, JSON.stringify({
        resolve: { scale: { y: "independent" } },
        layer: [
          {
            data: { values: [{ k: "A", v: 95 }, { k: "B", v: 98 }] },
            mark: "bar",
            encoding: {
              x: { field: "k", type: "nominal", title: "" },
              y: { field: "v", type: "quantitative", title: "Metric", scale: { domain: [94, 100] } },
              color: { field: "k", type: "nominal", scale: { scheme: "rainbow" } },
            },
          },
          {
            data: { values: pts },
            mark: "point",
            encoding: {
              x: { field: "x", type: "quantitative", title: "Index" },
              y: { field: "y", type: "quantitative", title: "Score" },
              color: { field: "g", type: "nominal" },
            },
          },
        ],
      }));
      const bad = auditChartFile(badPath);
      const rules = new Set(bad.findings.map((f) => f.rule_id));
      expect(rules.has("viz/truncated-y-axis")).toBe(true);
      expect(rules.has("viz/dual-axis")).toBe(true);
      expect(rules.has("viz/missing-title")).toBe(true);
      expect(rules.has("viz/missing-axis-label")).toBe(true);
      expect(rules.has("viz/missing-units")).toBe(true);
      expect(rules.has("viz/overplotting")).toBe(true);
      expect(rules.has("viz/colorblind-palette")).toBe(true);
      expect(bad.exitCode).toBe(5);

      const truncFinding = bad.findings.find((f) => f.rule_id === "viz/truncated-y-axis");
      expect(truncFinding.distortion_factor).toBeGreaterThan(2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("audits SVG and HTML charts (truncated baseline, dual axes, label overlap, low contrast, Chart.js/Plotly) and passes relocated copyLib install", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "viz-svg-"));
    try {
      // Truncated bar SVG + dual right y-axis + red/green bars + overlapping labels + low contrast text
      const badSvg = [
        '<svg width="800" height="500">',
        '<rect x="0" y="0" width="800" height="500" fill="#ffffff"/>',
        // Left y-axis ticks starting at 90 (truncated!)
        '<text x="40" y="400" font-size="12" fill="#222222">90</text>',
        '<text x="40" y="250" font-size="12" fill="#222222">95</text>',
        '<text x="40" y="100" font-size="12" fill="#222222">100</text>',
        // Right y-axis ticks (dual axis!)
        '<text x="750" y="400" font-size="12" fill="#222222">0</text>',
        '<text x="750" y="250" font-size="12" fill="#222222">500</text>',
        '<text x="750" y="100" font-size="12" fill="#222222">1000</text>',
        // Red & green bars
        '<rect x="150" y="300" width="80" height="100" fill="#d62728"/>',
        '<rect x="300" y="150" width="80" height="250" fill="#2ca02c"/>',
        // Overlapping labels & low contrast text
        '<text x="200" y="460" font-size="14" fill="#cccccc">Category Alpha Long</text>',
        '<text x="210" y="460" font-size="14" fill="#222222">Category Beta Long</text>',
        "</svg>",
      ].join("\n");
      const svgPath = path.join(tmp, "bad.svg");
      fs.writeFileSync(svgPath, badSvg, "utf8");

      const svgRes = auditChartFile(svgPath);
      const svgRules = new Set(svgRes.findings.map((f) => f.rule_id));
      expect(svgRules.has("viz/truncated-y-axis")).toBe(true);
      expect(svgRules.has("viz/dual-axis")).toBe(true);
      expect(svgRules.has("viz/missing-title")).toBe(true);
      expect(svgRules.has("viz/colorblind-palette")).toBe(true);
      expect(svgRules.has("viz/label-overlap")).toBe(true);
      expect(svgRules.has("viz/low-contrast-text")).toBe(true);

      // HTML Chart.js traps
      const htmlPath = path.join(tmp, "dash.html");
      fs.writeFileSync(
        htmlPath,
        "<html><body><script>new Chart(ctx, { type: 'bar', options: { scales: { y: { position: 'left', beginAtZero: false }, y1: { position: 'right' } } } });</script></body></html>",
        "utf8"
      );
      const htmlRes = auditChartFile(htmlPath);
      const htmlRules = new Set(htmlRes.findings.map((f) => f.rule_id));
      expect(htmlRules.has("viz/truncated-y-axis")).toBe(true);
      expect(htmlRules.has("viz/dual-axis")).toBe(true);

      // CLI --disable + --fail-on none + --out no-clobber
      const outPath = path.join(tmp, "audit.json");
      const cli1 = spawnSync(
        process.execPath,
        [SCRIPT, htmlPath, "--disable", "viz/truncated-y-axis,viz/dual-axis", "--out", outPath, "--json"],
        { encoding: "utf8" }
      );
      expect(cli1.status, cli1.stderr).toBe(0);
      expect(JSON.parse(cli1.stdout).suppressed_count).toBe(2);

      const cliClobber = spawnSync(process.execPath, [SCRIPT, htmlPath, "--out", outPath, "--json"], { encoding: "utf8" });
      expect(cliClobber.status).toBe(2);
      expect(JSON.parse(cliClobber.stderr).error.code).toBe("GSKILLS_VIZ_DEST_EXISTS");

      // Strict copyLib relocated install
      const reloc = path.join(tmp, "reloc");
      copyLib(REPO, path.join(reloc, "lib"));
      fs.cpSync(SKILL_DIR, path.join(reloc, "skills", "data-viz-audit"), { recursive: true });
      const relocRun = spawnSync(process.execPath, [path.join(reloc, "skills", "data-viz-audit", "scripts", "viz-audit.mjs"), "--selftest", "--json"], {
        cwd: reloc,
        encoding: "utf8",
      });
      expect(relocRun.status, relocRun.stderr).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("invokes CLI through a symlinked path and refuses symlink --out clobber without --force", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "viz-sym-"));
    try {
      const sym = path.join(tmp, "viz-cli-link.mjs");
      fs.symlinkSync(SCRIPT, sym);
      const run = spawnSync(process.execPath, [sym, "--selftest", "--json"], { encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout).ok).toBe(true);

      const svgPath = path.join(tmp, "ok.svg");
      fs.writeFileSync(svgPath, '<svg width="400" height="300"><title>Metric (ms)</title><text x="200" y="290">Time (s)</text><text x="15" y="150" transform="rotate(-90 15 150)">Latency (ms)</text></svg>');
      const outLink = path.join(tmp, "out-link.json");
      fs.symlinkSync(path.join(tmp, "missing-dest.json"), outLink);
      const clobber = spawnSync(process.execPath, [sym, svgPath, "--out", outLink, "--json"], { encoding: "utf8" });
      expect(clobber.status).toBe(2);
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_VIZ_DEST_EXISTS");

      // Layered Vega-Lite inherits parent encoding so truncated y-axis on child bar mark is flagged
      const layeredSpec = {
        title: "Quarterly Revenue ($M)",
        data: { values: [{ q: "Q1", v: 95 }, { q: "Q2", v: 100 }] },
        encoding: {
          x: { field: "q", type: "nominal", title: "Quarter" },
          y: { field: "v", type: "quantitative", title: "Revenue ($M)", scale: { zero: false, domain: [90, 102] } },
        },
        layer: [{ mark: "bar" }],
      };
      const layeredFindings = [];
      auditVegaLite(layeredSpec, undefined, layeredFindings);
      expect(layeredFindings.some((f) => f.rule_id === "viz/truncated-y-axis")).toBe(true);

      // Large chromatic palette bounds pairwise CVD checks and flags incomplete audit explicitly
      const manyColors = [];
      for (let r = 40; r <= 240; r += 20) {
        for (let g = 40; g <= 240; g += 20) {
          manyColors.push("#" + r.toString(16).padStart(2, "0") + g.toString(16).padStart(2, "0") + "20");
        }
      }
      const palRes = auditPaletteColors(manyColors);
      expect(palRes.incomplete).toBe(true);
      expect(palRes.palette_truncated).toBe(true);
      expect(palRes.audited_colors).toBeLessThanOrEqual(64);
      expect(palRes.collisions.length).toBeLessThanOrEqual(50);

      const bigSvg = path.join(tmp, "many-colors.svg");
      const rects = manyColors
        .map((hex, i) => '<circle cx="' + (20 + (i % 20) * 15) + '" cy="' + (20 + Math.floor(i / 20) * 15) + '" r="3" fill="' + hex + '"/>')
        .join("");
      fs.writeFileSync(
        bigSvg,
        '<svg width="400" height="300"><title>Heatmap (ms)</title><text x="200" y="290">X (s)</text><text x="15" y="150" transform="rotate(-90 15 150)">Y (ms)</text>' + rects + "</svg>",
      );
      const svgAudit = auditChartFile(bigSvg);
      expect(svgAudit.findings.some((f) => f.rule_id === "viz/colorblind-palette-incomplete")).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
