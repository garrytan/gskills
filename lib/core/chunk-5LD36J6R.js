import {
  IndexReader
} from "./chunk-OHKNSCUD.js";
import {
  OPENCLAW_SKILL_DIR_NOTE,
  SKILL_DIR_FOOTER_NOTE,
  SKILL_DIR_FOOTER_NOTE_NATIVE,
  canonicalPluginSkillId,
  estimateTokens,
  loadLine,
  quoted
} from "./chunk-WYVE3AH2.js";
import {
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
    for (let d = 0; d < ix.n; d++) {
      const m = ix.meta(d);
      paths.set(m.id, m.path ?? "");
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
    return { paths, ownerOnly, composes, requiredComposes, canonicalIds };
  } catch {
    return null;
  } finally {
    ix?.close();
  }
}
function isHostShadowedId(id, shadowed) {
  if (!shadowed?.size)
    return false;
  if (shadowed.has(id))
    return true;
  if (id.startsWith("gsk:") && shadowed.has(id.slice(4)))
    return true;
  if (!id.includes(":") && shadowed.has(`gsk:${id}`))
    return true;
  return false;
}
function renderPinnedBlock(pins, opts) {
  const cap = opts.cap ?? PIN_BLOCK_TOKEN_CAP;
  if (!opts.known)
    return { block: "", tokens: 0, ids: [], unknown: pins.map((p) => p.name), cut: [] };
  const nonOwner = opts.pinClass === "conversation";
  const isOwnerOnly = (id, parentNs) => {
    if (!opts.ownerOnly?.size)
      return false;
    if (opts.ownerOnly.has(id))
      return true;
    const colon = id.indexOf(":");
    if (colon > 0) {
      if (id.startsWith("gsk:") && opts.ownerOnly.has(id.slice(4)))
        return true;
      return false;
    }
    if (parentNs && opts.ownerOnly.has(`${parentNs}:${id}`))
      return true;
    if (opts.ownerOnly.has(`gsk:${id}`))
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
  const isDepHostShadowed = (dep, parentNs) => {
    if (!opts.hostShadowed?.size)
      return false;
    if (dep.includes(":"))
      return isHostShadowedId(dep, opts.hostShadowed);
    if (parentNs && parentNs !== "gsk") {
      if (opts.known?.has(`${parentNs}:${dep}`) || !opts.known?.has(dep))
        return false;
    }
    return isHostShadowedId(dep, opts.hostShadowed);
  };
  const reqMap = opts.requiredComposes;
  const resolveNextKey = (dep, parentNs) => {
    if (!reqMap)
      return null;
    if (dep.includes(":")) {
      if (reqMap.has(dep))
        return dep;
      if (dep.startsWith("gsk:")) {
        const bare = dep.slice(4);
        if (reqMap.has(bare))
          return bare;
      }
      return null;
    }
    if (parentNs && parentNs !== "gsk") {
      const sameNs = `${parentNs}:${dep}`;
      if (reqMap.has(sameNs))
        return sameNs;
      if (opts.known?.has(sameNs))
        return null;
    } else if (parentNs === "gsk") {
      if (reqMap.has(`gsk:${dep}`))
        return `gsk:${dep}`;
    }
    if (reqMap.has(dep))
      return dep;
    if (!parentNs && reqMap.has(`gsk:${dep}`))
      return `gsk:${dep}`;
    return null;
  };
  const hasShadowedRequiredDep = (p) => {
    if (!opts.hostShadowed?.size || !reqMap?.size)
      return false;
    const visited = /* @__PURE__ */ new Set([p.name]);
    const stack = [p.name];
    while (stack.length > 0) {
      const cur = stack.pop();
      const curNs = cur.includes(":") ? cur.slice(0, cur.indexOf(":")) : void 0;
      for (const d of reqMap.get(cur) ?? []) {
        if (isDepHostShadowed(d, curNs))
          return true;
        const nextKey = resolveNextKey(d, curNs);
        if (nextKey && !visited.has(nextKey)) {
          visited.add(nextKey);
          stack.push(nextKey);
        }
      }
    }
    return false;
  };
  const visible = (p) => opts.known.has(p.name) && !isHostShadowedId(p.name, opts.hostShadowed) && !hasShadowedRequiredDep(p) && !(nonOwner && isOwnerOnly(p.name));
  const valid = pins.filter(visible);
  const unknown = pins.filter((p) => !opts.known.has(p.name)).map((p) => p.name);
  const lines = valid.map((p) => {
    const parentNs = p.name.includes(":") ? p.name.slice(0, p.name.indexOf(":")) : void 0;
    const rawDeps = opts.composes?.get(p.name) ?? [];
    const unshadowedDeps = rawDeps.filter((d) => !isDepHostShadowed(d, parentNs));
    const safeDeps = nonOwner ? unshadowedDeps.filter((d) => !isOwnerOnly(d, parentNs)) : unshadowedDeps;
    const depPart = safeDeps.length ? ` composes: [${safeDeps.map(quoted).join(",")}]` : "";
    return `- id: ${quoted(p.name)}${p.line ? ` when: ${quoted(p.line)}` : ""}${opts.paths?.get(p.name) ? ` path: ${quoted(opts.paths.get(p.name))}` : ""}${depPart}`;
  });
  const anyPath = valid.some((p) => Boolean(opts.paths?.get(p.name)));
  const pathed = opts.harness === "claude-code" && !opts.pathRouted && anyPath;
  const dirNote = opts.harness === "openclaw" ? OPENCLAW_SKILL_DIR_NOTE : anyPath ? SKILL_DIR_FOOTER_NOTE : SKILL_DIR_FOOTER_NOTE_NATIVE;
  const head = `${opts.brief ? "Skills for this session, chosen by this agent's operator, whether or not a skill list shows them." : "Always-available skills, chosen by this agent's operator, whether or not a skill list shows them."} ${loadLine(opts.harness, void 0, { readRoot: opts.readRoot, paths: valid.map((p) => opts.paths?.get(p.name)), pathRouted: opts.pathRouted })} ${dirNote}${pathed ? " A skill listed with a path is outside Claude Code's skills folder: read the SKILL.md at its path instead." : ""}`;
  const tag = opts.brief ? "session_brief" : "pinned_skills";
  const wrap = (body) => [`<${tag}>`, head, ...body, `</${tag}>`].join("\n");
  const kept = [];
  lines.forEach((line, i) => {
    if (estimateTokens(wrap([...kept.map((k) => lines[k]), line])) <= cap)
      kept.push(i);
  });
  if (!kept.length)
    return { block: "", tokens: 0, ids: [], unknown, cut: valid.map((p) => p.name) };
  const block = wrap(kept.map((k) => lines[k]));
  return { block, tokens: estimateTokens(block), ids: kept.map((k) => valid[k].name), unknown, cut: valid.filter((_, i) => !kept.includes(i)).map((p) => p.name) };
}
function sessionStartPinnedBlock(home, harness, pins, dir, opts = {}) {
  const catalog = opts.catalog ?? (harness === "pi" ? "gskills-pi-user" : `${harness}-user`);
  const cat = catalogSkills(home, catalog);
  const paths = cat?.paths ?? null;
  const hostShadowed = opts.hostShadowed?.length ? new Set(opts.hostShadowed) : void 0;
  const reqComp = hostShadowed && cat ? cat.requiredComposes : void 0;
  if (harness === "claude-code" && !opts.pathRouted) {
    const native = (() => {
      try {
        return realpathSync(dir);
      } catch {
        return dir;
      }
    })() + sep;
    const outside = paths ? new Map([...paths].filter(([, path]) => path && !path.startsWith(native))) : null;
    return renderPinnedBlock(pins, { harness, known: paths ? new Set(paths.keys()) : null, ...outside?.size ? { paths: outside } : {}, ...hostShadowed ? { hostShadowed } : {}, ...reqComp ? { requiredComposes: reqComp } : {} });
  }
  return renderPinnedBlock(pins, {
    harness,
    known: paths ? new Set(paths.keys()) : null,
    ...paths ? { paths } : {},
    ...opts.pathRouted ? { pathRouted: true } : {},
    ...hostShadowed ? { hostShadowed } : {},
    ...reqComp ? { requiredComposes: reqComp } : {}
  });
}

export {
  parsePins,
  catalogSkills,
  sessionStartPinnedBlock
};
