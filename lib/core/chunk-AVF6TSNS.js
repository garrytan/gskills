import {
  classifySkillTrust,
  isHostShadowedId,
  isMarketplaceDisambiguatedRecord
} from "./chunk-THSQK6LR.js";
import {
  IndexReader
} from "./chunk-CBHXD4ZQ.js";
import {
  LESSON_CITE_FOOTER,
  SKILL_DIR_FOOTER_NOTE,
  SKILL_DIR_FOOTER_NOTE_NATIVE,
  canonicalPluginSkillId,
  createDisabledClaudePluginChecker,
  estimateTokens,
  evaluateLessonBoundary,
  expandStockSkillIds,
  isShadowedByLivePluginSibling,
  loadLine,
  loadRevocationStore,
  quoted,
  readDisabledClaudePlugins,
  readReceipt
} from "./chunk-BEPGCO5W.js";
import {
  CLAUDE_PLUGINS_CATALOG,
  catalogFile,
  validCatalogName
} from "./chunk-RMTLTUJJ.js";

// dist/resolver/pinned-block.js
import { realpathSync } from "node:fs";
import { sep } from "node:path";
var PIN_LINE_MAX = 100;
var PIN_BLOCK_TOKEN_CAP = 600;
var PIN_CLASSES = ["owner", "conversation"];
function pinProblem(pin) {
  if (!pin.name || pin.name.length > 256 || /[\u0000-\u001f\u007f<>]/.test(pin.name))
    return "the skill name must be 1-256 visible characters with no < or >";
  if (pin.line !== void 0 && (pin.line.length === 0 || pin.line.length > PIN_LINE_MAX || /[\u0000-\u001f\u007f<>]/.test(pin.line)))
    return `--line must be one line of 1-${PIN_LINE_MAX} characters with no < or >`;
  return null;
}
function parsePins(raw) {
  if (!Array.isArray(raw))
    return [];
  return raw.flatMap((p) => {
    if (!p || typeof p !== "object")
      return [];
    const { name, line, classes, brief } = p;
    if (typeof name !== "string")
      return [];
    const cls = Array.isArray(classes) ? PIN_CLASSES.filter((c) => classes.includes(c)) : [];
    const pin = { name, ...typeof line === "string" ? { line } : {}, ...cls.length && (cls.length !== 1 || cls[0] !== "owner") ? { classes: cls } : {}, ...brief === true ? { brief: true } : {} };
    return pinProblem(pin) ? [] : [pin];
  });
}
function catalogSkills(home, catalog) {
  if (!validCatalogName(catalog))
    return null;
  let ix = null;
  try {
    ix = IndexReader.openMeta(catalogFile(home, catalog, "index.bin"));
    const paths = /* @__PURE__ */ new Map();
    const ownerOnly = /* @__PURE__ */ new Set();
    const composes = /* @__PURE__ */ new Map();
    const requiredComposes = /* @__PURE__ */ new Map();
    const canonicalIds = /* @__PURE__ */ new Map();
    const metas = /* @__PURE__ */ new Map();
    for (let d = 0; d < ix.n; d++) {
      const m = ix.meta(d);
      paths.set(m.id, m.path ?? "");
      metas.set(m.id, m);
      if (m.aud)
        ownerOnly.add(m.id);
      const canon = canonicalPluginSkillId(m);
      if (canon)
        canonicalIds.set(m.id, canon);
      if (m.cmp?.length) {
        composes.set(m.id, m.cmp.map((c) => c.id));
        const req = m.cmp.filter((c) => c.req === 1).map((c) => c.id);
        if (req.length)
          requiredComposes.set(m.id, req);
      }
    }
    return { paths, ownerOnly, composes, requiredComposes, canonicalIds, metas };
  } catch {
    return null;
  } finally {
    ix?.close();
  }
}
function renderPinnedBlock(pins, opts) {
  const cap = opts.cap ?? PIN_BLOCK_TOKEN_CAP;
  if (!opts.known)
    return { block: "", tokens: 0, ids: [], unknown: pins.map((p) => p.name), cut: [] };
  const nonOwner = opts.pinClass === "conversation";
  const depKnown = opts.depKnown ?? opts.known;
  const untrustedIds = opts.untrustedIds;
  const depUntrustedIds = opts.depUntrustedIds ?? opts.untrustedIds;
  const canonOf = (id) => opts.canonicalIds !== void 0 ? opts.canonicalIds.get(id) ?? null : canonicalPluginSkillId({ id, name: "" });
  const rawNsOf = (id) => {
    const col = id.indexOf(":");
    return col > 0 ? id.slice(0, col) : void 0;
  };
  const bareNsOf = (id) => {
    const canon = canonOf(id);
    if (canon) {
      const col = canon.indexOf(":");
      if (col > 0)
        return canon.slice(0, col);
    }
    const raw = rawNsOf(id);
    if (!raw)
      return void 0;
    if (opts.canonicalIds !== void 0)
      return raw;
    const at = raw.indexOf("@");
    return at > 0 ? raw.slice(0, at) : raw;
  };
  const expandedShadowed = opts.hostShadowed?.size ? expandStockSkillIds(opts.hostShadowed) : void 0;
  if (expandedShadowed && opts.hostShadowed && opts.canonicalIds?.size) {
    for (const s of opts.hostShadowed) {
      if (depUntrustedIds?.has(s) || untrustedIds?.has(s))
        continue;
      const sc = opts.canonicalIds.get(s);
      if (sc) {
        expandedShadowed.add(sc);
        if (sc.startsWith("gsk:"))
          expandedShadowed.add(sc.slice(4));
      }
    }
  }
  const depKnownByCanon = /* @__PURE__ */ new Set();
  for (const k of depKnown) {
    const c = canonOf(k);
    if (c)
      depKnownByCanon.add(c);
  }
  const ownerByCanon = /* @__PURE__ */ new Set();
  if (opts.ownerOnly?.size) {
    for (const o of opts.ownerOnly) {
      const c = canonOf(o);
      if (c)
        ownerByCanon.add(c);
    }
  }
  const isOwnerOnly = (id, parentId) => {
    if (!opts.ownerOnly?.size)
      return false;
    if (opts.ownerOnly.has(id) || ownerByCanon.has(id))
      return true;
    const idCanon = canonOf(id);
    if (idCanon && (opts.ownerOnly.has(idCanon) || ownerByCanon.has(idCanon)))
      return true;
    const colon = id.indexOf(":");
    if (colon > 0) {
      const eff = idCanon ?? id;
      if (eff.startsWith("gsk:") && opts.ownerOnly.has(eff.slice(4)))
        return true;
      return false;
    }
    const rawNs = parentId ? rawNsOf(parentId) : void 0;
    const bareNs = parentId ? bareNsOf(parentId) : void 0;
    if (rawNs && opts.ownerOnly.has(`${rawNs}:${id}`))
      return true;
    if (bareNs && (opts.ownerOnly.has(`${bareNs}:${id}`) || ownerByCanon.has(`${bareNs}:${id}`)))
      return true;
    if (opts.ownerOnly.has(`gsk:${id}`) || ownerByCanon.has(`gsk:${id}`))
      return true;
    if (!opts.known?.has(id)) {
      const suffix = `:${id}`;
      for (const ownerId of opts.ownerOnly) {
        if (ownerId.endsWith(suffix))
          return true;
      }
    }
    return false;
  };
  const hasKnownInNs = (rawNs, bareNs, dep) => {
    if (rawNs && depKnown.has(`${rawNs}:${dep}`))
      return true;
    if (bareNs && (depKnown.has(`${bareNs}:${dep}`) || depKnownByCanon.has(`${bareNs}:${dep}`)))
      return true;
    return false;
  };
  const isDepHostShadowed = (dep, parentId, parentUntrusted) => {
    if (!expandedShadowed?.size)
      return false;
    if (parentId && parentUntrusted?.has(parentId))
      return false;
    if (dep.includes(":")) {
      return isHostShadowedId(dep, expandedShadowed, opts.canonicalIds);
    }
    const rawNs = parentId ? rawNsOf(parentId) : void 0;
    const bareNs = parentId ? bareNsOf(parentId) : void 0;
    if (bareNs && bareNs !== "gsk") {
      if (hasKnownInNs(rawNs, bareNs, dep) || !depKnown.has(dep))
        return false;
    }
    return isHostShadowedId(dep, expandedShadowed, opts.canonicalIds);
  };
  const reqMap = opts.requiredComposes;
  const isTrustedReq = (k) => Boolean(reqMap?.has(k) && !depUntrustedIds?.has(k));
  const isTrustedKnown = (k) => depKnown.has(k) && !depUntrustedIds?.has(k);
  const trustedDepKnownByCanon = /* @__PURE__ */ new Set();
  for (const k of depKnown) {
    if (depUntrustedIds?.has(k))
      continue;
    const c = canonOf(k);
    if (c)
      trustedDepKnownByCanon.add(c);
  }
  const trustedReqByCanon = /* @__PURE__ */ new Map();
  if (reqMap?.size) {
    for (const k of reqMap.keys()) {
      if (depUntrustedIds?.has(k))
        continue;
      const c = canonOf(k);
      if (!c)
        continue;
      let arr = trustedReqByCanon.get(c);
      if (!arr) {
        arr = [];
        trustedReqByCanon.set(c, arr);
      }
      arr.push(k);
    }
  }
  const hasTrustedKnownInNs = (rawNs, bareNs, dep) => {
    if (rawNs && isTrustedKnown(`${rawNs}:${dep}`))
      return true;
    if (bareNs && (isTrustedKnown(`${bareNs}:${dep}`) || trustedDepKnownByCanon.has(`${bareNs}:${dep}`)))
      return true;
    return false;
  };
  const resolveNextKeys = (dep, curId) => {
    if (!reqMap)
      return [];
    if (dep.includes(":")) {
      if (isTrustedReq(dep))
        return [dep];
      if (isTrustedKnown(dep))
        return [];
      const byC = trustedReqByCanon.get(dep);
      if (byC?.length)
        return byC;
      const depCanon = canonOf(dep);
      if (depCanon) {
        if (isTrustedReq(depCanon))
          return [depCanon];
        if (isTrustedKnown(depCanon))
          return [];
        const byDepC = trustedReqByCanon.get(depCanon);
        if (byDepC?.length)
          return byDepC;
        if (trustedDepKnownByCanon.has(dep) || trustedDepKnownByCanon.has(depCanon))
          return [];
        if (depCanon.startsWith("gsk:") && isTrustedReq(depCanon.slice(4)))
          return [depCanon.slice(4)];
      }
      if (trustedDepKnownByCanon.has(dep))
        return [];
      if (dep.startsWith("gsk:")) {
        const bare = dep.slice(4);
        if (isTrustedReq(bare))
          return [bare];
      }
      return [];
    }
    const rawNs = curId ? rawNsOf(curId) : void 0;
    const bareNs = curId ? bareNsOf(curId) : void 0;
    if (bareNs && bareNs !== "gsk") {
      if (rawNs) {
        const sameRaw = `${rawNs}:${dep}`;
        if (isTrustedReq(sameRaw))
          return [sameRaw];
        if (isTrustedKnown(sameRaw))
          return [];
      }
      const sameBare = `${bareNs}:${dep}`;
      if (isTrustedReq(sameBare))
        return [sameBare];
      if (isTrustedKnown(sameBare))
        return [];
      const bySame = trustedReqByCanon.get(sameBare);
      if (bySame?.length)
        return bySame;
      if (hasTrustedKnownInNs(rawNs, bareNs, dep))
        return [];
    } else if (bareNs === "gsk") {
      if (rawNs) {
        const sameRaw = `${rawNs}:${dep}`;
        if (isTrustedReq(sameRaw))
          return [sameRaw];
        if (isTrustedKnown(sameRaw))
          return [];
      }
      if (isTrustedReq(`gsk:${dep}`))
        return [`gsk:${dep}`];
      if (isTrustedKnown(`gsk:${dep}`))
        return [];
      const byGsk = trustedReqByCanon.get(`gsk:${dep}`);
      if (byGsk?.length)
        return byGsk;
      if (hasTrustedKnownInNs(rawNs, bareNs, dep))
        return [];
    }
    if (isTrustedReq(dep))
      return [dep];
    if (!bareNs) {
      if (isTrustedKnown(dep))
        return [];
      if (isTrustedReq(`gsk:${dep}`))
        return [`gsk:${dep}`];
      if (isTrustedKnown(`gsk:${dep}`))
        return [];
      const byGsk = trustedReqByCanon.get(`gsk:${dep}`);
      if (byGsk?.length)
        return byGsk;
    }
    return [];
  };
  const hasShadowedRequiredDep = (p) => {
    if (!expandedShadowed?.size || !reqMap?.size)
      return false;
    if (untrustedIds?.has(p.name))
      return false;
    const visited = /* @__PURE__ */ new Set([p.name]);
    const stack = [p.name];
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const d of reqMap.get(cur) ?? []) {
        if (isDepHostShadowed(d, cur))
          return true;
        for (const nextKey of resolveNextKeys(d, cur)) {
          if (depUntrustedIds?.has(nextKey))
            continue;
          if (!visited.has(nextKey)) {
            visited.add(nextKey);
            stack.push(nextKey);
          }
        }
      }
    }
    return false;
  };
  const visible = (p) => opts.known.has(p.name) && !opts.lessonDenied?.has(p.name) && (untrustedIds?.has(p.name) || !isHostShadowedId(p.name, expandedShadowed, opts.canonicalIds)) && !hasShadowedRequiredDep(p) && !(nonOwner && isOwnerOnly(p.name));
  const valid = pins.filter(visible);
  const unknown = pins.filter((p) => !opts.known.has(p.name) || Boolean(opts.lessonDenied?.has(p.name))).map((p) => p.name);
  const lines = valid.map((p) => {
    const rawDeps = opts.composes?.get(p.name) ?? [];
    const unshadowedDeps = untrustedIds?.has(p.name) ? rawDeps : rawDeps.filter((d) => !isDepHostShadowed(d, p.name, untrustedIds));
    const lessonSafeDeps = opts.lessonDenied?.size ? unshadowedDeps.filter((d) => !opts.lessonDenied.has(d)) : unshadowedDeps;
    const safeDeps = nonOwner ? lessonSafeDeps.filter((d) => !isOwnerOnly(d, p.name)) : lessonSafeDeps;
    const depPart = safeDeps.length ? ` composes: [${safeDeps.map(quoted).join(",")}]` : "";
    const rev = opts.lessonRevs?.get(p.name);
    const revPart = rev ? ` rev: ${quoted(rev)}` : "";
    const showPath = !opts.vaultedIds?.has(p.name) && Boolean(opts.paths?.get(p.name));
    return `- id: ${quoted(p.name)}${revPart}${p.line ? ` when: ${quoted(p.line)}` : ""}${showPath ? ` path: ${quoted(opts.paths.get(p.name))}` : ""}${depPart}`;
  });
  const tag = opts.brief ? "session_brief" : "pinned_skills";
  const intro = opts.brief ? "Skills for this session, chosen by this agent's operator, whether or not a skill list shows them." : "Always-available skills, chosen by this agent's operator, whether or not a skill list shows them.";
  const wrap = (idxs) => {
    const slice = idxs.map((k) => valid[k]);
    const anyVaulted = slice.some((p) => Boolean(opts.vaultedIds?.has(p.name)));
    const anyRev = slice.some((p) => Boolean(opts.lessonRevs?.has(p.name)));
    const anyPath = slice.some((p) => !opts.vaultedIds?.has(p.name) && Boolean(opts.paths?.get(p.name)));
    const pathed = opts.harness === "claude-code" && !opts.pathRouted && anyPath;
    const dirNote = anyPath ? SKILL_DIR_FOOTER_NOTE : SKILL_DIR_FOOTER_NOTE_NATIVE;
    const citeNote = anyRev ? ` ${LESSON_CITE_FOOTER}` : "";
    const head = `${intro} ${loadLine(opts.harness, void 0, { readRoot: opts.readRoot, paths: slice.map((p) => opts.vaultedIds?.has(p.name) ? void 0 : opts.paths?.get(p.name)), pathRouted: opts.pathRouted, hasVaultedLesson: anyVaulted, hasPathSkill: anyPath })} ${dirNote}${citeNote}${pathed ? " A skill listed with a path is outside Claude Code's skills folder: read the SKILL.md at its path instead." : ""}`;
    return [`<${tag}>`, head, ...idxs.map((k) => lines[k]), `</${tag}>`].join("\n");
  };
  const kept = [];
  lines.forEach((_, i) => {
    if (estimateTokens(wrap([...kept, i])) <= cap)
      kept.push(i);
  });
  if (!kept.length)
    return { block: "", tokens: 0, ids: [], unknown, cut: valid.map((p) => p.name) };
  const block = wrap(kept);
  return { block, tokens: estimateTokens(block), ids: kept.map((k) => valid[k].name), unknown, cut: valid.filter((_, i) => !kept.includes(i)).map((p) => p.name) };
}
function inspectCatalogForPins(home, catalogName, preloaded, disabledClaudePlugins, preloadedReceipt) {
  const cat = preloaded ?? catalogSkills(home, catalogName);
  if (!cat)
    return null;
  const rc = preloadedReceipt !== void 0 ? preloadedReceipt : readReceipt(home, catalogName);
  if (!rc)
    return null;
  const sourceKind = rc.catalog.source.kind;
  const isClaudePlugins = sourceKind === "claude_plugins";
  const metaList = [...cat.metas.values()];
  const idToDoc = /* @__PURE__ */ new Map();
  metaList.forEach((m, i) => {
    idToDoc.set(m.id, i);
  });
  const ixView = {
    n: metaList.length,
    meta: (d) => metaList[d],
    docOfId: (id) => idToDoc.get(id) ?? -1,
    claudePluginProvidersCache: void 0
  };
  const catView = { name: catalogName, receipt: rc, ix: ixView };
  const disabledPlugins = disabledClaudePlugins !== void 0 ? disabledClaudePlugins : isClaudePlugins && rc.catalog.source.claude_dir ? readDisabledClaudePlugins("", { claudeDir: rc.catalog.source.claude_dir }) : [];
  const isDisabled = disabledPlugins.length ? createDisabledClaudePluginChecker([catView], disabledPlugins) : void 0;
  const liveIds = /* @__PURE__ */ new Set();
  const untrustedIds = /* @__PURE__ */ new Set();
  const requiredComposes = /* @__PURE__ */ new Map();
  const canonicalIds = /* @__PURE__ */ new Map();
  for (let d = 0; d < metaList.length; d++) {
    const m = metaList[d];
    if (isDisabled?.(0, d))
      continue;
    if (isClaudePlugins && isShadowedByLivePluginSibling(catView, 0, d, isDisabled))
      continue;
    const canon = cat.canonicalIds.get(m.id);
    const trusted = classifySkillTrust(m, catView).trusted;
    const isJsonMarketplaceAlt = isMarketplaceDisambiguatedRecord(m, catView) || Boolean(m.ns && !m.ns.includes("@")) || Boolean(canon && m.name === canon);
    if (sourceKind === "json" && isJsonMarketplaceAlt && canon && canon !== m.id && idToDoc.has(canon)) {
      const canonDoc = idToDoc.get(canon);
      const canonTrusted = classifySkillTrust(metaList[canonDoc], catView).trusted;
      if (!isDisabled?.(0, canonDoc) && (!trusted || canonTrusted))
        continue;
    }
    liveIds.add(m.id);
    if (!trusted) {
      untrustedIds.add(m.id);
    }
    const req = cat.requiredComposes.get(m.id);
    if (req?.length)
      requiredComposes.set(m.id, req);
    if (canon && (isClaudePlugins || sourceKind === "json" && isJsonMarketplaceAlt && trusted))
      canonicalIds.set(m.id, canon);
  }
  return { isClaudePlugins, liveIds, untrustedIds, requiredComposes, canonicalIds };
}
function sessionStartPinnedBlock(home, harness, pins, dir, opts = {}) {
  const defaultUserCatalog = harness === "pi" ? "gskills-pi-user" : `${harness}-user`;
  const catalog = opts.catalog ?? defaultUserCatalog;
  const cat = catalogSkills(home, catalog);
  const rawPaths = cat?.paths ?? null;
  const hostShadowed = opts.hostShadowed?.length ? new Set(opts.hostShadowed) : void 0;
  const isDefaultUserCatalog = catalog === defaultUserCatalog;
  const needReceiptCheck = Boolean(cat && (hostShadowed || catalog === CLAUDE_PLUGINS_CATALOG || !isDefaultUserCatalog));
  const preloadedReceipt = needReceiptCheck ? readReceipt(home, catalog) : void 0;
  const isPluginCatalog = catalog === CLAUDE_PLUGINS_CATALOG || preloadedReceipt?.catalog.source.kind === "claude_plugins" || Boolean(opts.disabledClaudePlugins !== void 0 && !isDefaultUserCatalog);
  const shouldInspect = Boolean(cat && (hostShadowed || isPluginCatalog || needReceiptCheck && !preloadedReceipt));
  const inspected = shouldInspect ? inspectCatalogForPins(home, catalog, cat, opts.disabledClaudePlugins, preloadedReceipt) : null;
  let paths = shouldInspect && !inspected ? null : rawPaths;
  let reqComp = inspected ? new Map(inspected.requiredComposes) : void 0;
  const keepRawCanonical = preloadedReceipt?.catalog.source.kind === "json" || preloadedReceipt?.catalog.source.kind === "claude_plugins";
  let canonicalIds = inspected ? new Map(inspected.canonicalIds) : shouldInspect ? void 0 : keepRawCanonical ? cat?.canonicalIds : /* @__PURE__ */ new Map();
  let depKnown = inspected ? new Set(inspected.liveIds) : void 0;
  const untrustedIds = inspected ? new Set(inspected.untrustedIds) : /* @__PURE__ */ new Set();
  const depUntrustedIds = new Set(untrustedIds);
  if (inspected && rawPaths) {
    const livePaths = /* @__PURE__ */ new Map();
    for (const id of inspected.liveIds) {
      livePaths.set(id, rawPaths.get(id) ?? "");
    }
    if (inspected.isClaudePlugins) {
      for (const id of inspected.liveIds) {
        const canon = inspected.canonicalIds.get(id);
        if (!canon || canon === id || livePaths.has(canon))
          continue;
        livePaths.set(canon, rawPaths.get(id) ?? "");
        depKnown?.add(canon);
        if (inspected.untrustedIds.has(id)) {
          untrustedIds.add(canon);
          depUntrustedIds.add(canon);
        }
        const req = inspected.requiredComposes.get(id);
        if (req?.length && reqComp && !reqComp.has(canon))
          reqComp.set(canon, req);
      }
    }
    paths = livePaths;
  }
  if (harness === "claude-code" && !opts.pathRouted && hostShadowed && catalog === "claude-code-user" && inspected) {
    const plugView = inspectCatalogForPins(home, CLAUDE_PLUGINS_CATALOG, void 0, opts.disabledClaudePlugins);
    if (plugView) {
      const userTrusted = (id) => Boolean(inspected.liveIds.has(id) && !inspected.untrustedIds.has(id));
      if (plugView.liveIds.size) {
        depKnown = new Set(depKnown ?? paths?.keys() ?? []);
        for (const id of plugView.liveIds)
          depKnown.add(id);
      }
      for (const id of plugView.liveIds) {
        if (!plugView.untrustedIds.has(id)) {
          depUntrustedIds.delete(id);
          if (!userTrusted(id)) {
            reqComp?.delete(id);
            canonicalIds?.delete(id);
          }
          const plugCanon = plugView.canonicalIds.get(id);
          if (plugCanon && plugCanon !== id && !plugView.liveIds.has(plugCanon) && !userTrusted(plugCanon)) {
            reqComp?.delete(plugCanon);
            canonicalIds?.delete(plugCanon);
          }
        }
      }
      for (const id of plugView.untrustedIds) {
        if (!paths?.has(id))
          depUntrustedIds.add(id);
      }
      if (plugView.requiredComposes.size) {
        const mergedReq = new Map(reqComp ?? []);
        for (const [k, v] of plugView.requiredComposes) {
          const plugTrusted = !plugView.untrustedIds.has(k);
          if (!userTrusted(k) && (!mergedReq.has(k) || plugTrusted))
            mergedReq.set(k, v);
        }
        reqComp = mergedReq;
      }
      if (plugView.canonicalIds.size) {
        const mergedCanon = new Map(canonicalIds ?? []);
        for (const [k, v] of plugView.canonicalIds) {
          const plugTrusted = !plugView.untrustedIds.has(k);
          if (!userTrusted(k) && (!mergedCanon.has(k) || plugTrusted))
            mergedCanon.set(k, v);
        }
        canonicalIds = mergedCanon;
      }
    }
  }
  const lessonRevs = /* @__PURE__ */ new Map();
  const vaultedIds = /* @__PURE__ */ new Set();
  const lessonDenied = /* @__PURE__ */ new Set();
  if (cat) {
    const hasAnyLesson = [...cat.metas.values()].some((m) => Boolean(m.les));
    if (hasAnyLesson) {
      const pinReceipt = preloadedReceipt !== void 0 ? preloadedReceipt : readReceipt(home, catalog);
      const revSnap = opts.revocations ?? loadRevocationStore(home, {
        path: opts.callerScope?.revocations_path,
        maxAgeS: opts.callerScope?.revocations_max_age_s,
        authorityId: opts.callerScope?.authority_id,
        now: opts.now
      });
      for (const [id, m] of cat.metas) {
        if (!m.les)
          continue;
        const dec = evaluateLessonBoundary(m, {
          callerScope: opts.callerScope,
          audience: opts.audience,
          revocations: revSnap,
          receipt: pinReceipt,
          env: opts.env,
          now: opts.now
        });
        if (!dec.allow) {
          lessonDenied.add(id);
          paths?.delete(id);
          depKnown?.delete(id);
        } else if (dec.isLesson) {
          lessonRevs.set(id, dec.rev);
          if (dec.vaulted) {
            vaultedIds.add(id);
            paths?.set(id, "");
          }
        }
      }
    }
  }
  const sharedOpts = {
    harness,
    known: paths ? new Set(paths.keys()) : null,
    ...depKnown ? { depKnown } : {},
    ...hostShadowed ? { hostShadowed } : {},
    ...untrustedIds.size ? { untrustedIds } : {},
    ...untrustedIds.size || depUntrustedIds.size ? { depUntrustedIds } : {},
    ...reqComp ? { requiredComposes: reqComp } : {},
    ...canonicalIds !== void 0 ? { canonicalIds } : {},
    ...lessonRevs.size ? { lessonRevs } : {},
    ...vaultedIds.size ? { vaultedIds } : {},
    ...lessonDenied.size ? { lessonDenied } : {}
  };
  if (harness === "claude-code" && !opts.pathRouted) {
    const native = (() => {
      try {
        return realpathSync(dir);
      } catch {
        return dir;
      }
    })() + sep;
    const outside = paths ? new Map([...paths].filter(([, path]) => path && !path.startsWith(native))) : null;
    return renderPinnedBlock(pins, {
      ...sharedOpts,
      ...outside?.size ? { paths: outside } : {}
    });
  }
  return renderPinnedBlock(pins, {
    ...sharedOpts,
    ...paths ? { paths } : {},
    ...opts.pathRouted ? { pathRouted: true } : {}
  });
}

export {
  parsePins,
  catalogSkills,
  sessionStartPinnedBlock
};
