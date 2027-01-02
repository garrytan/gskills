import { beforeAll, describe, expect, test } from "bun:test";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { findChrome, launch, ownScratch, safeUrl, sanitizeSvgCss, scratchDir } from "../../../skills/page-layout/scripts/cdp.mjs";
import { inspectPdfFonts, parsePdffontsOutput, parsePdfinfoOutput } from "../../../skills/page-layout/scripts/pdf-fonts.mjs";

const scripts = join(import.meta.dir, "../../../skills/page-layout/scripts");
const chrome = findChrome();
if (!chrome) console.log("page-layout: skipping the self-test, because no Chrome or Chromium is on this machine (set GSKILLS_BROWSER to run it)");

beforeAll(async () => {
  if (!chrome) return;
  const profile = mkdtempSync(join(tmpdir(), "pl-warm-"));
  const group = process.platform !== "win32";
  const args = [
    "--headless=new", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars", "--font-render-hinting=none",
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking", "--disable-sync",
    "--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=127.0.0.1:9", "--proxy-bypass-list=<-loopback>",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--no-sandbox", "--user-data-dir=" + profile, "--dump-dom", "about:blank",
  ];
  try {
    await new Promise((done) => {
      const proc = spawn(chrome, args, { detached: group, stdio: "ignore" });
      let settled = false;
      const killAll = () => {
        if (!proc.pid) return;
        try { if (group) process.kill(-proc.pid, "SIGKILL"); else proc.kill("SIGKILL"); } catch {}
      };
      const onExit = () => { killAll(); try { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {} };
      const onSignal = (sig) => { unhook(); onExit(); process.kill(process.pid, sig); };
      const unhook = () => {
        process.off("exit", onExit);
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      };
      process.on("exit", onExit);
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unhook();
        killAll();
        done();
      };
      const timer = setTimeout(finish, 60000);
      proc.on("exit", finish);
      proc.on("error", finish);
    });
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}, 75000);

describe("page-layout", () => {
  test("finds Chrome from GSKILLS_BROWSER, then Chrome for Testing, and reports none when there is none", () => {
    const home = mkdtempSync(join(tmpdir(), "pl-home-"));
    try {
      const appsChecked = process.platform === "darwin";
      if (!appsChecked) expect(findChrome({ env: { PATH: "" }, home })).toBeNull();
      const cft = join(home, "cft", "chrome", "linux-stable", "chrome-linux64");
      mkdirSync(cft, { recursive: true });
      writeFileSync(join(cft, "chrome"), "");
      expect(findChrome({ env: { PATH: "" }, home })).toBe(join(cft, "chrome"));
      const own = join(home, "my-chrome");
      writeFileSync(own, "");
      expect(findChrome({ env: { PATH: "", GSKILLS_BROWSER: own }, home })).toBe(own);
      if (!appsChecked) expect(findChrome({ env: { PATH: "", GSKILLS_BROWSER: join(home, "missing") }, home })).toBeNull();
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("shows a refused address without its login or query string", () => {
    const withLogin = new URL("https://example.com/a/b.png?key=abc#x");
    withLogin.username = "someone";
    withLogin.password = "pw";
    expect(safeUrl(withLogin.href)).toBe("https://example.com/a/b.png");
    expect(safeUrl("not a url ?key=abc")).toBe("not a url ");
  });

  test("puts scratch output under PAGE_LAYOUT_SCRATCH, else the system temp folder", () => {
    expect(scratchDir("p", { PAGE_LAYOUT_SCRATCH: "/srv/scratch" })).toBe(join("/srv/scratch", "p"));
    expect(scratchDir("p", {})).toBe(join(tmpdir(), "page-layout", "p"));
  });

  test.skipIf(process.platform === "win32")("keeps the default output folder to its owner and refuses one planted by someone else", () => {
    const tmp = mkdtempSync(join(tmpdir(), "pl-tmp-"));
    const saved = process.env.TMPDIR;
    try {
      process.env.TMPDIR = join(tmp, "a");
      mkdirSync(process.env.TMPDIR);
      expect(ownScratch("poster", {})).toBe(join(tmp, "a", "page-layout", "poster"));
      expect(statSync(join(tmp, "a", "page-layout")).mode & 0o777).toBe(0o700);
      process.env.TMPDIR = join(tmp, "b");
      mkdirSync(process.env.TMPDIR);
      symlinkSync(tmp, join(tmp, "b", "page-layout"));
      expect(() => ownScratch("poster", {})).toThrow("is not a folder of yours");
    } finally {
      if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("chart.mjs writes an SVG for each chart type and escapes its labels", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-chart-"));
    try {
      const specs = {
        bar: { type: "bar", data: [{ label: "A & B", value: 3 }, { label: "<C>", value: 5 }], highlight: "<C>" },
        column: { type: "column", data: [{ label: "2024", value: 12 }, { label: "2025", value: 18 }] },
        line: { type: "line", series: [{ name: "Rent", values: [[2020, 31], [2021, 33], [2022, 36]] }] },
        scatter: { type: "scatter", points: [{ label: "1", x: 1, y: 2 }, { label: "2", x: 3, y: 4 }] },
        zeroColumn: { type: "column", data: [{ label: "2024", value: 0 }, { label: "2025", value: 0 }] },
        zeroLine: { type: "line", series: [{ name: "Rent", values: [[2020, 0], [2021, 0]] }] },
        zeroScatter: { type: "scatter", points: [{ label: "1", x: 0, y: 0 }] },
      };
      for (const [name, spec] of Object.entries(specs)) {
        const file = join(dir, name + ".json");
        writeFileSync(file, JSON.stringify(spec));
        const svg = execFileSync(process.execPath, [join(scripts, "chart.mjs"), file], { encoding: "utf8", timeout: 20000 });
        expect(svg).toStartWith("<svg ");
        expect(svg.trim()).toEndWith("</svg>");
        if (name === "bar") { expect(svg).toContain("A &amp; B"); expect(svg).toContain("&lt;C>"); expect(svg).not.toContain("<C>"); }
      }
      const refused = {
        negative: { type: "column", data: [{ label: "Q1", value: 8 }, { label: "Q2", value: -6 }] },
        belowLineMin: { type: "line", min: 0, series: [{ name: "Change", values: [[2020, 3], [2021, -8]] }] },
        quoteInFont: { type: "bar", font: 'Inter"><script>x</script>', data: [{ label: "A", value: 1 }] },
        quoteInColour: { type: "bar", ink: 'red" onload="x', data: [{ label: "A", value: 1 }] },
        zeroStep: { type: "column", step: 0, data: [{ label: "A", value: 1 }] },
      };
      for (const [name, spec] of Object.entries(refused)) {
        const file = join(dir, name + ".json");
        writeFileSync(file, JSON.stringify(spec));
        const r = spawnSync(process.execPath, [join(scripts, "chart.mjs"), file], { encoding: "utf8", timeout: 20000 });
        expect([name, r.status, r.stdout]).toEqual([name, 2, ""]);
      }
      writeFileSync(join(dir, "pie.json"), JSON.stringify({ type: "pie" }));
      expect(spawnSync(process.execPath, [join(scripts, "chart.mjs"), join(dir, "pie.json")]).status).toBe(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("grid.mjs refuses a half-line gap and missing measurements before it starts Chrome", () => {
    const run = (args) => spawnSync(process.execPath, [join(scripts, "grid.mjs"), ...args], { encoding: "utf8", env: { ...process.env, GSKILLS_BROWSER: "/nonexistent" } });
    const half = run(["--trim", "6x8in", "--margins", "0.5,0.5,0.5,0.5in", "--body", "9/12", "--cols", "2", "--rows", "3", "--gap-lines", "0.5"]);
    expect(half.status).toBe(2);
    expect(half.stderr).toContain("whole number of empty lines");
    const none = run(["--trim", "6x8in"]);
    expect(none.status).toBe(2);
    expect(none.stderr).toContain("needs --trim, --margins, --body, --cols and --rows");
  });

  test.skipIf(!chrome)("the self-test passes on this machine: every error and grid check fires on its bad pages and none on its clean ones", () => {
    const out = mkdtempSync(join(tmpdir(), "pl-selftest-"));
    try {
      const r = spawnSync(process.execPath, [join(scripts, "selftest.mjs"), "--out", out, "--no-sandbox"], { encoding: "utf8", env: { ...process.env, GSKILLS_BROWSER: chrome } });
      console.log(r.stdout.trim());
      expect(r.stderr.trim()).toBe("");
      expect(r.stdout).not.toContain("FAIL");
      expect(r.stdout).toContain("PASS bad page");
      expect(r.stdout).toContain("PASS selftest");
      expect(r.status).toBe(0);
    } finally { rmSync(out, { recursive: true, force: true }); }
  }, 300000);

  test.skipIf(!chrome)("reports a hidden credit, a font that is not bundled and an include it cannot read, and waits for lazy images", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-faults-"));
    const run = (script, args) => spawnSync(process.execPath, [join(scripts, script), ...args, "--no-sandbox"], { encoding: "utf8", env: { ...process.env, GSKILLS_BROWSER: chrome } });
    try {
      writeFileSync(join(dir, "hidden.html"), '<!doctype html><style>@media print { .screen { display: none } }</style><div class="page"><p><span style="display:contents">Shown line</span></p><div style="display:none"><p>Photo credit Ada Example</p></div><p class="screen">Printed by Example Press</p></div>');
      writeFileSync(join(dir, "copy.txt"), "Shown line\nPhoto credit Ada Example\nPrinted by Example Press\n");
      const copy = run("copycheck.mjs", [join(dir, "hidden.html"), join(dir, "copy.txt")]);
      expect(copy.stdout).not.toContain("MISSING Shown line");
      expect(copy.stdout).toContain("MISSING Photo credit Ada Example");
      expect(copy.stdout).toContain("MISSING Printed by Example Press");
      expect(copy.status).toBe(1);

      const grid = run("grid.mjs", ["--trim", "500x643pt", "--margins", "50,40,60,40pt", "--body", "9/11", "--cols", "3", "--rows", "3", "--font", "Inter", "--out", dir]);
      expect(grid.stderr).toContain('font "Inter" 400 is not one of the bundled fonts');
      expect(grid.status).not.toBe(0);

      writeFileSync(join(dir, "include.html"), '<!doctype html><style>@page{size:200pt 200pt;margin:0}.page{width:200pt;height:200pt}</style><div class="page"><div data-include="missing.svg"></div></div>');
      const render = run("render.mjs", [join(dir, "include.html"), "--out", join(dir, "out")]);
      expect(render.stdout).toContain("image-missing: data-include could not read missing.svg");
      expect(render.stdout).toContain("SOURCE " + join(dir, "include.standalone.html"));

      writeFileSync(join(dir, "lazy.html"), '<!doctype html><style>@page{size:200pt 4000pt;margin:0}.page{width:200pt;height:4000pt}</style><div class="page"><img loading="lazy" style="margin-top:3500pt" src="missing.png"></div>');
      const lazy = spawnSync(process.execPath, [join(scripts, "render.mjs"), join(dir, "lazy.html"), "--out", join(dir, "lazy"), "--no-sandbox"], { encoding: "utf8", timeout: 60000, env: { ...process.env, GSKILLS_BROWSER: chrome } });
      expect(lazy.signal).toBeNull();
      expect(lazy.stdout).toContain("image-missing: image did not load: missing.png");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120000);

  test.skipIf(!chrome)("reports a remote or out-of-folder include, checks each page's own paper, and needs printed copy as often as it is given", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-faults2-"));
    const run = (script, args) => spawnSync(process.execPath, [join(scripts, script), ...args, "--no-sandbox"], { encoding: "utf8", timeout: 60000, env: { ...process.env, GSKILLS_BROWSER: chrome } });
    const css = "<style>@page{size:200pt 200pt;margin:0}@page big{size:300pt 300pt;margin:0}.page{width:200pt;height:200pt}.big{page:big;width:300pt;height:300pt}</style>";
    try {
      mkdirSync(join(dir, "page")); mkdirSync(join(dir, "outside"));
      writeFileSync(join(dir, "outside", "note.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><text>Outside secret</text></svg>');
      writeFileSync(join(dir, "page", "remote.html"), '<!doctype html>' + css + '<div class="page"><div data-include="https://example.com/chart.svg?key=abc"></div></div>');
      const remote = run("render.mjs", [join(dir, "page", "remote.html"), "--out", join(dir, "o1")]);
      expect(remote.stdout).toContain("remote-file");
      expect(remote.stdout).not.toContain("key=abc");
      expect(remote.status).not.toBe(0);

      writeFileSync(join(dir, "page", "base.html"), '<!doctype html><base href="' + pathToFileURL(join(dir, "outside")).href + '/">' + css + '<div class="page"><div data-include="note.svg"></div></div>');
      const base = run("render.mjs", [join(dir, "page", "base.html"), "--out", join(dir, "o2")]);
      expect(base.stdout).toContain("image-missing: data-include could not read note.svg");
      expect(readFileSync(join(dir, "page", "base.standalone.html"), "utf8")).not.toContain("Outside secret");

      writeFileSync(join(dir, "page", "mixed.html"), '<!doctype html>' + css + '<div class="page">Cover</div><div class="page big">Spread</div>');
      const mixed = run("render.mjs", [join(dir, "page", "mixed.html"), "--out", join(dir, "o3")]);
      expect(mixed.stdout).not.toContain("page-size");

      writeFileSync(join(dir, "page", "copy.html"), '<!doctype html><div class="page"><p>Fresh bread daily</p><p style="opacity:0">Photo credit Ada Example</p></div>');
      writeFileSync(join(dir, "copy.txt"), "Fresh bread daily\nFresh bread daily\nPhoto credit Ada Example\n");
      const copy = run("copycheck.mjs", [join(dir, "page", "copy.html"), join(dir, "copy.txt")]);
      expect(copy.stdout).toContain("MISSING Fresh bread daily");
      expect(copy.stdout).toContain("MISSING Photo credit Ada Example");
      expect(copy.status).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 180000);
});

describe("page-layout hardening", () => {
  const node = (script, args, env = {}, timeout = 60000) => spawnSync(process.execPath, [join(scripts, script), ...args], { encoding: "utf8", timeout, env: { ...process.env, ...(chrome ? { GSKILLS_BROWSER: chrome } : {}), ...env } });
  const chart = (dir, name, spec) => { const file = join(dir, name + ".json"); writeFileSync(file, JSON.stringify(spec)); return node("chart.mjs", [file], {}, 20000); };
  const css = "<style>@page{size:200pt 200pt;margin:0}.page{width:200pt;height:200pt}</style>";

  test("chart.mjs honours an explicit max of 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-chart0-"));
    try {
      const below = chart(dir, "below", { type: "line", min: -10, max: 0, series: [{ name: "Change", values: [[2020, -8], [2021, 0]] }] });
      expect(below.status).toBe(0);
      expect(below.stdout).toMatch(/points="[^"]*,6\.0"/);
      const zero = chart(dir, "zero", { type: "bar", max: 0, data: [{ label: "A", value: 0 }] });
      expect([zero.status, zero.stdout]).toEqual([2, ""]);
      expect(zero.stderr).toContain("the axis maximum must be above its minimum");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("chart.mjs takes rgb() and hsl() colours and font names in any script, and still refuses markup", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-chartc-"));
    try {
      const ok = chart(dir, "ok", { type: "bar", ink: "rgb(17, 17, 17)", accent: "hsl(350 80% 40% / 0.9)", font: "Ołówek Sans", highlight: "B", data: [{ label: "A", value: 1 }, { label: "B", value: 2 }] });
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain('fill="rgb(17, 17, 17)"');
      expect(ok.stdout).toContain('fill="hsl(350 80% 40% / 0.9)"');
      expect(ok.stdout).toContain('font-family="Ołówek Sans, sans-serif"');
      for (const [name, spec] of Object.entries({
        quoteInRgb: { type: "bar", ink: 'rgb(1,2,3)" onload="x', data: [{ label: "A", value: 1 }] },
        urlColour: { type: "bar", ink: "url(#x)", data: [{ label: "A", value: 1 }] },
        quoteInFont: { type: "bar", font: "Ołówek\"><x>", data: [{ label: "A", value: 1 }] },
      })) {
        const r = chart(dir, name, spec);
        expect([name, r.status, r.stdout]).toEqual([name, 2, ""]);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("chart.mjs refuses a step that would draw more than 100 ticks", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-charts-"));
    try {
      for (const [name, spec] of Object.entries({
        column: { type: "column", max: 100, step: 0.001, data: [{ label: "A", value: 50 }] },
        line: { type: "line", max: 100, step: 0.001, series: [{ name: "S", values: [[1, 2], [2, 3]] }] },
        scatter: { type: "scatter", xMax: 100, xStep: 0.001, points: [{ label: "1", x: 1, y: 1 }] },
      })) {
        const r = chart(dir, name, spec);
        expect([name, r.status, r.stdout]).toEqual([name, 2, ""]);
        expect(r.stderr).toContain("more than 100");
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test.skipIf(!chrome)("a DevTools call that Chrome never answers fails after its deadline instead of hanging", async () => {
    const b = await launch({ noSandbox: true, deadline: 2000, env: { ...process.env, GSKILLS_BROWSER: chrome } });
    try {
      await expect(b.evaluate("new Promise(() => {})")).rejects.toThrow("did not answer within 2 s");
    } finally { await b.close(); }
  }, 60000);

  test.skipIf(!chrome)("a long call can be given more time than the deadline, and a tool that sets none is never cut off", async () => {
    const env = { ...process.env, GSKILLS_BROWSER: chrome }, wait = "new Promise(r => setTimeout(() => r(7), 2500))";
    const b = await launch({ noSandbox: true, deadline: 1000, env });
    try {
      expect((await b.page("Runtime.evaluate", { expression: wait, awaitPromise: true, returnByValue: true }, 10000)).result.value).toBe(7);
      await expect(b.evaluate(wait)).rejects.toThrow("did not answer within 1 s");
    } finally { await b.close(); }
    const c = await launch({ noSandbox: true, env });
    try { expect(await c.evaluate(wait)).toBe(7); } finally { await c.close(); }
  }, 60000);

  test.skipIf(!chrome)("two pages with the same name get their own output folders", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-same-"));
    try {
      const pdfs = ["a", "b"].map(sub => {
        mkdirSync(join(dir, sub));
        writeFileSync(join(dir, sub, "poster.html"), "<!doctype html>" + css + '<div class="page">' + sub + "</div>");
        const r = node("render.mjs", [join(dir, sub, "poster.html"), "--no-sandbox"], { PAGE_LAYOUT_SCRATCH: join(dir, "scratch") });
        expect(r.stdout).toMatch(/^PDF +\S+/m);
        return r.stdout.match(/^PDF +(\S+)/m)[1];
      });
      expect(pdfs[0]).not.toBe(pdfs[1]);
      for (const p of pdfs) expect(existsSync(p)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120000);

  test.skipIf(!chrome)("a page's own script cannot read local files, and a symlink cannot pull a file into an include", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-files-"));
    try {
      mkdirSync(join(dir, "page")); mkdirSync(join(dir, "outside"));
      writeFileSync(join(dir, "outside", "secret.txt"), "Top secret value");
      writeFileSync(join(dir, "outside", "note.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><text>Outside secret</text></svg>');
      symlinkSync(join(dir, "outside", "note.svg"), join(dir, "page", "chart.svg"));
      writeFileSync(join(dir, "page", "reader.html"), '<!doctype html><div class="page"><p>Shown line</p><p id="out"></p></div><script>try { const x = new XMLHttpRequest(); x.open("GET", ' + JSON.stringify(pathToFileURL(join(dir, "outside", "secret.txt")).href) + ', false); x.send(); document.getElementById("out").textContent = x.responseText; } catch {}</script>');
      writeFileSync(join(dir, "secret.txt"), "Shown line\nTop secret value\n");
      const read = node("copycheck.mjs", [join(dir, "page", "reader.html"), join(dir, "secret.txt"), "--no-sandbox"]);
      expect(read.stdout).toContain("MISSING Top secret value");
      expect(read.stdout).not.toContain("MISSING Shown line");

      writeFileSync(join(dir, "page", "link.html"), "<!doctype html>" + css + '<div class="page"><p>Shown line</p><div data-include="chart.svg"></div></div>');
      const render = node("render.mjs", [join(dir, "page", "link.html"), "--out", join(dir, "o"), "--no-sandbox"]);
      expect(render.stdout).toContain("image-missing: data-include could not read chart.svg");
      expect(readFileSync(join(dir, "page", "link.standalone.html"), "utf8")).not.toContain("Outside secret");
      writeFileSync(join(dir, "link.txt"), "Shown line\nOutside secret\n");
      const copy = node("copycheck.mjs", [join(dir, "page", "link.html"), join(dir, "link.txt"), "--no-sandbox"]);
      expect(copy.stdout).toContain("MISSING Outside secret");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120000);

  test.skipIf(!chrome)("includes and grids still read files in the page's folder, and @page margins in a linked stylesheet still count", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-local-"));
    try {
      writeFileSync(join(dir, "note.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><text>Inside note</text></svg>');
      writeFileSync(join(dir, "print.css"), "@page { size: 200pt 200pt; margin: 20pt }");
      writeFileSync(join(dir, "inside.html"), '<!doctype html><link rel="stylesheet" href="print.css"><style>.page{width:160pt;height:160pt}</style><div class="page"><div data-include="note.svg"></div></div>');
      const render = node("render.mjs", [join(dir, "inside.html"), "--out", join(dir, "o"), "--no-sandbox"]);
      expect(render.stdout).not.toContain("image-missing");
      expect(render.stdout).not.toContain("page-size");
      expect(readFileSync(join(dir, "inside.standalone.html"), "utf8")).toContain("Inside note");
      writeFileSync(join(dir, "inside.txt"), "Inside note\n");
      expect(node("copycheck.mjs", [join(dir, "inside.html"), join(dir, "inside.txt"), "--no-sandbox"]).status).toBe(0);
      const grid = node("grid.mjs", ["--trim", "200x200pt", "--margins", "20,20,20,20pt", "--body", "9/12", "--cols", "2", "--rows", "2", "--out", dir, "--no-sandbox"]);
      expect(grid.status).toBe(0);
      writeFileSync(join(dir, "grid.html"), "<!doctype html>" + css + '<div class="page" data-grid="grid.json"><p>Text</p></div>');
      const g = node("render.mjs", [join(dir, "grid.html"), "--out", join(dir, "g"), "--no-sandbox"]);
      expect(g.stdout).not.toContain("grid-missing");
      expect(g.stdout).toMatch(/GRID +p1 grid\.json/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120000);

  test.skipIf(!chrome)("a refused include or grid address is shown without its query, even with a leading space", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-redact-"));
    try {
      writeFileSync(join(dir, "space.html"), "<!doctype html>" + css + '<div class="page"><div data-include=" https://example.com/chart.svg?key=abc"></div></div>');
      const space = node("render.mjs", [join(dir, "space.html"), "--out", join(dir, "o1"), "--no-sandbox"]);
      expect(space.stdout).not.toContain("key=abc");
      expect(space.stdout).toContain("remote-file");
      expect(readFileSync(join(dir, "space.standalone.html"), "utf8")).not.toContain("key=abc");
      writeFileSync(join(dir, "grid.html"), "<!doctype html>" + css + '<div class="page" data-grid="https://example.com/grid.json?key=abc"><p>Text</p></div>');
      const grid = node("render.mjs", [join(dir, "grid.html"), "--out", join(dir, "o2"), "--no-sandbox"]);
      expect(grid.stdout).not.toContain("key=abc");
      expect(grid.stdout).toContain("remote-file");
      expect(readFileSync(join(dir, "o2", "grid-report.json"), "utf8")).not.toContain("key=abc");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120000);

  test.skipIf(!chrome)("the standalone copy never replaces a file page-layout did not write", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-standalone-"));
    try {
      writeFileSync(join(dir, "fit.html"), "<!doctype html>" + css + '<div class="page"><p data-fit>Headline</p></div>');
      writeFileSync(join(dir, "fit.standalone.html"), "my own edited copy");
      const first = node("render.mjs", [join(dir, "fit.html"), "--out", join(dir, "o"), "--no-sandbox"]);
      expect(readFileSync(join(dir, "fit.standalone.html"), "utf8")).toBe("my own edited copy");
      expect(first.stdout).toContain("SOURCE " + join(dir, "o", "fit.standalone.html"));
      rmSync(join(dir, "fit.standalone.html"));
      node("render.mjs", [join(dir, "fit.html"), "--out", join(dir, "o"), "--no-sandbox"]);
      const again = node("render.mjs", [join(dir, "fit.html"), "--out", join(dir, "o"), "--no-sandbox"]);
      expect(again.stdout).toContain("SOURCE " + join(dir, "fit.standalone.html"));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120000);

  test.skipIf(!chrome)("copycheck matches whole runs of copy and does not count transparent text", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-copy-"));
    try {
      writeFileSync(join(dir, "page.html"), '<!doctype html><div class="page"><p>Sales up 120% on last year</p><p style="color:transparent">Photo credit Ada Example</p><p style="color:transparent;background:linear-gradient(red,blue);-webkit-background-clip:text;background-clip:text">Gradient head</p><p>Open <b>daily</b></p></div>');
      writeFileSync(join(dir, "copy.txt"), "120%\n20%\nPhoto credit Ada Example\nGradient head\nOpen daily\n");
      const r = node("copycheck.mjs", [join(dir, "page.html"), join(dir, "copy.txt"), "--no-sandbox"]);
      expect(r.stdout).toContain("MISSING 20%");
      expect(r.stdout).toContain("MISSING Photo credit Ada Example");
      expect(r.stdout).not.toContain("MISSING 120%");
      expect(r.stdout).not.toContain("MISSING Gradient head");
      expect(r.stdout).not.toContain("MISSING Open daily");
      expect(r.status).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test.skipIf(!chrome)("copycheck finds each of two numbers in side-by-side inline-block boxes, but not a number inside one that straddles a box", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-copyib-"));
    try {
      writeFileSync(join(dir, "page.html"), '<!doctype html><div class="page"><p><span style="display:inline-block;width:60pt">42</span><span style="display:inline-block;width:60pt">17</span></p></div>');
      writeFileSync(join(dir, "copy.txt"), "42\n17\n");
      const r = node("copycheck.mjs", [join(dir, "page.html"), join(dir, "copy.txt"), "--no-sandbox"]);
      expect(r.stdout).not.toContain("MISSING");
      expect(r.status).toBe(0);
      writeFileSync(join(dir, "glued.html"), '<!doctype html><div class="page"><p>Up 1<span style="display:inline-block">20</span>% now</p></div>');
      writeFileSync(join(dir, "glued.txt"), "20%\n");
      const g = node("copycheck.mjs", [join(dir, "glued.html"), join(dir, "glued.txt"), "--no-sandbox"]);
      expect(g.stdout).toContain("MISSING 20%");
      expect(g.status).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test.skipIf(!chrome)("@page margins in a linked stylesheet shrink the printable area, so a page box the size of the whole sheet is flagged", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-margin-"));
    try {
      writeFileSync(join(dir, "print.css"), "@page { size: 200pt 200pt; margin: 20pt }");
      writeFileSync(join(dir, "big.html"), '<!doctype html><link rel="stylesheet" href="print.css"><style>.page{width:200pt;height:200pt}</style><div class="page">x</div>');
      const r = node("render.mjs", [join(dir, "big.html"), "--out", join(dir, "o"), "--no-sandbox"]);
      expect(r.stdout).toContain("page-size");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120000);

  test("chart.mjs counts its ticks, so a step too small to move a large axis value cannot loop forever", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-chartbig-"));
    try {
      const r = chart(dir, "big", { type: "line", min: 1e17, max: 1e17 + 64, step: 1, series: [{ name: "S", values: [[1, 1e17], [2, 1e17 + 32]] }] });
      expect(r.signal).toBeNull();
      expect(r.status).toBe(0);
      expect((r.stdout.match(/<line /g) || []).length).toBeLessThanOrEqual(101);
      const tiny = chart(dir, "tiny", { type: "column", max: 1e-12, step: 1e-13, data: [{ label: "A", value: 5e-13 }] });
      expect(tiny.status).toBe(0);
      expect((tiny.stdout.match(/<line /g) || []).length).toBeLessThanOrEqual(11);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test.skipIf(!chrome || process.platform === "win32")("an include that is not a plain file is refused instead of hanging, and a frame's @page rule does not count for the page", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-fifo-"));
    try {
      execFileSync("mkfifo", [join(dir, "pipe.svg")]);
      writeFileSync(join(dir, "fifo.html"), "<!doctype html>" + css + '<div class="page"><div data-include="pipe.svg"></div><iframe srcdoc="&lt;style&gt;@page { margin: 50pt }&lt;/style&gt;" style="width:10pt;height:10pt;border:0"></iframe></div>');
      const r = node("render.mjs", [join(dir, "fifo.html"), "--out", join(dir, "o"), "--no-sandbox"], {}, 60000);
      expect(r.signal).toBeNull();
      expect(r.stdout).toContain("image-missing: data-include could not read pipe.svg");
      expect(r.stdout).not.toContain("page-size");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120000);

  test.skipIf(!chrome)("with --out set to the page's own folder, a standalone file page-layout did not write is still left alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-standalone2-"));
    try {
      writeFileSync(join(dir, "fit.html"), "<!doctype html>" + css + '<div class="page"><p data-fit>Headline</p></div>');
      writeFileSync(join(dir, "fit.standalone.html"), "my own edited copy");
      const r = node("render.mjs", [join(dir, "fit.html"), "--out", dir, "--no-sandbox"]);
      expect(readFileSync(join(dir, "fit.standalone.html"), "utf8")).toBe("my own edited copy");
      expect(r.stdout).toContain("SOURCE not written");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120000);

  test.skipIf(!chrome)("copycheck keeps numbers whole across decimal points and inline elements, and skips transparent text however it is drawn", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-copy2-"));
    try {
      writeFileSync(join(dir, "page.html"), '<!doctype html><div class="page"><p>Rate 1.20% a year</p><p>Up <span>1</span><span>50</span>% now</p><p>line one<br>line two</p><p><span style="display:contents;color:transparent">Ghost credit</span></p><svg width="200" height="40"><text x="0" y="12" fill="transparent">Svg ghost</text><text x="0" y="30">Svg shown</text></svg></div>');
      writeFileSync(join(dir, "copy.txt"), "20%\n50%\n150%\none\nline two\nGhost credit\nSvg ghost\nSvg shown\n");
      const r = node("copycheck.mjs", [join(dir, "page.html"), join(dir, "copy.txt"), "--no-sandbox"]);
      for (const m of ["20%", "50%", "Ghost credit", "Svg ghost"]) expect(r.stdout).toContain("MISSING " + m + "\n");
      for (const f of ["150%", "one", "line two", "Svg shown"]) expect(r.stdout).not.toContain("MISSING " + f + "\n");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  test("prefers Chrome for Testing over Playwright and exits 2 on missing inputs or bad finish flags", () => {
    const home = mkdtempSync(join(tmpdir(), "pl-order-"));
    try {
      const cft = join(home, "cft", "chrome", "linux-1", "chrome-linux64");
      const pw = join(home, ".cache", "ms-playwright", "chromium-1", "chrome-linux");
      mkdirSync(cft, { recursive: true }); mkdirSync(pw, { recursive: true });
      writeFileSync(join(cft, "chrome"), ""); writeFileSync(join(pw, "chrome"), "");
      expect(findChrome({ env: { PATH: "" }, home })).toBe(join(cft, "chrome"));
      expect(spawnSync(process.execPath, [join(scripts, "render.mjs"), join(home, "nope.html")], { encoding: "utf8" }).status).toBe(2);
      expect(spawnSync(process.execPath, [join(scripts, "copycheck.mjs"), join(home, "nope.html"), join(home, "nope.txt")], { encoding: "utf8" }).status).toBe(2);
      const dummy = join(home, "in.png"); writeFileSync(dummy, "x");
      expect(spawnSync(process.execPath, [join(scripts, "finish.mjs"), dummy, join(home, "out.png"), "--size", "100x100px", "--ink", "nothex"], { encoding: "utf8" }).status).toBe(2);
      expect(spawnSync(process.execPath, [join(scripts, "finish.mjs"), dummy, join(home, "out.png"), "--size", "100x100px", "--mode", "bad"], { encoding: "utf8" }).status).toBe(2);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe("page-layout swiss-editorial preset and structural PDF checks", () => {
  const assets = join(import.meta.dir, "../../../skills/page-layout/assets");
  const swissCssUrl = pathToFileURL(join(assets, "swiss-editorial.css")).href;
  const fontsCssUrl = pathToFileURL(join(assets, "fonts.css")).href;
  const hasPoppler = (() => {
    const a = spawnSync("pdftoppm", ["-v"], { encoding: "utf8" });
    const b = spawnSync("pdffonts", ["-v"], { encoding: "utf8" });
    return !(a.error && a.error.code === "ENOENT") && !(b.error && b.error.code === "ENOENT");
  })();
  const node = (script, args, env = {}, timeout = 90000) =>
    spawnSync(process.execPath, [join(scripts, script), ...args], {
      encoding: "utf8",
      timeout,
      env: { ...process.env, ...(chrome ? { GSKILLS_BROWSER: chrome } : {}), ...env },
    });

  const nodeBeside = (script, args, env = {}, timeout = 90000) =>
    new Promise((resolve) => {
      execFile(process.execPath, [join(scripts, script), ...args], {
        encoding: "utf8",
        timeout,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, ...(chrome ? { GSKILLS_BROWSER: chrome } : {}), ...env },
      }, (e, stdout, stderr) => resolve({ status: e ? (typeof e.code === "number" ? e.code : null) : 0, stdout, stderr }));
    });
  const allOf = async (checks) => {
    const failed = (await Promise.allSettled(checks.map((check) => check()))).find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
  };

  function buildMinimalPdf(objects, rootNum, extraTrailer = "") {
    const chunks = ["%PDF-1.4\n"];
    const offsets = new Map();
    let offset = Buffer.byteLength(chunks[0], "latin1");
    for (const [num, body] of objects) {
      offsets.set(num, offset);
      const entry = num + " 0 obj\n" + body + "\nendobj\n";
      chunks.push(entry);
      offset += Buffer.byteLength(entry, "latin1");
    }
    const maxNum = Math.max(...objects.map(([n]) => n));
    const xrefOffset = offset;
    chunks.push("xref\n0 " + (maxNum + 1) + "\n0000000000 65535 f \n");
    for (let i = 1; i <= maxNum; i++) {
      const off = offsets.get(i);
      chunks.push(off != null ? String(off).padStart(10, "0") + " 00000 n \n" : "0000000000 65535 f \n");
    }
    chunks.push("trailer\n<< /Size " + (maxNum + 1) + " /Root " + rootNum + " 0 R " + extraTrailer + ">>\nstartxref\n" + xrefOffset + "\n%%EOF\n");
    return Buffer.from(chunks.join(""), "latin1");
  }

  test("pdf-fonts.mjs detects unembedded fonts, fails closed on /ObjStm and /Encrypt, handles forward /Length, inherited /MediaBox, Form /XObjects, and cycles", () => {
    const unemb = buildMinimalPdf([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Count 1 /MediaBox [0 0 432 648] /Kids [3 0 R] >>"],
      [3, "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> >>"],
      [4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
    ], 1);
    const rUnemb = inspectPdfFonts(unemb);
    expect(rUnemb.pages).toBe(1);
    expect(rUnemb.mediaBoxes).toEqual([[0, 0, 432, 648]]);
    expect(rUnemb.allEmbedded).toBe(false);
    expect(rUnemb.unembeddedFonts).toEqual(["Helvetica"]);
    expect(rUnemb.hasType3).toBe(false);

    const streamData = "FAKEFONTBYTES1234567890";
    const emb = buildMinimalPdf([
      [1, "<< /Type /Catalog /Pages 2 0 R /Info 9 0 R >>"],
      [2, "<< /Type /Pages /Count 1 /MediaBox [0 0 432 648] /Kids [3 0 R] >>"],
      [3, "<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Fm1 4 0 R >> >> >>"],
      [4, "<< /Type /XObject /Subtype /Form /Resources << /Font << /F1 5 0 R >> >> /Length 0 >>\nstream\n\nendstream"],
      [5, "<< /Type /Font /Subtype /Type0 /BaseFont /AAAAAA+SourceSerif4-Regular /DescendantFonts [6 0 R] >>"],
      [6, "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /AAAAAA+SourceSerif4-Regular /FontDescriptor 7 0 R >>"],
      [7, "<< /Type /FontDescriptor /FontName /AAAAAA+SourceSerif4-Regular /FontFile2 8 0 R >>"],
      [8, "<< /Length 10 0 R >>\nstream\n" + streamData + "\nendstream"],
      [9, "<< /Title (/Subtype /Type3 /BaseFont /FakeFont /MediaBox [0 0 99 99]) >>"],
      [10, String(streamData.length)],
    ], 1);
    const rEmb = inspectPdfFonts(emb);
    expect(rEmb.pages).toBe(1);
    expect(rEmb.hasType3).toBe(false);
    expect(rEmb.allEmbedded).toBe(true);
    expect(rEmb.fontNames).toEqual(["SourceSerif4-Regular"]);
    expect(rEmb.mediaBoxes).toEqual([[0, 0, 432, 648]]);

    const objStm = buildMinimalPdf([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Count 0 /Kids [] >>"],
      [3, "<< /Type /ObjStm /N 1 /First 5 /Length 4 >>\nstream\nabcd\nendstream"],
    ], 1);
    const rObjStm = inspectPdfFonts(objStm);
    expect(rObjStm.allEmbedded).toBeNull();
    expect(rObjStm.unsupportedReason).toBe("objstm");

    const enc = buildMinimalPdf([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Count 0 /Kids [] >>"],
      [3, "<< /Filter /Standard /V 2 >>"],
    ], 1, "/Encrypt 3 0 R ");
    const rEnc = inspectPdfFonts(enc);
    expect(rEnc.allEmbedded).toBeNull();
    expect(rEnc.unsupportedReason).toBe("encrypted");

    const cyclicPages = buildMinimalPdf([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Count 1 /Kids [2 0 R] >>"],
    ], 1);
    const rCyc = inspectPdfFonts(cyclicPages);
    expect(rCyc.allEmbedded).toBeNull();
    expect(rCyc.parseError).toContain("cycle");

    const cyclicForm = buildMinimalPdf([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Count 1 /MediaBox [0 0 432 648] /Kids [3 0 R] >>"],
      [3, "<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Fm1 4 0 R >> >> >>"],
      [4, "<< /Type /XObject /Subtype /Form /Resources << /XObject << /Fm1 4 0 R >> >> /Length 0 >>\nstream\n\nendstream"],
    ], 1);
    const rCycForm = inspectPdfFonts(cyclicForm);
    expect(rCycForm.pages).toBe(1);
    expect(rCycForm.allEmbedded).toBe(true);

    const pfSample = [
      "name                                 type              encoding         emb sub uni object ID",
      "------------------------------------ ----------------- ---------------- --- --- --- ---------",
      "AAAAAA+SourceSerif4-Regular          CID TrueType      Identity-H       yes yes yes      5  0",
      "Helvetica                            Type 1            Standard         no  no  no       9  0",
      "[none]                               Type 3            Custom           yes no  no      12  0",
    ].join("\n");
    const pf = parsePdffontsOutput(pfSample);
    expect(pf.allEmbedded).toBe(false);
    expect(pf.hasType3).toBe(true);
    expect(pf.unembeddedFonts).toEqual(["Helvetica"]);

    // Font names wider than 36 chars overflow Poppler's column 0; right-anchored parsing must not corrupt emb.
    const pfLong = parsePdffontsOutput([
      "name                                 type              encoding         emb sub uni object ID",
      "------------------------------------ ----------------- ---------------- --- --- --- ---------",
      "AAAAAA+SourceSerif4Text-SemiBoldItalic CID TrueType      Identity-H       yes yes yes      5  0",
    ].join("\n"));
    expect(pfLong.allEmbedded).toBe(true);
    expect(pfLong.fontNames).toEqual(["SourceSerif4Text-SemiBoldItalic"]);

    // parsePdfinfoOutput extracts page count and per-page MediaBoxes in pts.
    const piSingle = parsePdfinfoOutput("Pages:          2\nPage size:      432 x 648 pts\n");
    expect(piSingle.pages).toBe(2);
    expect(piSingle.mediaBoxes).toEqual([[0, 0, 432, 648], [0, 0, 432, 648]]);
    const piMulti = parsePdfinfoOutput("Pages:          2\nPage    1 size: 432 x 648 pts\nPage    2 size: 612 x 792 pts (letter)\n");
    expect(piMulti.mediaBoxes).toEqual([[0, 0, 432, 648], [0, 0, 612, 792]]);

    // 24-level Form XObject diamond DAG must finish in linear time (shared seenXObj), not 2^24.
    const dagObjs = [
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Count 1 /MediaBox [0 0 432 648] /Kids [3 0 R] >>"],
      [3, "<< /Type /Page /Parent 2 0 R /Resources << /XObject << /A 4 0 R /B 4 0 R >> >> >>"],
    ];
    for (let i = 4; i <= 27; i++) {
      const next = i < 27 ? `<< /XObject << /L ${i + 1} 0 R /R ${i + 1} 0 R >> >>` : "<< >>";
      dagObjs.push([i, `<< /Type /XObject /Subtype /Form /Resources ${next} /Length 0 >>\nstream\n\nendstream`]);
    }
    const rDag = inspectPdfFonts(buildMinimalPdf(dagObjs, 1));
    expect(rDag.pages).toBe(1);
    expect(rDag.allEmbedded).toBe(true);

    // Form XObject nesting past MAX_DEPTH (34 deep) fails closed (parseError + allEmbedded: null).
    const deepXObj = [
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Count 1 /MediaBox [0 0 432 648] /Kids [3 0 R] >>"],
      [3, "<< /Type /Page /Parent 2 0 R /Resources << /XObject << /F 4 0 R >> >> >>"],
    ];
    for (let i = 4; i <= 38; i++) {
      deepXObj.push([i, "<< /Type /XObject /Subtype /Form /Resources << /XObject << /F " + (i + 1) + " 0 R >> >> /Length 0 >>\nstream\n\nendstream"]);
    }
    deepXObj.push([39, "<< /Type /XObject /Subtype /Form /Resources << /Font << /U 40 0 R >> >> /Length 0 >>\nstream\n\nendstream"]);
    deepXObj.push([40, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]);
    const rDeepX = inspectPdfFonts(buildMinimalPdf(deepXObj, 1));
    expect(rDeepX.allEmbedded).toBeNull();
    expect(rDeepX.parseError).toContain("depth");

    // Dangling /Font reference fails closed instead of reporting allEmbedded: true.
    const rDangFont = inspectPdfFonts(buildMinimalPdf([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Count 1 /MediaBox [0 0 432 648] /Kids [3 0 R] >>"],
      [3, "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 99 0 R >> >> >>"],
    ], 1));
    expect(rDangFont.allEmbedded).toBeNull();
    expect(rDangFont.parseError).toContain("font");

    // Inherited /Resources merge fails closed on dangling or non-dict /Font, /XObject, and /Pattern entries.
    const rMergeDangFont = inspectPdfFonts(buildMinimalPdf([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Count 1 /MediaBox [0 0 432 648] /Resources << /Font << /F1 4 0 R >> >> /Kids [3 0 R] >>"],
      [3, "<< /Type /Page /Parent 2 0 R /Resources << /Font 99 0 R >> >>"],
      [4, "<< /Type /Font /Subtype /TrueType /BaseFont /Inter /FontDescriptor 5 0 R >>"],
      [5, "<< /Type /FontDescriptor /FontName /Inter /FontFile2 6 0 R >>"],
      [6, "<< /Length 4 >>\nstream\nFONT\nendstream"],
    ], 1));
    expect(rMergeDangFont.allEmbedded).toBeNull();
    expect(rMergeDangFont.parseError).toContain("/Font");

    const rMergeBadParentFont = inspectPdfFonts(buildMinimalPdf([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Count 1 /MediaBox [0 0 432 648] /Resources << /Font 123 >> /Kids [3 0 R] >>"],
      [3, "<< /Type /Page /Parent 2 0 R /Resources << /ProcSet [/PDF] >> >>"],
    ], 1));
    expect(rMergeBadParentFont.allEmbedded).toBeNull();
    expect(rMergeBadParentFont.parseError).toContain("/Font");

    const rMergeDangXObj = inspectPdfFonts(buildMinimalPdf([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Count 1 /MediaBox [0 0 432 648] /Resources << /ProcSet [/PDF] >> /Kids [3 0 R] >>"],
      [3, "<< /Type /Page /Parent 2 0 R /Resources << /XObject 88 0 R >> >>"],
    ], 1));
    expect(rMergeDangXObj.allEmbedded).toBeNull();
    expect(rMergeDangXObj.parseError).toContain("/XObject");

    const rMergeDangPat = inspectPdfFonts(buildMinimalPdf([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Count 1 /MediaBox [0 0 432 648] /Resources << /ProcSet [/PDF] >> /Kids [3 0 R] >>"],
      [3, "<< /Type /Page /Parent 2 0 R /Resources << /Pattern 77 0 R >> >>"],
    ], 1));
    expect(rMergeDangPat.allEmbedded).toBeNull();
    expect(rMergeDangPat.parseError).toContain("/Pattern");

    // /Pattern resource carrying an unembedded font is detected as unembedded.
    const rPat = inspectPdfFonts(buildMinimalPdf([
      [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      [2, "<< /Type /Pages /Count 1 /MediaBox [0 0 432 648] /Kids [3 0 R] >>"],
      [3, "<< /Type /Page /Parent 2 0 R /Resources << /Pattern << /P1 4 0 R >> >> >>"],
      [4, "<< /Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 10 10] /XStep 10 /YStep 10 /Resources << /Font << /F1 5 0 R >> >> /Length 0 >>\nstream\n\nendstream"],
      [5, "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>"],
    ], 1));
    expect(rPat.allEmbedded).toBe(false);
    expect(rPat.unembeddedFonts).toEqual(["Courier"]);

    // /Pages diamond DAG exceeding MAX_PAGE_NODES (10,000) fails closed.
    const pagesDag = [[1, "<< /Type /Catalog /Pages 2 0 R >>"]];
    for (let i = 2; i <= 16; i++) {
      pagesDag.push([i, "<< /Type /Pages /Count 0 /Kids [" + (i + 1) + " 0 R " + (i + 1) + " 0 R] >>"]);
    }
    pagesDag.push([17, "<< /Type /Pages /Count 0 /Kids [] >>"]);
    const rPagesDag = inspectPdfFonts(buildMinimalPdf(pagesDag, 1));
    expect(rPagesDag.allEmbedded).toBeNull();
    expect(rPagesDag.parseError).toContain("node count");

    // parsePdffontsOutput handles [none] object IDs, blank BaseFont Type 3, font name containing type keyword, (OT) suffixes, and rejects malformed rows.
    const pfEdge = parsePdffontsOutput([
      "name                                 type              encoding         emb sub uni object ID",
      "------------------------------------ ----------------- ---------------- --- --- --- ---------",
      "                                     Type 3            Custom           yes no  no  [none]",
      "Foo TrueType                         Type 3            Custom           yes no  no       7  0",
      "AAAAAA+Inter-Regular                 CID TrueType (OT) Identity-H       yes yes yes      8  0",
      "BBBBBB+SourceSerif4-Regular          TrueType (OT)     WinAnsi          yes yes yes      9  0",
    ].join("\n"));
    expect(pfEdge).not.toBeNull();
    expect(pfEdge.hasType3).toBe(true);
    expect(pfEdge.fonts.filter(f => f.isType3).length).toBe(2);
    expect(pfEdge.allEmbedded).toBe(true);
    expect(pfEdge.fontNames).toEqual(["Foo TrueType", "Inter-Regular", "SourceSerif4-Regular"]);
    expect(parsePdffontsOutput("name type\n---- ----\nmalformed row")).toBeNull();
    expect(parsePdfinfoOutput("no pages or size here")).toBeNull();
  });

  test("grid.mjs and render.mjs enforce strict CLI flags, --help, preset lockouts, --init no-overwrite, and missing pdftoppm preflight", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-cli-"));
    try {
      const gh = node("grid.mjs", ["--help"], { GSKILLS_BROWSER: "/nonexistent" });
      expect(gh.status).toBe(0);
      expect(gh.stdout).toContain("swiss-editorial");
      expect(existsSync(join(dir, "grid.json"))).toBe(false);

      const gu = node("grid.mjs", ["--bogus-flag"], { GSKILLS_BROWSER: "/nonexistent" });
      expect(gu.status).toBe(2);
      expect(gu.stderr).toContain("unknown option");

      for (const bad of [
        ["--preset=swiss-editorial", "--trim=8.5x11in"],
        ["--preset", "swiss-editorial", "--cols", "4"],
        ["--preset", "swiss-editorial", "--gutter", "8pt"],
        ["--preset", "swiss-editorial", "--body", "10/14"],
        ["--preset", "unknown"],
        ["--init", "memo"],
      ]) {
        const r = node("grid.mjs", bad, { GSKILLS_BROWSER: "/nonexistent" });
        expect([bad.join(" "), r.status]).toEqual([bad.join(" "), 2]);
      }

      writeFileSync(join(dir, "page.html"), "my custom page");
      const noOver = node("grid.mjs", ["--preset", "swiss-editorial", "--init", "memo", "--out", dir], { GSKILLS_BROWSER: "/nonexistent" });
      expect(noOver.status).toBe(2);
      expect(noOver.stderr).toContain("page.html already exists");
      expect(existsSync(join(dir, "grid.json"))).toBe(false);

      const rh = node("render.mjs", ["--help"], { GSKILLS_BROWSER: "/nonexistent" });
      expect(rh.status).toBe(0);
      expect(rh.stdout).toContain("--phone-width");

      const dummyHtml = join(dir, "dummy.html");
      writeFileSync(dummyHtml, '<!doctype html><div class="page">x</div>');
      const rConflict = node("render.mjs", [dummyHtml, "--phone", "--no-phone"], { GSKILLS_BROWSER: "/nonexistent" });
      expect(rConflict.status).toBe(2);

      for (const w of ["100", "2000", "390.5", "abc"]) {
        const rw = node("render.mjs", [dummyHtml, "--phone-width", w], { GSKILLS_BROWSER: "/nonexistent" });
        expect([w, rw.status]).toEqual([w, 2]);
      }

      const emptyBin = mkdtempSync(join(tmpdir(), "pl-empty-bin-"));
      try {
        const rMiss = node("render.mjs", [dummyHtml, "--phone"], { PATH: emptyBin, GSKILLS_BROWSER: "/nonexistent" });
        expect(rMiss.status).toBe(2);
        expect(rMiss.stderr).toContain("--no-phone");
        expect(rMiss.stderr).not.toContain("sudo apt-get");
      } finally { rmSync(emptyBin, { recursive: true, force: true }); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test.skipIf(!chrome)("four synthetic Swiss editorial documents: memo (12/16), schedule (12/16), 2-page illustrated report (13/18), and overflow failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-swiss-4doc-"));
    const phoneFlag = hasPoppler ? [] : ["--no-phone"];
    try {
      const memoDir = join(dir, "memo");
      const schedDir = join(dir, "schedule");
      const repDir = join(dir, "report");
      mkdirSync(memoDir); mkdirSync(schedDir); mkdirSync(repDir);

      // 1. Unbranded Memo (12/16, decision-first, 4+2)
      expect(node("grid.mjs", ["--preset", "swiss-editorial", "--init", "memo", "--out", memoDir, "--no-sandbox"]).status).toBe(0);
      const memoGrid = JSON.parse(readFileSync(join(memoDir, "grid.json"), "utf8"));
      expect(memoGrid.preset).toBe("swiss-editorial");
      expect(memoGrid.trim).toEqual([432, 648]);
      expect(memoGrid.cols).toBe(6);
      expect(memoGrid.colWidth).toBe(50);
      expect(memoGrid.gutter).toBe(12);
      const memoOut = join(memoDir, "out");
      const memoRun = node("render.mjs", [join(memoDir, "page.html"), "--strict", "--out", memoOut, ...phoneFlag, "--no-sandbox"]);
      expect(memoRun.status).toBe(0);
      expect(memoRun.stdout).toContain("REPORT " + join(memoOut, "page-report.json"));
      const memoRep = JSON.parse(readFileSync(join(memoOut, "page-report.json"), "utf8"));
      expect(memoRep.issues).toEqual([]);
      expect(memoRep.pdfPages).toBe(1);
      expect(memoRep.pdfEmbeddedFonts.allEmbedded).toBe(true);
      expect(memoRep.editableSource).toBe(join(memoDir, "page.html"));
      expect(node("copycheck.mjs", [join(memoDir, "page.html"), join(memoDir, "copy.txt"), "--no-sandbox"]).status).toBe(0);
      if (hasPoppler) {
        expect(memoRep.phone.pages).toEqual(["page-phone-p1.png"]);
        expect(existsSync(join(memoOut, "page-phone-p1.png"))).toBe(true);
        expect(existsSync(join(memoOut, "page-phone-contact.png"))).toBe(true);
        const pf = parsePdffontsOutput(execFileSync("pdffonts", [join(memoOut, "page.pdf")], { encoding: "utf8" }));
        expect(pf.allEmbedded).toBe(true);
        expect(pf.hasType3).toBe(false);
      }

      // 2. Schedule (12/16, aligned tabular times on c1 w2 beside c3 w4, reusing memo grid.json/grid.css)
      writeFileSync(join(schedDir, "grid.json"), readFileSync(join(memoDir, "grid.json")));
      writeFileSync(join(schedDir, "grid.css"), readFileSync(join(memoDir, "grid.css")));
      writeFileSync(join(schedDir, "schedule.html"),
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Schedule</title>' +
        '<link rel="stylesheet" href="' + swissCssUrl + '"><link rel="stylesheet" href="grid.css"></head><body>\n' +
        '<section class="page se-page se-mode-schedule" data-grid="grid.json"><div class="ta">\n' +
        '  <p class="se-kicker se-top-snap c1 w6 l1 n1">Operations timetable · Station B</p>\n' +
        '  <h1 class="se-display sit c1 w6 l2 n2">Shift handover</h1>\n' +
        '  <p class="se-meta se-top-snap c1 w6 l5 n1">Tuesday 14 October · 24-hour local schedule</p>\n' +
        '  <p class="se-time c1 w2 l7 n1">08:00–08:45</p><div class="se-sched-item c3 w4 l7 n3"><p class="se-subhead">Telemetry sweep</p><p class="se-note se-top-snap">Control desk · Feed verification</p></div>\n' +
        '  <p class="se-time c1 w2 l11 n1">09:30–10:15</p><div class="se-sched-item c3 w4 l11 n3"><p class="se-subhead">Substation relay check</p><p class="se-note se-top-snap">Bay 4 · Protection crew</p></div>\n' +
        '  <p class="se-time c1 w2 l15 n1">10:30–11:15</p><div class="se-sched-item c3 w4 l15 n3"><p class="se-subhead">Load forecast sync</p><p class="se-note se-top-snap">Room 12 · Dispatch lead</p></div>\n' +
        '  <p class="se-time c1 w2 l19 n1">13:00–14:00</p><div class="se-sched-item se-sched-last c3 w4 l19 n3"><p class="se-subhead">Afternoon crew signoff</p><p class="se-note se-top-snap">Control desk · Log close</p></div>\n' +
        '</div><div class="se-folio" data-grid-free><span>Station B</span><span>1</span></div></section></body></html>\n'
      );
      writeFileSync(join(schedDir, "copy.txt"), [
        "Operations timetable · Station B", "Shift handover", "Tuesday 14 October · 24-hour local schedule",
        "08:00–08:45", "Telemetry sweep", "Control desk · Feed verification",
        "09:30–10:15", "Substation relay check", "Bay 4 · Protection crew",
        "10:30–11:15", "Load forecast sync", "Room 12 · Dispatch lead",
        "13:00–14:00", "Afternoon crew signoff", "Control desk · Log close", "Station B", "1",
      ].join("\n") + "\n");
      const schedOut = join(schedDir, "out");
      const schedRun = node("render.mjs", [join(schedDir, "schedule.html"), "--strict", "--out", schedOut, ...phoneFlag, "--no-sandbox"]);
      expect(schedRun.status).toBe(0);
      const schedRep = JSON.parse(readFileSync(join(schedOut, "schedule-report.json"), "utf8"));
      expect(schedRep.issues).toEqual([]);
      expect(schedRep.pdfEmbeddedFonts.allEmbedded).toBe(true);
      expect(schedRep.editableSource).toBe(join(schedDir, "schedule.html"));
      expect(node("copycheck.mjs", [join(schedDir, "schedule.html"), join(schedDir, "copy.txt"), "--no-sandbox"]).status).toBe(0);

      // 3. Illustrated Report (13/18, 2 pages: Page 1 Feature + Page 2 Evidence with two equal-scale chart.mjs bar charts)
      expect(node("grid.mjs", ["--preset", "swiss-editorial", "--body", "13/18", "--out", repDir, "--no-sandbox"]).status).toBe(0);
      const repGrid = JSON.parse(readFileSync(join(repDir, "grid.json"), "utf8"));
      const fieldH = +(repGrid.fieldBottoms[0] - repGrid.fieldTops[0]).toFixed(1);
      const chartBase = { type: "bar", width: 360, height: fieldH, max: 100, unit: "%", labelWidth: 112, ink: "#181917", accent: "#b12b16", grey: "#52534f", font: "Inter Text", size: 9, small: 8.5 };
      const specA = join(repDir, "panel-a.json");
      const specB = join(repDir, "panel-b.json");
      writeFileSync(specA, JSON.stringify({ ...chartBase, highlight: "Cold replay", data: [{ label: "Build gate", value: 72 }, { label: "Schema check", value: 68 }, { label: "Cold replay", value: 58 }] }));
      writeFileSync(specB, JSON.stringify({ ...chartBase, highlight: "Cold replay", data: [{ label: "Build gate", value: 72 }, { label: "Schema check", value: 88 }, { label: "Cold replay", value: 86 }] }));
      const svgA = execFileSync(process.execPath, [join(scripts, "chart.mjs"), specA], { encoding: "utf8" });
      const svgB = execFileSync(process.execPath, [join(scripts, "chart.mjs"), specB], { encoding: "utf8" });
      writeFileSync(join(repDir, "panel-a.svg"), svgA);
      writeFileSync(join(repDir, "panel-b.svg"), svgB);
      const firstBarWidth = (svg) => Number(svg.match(/<rect[^>]*width="([\d.]+)"/)[1]);
      expect(firstBarWidth(svgA)).toBe(firstBarWidth(svgB));

      writeFileSync(join(repDir, "report.html"),
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Illustrated report</title>' +
        '<link rel="stylesheet" href="' + swissCssUrl + '"><link rel="stylesheet" href="grid.css"></head><body>\n' +
        '<section class="page se-page se-mode-feature se-body-13" data-grid="grid.json"><div class="ta">\n' +
        '  <p class="se-kicker se-top-snap c1 w6 l1 n1">Field report · Depot cooling</p>\n' +
        '  <h1 class="se-display sit c1 w6 l2 n2">Night air purge</h1>\n' +
        '  <div class="se-event se-body c1 w6 l5 n3"><p class="se-noindent">At 02:10 on 11 October, Depot 3 opened automated roof louvers for three hours and cut morning chiller load by half.</p></div>\n' +
        '  <p class="se-attribution se-top-snap c1 w6 l8 n1">Source: Depot 3 Building Log, 11 October, Bay A–C meters.</p>\n' +
        '  <div class="pic se-motif c1 w6 f2 h1" data-art>\n' +
        '    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 ' + fieldH + '" role="img" aria-label="Night purge thermal drop from 24 C to 17 C across three hours">\n' +
        '      <rect x="0" y="0" width="360" height="' + fieldH + '" fill="#fbfaf5"/>\n' +
        '      <line x1="0" y1="0.5" x2="360" y2="0.5" stroke="#181917" stroke-width="0.75"/>\n' +
        '      <text x="0" y="18" font-family="Inter Text" font-size="9" font-weight="700" fill="#181917">Bay temperature during night purge (deg C)</text>\n' +
        '      <line x1="24" y1="' + (fieldH - 26) + '" x2="336" y2="' + (fieldH - 26) + '" stroke="#8c8b85" stroke-width="0.75"/>\n' +
        '      <polyline fill="none" stroke="#b12b16" stroke-width="1.5" points="40,36 180,58 320,80"/>\n' +
        '      <circle cx="40" cy="36" r="3" fill="#181917"/><circle cx="180" cy="58" r="3" fill="#181917"/><circle cx="320" cy="80" r="3.5" fill="#b12b16"/>\n' +
        '      <text x="40" y="30" text-anchor="middle" font-family="Inter Text" font-size="9" fill="#181917">24 C</text>\n' +
        '      <text x="180" y="52" text-anchor="middle" font-family="Inter Text" font-size="9" fill="#181917">20 C</text>\n' +
        '      <text x="320" y="72" text-anchor="middle" font-family="Inter Text" font-size="9" font-weight="700" fill="#b12b16">17 C</text>\n' +
        '      <text x="40" y="' + (fieldH - 10) + '" text-anchor="middle" font-family="Inter Text" font-size="9" fill="#52534f">02:00</text>\n' +
        '      <text x="180" y="' + (fieldH - 10) + '" text-anchor="middle" font-family="Inter Text" font-size="9" fill="#52534f">03:30</text>\n' +
        '      <text x="320" y="' + (fieldH - 10) + '" text-anchor="middle" font-family="Inter Text" font-size="9" fill="#52534f">05:00</text>\n' +
        '    </svg>\n' +
        '  </div>\n' +
        '  <p class="se-caption se-top-snap c1 w6 l16 n1">Sub-meter log across twelve clear autumn nights (n = 36 bay cycles).</p>\n' +
        '  <div class="se-explanation se-body c1 w6 l18 n14">\n' +
        '    <p class="se-noindent">Flushing warm bay air before dawn lowered concrete slab temperature before freight doors opened. The chillers stayed idle until noon on nine of twelve nights.</p>\n' +
        '    <p>Only louver dampers moved; no duct work or compressor hardware changed, keeping retrofit cost under one maintenance cycle.</p>\n' +
        '  </div>\n' +
        '</div><div class="se-folio" data-grid-free><span>Depot cooling</span><span>1</span></div></section>\n' +
        '<section class="page se-page se-mode-evidence se-body-13" data-grid="grid.json"><div class="ta">\n' +
        '  <p class="se-kicker se-top-snap c1 w6 l1 n1">Evidence · Protocol comparison</p>\n' +
        '  <h1 class="se-display sit c1 w6 l2 n2">Matched cohorts</h1>\n' +
        '  <p class="se-body c1 w6 l5 n2">Both panels share a 0–100% scale and 112 pt label width so equal values have identical bar lengths.</p>\n' +
        '  <p class="se-denom se-top-snap c1 w6 l8 n1">Panel A · Baseline cohort (n = 48 runs; scale 0–100%)</p>\n' +
        '  <div class="pic se-chart c1 w6 f2 h1" data-art data-include="panel-a.svg"></div>\n' +
        '  <p class="se-denom se-top-snap c1 w6 l16 n1">Panel B · Revised cohort (n = 52 runs; scale 0–100%)</p>\n' +
        '  <div class="pic se-chart c1 w6 f3 h1" data-art data-include="panel-b.svg"></div>\n' +
        '  <div class="se-evidence-block se-body c1 w6 f4 h1"><p class="se-noindent">Cold replay climbed from 58% (n = 48) to 86% (n = 52) while the shared 72% build-gate reference bar holds identical width across panels.</p></div>\n' +
        '</div><div class="se-folio" data-grid-free><span>Depot cooling</span><span>2</span></div></section></body></html>\n'
      );
      writeFileSync(join(repDir, "copy.txt"), [
        "Field report · Depot cooling", "Night air purge",
        "At 02:10 on 11 October, Depot 3 opened automated roof louvers for three hours and cut morning chiller load by half.",
        "Source: Depot 3 Building Log, 11 October, Bay A–C meters.",
        "Bay temperature during night purge (deg C)", "24 C", "20 C", "17 C", "02:00", "03:30", "05:00",
        "Sub-meter log across twelve clear autumn nights (n = 36 bay cycles).",
        "Flushing warm bay air before dawn lowered concrete slab temperature before freight doors opened. The chillers stayed idle until noon on nine of twelve nights.",
        "Only louver dampers moved; no duct work or compressor hardware changed, keeping retrofit cost under one maintenance cycle.",
        "Depot cooling", "1",
        "Evidence · Protocol comparison", "Matched cohorts",
        "Both panels share a 0–100% scale and 112 pt label width so equal values have identical bar lengths.",
        "Panel A · Baseline cohort (n = 48 runs; scale 0–100%)",
        "Build gate", "72%", "Schema check", "68%", "Cold replay", "58%",
        "Panel B · Revised cohort (n = 52 runs; scale 0–100%)",
        "Build gate", "72%", "Schema check", "88%", "Cold replay", "86%",
        "Cold replay climbed from 58% (n = 48) to 86% (n = 52) while the shared 72% build-gate reference bar holds identical width across panels.",
        "Depot cooling", "2",
      ].join("\n") + "\n");
      const repOut = join(repDir, "out");
      const repRun = node("render.mjs", [join(repDir, "report.html"), "--strict", "--out", repOut, ...phoneFlag, "--no-sandbox"]);
      expect(repRun.status).toBe(0);
      const repJson = JSON.parse(readFileSync(join(repOut, "report-report.json"), "utf8"));
      expect(repJson.issues).toEqual([]);
      expect(repJson.pdfPages).toBe(2);
      expect(repJson.pdfEmbeddedFonts.allEmbedded).toBe(true);
      expect(repJson.standalone).toBe(join(repDir, "report.standalone.html"));
      expect(repJson.editableSource).toBe(repJson.standalone);
      const standaloneHtml = readFileSync(repJson.standalone, "utf8");
      expect(standaloneHtml).toContain('data-pl-inlined="swiss-editorial"');
      expect(standaloneHtml).toContain("@font-face");
      expect(standaloneHtml).toContain("<svg");
      expect(node("copycheck.mjs", [join(repDir, "report.html"), join(repDir, "copy.txt"), "--no-sandbox"]).status).toBe(0);
      if (hasPoppler) {
        expect(repJson.phone.pages).toEqual(["report-phone-p1.png", "report-phone-p2.png"]);
        expect(existsSync(join(repOut, "report-phone-contact.png"))).toBe(true);
      }

      // 4. Overflow failure (proving fail-closed overflow + line-count reflow hint)
      const overDir = join(dir, "overflow");
      mkdirSync(overDir);
      writeFileSync(join(overDir, "grid.json"), readFileSync(join(memoDir, "grid.json")));
      writeFileSync(join(overDir, "grid.css"), readFileSync(join(memoDir, "grid.css")));
      const filler = Array.from({ length: 12 }, (_, idx) => "<p>Paragraph " + (idx + 1) + " carries deliberate excess copy so the body container runs well beyond the bottom of the modular grid and must reflow onto a second page instead of shrinking.</p>").join("");
      writeFileSync(join(overDir, "overflow.html"),
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Overflow</title>' +
        '<link rel="stylesheet" href="' + swissCssUrl + '"><link rel="stylesheet" href="grid.css"></head><body>\n' +
        '<section class="page se-page se-mode-memo" data-grid="grid.json"><div class="ta">\n' +
        '  <p class="se-kicker se-top-snap c1 w6 l1 n1">Overflow control</p>\n' +
        '  <h1 class="se-display sit c1 w6 l2 n2">Reflow required</h1>\n' +
        '  <div class="se-decision se-body c1 w4 l7 n5"><p class="se-noindent"><strong class="se-accent">Decision:</strong> Split long operational memos onto a second page rather than reducing body scale or applying CSS transforms.</p></div>\n' +
        '  <div class="se-body c1 w4 l13 n23">' + filler + '</div>\n' +
        '</div></section></body></html>\n'
      );
      const overOut = join(overDir, "out");
      const overRun = node("render.mjs", [join(overDir, "overflow.html"), "--strict", "--out", overOut, "--no-phone", "--no-sandbox"]);
      expect(overRun.status).toBe(1);
      const overRep = JSON.parse(readFileSync(join(overOut, "overflow-report.json"), "utf8"));
      const ovErr = overRep.issues.find(i => (i.check === "overset" || i.check === "area-overflow") && /~\d+ grid lines? over; move the last \d+ lines? to a new \.page/.test(i.msg));
      expect(ovErr).toBeDefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 240000);

  test.skipIf(!chrome)("anti-shrink bypass suite, mode/phone/trim guards, SVG sanitization, out-of-root file error, and non-spoofable PDF keywords", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-swiss-neg-"));
    try {
      // A. Single-surface activation: CSS linked ONLY (no .se-page, no data-preset, no data-grid) -> still triggers preset-shrink
      writeFileSync(join(dir, "css-only.html"),
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="' + swissCssUrl + '"><style>@page{size:6in 9in;margin:0}.page{position:relative;width:6in;height:9in;padding:36pt;box-sizing:border-box}</style></head><body>' +
        '<section class="page"><p style="font-size:9.5pt;line-height:13pt">Shrunk body prose without data-preset or se-page class.</p></section></body></html>'
      );
      const cssOnly = node("render.mjs", [join(dir, "css-only.html"), "--out", join(dir, "o-css"), "--no-phone", "--no-sandbox"]);
      expect(cssOnly.status).toBe(1);
      const cssOnlyRep = JSON.parse(readFileSync(join(dir, "o-css", "css-only-report.json"), "utf8"));
      expect(cssOnlyRep.issues.some(i => i.check === "preset-shrink")).toBe(true);

      // B. All remaining anti-shrink bypasses + cover-only memo + phone-size (< 8.5pt SVG text) + horizontal-only overflow (no vertical line hint)
      const longNote = Array.from({ length: 35 }, (_, i) => "word" + (i + 1)).join(" ");
      writeFileSync(join(dir, "bypasses.html"),
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="' + swissCssUrl + '"></head><body>\n' +
        '<section class="page se-page se-mode-memo" style="padding:36pt"><h1 class="se-display">Cover only</h1><p style="font-size:9.5pt;line-height:13pt">Direct shrunk body text.</p></section>\n' +
        '<section class="page se-page" style="padding:36pt"><div style="transform:scale(0.82)"><p class="se-body">Parent transform scale shrink.</p></div></section>\n' +
        '<section class="page se-page" style="padding:36pt"><div style="zoom:0.82"><p class="se-body">Parent zoom shrink.</p></div></section>\n' +
        '<section class="page se-page" style="padding:36pt"><div style="scale:0.85"><p class="se-body">CSS scale property shrink.</p></div></section>\n' +
        '<section class="page se-page" style="padding:36pt"><div class="se-body"><p data-fit>Running prose using data-fit to shrink.</p></div></section>\n' +
        '<section class="page se-page" style="padding:36pt"><p class="se-note">' + longNote + '</p><svg width="200pt" height="30pt" viewBox="0 0 200 30"><text x="0" y="18" font-family="Inter Text" font-size="7.5">Tiny chart text</text></svg><div style="width:60pt;height:40pt;overflow:hidden;white-space:nowrap"><p class="se-body" style="white-space:nowrap">Superlonghorizontaloverflowlinewithoutwrap</p></div></section>\n' +
        '</body></html>\n'
      );
      const bypRun = node("render.mjs", [join(dir, "bypasses.html"), "--out", join(dir, "o-byp"), "--no-phone", "--no-sandbox"]);
      expect(bypRun.status).toBe(1);
      const bypRep = JSON.parse(readFileSync(join(dir, "o-byp", "bypasses-report.json"), "utf8"));
      const byPage = (p, chk) => bypRep.issues.some(i => i.page === p && i.check === chk);
      expect(byPage(1, "preset-mode-memo")).toBe(true);
      expect(byPage(1, "preset-shrink")).toBe(true);
      expect(byPage(2, "preset-shrink")).toBe(true);
      expect(byPage(3, "preset-shrink")).toBe(true);
      expect(byPage(4, "preset-shrink")).toBe(true);
      expect(byPage(5, "preset-shrink")).toBe(true);
      expect(byPage(6, "preset-shrink")).toBe(true);
      expect(byPage(6, "preset-phone-size")).toBe(true);
      const horizOverset = bypRep.issues.find(i => i.page === 6 && i.check === "overset");
      expect(horizOverset).toBeDefined();
      expect(horizOverset.msg).not.toContain("grid line");

      // C. Wrong trim (8.5x11in -> preset-trim) + SVG sanitization + out-of-root file: -> local-file-outside-root
      const outside = mkdtempSync(join(tmpdir(), "pl-outside-root-"));
      try {
        writeFileSync(join(outside, "ext.png"), "not-a-png");
        writeFileSync(join(dir, "xss.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 30" width="120pt" height="30pt" onload="window.__pwn=1"><script>window.__pwn=2</script><text x="0" y="20" font-family="Inter Text" font-size="9">Clean label</text></svg>');
        writeFileSync(join(dir, "trim-and-sec.html"),
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="' + swissCssUrl + '"><style>@page{size:8.5in 11in;margin:0}.page.se-page{width:8.5in;height:11in;padding:36pt}</style></head><body>' +
          '<section class="page se-page"><div data-include="xss.svg"></div><img src="' + pathToFileURL(join(outside, "ext.png")).href + '" style="width:40pt;height:40pt"></section></body></html>'
        );
        const secRun = node("render.mjs", [join(dir, "trim-and-sec.html"), "--out", join(dir, "o-sec"), "--no-phone", "--no-sandbox"]);
        expect(secRun.status).toBe(1);
        const secRep = JSON.parse(readFileSync(join(dir, "o-sec", "trim-and-sec-report.json"), "utf8"));
        expect(secRep.issues.some(i => i.check === "preset-trim")).toBe(true);
        expect(secRep.issues.some(i => i.check === "local-file-outside-root")).toBe(true);
        const sanitized = readFileSync(secRep.standalone, "utf8");
        expect(sanitized).toContain("Clean label");
        expect(sanitized).not.toContain("<script>");
        expect(sanitized).not.toContain("onload=");
      } finally { rmSync(outside, { recursive: true, force: true }); }

      // D. Real Chrome PDF with PDF keywords inside <title> and aria-label -> 0 false positives
      writeFileSync(join(dir, "spoof.html"),
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>/Subtype /Type3 /BaseFont /Helvetica /MediaBox [0 0 99 99]</title><link rel="stylesheet" href="' + fontsCssUrl + '"><style>@page{size:6in 9in;margin:0}body{margin:0}.page{width:6in;height:9in;padding:36pt;box-sizing:border-box;font:12pt/16pt "Source Serif 4 Text"}</style></head><body>' +
        '<section class="page" aria-label="/Subtype /Type3 /BaseFont /Courier"><p>Clean static text with PDF keywords in document metadata.</p></section></body></html>'
      );
      const spRun = node("render.mjs", [join(dir, "spoof.html"), "--strict", "--out", join(dir, "o-spoof"), "--no-sandbox"]);
      expect(spRun.status).toBe(0);
      const spRep = JSON.parse(readFileSync(join(dir, "o-spoof", "spoof-report.json"), "utf8"));
      expect(spRep.issues).toEqual([]);
      expect(spRep.pdfPages).toBe(1);
      expect(spRep.paperIn).toEqual([6, 9]);
      expect(spRep.pdfEmbeddedFonts.hasType3).toBe(false);
      expect(spRep.pdfEmbeddedFonts.allEmbedded).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 180000);

  test.skipIf(!chrome || process.platform === "win32")("Poppler PATH-stubbed phone rasterization: leading-zero normalization, writeOwned precheck, failure exit, and missing binary warning", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-poppler-stub-"));
    try {
      const htmlFile = join(dir, "preset.html");
      writeFileSync(htmlFile,
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="' + swissCssUrl + '"></head><body>' +
        '<section class="page se-page" style="padding:36pt"><p class="se-body">Page one prose at twelve points.</p></section>' +
        '<section class="page se-page" style="padding:36pt"><p class="se-body">Page two prose at twelve points.</p></section></body></html>'
      );

      const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZcAAAAASUVORK5CYII=";
      const okBin = join(dir, "bin-ok");
      mkdirSync(okBin);
      const stubScript = [
        "#!/bin/sh",
        'if [ "$1" = "-v" ]; then echo "pdftoppm stub 1.0" >&2; exit 0; fi',
        'prefix=""',
        'for a in "$@"; do prefix="$a"; done',
        '"' + process.execPath + '" -e \'const fs=require("fs"), b=Buffer.from("' + pngB64 + '","base64"); fs.writeFileSync(process.argv[1], b); fs.writeFileSync(process.argv[2], b);\' "$prefix-01.png" "$prefix-02.png"',
      ].join("\n") + "\n";
      writeFileSync(join(okBin, "pdftoppm"), stubScript, { mode: 0o755 });

      const outOk = join(dir, "out-ok");
      const rOk = node("render.mjs", [htmlFile, "--out", outOk, "--no-sandbox"], { PATH: okBin + ":" + process.env.PATH });
      expect(rOk.status).toBe(0);
      expect(rOk.stdout).toContain("PHONE " + join(outOk, "preset-phone-p1.png"));
      expect(rOk.stdout).toContain("PHONE " + join(outOk, "preset-phone-p2.png"));
      expect(rOk.stdout).toContain("PHONE " + join(outOk, "preset-phone-contact.png"));
      expect(existsSync(join(outOk, "preset-phone-p1.png"))).toBe(true);
      expect(existsSync(join(outOk, "preset-phone-p2.png"))).toBe(true);
      expect(existsSync(join(outOk, "preset-phone-contact.png"))).toBe(true);

      const outGuard = join(dir, "out-guard");
      mkdirSync(outGuard);
      writeFileSync(join(outGuard, "preset-phone-p1.png"), "unrelated");
      const rGuard = node("render.mjs", [htmlFile, "--out", outGuard, "--no-sandbox"], { PATH: okBin + ":" + process.env.PATH });
      expect(rGuard.status).toBe(1);
      expect(rGuard.stderr).toContain("refusing to overwrite unrelated file");
      expect(readFileSync(join(outGuard, "preset-phone-p1.png"), "utf8")).toBe("unrelated");

      const failBin = join(dir, "bin-fail");
      mkdirSync(failBin);
      writeFileSync(join(failBin, "pdftoppm"), "#!/bin/sh\necho boom >&2\nexit 1\n", { mode: 0o755 });
      const outFail = join(dir, "out-fail");
      const rFail = node("render.mjs", [htmlFile, "--out", outFail, "--no-sandbox"], { PATH: failBin + ":" + process.env.PATH });
      expect(rFail.status).toBe(1);
      const failRep = JSON.parse(readFileSync(join(outFail, "preset-report.json"), "utf8"));
      expect(failRep.issues.some(i => i.check === "pdf-rasterize-failed")).toBe(true);
      expect(existsSync(join(outFail, ".page-layout-outputs.json"))).toBe(true);

      const emptyBin = join(dir, "bin-empty");
      mkdirSync(emptyBin);
      for (const util of ["sh", "bash", "cat", "dirname", "mkdir", "readlink", "touch", "env", "uname"]) {
        for (const base of ["/bin", "/usr/bin"]) {
          const srcUtil = join(base, util);
          if (existsSync(srcUtil) && !existsSync(join(emptyBin, util))) {
            symlinkSync(srcUtil, join(emptyBin, util));
            break;
          }
        }
      }
      const outMiss = join(dir, "out-miss");
      const rMissStrict = node("render.mjs", [htmlFile, "--strict", "--out", outMiss, "--no-sandbox"], { PATH: emptyBin });
      expect(rMissStrict.status).toBe(1);
      const missRep = JSON.parse(readFileSync(join(outMiss, "preset-report.json"), "utf8"));
      const missWarn = missRep.issues.find(i => i.check === "pdf-rasterize-missing");
      expect(missWarn?.sev).toBe("warn");
      expect(missWarn?.msg).toContain("--no-phone");
      expect(missWarn?.msg).not.toContain("sudo apt-get");

      const rNoPhone = node("render.mjs", [htmlFile, "--strict", "--no-phone", "--out", join(dir, "out-nophone"), "--no-sandbox"], { PATH: emptyBin });
      expect(rNoPhone.status).toBe(0);
      const noPhoneRep = JSON.parse(readFileSync(join(dir, "out-nophone", "preset-report.json"), "utf8"));
      expect(noPhoneRep.phone).toEqual({ skipped: "disabled", widthPx: 390 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 180000);

  test("Pass 1 hardening regressions: chart narrow/short refusals, SVG XSS bypasses, .se-table baseline lock, memo/shrink guards, and all --init starters", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-p1-hardening-"));
    try {
      // 1. chart.mjs rejects narrow widths and short heights on bar, column, line, and scatter with exit 2 and empty stdout.
      const badCharts = [
        { type: "bar", width: 40, height: 100, labelWidth: 30, data: [{ label: "A", value: 10 }] },
        { type: "bar", width: 200, height: 4, data: [{ label: "A", value: 10 }] },
        { type: "column", width: 200, height: 30, size: 9, small: 12, data: [{ label: "A", value: 10 }] },
        { type: "line", width: 70, height: 120, labelRoom: 60, series: [{ name: "S", values: [[1, 2], [2, 4]] }] },
        { type: "line", width: 240, height: 20, small: 9, series: [{ name: "S", values: [[1, 2], [2, 4]] }] },
        { type: "scatter", width: 24, height: 120, points: [{ label: "P", x: 1, y: 2 }] },
        { type: "scatter", width: 240, height: 32, small: 9, yLabel: "Y", points: [{ label: "P", x: 1, y: 2 }] },
      ];
      badCharts.forEach((spec, idx) => {
        const sp = join(dir, `bad-chart-${idx}.json`);
        writeFileSync(sp, JSON.stringify(spec));
        const r = node("chart.mjs", [sp]);
        expect(r.status).toBe(2);
        expect(r.stdout).toBe("");
      });

      if (!chrome) return;

      await allOf([
        // 2. Hardened inlineIncludes blocks mXSS (xmp, noscript, style breakout, non-SVG XHTML outside foreignObject, iframe/srcdoc, leading-space javascript:, arbitrary XLink prefix, animate) while preserving xmlns-less SVGs and benign style/foreignObject labels.
        async () => {
        const xssXmlSvg = [
          '<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink" viewBox="0 0 200 60">',
          '  <style>.keep-lbl{fill:#181917}</style>',
          '  <style>.drop-me{fill:#fff}&lt;/style&gt;&lt;script&gt;window.__csspwn=1&lt;/script&gt;</style>',
          '  <animate attributeName="x" from="0" to="10"/>',
          '  <xmp xmlns="http://www.w3.org/1999/xhtml">&lt;/xmp&gt;&lt;script&gt;window.__mxss=1&lt;/script&gt;</xmp>',
          '  <p xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="window.__xhtml=1"/></p>',
          '  <foreignObject width="120" height="40"><div xmlns="http://www.w3.org/1999/xhtml"><span class="keep-lbl">Mermaid Label</span><iframe srcdoc="&lt;script&gt;window.__pwn=1&lt;/script&gt;"></iframe></div></foreignObject>',
          '  <a x:href=" javascript:alert(1)" href="\tdata: text/html,&lt;script&gt;1&lt;/script&gt;"><text x="4" y="24" font-family="Inter Text" font-size="9">Safe XML text</text></a>',
          '</svg>',
        ].join("\n");
        const xssFallbackSvg = [
          '<svg viewBox="0 0 200 60">',
          '  <a x:href=" javascript:alert(2)" href="\tdata: text/html,<script>2</script>" onclick="window.__clk=1"><text x="4" y="24" font-family="Inter Text" font-size="9">Safe no-xmlns text</text></a>',
          '</svg>',
        ].join("\n");
        const xssNoscriptHtml = '<noscript><img alt="</noscript><img src=x onerror=window.__ns2=1>"></noscript>';
        writeFileSync(join(dir, "xss-xml.svg"), xssXmlSvg);
        writeFileSync(join(dir, "xss-fallback.svg"), xssFallbackSvg);
        writeFileSync(join(dir, "xss-noscript.html"), xssNoscriptHtml);
        writeFileSync(join(dir, "xss-hard.html"),
          '<!doctype html><html><head><link rel="stylesheet" href="' + swissCssUrl + '"></head><body>' +
          '<section class="page se-page" style="padding:36pt"><div data-include="xss-xml.svg"></div><div data-include="xss-fallback.svg"></div><div data-include="xss-noscript.html"></div></section></body></html>'
        );
        const rXss = await nodeBeside("render.mjs", [join(dir, "xss-hard.html"), "--out", join(dir, "o-xss"), "--no-phone", "--no-sandbox"]);
        expect(rXss.status).toBe(0);
        const stHtml = readFileSync(join(dir, "xss-hard.standalone.html"), "utf8");
        expect(stHtml).not.toMatch(/<iframe|<animate|<xmp|<noscript|<script|onerror=|onmouseover=|srcdoc=|javascript:|data:\s*text\/html|__csspwn|\.drop-me/i);
        expect(stHtml).toContain(".keep-lbl{fill:#181917}");
        expect(stHtml).toContain("Mermaid Label");
        expect(stHtml).toContain("Safe XML text");
        expect(stHtml).toContain("Safe no-xmlns text");
        },
        // 3. .se-table in n6 (oversized row span) on 13/18 and .se-list .se-accent pass render --strict with 0 grid-baseline or preset-shrink issues.
        async () => {
        const tblDir = join(dir, "tbl-13");
        mkdirSync(tblDir);
        expect((await nodeBeside("grid.mjs", ["--preset", "swiss-editorial", "--body", "13/18", "--out", tblDir, "--no-sandbox"])).status).toBe(0);
        writeFileSync(join(tblDir, "tbl.html"),
          '<!doctype html><html><head><link rel="stylesheet" href="' + swissCssUrl + '"><link rel="stylesheet" href="grid.css"></head><body>' +
          '<section class="page se-page se-body-13" data-grid="grid.json"><div class="ta">' +
          '<p class="se-kicker se-top-snap c1 w6 l1 n1">Table check</p>' +
          '<table class="se-table c1 w6 l3 n6"><thead><tr><th>Item</th><th class="se-num">Count</th></tr></thead><tbody><tr><td>Alpha</td><td class="se-num">12</td></tr><tr><td>Beta</td><td class="se-num">24</td></tr></tbody></table>' +
          '<ul class="se-list c1 w6 l10 n4"><li><strong class="se-accent">Key point:</strong> Accent inside list inherits body size cleanly.</li></ul>' +
          '</div></section></body></html>'
        );
        const rTbl = await nodeBeside("render.mjs", [join(tblDir, "tbl.html"), "--strict", "--no-phone", "--out", join(tblDir, "out"), "--no-sandbox"]);
        expect(rTbl.status).toBe(0);
        },
        // 4. Guards block --pl-body-size: 10pt, 9pt <div> inside .se-body, cover-before-memo Page 2, short <10w .se-decision, and lower-half .se-decision.
        async () => {
        writeFileSync(join(dir, "guard-shrink.html"),
          '<!doctype html><html><head><link rel="stylesheet" href="' + swissCssUrl + '"><style>.se-page{--pl-body-size:10pt}</style></head><body>' +
          '<section class="page se-page" style="padding:36pt"><p style="font-size:10pt;line-height:16pt">Shrunk via css var override.</p>' +
          '<div class="se-body"><div style="font-size:9.5pt;line-height:16pt">Shrunk div inside se-body.</div></div></section></body></html>'
        );
        const rGS = await nodeBeside("render.mjs", [join(dir, "guard-shrink.html"), "--out", join(dir, "o-gs"), "--no-phone", "--no-sandbox"]);
        expect(rGS.status).toBe(1);
        const gsRep = JSON.parse(readFileSync(join(dir, "o-gs", "guard-shrink-report.json"), "utf8"));
        expect(gsRep.issues.filter(i => i.check === "preset-shrink").length).toBeGreaterThanOrEqual(2);
        },
        // Cover before memo Page 2
        async () => {
        writeFileSync(join(dir, "memo-cover.html"),
          '<!doctype html><html><head><link rel="stylesheet" href="' + swissCssUrl + '"></head><body>' +
          '<section class="page se-page" style="padding:36pt"><h1 class="se-display">Cover Page</h1></section>' +
          '<section class="page se-page se-mode-memo" style="padding:36pt"><div class="se-decision se-body"><p>Decision: Move maintenance window to Sunday morning across every service cluster starting next week.</p></div></section></body></html>'
        );
        const rMC = await nodeBeside("render.mjs", [join(dir, "memo-cover.html"), "--out", join(dir, "o-mc"), "--no-phone", "--no-sandbox"]);
        expect(rMC.status).toBe(1);
        expect(JSON.parse(readFileSync(join(dir, "o-mc", "memo-cover-report.json"), "utf8")).issues.some(i => i.check === "preset-mode-memo")).toBe(true);
        },
        // Short (<10 words) and lower-half .se-decision
        async () => {
        writeFileSync(join(dir, "memo-short-low.html"),
          '<!doctype html><html><head><link rel="stylesheet" href="' + swissCssUrl + '"></head><body>' +
          '<section class="page se-page se-mode-memo"><div class="ta" style="position:relative;height:560pt;padding:36pt">' +
          '<div class="se-decision se-body" style="position:absolute;top:380pt;left:36pt;width:300pt"><p>Too short decision.</p></div>' +
          '</div></section></body></html>'
        );
        const rMSL = await nodeBeside("render.mjs", [join(dir, "memo-short-low.html"), "--out", join(dir, "o-msl"), "--no-phone", "--no-sandbox"]);
        expect(rMSL.status).toBe(1);
        const mslIssues = JSON.parse(readFileSync(join(dir, "o-msl", "memo-short-low-report.json"), "utf8")).issues.filter(i => i.check === "preset-mode-memo");
        expect(mslIssues.length).toBe(2);
        },
        // 5. Exercise --init feature, schedule, and evidence (evidence at 13/18) through render --strict and copycheck.
        ...[["feature", []], ["schedule", []], ["evidence", ["--body", "13/18"]]].map(([mode, bodyArgs]) => async () => {
          const md = join(dir, `init-${mode}`);
          mkdirSync(md);
          expect((await nodeBeside("grid.mjs", ["--preset", "swiss-editorial", ...bodyArgs, "--init", mode, "--out", md, "--no-sandbox"])).status).toBe(0);
          expect((await nodeBeside("render.mjs", [join(md, "page.html"), "--strict", "--no-phone", "--out", join(md, "out"), "--no-sandbox"])).status).toBe(0);
          expect((await nodeBeside("copycheck.mjs", [join(md, "page.html"), join(md, "copy.txt"), "--no-sandbox"])).status).toBe(0);
        }),
      ]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 180000);

  test.skipIf(!chrome)("Blocker regressions: non-preset xmlns-less SVG and Mermaid style/foreignObject, data-plf isolation, .se-accent inheritance, and memo/inline guards", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-blocker-reg-"));
    try {
      const fontsCssUrl = pathToFileURL(join(scripts, "..", "assets", "fonts.css")).href;
      writeFileSync(join(dir, "plain-no-xmlns.svg"), '<svg viewBox="0 0 120 40"><style>.n{fill:#222}</style><text class="n" x="4" y="24" font-family="Inter Text" font-size="11">Plain SVG ok</text></svg>');
      writeFileSync(join(dir, "plain-mermaid.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 140 40"><style>.m{color:#222}</style><foreignObject x="0" y="0" width="140" height="40"><div xmlns="http://www.w3.org/1999/xhtml"><span class="m">Flowchart node</span></div></foreignObject></svg>');
      writeFileSync(join(dir, "plain-close-page.html"),
        '<!doctype html><html><head><link rel="stylesheet" href="' + fontsCssUrl + '"><style>@page{size:6in 9in;margin:0}body{margin:0}.page{width:6in;height:9in;padding:36pt;box-sizing:border-box;font-family:"Inter Text",sans-serif;font-size:12pt;line-height:16pt}</style></head><body>' +
        '<section class="page"><p class="close-page">Ordinary non-preset page.</p><div data-include="plain-no-xmlns.svg"></div><div data-include="plain-mermaid.svg"></div></section>' +
        '<script>NodeList.prototype.forEach = () => { throw new Error("hijacked"); }; window.setTimeout = () => {};</script></body></html>'
      );
      const rPlain = node("render.mjs", [join(dir, "plain-close-page.html"), "--out", join(dir, "o-plain"), "--no-sandbox"]);
      expect(rPlain.status).toBe(0);
      const plainSt = readFileSync(join(dir, "plain-close-page.standalone.html"), "utf8");
      expect(plainSt).toContain("Plain SVG ok");
      expect(plainSt).toContain("Flowchart node");
      expect(plainSt).toContain(".m{color:#222}");

      // Pre-existing malicious data-plf on outside element and SVG wrapper with system-font fallback must never inject JS into isolated world.
      writeFileSync(join(dir, "plf-inject.html"),
        '<!doctype html><html><head><style>@page{size:6in 9in;margin:0}body{margin:0}.page{width:6in;height:9in;padding:36pt;box-sizing:border-box;font-family:sans-serif;font-size:12pt;line-height:16pt}</style></head><body>' +
        '<div data-plf=\'0"];throw new Error("plf-pwn");//\' style="position:absolute;left:-9999px">Outside fallback text</div>' +
        '<section class="page"><p>Fallback text</p><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 30"><text data-plf=\'0"];throw new Error("svg-plf-pwn");//\' x="4" y="20" font-size="11"><tspan>Wrapped</tspan></text></svg></section></body></html>'
      );
      const rPlf = node("render.mjs", [join(dir, "plf-inject.html"), "--out", join(dir, "o-plf"), "--no-sandbox"]);
      expect(rPlf.stderr).not.toContain("plf-pwn");
      expect(existsSync(join(dir, "o-plf", "plf-inject-report.json"))).toBe(true);

      // .se-accent inside .se-decision (without .se-body) and standalone <p class="se-accent"> must pass render --strict cleanly.
      const accDir = join(dir, "acc-check");
      mkdirSync(accDir);
      expect(node("grid.mjs", ["--preset", "swiss-editorial", "--out", accDir, "--no-sandbox"]).status).toBe(0);
      writeFileSync(join(accDir, "acc.html"),
        '<!doctype html><html><head><link rel="stylesheet" href="' + swissCssUrl + '"><link rel="stylesheet" href="grid.css"></head><body>' +
        '<section class="page se-page se-mode-memo" data-grid="grid.json"><div class="ta">' +
        '<p class="se-kicker se-top-snap c1 w6 l1 n1">Accent check</p>' +
        '<div class="se-decision c1 w6 l3 n4"><p class="se-noindent"><strong class="se-accent">Decision:</strong> Keep inline accent typography locked to surrounding body scale across every preset container block.</p></div>' +
        '<p class="se-accent c1 w6 l9 n2">Standalone accent paragraph keeps full body size cleanly.</p>' +
        '</div></section></body></html>'
      );
      expect(node("render.mjs", [join(accDir, "acc.html"), "--strict", "--no-phone", "--out", join(accDir, "out"), "--no-sandbox"]).status).toBe(0);

      // Non-preset Page 1 cover before Page 2 .se-mode-memo + ancestor display:none .se-decision + inline-only shrunk span inside .se-body.
      writeFileSync(join(dir, "memo-nonpreset-cover.html"),
        '<!doctype html><html><head><link rel="stylesheet" href="' + swissCssUrl + '"></head><body>' +
        '<section class="page" style="--se-preset:0;width:6in;height:9in;padding:36pt"><h1>Cover</h1></section>' +
        '<section class="page se-page se-mode-memo" style="padding:36pt"><div style="display:none"><div class="se-decision"><p>Hidden decision with more than ten words to test ancestor visibility.</p></div></div>' +
        '<div class="se-body"><span style="font-size:8pt;line-height:16pt">Inline-only shrunk prose inside se-body div.</span></div></section></body></html>'
      );
      const rNonPresetCover = node("render.mjs", [join(dir, "memo-nonpreset-cover.html"), "--out", join(dir, "o-npc"), "--no-phone", "--no-sandbox"]);
      expect(rNonPresetCover.status).toBe(1);
      const npcIssues = JSON.parse(readFileSync(join(dir, "o-npc", "memo-nonpreset-cover-report.json"), "utf8")).issues;
      expect(npcIssues.some(i => i.check === "preset-mode-memo")).toBe(true);
      expect(npcIssues.some(i => i.check === "preset-shrink")).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 180000);

  test.skipIf(!chrome)("Narrow fix regressions: visibility override, mixed inline+block textEls, phone pruning safety, and CSS escape/image-set/srcset sanitization", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-narrow-reg-"));
    try {
      const fontsCssUrl = pathToFileURL(join(scripts, "..", "assets", "fonts.css")).href;

      // 1. visibility:visible descendant inside visibility:hidden ancestor is caught on both plain and preset pages.
      writeFileSync(join(dir, "vis-plain.html"),
        '<!doctype html><html><head><link rel="stylesheet" href="' + fontsCssUrl + '"><style>@page{size:6in 9in;margin:0}body{margin:0}.page{width:6in;height:9in;padding:36pt;box-sizing:border-box;font-family:"Inter Text",sans-serif}</style></head><body>' +
        '<section class="page"><div style="visibility:hidden"><p style="visibility:visible;font-size:4pt;line-height:12pt">Tiny visible override</p></div></section></body></html>'
      );
      const rVisPlain = node("render.mjs", [join(dir, "vis-plain.html"), "--out", join(dir, "o-vp"), "--no-sandbox"]);
      expect(rVisPlain.status).toBe(1);
      expect(JSON.parse(readFileSync(join(dir, "o-vp", "vis-plain-report.json"), "utf8")).issues.some(i => i.check === "min-size")).toBe(true);

      writeFileSync(join(dir, "vis-preset.html"),
        '<!doctype html><html><head><link rel="stylesheet" href="' + swissCssUrl + '"><style>@media print{body{visibility:hidden}.page{visibility:visible}}</style></head><body>' +
        '<section class="page se-page" style="padding:36pt"><div class="se-body"><p style="font-size:4pt;line-height:12pt">Print override shrunk prose</p></div></section></body></html>'
      );
      const rVisPreset = node("render.mjs", [join(dir, "vis-preset.html"), "--out", join(dir, "o-vpr"), "--no-phone", "--no-sandbox"]);
      expect(rVisPreset.status).toBe(1);
      const vprIssues = JSON.parse(readFileSync(join(dir, "o-vpr", "vis-preset-report.json"), "utf8")).issues;
      expect(vprIssues.some(i => i.check === "min-size")).toBe(true);
      expect(vprIssues.some(i => i.check === "preset-shrink")).toBe(true);
      expect(vprIssues.some(i => i.check === "preset-phone-size")).toBe(true);

      // 2. Mixed inline+block containers: shrunk span beside block, shrunk inline-block beside p, and shrunk direct text beside h2 are all caught.
      writeFileSync(join(dir, "mixed-span.html"),
        '<!doctype html><html><head><link rel="stylesheet" href="' + swissCssUrl + '"></head><body>' +
        '<section class="page se-page" style="padding:36pt"><div class="se-body"><span style="font-size:6pt;line-height:16pt">Shrunk inline span</span><div><p>Regular sibling paragraph.</p></div></div></section></body></html>'
      );
      const rMixSpan = node("render.mjs", [join(dir, "mixed-span.html"), "--out", join(dir, "o-ms"), "--no-phone", "--no-sandbox"]);
      expect(rMixSpan.status).toBe(1);
      const msIssues = JSON.parse(readFileSync(join(dir, "o-ms", "mixed-span-report.json"), "utf8")).issues;
      expect(msIssues.some(i => i.check === "min-size")).toBe(true);
      expect(msIssues.some(i => i.check === "preset-shrink")).toBe(true);

      writeFileSync(join(dir, "mixed-ib.html"),
        '<!doctype html><html><head><link rel="stylesheet" href="' + swissCssUrl + '"></head><body>' +
        '<section class="page se-page" style="padding:36pt"><div class="se-body"><div style="display:inline-block;font-size:6pt;line-height:16pt">Shrunk inline-block</div><p>Regular sibling paragraph.</p></div></section></body></html>'
      );
      const rMixIb = node("render.mjs", [join(dir, "mixed-ib.html"), "--out", join(dir, "o-mib"), "--no-phone", "--no-sandbox"]);
      expect(rMixIb.status).toBe(1);
      expect(JSON.parse(readFileSync(join(dir, "o-mib", "mixed-ib-report.json"), "utf8")).issues.some(i => i.check === "preset-shrink")).toBe(true);

      writeFileSync(join(dir, "mixed-direct.html"),
        '<!doctype html><html><head><link rel="stylesheet" href="' + swissCssUrl + '"></head><body>' +
        '<section class="page se-page" style="padding:36pt"><div class="se-body" style="font-size:5pt;line-height:16pt">Shrunk direct text<h2>Heading</h2></div></section></body></html>'
      );
      const rMixDir = node("render.mjs", [join(dir, "mixed-direct.html"), "--out", join(dir, "o-mdir"), "--no-phone", "--no-sandbox"]);
      expect(rMixDir.status).toBe(1);
      const mdirIssues = JSON.parse(readFileSync(join(dir, "o-mdir", "mixed-direct-report.json"), "utf8")).issues;
      expect(mdirIssues.some(i => i.check === "min-size")).toBe(true);
      expect(mdirIssues.some(i => i.check === "preset-shrink")).toBe(true);

      // 2b. Promoted inline-block and data-fit children inside p, .se-list, and .ta remain guarded by preset-shrink.
      writeFileSync(join(dir, "promoted-closest.html"),
        '<!doctype html><html><head><link rel="stylesheet" href="' + swissCssUrl + '"></head><body>' +
        '<section class="page se-page" style="padding:36pt"><div class="ta">' +
        '<ul class="se-list"><li><span style="display:inline-block;font-size:9pt;line-height:16pt">Shrunk inline-block list item</span></li></ul>' +
        '<p data-fit><span style="display:inline-block">Fitted inline-block prose</span></p>' +
        '<div><div style="font-size:9pt;line-height:16pt">Nested shrunk prose inside type area</div></div>' +
        '</div></section></body></html>'
      );
      const rProm = node("render.mjs", [join(dir, "promoted-closest.html"), "--out", join(dir, "o-prom"), "--no-phone", "--no-sandbox"]);
      expect(rProm.status).toBe(1);
      const promIssues = JSON.parse(readFileSync(join(dir, "o-prom", "promoted-closest-report.json"), "utf8")).issues.filter(i => i.check === "preset-shrink");
      expect(promIssues.length).toBeGreaterThanOrEqual(3);

      // 3. Phone pruning rejects traversal & non-string manifest entries and preserves sibling -phone-v2 outputs while pruning stale owned phone pages (PATH-stubbed pdftoppm so Poppler-less CI runners pass).
      if (process.platform !== "win32") {
        const pruneDir = join(dir, "prune-case");
        const pruneOut = join(pruneDir, "out");
        const stubBin = join(dir, "prune-bin");
        mkdirSync(pruneOut, { recursive: true });
        mkdirSync(stubBin, { recursive: true });
        const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZcAAAAASUVORK5CYII=";
        writeFileSync(join(stubBin, "pdftoppm"), [
          "#!/bin/sh",
          'if [ "$1" = "-v" ]; then echo "pdftoppm stub 1.0" >&2; exit 0; fi',
          'prefix=""',
          'for a in "$@"; do prefix="$a"; done',
          '"' + process.execPath + '" -e \'const fs=require("fs"); fs.writeFileSync(process.argv[1], Buffer.from("' + pngB64 + '","base64"));\' "$prefix-01.png"',
        ].join("\n") + "\n", { mode: 0o755 });
        writeFileSync(join(pruneDir, "victim.png"), "VICTIM");
        writeFileSync(join(pruneOut, "page-phone-v2-p1.png"), "SIBLING");
        writeFileSync(join(pruneOut, "page-phone-p2.png"), "STALE");
        writeFileSync(join(pruneOut, ".page-layout-outputs.json"), JSON.stringify({
          generator: "page-layout render.mjs",
          files: [123, null, "page-phone-/../victim.png", "page-phone-v2-p1.png", "page-phone-p2.png"],
        }));
        expect(node("grid.mjs", ["--preset", "swiss-editorial", "--init", "memo", "--out", pruneDir, "--no-sandbox"]).status).toBe(0);
        const rPrune = node("render.mjs", [join(pruneDir, "page.html"), "--strict", "--out", pruneOut, "--no-sandbox"], { PATH: stubBin + ":" + process.env.PATH });
        expect(rPrune.status).toBe(0);
        expect(readFileSync(join(pruneDir, "victim.png"), "utf8")).toBe("VICTIM");
        expect(readFileSync(join(pruneOut, "page-phone-v2-p1.png"), "utf8")).toBe("SIBLING");
        expect(existsSync(join(pruneOut, "page-phone-p2.png"))).toBe(false);
        expect(existsSync(join(pruneOut, "page-phone-p1.png"))).toBe(true);
      }

      // 4. inlineIncludes strips srcset unconditionally and fail-closed drops unsafe CSS while preserving benign styles and emitting a warning.
      writeFileSync(join(dir, "css-bypass.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40" viewBox="0 0 120 40">' +
        '<style>@\\69 mport url("https://example.invalid/x.css");</style>' +
        '<style>/* url( */ .c1{background-image:url("data:image/svg+xml,<svg/>")}</style>' +
        '<style>.c2{--x:"url(";background-image:url("data:image/svg+xml,<svg/>")}</style>' +
        '<style>.c3{background-image:url("data:image/svg+xml;base64,PHN2Zy8+"</style>' +
        '<style>.b{background:image-set(url("https://example.invalid/y.png") 1x)}</style>' +
        '<style>.ok{fill:#222}</style>' +
        '<foreignObject x="0" y="0" width="120" height="40"><div xmlns="http://www.w3.org/1999/xhtml"><span style="/* url( */ background-image:url(\'data:image/svg+xml,<svg/>\')">x</span><img alt="" width="1" height="1" style="width:0.5px;height:0.5px" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" srcset="data:image/png; 1x, data:image/svg+xml,<svg/> 2x"></div></foreignObject>' +
        '<text class="ok" x="4" y="24" font-family="Inter Text" font-size="11">Sanitized ok</text></svg>'
      );
      writeFileSync(join(dir, "css-bypass.html"),
        '<!doctype html><html><head><link rel="stylesheet" href="' + fontsCssUrl + '"><style>@page{size:6in 9in;margin:0}body{margin:0}.page{width:6in;height:9in;padding:36pt;box-sizing:border-box;font-family:"Inter Text",sans-serif;font-size:12pt;line-height:16pt}</style></head><body>' +
        '<section class="page"><p>Sanitizer check.</p><div data-include="css-bypass.svg"></div></section></body></html>'
      );
      const rCss = node("render.mjs", [join(dir, "css-bypass.html"), "--out", join(dir, "o-css"), "--no-sandbox"]);
      expect(rCss.status).toBe(0);
      const cssSt = readFileSync(join(dir, "css-bypass.standalone.html"), "utf8");
      expect(cssSt).toContain(".ok{fill:#222}");
      expect(cssSt).not.toContain("example.invalid");
      expect(cssSt).not.toContain("image-set");
      expect(cssSt).not.toContain("image/svg+xml");
      expect(cssSt).not.toContain("srcset");
      const cssRep = JSON.parse(readFileSync(join(dir, "o-css", "css-bypass-report.json"), "utf8"));
      expect(cssRep.issues.some(i => i.sev === "warn" && i.check === "include-css-stripped" && i.where === "css-bypass.svg")).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 180000);

  test("sanitizeSvgCss preserves safe SVG CSS constructs and fail-closed rejects bypass payloads", () => {
    // Safe SVG CSS: same-document fragment URLs, child combinators (>), stripped comments, and @keyframes (in <style>).
    const safeStyle = [
      "/* Exported graphic stylesheet (C:\\exports\\chart.ai) */",
      ":root { --chart-data: #b12b16; --metadata: #181917; }",
      ".data:first-child { fill: var(--chart-data); }",
      "#data:hover { stroke: var(--metadata); }",
      ".bar { fill: url(#grad-1); stroke: url(\"#stroke_2\"); clip-path: url('#clip.3'); mask: url( #SVGID_4_ ); }",
      "g > text { font-family: \"Inter Text\", sans-serif; font-size: 10px; fill: #181917; }",
      "@keyframes fadeIn { from { opacity: 0.8; } to { opacity: 1; } }",
      "@-webkit-keyframes pulse { 0% { fill: url(#grad-1); } 100% { fill: #000; } }",
    ].join("\n");
    const safeStyleRes = sanitizeSvgCss(safeStyle, { allowKeyframes: true });
    expect(safeStyleRes.dropped).toBe(false);
    expect(safeStyleRes.css).not.toContain("/*");
    expect(safeStyleRes.css).toContain("--chart-data: #b12b16");
    expect(safeStyleRes.css).toContain(".data:first-child");
    expect(safeStyleRes.css).toContain("#data:hover");
    expect(safeStyleRes.css).toContain("url(#grad-1)");
    expect(safeStyleRes.css).toContain('url("#stroke_2")');
    expect(safeStyleRes.css).toContain("url('#clip.3')");
    expect(safeStyleRes.css).toContain("g > text");
    expect(safeStyleRes.css).toContain("@keyframes fadeIn");
    expect(safeStyleRes.css).toContain("@-webkit-keyframes pulse");

    const safeAttrRes = sanitizeSvgCss("/* inline */ fill: url('#grad-1'); stroke: #181917;", { allowKeyframes: false });
    expect(safeAttrRes.dropped).toBe(false);
    expect(safeAttrRes.css).toContain("url('#grad-1')");

    // Comment-only or whitespace-only input clears quietly without a stripped-CSS warning.
    expect(sanitizeSvgCss("/* benign header only */", { allowKeyframes: true })).toEqual({ css: "", dropped: false });
    expect(sanitizeSvgCss("   ", { allowKeyframes: false })).toEqual({ css: "", dropped: false });

    // Adversarial and external CSS payloads fail closed with dropped: true.
    const unsafePayloads = [
      "fill: url(https://example.invalid/x.svg#grad)",
      'background: url("http://example.invalid/a.png")',
      "background: url(//example.invalid/a.png)",
      "background: url(/etc/passwd)",
      "fill: url(other.svg#grad)",
      "fill: url(#grad/../../x)",
      "fill: url(#grad\\29)",
      "fill: url(\"#grad')",
      'fill: url("#grad" cross-origin(use-credentials))',
      "fill: url(#)",
      "fill: url (#grad)",
      'background: url("data:image/svg+xml;base64,PHN2Zy8+"',
      'background: url("data:image/svg+xml,<svg/>")',
      "background: url(javascript:alert(1))",
      "background: url(vbscript:msgbox(1))",
      "background: javascript:alert(1)",
      "background: data:text/html,x",
      'background: image-set(url("https://example.invalid/y.png") 1x)',
      'background: image-set("https://example.invalid/y.png" 1x)',
      'background: image("https://example.invalid/y.png")',
      'background: src("https://example.invalid/y.png")',
      "width: expression(alert(1))",
      "behavior: url(#default#VML)",
      "-moz-binding: url(#xbl)",
      '@import "https://example.invalid/x.css";',
      '@import url("https://example.invalid/x.css");',
      '@font-face { font-family: X; src: url("https://example.invalid/x.woff2"); }',
      '@namespace svg "http://www.w3.org/2000/svg";',
      "@keyframes evil { from { background: url(https://example.invalid/x.png); } }",
      '@keyframes evil { @import "https://example.invalid/x.css"; }',
      '@\\69 mport url("https://example.invalid/x.css");',
      "\\75rl(https://example.invalid/x.png)",
      "\\75rl(#grad)",
      ".drop{fill:#fff}</style><script>window.__pwn=1</script>",
      "/* </style><script>window.__pwn=1</script> */ .a{fill:red}",
      ".a{fill:red}<script>window.__pwn=1</script>",
      "/* unclosed comment .a{fill:red}",
      "stray */ .a{fill:red}",
      "/* a /* b */ c */",
      '/* url( */ .c1{background-image:url("data:image/svg+xml,<svg/>")}',
      ".a{fill:red\x00}",
    ];
    for (const payload of unsafePayloads) {
      expect({ payload, res: sanitizeSvgCss(payload, { allowKeyframes: true }) }).toEqual({ payload, res: { css: "", dropped: true } });
    }
    // @keyframes is rejected in inline style attributes.
    expect(sanitizeSvgCss("@keyframes fade { from { opacity: 0; } to { opacity: 1; } }", { allowKeyframes: false })).toEqual({ css: "", dropped: true });

    // Comment-quote splice and unclosed quotes fail closed with dropped: true so warnings are never suppressed.
    expect(sanitizeSvgCss('.a{content:"/*";}.b{background:url(https://example.invalid/x.png);}/* */', { allowKeyframes: true })).toEqual({ css: "", dropped: true });
    expect(sanitizeSvgCss('.a{content:"unterminated', { allowKeyframes: true })).toEqual({ css: "", dropped: true });
  });

  test("chart.mjs keeps equal bar scales across formatted digit-length boundaries when max is shared", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-bar-scale-"));
    try {
      const firstBarWidth = (svg) => Number(svg.match(/<rect[^>]*width="([\d.]+)"/)[1]);
      const base = { type: "bar", width: 360, height: 120, labelWidth: 112, size: 9, max: 100000 };
      const specA = join(dir, "panel-a.json");
      const specB = join(dir, "panel-b.json");
      writeFileSync(specA, JSON.stringify({ ...base, data: [{ label: "Alpha", value: 50000 }, { label: "Beta", value: 10000 }] }));
      writeFileSync(specB, JSON.stringify({ ...base, data: [{ label: "Alpha", value: 50000 }, { label: "Beta", value: 100000 }] }));
      const svgA = execFileSync(process.execPath, [join(scripts, "chart.mjs"), specA], { encoding: "utf8" });
      const svgB = execFileSync(process.execPath, [join(scripts, "chart.mjs"), specB], { encoding: "utf8" });
      expect(firstBarWidth(svgA)).toBe(101);
      expect(firstBarWidth(svgB)).toBe(101);
      expect(firstBarWidth(svgA)).toBe(firstBarWidth(svgB));

      // Also verify formatted decimal + unit boundary above the 34*SZ/7.5 floor ('99.50%' len 6 -> pad 55 vs '100.00%' len 7 -> pad 59).
      const pctBase = { type: "bar", width: 360, height: 120, labelWidth: 112, size: 12, max: 100, decimals: 2, unit: "%" };
      const specC = join(dir, "panel-c.json");
      const specD = join(dir, "panel-d.json");
      writeFileSync(specC, JSON.stringify({ ...pctBase, data: [{ label: "Alpha", value: 50 }, { label: "Beta", value: 99.5 }] }));
      writeFileSync(specD, JSON.stringify({ ...pctBase, data: [{ label: "Alpha", value: 50 }, { label: "Beta", value: 100 }] }));
      const svgC = execFileSync(process.execPath, [join(scripts, "chart.mjs"), specC], { encoding: "utf8" });
      const svgD = execFileSync(process.execPath, [join(scripts, "chart.mjs"), specD], { encoding: "utf8" });
      expect(firstBarWidth(svgC)).toBe(94.5);
      expect(firstBarWidth(svgD)).toBe(94.5);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test.skipIf(!chrome)("Exported SVG CSS compatibility, strip diagnostics, and hidden .se-decision child guard", () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-svg-memo-reg-"));
    try {
      const fontsCssUrl = pathToFileURL(join(scripts, "..", "assets", "fonts.css")).href;

      // 1. Non-preset exported SVG using url(#grad), g > text child combinators, CSS comments, and @keyframes passes render --strict cleanly with styles intact.
      writeFileSync(join(dir, "exported.svg"), [
        '<svg xmlns="http://www.w3.org/2000/svg" width="220" height="60" viewBox="0 0 220 60">',
        '  <defs><linearGradient id="grad-bar" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#181917"/><stop offset="100%" stop-color="#b12b16"/></linearGradient></defs>',
        '  <style>',
        '    /* Generated by vector exporter */',
        '    .bar-a { fill: url(#grad-bar); }',
        '    .bar-b { fill: url("#grad-bar"); }',
        '    g > text { font-family: "Inter Text", sans-serif; font-size: 11px; fill: #181917; }',
        '    @keyframes pulse { from { opacity: 0.9; } to { opacity: 1; } }',
        '  </style>',
        '  <rect class="bar-a" x="4" y="4" width="80" height="12"/>',
        '  <rect class="bar-b" x="92" y="4" width="60" height="12"/>',
        '  <rect style="/* inline */ fill: url(\'#grad-bar\'); stroke: #181917;" x="160" y="4" width="40" height="12"/>',
        '  <g><text x="4" y="44">Exported SVG preserved</text></g>',
        '</svg>',
      ].join("\n"));
      writeFileSync(join(dir, "exported.html"),
        '<!doctype html><html><head><link rel="stylesheet" href="' + fontsCssUrl + '"><style>@page{size:6in 9in;margin:0}body{margin:0}.page{width:6in;height:9in;padding:36pt;box-sizing:border-box;font-family:"Inter Text",sans-serif;font-size:12pt;line-height:16pt}</style></head><body>' +
        '<section class="page"><p>Non-preset SVG check.</p><div data-include="exported.svg"></div></section></body></html>'
      );
      const rExp = node("render.mjs", [join(dir, "exported.html"), "--strict", "--out", join(dir, "o-exp"), "--no-sandbox"]);
      expect(rExp.status).toBe(0);
      const expRep = JSON.parse(readFileSync(join(dir, "o-exp", "exported-report.json"), "utf8"));
      expect(expRep.issues).toEqual([]);
      const expSt = readFileSync(join(dir, "exported.standalone.html"), "utf8");
      expect(expSt).toContain("url(#grad-bar)");
      expect(expSt).toContain('url("#grad-bar")');
      expect(expSt).toContain("url('#grad-bar')");
      expect(expSt).toMatch(/g\s*(?:>|&gt;)\s*text/);
      expect(expSt).toContain("@keyframes pulse");
      expect(expSt).not.toContain("Generated by vector exporter");
      // Re-rendering the generated standalone HTML preserves the SVG <style> g > text font rule with 0 issues.
      const rExpRt = node("render.mjs", [join(dir, "exported.standalone.html"), "--strict", "--out", join(dir, "o-exp-rt"), "--no-sandbox"]);
      expect(rExpRt.status).toBe(0);

      // 2. Adversarial SVG CSS emits a non-fatal warning in render.mjs report and on stderr in copycheck.mjs while keeping safe styles.
      writeFileSync(join(dir, "adv.svg"), [
        '<svg xmlns="http://www.w3.org/2000/svg" width="220" height="50" viewBox="0 0 220 50">',
        '  <defs><linearGradient id="g1"><stop offset="0%" stop-color="#181917"/></linearGradient></defs>',
        '  <style>.keep { fill: url(#g1); }</style>',
        '  <style>@import url("https://example.invalid/a.css");</style>',
        '  <style>.mxss { fill: #fff; }&lt;/style&gt;&lt;script&gt;window.__adv=1&lt;/script&gt;</style>',
        '  <style>.esc { background: \\75rl(https://example.invalid/b.png); }</style>',
        '  <rect class="keep" x="4" y="4" width="40" height="10"/>',
        '  <text style="background: url(https://example.invalid/c.png)" x="4" y="36" font-family="Inter Text" font-size="11">Adversarial copy ok</text>',
        '</svg>',
      ].join("\n"));
      writeFileSync(join(dir, "adv.html"),
        '<!doctype html><html><head><link rel="stylesheet" href="' + fontsCssUrl + '"><style>@page{size:6in 9in;margin:0}body{margin:0}.page{width:6in;height:9in;padding:36pt;box-sizing:border-box;font-family:"Inter Text",sans-serif;font-size:12pt;line-height:16pt}</style></head><body>' +
        '<section class="page"><p>Adversarial SVG check.</p><div data-include="adv.svg"></div></section></body></html>'
      );
      const rAdv = node("render.mjs", [join(dir, "adv.html"), "--out", join(dir, "o-adv"), "--no-sandbox"]);
      expect(rAdv.status).toBe(0);
      const advRep = JSON.parse(readFileSync(join(dir, "o-adv", "adv-report.json"), "utf8"));
      const stripWarn = advRep.issues.find(i => i.sev === "warn" && i.check === "include-css-stripped" && i.where === "adv.svg");
      expect(stripWarn).toBeDefined();
      expect(stripWarn.msg).toContain("3 <style> blocks");
      expect(stripWarn.msg).toContain("1 style attribute");
      const advSt = readFileSync(join(dir, "adv.standalone.html"), "utf8");
      expect(advSt).toContain(".keep { fill: url(#g1); }");
      expect(advSt).not.toContain("example.invalid");
      expect(advSt).not.toContain("__adv");
      writeFileSync(join(dir, "adv-copy.txt"), "Adversarial SVG check.\nAdversarial copy ok\n");
      const rAdvCopy = node("copycheck.mjs", [join(dir, "adv.html"), join(dir, "adv-copy.txt"), "--no-sandbox"]);
      expect(rAdvCopy.status).toBe(0);
      expect(rAdvCopy.stderr).toContain('warn  inlineIncludes: stripped unsafe CSS from data-include "adv.svg"');
      expect(rAdvCopy.stdout).not.toContain("stripped unsafe CSS");

      // 3. Memo .se-decision counts only rendered visible descendant text (display:none and visibility:hidden 15-word children fail render --strict with preset-mode-memo).
      const memoDir = join(dir, "memo-hidden-child");
      mkdirSync(memoDir);
      expect(node("grid.mjs", ["--preset", "swiss-editorial", "--out", memoDir, "--no-sandbox"]).status).toBe(0);
      for (const [label, hiddenStyle] of [["display-none", "display:none"], ["visibility-hidden", "visibility:hidden"]]) {
        const htmlPath = join(memoDir, "memo-" + label + ".html");
        const outPath = join(memoDir, "out-" + label);
        writeFileSync(htmlPath,
          '<!doctype html><html><head><link rel="stylesheet" href="' + swissCssUrl + '"><link rel="stylesheet" href="grid.css"></head><body>' +
          '<section class="page se-page se-mode-memo" data-grid="grid.json"><div class="ta">' +
          '<p class="se-kicker se-top-snap c1 w6 l1 n1">Memo guard</p>' +
          '<div class="se-decision c1 w6 l3 n4">' +
          '<p class="se-decision-label">Decision</p>' +
          '<p style="' + hiddenStyle + '">This hidden fifteen word decision statement must never satisfy the ten word memo threshold check.</p>' +
          '</div>' +
          '</div></section></body></html>'
        );
        const rMemo = node("render.mjs", [htmlPath, "--strict", "--no-phone", "--out", outPath, "--no-sandbox"]);
        expect(rMemo.status).toBe(1);
        const memoRep = JSON.parse(readFileSync(join(outPath, "memo-" + label + "-report.json"), "utf8"));
        const memoIssue = memoRep.issues.find(i => i.check === "preset-mode-memo");
        expect(memoIssue).toBeDefined();
        expect(memoIssue.msg).toContain("1 words (minimum 10 words)");
      }
      // Inline tags with trailing punctuation and span-split words must not overcount words in .se-decision.
      const inlineHtml = join(memoDir, "memo-inline-6w.html");
      const inlineOut = join(memoDir, "out-inline-6w");
      writeFileSync(inlineHtml,
        '<!doctype html><html><head><link rel="stylesheet" href="' + swissCssUrl + '"><link rel="stylesheet" href="grid.css"></head><body>' +
        '<section class="page se-page se-mode-memo" data-grid="grid.json"><div class="ta">' +
        '<p class="se-kicker se-top-snap c1 w6 l1 n1">Memo guard</p>' +
        '<div class="se-decision c1 w6 l3 n4"><p class="se-noindent"><strong class="se-accent">Decision</strong>: Freeze <em>api</em>, <em>web</em>, and <em>db</em>.</p></div>' +
        '</div></section></body></html>'
      );
      const rInline = node("render.mjs", [inlineHtml, "--strict", "--no-phone", "--out", inlineOut, "--no-sandbox"]);
      expect(rInline.status).toBe(1);
      const inlineIssue = JSON.parse(readFileSync(join(inlineOut, "memo-inline-6w-report.json"), "utf8")).issues.find(i => i.check === "preset-mode-memo");
      expect(inlineIssue).toBeDefined();
      expect(inlineIssue.msg).toContain("6 words (minimum 10 words)");

      // Positive control: visible >=10-word decision alongside a hidden child passes render --strict.
      const okMemoHtml = join(memoDir, "memo-visible-ok.html");
      const okMemoOut = join(memoDir, "out-visible-ok");
      writeFileSync(okMemoHtml,
        '<!doctype html><html><head><link rel="stylesheet" href="' + swissCssUrl + '"><link rel="stylesheet" href="grid.css"></head><body>' +
        '<section class="page se-page se-mode-memo" data-grid="grid.json"><div class="ta">' +
        '<p class="se-kicker se-top-snap c1 w6 l1 n1">Memo guard</p>' +
        '<div class="se-decision c1 w6 l3 n5">' +
        '<p class="se-noindent"><strong class="se-accent">Decision:</strong> Keep the maintenance window on Sunday morning across every cluster starting next week.</p>' +
        '<p style="display:none">Supplementary hidden note that does not break valid visible memos.</p>' +
        '</div>' +
        '</div></section></body></html>'
      );
      expect(node("render.mjs", [okMemoHtml, "--strict", "--no-phone", "--out", okMemoOut, "--no-sandbox"]).status).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 180000);
});
