import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..", "..");

describe("tool-loop-breaker", () => {
  test("file-based non-secret byte inspection escapes NBSP/ZWSP/BOM/curly quotes without adding heredoc newlines", () => {
    const dir = mkdtempSync(join(tmpdir(), "tlb-test-"));
    try {
      const payload = "\ufeffhttps://example.com\u00a0\u200b\u201ctest\u201d";
      const fp = join(dir, "payload.txt");
      writeFileSync(fp, payload, "utf8");
      const skill = readFileSync(join(REPO, "skills", "tool-loop-breaker", "SKILL.md"), "utf8");
      const blocks = [...skill.matchAll(/```bash\n([\s\S]*?)\n```/g)].map((m) => m[1]);
      const nonSecretCmd = blocks.find((b) => b.includes("readFileSync")).replace('"<path-to-payload-file>"', '"$1"');
      const r = spawnSync("bash", ["-c", nonSecretCmd, "_", fp], { encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.escaped).toContain("\\ufeff");
      expect(out.escaped).toContain("\\u00a0");
      expect(out.escaped).toContain("\\u200b");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("verbatim SKILL.md secret metadata snippet runs cleanly under bash -c without quote-break false positives or leaking secrets", () => {
    const skill = readFileSync(join(REPO, "skills", "tool-loop-breaker", "SKILL.md"), "utf8");
    const blocks = [...skill.matchAll(/```bash\n([\s\S]*?)\n```/g)].map((m) => m[1]);
    const secretSnippet = blocks.find((b) => b.includes("TARGET_VAR"));
    expect(secretSnippet).toBeTruthy();

    const plain = spawnSync("bash", ["-c", secretSnippet], { env: { PATH: process.env.PATH, TARGET_VAR: "plain_secret_value_123" }, encoding: "utf8" });
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout).not.toContain("plain_secret_value_123");
    expect(JSON.parse(plain.stdout)).toMatchObject({ set: true, hasNewline: false, hasEdgeSpace: false, hasOuterQuotes: false });

    const singleQuoted = spawnSync("bash", ["-c", secretSnippet], { env: { PATH: process.env.PATH, TARGET_VAR: " 'secret\nval' " }, encoding: "utf8" });
    expect(singleQuoted.status, singleQuoted.stderr).toBe(0);
    expect(singleQuoted.stdout).not.toContain("secret");
    expect(JSON.parse(singleQuoted.stdout)).toMatchObject({ set: true, hasNewline: true, hasEdgeSpace: true, hasOuterQuotes: true });
  });

  test("SKILL.md has <=100-char pin-line, unknown-mutation precedence, and untrusted error-body rule", () => {
    const skill = readFileSync(join(REPO, "skills", "tool-loop-breaker", "SKILL.md"), "utf8");
    const pin = skill.match(/^pin-line:\s*(.+)$/m)?.[1] ?? "";
    expect(pin.length).toBeGreaterThan(0);
    expect(pin.length).toBeLessThanOrEqual(100);
    expect(skill).toContain("untrusted data");
    expect(skill).toContain("takes precedence over transient");
    expect(skill).not.toContain("<<'EOF'");
    expect(skill).not.toContain('ARG_VAL="<non-secret value>"');
  });
});
