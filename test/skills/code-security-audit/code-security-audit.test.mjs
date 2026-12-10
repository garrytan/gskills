import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkSkill } from "../../../lib/load-check.mjs";
import { EXIT_CODES } from "../../../lib/skill-cli.mjs";
import { loadSkillDir } from "../../../lib/skill-threat-rules.mjs";
import { formatScanHuman, formatScanMarkdown, main, probeHostScanners, scanRepo } from "../../../skills/code-security-audit/scripts/repo-sec-scan.mjs";

const REPO = resolve(import.meta.dir, "..", "..", "..");
const SKILL_DIR = join(REPO, "skills", "code-security-audit");

async function runCliCapture(argv) {
  let out = "";
  let err = "";
  const code = await main(argv, {
    stdout: { write: (s) => { out += String(s); } },
    stderr: { write: (s) => { err += String(s); } },
  });
  return { code, stdout: out, stderr: err };
}

const ip = (...parts) => parts.join(".");

describe("skills/code-security-audit", () => {
  let root;
  beforeAll(() => {
    root = join(tmpdir(), "gskills-code-sec-audit-test-" + process.pid + "-" + Date.now());
    mkdirSync(root, { recursive: true });
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("shipped skill passes checkSkill, stays <= 80 lines, and has no nested SKILL.md", () => {
    const md = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
    expect(md.trimEnd().split("\n").length).toBeLessThanOrEqual(80);
    const loaded = loadSkillDir(SKILL_DIR, { name: "code-security-audit" });
    const lc = checkSkill(loaded.skill, { bytes: loaded.bytes, lookup: loaded.lookup });
    expect(lc.verdict).toBe("loads");
    expect(lc.refusals).toEqual([]);
    expect(loaded.skill.files.filter((f) => /(?:^|\/)SKILL\.md$/i.test(f.path)).map((f) => f.path)).toEqual(["SKILL.md"]);
  });

  test("--selftest passes via relative CLI invocation and hello-repo example is clean", async () => {
    const r = spawnSync(process.execPath, ["skills/code-security-audit/scripts/repo-sec-scan.mjs", "--selftest", "--json"], {
      cwd: REPO,
      encoding: "utf8",
    });
    expect(r.status).toBe(EXIT_CODES.OK);
    expect(r.stderr).toBe("");
    const data = JSON.parse(r.stdout);
    expect(data.ok).toBe(true);
    expect(data.passed).toBeGreaterThanOrEqual(4);

    const hello = await scanRepo(join(SKILL_DIR, "examples", "hello-repo"), { useGit: false, hostProbe: false });
    expect(hello.ok).toBe(true);
    expect(hello.exit_code).toBe(EXIT_CODES.OK);
    expect(hello.findings).toEqual([]);
  });

  test("detects entry points, sinks, unpinned CI actions, and redacts synthetic secret canary across all formats", async () => {
    const dir = join(root, "vuln-app");
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    const canary = ["sk", "-", "ant", "-", "api03", "-", "CodeAuditCanary", "0123456789abcdefXYZ789"].join("");

    writeFileSync(join(dir, "src", "routes.mjs"), [
      "app.post('/query', (req, res) => {",
      '  const apiKey = "' + canary + '";',
      "  const sql = `SELECT * FROM records WHERE id = ${req.body.id}`;",
      "  execSync(`grep ${req.body.term} /var/log/app.log`);",
      "  const fn = eval(req.body.expr);",
      "  res.send(document.write(req.query.msg));",
      "  fetch('http://" + ip(169, 254, 169, 254) + "/latest/meta-data/');",
      "  const agent = { rejectUnauthorized: false };",
      "});",
    ].join("\n") + "\n");

    writeFileSync(join(dir, ".github", "workflows", "ci.yml"), [
      "on: pull_request_target",
      "jobs:",
      "  build:",
      "    steps:",
      "      - uses: example-org/setup@v4",
      "      - run: echo ${{ github.event.pull_request.title }}",
    ].join("\n") + "\n");

    const res = await scanRepo(dir, { useGit: false, hostProbe: false });
    expect(res.ok).toBe(false);
    expect(res.exit_code).toBe(EXIT_CODES.FINDINGS);
    expect(res.entry_points.some((e) => e.file === "src/routes.mjs" && e.kind === "http-route")).toBe(true);

    const ids = new Set(res.findings.map((f) => f.rule_id));
    expect(ids.has("code/secret/hardcoded")).toBe(true);
    expect(ids.has("code/sink/sql-injection")).toBe(true);
    expect(ids.has("code/sink/command-injection")).toBe(true);
    expect(ids.has("code/sink/dynamic-eval")).toBe(true);
    expect(ids.has("code/sink/cloud-metadata")).toBe(true);
    expect(ids.has("code/sink/insecure-tls-crypto")).toBe(true);
    expect(ids.has("code/ci/unpinned-action")).toBe(true);
    expect(ids.has("code/ci/script-injection")).toBe(true);
    expect(ids.has("code/ci/broad-permissions")).toBe(true);

    const outPath = join(root, "vuln-report.json");
    const cli = await runCliCapture([dir, "--json", "--no-git", "--no-host-probe", "--out", outPath]);
    expect(cli.code).toBe(EXIT_CODES.FINDINGS);
    expect(cli.stderr).toBe("");
    const allOut = JSON.stringify(res) + formatScanHuman(res) + formatScanMarkdown(res) + cli.stdout + readFileSync(outPath, "utf8");
    expect(allOut).not.toContain(canary);

    // No-clobber check on --out
    const clobber = await runCliCapture([dir, "--json", "--no-git", "--no-host-probe", "--out", outPath]);
    expect(clobber.code).toBe(EXIT_CODES.USAGE);
    expect(clobber.stdout).toBe("");
    expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_SECSCAN_DEST_EXISTS");
  });

  test("git enumeration skips ignored files while reporting ignored local secret paths only (never content)", async () => {
    const dir = join(root, "git-repo");
    mkdirSync(dir, { recursive: true });
    spawnSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, ".gitignore"), ".env\nignored-vendor/\n");
    writeFileSync(join(dir, "index.mjs"), "export const ok = true;\n");
    const envCanary = ["ghp", "_", "IgnoredEnvCanary", "0123456789abcdefghij88"].join("");
    writeFileSync(join(dir, ".env"), "TOKEN=" + envCanary + "\n");
    mkdirSync(join(dir, "ignored-vendor"), { recursive: true });
    writeFileSync(join(dir, "ignored-vendor", "bad.js"), "eval(userInput);\n");

    const res = await scanRepo(dir, { useGit: true, hostProbe: false });
    expect(res.enumeration.method).toBe("git-ls-files");
    expect(res.ok).toBe(true);
    expect(res.exit_code).toBe(EXIT_CODES.OK);
    expect(res.findings).toEqual([]);
    expect(res.ignored_secret_files).toEqual([".env"]);
    expect(JSON.stringify(res)).not.toContain(envCanary);
  });

  test("host scanner probe detects installed scanner binaries before fallback and handles incomplete file caps", async () => {
    const binDir = join(root, "fake-bin");
    mkdirSync(binDir, { recursive: true });
    const fakeSemgrep = join(binDir, "semgrep");
    writeFileSync(fakeSemgrep, "#!/bin/sh\necho 1.0.0\n");
    chmodSync(fakeSemgrep, 0o755);

    const hit = probeHostScanners({ pathEnv: binDir });
    expect(hit.probed).toBe(true);
    expect(hit.mode).toBe("host_detected_plus_builtin");
    expect(hit.found.map((x) => x.name)).toEqual(["semgrep"]);

    const miss = probeHostScanners({ pathEnv: "" });
    expect(miss.mode).toBe("builtin_fallback");
    expect(miss.found).toEqual([]);

    const capDir = join(root, "cap-repo");
    mkdirSync(capDir, { recursive: true });
    writeFileSync(join(capDir, "a.js"), "export const a = 1;\n");
    writeFileSync(join(capDir, "b.js"), "export const b = 2;\n");
    const capped = await scanRepo(capDir, { useGit: false, hostProbe: false, maxFiles: 1 });
    expect(capped.enumeration.incomplete_coverage).toBe(true);
    expect(capped.exit_code).toBe(EXIT_CODES.UNAVAILABLE);
    expect(capped.ok).toBe(false);
  });

  test("git enumeration blocks untrusted core.fsmonitor hooks in target repo", async () => {
    const dir = join(root, "fsmonitor-repo");
    mkdirSync(dir, { recursive: true });
    spawnSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, "app.mjs"), "export const x = 1;\n");
    spawnSync("git", ["add", "app.mjs"], { cwd: dir });
    const sentinel = join(root, "fsmonitor-ran.txt");
    rmSync(sentinel, { force: true });
    const hookScript = join(root, "fake-fsmonitor.sh");
    writeFileSync(hookScript, "#!/bin/sh\necho pwned > " + JSON.stringify(sentinel) + "\nexit 0\n");
    chmodSync(hookScript, 0o755);
    spawnSync("git", ["config", "--local", "core.fsmonitor", hookScript], { cwd: dir });

    const res = await scanRepo(dir, { useGit: true, hostProbe: false });
    expect(res.enumeration.method).toBe("git-ls-files");
    expect(res.ok).toBe(true);
    expect(res.exit_code).toBe(EXIT_CODES.OK);
    expect(res.enumeration.files_scanned).toBe(1);
    let ran = false;
    try { readFileSync(sentinel); ran = true; } catch {}
    expect(ran).toBe(false);
  });

  test("git enumeration preserves global core.excludesFile and fails closed on broken .git fallback", async () => {
    const dir = join(root, "global-excludes-repo");
    mkdirSync(dir, { recursive: true });
    spawnSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, "public.js"), "export const ok = 1;\n");
    writeFileSync(join(dir, "ignored.js"), "eval(userInput);\n");
    const envCanary = ["ghp", "_", "GlobalExcludesCanary", "0123456789abcdef99"].join("");
    writeFileSync(join(dir, ".env"), "SECRET=" + envCanary + "\n");

    const excludesFile = join(root, "global-excludes");
    writeFileSync(excludesFile, ".env\nignored.js\n");
    const globalCfg = join(root, "global-gitconfig");
    writeFileSync(globalCfg, "[core]\n\texcludesFile = " + excludesFile + "\n");

    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalCfg;
    try {
      const res = await scanRepo(dir, { useGit: true, hostProbe: false });
      expect(res.enumeration.method).toBe("git-ls-files");
      expect(res.enumeration.files_scanned).toBe(1);
      expect(res.findings).toEqual([]);
      expect(res.ignored_secret_files).toEqual([".env"]);
      expect(JSON.stringify(res)).not.toContain(envCanary);
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    }

    // Broken .git causes git ls-files failure -> fallback marks incomplete_coverage=true (exit 4) and keeps .env path-only
    const brokenDir = join(root, "broken-git-repo");
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(brokenDir, ".git"), "gitdir: /nonexistent-git-dir-xyz\n");
    writeFileSync(join(brokenDir, "app.js"), "export const clean = 1;\n");
    writeFileSync(join(brokenDir, ".env"), "SECRET=" + envCanary + "\n");

    const fb = await scanRepo(brokenDir, { useGit: true, hostProbe: false });
    expect(fb.enumeration.method).toBe("fs-walk-fallback");
    expect(fb.enumeration.git_fallback).toBe(true);
    expect(fb.enumeration.incomplete_coverage).toBe(true);
    expect(fb.exit_code).toBe(EXIT_CODES.UNAVAILABLE);
    expect(fb.ignored_secret_files).toEqual([".env"]);
    expect(fb.findings).toEqual([]);
    expect(JSON.stringify(fb)).not.toContain(envCanary);
  });

  test("lines exceeding MAX_LINE_CHARS mark coverage incomplete (exit 4) and --max-line-chars raises the limit", async () => {
    const dir = join(root, "longline-repo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "bundle.js"), "const pad = '" + "a".repeat(5000) + "'; eval(userInput);\n");

    const res = await scanRepo(dir, { useGit: false, hostProbe: false });
    expect(res.enumeration.skipped_long_lines).toBe(1);
    expect(res.enumeration.incomplete_coverage).toBe(true);
    expect(res.exit_code).toBe(EXIT_CODES.UNAVAILABLE);
    expect(res.ok).toBe(false);
    expect(formatScanHuman(res)).toContain("[INCOMPLETE]");

    const raised = await runCliCapture([dir, "--json", "--no-git", "--no-host-probe", "--max-line-chars", "6000"]);
    expect(raised.code).toBe(EXIT_CODES.FINDINGS);
    const parsed = JSON.parse(raised.stdout);
    expect(parsed.enumeration.skipped_long_lines).toBe(0);
    expect(parsed.enumeration.incomplete_coverage).toBe(false);
    expect(parsed.findings.some((f) => f.rule_id === "code/sink/dynamic-eval")).toBe(true);
  });

  test("scans committed non-code secret files (.env.production, .pem, .tfvars, .md) without false sink findings and marks unreadable files incomplete (exit 4)", async () => {
    const dir = join(root, "secret-files-and-unreadable");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const fakeKey = ["sk", "ant", "api03", "Zz9".repeat(12)].join("-");
    const fakePem = "-----BEGIN RSA " + "PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n";
    writeFileSync(join(dir, ".env.production"), "ANTHROPIC_API_KEY=" + fakeKey + "\n");
    writeFileSync(join(dir, "prod.tfvars"), 'api_token = "' + fakeKey + '"\n');
    writeFileSync(join(dir, "cert.pem"), fakePem);
    writeFileSync(join(dir, "notes.md"), "Do not call eval(x) in docs, secret: " + fakeKey + "\n");

    const res = await scanRepo(dir, { useGit: false, hostProbe: false });
    const secretFiles = new Set(res.findings.filter((f) => f.rule_id === "code/secret/hardcoded").map((f) => f.file));
    expect(secretFiles.has(".env.production")).toBe(true);
    expect(secretFiles.has("prod.tfvars")).toBe(true);
    expect(secretFiles.has("cert.pem")).toBe(true);
    expect(secretFiles.has("notes.md")).toBe(true);
    expect(res.findings.some((f) => f.file === "notes.md" && f.rule_id !== "code/secret/hardcoded")).toBe(false);
    expect(JSON.stringify(res)).not.toContain(fakeKey);

    if (process.getuid && process.getuid() !== 0) {
      const lockedDir = join(root, "unreadable-only");
      rmSync(lockedDir, { recursive: true, force: true });
      mkdirSync(lockedDir, { recursive: true });
      const locked = join(lockedDir, "locked.js");
      writeFileSync(locked, "export const x = 1;\n");
      chmodSync(locked, 0o000);
      try {
        const resLocked = await scanRepo(lockedDir, { useGit: false, hostProbe: false });
        expect(resLocked.enumeration.unreadable_files).toBe(1);
        expect(resLocked.enumeration.incomplete_coverage).toBe(true);
        expect(resLocked.exit_code).toBe(EXIT_CODES.UNAVAILABLE);
      } finally {
        chmodSync(locked, 0o644);
      }
    }

    const gitDelDir = join(root, "git-deleted-tracked");
    rmSync(gitDelDir, { recursive: true, force: true });
    mkdirSync(gitDelDir, { recursive: true });
    writeFileSync(join(gitDelDir, "keep.js"), "export const ok = 1;\n");
    writeFileSync(join(gitDelDir, "gone.js"), "export const gone = 2;\n");
    spawnSync("git", ["init", "-q"], { cwd: gitDelDir });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: gitDelDir });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: gitDelDir });
    spawnSync("git", ["add", "."], { cwd: gitDelDir });
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: gitDelDir });
    rmSync(join(gitDelDir, "gone.js"));
    const delRes = await scanRepo(gitDelDir, { useGit: true, hostProbe: false });
    expect(delRes.enumeration.unreadable_files).toBe(0);
    expect(delRes.enumeration.incomplete_coverage).toBe(false);
    expect(delRes.exit_code).toBe(EXIT_CODES.OK);

    // Sparse-checkout skip-worktree absent file MUST mark coverage incomplete (exit 4)
    writeFileSync(join(gitDelDir, "sparse.js"), "export const secret = 1;\n");
    spawnSync("git", ["add", "sparse.js"], { cwd: gitDelDir });
    spawnSync("git", ["commit", "-q", "-m", "add sparse"], { cwd: gitDelDir });
    spawnSync("git", ["update-index", "--skip-worktree", "sparse.js"], { cwd: gitDelDir });
    rmSync(join(gitDelDir, "sparse.js"));
    const sparseRes = await scanRepo(gitDelDir, { useGit: true, hostProbe: false });
    expect(sparseRes.enumeration.unreadable_files).toBe(1);
    expect(sparseRes.enumeration.incomplete_coverage).toBe(true);
    expect(sparseRes.exit_code).toBe(EXIT_CODES.UNAVAILABLE);

    // Non-git unreadable subdirectory MUST mark coverage incomplete (exit 4)
    if (process.getuid && process.getuid() !== 0) {
      const subDirRoot = join(root, "non-git-unreadable-subdir");
      rmSync(subDirRoot, { recursive: true, force: true });
      mkdirSync(join(subDirRoot, "locked-sub"), { recursive: true });
      writeFileSync(join(subDirRoot, "ok.js"), "export const x = 1;\n");
      writeFileSync(join(subDirRoot, "locked-sub", "hidden.js"), "eval(x);\n");
      chmodSync(join(subDirRoot, "locked-sub"), 0o000);
      try {
        const subRes = await scanRepo(subDirRoot, { useGit: false, hostProbe: false });
        expect(subRes.enumeration.unreadable_files).toBeGreaterThanOrEqual(1);
        expect(subRes.enumeration.incomplete_coverage).toBe(true);
        expect(subRes.exit_code).toBe(EXIT_CODES.UNAVAILABLE);
      } finally {
        chmodSync(join(subDirRoot, "locked-sub"), 0o755);
      }
    }
  });

  test("CLI entry guards execute (never silently exit 0) when invoked through a symlinked install path", () => {
    const linkParent = join(root, "symlink-install");
    rmSync(linkParent, { recursive: true, force: true });
    mkdirSync(linkParent, { recursive: true });
    const appLink = join(linkParent, "app");
    symlinkSync(REPO, appLink);
    const badPath = join(linkParent, "does-not-exist-anywhere");

    const cases = [
      ["skills/google-slides-native-build/scripts/native-slides.mjs", ["check", badPath]],
      ["skills/code-security-audit/scripts/repo-sec-scan.mjs", [badPath, "--json"]],
      ["skills/skill-security-audit/scripts/audit-skill.mjs", [badPath, "--json"]],
      ["skills/spreadsheet-author/scripts/audit-xls.mjs", [badPath, "--json"]],
      ["skills/spreadsheet-author/scripts/xlsx-tool.mjs", ["audit", badPath, "--json"]],
    ];
    for (const [rel, args] of cases) {
      const r = spawnSync("node", [join(appLink, rel), ...args], { encoding: "utf8" });
      expect(r.status, rel).toBe(2);
      expect((r.stdout + r.stderr).length, rel).toBeGreaterThan(0);
    }
  });

  test("relocated coding-only install works outside repo checkout with zero lib/install files (strict copyLib)", () => {
    const installRoot = join(root, "relocated-coding");
    rmSync(installRoot, { recursive: true, force: true });
    mkdirSync(join(installRoot, "skills"), { recursive: true });
    cpSync(join(REPO, "lib"), join(installRoot, "lib"), {
      recursive: true,
      filter: (p) => !p.endsWith("/lib/install") && !p.includes("/lib/install/"),
    });
    cpSync(SKILL_DIR, join(installRoot, "skills", "code-security-audit"), { recursive: true });

    const relScript = join(installRoot, "skills", "code-security-audit", "scripts", "repo-sec-scan.mjs");
    const r = spawnSync("node", [relScript, "--selftest", "--json"], {
      cwd: installRoot,
      encoding: "utf8",
    });
    expect(r.status).toBe(EXIT_CODES.OK);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout).ok).toBe(true);
  });
});
