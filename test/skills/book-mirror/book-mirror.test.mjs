import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "../../../skills/book-mirror/scripts/render-pdf.mjs";

const WS = resolve("skills/book-mirror/scripts/workspace.py");
const RENDER = resolve("skills/book-mirror/scripts/render-pdf.mjs");

describe("book-mirror workspace.py and render-pdf.mjs", () => {
  test("workspace.py init/cleanup succeeds and refuses tampered, symlinked, outside, or wrong-mode workspaces", () => {
    const fakeTmp = mkdtempSync(join(tmpdir(), "bm-tmp-"));
    const outside = mkdtempSync(join(tmpdir(), "bm-out-"));
    const env = { ...process.env, TMPDIR: fakeTmp };
    try {
      const init = spawnSync("python3", [WS, "init", "--slug", "demo-book"], { env, encoding: "utf8" });
      expect(init.status).toBe(0);
      const { work_dir: workDir } = JSON.parse(init.stdout);
      expect(existsSync(workDir)).toBe(true);

      // Wrong slug marker refused
      const wrongSlug = spawnSync("python3", [WS, "cleanup", "--slug", "other-book", "--work-dir", workDir], { env, encoding: "utf8" });
      expect(wrongSlug.status).not.toBe(0);
      expect(existsSync(workDir)).toBe(true);

      // Mode 0755 refused
      chmodSync(workDir, 0o755);
      const badMode = spawnSync("python3", [WS, "cleanup", "--slug", "demo-book", "--work-dir", workDir], { env, encoding: "utf8" });
      expect(badMode.status).not.toBe(0);
      chmodSync(workDir, 0o700);

      // Symlinked workspace refused
      const linkPath = join(fakeTmp, "link-ws");
      symlinkSync(outside, linkPath);
      const symRes = spawnSync("python3", [WS, "cleanup", "--slug", "demo-book", "--work-dir", linkPath], { env, encoding: "utf8" });
      expect(symRes.status).not.toBe(0);
      expect(existsSync(outside)).toBe(true);

      // Outside TMPDIR refused
      const outRes = spawnSync("python3", [WS, "cleanup", "--slug", "demo-book", "--work-dir", outside], { env, encoding: "utf8" });
      expect(outRes.status).not.toBe(0);
      expect(existsSync(outside)).toBe(true);

      // Renumber refuses when .renum-*.tmp leftovers exist
      const chDir = join(workDir, "chapters");
      mkdirSync(chDir, { recursive: true });
      writeFileSync(join(chDir, ".renum-001.tmp"), "leftover");
      const renRes = spawnSync("python3", [WS, "renumber", "--slug", "demo-book", "--work-dir", workDir], { env, encoding: "utf8" });
      expect(renRes.status).not.toBe(0);

      // Valid cleanup succeeds
      const okClean = spawnSync("python3", [WS, "cleanup", "--slug", "demo-book", "--work-dir", workDir], { env, encoding: "utf8" });
      expect(okClean.status).toBe(0);
      expect(existsSync(workDir)).toBe(false);
    } finally {
      rmSync(fakeTmp, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("render-pdf.mjs parseArgs rejects non-.pdf or unknown flags and refuses overwriting without --overwrite", () => {
    expect(() => parseArgs(["in.md", "out.txt"])).toThrow(/usage/);
    expect(() => parseArgs(["--bogus", "in.md", "out.pdf"])).toThrow(/unknown option/);
    expect(parseArgs(["in.md", "out.pdf", "--overwrite"])).toEqual({ input: "in.md", output: "out.pdf", overwrite: true });

    const dir = mkdtempSync(join(tmpdir(), "bm-pdf-"));
    try {
      const md = join(dir, "book.md");
      const pdf = join(dir, "book.pdf");
      writeFileSync(md, "# Book\nHello\n");
      writeFileSync(pdf, "existing-pdf");
      const r = spawnSync(process.execPath, [RENDER, md, pdf], { encoding: "utf8" });
      expect(r.status).toBe(1);
      expect(readFileSync(pdf, "utf8")).toBe("existing-pdf");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
