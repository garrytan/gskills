import {
  buildSkillIndex,
  buildSkillIndexOffThread,
  catalogStatus,
  removeSkillIndex,
  sessionStatus,
  startBuildWorker
} from "./chunk-UARMYJGA.js";
import "./chunk-XP5OFCLS.js";
import {
  parseSkillJobs
} from "./chunk-V7HHWAGB.js";
import "./chunk-ECPT6YUX.js";
import {
  SCHEMA_VERSION,
  errorTurnOutput,
  normalizeTurnInput,
  openCatalogIndex,
  resolveSkills,
  runTurn
} from "./chunk-CIZDNQQ6.js";
import "./chunk-4E4QHRME.js";
import {
  IndexReader,
  commitSessionAsync,
  gcSessionsAsync,
  resetSession,
  sessionKey
} from "./chunk-4DPNWXI3.js";
import {
  BLOCK_TOKEN_CAP,
  EXCLUDE_MAX,
  HARNESSES,
  LOAD_LINES,
  MATCH_STRENGTHS,
  PICKER_PROMPT_VERSION,
  PickerHttpError,
  ROUTER_DEFAULT_MODELS,
  ROUTER_FALLBACK_CODES,
  bundledContentHash,
  createBudgetLedger,
  listCatalogs,
  loadLine,
  readReceipt,
  readResolverSettings,
  readRouterSpend,
  routerModel,
  routerTimeoutMs
} from "./chunk-UPOZWWT2.js";
import {
  catalogFile
} from "./chunk-TAJTC4PK.js";
import {
  ResolverError
} from "./chunk-KHFIKT6P.js";
import "./chunk-B4ZKPO7F.js";
import {
  gbrainStateRoot,
  gskillsStateRoot
} from "./chunk-3P36CTXW.js";
import "./chunk-DJ35NZBS.js";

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
    settings(configFile, env, harness) {
      const key = `${configFile}|${fileId(configFile)}|${(env ?? process.env).GSKILLS_SKILLS_NO_AUTOREBUILD}|${(env ?? process.env).GBRAIN_SKILLS_NO_AUTOREBUILD}|${harness ?? ""}`;
      if (settings?.key !== key) {
        try {
          settings = { key, value: readResolverSettings(configFile, env, harness) };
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

// dist/resolver/declared-jobs.js
var DECLARED_JOBS_MAX = 1e3;
function readDeclaredJobs(opts) {
  const jobs = [];
  const errors = [];
  const home = opts.home;
  for (const name of opts.catalogs ?? listCatalogs(home)) {
    const receipt = readReceipt(home, name);
    if (!receipt?.catalog.declared_jobs || receipt.catalog.hints === "names_only")
      continue;
    let ix;
    try {
      ix = IndexReader.openMeta(catalogFile(home, name, "index.bin"));
    } catch (e) {
      errors.push(e instanceof ResolverError ? e.code : "skill_resolver_internal");
      continue;
    }
    try {
      for (let d = 0; d < ix.n && jobs.length < DECLARED_JOBS_MAX; d++) {
        const m = ix.meta(d);
        if (!m.jobs || m.dep || opts.audience === "others" && m.aud)
          continue;
        for (const j of parseSkillJobs(m.jobs).jobs) {
          if (jobs.length >= DECLARED_JOBS_MAX)
            break;
          jobs.push({
            id: m.id,
            name: m.name,
            catalog: name,
            signal: j.signal,
            requires: j.requires,
            job: j.job,
            ...j.est_minutes_per_unit !== void 0 ? { est_minutes_per_unit: j.est_minutes_per_unit } : {}
          });
        }
      }
    } catch (e) {
      errors.push(e instanceof ResolverError ? e.code : "skill_resolver_internal");
    } finally {
      ix.close();
    }
  }
  return { jobs, errors };
}

// dist/resolver/index.js
var RESOLVER_FEATURES = ["min_match_strength", "exclude_1024", "mismatch_catalog_hash", "named_past_budget", "previous_user_message", "harness_pi", "harness_cursor", "openclaw_skills_list", "from_json_with_dirs", "from_json_when_to_use", "claude_plugins", "open_catalog", "build_off_thread", "gc_sessions", "harness_hermes_lane", "codex_project_catalog", "top_gate", "gbrain_jobs"];
async function gcSkillSessions(opts) {
  return gcSessionsAsync(opts.runtime.paths.stateRoot, opts.now);
}
async function resetSkillSession(sessionId, opts) {
  await resetSession(opts.runtime.paths.stateRoot, sessionKey(opts.shadow ? "shadow" : "on", opts.harness, sessionId));
}
export {
  BLOCK_TOKEN_CAP,
  EXCLUDE_MAX,
  HARNESSES,
  LOAD_LINES,
  MATCH_STRENGTHS,
  PICKER_PROMPT_VERSION,
  PickerHttpError,
  RESOLVER_FEATURES,
  ROUTER_DEFAULT_MODELS,
  ROUTER_FALLBACK_CODES,
  ResolverError,
  SCHEMA_VERSION,
  buildSkillIndex,
  buildSkillIndexOffThread,
  bundledContentHash,
  catalogStatus,
  commitSessionAsync,
  createBudgetLedger,
  errorTurnOutput,
  gbrainStateRoot,
  gcSkillSessions,
  gskillsStateRoot,
  listCatalogs,
  loadLine,
  normalizeTurnInput,
  openCatalog,
  readDeclaredJobs,
  readRouterSpend,
  removeSkillIndex,
  resetSkillSession,
  resolveSkills,
  routerModel,
  routerTimeoutMs,
  sessionStatus,
  startBuildWorker
};
