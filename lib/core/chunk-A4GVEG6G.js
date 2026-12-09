import {
  applyBookIndexSurfacing
} from "./chunk-HXU47P3O.js";
import {
  resolveSkills
} from "./chunk-MGR2GY2U.js";
import {
  IndexReader
} from "./chunk-6AWVC6KJ.js";
import {
  estimateTokens,
  loadLine,
  quoted
} from "./chunk-H7EYEVP5.js";
import {
  catalogFile,
  validCatalogName
} from "./chunk-HWF65R6X.js";

// dist/resolver/hook-worker.js
import { parentPort, workerData } from "node:worker_threads";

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
function catalogSkillPaths(home, catalog) {
  return catalogSkills(home, catalog)?.paths ?? null;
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
    for (let d = 0; d < ix.n; d++) {
      const m = ix.meta(d);
      paths.set(m.id, m.path ?? "");
      if (m.aud)
        ownerOnly.add(m.id);
      if (m.cmp?.length)
        composes.set(m.id, m.cmp.map((c) => c.id));
    }
    return { paths, ownerOnly, composes };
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
  const visible = (p) => opts.known.has(p.name) && !(nonOwner && isOwnerOnly(p.name));
  const valid = pins.filter(visible);
  const unknown = pins.filter((p) => !opts.known.has(p.name)).map((p) => p.name);
  const lines = valid.map((p) => {
    const parentNs = p.name.includes(":") ? p.name.slice(0, p.name.indexOf(":")) : void 0;
    const rawDeps = opts.composes?.get(p.name) ?? [];
    const safeDeps = nonOwner ? rawDeps.filter((d) => !isOwnerOnly(d, parentNs)) : rawDeps;
    const depPart = safeDeps.length ? ` composes: [${safeDeps.map(quoted).join(",")}]` : "";
    return `- id: ${quoted(p.name)}${p.line ? ` when: ${quoted(p.line)}` : ""}${opts.paths?.get(p.name) ? ` path: ${quoted(opts.paths.get(p.name))}` : ""}${depPart}`;
  });
  const pathed = opts.harness === "claude-code" && valid.some((p) => opts.paths?.get(p.name));
  const head = `${opts.brief ? "Skills for this session, chosen by this agent's operator, whether or not a skill list shows them." : "Always-available skills, chosen by this agent's operator, whether or not a skill list shows them."} ${loadLine(opts.harness, void 0, { readRoot: opts.readRoot, paths: valid.map((p) => opts.paths?.get(p.name)) })}${pathed ? " A skill listed with a path is outside Claude Code's skills folder: read the SKILL.md at its path instead." : ""}`;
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
function sessionStartPinnedBlock(home, harness, pins, dir) {
  const catalog = `${harness}-user`;
  const paths = catalogSkillPaths(home, catalog);
  if (harness === "claude-code") {
    const native = (() => {
      try {
        return realpathSync(dir);
      } catch {
        return dir;
      }
    })() + sep;
    const outside = paths ? new Map([...paths].filter(([, path]) => path && !path.startsWith(native))) : null;
    return renderPinnedBlock(pins, { harness, known: paths ? new Set(paths.keys()) : null, ...outside?.size ? { paths: outside } : {} });
  }
  return renderPinnedBlock(pins, { harness, known: paths ? new Set(paths.keys()) : null, ...paths ? { paths } : {} });
}

// dist/resolver/hook-worker.js
async function startHookWorker(adapters = {}, opts = {}) {
  const { stall } = workerData ?? {};
  if (stall === "load-error")
    throw new Error("forced worker load failure");
  if (stall === "slow-start")
    await new Promise((r) => setTimeout(r, 1500));
  if (stall === "start-hang")
    await new Promise(() => setInterval(() => {
    }, 6e4));
  parentPort.postMessage({ ready: true });
  const message = await new Promise((resolve) => parentPort.once("message", resolve));
  if (stall === "block") {
    const end = Date.now() + 1e4;
    while (Date.now() < end) {
    }
  }
  if (stall === "hang")
    await new Promise(() => setInterval(() => {
    }, 6e4));
  if (stall === "exit")
    await new Promise(() => {
    });
  if (stall === "late")
    await new Promise((r) => setTimeout(r, 300));
  try {
    if ("pins" in message) {
      parentPort.postMessage({ pinned: sessionStartPinnedBlock(message.runtime.paths.stateRoot, message.harness, parsePins(message.pins), message.runtime.paths.claudeUserSkillsDir).block });
    } else {
      const turnT0 = performance.now();
      const r = await resolveSkills(message.input, { runtime: message.runtime, adapters, catalogs: message.catalogs, deadlineMs: message.deadlineMs, failOpen: true, router: message.router, ...message.preloaded?.length ? { preloaded: message.preloaded } : {} });
      let output = r.output;
      let pending = r.pending ?? null;
      if (opts.bookIndexSurfacing !== false && message.bookSurfacing?.enabled) {
        const remainingMs = message.deadlineMs - (performance.now() - turnT0);
        if (remainingMs >= 15) {
          try {
            const turnInput = message.input;
            const prompt = typeof turnInput?.message === "string" ? turnInput.message : "";
            const harness = typeof turnInput?.harness === "string" ? turnInput.harness : "claude-code";
            const pathRouted = harness === "hermes" && message.runtime.hermesPathRouted === true;
            const exclude = Array.isArray(turnInput?.exclude) ? turnInput.exclude.filter((x) => typeof x === "string") : void 0;
            const minMatchStrength = turnInput?.min_match_strength === "name" || turnInput?.min_match_strength === "triggers" || turnInput?.min_match_strength === "routing" || turnInput?.min_match_strength === "body" ? turnInput.min_match_strength : void 0;
            const augmented = applyBookIndexSurfacing(output, pending, {
              stateRoot: message.runtime.paths.stateRoot,
              runtime: message.runtime,
              prompt,
              harness,
              catalogs: message.catalogs,
              pathRouted,
              exclude,
              hidden: message.runtime.hiddenSkills,
              preloaded: message.preloaded,
              minMatchStrength,
              deadlineMs: Math.max(1, remainingMs - 5),
              bookSurfacing: message.bookSurfacing
            });
            output = augmented.output;
            pending = augmented.pending;
          } catch {
          }
        }
      }
      parentPort.postMessage({ output, pending });
    }
  } catch (e) {
    const code = e.code;
    parentPort.postMessage({ error: { code: typeof code === "string" ? code : "skill_resolver_internal" } });
  }
}

export {
  startHookWorker
};
