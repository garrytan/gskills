import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { copyLib } from "../../../lib/install/shared.mjs";
import { scanSkillDir } from "../../../lib/skill-threat-rules.mjs";
import { EXIT_CODES, SkillError } from "../../../lib/skill-cli.mjs";
import { auditSeo, lintHtmlSeo, lintRobotsTxt, lintSitemapXml, sanitizeUrlForReport } from "../../../skills/technical-seo-audit/scripts/seo-audit.mjs";

const REPO = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(REPO, "skills/technical-seo-audit/scripts/seo-audit.mjs");
const HELLO_HTML = join(REPO, "skills/technical-seo-audit/examples/hello-site.html");
const HELLO_ROBOTS = join(REPO, "skills/technical-seo-audit/examples/hello-robots.txt");
const HELLO_SITEMAP = join(REPO, "skills/technical-seo-audit/examples/hello-sitemap.xml");
const SKILL_DIR = join(REPO, "skills/technical-seo-audit");

const publicLookup = async () => [{ address: "203.0.113.20", family: 4 }];

function runCliProc(args, opts = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
}

describe("technical-seo-audit", () => {
  test("never calls raw global fetch in source code", () => {
    const src = readFileSync(SCRIPT, "utf8");
    const stripped = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "")
      .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
    expect(/(?<![\w.])fetch\s*\(/.test(stripped)).toBe(false);
    expect(src).toContain("../../../lib/fetch-page.mjs");
  });

  test("offline example HTML + robots.txt + sitemap.xml exits 0 cleanly", () => {
    const res = runCliProc([
      HELLO_HTML,
      "--base-url", "https://example.com/docs/getting-started",
      "--robots", HELLO_ROBOTS,
      "--sitemap", HELLO_SITEMAP,
      "--json",
    ]);
    expect(res.status).toBe(EXIT_CODES.OK);
    expect(res.stderr).toBe("");
    const data = JSON.parse(res.stdout);
    expect(data.ok).toBe(true);
    expect(data.findings).toEqual([]);
    expect(data.page.jsonld_types).toEqual(["Article"]);
    expect(data.robots.blocks_all).toBe(false);
    expect(data.sitemap.url_count).toBe(2);
  });

  test("--selftest --json exits 0", () => {
    const res = runCliProc(["--selftest", "--json"]);
    expect(res.status).toBe(EXIT_CODES.OK);
    const data = JSON.parse(res.stdout);
    expect(data.ok).toBe(true);
    expect(data.failed).toBe(0);
  });

  test("live URL mode fetches strictly through lib/fetch-page.mjs with SSRF refusal and crawl files", async () => {
    // 1. SSRF checks (loopback, RFC1918, cloud metadata)
    for (const addr of [
      "http://" + [127, 0, 0, 1].join(".") + "/secret",
      "http://" + [10, 0, 0, 8].join(".") + "/internal",
      "http://" + [169, 254, 169, 254].join(".") + "/latest/meta-data/",
    ]) {
      await expect(auditSeo({ url: addr })).rejects.toMatchObject({
        code: "GSKILLS_SEO_SSRF_BLOCKED",
        exitCode: EXIT_CODES.USAGE,
      });
    }

    // 2. Successful live fetch + crawl files using in-process mock fetchImpl
    const calls = [];
    const html = readFileSync(HELLO_HTML, "utf8");
    const robots = readFileSync(HELLO_ROBOTS, "utf8");
    const sitemap = readFileSync(HELLO_SITEMAP, "utf8");
    const fetchImpl = async (u, init) => {
      calls.push({ url: u, accept: init.headers.accept });
      if (u.endsWith("/robots.txt")) return new Response(robots, { status: 200, headers: { "content-type": "text/plain" } });
      if (u.endsWith("/sitemap.xml")) return new Response(sitemap, { status: 200, headers: { "content-type": "application/xml" } });
      return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    };

    const report = await auditSeo({
      url: "https://example.com/docs/getting-started",
      checkCrawlFiles: true,
      allowCrossSite: true,
      maxBytes: 1024 * 1024,
      accept: "text/html",
      lookup: publicLookup,
      fetchImpl,
    });
    expect(report.mode).toBe("live_url");
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
    expect(calls).toHaveLength(3);
    expect(calls[0].accept).toBe("text/html");

    // 2b. Cross-site redirect refused unless allowCrossSite: true, and HTTPS->HTTP downgrade always refused
    const redirectImpl = async (u) => {
      if (u === "https://example.com/move") return new Response("", { status: 301, headers: { location: "https://other.example.org/landing" } });
      if (u === "https://example.com/downgrade") return new Response("", { status: 301, headers: { location: "http://other.example.org/insecure" } });
      return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    };
    await expect(
      auditSeo({ url: "https://example.com/move", allowCrossSite: false, lookup: publicLookup, fetchImpl: redirectImpl }),
    ).rejects.toMatchObject({ code: "GSKILLS_SEO_FETCH_FAILED", exitCode: EXIT_CODES.RUNTIME });
    const crossOk = await auditSeo({ url: "https://example.com/move", allowCrossSite: true, lookup: publicLookup, fetchImpl: redirectImpl });
    expect(crossOk.fetch.final_url).toBe("https://other.example.org/landing");
    await expect(
      auditSeo({ url: "https://example.com/downgrade", allowCrossSite: true, lookup: publicLookup, fetchImpl: redirectImpl }),
    ).rejects.toMatchObject({ code: "GSKILLS_SEO_FETCH_FAILED", exitCode: EXIT_CODES.RUNTIME });

    // 3. Blocked fetch (403 / bot-check) returns exit 4 GSKILLS_SEO_FETCH_BLOCKED
    await expect(
      auditSeo({
        url: "https://example.com/gated",
        lookup: publicLookup,
        fetchImpl: async () => new Response("Access denied", { status: 403, headers: { "content-type": "text/html" } }),
      }),
    ).rejects.toMatchObject({
      code: "GSKILLS_SEO_FETCH_BLOCKED",
      exitCode: EXIT_CODES.UNAVAILABLE,
    });
  });

  test("catches canonical conflicts, hreflang errors, JSON-LD @graph errors, internal nofollow, and sitemap/robots violations", async () => {
    const badHtml = `<!doctype html>
<html>
<head>
  <title>Short</title>
  <title>Dup</title>
  <meta name="robots" content="noindex, follow">
  <link rel="canonical" href="http://example.com/other">
  <link rel="canonical" href="https://example.com/dup">
  <link rel="alternate" hreflang="en-US" href="https://example.com/en">
  <link rel="alternate" hreflang="en-US" href="https://example.com/en-2">
  <link rel="alternate" hreflang="bad_locale" href="/relative">
  <script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Product","name":"Widget"},{"name":"NoType"}]}</script>
</head>
<body>
  <h1>First</h1><h1>Second</h1><h4>Skipped heading</h4>
  <img src="/a.png">
  <a href="/docs/internal" rel="nofollow">Internal</a>
  <a href="#">Empty</a>
</body>
</html>`;
    const r = lintHtmlSeo(badHtml, { pageUrl: "https://example.com/page" });
    const ids = new Set(r.findings.map((f) => f.rule_id));
    for (const want of [
      "seo/duplicate-title-tag",
      "seo/title-length",
      "seo/missing-meta-description",
      "seo/missing-viewport",
      "seo/missing-html-lang",
      "seo/noindex-detected",
      "seo/multiple-canonicals",
      "seo/canonical-http-downgrade",
      "seo/canonical-noindex-conflict",
      "seo/hreflang-duplicate-locale",
      "seo/invalid-hreflang-code",
      "seo/hreflang-relative-url",
      "seo/hreflang-missing-self",
      "seo/hreflang-missing-x-default",
      "seo/jsonld-missing-required-fields",
      "seo/jsonld-missing-type",
      "seo/multiple-h1",
      "seo/heading-hierarchy-skip",
      "seo/image-missing-alt",
      "seo/empty-anchor-href",
      "seo/internal-link-nofollow",
      "seo/thin-content",
    ]) {
      expect(ids.has(want)).toBe(true);
    }

    // Robots + sitemap cross-check & XXE refusal
    const robots = "Disallow: /orphan\nUser-agent: *\nDisallow: /private/\nSitemap: /relative-sitemap.xml\n";
    const rRob = lintRobotsTxt(robots, { targetPath: "/private/page" });
    expect(rRob.findings.map((f) => f.rule_id)).toContain("seo/robots-directive-before-agent");
    expect(rRob.findings.map((f) => f.rule_id)).toContain("seo/robots-invalid-sitemap-url");
    expect(rRob.findings.map((f) => f.rule_id)).toContain("seo/robots-target-blocked");

    const xxeSitemap = '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY x "y">]><urlset><url><loc>https://example.com/</loc></url></urlset>';
    const rXxe = lintSitemapXml(xxeSitemap);
    expect(rXxe.findings[0].rule_id).toBe("seo/sitemap-unsafe-xml");

    const cross = await auditSeo({
      robotsText: "User-agent: *\nDisallow: /private/\nSitemap: https://example.com/sitemap.xml\n",
      sitemapText: '<?xml version="1.0"?><urlset><url><loc>https://example.com/private/secret</loc><lastmod>not-a-date</lastmod><priority>2.5</priority></url></urlset>',
    });
    const crossIds = new Set(cross.findings.map((f) => f.rule_id));
    expect(crossIds.has("seo/sitemap-url-blocked-by-robots")).toBe(true);
    expect(crossIds.has("seo/sitemap-invalid-lastmod")).toBe(true);
    expect(crossIds.has("seo/sitemap-invalid-priority")).toBe(true);
  });

  test("relocated isolated install via copyLib + skill threat scan + <= 80 lines SKILL.md", () => {
    const dir = mkdtempSync(join(tmpdir(), "seo-reloc-"));
    try {
      copyLib(REPO, join(dir, "lib"));
      cpSync(SKILL_DIR, join(dir, "skills/technical-seo-audit"), { recursive: true });
      expect(existsSync(join(dir, "lib/install"))).toBe(false);
      const r = spawnSync(process.execPath, [join(dir, "skills/technical-seo-audit/scripts/seo-audit.mjs"), "--selftest", "--json"], {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const lines = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8").trimEnd().split("\n").length;
    expect(lines).toBeLessThanOrEqual(80);
    const scan = scanSkillDir(SKILL_DIR);
    expect(scan.exit_code).toBe(0);
    expect(scan.findings).toEqual([]);
    expect(SkillError).toBeDefined();
  });

  test("invokes CLI through a symlinked path, redacts URL credentials/secrets, and resists robots.txt wildcard ReDoS", async () => {
    const redacted = sanitizeUrlForReport("https://user:s3cr3t@example.com/page?api_key=key_999&tab=overview");
    expect(redacted).not.toContain("user:");
    expect(redacted).not.toContain("s3cr3t");
    expect(redacted).not.toContain("key_999");
    expect(redacted).toContain("tab=overview");

    await expect(auditSeo({ url: "https://user:s3cr3t@example.com/private?token=tok_123", lookup: publicLookup })).rejects.toMatchObject({
      code: "GSKILLS_SEO_UNSAFE_URL",
      exitCode: EXIT_CODES.USAGE,
    });

    const t0 = Date.now();
    const evilRobots = "User-agent: *\nDisallow: /" + "a*".repeat(40) + "b$\n";
    const rr = lintRobotsTxt(evilRobots, { targetPath: "/" + "a".repeat(200) + "c" });
    expect(rr.target_blocked).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1000);

    const dir = mkdtempSync(join(tmpdir(), "seo-sym-"));
    try {
      const sym = join(dir, "seo-cli-link.mjs");
      symlinkSync(SCRIPT, sym);
      const run = spawnSync(process.execPath, [sym, "--selftest", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout).ok).toBe(true);

      const outLink = join(dir, "out-link.json");
      symlinkSync(join(dir, "missing-dest.json"), outLink);
      const clobber = spawnSync(process.execPath, [sym, HELLO_HTML, "--out", outLink, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(clobber.status).toBe(EXIT_CODES.USAGE);
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_SEO_DEST_EXISTS");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("redacts fragment/encoded URL secrets, respects Disallow:/ + Allow:/public, and scrubs blocked targetPath", () => {
    const fragClean = sanitizeUrlForReport("https://example.com/cb#access_token=frag_tok_1&/oauth?code=auth_code_2&step=1");
    expect(fragClean).not.toContain("frag_tok_1");
    expect(fragClean).not.toContain("auth_code_2");
    expect(fragClean).toContain("step=1");

    const encClean = sanitizeUrlForReport("https://example.com/login?%74oken=pct_secret&next=/cb%3Fapi_key=mixed_secret&token=head%3Ftail_secret&ok=1");
    expect(encClean).not.toContain("pct_secret");
    expect(encClean).not.toContain("mixed_secret");
    expect(encClean).not.toContain("tail_secret");
    expect(encClean).toContain("ok=1");

    const selectiveRobots = lintRobotsTxt("User-agent: *\nDisallow: /\nAllow: /public/\nSitemap: https://example.com/sitemap.xml\n", {
      targetPath: "/private/dashboard?token=super_secret_q&page=2",
    });
    expect(selectiveRobots.blocks_all).toBe(false);
    expect(selectiveRobots.findings.some((f) => f.rule_id === "seo/robots-disallow-all")).toBe(false);
    expect(selectiveRobots.target_blocked).toBe(true);
    const blockedFinding = selectiveRobots.findings.find((f) => f.rule_id === "seo/robots-target-blocked");
    expect(blockedFinding).toBeDefined();
    expect(blockedFinding.path).not.toContain("super_secret_q");
    expect(blockedFinding.message).not.toContain("super_secret_q");
    expect(blockedFinding.path).toContain("page=2");

    const fullBlock = lintRobotsTxt("User-agent: *\nDisallow: /\n");
    expect(fullBlock.blocks_all).toBe(true);
    expect(fullBlock.findings.some((f) => f.rule_id === "seo/robots-disallow-all")).toBe(true);

    // Exact-end disallow on prefix still leaves descendant paths allowed under Allow: /public
    const exactDenyPrefix = lintRobotsTxt("User-agent: *\nDisallow: /*\nAllow: /public\nDisallow: /public$\nSitemap: https://example.com/sitemap.xml\n", {
      targetPath: "/public/page",
    });
    expect(exactDenyPrefix.blocks_all).toBe(false);
    expect(exactDenyPrefix.target_blocked).toBe(false);
    expect(exactDenyPrefix.findings.some((f) => f.rule_id === "seo/robots-disallow-all")).toBe(false);

    // Large robots.txt with thousands of Allow/Disallow pairs stays fast without quadratic blowup
    const bigLines = ["User-agent: *", "Disallow: /"];
    for (let i = 0; i < 4000; i += 1) {
      bigLines.push("Allow: /p" + i + "x");
      bigLines.push("Disallow: /p" + i + "x*");
    }
    const bigRes = lintRobotsTxt(bigLines.join("\n"), { targetPath: "/x" });
    expect(bigRes.target_blocked).toBe(true);
    expect(bigRes.blocks_all).toBe(true);
    expect(bigRes.findings.some((f) => f.rule_id === "seo/robots-disallow-all")).toBe(true);

    // Budget exhaustion fails closed and emits explicit seo/robots-analysis-truncated finding
    const truncLines = ["User-agent: *", "Disallow: /"];
    for (let i = 0; i < 400; i += 1) {
      truncLines.push("Allow: /same/p" + i);
      truncLines.push("Disallow: /same/p" + i + "*");
    }
    const truncRes = lintRobotsTxt(truncLines.join("\n"), { targetPath: "/x" });
    expect(truncRes.blocks_all).toBe(true);
    expect(truncRes.findings.some((f) => f.rule_id === "seo/robots-analysis-truncated")).toBe(true);
    expect(truncRes.findings.some((f) => f.rule_id === "seo/robots-disallow-all")).toBe(true);

    // Crawler-specific googlebot noindex is detected even when generic robots says index,follow
    const botHtml = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Example page title for SEO</title><meta name="description" content="A clean meta description that has enough characters for testing crawler noindex tags."><meta name="robots" content="index,follow"><meta name="googlebot" content="noindex"><link rel="canonical" href="https://example.com/page"></head><body><h1>Hello</h1></body></html>';
    const botReport = lintHtmlSeo(botHtml, { pageUrl: "https://example.com/page" });
    expect(botReport.noindex).toBe(true);
    const botFinding = botReport.findings.find((f) => f.rule_id === "seo/noindex-detected");
    expect(botFinding).toBeDefined();
    expect(botFinding.crawler).toBe("googlebot");
  });
});
