import {
  ResolverError2
} from "./chunk-zhmy5kbk.js";

// packages/core/src/resolver/paths.ts
import { join as join2, resolve, sep } from "node:path";

// packages/core/src/host.ts
import { isAbsolute, join, normalize } from "node:path";
function absoluteRoot(path) {
  if (!isAbsolute(path) || path.split(/[\\/]/).includes(".."))
    throw new Error("State root must be absolute and contain no .. segments.");
  return normalize(path);
}
function gbrainStateRoot2(env, userHome) {
  return join(absoluteRoot(env.GBRAIN_HOME?.trim() || userHome), ".gbrain");
}
function gskillsStateRoot2(env, userHome) {
  return absoluteRoot(env.GSKILLS_STATE_ROOT?.trim() || env.GSKILLS_HOME?.trim() || join(userHome, ".gskills"));
}
var INHERENTLY_PATH_ROUTED = new Set(["pi", "cursor", "gemini", "muse"]);
function effectivePathRouted2(harness, runtime) {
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

// packages/core/src/resolver/paths.ts
var CATALOG_NAME_RE2 = /^[a-z0-9][a-z0-9_-]{0,63}$/;
var CLAUDE_PLUGINS_CATALOG2 = "claude-code-plugins";
var RESERVED = new Set(["sessions", "logs"]);
function skillIndexRoot2(home) {
  return join2(home, "skill-index");
}
function validCatalogName2(name) {
  return typeof name === "string" && CATALOG_NAME_RE2.test(name) && !RESERVED.has(name);
}
function assertCatalogName2(name) {
  if (validCatalogName2(name))
    return name;
  throw new ResolverError2("skill_catalog_unknown", `Catalog names are 1-64 characters of a-z, 0-9, _ and -, starting with a letter or digit (and not "sessions" or "logs").`, { suggestion: "Pass --catalog with a name such as claude-user or openclaw-main." });
}
function catalogDir2(home, name) {
  const root = skillIndexRoot2(home);
  const dir = resolve(root, assertCatalogName2(name));
  if (!dir.startsWith(root + sep))
    throw new ResolverError2("skill_catalog_unknown", "The catalog path resolves outside the skill-index directory.", { suggestion: "Use a plain catalog name." });
  return dir;
}
var catalogFile2 = (home, name, file) => join2(catalogDir2(home, name), file);
var sessionsDir2 = (home) => join2(skillIndexRoot2(home), "sessions");
var logsDir2 = (home) => join2(skillIndexRoot2(home), "logs");

export { gbrainStateRoot2, gskillsStateRoot2, effectivePathRouted2, CATALOG_NAME_RE2, CLAUDE_PLUGINS_CATALOG2, skillIndexRoot2, validCatalogName2, assertCatalogName2, catalogDir2, catalogFile2, sessionsDir2, logsDir2 };
