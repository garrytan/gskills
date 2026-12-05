import { test, expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { tree, check, CONTRACT } from "./_import.mjs";
import { pickCommit } from "../../tools/check/rules/action-pins.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const [A, B, C] = ["a", "b", "c"].map((x) => x.repeat(40));
const wf = (uses) => "name: demo\non: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n" + uses.map((u) => "      - uses: " + u + "\n").join("");
const run = (files, lookupCommit = () => null) => check(tree({ "gskills.json": CONTRACT, ...files }), { only: ["action-pins"], lookupCommit }).findings;

test("an action pinned by a full commit with its version passes", () => {
  expect(run({ ".github/workflows/a.yml": wf(["actions/checkout@" + SHA + " # v4.4.0", "./.github/actions/local", "docker://alpine:3"]) })).toEqual([]);
});

test("an action pinned by tag fails with the code, the actual tag and the commit to pin", () => {
  const asked = [];
  const f = run({ ".github/workflows/a.yml": wf(["actions/checkout@" + SHA + " # v4.4.0", "oven-sh/setup-bun@v2"]) }, (repo, ref) => { asked.push(repo + "@" + ref); return SHA; });
  expect(asked).toEqual(["oven-sh/setup-bun@v2"]);
  expect(f.length).toBe(1);
  expect(f[0].path).toBe(".github/workflows/a.yml");
  expect(f[0].line).toBe(8);
  expect(f[0].message).toContain("GSKILLS_CHECK_ACTION_NOT_PINNED");
  expect(f[0].message).toContain('pinned by "v2"; expected a 40-character commit');
  expect(f[0].message).toContain("Fix: uses: oven-sh/setup-bun@" + SHA + " # v2");
});

test("a commit pin without a version comment fails with its own code", () => {
  const f = run({ ".github/workflows/a.yml": wf(["actions/checkout@" + SHA]) });
  expect(f.length).toBe(1);
  expect(f[0].message).toContain("GSKILLS_CHECK_ACTION_VERSION_MISSING");
});

test("when the commit can't be looked up, the fix names the command that finds it", () => {
  const f = run({ ".github/actions/setup/action.yml": "runs:\n  using: composite\n  steps:\n    - uses: actions/setup-node@main\n" });
  expect(f.length).toBe(1);
  expect(f[0].message).toContain("git ls-remote https://github.com/actions/setup-node.git 'refs/tags/main^{}' 'refs/tags/main' 'refs/heads/main'");
});

test("a reference with shell characters gets no runnable command and no lookup", () => {
  const f = run({ ".github/workflows/a.yml": wf(["actions/checkout@v4;touch$(x)"]) }, () => { throw new Error("no lookup expected"); });
  expect(f.length).toBe(1);
  expect(f[0].message).toContain("GSKILLS_CHECK_ACTION_NOT_PINNED");
  expect(f[0].message).not.toContain("git ls-remote");
});

test("each action is looked up once, and lookups stop after one fails", () => {
  const asked = [];
  const f = run({ ".github/workflows/a.yml": wf(["actions/checkout@v4", "actions/checkout@v4", "oven-sh/setup-bun@v2"]) }, (repo, ref) => { asked.push(repo + "@" + ref); return null; });
  expect(f.length).toBe(3);
  expect(asked).toEqual(["actions/checkout@v4"]);
});

test("a sub-path action is looked up in its repository", () => {
  const asked = [];
  run({ ".github/workflows/a.yml": wf(["github/codeql-action/init@v3"]) }, (repo, ref) => { asked.push(repo + "@" + ref); return null; });
  expect(asked).toEqual(["github/codeql-action@v3"]);
});

test("quoted keys, flow mappings and composite actions outside .github are read", () => {
  const f = run({
    ".github/workflows/a.yml": "jobs:\n  a:\n    steps:\n      - \"uses\": actions/checkout@v4\n      - { name: x, uses: actions/setup-node@v4 }\n",
    "ci/setup/action.yaml": "runs:\n  using: composite\n  steps:\n    - uses: oven-sh/setup-bun@v2\n",
  });
  expect(f.map((x) => x.path + ":" + x.line)).toEqual([".github/workflows/a.yml:4", ".github/workflows/a.yml:5", "ci/setup/action.yaml:4"]);
});

test("text inside a run block is not an action", () => {
  const f = run({ ".github/workflows/a.yml": "jobs:\n  a:\n    steps:\n      - run: |\n          cat <<EOF > x.yml\n          uses: actions/checkout@v4\n          EOF\n      - uses: actions/checkout@v4\n" });
  expect(f.map((x) => x.line)).toEqual([8]);
});

test("ls-remote output resolves to the peeled commit, then a tag, then a branch", () => {
  expect(pickCommit(A + "\trefs/tags/v4\n" + C + "\trefs/tags/v4^{}\n", "v4")).toBe(C);
  expect(pickCommit(B + "\trefs/heads/v4\n" + A + "\trefs/tags/v4\n", "v4")).toBe(A);
  expect(pickCommit(B + "\trefs/heads/main\n", "main")).toBe(B);
  expect(pickCommit(A + "\trefs/tags/v40\n", "v4")).toBe(null);
  expect(pickCommit("", "v4")).toBe(null);
});

test("every workflow in this repository pins its actions by commit", () => {
  const dir = new URL("../../.github/workflows/", import.meta.url);
  const files = Object.fromEntries(readdirSync(dir).map((n) => [".github/workflows/" + n, readFileSync(new URL(n, dir), "utf8")]));
  expect(run(files, () => { throw new Error("no lookup expected"); })).toEqual([]);
});
