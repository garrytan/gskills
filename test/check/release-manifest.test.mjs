import { test, expect } from "bun:test";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tree, check, CONTRACT, skill } from "./_import.mjs";
import { commitAll, REPO, whichReal } from "../install/helpers.mjs";
import { buildManifest, dirSource, manifestText, renderManifest } from "../../lib/install/manifest.mjs";
import { build, headCommit } from "../../tools/release/manifest.mjs";

const SETS = JSON.stringify({ schema_version: 1, sets: { default: { description: "Every install.", skills: ["demo"] }, extra: { description: "An optional set.", skills: ["opt"] } } });
const files = () => ({ "gskills.json": CONTRACT, "sets.json": SETS, "skills/demo/SKILL.md": skill("demo"), "skills/opt/SKILL.md": skill("opt"), "lib/x.mjs": "export {};\n" });
const findings = (root, manifest) => check(root, { only: ["release-manifest"], manifest }).findings;
const said = (root, manifest) => findings(root, manifest).map((f) => f.message).join("\n");
const DIRTY = "this tree has uncommitted changes or is not a git checkout";

// A committed tree and, beside it, the manifest a release build would write for it.
function withManifest() {
  const root = tree(files());
  const commit = commitAll(root);
  const file = join(root, "gskills-manifest.json");
  writeFileSync(file, manifestText(buildManifest(dirSource(root, { tracked: true }), { commit })));
  return { root, file, commit };
}

test("the rule does nothing unless a manifest is named", () => {
  expect(findings(tree(files()))).toEqual([]);
});

test("a manifest built from this tree passes", () => {
  const { root, file } = withManifest();
  expect(findings(root, file)).toEqual([]);
});

test("a changed file makes the manifest stale, naming the file, both digests and the command that regenerates it", () => {
  const { root, file } = withManifest();
  appendFileSync(join(root, "skills/demo/SKILL.md"), "\nmore\n");
  const f = findings(root, file);
  expect(f.every((x) => x.rule === "release-manifest")).toBe(true);
  const msg = f.map((x) => x.message).join("\n");
  expect(msg).toContain(DIRTY);
  expect(msg).toContain("GSKILLS_CHECK_MANIFEST_STALE: skills/demo/SKILL.md is sha256 ");
  expect(msg).toContain(", expected sha256 ");
  expect(msg).toContain("node tools/release/manifest.mjs build --root " + root + " --out <dir>");
  expect(msg).toContain("docs/release-manifest.md#gskills_check_manifest_stale");
});

test("a manifest with no commit fails on a tree with uncommitted changes, even when its files match", () => {
  const root = tree(files());
  commitAll(root);
  writeFileSync(join(root, "lib/x.mjs"), "export const changed = 1;\n");
  const file = join(root, "gskills-manifest.json");
  writeFileSync(file, manifestText(buildManifest(dirSource(root, { tracked: true }), { commit: null })));
  const f = findings(root, file);
  expect(f.length).toBe(1);
  expect(f[0].message).toContain(DIRTY);
});

test("a folder git cannot list fails the check and the release build instead of listing ignored files", () => {
  const root = tree({ ...files(), ".env": "TOKEN=not-a-real-one\n" });
  const file = join(mkdtempSync(join(tmpdir(), "gskills-m-")), "gskills-manifest.json");
  writeFileSync(file, manifestText(buildManifest(dirSource(root), { commit: null })));
  expect(said(root, file)).toContain("git could not list the files it tracks");
  const r = build({ root, checks: false });
  expect(r.error).toBe("GSKILLS_RELEASE_NOT_A_CHECKOUT");
  expect(r.manifest).toBeUndefined();
});

test("a new file, a missing manifest and an unreadable one are each reported", () => {
  const { root, file, commit } = withManifest();
  writeFileSync(join(root, "lib/y.mjs"), "export {};\n");
  const head = commitAll(root, "add y");
  const msg = said(root, file);
  expect(msg).toContain("lib/y.mjs is not listed in the manifest");
  expect(msg).toContain("the manifest names commit " + commit + ", expected " + head);
  expect(said(root, join(root, "nope.json"))).toContain("the manifest file is missing");
  writeFileSync(file, "{");
  expect(said(root, file)).toContain("the manifest is not valid JSON");
});

