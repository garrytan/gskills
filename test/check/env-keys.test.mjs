import { test, expect } from "bun:test";
import { run, skill, tree } from "./_import.mjs";
import { keysBySkill, isSecretEnvVar } from "../../tools/check/rules/env-keys.mjs";
import { listFiles, readText } from "../../tools/check/lib.mjs";

const DEMO_CREDS = [
  "credentials:",
  "  - provider: demo_search",
  "    kind: api_key",
  "    scopes:",
  "      - search:read",
  "    mutating: false",
  "    offline_capable: false",
  "    via: direct",
  "    env_fallback: DEMO_SEARCH_KEY",
  "  - provider: demo_shell",
  "    kind: bearer",
  "    scopes:",
  "      - shell:run",
  "    mutating: false",
  "    offline_capable: false",
  "    via: direct",
  "    env_fallback: DEMO_SHELL_TOKEN",
].join("\n") + "\n";

const files = {
  "skills/web-lookup/SKILL.md": skill("web-lookup", "env:\n  - DEMO_SEARCH_KEY\n  - DEMO_REGION\n  - DEMO_SHELL_TOKEN\n" + DEMO_CREDS),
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

test("non-string YAML env entries return findings instead of terminating the check", () => {
  const result = run({ "skills/demo/SKILL.md": skill("demo", "env: [true]\n") }, "env-keys");
  expect(result.map((f) => f.message)).toEqual(["env entries must be environment variable names"]);
});

test("an undeclared read and a stale declaration both fire", () => {
  const f = run({
    ...files,
    "skills/web-lookup/SKILL.md": skill("web-lookup", "env:\n  - DEMO_SEARCH_KEY\n  - DEMO_SHELL_TOKEN\n  - DEMO_UNUSED\n" + DEMO_CREDS),
  }, "env-keys");
  expect(f.map((x) => x.path + " " + x.message)).toEqual([
    "lib/client.mjs web-lookup reads DEMO_REGION but its SKILL.md env list does not name it",
    "skills/web-lookup/SKILL.md env lists DEMO_UNUSED but no code reachable from web-lookup reads it",
  ]);
});

test("secret-class env vars require credentials[] mapping while config vars are excluded", () => {
  expect(isSecretEnvVar("EXA_API_KEY")).toBe(true);
  expect(isSecretEnvVar("GSKILLS_STORAGE_SECRET_ACCESS_KEY")).toBe(true);
  expect(isSecretEnvVar("GSKILLS_HOME")).toBe(false);
  expect(isSecretEnvVar("BRAIN_DIR")).toBe(false);
  expect(isSecretEnvVar("RESTIC_CACHE_DIR")).toBe(false);

  const missingCred = run({
    "skills/secret-no-cred/SKILL.md": skill("secret-no-cred", "env:\n  - DEMO_API_KEY\n"),
    "skills/secret-no-cred/run.mjs": "process.env.DEMO_API_KEY;\n",
  }, "env-keys");
  expect(missingCred.some((x) => x.message.includes("secret env var DEMO_API_KEY"))).toBe(true);

  const configOnly = run({
    "skills/cfg-only/SKILL.md": skill("cfg-only", "env:\n  - GSKILLS_HOME\n  - BRAIN_DIR\n"),
    "skills/cfg-only/run.mjs": "process.env.GSKILLS_HOME; process.env.BRAIN_DIR;\n",
  }, "env-keys");
  expect(configOnly).toEqual([]);

  // Prose/CLI credentials not read by scripts are allowed without listing them in env:
  const proseOnly = run({
    "skills/prose-cred/SKILL.md": skill(
      "prose-cred",
      "credentials:\n  - provider: github\n    kind: bearer\n    scopes:\n      - repo:read\n    mutating: false\n    offline_capable: false\n    via: cli_auth\n    env_fallback: GH_TOKEN\n",
    ),
  }, "env-keys");
  expect(proseOnly).toEqual([]);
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

test("markdown doc paths in helpers or skill scripts are not walked into unrelated code for env-keys", () => {
  const f = run({
    "skills/offline-tool/SKILL.md": skill("offline-tool"),
    "skills/offline-tool/scripts/run.mjs": "import { errLink } from \"../../../lib/skill-cli.mjs\";\nconsole.log(errLink());\n",
    "lib/skill-cli.mjs": "export const errLink = () => \"lib/install/ERRORS.md#demo\";\n",
    "lib/install/ERRORS.md": "See docs/following.md for details.\n",
    "docs/following.md": "Safety diff runs lib/gate/providers.mjs.\n",
    "lib/gate/providers.mjs": "export const k = [process.env.OPENROUTER_API_KEY, process.env.GEMINI_API_KEY];\n",
  }, "env-keys");
  expect(f).toEqual([]);
});
