import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildManifest, dirSource, manifestText } from "../../../lib/install/manifest.mjs";
import { headCommit, recordedChecks, tagCommit } from "../../release/manifest.mjs";
import { finding } from "../lib.mjs";

export const id = "release-manifest";
export const description = "with --manifest FILE, the release manifest is byte for byte what this tree builds: every included file with its executable bit, set, skill digest, commit, tag and check";

export const CODE = "GSKILLS_CHECK_MANIFEST_STALE";
const DOCS = "docs/release-manifest.md#gskills_check_manifest_stale";

export function run(ctx) {
  const file = ctx.options.manifest;
  if (!file) return [];
  const fix = "node tools/release/manifest.mjs build --root " + ctx.root + " --out <dir>   (regenerates it from this tree)";
  const say = (what) => finding(id, file, 0, CODE + ": " + what + ". Fix: " + fix + ". Docs: " + DOCS);
  if (!existsSync(resolve(file))) return [say("the manifest file is missing")];
  const raw = readFileSync(resolve(file), "utf8");
  let given;
  try { given = JSON.parse(raw); } catch (e) { return [say("the manifest is not valid JSON (" + e.message + ")")]; }
  const out = [];
  const head = headCommit(ctx.root);
  if (head === null) out.push(say("this tree has uncommitted changes or is not a git checkout, so it has no commit a manifest can name; commit the changes or check out the release commit"));
  else if (given.commit !== head) out.push(say("the manifest names commit " + (given.commit ?? "none") + ", expected " + head));
  if (head !== null && given.tag && tagCommit(ctx.root, given.tag) !== head) out.push(say("the manifest names tag " + given.tag + ", which points to " + (tagCommit(ctx.root, given.tag) ?? "nothing in this checkout") + ", expected " + head));
  if (given.checks !== null && ctx.options.only) out.push(say("the manifest records passed checks, which this run can vouch for only when every check runs; run node tools/check/run.mjs --manifest " + file + " without --only"));
  else if (given.checks !== null && JSON.stringify(given.checks) !== JSON.stringify(recordedChecks(ctx.notes.filter((n) => !n.startsWith(id + ":"))))) out.push(say("the checks the manifest records are not the checks this run passed"));
  let tree;
  try { tree = dirSource(ctx.root, { tracked: true }); } catch (e) { return [...out, say(e.message)]; }
  const want = manifestText(buildManifest(tree, { commit: given.commit ?? null, tag: given.tag ?? null, checks: given.checks ?? null }));
  if (want === raw) return out;
  const byPath = (m) => new Map((m.files ?? []).map((f) => [f.path, "sha256 " + f.sha256 + (f.executable ? " (executable)" : "")]));
  const [a, b] = [byPath(given), byPath(JSON.parse(want))];
  const changed = [...new Set([...a.keys(), ...b.keys()])].filter((p) => a.get(p) !== b.get(p)).sort();
  for (const p of changed.slice(0, 20)) out.push(say(p + " is " + (a.get(p) ?? "not listed") + " in the manifest, expected " + (b.get(p) ?? "not listed")));
  if (!changed.length || changed.length > 20) out.push(say("the manifest's bytes differ from what this tree builds" + (changed.length > 20 ? " (" + (changed.length - 20) + " more files differ)" : " (identity, sets, skill digests or formatting differ)")));
  return out;
}
