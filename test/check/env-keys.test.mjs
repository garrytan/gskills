import { test, expect } from "bun:test";
import { run, skill, tree } from "./_import.mjs";
import { keysBySkill } from "../../tools/check/rules/env-keys.mjs";
import { listFiles, readText } from "../../tools/check/lib.mjs";

const files = {
  "skills/web-lookup/SKILL.md": skill("web-lookup", "env:\n  - DEMO_SEARCH_KEY\n  - DEMO_REGION\n  - DEMO_SHELL_TOKEN\n"),
  "skills/web-lookup/scripts/search.mjs": "import { client } from \"../../../lib/client.mjs\";\nconst key = process.env.DEMO_SEARCH_KEY;\nconst home = process.env.HOME;\n",
  "lib/client.mjs": "export const client = () => process.env[\"DEMO_REGION\"];\n",
  "skills/web-lookup/run.sh": "#!/bin/sh\nLOCAL_VAR=1\necho \"$LOCAL_VAR $" + "{DEMO_SHELL_TOKEN}\"\n",
};

test("keys are read from the skill's code and the helpers it reaches", () => {
  const root = tree(files);
  const ctx = { root, files: listFiles(root), options: {}, notes: [], text: (r) => readText(root, r) };
  const names = [...new Set(keysBySkill(ctx)["web-lookup"].map((r) => r.name))].sort();
  expect(names).toEqual(["DEMO_REGION", "DEMO_SEARCH_KEY", "DEMO_SHELL_TOKEN"]);
});

test("a declared list that matches the code passes", () => {
  expect(run(files, "env-keys")).toEqual([]);
});

test("an undeclared read and a stale declaration both fire", () => {
  const f = run({
    ...files,
    "skills/web-lookup/SKILL.md": skill("web-lookup", "env:\n  - DEMO_SEARCH_KEY\n  - DEMO_SHELL_TOKEN\n  - DEMO_UNUSED\n"),
  }, "env-keys");
  expect(f.map((x) => x.path + " " + x.message)).toEqual([
    "lib/client.mjs web-lookup reads DEMO_REGION but its SKILL.md env list does not name it",
    "skills/web-lookup/SKILL.md env lists DEMO_UNUSED but no code reachable from web-lookup reads it",
  ]);
});

test("Python and destructured reads are found", () => {
  const f = run({
    "skills/py-skill/SKILL.md": skill("py-skill"),
    "skills/py-skill/tool.py": "import os\nkey = os.environ.get(\"DEMO_PY_KEY\")\n",
    "skills/py-skill/tool.mjs": "const { DEMO_A, DEMO_B: b } = process.env;\n",
  }, "env-keys");
  expect(f.map((x) => x.message.split(" ")[2]).sort()).toEqual(["DEMO_A", "DEMO_B", "DEMO_PY_KEY"]);
});

test("a shell assignment that reads its own name from the environment counts as a read", () => {
  const f = run({
    "skills/shell-skill/SKILL.md": skill("shell-skill"),
    "skills/shell-skill/run.sh": "#!/bin/sh\nDEMO_API_KEY=\"$" + "{DEMO_API_KEY:?required}\"\ncurl -H \"key: $DEMO_API_KEY\"\n",
  }, "env-keys");
  expect(f.map((x) => x.message)).toEqual(["shell-skill reads DEMO_API_KEY but its SKILL.md env list does not name it"]);
});
