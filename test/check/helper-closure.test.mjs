import { test, expect } from "bun:test";
import { run, skill } from "./_import.mjs";

const good = {
  "skills/say-hello/SKILL.md": skill("say-hello", "", "Run \x60node scripts/hello.mjs\x60 to greet.\n"),
  "skills/say-hello/scripts/hello.mjs": "import { greet } from \"../../../lib/greet.mjs\";\nimport { readFileSync } from \"node:fs\";\nconst words = readFileSync(new URL(\"./words.json\", import.meta.url));\nconsole.log(greet(words));\n",
  "skills/say-hello/scripts/words.json": "[\"hello\"]\n",
  "lib/greet.mjs": "import { join } from \"node:path\";\nconst cfg = join(import.meta.dirname, \"..\", \"config\", \"greet.json\");\nexport const greet = (w) => w;\n",
  "config/greet.json": "{}\n",
  "skills/say-hello/run.sh": "#!/bin/sh\n. ./lib.sh\nnode scripts/hello.mjs\n",
  "skills/say-hello/lib.sh": "true\n",
};

test("a closed set of helpers passes", () => {
  expect(run(good, "helper-closure")).toEqual([]);
});

test("each kind of missing reference fires", () => {
  const f = run({
    ...good,
    "skills/say-hello/scripts/hello.mjs": [
      "import { a } from \"../../../lib/missing-import.mjs\";",
      "const b = await import(\"./missing-dynamic.mjs\");",
      "const c = readFileSync(\"config/missing.json\");",
      "execSync(\"node scripts/missing-tool.mjs\");",
      "const d = join(import.meta.dirname, \"..\", \"data\", \"missing.tsv\");",
      "const e = require(\"../../../../outside.js\");",
    ].join("\n") + "\n",
    "skills/say-hello/run.sh": "source ./missing-lib.sh\n",
    "skills/say-hello/SKILL.md": skill("say-hello", "", "See \x60references/missing-guide.md\x60.\n"),
  }, "helper-closure");
  const msg = f.map((x) => x.path + ":" + x.line + " " + x.message).join("\n");
  expect(msg).toContain("scripts/hello.mjs:1 referenced file is missing from the tree: ../../../lib/missing-import.mjs");
  expect(msg).toContain("scripts/hello.mjs:2 referenced file is missing from the tree: ./missing-dynamic.mjs");
  expect(msg).toContain("scripts/hello.mjs:3 referenced file is missing from the tree: config/missing.json");
  expect(msg).toContain("scripts/hello.mjs:4 referenced file is missing from the tree: scripts/missing-tool.mjs");
  expect(msg).toContain("missing.tsv");
  expect(msg).toContain("scripts/hello.mjs:6 reference leaves the repository");
  expect(msg).toContain("run.sh:1 referenced file is missing from the tree: ./missing-lib.sh");
  expect(msg).toContain("SKILL.md:8 referenced file is missing from the tree: references/missing-guide.md");
});

test("a helper reached only through another helper is followed", () => {
  const f = run({ ...good, "lib/greet.mjs": "import \"./deeper.mjs\";\n", "lib/deeper.mjs": "import \"./deepest.mjs\";\n" }, "helper-closure");
  expect(f.map((x) => x.path + " " + x.message)).toEqual(["lib/deeper.mjs referenced file is missing from the tree: ./deepest.mjs"]);
});

test("an absolute import leaves the repository", () => {
  const f = run({ ...good, "lib/greet.mjs": "import \"/not-shipped/needed.mjs\";\nexport const greet = (w) => w;\n" }, "helper-closure");
  expect(f.map((x) => x.path + " " + x.message)).toEqual(["lib/greet.mjs reference leaves the repository: /not-shipped/needed.mjs"]);
});
