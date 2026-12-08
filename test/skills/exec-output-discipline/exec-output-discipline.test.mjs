import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SKILL_MD = resolve(import.meta.dir, "../../../skills/exec-output-discipline/SKILL.md");

describe("exec-output-discipline", () => {
  test("Pattern 2 captures both producer and consumer stderr and preserves non-zero PIPESTATUS", () => {
    const script = [
      "umask 077",
      'OUT=$(mktemp "${TMPDIR:-/tmp}/exec-pipe.XXXXXX") || exit 1',
      'trap "rm -f \"$OUT\"" EXIT',
      'exec 3>"$OUT"',
      '(echo "producer-err" >&2; exit 7) 2>&3 | (cat >/dev/null; echo "consumer-err" >&2) >&3 2>&3',
      'ps=("${PIPESTATUS[@]}")',
      "exec 3>&-",
      'bytes=$(wc -c <"$OUT" | tr -d " ")',
      'printf "pipestatus=%s bytes=%s\\n" "${ps[*]}" "$bytes"',
      'cat "$OUT"',
      'for s in "${ps[@]}"; do [ "$s" -ne 0 ] && exit "$s"; done',
      "exit 0",
    ].join("\n");
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
    expect(r.status).toBe(7);
    expect(r.stdout).toContain("pipestatus=7 0");
    expect(r.stdout).toContain("producer-err");
    expect(r.stdout).toContain("consumer-err");
  });

  test("Pattern 3 JSON shape inspector never prints raw secret body on malformed JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-eod-"));
    try {
      const f = join(dir, "body.txt");
      const canary = "sk-live-CANARY-SECRET-99999";
      writeFileSync(f, "<html><body>Error token=" + canary + "</body></html>");
      const probe = [
        'const fs = require("node:fs");',
        'const raw = fs.readFileSync(process.argv[1], "utf8");',
        "const trimmed = raw.trimStart();",
        'const firstByteClass = trimmed[0] === "{" ? "{" : trimmed[0] === "[" ? "[" : trimmed[0] === "<" ? "<" : trimmed.length ? "other" : "empty";',
        "try { JSON.parse(raw); console.log(JSON.stringify({ validJson: true })); } catch { console.log(JSON.stringify({ validJson: false, bytes: Buffer.byteLength(raw), firstByteClass })); process.exit(1); }",
      ].join("\n");
      const r = spawnSync(process.execPath, ["-e", probe, f], { encoding: "utf8" });
      expect(r.status).toBe(1);
      const parsed = JSON.parse(r.stdout.trim());
      expect(parsed.validJson).toBe(false);
      expect(parsed.firstByteClass).toBe("<");
      expect(r.stdout + r.stderr).not.toContain(canary);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SKILL.md documents private umask 077 capture, byte bounds, and Windows Node fallback", () => {
    const text = readFileSync(SKILL_MD, "utf8");
    expect(text).toContain("umask 077");
    expect(text).toContain("PIPESTATUS");
    expect(text).toContain("tail -c 4096");
    expect(text).toContain("spawnSync");
  });
});
