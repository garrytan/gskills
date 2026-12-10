import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { copyLib } from "../../../lib/install/shared.mjs";
import { scanSkillDir } from "../../../lib/skill-threat-rules.mjs";
import { EXIT_CODES } from "../../../lib/skill-cli.mjs";
import { auditLandingPage } from "../../../skills/landing-page-cro/scripts/cro-audit.mjs";

const REPO = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(REPO, "skills/landing-page-cro/scripts/cro-audit.mjs");
const HELLO = join(REPO, "skills/landing-page-cro/examples/hello-landing.html");
const SKILL_DIR = join(REPO, "skills/landing-page-cro");

function runCliProc(args, opts = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
}

describe("landing-page-cro", () => {
  test("clean landing page example exits 0 with score 100", () => {
    const res = runCliProc([HELLO, "--json"]);
    expect(res.status).toBe(EXIT_CODES.OK);
    expect(res.stderr).toBe("");
    const data = JSON.parse(res.stdout);
    expect(data.ok).toBe(true);
    expect(data.score).toBe(100);
    expect(data.findings).toEqual([]);
    expect(data.metrics.hero_ctas.length).toBeGreaterThan(0);
    expect(data.metrics.social_proof_signals.length).toBeGreaterThan(0);
  });

  test("--selftest --json exits 0", () => {
    const res = runCliProc(["--selftest", "--json"]);
    expect(res.status).toBe(EXIT_CODES.OK);
    const data = JSON.parse(res.stdout);
    expect(data.ok).toBe(true);
    expect(data.failed).toBe(0);
  });

  test("catches zoom lockout, competing CTAs, high reading grade, wall of text, and buzzwords", () => {
    const wall = "Our enterprise platform provides comprehensive orchestration capabilities for distributed organizations seeking operational visibility across departments. ".repeat(12);
    const html = `<!doctype html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1, user-scalable=no">
  <script src="/blocking.js"></script>
</head>
<body>
  <section class="hero">
    <h1>This is an overly verbose headline with way too many unnecessary words that slows down scanning immediately</h1>
    <h1>Second competing H1</h1>
    <a class="btn" href="#a">Start trial</a>
    <a class="btn" href="#b">Book demo</a>
    <a class="btn" href="#c">Learn more</a>
    <a class="btn" href="#d">Download guide</a>
    <img src="/hero.png">
  </section>
  <section>
    <p>${wall}</p>
    <p>We leverage synergy and paradigm-shifting revolutionary world-class cutting-edge holistic best-in-class solutions seamlessly.</p>
  </section>
</body>
</html>`;
    const r = auditLandingPage(html);
    const ids = new Set(r.findings.map((f) => f.rule_id));
    expect(ids.has("cro/multiple-h1")).toBe(true);
    expect(ids.has("cro/long-headline")).toBe(true);
    expect(ids.has("cro/competing-hero-ctas")).toBe(true);
    expect(ids.has("cro/vague-cta-copy")).toBe(true);
    expect(ids.has("cro/zoom-disabled-viewport")).toBe(true);
    expect(ids.has("cro/render-blocking-head-script")).toBe(true);
    expect(ids.has("cro/hero-image-missing-alt")).toBe(true);
    expect(ids.has("cro/wall-of-text")).toBe(true);
    expect(ids.has("cro/buzzword-heavy-copy")).toBe(true);
    expect(ids.has("cro/high-reading-grade")).toBe(true);
    expect(r.score).toBeLessThan(60);
  });

  test("form friction distinguishes labeled vs unlabeled fields and early high-friction fields", () => {
    const html = `<!doctype html>
<html lang="en">
<head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Demo</title></head>
<body>
  <section class="hero">
    <h1>Ship faster builds</h1>
    <a class="btn" href="#f">Start free trial</a>
    <p>Trusted by 500+ teams. No credit card required.</p>
  </section>
  <form id="f">
    <label for="e">Email</label><input id="e" name="email" type="email">
    <label>Name <input name="name" type="text" autocomplete="name"></label>
    <input name="phone" type="tel" required>
    <input aria-label="Company" name="company" type="text" autocomplete="organization">
    <input aria-label="Role" name="role" type="text">
    <button type="submit">Request demo</button>
  </form>
</body>
</html>`;
    const r = auditLandingPage(html);
    const ids = new Set(r.findings.map((f) => f.rule_id));
    expect(ids.has("cro/high-form-friction")).toBe(true);
    expect(ids.has("cro/unlabeled-form-field")).toBe(true);
    expect(ids.has("cro/missing-autocomplete")).toBe(true);
    expect(ids.has("cro/high-friction-field-early")).toBe(true);
    expect(r.metrics.forms[0].visible_fields).toBe(5);
    expect(r.metrics.forms[0].unlabeled_fields).toBe(1);
  });

  test("supports --config, --disable, --fail-on, --out no-clobber, and stderr error JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "cro-cli-"));
    try {
      const htmlPath = join(dir, "warn.html");
      writeFileSync(
        htmlPath,
        `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Page</title></head>
<body><section class="hero"><h1>Ship clear updates</h1><a class="btn" href="#s">Start free trial</a><p>Trusted by 900+ teams. Cancel anytime.</p></section></body></html>`,
      );
      // Missing html[lang] -> low warning -> exit 3
      const r3 = runCliProc([htmlPath, "--json"]);
      expect(r3.status).toBe(EXIT_CODES.WARNINGS);

      const r5 = runCliProc([htmlPath, "--fail-on", "low", "--json"]);
      expect(r5.status).toBe(EXIT_CODES.FINDINGS);

      const r0 = runCliProc([htmlPath, "--disable", "cro/missing-html-lang", "--json"]);
      expect(r0.status).toBe(EXIT_CODES.OK);

      const outPath = join(dir, "audit.json");
      writeFileSync(outPath, "keep-me\n");
      const clobber = runCliProc([HELLO, "--json", "--out", outPath]);
      expect(clobber.status).toBe(EXIT_CODES.USAGE);
      expect(clobber.stdout).toBe("");
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_CRO_DEST_EXISTS");

      const usageErr = runCliProc(["--json"]);
      expect(usageErr.status).toBe(EXIT_CODES.USAGE);
      expect(usageErr.stdout).toBe("");
      const env = JSON.parse(usageErr.stderr).error;
      expect(env.code).toBe("GSKILLS_CRO_USAGE");
      expect(env.docs).toBe("skills/landing-page-cro/ERRORS.md#gskills_cro_usage");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("relocated isolated install via copyLib + skill threat scan + <= 80 lines SKILL.md", () => {
    const dir = mkdtempSync(join(tmpdir(), "cro-reloc-"));
    try {
      copyLib(REPO, join(dir, "lib"));
      cpSync(SKILL_DIR, join(dir, "skills/landing-page-cro"), { recursive: true });
      expect(existsSync(join(dir, "lib/install"))).toBe(false);
      const r = spawnSync(process.execPath, [join(dir, "skills/landing-page-cro/scripts/cro-audit.mjs"), "--selftest", "--json"], {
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
  });

  test("invokes CLI through a symlinked path and redacts credentials in reported CTA hrefs", () => {
    const htmlWithCreds = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><section class="hero"><h1>Ship faster today</h1><a class="btn primary" href="https://alice:topsecret@example.com/signup?token=tok_secret_123&plan=pro">Start free trial</a></section></body></html>';
    const report = auditLandingPage(htmlWithCreds);
    const href = report.metrics.hero_ctas[0]?.href || "";
    expect(href).not.toContain("alice");
    expect(href).not.toContain("topsecret");
    expect(href).not.toContain("tok_secret_123");
    expect(href).toContain("plan=pro");

    const dir = mkdtempSync(join(tmpdir(), "cro-sym-"));
    try {
      const sym = join(dir, "cro-cli-link.mjs");
      symlinkSync(SCRIPT, sym);
      const run = spawnSync(process.execPath, [sym, "--selftest", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout).ok).toBe(true);

      const outLink = join(dir, "out-link.json");
      symlinkSync(join(dir, "missing-dest.json"), outLink);
      const clobber = spawnSync(process.execPath, [sym, HELLO, "--out", outLink, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(clobber.status).toBe(EXIT_CODES.USAGE);
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_CRO_DEST_EXISTS");

      // Relative CTA links sanitize secret query and fragment params across JSON stdout and --out reports
      const relHtml = join(dir, "rel-cta.html");
      writeFileSync(
        relHtml,
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><section class="hero"><h1>Ship faster today</h1><a class="btn primary" href="/signup?token=private-value&plan=pro">Start free trial</a><a class="btn" href="checkout?api_key=sk_rel_999#access_token=frag_secret_123&step=2">Buy now</a><a class="btn" href="/#/signup?token=hash_route_secret_1&plan=team">Hash signup</a><a class="btn" href="https://example.com/#/signup?token=abs_hash_secret_2&plan=ent">Abs hash signup</a><a class="btn" href="/signup#access_token=rel_oauth_secret_3&redirect=/dashboard?tab=1">Rel oauth</a><a class="btn" href="https://example.com/pricing#access_token=abs_oauth_secret_4&redirect=/x?y=1">Abs oauth</a><a class="btn" href="/#/login?redirect=/app?token=nested_hash_secret_5">Rel nested hash</a><a class="btn" href="https://example.com/pricing#/login?redirect=/app?token=abs_nested_hash_secret_6">Abs nested hash</a><a class="btn" href="/login?redirect=%2Fapp%3Ftoken%3Denc_secret_7&plan=pro">Enc nested</a><a class="btn" href="/login?%74oken=pct_key_secret_8&%2574oken=dbl_key_secret_9">Pct keys</a><a class="btn" href="/login?redirect=%2Fapp%3Ftoken=mixed_raw_eq_10&next=%2Fcb%26api_key=mixed_amp_11&plan=pro">Mixed encoded</a><a class="btn" href="/login?token=lead_12%3Ftail_secret_12&code=oauth_code_13&plan=pro">Encoded val tail</a></section></body></html>',
      );
      const relOut = join(dir, "rel-report.json");
      const relRun = spawnSync(process.execPath, [SCRIPT, relHtml, "--out", relOut, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(relRun.status, relRun.stderr).toBeLessThanOrEqual(EXIT_CODES.WARNINGS);
      const secrets = ["private-value", "sk_rel_999", "frag_secret_123", "hash_route_secret_1", "abs_hash_secret_2", "rel_oauth_secret_3", "abs_oauth_secret_4", "nested_hash_secret_5", "abs_nested_hash_secret_6", "enc_secret_7", "pct_key_secret_8", "dbl_key_secret_9", "mixed_raw_eq_10", "mixed_amp_11", "lead_12", "tail_secret_12", "oauth_code_13"];
      for (const secret of secrets) {
        expect(relRun.stdout).not.toContain(secret);
      }
      const savedReport = readFileSync(relOut, "utf8");
      for (const secret of secrets) {
        expect(savedReport).not.toContain(secret);
      }
      const parsedRel = JSON.parse(relRun.stdout);
      expect(parsedRel.metrics.hero_ctas[0].href.startsWith("/signup?")).toBe(true);
      expect(parsedRel.metrics.hero_ctas[0].href).toContain("plan=pro");
      expect(parsedRel.metrics.hero_ctas[1].href.startsWith("checkout?")).toBe(true);
      expect(parsedRel.metrics.hero_ctas[2].href.startsWith("/#/signup?")).toBe(true);
      expect(parsedRel.metrics.hero_ctas[2].href).toContain("plan=team");
      expect(parsedRel.metrics.hero_ctas[3].href.startsWith("https://example.com/#/signup?")).toBe(true);
      expect(parsedRel.metrics.hero_ctas[3].href).toContain("plan=ent");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
