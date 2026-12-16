import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  lintReadme,
  parseCliArgs,
  parseGitHubOriginUrl,
  stripCodeKeepLines,
  stripInlineCode,
} from "../../../skills/readme-craft/scripts/readme-lint.mjs";

const REPO = resolve(import.meta.dir, "..", "..", "..");
const SKILL_DIR = join(REPO, "skills", "readme-craft");
const LINT_CLI = join(SKILL_DIR, "scripts", "readme-lint.mjs");

function makeRepo(files = {}, gitOrigin = null) {
  const dir = mkdtempSync(join(tmpdir(), "readme-lint-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(resolve(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  if (gitOrigin) {
    spawnSync("git", ["-C", dir, "init", "-q"], { encoding: "utf8" });
    spawnSync("git", ["-C", dir, "remote", "add", "origin", gitOrigin], { encoding: "utf8" });
  }
  return dir;
}

const CLEAN_README = `# fastlog

fastlog writes structured JSON log lines from Node.js services with zero external dependencies. It targets backend teams who want sub-millisecond serialization and predictable file rotation without a runtime agent.

## Quickstart

Requires Node.js 20.11+.

\`\`\`bash
npm install fastlog
\`\`\`

## Example

\`\`\`bash
node -e 'const log = require("fastlog"); log.info({ req: 42 }, "started");'
# Output: {"level":"info","req":42,"msg":"started"}
\`\`\`

## Limits

fastlog writes to stdout and local files only; remote shipping is out of scope. See [docs/config.md](docs/config.md).
`;

describe("readme-craft lint script", () => {
  test("passes a clean README with valid relative links and matching git origin", () => {
    const dir = makeRepo(
      {
        "README.md":
          "[![CI](https://github.com/acme/fastlog/actions/workflows/ci.yml/badge.svg)](https://github.com/acme/fastlog/actions)\n\n" +
          CLEAN_README,
        "docs/config.md": "# Config\n",
      },
      "https://github.com/acme/fastlog.git"
    );
    try {
      const res = spawnSync(process.execPath, [LINT_CLI, join(dir, "README.md"), "--repo-root", dir, "--strict", "--json"], {
        encoding: "utf8",
      });
      expect(res.status, res.stderr || res.stdout).toBe(0);
      const report = JSON.parse(res.stdout);
      expect(report.ok).toBe(true);
      expect(report.origin).toBe("acme/fastlog");
      expect(report.errors).toEqual([]);
      expect(report.warnings).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("exempts fenced code blocks (backtick and tilde), inline code, and URLs from prose warnings and relative link checks", () => {
    const md = `# demo

demo converts CSV files to JSON lines in one command.

## Quickstart

\`\`\`bash
# At its core, this robust seamless tool leverages ultimate tapestry — — — —
# [broken](missing-inside-fence.md)
demo --in sample.csv --out sample.jsonl
\`\`\`

~~~markdown
Delve into this comprehensive, game-changing landscape.
Since the last release, this page has 4 parts.
~~~

Pass \`--robust\` or \`--comprehensive\` or \`[not-a-link](missing-inline.md)\` with \`— — — —\` when testing flags, or read https://example.com/enhance/landscape/ultimate.

## Example

\`\`\`bash
demo --in items.csv
# -> {"id":1}
\`\`\`
`;
    const dir = makeRepo({ "README.md": md });
    try {
      const report = lintReadme(md, { readmePath: join(dir, "README.md"), repoRoot: dir, strict: true });
      expect(report.errors).toEqual([]);
      expect(report.warnings).toEqual([]);
      expect(report.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hard-fails on broken relative links, missing images, reference links, and repo escapes", () => {
    const md = `# demo

demo checks links.

## Quickstart

See [guide](docs/missing.md), ![shot](assets/missing.png), [escape](../../outside.md), and [ref-link][r1].
[![badge](https://img.shields.io/badge/ok-green.svg)](docs/missing-target.md)

[r1]: docs/missing-ref.md

\`\`\`bash
demo run
# -> ok
\`\`\`
`;
    const dir = makeRepo({ "README.md": md });
    try {
      const report = lintReadme(md, { readmePath: join(dir, "README.md"), repoRoot: dir });
      expect(report.ok).toBe(false);
      const broken = report.errors.filter((e) => e.rule === "broken-relative-link");
      expect(broken.length).toBe(5);
      expect(broken.some((e) => e.message.includes("docs/missing.md"))).toBe(true);
      expect(broken.some((e) => e.message.includes("assets/missing.png"))).toBe(true);
      expect(broken.some((e) => e.message.includes("leaves repository root"))).toBe(true);
      expect(broken.some((e) => e.message.includes("docs/missing-target.md"))).toBe(true);
      expect(broken.some((e) => e.message.includes("docs/missing-ref.md"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hard-fails on stale upstream-fork badges and stale clone URLs while allowing companion repo links", () => {
    const md = `# myfork

[![Build](https://github.com/upstream-org/myfork/actions/workflows/ci.yml/badge.svg)](https://github.com/upstream-org/myfork/actions)
[![Stars](https://img.shields.io/github/stars/upstream-org/myfork)](https://github.com/upstream-org/myfork)

myfork runs local builds and integrates with [other-tool](https://github.com/companion-org/other-tool).

## Quickstart

\`\`\`bash
git clone https://github.com/upstream-org/myfork.git ~/myfork
# -> cloned
\`\`\`
`;
    const dir = makeRepo({ "README.md": md }, ["git", "github.com:acme-org/myfork.git"].join("@"));
    try {
      const report = lintReadme(md, { readmePath: join(dir, "README.md"), repoRoot: dir });
      expect(report.ok).toBe(false);
      const stale = report.errors.filter((e) => e.rule === "stale-fork-badge");
      expect(stale.length).toBeGreaterThanOrEqual(3);
      expect(stale.every((e) => e.message.includes("upstream-org/myfork"))).toBe(true);
      expect(stale.some((e) => e.message.includes("other-tool"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("accepts valid parenthesized link/image paths and legitimate third-party dependency badges", () => {
    const md = `# app

[![Node.js](https://img.shields.io/badge/Node.js-20-green)](https://github.com/nodejs/node)
![React Stars](https://img.shields.io/github/stars/facebook/react)
[![Build](https://github.com/acme-org/app/actions/workflows/ci.yml/badge.svg)](https://github.com/acme-org/app/actions)

app validates local configs with [API docs](docs/api(v1).md) and [escaped docs](docs/guide\\(2\\).md "Guide").

![Diagram](assets/shot(1).png)

## Quickstart

\`\`\`bash
app check
# -> ok
\`\`\`
`;
    const dir = makeRepo(
      {
        "README.md": md,
        "docs/api(v1).md": "# API\n",
        "docs/guide(2).md": "# Guide\n",
        "assets/shot(1).png": "png",
      },
      ["git", "github.com:acme-org/app.git"].join("@")
    );
    try {
      const report = lintReadme(md, { readmePath: join(dir, "README.md"), repoRoot: dir });
      expect(report.ok, JSON.stringify(report.errors)).toBe(true);
      expect(report.errors).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("redacts query secrets from broken links, catches prefixed/unquoted creds, escaping symlinks, multiline links, and unclosed fences", () => {
    const fakeTok = ["ghp", "AbCdEfGhIjKlMnOpQrStUvWxYz1234567890"].join("_");
    const fakePass = ["prod", "Secret", "Pass", "99887766"].join("");
    const outsideDir = mkdtempSync(join(tmpdir(), "readme-lint-outside-"));
    const outsideFile = join(outsideDir, "secret.txt");
    writeFileSync(outsideFile, "outside");
    const md = [
      "# demo",
      "",
      "demo checks links across lines and guards credentials.",
      "",
      "See [missing](docs/absent.md?token=" + fakeTok + "), [multi",
      "line](docs/multiline-missing.md), and [escape](docs/link-out.txt).",
      "",
      "<img",
      '  src="assets/multiline-missing.png">',
      "",
      "## Quickstart",
      "",
      "```bash",
      'SERVICE_PASSWORD="' + fakePass + '"',
      "DB_PASSWD=" + fakePass,
      "```",
      "",
      "```bash",
      "unclosed block",
    ].join("\n");
    const dir = makeRepo({ "README.md": md, "docs/.keep": "" });
    symlinkSync(outsideFile, join(dir, "docs", "link-out.txt"));
    try {
      const report = lintReadme(md, { readmePath: join(dir, "README.md"), repoRoot: dir });
      expect(report.ok).toBe(false);
      const serialized = JSON.stringify(report);
      expect(serialized).not.toContain(fakeTok);
      expect(serialized).not.toContain(fakePass);
      const broken = report.errors.filter((e) => e.rule === "broken-relative-link");
      expect(broken.some((e) => e.message.includes("docs/absent.md"))).toBe(true);
      expect(broken.some((e) => e.message.includes("docs/multiline-missing.md"))).toBe(true);
      expect(broken.some((e) => e.message.includes("assets/multiline-missing.png"))).toBe(true);
      expect(broken.some((e) => e.message.includes("symlink outside repository root"))).toBe(true);
      const secrets = report.errors.filter((e) => e.rule === "secret-leak");
      expect(secrets.length).toBeGreaterThanOrEqual(3);
      expect(report.warnings.some((w) => w.rule === "unclosed-fence")).toBe(true);
      expect(parseGitHubOriginUrl("https://gitlab.example.com/team/app.git")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test("allows env-var/function code assignments and keeps accurate link line numbers after images", () => {
    const md = [
      "# demo",
      "",
      "demo documents environment variables cleanly.",
      "",
      "![Build](https://example.com/very/long/image/path/badge.svg)",
      "[Broken](docs/missing-after-img.md)",
      "",
      "## Quickstart",
      "",
      "```js",
      "const token = generateAuthToken();",
      "const client = new Client({ apiKey: process.env.OPENAI_API_KEY, password: getpass.getpass() });",
      "const rand = crypto.randomBytes(24).toString('hex');",
      "```",
    ].join("\n");
    const dir = makeRepo({ "README.md": md });
    try {
      const report = lintReadme(md, { readmePath: join(dir, "README.md"), repoRoot: dir });
      expect(report.errors.filter((e) => e.rule === "secret-leak")).toHaveLength(0);
      const broken = report.errors.find((e) => e.rule === "broken-relative-link" && e.message.includes("docs/missing-after-img.md"));
      expect(broken).toBeDefined();
      expect(broken.line).toBe(6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("catches quoted multiword passphrases, letters-only unquoted passwords, and spaced parenthetical secrets while keeping placeholders clean", () => {
    const md = [
      "# demo",
      "",
      "demo runs locally.",
      "",
      "## Quickstart",
      "",
      "```yaml",
      ["pass", 'word: "my secret multiword passphrase"'].join(""),
      ["sec", "ret: 'correct horse battery staple'"].join(""),
      ["DB_PASS", "WORD=", "correcthorse", "batterystaple"].join(""),
      ["api_", "key = ", "supersecret", "value (dev only)"].join(""),
      'placeholder_password: "your secret passphrase here"',
      "const token = generateAuthToken()",
      "apiKey: process.env.OPENAI_API_KEY",
      "password: getpass.getpass()",
      "```",
    ].join("\n");
    const dir = makeRepo({ "README.md": md });
    try {
      const report = lintReadme(md, { readmePath: join(dir, "README.md"), repoRoot: dir });
      const secrets = report.errors.filter((e) => e.rule === "secret-leak");
      expect(secrets.map((e) => e.line)).toEqual([8, 9, 10, 11]);
      for (const s of secrets) {
        expect(s.message).not.toContain("passphrase");
        expect(s.message).not.toContain("correcthorsebatterystaple");
        expect(s.message).not.toContain("supersecretvalue");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("redacts private machine paths in broken-relative-link diagnostics", () => {
    const md = [
      "# demo",
      "",
      "See [Notes](/" + "Users/" + "devbox/Desktop/secret-notes.md) and [Home](../../" + "home/" + "devbox/private.md) and [Missing](docs/missing.md).",
      "",
      "## Quickstart",
      "",
      "```bash",
      "demo run",
      "# -> ok",
      "```",
    ].join("\n");
    const dir = makeRepo({ "README.md": md });
    try {
      const report = lintReadme(md, { readmePath: join(dir, "README.md"), repoRoot: dir });
      const broken = report.errors.filter((e) => e.rule === "broken-relative-link");
      expect(broken.length).toBe(3);
      expect(broken.filter((e) => e.message.includes("[redacted path]")).length).toBe(2);
      expect(broken.some((e) => e.message.includes("docs/missing.md"))).toBe(true);
      for (const e of report.errors) {
        expect(e.message).not.toContain("devbox");
        expect(e.message).not.toContain("secret-notes.md");
        expect(e.message).not.toContain("private.md");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hard-fails on secret tokens, PEM headers, and private machine paths (even inside code blocks)", () => {
    const fakeToken = ["ghp", "AbCdEfGhIjKlMnOpQrStUvWxYz1234567890"].join("_");
    const fakePem = ["-----BEGIN ", "RSA ", "PRIVATE KEY-----"].join("");
    const md = [
      "# demo",
      "",
      "demo runs locally.",
      "",
      "## Quickstart",
      "",
      "```bash",
      "export TOKEN=" + fakeToken,
      fakePem,
      "cd /data/service/workspace",
      "cat /home/user/.config/app.json",
      "ls /Users/" + "devbox/Desktop/notes",
      "curl https://" + ["box", "mesh", "ts", "net"].join(".") + "/health",
      "```",
      "",
      "Legit web URLs like https://api.example.com/data/v1 stay clean.",
    ].join("\n");
    const dir = makeRepo({ "README.md": md });
    try {
      const report = lintReadme(md, { readmePath: join(dir, "README.md"), repoRoot: dir });
      expect(report.ok).toBe(false);
      const secrets = report.errors.filter((e) => e.rule === "secret-leak");
      const paths = report.errors.filter((e) => e.rule === "private-path-leak");
      expect(secrets.length).toBe(2);
      // Must never echo the secret value itself
      for (const s of secrets) expect(s.message).not.toContain(fakeToken);
      expect(paths.length).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("warns on AI-slop words, slogan spam, throat-clearing, diary meta-narration, and excessive em-dashes", () => {
    const md = `# demo

This ultimate, game-changing tool leverages a robust, comprehensive tapestry to streamline workflows.

At its core, it's worth noting that this page has 3 parts. Since the last release, we set out to improve speed — fast — reliable — clean — simple.

## Quickstart

\`\`\`bash
demo run
# -> ok
\`\`\`
`;
    const report = lintReadme(md, { strict: false });
    expect(report.errors).toEqual([]);
    expect(report.ok).toBe(true); // warnings alone exit 0 unless --strict
    const rules = new Set(report.warnings.map((w) => w.rule));
    expect(rules.has("ai-slop-word")).toBe(true);
    expect(rules.has("adjective-slogan-spam")).toBe(true);
    expect(rules.has("throat-clearing")).toBe(true);
    expect(rules.has("diary-meta-narration")).toBe(true);
    expect(rules.has("em-dash-overuse")).toBe(true);

    const strictReport = lintReadme(md, { strict: true });
    expect(strictReport.ok).toBe(false);
  });

  test("warns on dense opening paragraph (>80 words) and rhetorical-question opener", () => {
    const dense = "# demo\n\n" + "word ".repeat(85).trim() + ".\n\n## Quickstart\n\n\`\`\`bash\ndemo\n# -> ok\n\`\`\`\n";
    const rDense = lintReadme(dense);
    expect(rDense.warnings.some((w) => w.rule === "dense-opener")).toBe(true);
    expect(rDense.metrics.openerWords).toBe(85);

    const question = "# demo\n\nTired of broken scripts? Here is a tool.\n\n## Quickstart\n\n\`\`\`bash\ndemo\n# -> ok\n\`\`\`\n";
    const rQ = lintReadme(question);
    expect(rQ.warnings.some((w) => w.rule === "rhetorical-question-opener")).toBe(true);
  });

  test("warns on missing Quickstart, missing example, and word-count budget overrun", () => {
    const sparse = "# demo\n\ndemo parses files.\n";
    const rSparse = lintReadme(sparse);
    const rules = new Set(rSparse.warnings.map((w) => w.rule));
    expect(rules.has("missing-quickstart")).toBe(true);
    expect(rules.has("missing-example")).toBe(true);

    const big = "# demo\n\ndemo parses files.\n\n## Quickstart\n\n\`\`\`bash\ndemo\n# -> ok\n\`\`\`\n\n" + "item ".repeat(120);
    const rBig = lintReadme(big, { maxWords: 100 });
    expect(rBig.warnings.some((w) => w.rule === "word-count-budget")).toBe(true);
  });

  test("CLI fails closed on invalid flags, missing file, and --strict warning failure", () => {
    expect(parseCliArgs([]).error).toBeDefined();
    expect(parseCliArgs(["README.md", "--bogus"]).error).toContain("unknown option");
    expect(parseCliArgs(["README.md", "--max-words", "10"]).error).toContain(">= 50");
    expect(parseCliArgs(["README.md", "--origin", "badslug"]).error).toContain("owner/repo");
    expect(parseGitHubOriginUrl(["git", "github.com:GarryTan/GSkills.git"].join("@"))?.slug).toBe("garrytan/gskills");
    expect(stripInlineCode("use \`--robust\` now").includes("robust")).toBe(false);
    expect(stripCodeKeepLines("---\ntitle: x\n---\n# hi\n").lines[0].inFrontmatter).toBe(true);

    const missing = spawnSync(process.execPath, [LINT_CLI, "/nonexistent-readme-path-12345.md"], { encoding: "utf8" });
    expect(missing.status).toBe(2);

    const dir = makeRepo({ "README.md": "# demo\n\nA robust tool.\n\n## Quickstart\n\n\`\`\`bash\ndemo\n# -> ok\n\`\`\`\n" });
    try {
      const warnOk = spawnSync(process.execPath, [LINT_CLI, join(dir, "README.md"), "--repo-root", dir], { encoding: "utf8" });
      expect(warnOk.status).toBe(0);
      const warnStrict = spawnSync(process.execPath, [LINT_CLI, join(dir, "README.md"), "--repo-root", dir, "--strict"], { encoding: "utf8" });
      expect(warnStrict.status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("skills/readme-craft passes gskills mine lint cleanly and stays in documents set", () => {
    const lint = spawnSync(join(REPO, "bin", "gskills"), ["mine", "lint", SKILL_DIR, "--json"], {
      cwd: REPO,
      encoding: "utf8",
    });
    expect(lint.status, lint.stderr || lint.stdout).toBe(0);
    const report = JSON.parse(lint.stdout);
    expect(report.ok).toBe(true);
    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(0);

    const sets = JSON.parse(readFileSync(join(REPO, "sets.json"), "utf8")).sets;
    expect(sets.documents.skills).toContain("readme-craft");
    expect(sets.default.skills).not.toContain("readme-craft");

    const modes = JSON.parse(readFileSync(join(REPO, "brain-modes.json"), "utf8")).skills;
    expect(modes["readme-craft"]).toEqual({ brain_mode: "none" });
  });
  test("standalone and full-catalog discovery over routing-eval.jsonl hits all positives with zero null triggers", async () => {
    const { buildSkillIndex, catalogStatus, resolveSkills } = await import(join(REPO, "lib", "core", "resolver.js"));
    const root = mkdtempSync(join(tmpdir(), "readme-craft-routing-"));
    try {
      const standaloneDir = join(root, "standalone");
      const fullDir = join(root, "full");
      mkdirSync(standaloneDir, { recursive: true });
      mkdirSync(fullDir, { recursive: true });

      const { cpSync } = await import("node:fs");
      const modes = JSON.parse(readFileSync(join(REPO, "brain-modes.json"), "utf8")).skills;
      for (const name of Object.keys(modes)) {
        cpSync(join(REPO, "skills", name), join(fullDir, name), { recursive: true });
        if (modes[name].brain_mode !== "required") {
          cpSync(join(REPO, "skills", name), join(standaloneDir, name), { recursive: true });
        }
      }

      const stateRoot = join(root, "state");
      mkdirSync(stateRoot, { recursive: true });
      const runtime = {
        hostId: "gskills",
        hostVersion: "1.0.0",
        rebuildCommandPrefix: ["gskills"],
        allowedRebuildPrefixes: ["gskills"],
        paths: {
          stateRoot,
          configFile: join(stateRoot, "config.json"),
          claudeUserSettings: join(root, ".claude", "settings.json"),
          claudeManagedSettings: [],
          claudeUserSkillsDir: join(root, ".claude", "skills"),
          codexHooksFile: join(root, ".codex", "hooks.json"),
          codexConfigFile: join(root, ".codex", "config.toml"),
          codexManagedHooks: [],
        },
      };

      await buildSkillIndex({ catalog: "standalone-test", harness: "codex", dirs: [standaloneDir] }, { runtime });
      await buildSkillIndex({ catalog: "full-test", harness: "codex", dirs: [fullDir] }, { runtime });
      const expectedStandalone = Object.values(modes).filter((m) => m.brain_mode !== "required").length;
      const expectedFull = Object.keys(modes).length;
      expect((await catalogStatus("standalone-test", { runtime })).receipt.skill_count).toBe(expectedStandalone);
      expect((await catalogStatus("full-test", { runtime })).receipt.skill_count).toBe(expectedFull);

      const rows = readFileSync(join(SKILL_DIR, "routing-eval.jsonl"), "utf8")
        .split(/\r?\n/)
        .filter((l) => l.trim() && !l.trim().startsWith("//"))
        .map((l) => JSON.parse(l));
      const positives = rows.filter((r) => r.expected_skill === "readme-craft");
      const nulls = rows.filter((r) => r.expected_skill === null);
      expect(positives.length).toBeGreaterThanOrEqual(5);
      expect(nulls.length).toBeGreaterThanOrEqual(2);

      for (const catalog of ["standalone-test", "full-test"]) {
        for (const row of positives) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: "codex" },
            { runtime, catalogs: [catalog], router: false }
          );
          const ids = (output.suggestions ?? []).map((s) => s.id);
          expect(ids, catalog + ": " + row.intent).toContain("readme-craft");
        }
        for (const row of nulls) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: "codex" },
            { runtime, catalogs: [catalog], router: false }
          );
          const ids = (output.suggestions ?? []).map((s) => s.id);
          expect(ids, catalog + " null: " + row.intent).not.toContain("readme-craft");
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
