import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { check } from "../../tools/check/run.mjs";

// Seeded values are split into parts so this file never holds a value the checks would flag.
export const seed = (...parts) => parts.join("");

export function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "gskills-check-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

export const CONTRACT = JSON.stringify({ name: "gskills", requires: { gbrain: { floor: "first stable release with the needed change", version: "0.60.761.0", tag: "v0.60.761.0", channel: "pre-release", includes: ["https://github.com/garrytan/gbrain/pull/10008"] } } });

export function skill(name, extra = "", body = "# Demo\n\nSays hello.\n") {
  const mut = /(?:^|\n)mutating\s*:/.test(extra) ? "" : "mutating: false\n";
  return "---\nname: " + name + "\ndescription: Says hello to the user in a friendly way.\ntriggers: [\"say hello\"]\n" + mut + extra + "---\n\n" + body;
}

export function run(files, rule, options = {}) {
  const root = tree({ "gskills.json": CONTRACT, ...files });
  return check(root, { only: [rule], ...options }).findings;
}

export function warnings(files, rule, options = {}) {
  const root = tree({ "gskills.json": CONTRACT, ...files });
  return check(root, { only: [rule], ...options }).warnings;
}

export const rules = (findings) => findings.map((f) => f.rule);
