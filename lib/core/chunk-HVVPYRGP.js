import {
  openCatalogIndex,
  runTurn
} from "./chunk-HLPVRLFY.js";
import {
  readResolverSettings
} from "./chunk-DDRZS5MS.js";
import {
  catalogFile
} from "./chunk-RMTLTUJJ.js";

// dist/resolver/handle.js
import { statSync } from "node:fs";
var fileId = (path) => {
  try {
    const s = statSync(path);
    return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`;
  } catch {
    return "-";
  }
};
function openCatalog(catalogs, opts) {
  const kept = /* @__PURE__ */ new Map();
  const entryOf = /* @__PURE__ */ new WeakMap();
  let settings = null;
  const retire = (name) => {
    const e = kept.get(name);
    if (!e)
      return;
    kept.delete(name);
    e.retired = true;
    if (e.refs <= 0) {
      entryOf.delete(e.c.ix);
      e.c.ix.close();
    }
  };
  const source = {
    settings(configFile, env, harness, composeHarness) {
      const key = `${configFile}|${fileId(configFile)}|${(env ?? process.env).GSKILLS_SKILLS_NO_AUTOREBUILD}|${(env ?? process.env).GBRAIN_SKILLS_NO_AUTOREBUILD}|${harness ?? ""}|${composeHarness ?? ""}`;
      if (settings?.key !== key) {
        try {
          settings = { key, value: readResolverSettings(configFile, env, harness, composeHarness) };
        } catch (error) {
          settings = { key, error };
        }
      }
      if (settings.error !== void 0)
        throw settings.error;
      return settings.value;
    },
    open(home, name, prefix) {
      const id = `${home}|${fileId(catalogFile(home, name, "receipt.json"))}|${fileId(catalogFile(home, name, "index.bin"))}`;
      const k = kept.get(name);
      if (k?.id === id) {
        k.refs += 1;
        return k.c;
      }
      retire(name);
      const c = openCatalogIndex(home, name, prefix);
      const e = { id, c, refs: 1, retired: false };
      kept.set(name, e);
      entryOf.set(c.ix, e);
      return c;
    },
    done(opened) {
      for (const c of opened) {
        const e = entryOf.get(c.ix);
        if (!e)
          continue;
        e.refs -= 1;
        if (e.retired && e.refs <= 0) {
          entryOf.delete(e.c.ix);
          e.c.ix.close();
        }
      }
      for (const name of [...kept.keys()])
        if (!opened.some((c) => c.name === name))
          retire(name);
    }
  };
  return {
    resolve: (input, turn = {}) => runTurn(input, { ...opts, ...turn, catalogs }, source),
    close: () => {
      for (const name of [...kept.keys()])
        retire(name);
    }
  };
}

export {
  openCatalog
};
