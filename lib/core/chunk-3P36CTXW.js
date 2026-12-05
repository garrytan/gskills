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

export {
  gbrainStateRoot,
  gskillsStateRoot
};
