import {
  readDirSources,
  readJsonSource
} from "./chunk-XP5OFCLS.js";
import "./chunk-V7HHWAGB.js";
import "./chunk-ECPT6YUX.js";
import "./chunk-UPOZWWT2.js";
import "./chunk-TAJTC4PK.js";
import "./chunk-KHFIKT6P.js";
import "./chunk-B4ZKPO7F.js";
import "./chunk-3P36CTXW.js";
import "./chunk-DJ35NZBS.js";

// dist/packs.js
import { readFileSync } from "node:fs";
import { join } from "node:path";
var object = (x) => !!x && typeof x === "object" && !Array.isArray(x);
var strings = (x) => Array.isArray(x) && x.every((s) => typeof s === "string") && new Set(x).size === x.length;
function check(condition) {
  if (!condition)
    throw new Error("Invalid or inconsistent skill pack manifests.");
}
function readPackManifests(root) {
  const read = (name) => {
    const doc = JSON.parse(readFileSync(join(root, "packs", name + ".json"), "utf8"));
    check(object(doc) && doc.schema_version === 1 && doc.default_pack === "core" && doc.routing === "explicit-opt-in" && object(doc.packs));
    return { ...doc, packs: doc.packs };
  };
  const registry = read("skill-packs"), optIn = read("opt-in-manifest");
  check(object(registry.packs.core) && registry.packs.core.default === true && object(registry.packs.full));
  const includes = registry.packs.full.includes_packs;
  check(strings(includes) && includes.length === Object.keys(registry.packs).length - 1);
  check(strings(registry.packs.core.skills));
  const core = new Set(registry.packs.core.skills);
  const expected = /* @__PURE__ */ new Map();
  for (const [key, pack] of Object.entries(registry.packs)) {
    check(object(pack) && typeof pack.description === "string");
    if (key === "full")
      continue;
    check(includes.includes(key) && strings(pack.skills));
    if (key === "core") {
      check(JSON.stringify(optIn.core_skills) === JSON.stringify(pack.skills));
      continue;
    }
    const other = optIn.packs[key];
    check(object(other) && typeof other.description === "string" && other.count === pack.skills.length && JSON.stringify(other.skills) === JSON.stringify(pack.skills));
    for (const name of pack.skills) {
      check(!core.has(name) && !expected.has(name));
      expected.set(name, key);
    }
  }
  check(optIn.source === "garrytan/gstack" && Object.keys(optIn.packs).length === includes.length - 1 && Array.isArray(optIn.skills));
  for (const skill of optIn.skills) {
    check(object(skill) && typeof skill.name === "string" && typeof skill.pack === "string" && typeof skill.dir === "string" && /^[a-zA-Z0-9_-]+$/.test(skill.dir) && (skill.path === skill.dir + "/SKILL.md" || skill.path === skill.dir + "/SKILL.md.tmpl") && skill.template_path === skill.dir + "/SKILL.md.tmpl" && expected.get(skill.dir) === skill.pack && ["description", "dir", "path", "template_path"].every((k) => typeof skill[k] === "string"));
    expected.delete(skill.dir);
  }
  check(expected.size === 0);
  return { registry, optIn };
}
var PackManifestReader = { read: readPackManifests };
export {
  PackManifestReader,
  readDirSources,
  readJsonSource,
  readPackManifests
};
