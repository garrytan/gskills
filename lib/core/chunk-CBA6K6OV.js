import {
  openCatalogIndex,
  runTurn
} from "./chunk-ZAJHS2CJ.js";
import {
  createRevocationWatcher,
  readResolverSettings
} from "./chunk-KONJKHS3.js";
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
  const revWatchers = /* @__PURE__ */ new Map();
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
    settings(configFile, env, harness, composeHarness, cliApplicability) {
      const e = env ?? process.env;
      const key = `${configFile}|${fileId(configFile)}|${e.GSKILLS_SKILLS_NO_AUTOREBUILD ?? ""}|${e.GBRAIN_SKILLS_NO_AUTOREBUILD ?? ""}|${e.GSKILLS_APPLICABILITY_LAYER ?? ""}|${e.GBRAIN_APPLICABILITY_LAYER ?? ""}|${e.GSKILLS_STRUCTURAL_DISAMBIGUATOR ?? ""}|${harness ?? ""}|${composeHarness ?? ""}|${String(cliApplicability ?? "")}`;
      if (settings?.key !== key) {
        try {
          settings = { key, value: readResolverSettings(configFile, env, harness, composeHarness, cliApplicability) };
        } catch (error) {
          settings = { key, error };
        }
      }
      if (settings.error !== void 0)
        throw settings.error;
      return settings.value;
    },
    open(home, name, prefix) {
      const id = `${home}|${fileId(catalogFile(home, name, "receipt.json"))}|${fileId(catalogFile(home, name, "index.bin"))}|${fileId(catalogFile(home, name, "skills-applicability.json"))}`;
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
    resolve: (input, turn = {}) => {
      const merged = { ...opts, ...turn, catalogs };
      if (merged.revocations === void 0) {
        const home = merged.runtime.paths.stateRoot;
        const rPath = merged.callerScope?.revocations_path;
        const authId = merged.callerScope?.authority_id;
        const wKey = `${home}|${rPath ?? ""}|${authId ?? ""}`;
        let watcher = revWatchers.get(wKey);
        if (!watcher) {
          watcher = createRevocationWatcher(home, { ...rPath ? { path: rPath } : {}, ...authId ? { authorityId: authId } : {} });
          revWatchers.set(wKey, watcher);
        }
        merged.revocations = watcher.current((merged.now ?? Date.now)(), merged.callerScope?.revocations_max_age_s);
      }
      return runTurn(input, merged, source);
    },
    close: () => {
      for (const name of [...kept.keys()])
        retire(name);
      revWatchers.clear();
    }
  };
}

export {
  openCatalog
};
