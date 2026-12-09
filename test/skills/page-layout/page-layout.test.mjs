import { beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { findChrome, launch, ownScratch, safeUrl, scratchDir } from "../../../skills/page-layout/scripts/cdp.mjs";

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
