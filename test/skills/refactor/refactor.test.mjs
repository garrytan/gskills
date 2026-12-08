import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplicates, functions, scan } from "../../../skills/refactor/scripts/scan.mjs";

const body = (n, tag) => Array.from({ length: n }, (_, i) => "  total += compute(" + tag + ", " + i + ");").join("\n");

describe("refactor", () => {
  test("finds functions and their length in brace languages and Python", () => {
    const js = ["export function alpha(a) {", body(4, "a"), "}", "const beta = async (x) => {", "  if (x) {", "    return 1;", "  }", "  return 2;", "};", "if (ready) {", "  go();", "}"].join("\n");
    expect(functions(js, ".js")).toEqual([{ name: "alpha", line: 1, lines: 6 }, { name: "beta", line: 7, lines: 6 }]);
    const py = ["def one(a):", "    x = 1", "", "    return x", "def two():", "    pass"].join("\n");
    expect(functions(py, ".py")).toEqual([{ name: "one", line: 1, lines: 4 }, { name: "two", line: 5, lines: 2 }]);
  });

  test("reports a copied block once, at its full length, across files", () => {
    const block = body(8, "same");
    const r = duplicates([{ path: "a.js", text: "function a() {\n" + block + "\n}\n" }, { path: "b.js", text: "// other\nfunction b() {\n" + block + "\n}\n" }]);
    expect(r).toEqual([{ lines: 8, first: "a.js:2-9", second: "b.js:3-10" }]);
    expect(duplicates([{ path: "c.js", text: body(8, "x") }, { path: "d.js", text: body(8, "y") }])).toEqual([]);
  });

  test("scans a folder and skips dependencies and build output", () => {
    const dir = mkdtempSync(join(tmpdir(), "rf-"));
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, "node_modules", "lib"), { recursive: true });
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "src", "big.js"), "function big() {\n" + body(30, "b") + "\n}\n");
    writeFileSync(join(dir, "src", "small.ts"), "export const s = (n: number) => {\n  return n;\n};\n");
    writeFileSync(join(dir, "node_modules", "lib", "x.js"), body(200, "dep"));
    writeFileSync(join(dir, "dist", "out.js"), body(200, "built"));
    writeFileSync(join(dir, "notes.md"), "not code");
    const r = scan(dir, { top: 5 });
    expect(r.files_scanned).toBe(2);
    expect(r.largest_files[0]).toEqual({ file: "src/big.js", lines: 33 });
    expect(r.longest_functions[0]).toEqual({ function: "big", at: "src/big.js:1", lines: 32 });
    expect(r.duplicate_blocks).toEqual([]);
    // Finds multiple disjoint duplicate blocks at same offset and typed-return/Ruby/Kotlin functions
    const blkA = body(6, "one"), blkB = body(6, "two");
    const dups = duplicates([
      { path: "x.js", text: blkA + "\nconst sepA = 1;\n" + blkB + "\n" },
      { path: "y.js", text: blkA + "\nconst sepB = 2;\n" + blkB + "\n" },
    ]);
    expect(dups.length).toBe(2);
    expect(functions("public void greet(int n) {\n  System.out.println(n);\n}", ".java")[0].name).toBe("greet");
    expect(functions("def hello(x)\n  puts x\nend", ".rb")[0].name).toBe("hello");
    expect(functions("fun run(x: Int) {\n  println(x)\n}", ".kt")[0].name).toBe("run");
  });
});
