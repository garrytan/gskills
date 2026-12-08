import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..", "..");

describe("missed-message-recovery", () => {
  test("Step 2 user-role JSONL scan matches only user turns and ignores tool/assistant blobs", () => {
    const dir = mkdtempSync(join(tmpdir(), "mmr-test-"));
    try {
      const fakeHome = join(dir, "home");
      const sessDir = join(fakeHome, ".codex", "sessions");
      mkdirSync(sessDir, { recursive: true });
      writeFileSync(join(sessDir, "chat.jsonl"), [
        JSON.stringify({ role: "assistant", content: "needle-word in assistant text" }),
        JSON.stringify({ role: "tool", content: "needle-word in tool output" }),
        JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "needle-word inside claude tool_result" }] } }),
        JSON.stringify({ role: "user", timestamp: "2026-04-12T10:00:00Z", content: "Please check needle-word before lunch" }),
        JSON.stringify({ type: "response_item", payload: { role: "user", content: [{ type: "input_text", text: "Codex rollout needle-word follow-up" }] } }),
      ].join("\n") + "\n");
      const needleFile = join(dir, "needle.txt");
      writeFileSync(needleFile, "needle-word", "utf8");

      const skill = readFileSync(join(REPO, "skills", "missed-message-recovery", "SKILL.md"), "utf8");
      const blocks = [...skill.matchAll(/```bash\n([\s\S]*?)\n```/g)].map((m) => m[1]);
      const step2Cmd = blocks[0].replace('"<path-to-needle-file>"', '"$1"');
      const r = spawnSync("bash", ["-c", step2Cmd, "_", needleFile], { env: { PATH: process.env.PATH, HOME: fakeHome }, encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.ok).toBe(true);
      expect(out.hits).toHaveLength(2);
      expect(out.truncated).toBe(false);
      expect(out.total_hits).toBe(2);
      // Reverse line order returns the most recent turn in the session first
      expect(out.hits[0].line).toBe(5);
      expect(out.hits[0].preview).toContain("Codex rollout needle-word");
      expect(out.hits[1].line).toBe(4);
      expect(out.hits[1].preview).toContain("Please check needle-word");

      // Empty needle returns zero hits instead of matching every turn
      writeFileSync(needleFile, "   \n", "utf8");
      const rEmpty = spawnSync("bash", ["-c", step2Cmd, "_", needleFile], { env: { PATH: process.env.PATH, HOME: fakeHome }, encoding: "utf8" });
      expect(rEmpty.status).toBe(0);
      expect(JSON.parse(rEmpty.stdout).hits).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SKILL.md gates BOTH Step 2 and Step 3 as OWNER-ONLY so shared threads never leak private logs or brain pages", () => {
    const skill = readFileSync(join(REPO, "skills", "missed-message-recovery", "SKILL.md"), "utf8");
    expect(skill).toContain("## Step 2 — Check local CLI session transcripts if compacted or split (OWNER-ONLY)");
    expect(skill).toContain("## Step 3 — Optional GBrain cross-channel check (OWNER-ONLY)");
    expect(skill).toContain("skip both Step 2 and Step 3");
  });
});
