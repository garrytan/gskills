import { test, expect } from "bun:test";
import { run, warnings } from "./_import.mjs";

test("links to files that exist pass, and external links and anchors are ignored", () => {
  const files = { "README.md": "[docs](docs/guide.md) [site](https://example.com) [top](#top) [folder](docs/)\n\n[ref]: docs/guide.md\n", "docs/guide.md": "[back](../README.md#intro)\n\n\x60\x60\x60\n[not a link](nowhere.md)\n\x60\x60\x60\n" };
  expect(run(files, "link-closure")).toEqual([]);
  expect(warnings(files, "link-closure")).toEqual([]);
});

test("broken and escaping links fire", () => {
  const files = { "README.md": "[gone](docs/missing.md)\n![img](img/missing.png)\n[up](../../outside.md)\n\n[ref]: docs/also-missing.md\n" };
  const f = [...run(files, "link-closure"), ...warnings(files, "link-closure")].sort((a, b) => a.line - b.line);
  expect(f.map((x) => x.line + " " + x.message)).toEqual([
    "1 link target does not exist: docs/missing.md",
    "2 link target does not exist: img/missing.png",
    "3 link leaves the repository: ../../outside.md",
    "5 link target does not exist: docs/also-missing.md",
  ]);
});