test("a changed set or skill digest with the same files still fails on the manifest's own sha256", () => {
  const { root, file } = withManifest();
  const m = JSON.parse(readFileSync(file, "utf8"));
  m.skills[0].set = "other";
  writeFileSync(file, manifestText(m));
  const f = findings(root, file);
  expect(f.length).toBe(1);
  expect(f[0].message).toContain("the manifest's bytes differ from what this tree builds");
});

test("a reformatted manifest, a lost executable bit, a forged commit and forged checks each fail", () => {
  const { root, file, commit } = withManifest();
  const text = readFileSync(file, "utf8");
  writeFileSync(file, JSON.stringify(JSON.parse(text)));
  expect(said(root, file)).toContain("the manifest's bytes differ");
  writeFileSync(file, text);
  chmodSync(join(root, "lib/x.mjs"), 0o755);
  expect(said(root, file)).toContain("lib/x.mjs is sha256 ");
  expect(said(root, file)).toContain("(executable)");
  chmodSync(join(root, "lib/x.mjs"), 0o644);
  const m = JSON.parse(text);
  writeFileSync(file, manifestText({ ...m, commit: "c".repeat(40) }));
  expect(said(root, file)).toContain("the manifest names commit " + "c".repeat(40) + ", expected " + commit);
  writeFileSync(file, manifestText({ ...m, checks: [{ id: "contract", result: "passed" }] }));
  expect(said(root, file)).toContain("can vouch for only when every check runs");
  expect(check(root, { manifest: file }).findings.map((f) => f.message).join("\n")).toContain("the checks the manifest records are not the checks this run passed");
});

test.skipIf(!whichReal("gbrain") || headCommit(REPO) === null)("a release build of this repository records every check it ran, and a full check run vouches for them", () => {
  const { manifest, error } = build({ root: REPO, checks: true });
  expect(error).toBeUndefined();
  expect(manifest.checks.map((c) => c.id)).not.toContain("release-manifest");
  expect(manifest.checks.every((c) => c.result === "passed")).toBe(true);
  const file = join(tree({}), "gskills-manifest.json");
  writeFileSync(file, manifestText(manifest));
  expect(check(REPO, { manifest: file }).findings).toEqual([]);
}, 90_000);

test("the release build writes nothing when a public check fails or --commit is not the tree, and records only the checks it ran", () => {
  const bad = tree({ ...files(), "skills/opt/SKILL.md": "no frontmatter\n" });
  commitAll(bad);
  const refused = build({ root: bad, checks: true });
  expect(refused.error).toBe("GSKILLS_RELEASE_CHECKS_FAILED");
  expect(refused.findings.length).toBeGreaterThan(0);
  expect(refused.manifest).toBeUndefined();
  const root = tree(files());
  const head = commitAll(root);
  expect(build({ root, commit: "b".repeat(40), checks: false }).error).toBe("GSKILLS_RELEASE_COMMIT_MISMATCH");
  const { manifest } = build({ root, tag: "v1.2.3", checks: false });
  expect(manifest).toMatchObject({ commit: head, tag: "v1.2.3", checks: null });
  expect(manifest.files.map((f) => f.path)).toEqual(["gskills.json", "lib/x.mjs", "sets.json", "skills/demo/SKILL.md", "skills/opt/SKILL.md"]);
  expect(renderManifest(manifest)).toContain("| demo | default |");
});

test("the generated page says what the evaluated-input digest covers and what it leaves out", () => {
  const root = tree(files());
  commitAll(root);
  const page = renderManifest(build({ root, checks: false }).manifest);
  expect(page).toContain("covers the skill folder, the installer runtime, the GBrain version the release needs and the test cases of that skill");
  expect(page).toContain("does not cover benchmark rows or the other skills in the catalog");
  expect(page).not.toContain("anything an eval result");
});
