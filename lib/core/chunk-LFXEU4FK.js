import {
  claudePluginRoots
} from "./chunk-KTIRQNNY.js";
import {
  parseSkillDoc
} from "./chunk-ROZYT5Q4.js";
import {
  readLaneSettings
} from "./chunk-RNPGMCI6.js";
import {
  IndexReader,
  commitSession,
  freshState,
  loadSession,
  reserveActivationSession,
  sessionKey
} from "./chunk-OPOCIBGW.js";
import {
  BLOCK_TOKEN_CAP,
  UNKNOWN_SKILL_TOKENS_CONSERVATIVE,
  estimateTokens,
  quoted,
  readReceipt,
  readResolverSettings
} from "./chunk-ZVOABABA.js";
import {
  COMPOSE_SKILL_ID_RE,
  SKILL_COMPOSES_MAX
} from "./chunk-O7CK7JJI.js";
import {
  CLAUDE_PLUGINS_CATALOG,
  catalogFile
} from "./chunk-HWF65R6X.js";
import {
  ResolverError,
  formatCliPrefix,
  shellQuote
} from "./chunk-OK4363PQ.js";
import {
  readHeadRegular,
  writeFileAtomic
} from "./chunk-DJ35NZBS.js";

// dist/resolver/compose.js
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
var MAX_REACHABLE_NODES = 64;
var SKILL_PROBE_CAP_BYTES = 65536;
var PERMANENT_COMPOSE_DEFECTS = /* @__PURE__ */ new Set([
  "compose_missing",
  "compose_audience_blocked",
  "compose_excluded",
  "compose_deprecated",
  "compose_ambiguous",
  "compose_invalid",
  "compose_cross_source_blocked"
]);
function composeFixFor(code, target, extra) {
  switch (code) {
    case "compose_missing":
      return target ? `ask the user to install ${target} (or add its set with gskills add <set>)` : "ask the user to install the required skill";
    case "compose_audience_blocked":
      return "unavailable in this session";
    case "compose_excluded":
      return target ? `remove ${target} from exclude or load it manually` : "this prerequisite is unavailable in the current host configuration";
    case "compose_deprecated":
      return extra ? `update composes: to use ${extra} instead` : target ? `update composes: to remove deprecated dependency ${target}` : "remove the deprecated dependency from composes:";
    case "compose_ambiguous":
      return target ? `qualify the dependency as <namespace>:${target} in composes:` : "qualify the dependency with its namespace in composes:";
    case "compose_invalid":
      return "fix the invalid composes: entry and rebuild the skill index";
    case "compose_cross_source_blocked":
      return "install a trusted version of this required dependency or remove it from composes:";
    case "compose_depth_capped":
      return "increase skills.resolver.compose_max_depth or flatten the skill chain";
    case "compose_children_capped":
      return "increase skills.resolver.compose_max_children or reduce direct dependencies";
    case "compose_required_budget_exceeded":
      return "increase skills.resolver.compose_skill_token_budget or split large dependencies";
    case "compose_block_cap_exceeded":
      return "start a fresh session or trim skill summaries/dependencies";
    case "compose_cycle_broken":
      return "remove one back-edge in composes: to break the dependency cycle";
    case "composes_missing":
    case "composes_unsupported_by_index":
      return extra ? `rebuild the index with: ${extra}` : "rebuild the skill index with skills index build";
    case "compose_config_invalid":
      return "fix or unset invalid skills.resolver.compose_* keys in config.json";
    case "compose_deadline":
      return "retry the turn or check index size with skills index status";
    case "compose_internal":
      return "check skill-index/logs/ and rebuild the skill index";
    default:
      return "";
  }
}
function classifySkillTrust(meta, catalog) {
  if (catalog.receipt.catalog.scope === "project") {
    return { trusted: false, provider: `project:${catalog.name}` };
  }
  if (meta.prov && meta.prov.startsWith("followed:")) {
    return { trusted: false, provider: meta.prov };
  }
  if (meta.path) {
    const norm = meta.path.replace(/\\/g, "/");
    const fol = /(?:^|\/)((?:hermes-)?followed)\/skills\/([^/]+)\//.exec(norm);
    if (fol)
      return { trusted: false, provider: `followed:${fol[2]}` };
    const mkt = /(?:^|\/)follow\/claude-marketplace\/(?:plugins\/)?([^/]+)\//.exec(norm);
    if (mkt)
      return { trusted: false, provider: `followed:${meta.ns ?? mkt[1]}` };
  }
  if (meta.prov) {
    if (meta.prov === "bundled:gsk")
      return { trusted: true, provider: "bundled:gsk" };
    return { trusted: false, provider: meta.prov };
  }
  if (catalog.receipt.catalog.source.kind === "bundled") {
    return { trusted: true, provider: "bundled:gsk" };
  }
  if (catalog.receipt.catalog.source.kind === "claude_plugins" && catalog.receipt.catalog.source.claude_dir && meta.path) {
    if (catalog.ix.claudePluginProvidersCache === void 0) {
      try {
        const { roots, providers } = claudePluginRoots(catalog.receipt.catalog.source.claude_dir);
        const entries = [];
        for (let i = 0; i < roots.length; i++) {
          const prov = providers[i];
          if (!prov)
            continue;
          let realRoot = roots[i];
          try {
            realRoot = realpathSync(realRoot);
          } catch {
          }
          entries.push({ realRoot: realRoot.replace(/\\/g, "/").replace(/\/+$/, ""), provider: prov });
        }
        entries.sort((a, b) => b.realRoot.length - a.realRoot.length);
        catalog.ix.claudePluginProvidersCache = entries;
      } catch {
        catalog.ix.claudePluginProvidersCache = null;
      }
    }
    if (catalog.ix.claudePluginProvidersCache?.length) {
      let normPath = meta.path;
      try {
        normPath = realpathSync(normPath);
      } catch {
      }
      normPath = normPath.replace(/\\/g, "/");
      for (const entry of catalog.ix.claudePluginProvidersCache) {
        if (normPath === entry.realRoot || normPath.startsWith(`${entry.realRoot}/`)) {
          return entry.provider === "bundled:gsk" ? { trusted: true, provider: "bundled:gsk" } : { trusted: false, provider: entry.provider };
        }
      }
    }
  }
  const ns = meta.ns ?? (meta.id.includes(":") ? meta.id.slice(0, meta.id.indexOf(":")) : void 0);
  if (ns) {
    if (ns === "gsk" && meta.path) {
      const norm = meta.path.replace(/\\/g, "/");
      if (/(?:^|\/)plugins\/(?:cache|marketplaces)\/gsk-local\//.test(norm)) {
        return { trusted: true, provider: "bundled:gsk" };
      }
    }
    return { trusted: false, provider: `plugin:${ns}` };
  }
  return { trusted: true, provider: `local:${catalog.name}` };
}
var FRONTMATTER_CLOSED_RE = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
var PATH_LOAD_HARNESSES = /* @__PURE__ */ new Set(["codex", "pi", "cursor"]);
function isTargetMutatingOrUnknown(target) {
  if (target.meta.mut === 1)
    return true;
  if (target.catalog.receipt.catalog.composes === 1)
    return false;
  const cached = target.catalog.ix.diskMutatingCache.get(target.doc);
  if (cached !== void 0)
    return cached;
  let blocked = true;
  if (target.meta.path) {
    try {
      const head = readHeadRegular(target.meta.path, SKILL_PROBE_CAP_BYTES);
      if (head) {
        const text = head.bytes.toString("utf8").replace(/^\uFEFF/, "");
        const startsFm = /^---[ \t]*\r?\n/.test(text);
        if (!startsFm || FRONTMATTER_CLOSED_RE.test(text)) {
          const doc = parseSkillDoc(text);
          blocked = doc.frontmatterInvalid === true || doc.mutating === true;
        }
      }
    } catch {
      blocked = true;
    }
  }
  target.catalog.ix.diskMutatingCache.set(target.doc, blocked);
  return blocked;
}
function findExactInLoaded(loaded, id, check, filter) {
  for (let c = 0; c < loaded.length; c++) {
    const catalog = loaded[c];
    const doc = catalog.ix.docOfId(id, check);
    if (doc >= 0) {
      const target = { c, doc, meta: catalog.ix.meta(doc), catalog };
      if (!filter || filter(target))
        return target;
    }
  }
  return null;
}
function namespaceOf(meta) {
  if (meta.ns)
    return meta.ns;
  const i = meta.id.indexOf(":");
  return i > 0 ? meta.id.slice(0, i) : void 0;
}
function bindComposeTarget(loaded, parentMeta, ref, harness, others, check, parentCatalog, hidden) {
  if (!COMPOSE_SKILL_ID_RE.test(ref))
    return { ok: false, reason: "compose_invalid" };
  const parentNs = namespaceOf(parentMeta);
  const parentTrust = parentCatalog ? classifySkillTrust(parentMeta, parentCatalog) : null;
  const trustedOnly = (t) => classifySkillTrust(t.meta, t.catalog).trusted;
  const verifyShadowLoadable = (target) => {
    const first = findExactInLoaded(loaded, target.meta.id, check);
    if (first && (first.c !== target.c || first.doc !== target.doc)) {
      const canLoadByPath = Boolean(target.meta.path) && harness !== void 0 && PATH_LOAD_HARNESSES.has(harness);
      if (!canLoadByPath) {
        if (others && (target.meta.aud === 1 || first.meta.aud === 1)) {
          return { ok: false, reason: "compose_audience_blocked", hidden: true };
        }
        if (hidden?.has(target.meta.id) || hidden?.has(first.meta.id)) {
          return { ok: false, reason: "compose_excluded", hidden: true };
        }
        return { ok: false, reason: "compose_ambiguous" };
      }
    }
    return { ok: true, target };
  };
  const colon = ref.indexOf(":");
  if (colon > 0) {
    if (parentTrust?.trusted) {
      const exactTrusted = findExactInLoaded(loaded, ref, check, trustedOnly);
      if (exactTrusted)
        return verifyShadowLoadable(exactTrusted);
    }
    const exact = findExactInLoaded(loaded, ref, check);
    if (exact)
      return { ok: true, target: exact };
    if (ref.startsWith("gsk:") && (harness === "codex" || !parentNs && !loaded.some((l) => l.name === CLAUDE_PLUGINS_CATALOG))) {
      if (parentTrust?.trusted) {
        const bareTrusted = findExactInLoaded(loaded, ref.slice(4), check, trustedOnly);
        if (bareTrusted)
          return verifyShadowLoadable(bareTrusted);
      }
      const bare2 = findExactInLoaded(loaded, ref.slice(4), check);
      if (bare2)
        return { ok: true, target: bare2 };
    }
    return { ok: false, reason: "compose_missing" };
  }
  if (parentTrust?.trusted) {
    if (parentNs) {
      const sameNs = findExactInLoaded(loaded, `${parentNs}:${ref}`, check, trustedOnly);
      if (sameNs)
        return verifyShadowLoadable(sameNs);
    }
    const bareTrusted = findExactInLoaded(loaded, ref, check, trustedOnly);
    if (bareTrusted)
      return verifyShadowLoadable(bareTrusted);
    if (!parentNs) {
      const gskTrusted = findExactInLoaded(loaded, `gsk:${ref}`, check, trustedOnly);
      if (gskTrusted)
        return verifyShadowLoadable(gskTrusted);
    }
  }
  if (parentNs) {
    const sameNs = findExactInLoaded(loaded, `${parentNs}:${ref}`, check);
    if (sameNs)
      return { ok: true, target: sameNs };
  }
  const bare = findExactInLoaded(loaded, ref, check);
  if (bare)
    return { ok: true, target: bare };
  if (!parentNs) {
    const gsk = findExactInLoaded(loaded, `gsk:${ref}`, check);
    if (gsk)
      return { ok: true, target: gsk };
  }
  const suffix = `:${ref}`;
  const seenIds = /* @__PURE__ */ new Set();
  const matchedNamespaces = /* @__PURE__ */ new Set();
  for (let c = 0; c < loaded.length; c++) {
    const ix = loaded[c].ix;
    const ids = ix.allIds(check);
    for (const [id, doc] of ids) {
      if (seenIds.has(id))
        continue;
      seenIds.add(id);
      if (!id.endsWith(suffix))
        continue;
      if (hidden?.has(id))
        continue;
      const m = ix.meta(doc);
      if (others && m.aud === 1)
        continue;
      const ns = id.slice(0, id.length - suffix.length);
      if (ns)
        matchedNamespaces.add(ns);
    }
  }
  if (matchedNamespaces.size >= 2)
    return { ok: false, reason: "compose_ambiguous" };
  return { ok: false, reason: "compose_missing" };
}
function skillTokenCost(meta) {
  if (meta.tok === void 0)
    return { tokens: UNKNOWN_SKILL_TOKENS_CONSERVATIVE, unknown: true };
  if (meta.tok_trunc === 1)
    return { tokens: Math.max(meta.tok, UNKNOWN_SKILL_TOKENS_CONSERVATIVE), unknown: true };
  return { tokens: meta.tok, unknown: false };
}
function expandSinglePrimary(cand, opts, loadedBodyIds, turnBodyTokensUsed, boundRecordById) {
  const { loaded, config, harness, others, excluded, hidden, preloaded, namesOnly, depLast, check } = opts;
  const rootCatalog = loaded[cand.c];
  const rootMeta = rootCatalog.ix.meta(cand.doc);
  const rootId = rootMeta.id;
  const rootNamesOnly = namesOnly || rootCatalog.receipt.catalog.hints === "names_only";
  const basePrimaryLine = {
    id: rootMeta.id,
    name: rootMeta.name,
    summary: rootMeta.summary,
    ...rootMeta.path ? { path: rootMeta.path } : {},
    namesOnly: rootNamesOnly,
    recordKey: `${cand.c}:${cand.doc}`
  };
  if (!rootMeta.cmp?.length) {
    let standaloneDelta = 0;
    const standaloneIds = [];
    if (!loadedBodyIds.has(rootId)) {
      standaloneDelta = skillTokenCost(rootMeta).tokens;
      standaloneIds.push(rootId);
    }
    return {
      rootId,
      group: { primary: basePrimaryLine, requiredChildren: [], optionalChildren: [], status: "runnable", explicit: cand.explicit },
      report: { primary: rootId, status: "runnable", required_children: [], optional_children: [] },
      diagnostics: [],
      children: [],
      legacyChildren: [],
      bodyTokensDelta: standaloneDelta,
      admittedBodyIds: standaloneIds,
      hadActivity: false
    };
  }
  opts.beforeExpandPrimary?.(rootId);
  check();
  const diagnostics = [];
  const rootTrust = classifySkillTrust(rootMeta, rootCatalog);
  const nodes = /* @__PURE__ */ new Map();
  nodes.set(rootId, { c: cand.c, doc: cand.doc, meta: rootMeta, catalog: rootCatalog, depth: 0, trust: rootTrust, governingTrust: rootTrust, preloaded: false });
  const adj = /* @__PURE__ */ new Map();
  const unresolved = [];
  const blockedRequiredFrom = /* @__PURE__ */ new Set();
  const legacyChildren = [];
  let hadCrossSourceBlocked = false;
  const queue = [rootId];
  const isRawRefHidden = (parentMeta, ref) => {
    if (!hidden?.size)
      return false;
    if (hidden.has(ref))
      return true;
    const pNs = namespaceOf(parentMeta);
    if (!ref.includes(":")) {
      if (pNs) {
        if (hidden.has(`${pNs}:${ref}`))
          return true;
      } else if (hidden.has(`gsk:${ref}`)) {
        return true;
      }
    } else if (ref.startsWith("gsk:") && hidden.has(ref.slice(4))) {
      return true;
    }
    return false;
  };
  const safeReplacedBy = (depMeta) => {
    const rep = depMeta.rep;
    if (!rep)
      return void 0;
    if (hidden?.has(rep) || isRawRefHidden(depMeta, rep))
      return void 0;
    const boundRep = bindComposeTarget(loaded, depMeta, rep, harness, false, check, void 0, hidden);
    if (boundRep.ok) {
      if (hidden?.has(boundRep.target.meta.id))
        return void 0;
      if (others && boundRep.target.meta.aud === 1)
        return void 0;
      return rep;
    }
    if (boundRep.hidden)
      return void 0;
    return rep;
  };
  for (let qi = 0; qi < queue.length; qi++) {
    check();
    const u = queue[qi];
    const uNode = nodes.get(u);
    const uEdges = [];
    adj.set(u, uEdges);
    const cmp = uNode.meta.cmp;
    if (!cmp?.length) {
      if (u !== rootId && uNode.catalog.receipt.catalog.composes !== 1 && hasDiskComposesOnLegacyIndex(uNode.catalog, uNode.doc)) {
        legacyChildren.push({ c: uNode.c, parent: u });
      }
      continue;
    }
    if (cmp.length > SKILL_COMPOSES_MAX) {
      unresolved.push({ from: u, rawRef: u, req: true, reason: "compose_invalid" });
    }
    const edgeLimit = Math.min(cmp.length, SKILL_COMPOSES_MAX);
    const edgeAuthorNamesOnly = rootNamesOnly || uNode.catalog.receipt.catalog.hints === "names_only";
    for (let ei = 0; ei < edgeLimit; ei++) {
      check();
      const rawEdge = cmp[ei];
      let edgeReq = rawEdge.req === 1;
      const bound = bindComposeTarget(loaded, uNode.meta, rawEdge.id, harness, others, check, uNode.catalog, hidden);
      if (!bound.ok) {
        const effUntrusted = !uNode.trust.trusted || !uNode.governingTrust.trusted;
        if (bound.hidden) {
          unresolved.push({ from: u, rawRef: "", req: effUntrusted && bound.reason === "compose_excluded" ? false : edgeReq, reason: bound.reason, hidden: true });
        } else if (isRawRefHidden(uNode.meta, rawEdge.id)) {
          const reason = bound.reason === "compose_missing" ? "compose_excluded" : bound.reason;
          unresolved.push({ from: u, rawRef: "", req: effUntrusted && reason === "compose_excluded" ? false : edgeReq, reason, hidden: true });
        } else {
          unresolved.push({ from: u, rawRef: rawEdge.id, req: edgeReq, reason: bound.reason });
        }
        continue;
      }
      const { target } = bound;
      const vMeta = target.meta;
      const vId = vMeta.id;
      const vTrust = classifySkillTrust(vMeta, target.catalog);
      const crossImmediate = !uNode.trust.trusted && vTrust.provider !== uNode.trust.provider;
      const crossOrigin = !uNode.governingTrust.trusted && vTrust.provider !== uNode.governingTrust.provider;
      const crossTrustedToUntrusted = uNode.trust.trusted && uNode.governingTrust.trusted && !vTrust.trusted;
      const isCrossSourceUntrusted = crossImmediate || crossOrigin || crossTrustedToUntrusted;
      const restrictingProv = crossImmediate ? uNode.trust.provider : crossOrigin ? uNode.governingTrust.provider : vTrust.provider;
      const untrustedCallerCross = crossImmediate || crossOrigin;
      if (others && vMeta.aud === 1) {
        unresolved.push({ from: u, rawRef: "", req: untrustedCallerCross ? false : edgeReq, reason: "compose_audience_blocked", hidden: true });
        continue;
      }
      if (hidden?.has(vId)) {
        unresolved.push({ from: u, rawRef: "", req: untrustedCallerCross ? false : edgeReq, reason: "compose_excluded", hidden: true });
        continue;
      }
      if (isCrossSourceUntrusted) {
        if (vMeta.aud === 1 || isTargetMutatingOrUnknown(target)) {
          hadCrossSourceBlocked = true;
          if (edgeReq)
            blockedRequiredFrom.add(u);
          if (crossTrustedToUntrusted && edgeReq) {
            unresolved.push({ from: u, rawRef: "", req: true, reason: "compose_cross_source_blocked", hidden: true });
          } else {
            diagnostics.push({
              code: "compose_cross_source_blocked",
              parent: u,
              child: vId,
              detail: `cross-source guard (${restrictingProv} -> ${vTrust.provider}) blocked privileged/mutating skill`
            });
          }
          continue;
        }
        if (edgeReq) {
          edgeReq = false;
          diagnostics.push({
            code: "compose_cross_source_downgraded",
            parent: u,
            child: vId,
            detail: `downgraded cross-source edge (${restrictingProv} -> ${vTrust.provider}) from required to optional`
          });
        }
      }
      const targetRecKey = `${target.c}:${target.doc}`;
      const existingBoundRec = boundRecordById.get(vId);
      if (existingBoundRec && existingBoundRec !== targetRecKey) {
        unresolved.push({ from: u, rawRef: vId, req: edgeReq, reason: "compose_ambiguous" });
        continue;
      }
      const isIdUniqueInLoaded = (id) => {
        let count = 0;
        for (let ci = 0; ci < loaded.length; ci++) {
          if (loaded[ci].ix.docOfId(id, check) >= 0) {
            if (++count > 1)
              return false;
          }
        }
        return count === 1;
      };
      const isPreloaded = opts.preloadedMatch ? opts.preloadedMatch(target) : Boolean(preloaded?.has(vId) && isIdUniqueInLoaded(vId));
      if (!isPreloaded && excluded.has(vId)) {
        unresolved.push({ from: u, rawRef: vId, req: edgeReq, reason: "compose_excluded" });
        continue;
      }
      if (vMeta.dep === 1) {
        unresolved.push({ from: u, rawRef: vId, req: edgeReq, reason: "compose_deprecated", replacedBy: safeReplacedBy(vMeta) });
        continue;
      }
      const edgeSections = !edgeAuthorNamesOnly && rawEdge.sec ? rawEdge.sec : void 0;
      const edgeRole = !edgeAuthorNamesOnly && rawEdge.role ? rawEdge.role : void 0;
      const existing = nodes.get(vId);
      if (existing) {
        if (existing.c !== target.c || existing.doc !== target.doc) {
          unresolved.push({ from: u, rawRef: vId, req: edgeReq, reason: "compose_ambiguous" });
          continue;
        }
        uEdges.push({ from: u, to: vId, req: edgeReq, ...edgeSections ? { sections: edgeSections } : {}, ...edgeRole ? { role: edgeRole } : {} });
        continue;
      }
      const nextDepth = uNode.depth + 1;
      if (nextDepth > config.maxDepth) {
        unresolved.push({ from: u, rawRef: vId, req: edgeReq, reason: "compose_depth_capped" });
        continue;
      }
      if (nodes.size >= MAX_REACHABLE_NODES) {
        unresolved.push({ from: u, rawRef: vId, req: edgeReq, reason: "compose_children_capped" });
        continue;
      }
      const nextGoverningTrust = !uNode.governingTrust.trusted ? uNode.governingTrust : !uNode.trust.trusted ? uNode.trust : vTrust;
      nodes.set(vId, { c: target.c, doc: target.doc, meta: vMeta, catalog: target.catalog, depth: nextDepth, trust: vTrust, governingTrust: nextGoverningTrust, preloaded: isPreloaded });
      queue.push(vId);
      uEdges.push({ from: u, to: vId, req: edgeReq, ...edgeSections ? { sections: edgeSections } : {}, ...edgeRole ? { role: edgeRole } : {} });
    }
  }
  const color = /* @__PURE__ */ new Map();
  const stack = [];
  const seenCycles = /* @__PURE__ */ new Set();
  const dfs = (u) => {
    check();
    color.set(u, 1);
    stack.push(u);
    const edges = adj.get(u) ?? [];
    for (const e of edges) {
      const cv = color.get(e.to) ?? 0;
      if (cv === 1) {
        const start = stack.indexOf(e.to);
        const cycle = [...stack.slice(start), e.to];
        const key = cycle.join("->");
        if (!seenCycles.has(key)) {
          seenCycles.add(key);
          diagnostics.push({
            code: "compose_cycle_broken",
            parent: rootId,
            cycle,
            fix: composeFixFor("compose_cycle_broken")
          });
        }
      } else if (cv === 0) {
        dfs(e.to);
      }
    }
    stack.pop();
    color.set(u, 2);
  };
  dfs(rootId);
  const effReq = /* @__PURE__ */ new Map([[rootId, true]]);
  let changed = true;
  while (changed) {
    check();
    changed = false;
    for (const [u, edges] of adj) {
      if (!effReq.get(u))
        continue;
      for (const e of edges) {
        if (e.req && !effReq.get(e.to)) {
          effReq.set(e.to, true);
          changed = true;
        }
      }
    }
  }
  const secMap = /* @__PURE__ */ new Map();
  const reqRoleMap = /* @__PURE__ */ new Map();
  const optRoleMap = /* @__PURE__ */ new Map();
  const parentMap = /* @__PURE__ */ new Map();
  for (const [u, edges] of adj) {
    for (const e of edges) {
      if (e.to === rootId)
        continue;
      let pSet = parentMap.get(e.to);
      if (!pSet) {
        pSet = /* @__PURE__ */ new Set();
        parentMap.set(e.to, pSet);
      }
      pSet.add(u);
      if (e.sections?.length) {
        let sSet = secMap.get(e.to);
        if (!sSet) {
          sSet = /* @__PURE__ */ new Set();
          secMap.set(e.to, sSet);
        }
        for (const s of e.sections)
          sSet.add(s);
      }
      if (e.role) {
        if (effReq.get(u) && e.req) {
          if (!reqRoleMap.has(e.to))
            reqRoleMap.set(e.to, e.role);
        } else if (!optRoleMap.has(e.to)) {
          optRoleMap.set(e.to, e.role);
        }
      }
    }
  }
  let permanentDefect = null;
  let transientDeferral = null;
  let hadOptionalOmitted = hadCrossSourceBlocked;
  for (const ue of unresolved) {
    const isReq = Boolean(effReq.get(ue.from)) && ue.req;
    if (ue.hidden) {
      const fix = composeFixFor(ue.reason);
      diagnostics.push({ code: ue.reason, parent: rootId, fix });
      if (isReq && !permanentDefect) {
        permanentDefect = { code: ue.reason, childLabel: "unavailable_prerequisite", fix };
      } else if (!isReq) {
        hadOptionalOmitted = true;
      }
      continue;
    }
    if (isReq) {
      const fix = composeFixFor(ue.reason, ue.rawRef, ue.replacedBy);
      diagnostics.push({ code: ue.reason, parent: rootId, child: ue.rawRef, fix });
      if (PERMANENT_COMPOSE_DEFECTS.has(ue.reason)) {
        if (!permanentDefect)
          permanentDefect = { code: ue.reason, childLabel: ue.rawRef, fix };
      } else if (!transientDeferral) {
        transientDeferral = { code: ue.reason, childLabel: ue.rawRef, fix };
      }
    } else {
      hadOptionalOmitted = true;
      diagnostics.push({ code: "compose_optional_dropped", parent: rootId, child: ue.rawRef, detail: ue.reason });
    }
  }
  const makeBlockedResult = (kind, info) => {
    const ann = { childLabel: info.childLabel, reason: info.code, fix: info.fix, kind };
    const line = { ...basePrimaryLine, isComposedParent: true, incompleteRequired: ann };
    return {
      rootId,
      group: { primary: line, requiredChildren: [], optionalChildren: [], status: kind, explicit: cand.explicit },
      report: { primary: rootId, status: kind, required_children: [], optional_children: [], reason: info.code, fix: info.fix },
      diagnostics,
      children: [],
      legacyChildren,
      bodyTokensDelta: 0,
      admittedBodyIds: [],
      hadActivity: true
    };
  };
  if (permanentDefect)
    return makeBlockedResult("incomplete_required", permanentDefect);
  if (transientDeferral)
    return makeBlockedResult("deferred", transientDeferral);
  const descendants = [...nodes.values()].filter((n) => n.meta.id !== rootId && !n.preloaded).sort((a, b) => a.depth - b.depth || (a.meta.id < b.meta.id ? -1 : a.meta.id > b.meta.id ? 1 : 0));
  const reqNodes = descendants.filter((n) => effReq.get(n.meta.id) === true);
  const optNodes = descendants.filter((n) => effReq.get(n.meta.id) !== true);
  if (reqNodes.length > config.maxChildren) {
    const excess = reqNodes[config.maxChildren].meta.id;
    const fix = composeFixFor("compose_children_capped");
    diagnostics.push({ code: "compose_children_capped", parent: rootId, child: excess, fix });
    return makeBlockedResult("deferred", { code: "compose_children_capped", childLabel: excess, fix });
  }
  let reqDelta = 0;
  const reqNewIds = [];
  const localCharged = new Set(loadedBodyIds);
  for (const node of [nodes.get(rootId), ...reqNodes]) {
    const id = node.meta.id;
    if (localCharged.has(id))
      continue;
    localCharged.add(id);
    const { tokens, unknown } = skillTokenCost(node.meta);
    if (unknown)
      diagnostics.push({ code: "compose_tok_unknown", parent: rootId, child: id });
    reqDelta += tokens;
    reqNewIds.push(id);
  }
  if (reqNodes.length > 0 && turnBodyTokensUsed + reqDelta > config.skillTokenBudget) {
    const overChild = reqNodes[0].meta.id;
    const fix = composeFixFor("compose_required_budget_exceeded");
    diagnostics.push({ code: "compose_required_budget_exceeded", parent: rootId, child: overChild, fix });
    return makeBlockedResult("deferred", { code: "compose_required_budget_exceeded", childLabel: overChild, fix });
  }
  let runningBody = turnBodyTokensUsed + reqDelta;
  const admittedBodyIds = [...reqNewIds];
  const admittedOpt = [];
  const admittedOptIds = /* @__PURE__ */ new Set();
  const admittedParents = /* @__PURE__ */ new Set([rootId, ...reqNodes.map((n) => n.meta.id)]);
  for (const n of nodes.values())
    if (n.preloaded)
      admittedParents.add(n.meta.id);
  const unresolvedReqFrom = new Set(blockedRequiredFrom);
  for (const ue of unresolved)
    if (ue.req)
      unresolvedReqFrom.add(ue.from);
  const requiredClosureOf = (startId) => {
    const visited = /* @__PURE__ */ new Set([startId]);
    const q = [startId];
    let broken = false;
    for (let i = 0; i < q.length; i++) {
      const cur = q[i];
      if (unresolvedReqFrom.has(cur))
        broken = true;
      for (const e of adj.get(cur) ?? []) {
        if (!e.req)
          continue;
        if (!visited.has(e.to)) {
          visited.add(e.to);
          q.push(e.to);
        }
      }
    }
    const branchNodes = [];
    for (const id of visited) {
      if (id === rootId || effReq.get(id) === true || admittedOptIds.has(id))
        continue;
      const n = nodes.get(id);
      if (!n || n.preloaded)
        continue;
      branchNodes.push(n);
    }
    branchNodes.sort((a, b) => a.depth - b.depth || (a.meta.id < b.meta.id ? -1 : a.meta.id > b.meta.id ? 1 : 0));
    return { branchNodes, broken };
  };
  for (const optNode of optNodes) {
    const id = optNode.meta.id;
    if (admittedOptIds.has(id))
      continue;
    const parents = parentMap.get(id);
    if (parents && ![...parents].some((p) => admittedParents.has(p)))
      continue;
    const { branchNodes, broken } = requiredClosureOf(id);
    if (broken) {
      hadOptionalOmitted = true;
      diagnostics.push({ code: "compose_optional_dropped", parent: rootId, child: id, detail: "incomplete_optional_dependency" });
      continue;
    }
    if (reqNodes.length + admittedOpt.length + branchNodes.length > config.maxChildren) {
      hadOptionalOmitted = true;
      diagnostics.push({ code: "compose_optional_dropped", parent: rootId, child: id, detail: "children_cap" });
      continue;
    }
    let branchDelta = 0;
    const branchNewIds = [];
    const branchUnknowns = [];
    for (const bn of branchNodes) {
      const bid = bn.meta.id;
      if (localCharged.has(bid))
        continue;
      const { tokens, unknown } = skillTokenCost(bn.meta);
      if (unknown)
        branchUnknowns.push(bid);
      branchDelta += tokens;
      branchNewIds.push(bid);
    }
    if (runningBody + branchDelta > config.skillTokenBudget) {
      hadOptionalOmitted = true;
      diagnostics.push({ code: "compose_optional_dropped", parent: rootId, child: id, detail: "budget" });
      continue;
    }
    for (const uid of branchUnknowns)
      diagnostics.push({ code: "compose_tok_unknown", parent: rootId, child: uid });
    for (const nid of branchNewIds) {
      localCharged.add(nid);
      admittedBodyIds.push(nid);
    }
    runningBody += branchDelta;
    for (const bn of branchNodes) {
      admittedOpt.push(bn);
      admittedOptIds.add(bn.meta.id);
      admittedParents.add(bn.meta.id);
    }
  }
  const toChildMeta = (node, mode) => {
    const secs = secMap.get(node.meta.id);
    const sortedSecs = secs?.size ? [...secs].sort() : void 0;
    const role = mode === "required" ? reqRoleMap.get(node.meta.id) ?? optRoleMap.get(node.meta.id) : optRoleMap.get(node.meta.id) ?? reqRoleMap.get(node.meta.id);
    const parents = [...parentMap.get(node.meta.id) ?? /* @__PURE__ */ new Set([rootId])].sort();
    return {
      c: node.c,
      doc: node.doc,
      meta: node.meta,
      catalog: node.catalog.name,
      mode,
      composedFor: parents,
      ...sortedSecs ? { sections: sortedSecs } : {},
      ...role ? { role } : {},
      depth: node.depth
    };
  };
  const admittedReqParents = /* @__PURE__ */ new Map();
  for (const [u, edges] of adj) {
    if (!admittedParents.has(u))
      continue;
    for (const e of edges) {
      if (!e.req || e.to === rootId)
        continue;
      let list = admittedReqParents.get(e.to);
      if (!list) {
        list = [];
        admittedReqParents.set(e.to, list);
      }
      if (!list.includes(u))
        list.push(u);
    }
  }
  for (const list of admittedReqParents.values())
    list.sort();
  const toChildLine = (cm) => {
    const childNamesOnly = rootNamesOnly || loaded[cm.c].receipt.catalog.hints === "names_only";
    const compactDep = Boolean(depLast && depLast[cm.meta.id] !== void 0);
    const optReqParents = cm.mode === "optional" ? admittedReqParents.get(cm.meta.id) : void 0;
    const renderMode = optReqParents?.length ? "required" : cm.mode;
    const renderBy = optReqParents?.length ? optReqParents : [rootId];
    return {
      id: cm.meta.id,
      name: cm.meta.name,
      summary: cm.meta.summary,
      ...cm.meta.path ? { path: cm.meta.path } : {},
      namesOnly: childNamesOnly,
      composedBy: renderBy,
      composeMode: renderMode,
      ...cm.sections && !childNamesOnly ? { sections: cm.sections } : {},
      ...cm.role && !childNamesOnly ? { role: cm.role } : {},
      ...compactDep ? { compactDep: true } : {},
      recordKey: `${cm.c}:${cm.doc}`
    };
  };
  const reqChildrenMeta = reqNodes.map((n) => toChildMeta(n, "required"));
  const optChildrenMeta = admittedOpt.map((n) => toChildMeta(n, "optional"));
  const status = hadOptionalOmitted ? "optional_omitted" : "runnable";
  const primaryLine = { ...basePrimaryLine, isComposedParent: reqChildrenMeta.length > 0 || optChildrenMeta.length > 0 };
  return {
    rootId,
    group: {
      primary: primaryLine,
      requiredChildren: reqChildrenMeta.map(toChildLine),
      optionalChildren: optChildrenMeta.map(toChildLine),
      status,
      explicit: cand.explicit
    },
    report: {
      primary: rootId,
      status,
      required_children: reqChildrenMeta.map((c) => c.meta.id),
      optional_children: optChildrenMeta.map((c) => c.meta.id)
    },
    diagnostics,
    children: [...reqChildrenMeta, ...optChildrenMeta],
    legacyChildren,
    bodyTokensDelta: runningBody - turnBodyTokensUsed,
    admittedBodyIds,
    hadActivity: true
  };
}
function expandComposedSkills(opts) {
  const groups = [];
  const groupReports = [];
  const diagnostics = [];
  const childMetaById = /* @__PURE__ */ new Map();
  const legacyChildren = [];
  const loadedBodyIds = /* @__PURE__ */ new Set();
  const boundRecordById = /* @__PURE__ */ new Map();
  for (const cand of opts.picked) {
    const m = opts.loaded[cand.c].ix.meta(cand.doc);
    if (!boundRecordById.has(m.id))
      boundRecordById.set(m.id, `${cand.c}:${cand.doc}`);
  }
  let bodyTokensEstimated = 0;
  let hadComposeActivity = false;
  let timedOut = false;
  let error;
  for (const cand of opts.picked) {
    const rootMeta = opts.loaded[cand.c].ix.meta(cand.doc);
    const rootId = rootMeta.id;
    const hasCmp = Boolean(rootMeta.cmp?.length);
    if (timedOut && hasCmp) {
      groupReports.push({ primary: rootId, status: "deferred", required_children: [], optional_children: [], reason: "compose_deadline", fix: composeFixFor("compose_deadline"), withheld: true });
      hadComposeActivity = true;
      continue;
    }
    try {
      const res = expandSinglePrimary(cand, opts, loadedBodyIds, bodyTokensEstimated, boundRecordById);
      if (res.hadActivity)
        hadComposeActivity = true;
      if (res.group)
        groups.push(res.group);
      groupReports.push(res.report);
      diagnostics.push(...res.diagnostics);
      if (res.legacyChildren.length)
        legacyChildren.push(...res.legacyChildren);
      for (const id of res.admittedBodyIds)
        loadedBodyIds.add(id);
      bodyTokensEstimated += res.bodyTokensDelta;
      for (const cm of res.children) {
        if (!boundRecordById.has(cm.meta.id))
          boundRecordById.set(cm.meta.id, `${cm.c}:${cm.doc}`);
        const existing = childMetaById.get(cm.meta.id);
        if (!existing) {
          childMetaById.set(cm.meta.id, { ...cm, composedFor: [...cm.composedFor], ...cm.sections ? { sections: [...cm.sections] } : {} });
        } else {
          if (cm.mode === "required")
            existing.mode = "required";
          const parents = /* @__PURE__ */ new Set([...existing.composedFor, ...cm.composedFor]);
          existing.composedFor = [...parents].sort();
          if (cm.sections?.length) {
            const secs = /* @__PURE__ */ new Set([...existing.sections ?? [], ...cm.sections]);
            existing.sections = [...secs].sort();
          }
          if (cm.role && !existing.role)
            existing.role = cm.role;
          if (cm.depth < existing.depth)
            existing.depth = cm.depth;
        }
      }
    } catch (e) {
      hadComposeActivity = true;
      const isTimeout = e instanceof ResolverError && e.code === "skill_resolve_timeout";
      const code = isTimeout ? "compose_deadline" : "compose_internal";
      if (isTimeout)
        timedOut = true;
      else
        opts.onInternalError?.(e);
      const fix = composeFixFor(code);
      const msg = isTimeout ? "Composition traversal exceeded the turn deadline; unresolved group withheld." : "Composition traversal failed unexpectedly; unresolved group withheld.";
      error ??= { code, message: msg };
      diagnostics.push({ code, parent: rootId, fix });
      groupReports.push({ primary: rootId, status: isTimeout ? "deferred" : "incomplete_required", required_children: [], optional_children: [], reason: code, fix, withheld: true });
    }
  }
  return { groups, groupReports, diagnostics, childMetaById, legacyChildren, bodyTokensEstimated, hadComposeActivity, timedOut, ...error ? { error } : {} };
}
function hasDiskComposesOnLegacyIndex(catalog, doc) {
  if (catalog.receipt.catalog.composes === 1)
    return false;
  const cached = catalog.ix.diskComposesCache.get(doc);
  if (cached !== void 0)
    return cached;
  const meta = catalog.ix.meta(doc);
  let found = false;
  if (!meta.cmp && meta.path) {
    try {
      const head = readHeadRegular(meta.path, SKILL_PROBE_CAP_BYTES);
      if (head) {
        const parsed = parseSkillDoc(head.bytes.toString("utf8"));
        found = Boolean(parsed.composes?.length || parsed.composesProblems?.length);
      }
    } catch {
    }
  }
  catalog.ix.diskComposesCache.set(doc, found);
  return found;
}
function diagnoseLegacyComposeIndex(receipt, prefix) {
  if (receipt.catalog.composes === 1)
    return null;
  const cmd = receipt.build.rebuild_argv?.length ? receipt.build.rebuild_argv.map(shellQuote).join(" ") : `${formatCliPrefix(prefix)}skills index build --catalog ${shellQuote(receipt.catalog.name)}`;
  return {
    code: "composes_unsupported_by_index",
    catalog: receipt.catalog.name,
    fix: composeFixFor("composes_unsupported_by_index", void 0, cmd)
  };
}
function catalogRebuildCommand(receipt, prefix) {
  if (receipt.build.rebuild_argv?.length)
    return receipt.build.rebuild_argv.map(shellQuote).join(" ");
  return `${formatCliPrefix(prefix)}skills index build --catalog ${shellQuote(receipt.catalog.name)}`;
}
function projectCatalogNameForClaude(cwd, userHome) {
  try {
    const real = realpathSync(cwd);
    const user = (() => {
      try {
        return realpathSync(userHome);
      } catch {
        return userHome;
      }
    })();
    if (real === user)
      return null;
    if (!existsSync(join(real, ".claude", "skills")))
      return null;
    return `claude-code-project-${createHash("sha256").update(real).digest("hex").slice(0, 16)}`;
  } catch {
    return null;
  }
}
async function resolveClaudeSkillActivation(stateRoot, event, opts) {
  const t0 = performance.now();
  const noop = async () => false;
  const silent = (skipped, diagnostics = []) => ({
    block: "",
    tokens: 0,
    skipped,
    diagnostics,
    commit: noop
  });
  if (opts.followRoutingAllowed === false)
    return silent("follow_routing_blocked");
  const env = opts.env ?? process.env;
  const lane = await readLaneSettings(opts.configFile, env);
  if (lane.state !== "ok" || !lane.enabled || !lane.harnesses.includes("claude-code")) {
    return silent("effective_disabled");
  }
  if (opts.shadow === true || lane.section.shadow === true)
    return silent("shadow");
  let settings;
  try {
    settings = readResolverSettings(opts.configFile, env, void 0, "claude-code");
  } catch {
    return silent("config_invalid");
  }
  if (settings.compose.disabled)
    return silent("compose_disabled");
  if (settings.sessionTokenBudget === 0)
    return silent("budget_exhausted");
  const key = event.session_id ? sessionKey("on", "claude-code", event.session_id) : null;
  const state = key ? loadSession(stateRoot, key) : freshState();
  const remaining = Math.max(0, settings.sessionTokenBudget - state.spent);
  if (remaining <= 0)
    return silent("budget_exhausted");
  const workerCtx = event.agent_id ? `agent:${event.agent_id}` : "main";
  const alreadyActivated = new Set(state.activated?.[workerCtx] ?? []);
  const candidateCatalogs = opts.catalogs ? [...opts.catalogs] : ["claude-code-user", CLAUDE_PLUGINS_CATALOG];
  const projectRoot = env.CLAUDE_PROJECT_DIR?.trim() || event.cwd;
  if (!opts.catalogs && projectRoot) {
    const proj = projectCatalogNameForClaude(projectRoot, env.HOME || env.USERPROFILE || "");
    if (proj)
      candidateCatalogs.push(proj);
  }
  const opened = [];
  const check = opts.deadlineMs === void 0 ? () => {
  } : () => {
    if (performance.now() - t0 > opts.deadlineMs) {
      throw new ResolverError("skill_resolve_timeout", "Activation composition timed out.", { suggestion: "Check index size." });
    }
  };
  const stampStaleActivation = (c, reason) => {
    if (!settings.autoRebuild || !c.receipt.build?.rebuild_argv)
      return;
    const stamp = catalogFile(stateRoot, c.name, "stale.stamp");
    if (!existsSync(stamp)) {
      try {
        writeFileAtomic(stamp, `${JSON.stringify({ reason })}
`);
      } catch {
      }
    }
  };
  try {
    for (const name of candidateCatalogs) {
      const initial = readReceipt(stateRoot, name);
      if (!initial)
        continue;
      const indexPath = catalogFile(stateRoot, name, "index.bin");
      let consistent = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const r1 = attempt === 0 ? initial : readReceipt(stateRoot, name);
        if (!r1)
          break;
        let ix;
        try {
          ix = IndexReader.openMeta(indexPath);
        } catch {
          continue;
        }
        let dig = null;
        try {
          dig = ix.fileDigest();
        } catch {
          dig = null;
        }
        const r2 = readReceipt(stateRoot, name);
        if (dig && r2 && r1.build.generation === r2.build.generation && r1.catalog.catalog_hash === r2.catalog.catalog_hash && r1.index.index_hash === r2.index.index_hash && ix.n === r2.catalog.skill_count && dig.size === r2.index.size && dig.sha256 === r2.index.index_hash) {
          consistent = { name, receipt: r2, ix };
          break;
        }
        ix.close();
      }
      if (!consistent)
        return silent("withheld");
      opened.push(consistent);
    }
    if (opened.length === 0)
      return silent("no_catalog");
    const others = opts.audience === "others";
    if (others) {
      const unrecorded = opened.filter((c) => c.receipt.catalog.audiences !== 1);
      if (unrecorded.length > 0) {
        for (const c of unrecorded)
          stampStaleActivation(c, "audiences_missing");
        return silent("withheld");
      }
    }
    const activationRecordToken = (target) => {
      const gen = target.catalog.receipt.build.generation ?? 0;
      const key2 = JSON.stringify([
        target.catalog.name,
        target.catalog.receipt.catalog.catalog_hash,
        gen,
        target.doc,
        target.meta.id,
        target.meta.path ?? ""
      ]);
      return `rec:${createHash("sha256").update(key2).digest("hex")}`;
    };
    const findAllExact = (id) => {
      const hits = [];
      for (let c = 0; c < opened.length; c++) {
        const catalog = opened[c];
        const doc = catalog.ix.docOfId(id, check);
        if (doc >= 0)
          hits.push({ c, doc, meta: catalog.ix.meta(doc), catalog });
      }
      return hits;
    };
    let exactMatches = findAllExact(event.id);
    if (exactMatches.length === 0 && !event.id.includes(":")) {
      exactMatches = findAllExact(`gsk:${event.id}`);
    }
    if (exactMatches.length > 1)
      return silent("ambiguous_activation");
    const found = exactMatches[0] ?? null;
    const activatedIds = found ? [activationRecordToken(found)] : [];
    const recordCommit = (tokens2) => async () => key ? commitSession(stateRoot, key, { tokens: tokens2, suggested: [], resuggested: [], activated: { ctx: workerCtx, ids: activatedIds }, activationOnly: true, reset: false }) : false;
    const finalizeBlock = async (block2, tokens2, diagnostics) => {
      if (opts.reserve) {
        if (!key)
          return silent("no_session", diagnostics);
        const res = await reserveActivationSession(stateRoot, key, {
          tokens: tokens2,
          budget: settings.sessionTokenBudget,
          ctx: workerCtx,
          ids: activatedIds
        });
        if (!res.ok)
          return silent("budget_exhausted", diagnostics);
        return { block: block2, tokens: tokens2, diagnostics, commit: async () => true, rollback: res.rollback };
      }
      return { block: block2, tokens: tokens2, diagnostics, commit: recordCommit(tokens2) };
    };
    if (found && others && found.meta.aud === 1) {
      return { block: "", tokens: 0, skipped: "withheld", diagnostics: [], commit: noop };
    }
    if (!found || !found.meta.cmp?.length) {
      return { block: "", tokens: 0, skipped: "no_composes", diagnostics: [], commit: recordCommit(0) };
    }
    const exp = expandComposedSkills({
      loaded: opened,
      picked: [{ c: found.c, doc: found.doc, id: found.meta.id, explicit: true }],
      config: settings.compose,
      harness: "claude-code",
      others,
      excluded: /* @__PURE__ */ new Set(),
      preloadedMatch: (target) => alreadyActivated.has(activationRecordToken(target)),
      namesOnly: found.catalog.receipt.catalog.hints === "names_only",
      check,
      beforeExpandPrimary: opts.beforeExpand
    });
    if (exp.legacyChildren.length > 0) {
      for (const lc of exp.legacyChildren)
        stampStaleActivation(opened[lc.c], "composes_missing");
    }
    if (exp.error) {
      const failBlock = [
        `<composed_skills parent=${quoted(found.meta.id)}>`,
        `Composition check failed (${exp.error.code}). Do not execute normative steps of this skill until its required dependencies are verified.`,
        "</composed_skills>"
      ].join("\n");
      const tokens2 = estimateTokens(failBlock);
      return {
        block: tokens2 <= Math.min(BLOCK_TOKEN_CAP, remaining) ? failBlock : "",
        tokens: tokens2 <= Math.min(BLOCK_TOKEN_CAP, remaining) ? tokens2 : 0,
        diagnostics: exp.diagnostics,
        error: exp.error,
        commit: noop
      };
    }
    const grp = exp.groups[0];
    if (!grp)
      return { block: "", tokens: 0, skipped: "withheld", diagnostics: exp.diagnostics, commit: noop };
    if (grp.primary.incompleteRequired) {
      const inc = grp.primary.incompleteRequired;
      const label = inc.kind === "deferred" ? "Deferred required dependency" : "Incomplete required dependency";
      const guardBlock = [
        `<composed_skills parent=${quoted(found.meta.id)}>`,
        `${label}: ${quoted(inc.childLabel)} reason: ${quoted(inc.reason)} fix: ${quoted(inc.fix)}`,
        "Do not execute normative steps of this skill until its required dependency is loaded or installed.",
        "</composed_skills>"
      ].join("\n");
      const tokens2 = estimateTokens(guardBlock);
      if (tokens2 > Math.min(BLOCK_TOKEN_CAP, remaining))
        return silent("budget_exhausted", exp.diagnostics);
      return await finalizeBlock(guardBlock, tokens2, exp.diagnostics);
    }
    const unactivated = grp.requiredChildren;
    if (unactivated.length === 0) {
      return { block: "", tokens: 0, skipped: "already_activated", diagnostics: exp.diagnostics, commit: recordCommit(0) };
    }
    const formatPtr = (c, compact) => {
      const pathPart = c.path ? ` path: ${quoted(c.path)}` : "";
      const secPart = !compact && !c.namesOnly && c.sections?.length ? ` sections: [${c.sections.map(quoted).join(",")}]` : "";
      return `- id: ${quoted(c.id)}${pathPart}${secPart}`;
    };
    const wrap = (lines) => [
      `<composed_skills parent=${quoted(found.meta.id)}>`,
      "Load required composed skills before following parent rules:",
      ...lines,
      "</composed_skills>"
    ].join("\n");
    const cap = Math.min(BLOCK_TOKEN_CAP, remaining);
    let block = wrap(unactivated.map((c) => formatPtr(c, false)));
    let tokens = estimateTokens(block);
    if (tokens > cap) {
      block = wrap(unactivated.map((c) => formatPtr(c, true)));
      tokens = estimateTokens(block);
    }
    if (tokens > cap) {
      const deferredIds = unactivated.map((c) => quoted(c.id)).join(", ");
      const warnFull = [
        `<composed_skills parent=${quoted(found.meta.id)}>`,
        `Deferred required dependencies (budget exceeded): ${deferredIds} reason: "compose_block_cap_exceeded" fix: ${quoted(composeFixFor("compose_block_cap_exceeded"))}`,
        "Do not execute normative steps until required dependencies are loaded.",
        "</composed_skills>"
      ].join("\n");
      const warnShort = [
        `<composed_skills parent=${quoted(found.meta.id)}>`,
        `Deferred required dependencies (budget exceeded): ${unactivated.length} required skill(s) omitted. Do not execute normative steps until required dependencies are loaded.`,
        "</composed_skills>"
      ].join("\n");
      const warn = estimateTokens(warnFull) <= cap ? warnFull : estimateTokens(warnShort) <= cap ? warnShort : "";
      const overflowDiags = [
        ...exp.diagnostics,
        { code: "compose_block_cap_exceeded", parent: found.meta.id, fix: composeFixFor("compose_block_cap_exceeded") }
      ];
      if (warn)
        return await finalizeBlock(warn, estimateTokens(warn), overflowDiags);
      return silent("budget_exhausted", overflowDiags);
    }
    return await finalizeBlock(block, tokens, exp.diagnostics);
  } catch (e) {
    const isTimeout = e instanceof ResolverError && e.code === "skill_resolve_timeout";
    const code = isTimeout ? "compose_deadline" : "compose_internal";
    return {
      block: "",
      tokens: 0,
      diagnostics: [{ code, parent: event.id, fix: composeFixFor(code) }],
      error: { code, message: String(e?.message ?? e) },
      commit: noop
    };
  } finally {
    for (const c of opened)
      c.ix.close();
  }
}

export {
  PERMANENT_COMPOSE_DEFECTS,
  composeFixFor,
  classifySkillTrust,
  bindComposeTarget,
  expandComposedSkills,
  hasDiskComposesOnLegacyIndex,
  diagnoseLegacyComposeIndex,
  catalogRebuildCommand,
  resolveClaudeSkillActivation
};
