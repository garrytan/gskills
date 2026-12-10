import {
  ResolverError
} from "./chunk-OK4363PQ.js";

// dist/host.js
import { isAbsolute, join, normalize } from "node:path";
function absoluteRoot(path) {
  if (!isAbsolute(path) || path.split(/[\\/]/).includes(".."))
    throw new Error("State root must be absolute and contain no .. segments.");
  return normalize(path);
}
function gbrainStateRoot(env, userHome) {
  return join(absoluteRoot(env.GBRAIN_HOME?.trim() || userHome), ".gbrain");
}
function gskillsStateRoot(env, userHome) {
  return absoluteRoot(env.GSKILLS_STATE_ROOT?.trim() || env.GSKILLS_HOME?.trim() || join(userHome, ".gskills"));
}
var INHERENTLY_PATH_ROUTED = /* @__PURE__ */ new Set(["codex", "pi", "cursor", "gemini", "muse"]);
function effectivePathRouted(harness, runtime) {
  if (harness && INHERENTLY_PATH_ROUTED.has(harness))
    return true;
  if (!runtime)
    return false;
  if (runtime.pathRouted === true)
    return true;
  if (harness === "hermes" && runtime.hermesPathRouted === true)
    return true;
  return false;
}

// dist/resolver/paths.js
import { join as join2, resolve, sep } from "node:path";
var CATALOG_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
var CLAUDE_PLUGINS_CATALOG = "claude-code-plugins";
var RESERVED = /* @__PURE__ */ new Set(["sessions", "logs"]);
function skillIndexRoot(home) {
  return join2(home, "skill-index");
}
function validCatalogName(name) {
  return typeof name === "string" && CATALOG_NAME_RE.test(name) && !RESERVED.has(name);
}
function assertCatalogName(name) {
  if (validCatalogName(name))
    return name;
  throw new ResolverError("skill_catalog_unknown", `Catalog names are 1-64 characters of a-z, 0-9, _ and -, starting with a letter or digit (and not "sessions" or "logs").`, { suggestion: "Pass --catalog with a name such as claude-user or openclaw-main." });
}
function catalogDir(home, name) {
  const root = skillIndexRoot(home);
  const dir = resolve(root, assertCatalogName(name));
  if (!dir.startsWith(root + sep))
    throw new ResolverError("skill_catalog_unknown", "The catalog path resolves outside the skill-index directory.", { suggestion: "Use a plain catalog name." });
  return dir;
}
var catalogFile = (home, name, file) => join2(catalogDir(home, name), file);
var sessionsDir = (home) => join2(skillIndexRoot(home), "sessions");
var logsDir = (home) => join2(skillIndexRoot(home), "logs");

export {
  gbrainStateRoot,
  gskillsStateRoot,
  effectivePathRouted,
  CATALOG_NAME_RE,
  CLAUDE_PLUGINS_CATALOG,
  skillIndexRoot,
  validCatalogName,
  assertCatalogName,
  catalogDir,
  catalogFile,
  sessionsDir,
  logsDir
};
