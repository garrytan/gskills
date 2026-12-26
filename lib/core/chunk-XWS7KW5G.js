import {
  IndexReader,
  commitSession,
  freshState,
  loadSession,
  reserveActivationSession,
  sessionKey
} from "./chunk-SUH7VWDS.js";
import {
  BLOCK_TOKEN_CAP,
  COMPOSE_MAX_CHILDREN_DEFAULT,
  COMPOSE_MAX_DEPTH_DEFAULT,
  COMPOSE_PARENT_PROMOTE_MIN_RATIO_FRAC,
  COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT,
  LESSON_CITE_FOOTER,
  UNKNOWN_SKILL_TOKENS_CONSERVATIVE,
  canonicalPluginSkillId,
  claudePluginRoots,
  createDisabledClaudePluginChecker,
  displayPluginSkillId,
  estimateTokens,
  evaluateLessonBoundary,
  expandStockSkillIds,
  findLiveDocInCatalog,
  isShadowedByLivePluginSibling,
  loadRevocationStore,
  quoted,
  readDisabledClaudePlugins,
  readReceipt,
  readResolverSettings,
  resolveCallerScopeForWorkspace
} from "./chunk-FMSL7RLF.js";
import {
  COMPOSE_SKILL_ID_RE,
  SKILL_COMPOSES_MAX,
  parseSkillDoc,
  yaml
} from "./chunk-N7QXQV4Q.js";
import {
  CLAUDE_PLUGINS_CATALOG,
  catalogFile,
  gbrainStateRoot,
  gskillsStateRoot
} from "./chunk-RMTLTUJJ.js";
import {
  ResolverError,
  formatCliPrefix,
  shellQuote
} from "./chunk-OK4363PQ.js";
import {
  readHeadRegular,
  writeFileAtomic
} from "./chunk-DJ35NZBS.js";

// dist/resolver/host-shadowed.js
import { realpathSync } from "node:fs";
function isMarketplaceDisambiguatedRecord(meta, catalog) {
  return catalog?.receipt.catalog.source.kind === "claude_plugins" || meta.prov === "bundled:gsk" || Boolean(meta.prov?.startsWith("plugin:")) || Boolean((!catalog || catalog.receipt.catalog.source.kind === "json") && meta.path && /(?:^|\/)plugins\/(?:cache|marketplaces)\//.test(meta.path.replace(/\\/g, "/")));
}
function isUnreceiptedProjectCatalog(catalog) {
  return /^(?:claude-code|codex|pi|cursor|gemini|muse|hermes|openclaw|gbrain)-project-/.test(catalog);
}
function namespaceOf(meta, catalog) {
  const raw = meta.ns || (meta.id.indexOf(":") > 0 ? meta.id.slice(0, meta.id.indexOf(":")) : void 0);
  if (!raw)
    return void 0;
  if (isMarketplaceDisambiguatedRecord(meta, catalog)) {
    const at = raw.indexOf("@");
    if (at > 0)
      return raw.slice(0, at);
  }
  return raw;
}
function classifySkillTrust(meta, catalog) {
  if (catalog?.receipt.catalog.scope === "project") {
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
  if (catalog?.receipt.catalog.source.kind === "bundled") {
    return { trusted: true, provider: "bundled:gsk" };
  }
  if (catalog?.receipt.catalog.source.kind === "claude_plugins" && catalog.receipt.catalog.source.claude_dir && meta.path) {
    let entries = catalog.ix?.claudePluginProvidersCache;
    if (entries === void 0) {
      try {
        const { roots, providers } = claudePluginRoots(catalog.receipt.catalog.source.claude_dir);
        const built = [];
        for (let i = 0; i < roots.length; i++) {
          const prov = providers[i];
          if (!prov)
            continue;
          let realRoot = roots[i];
          try {
            realRoot = realpathSync(realRoot);
          } catch {
          }
          built.push({ realRoot: realRoot.replace(/\\/g, "/").replace(/\/+$/, ""), provider: prov });
        }
        built.sort((a, b) => b.realRoot.length - a.realRoot.length);
        entries = built;
      } catch {
        entries = null;
      }
      if (catalog.ix)
        catalog.ix.claudePluginProvidersCache = entries;
    }
    if (entries?.length) {
      let normPath = meta.path;
      try {
        normPath = realpathSync(normPath);
      } catch {
      }
      normPath = normPath.replace(/\\/g, "/");
      for (const entry of entries) {
        if (normPath === entry.realRoot || normPath.startsWith(`${entry.realRoot}/`)) {
          return entry.provider === "bundled:gsk" ? { trusted: true, provider: "bundled:gsk" } : { trusted: false, provider: entry.provider };
        }
      }
    }
  }
  const ns = meta.ns ?? (meta.id.includes(":") ? meta.id.slice(0, meta.id.indexOf(":")) : void 0);
  if (ns) {
    if (namespaceOf(meta, catalog) === "gsk" && meta.path) {
      const norm = meta.path.replace(/\\/g, "/");
      if (/(?:^|\/)plugins\/(?:cache|marketplaces)\/gsk-local\//.test(norm)) {
        return { trusted: true, provider: "bundled:gsk" };
      }
    }
    return { trusted: false, provider: `plugin:${ns}` };
  }
  return { trusted: true, provider: catalog ? `local:${catalog.name}` : "local:unknown" };
}
function isHostShadowedId(id, shadowed, canonicalIds) {
  if (!id || !shadowed?.size)
    return false;
  const checkOne = (candidate) => {
    if (shadowed.has(candidate))
      return true;
    if (candidate.startsWith("gsk@gsk-local:")) {
      const slug = candidate.slice("gsk@gsk-local:".length);
      if (slug && (shadowed.has(`gsk:${slug}`) || shadowed.has(slug)))
        return true;
    }
    if (candidate.startsWith("gsk:") && shadowed.has(candidate.slice(4)))
      return true;
    if (!candidate.includes(":") && shadowed.has(`gsk:${candidate}`))
      return true;
    return false;
  };
  if (checkOne(id))
    return true;
  const mappedCanon = canonicalIds?.get(id);
  if (mappedCanon && checkOne(mappedCanon))
    return true;
  return false;
}
function isTrustedHostShadowedSkill(meta, catalog, shadowed, extraIds) {
  if (!shadowed?.size)
    return false;
  let matched = isHostShadowedId(meta.id, shadowed);
  if (!matched) {
    const canon = canonicalPluginSkillId(meta);
    if (canon !== null && isHostShadowedId(canon, shadowed))
      matched = true;
  }
  if (!matched && extraIds) {
    for (const extra of extraIds) {
      if (isHostShadowedId(extra, shadowed)) {
        matched = true;
        break;
      }
    }
  }
  if (!matched)
    return false;
  return classifySkillTrust(meta, catalog).trusted;
}
function lookupHostShadowedReason(reasons, ...ids) {
  if (!reasons)
    return void 0;
  const wanted = expandStockSkillIds(ids.filter((x) => typeof x === "string" && x.length > 0));
  if (!wanted.size)
    return void 0;
  for (const key of wanted) {
    if (Object.prototype.hasOwnProperty.call(reasons, key))
      return reasons[key];
  }
  for (const [k, v] of Object.entries(reasons)) {
    if (k.startsWith("gsk@gsk-local:")) {
      const slug = k.slice("gsk@gsk-local:".length);
      if (slug && (wanted.has(`gsk:${slug}`) || wanted.has(slug)))
        return v;
    }
  }
  return void 0;
}
function composeHostShadowedFix(target, opts = {}) {
  if (!target)
    return "this prerequisite is shadowed by a local skill in the current host configuration";
  const prefix = formatCliPrefix(opts.cliPrefix?.length ? opts.cliPrefix : ["gskills"]);
  const parentLabel = opts.parent ? `${opts.parent} cannot run without stock ${target}` : "keeping your personal folder requires no action";
  if (opts.stockInstalled === false) {
    return `move or rename your personal ${target} folder outside host discovery, then run gskills sync to restore stock ${target} and refresh the catalog (or keep your personal folder; ${parentLabel})`;
  }
  const cat = opts.catalog ? shellQuote(opts.catalog) : "<catalog>";
  return `move or rename your personal ${target} folder outside host discovery, then run ${prefix}skills index build --catalog ${cat} (or keep your personal folder; ${parentLabel})`;
}

// dist/util/codex-schema.js
var object = (x) => !!x && typeof x === "object" && !Array.isArray(x);
var events = /* @__PURE__ */ new Set([
  "PreModelRequest",
  "PostModelRequest",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PreCompact",
  "PostCompact",
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "Interrupt"
]);
var fields = {
  command: [
    "command",
    "commandWindows",
    "command_windows",
    "timeout",
    "async",
    "statusMessage",
    "additionalContextLimit"
  ],
  mcp_tool: ["server", "tool", "input", "timeout", "statusMessage"],
  prompt: [],
  agent: []
};
var allowed = (x, keys) => Object.keys(x).every((k) => keys.includes(k));
function tomlValue(v) {
  if (v === null || typeof v === "number" && (!Number.isFinite(v) || Number.isInteger(v) && !Number.isSafeInteger(v)))
    return false;
  return Array.isArray(v) ? v.every(tomlValue) : object(v) ? Object.values(v).every(tomlValue) : true;
}
function validateCodexHooks(doc) {
  const bad = () => {
    throw new Error("Invalid Codex hooks.json: leaving both files unchanged.");
  };
  if (!object(doc) || !allowed(doc, ["description", "hooks"]) || doc.description != null && typeof doc.description !== "string")
    return bad();
  if (doc.hooks === void 0)
    return;
  if (!object(doc.hooks))
    return bad();
  for (const [event, groups] of Object.entries(doc.hooks)) {
    if (!events.has(event) || !Array.isArray(groups))
      return bad();
    for (const group of groups) {
      if (!object(group) || !allowed(group, ["hooks", "matcher"]) || group.matcher != null && typeof group.matcher !== "string")
        return bad();
      if (group.hooks === void 0)
        continue;
      if (!Array.isArray(group.hooks))
        return bad();
      for (const h of group.hooks) {
        if (!object(h) || typeof h.type !== "string" || !Object.hasOwn(fields, h.type) || !allowed(h, ["type", ...fields[h.type]]))
          return bad();
        if (h.type === "command" && typeof h.command !== "string" || h.type === "mcp_tool" && (typeof h.tool !== "string" || typeof h.server !== "string" || h.input !== void 0 && (!object(h.input) || !tomlValue(h.input))))
          return bad();
        if (["timeout", "additionalContextLimit"].some((k) => h[k] !== void 0 && !(typeof h[k] === "number" && Number.isSafeInteger(h[k]) && h[k] >= 0)))
          return bad();
        if (h.async !== void 0 && typeof h.async !== "boolean" || ["commandWindows", "command_windows", "statusMessage"].some((k) => h[k] !== void 0 && typeof h[k] !== "string"))
          return bad();
      }
    }
  }
}

// dist/util/hook-toml.js
function tokenize(text) {
  let pos = 0;
  let line = 0;
  let lineStart = 0;
  const err = (kind) => new Error(`Invalid hook configuration at line ${line + 1}: ${kind}`);
  const at = (s) => text.startsWith(s, pos);
  const nl = () => {
    line++;
    pos++;
    lineStart = pos;
  };
  const ws = () => {
    while (pos < text.length && (text[pos] === " " || text[pos] === "	" || text[pos] === "\r" && text[pos + 1] === "\n"))
      pos++;
  };
  const comment = () => {
    if (text[pos] === "#")
      while (pos < text.length && text[pos] !== "\n")
        pos++;
  };
  const eol = () => {
    ws();
    comment();
    if (pos < text.length && text[pos] !== "\n")
      throw err("unexpected text after a statement");
    if (pos < text.length)
      nl();
  };
  const basic = () => {
    pos++;
    let out = "";
    while (pos < text.length && text[pos] !== '"') {
      if (text[pos] === "\n")
        throw err("unterminated string");
      if (text[pos] === "\\") {
        const c = text[pos + 1];
        const simple = { b: "\b", t: "	", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
        if (Object.hasOwn(simple, c)) {
          out += simple[c];
          pos += 2;
          continue;
        }
        const m = (c === "u" ? /^[0-9A-Fa-f]{4}/ : c === "U" ? /^[0-9A-Fa-f]{8}/ : null)?.exec(text.slice(pos + 2));
        if (!m)
          throw err("invalid escape");
        out += String.fromCodePoint(parseInt(m[0], 16));
        pos += 2 + m[0].length;
        continue;
      }
      out += text[pos++];
    }
    if (pos >= text.length)
      throw err("unterminated string");
    pos++;
    return out;
  };
  const literal = () => {
    const end = text.indexOf("'", pos + 1);
    const nlAt = text.indexOf("\n", pos + 1);
    if (end < 0 || nlAt >= 0 && nlAt < end)
      throw err("unterminated string");
    const out = text.slice(pos + 1, end);
    pos = end + 1;
    return out;
  };
  const key = () => {
    const segs = [];
    let quotedLiteral = false;
    for (; ; ) {
      ws();
      if (text[pos] === '"')
        segs.push(basic());
      else if (text[pos] === "'") {
        segs.push(literal());
        quotedLiteral = true;
      } else {
        const bare = /[A-Za-z0-9_-]+/y;
        bare.lastIndex = pos;
        if (!bare.test(text))
          throw err("invalid key");
        segs.push(text.slice(pos, bare.lastIndex));
        pos = bare.lastIndex;
      }
      ws();
      if (text[pos] !== ".")
        return { segs, literal: quotedLiteral };
      pos++;
    }
  };
  let multiline = false;
  const value = () => {
    if (at('"""') || at("'''")) {
      const q = text.slice(pos, pos + 3);
      pos += 3;
      for (; ; ) {
        if (pos >= text.length)
          throw err("unterminated string");
        if (q === '"""' && text[pos] === "\\") {
          if (text[pos + 1] === "\n") {
            pos++;
            nl();
          } else
            pos += 2;
          continue;
        }
        if (at(q)) {
          pos += 3;
          let extra = 0;
          while (extra < 2 && text[pos] === q[0]) {
            pos++;
            extra++;
          }
          return;
        }
        if (text[pos] === "\n") {
          multiline = true;
          nl();
        } else
          pos++;
      }
    }
    if (text[pos] === '"')
      return void basic();
    if (text[pos] === "'")
      return void literal();
    if (text[pos] === "[" || text[pos] === "{") {
      const close = text[pos] === "[" ? "]" : "}";
      pos++;
      for (; ; ) {
        while (pos < text.length && /[ \t\r\n,]/.test(text[pos])) {
          if (text[pos] === "\n")
            nl();
          else
            pos++;
        }
        if (text[pos] === "#") {
          comment();
          continue;
        }
        if (pos >= text.length)
          throw err("unterminated " + (close === "]" ? "array" : "inline table"));
        if (text[pos] === close) {
          pos++;
          return;
        }
        if (close === "}") {
          key();
          ws();
          if (text[pos] !== "=")
            throw err("expected =");
          pos++;
          ws();
        }
        value();
      }
    }
    const m = /^(?:\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?|[^\s#,\]}]+)/.exec(text.slice(pos, pos + 256));
    if (!m)
      throw err("expected a value");
    pos += m[0].length;
  };
  const stmts = [];
  while (pos < text.length) {
    ws();
    if (text[pos] === "\n") {
      nl();
      continue;
    }
    if (text[pos] === "#") {
      comment();
      continue;
    }
    if (pos >= text.length)
      break;
    const start = line;
    if (text[pos] === "[") {
      const array = text[pos + 1] === "[";
      pos += array ? 2 : 1;
      const k2 = key();
      if (!at(array ? "]]" : "]"))
        throw err("unterminated table header");
      pos += array ? 2 : 1;
      stmts.push({ type: "header", path: k2.segs, literal: k2.literal, array, start, end: line });
      eol();
      continue;
    }
    const k = key();
    if (text[pos] !== "=")
      throw err("expected =");
    pos++;
    ws();
    const from = pos;
    multiline = false;
    value();
    stmts.push({
      type: "kv",
      key: k.segs,
      literal: k.literal,
      value: text.slice(from, pos),
      inline: text[from] === "{",
      multiline,
      start,
      end: line
    });
    eol();
  }
  return stmts;
}

// dist/util/codex-inventory.js
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { realpathSync as realpathSync2 } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
function codexTrustPrefix(p, env = process.env) {
  return env.CODEX_HOME ? join(realpathSync2(dirname(p)), basename(p)) : resolve(p);
}
function decode(value) {
  if (value.startsWith("'") && value.endsWith("'"))
    return value.slice(1, -1);
  try {
    return JSON.parse(value);
  } catch {
    return void 0;
  }
}
async function boundedText(p) {
  if ((await stat(p)).size > 1024 * 1024)
    throw new Error("Hook configuration is too large.");
  return readFile(p, "utf8");
}
async function codexInventory(runtime, event, cwd, env) {
  const approvals = /* @__PURE__ */ new Map();
  const projectDecisions = /* @__PURE__ */ new Map();
  const ancestry = [];
  for (let cur = resolve(cwd); ; cur = dirname(cur)) {
    ancestry.unshift(cur);
    if (dirname(cur) === cur || await stat(join(cur, ".git")).then(() => true, () => false))
      break;
  }
  try {
    let table = [];
    for (const st of tokenize(await boundedText(runtime.paths.codexConfigFile))) {
      if (st.type === "header") {
        table = st.array ? [] : st.path;
        continue;
      }
      const keys = [...table, ...st.key];
      if (keys.length === 4 && keys[0] === "hooks" && keys[1] === "state") {
        const row = approvals.get(keys[2]) ?? /* @__PURE__ */ new Map();
        row.set(keys[3], decode(st.value));
        approvals.set(keys[2], row);
      }
      if (keys.length === 3 && keys[0] === "projects" && keys[2] === "trust_level")
        projectDecisions.set(resolve(keys[1]), decode(st.value) === "trusted");
    }
  } catch {
    approvals.clear();
    projectDecisions.clear();
  }
  const projectFiles = [];
  let projectTrusted = false;
  for (const path of ancestry) {
    if (projectDecisions.has(path))
      projectTrusted = projectDecisions.get(path);
    if (projectTrusted)
      projectFiles.push(join(path, ".codex", "hooks.json"));
    else
      projectFiles.length = 0;
  }
  const out = [];
  const managed = new Set(runtime.paths.codexManagedHooks ?? []);
  for (const path of /* @__PURE__ */ new Set([...managed, runtime.paths.codexHooksFile, ...projectFiles])) {
    try {
      const doc = JSON.parse(await boundedText(path));
      validateCodexHooks(doc);
      const groups = doc.hooks?.[event] ?? [];
      for (const [gi, g] of groups.entries())
        for (const [hi, h] of (g.hooks ?? []).entries()) {
          if (h.type !== "command")
            continue;
          const command = process.platform === "win32" ? h.commandWindows ?? h.command_windows ?? h.command : h.command;
          if (!managed.has(path)) {
            const label = event === "SessionStart" ? "session_start" : "user_prompt_submit";
            const state = approvals.get(codexTrustPrefix(path, env) + ":" + label + ":" + gi + ":" + hi);
            const prior = state?.get("trusted_hash");
            if (typeof prior !== "string" || state?.get("enabled") === false)
              continue;
            const handler = {
              ...h.additionalContextLimit !== void 0 && h.additionalContextLimit !== 2500 ? { additionalContextLimit: h.additionalContextLimit } : {},
              async: h.async ?? false,
              command,
              ...h.statusMessage !== void 0 ? { statusMessage: h.statusMessage } : {},
              timeout: Math.max(1, h.timeout ?? 600),
              type: "command"
            };
            const identity = {
              event_name: label,
              hooks: [handler],
              ...event === "SessionStart" && g.matcher != null ? { matcher: g.matcher } : {}
            };
            if (prior !== "sha256:" + createHash("sha256").update(JSON.stringify(identity)).digest("hex"))
              continue;
          }
          out.push({ command });
        }
    } catch {
      continue;
    }
  }
  return out;
}

// dist/util/lane-identity.js
var SKILL_RESOLVER_LANE = "skill-resolver";
var SKILL_RESOLVER_MARKER = "skill-resolver-v1";
var SKILL_RESOLVER_LANE_TOKEN = "GBRAIN_HOOK_LANE=skill-resolver";
function isSkillResolverCommand(command) {
  return typeof command === "string" && /(?:^|[\s'])(?:GBRAIN|GSKILLS)_HOOK_LANE=skill-resolver(?=[\s']|$)/.test(command) && /\shook\s/.test(command);
}
function isSkillResolverEntry(entry) {
  if (!entry || typeof entry !== "object")
    return false;
  const e = entry;
  return e._gbrain === SKILL_RESOLVER_MARKER || e._gskills === SKILL_RESOLVER_MARKER || isSkillResolverCommand(e.command);
}
function dispatcherScript(words, sub, harness) {
  let i = /(?:^|[\\/])env$/.test(words[0] ?? "") ? 1 : 0;
  while (/^GSKILLS_(?:HOME|STATE_ROOT)=/.test(words[i] ?? ""))
    i++;
  if (!/(?:^|[\\/])bun(?:\.exe)?$/.test(words[i++] ?? ""))
    return;
  if (words[i] === "--no-env-file" && /^--config=(?:\/dev\/null|NUL)$/.test(words[i + 1] ?? ""))
    i += 2;
  if (/^--tsconfig-override=(?:\/dev\/null|C:\\NUL)$/.test(words[i] ?? ""))
    i++;
  if (/^--env-file=(?:\/dev\/null|C:\\NUL)$/.test(words[i] ?? ""))
    i++;
  let end = words.length;
  while (end > i && /^GSKILLS_(?:HOME|STATE_ROOT)=/.test(words[end - 1]))
    end--;
  if (end - i === 4 && /(?:^|[\\/])hooks[\\/]gskills-hook\.mjs$/.test(words[i] ?? "") && words[i + 1] === sub && words[i + 2] === "--harness" && words[i + 3] === harness)
    return words[i];
}

// dist/util/hermes-allowlist.js
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync as realpathSync3, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname as dirname2, join as join2 } from "node:path";
var HERMES_ALLOWLIST_MAX_BYTES = 1024 * 1024;
var HermesAllowlistError = class extends Error {
  code;
  details;
  constructor(code, message, details = {}) {
    super(message);
    this.name = "HermesAllowlistError";
    this.code = code;
    this.details = details;
  }
};
function findOnPath(name, env) {
  const raw = env.PATH || "";
  for (const dir of raw.split(":")) {
    if (!dir)
      continue;
    const candidate = join2(dir, name);
    try {
      const st = lstatSync(candidate);
      if (st.isFile() || st.isSymbolicLink())
        return candidate;
    } catch {
    }
  }
  return null;
}
function resolveHermesPython(hermesBin, env = process.env) {
  if (hermesBin) {
    try {
      const real = realpathSync3(hermesBin);
      const binDir = dirname2(real);
      for (const name of ["python3", "python"]) {
        const sibling = join2(binDir, name);
        if (existsSync(sibling))
          return sibling;
      }
      const head = readFileSync(real, "utf8").slice(0, 256);
      const shebang = /^#!\s*([^\r\n]+)/.exec(head)?.[1]?.trim();
      const interp = shebang && !shebang.includes("env ") ? shebang.split(/\s+/)[0] : null;
      if (interp && /(?:^|[\\/])python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(interp) && existsSync(interp)) {
        return interp;
      }
    } catch {
    }
  }
  return findOnPath("python3", env) ?? findOnPath("python", env);
}
var SCRIPT_EXTS = [".sh", ".bash", ".zsh", ".fish", ".py", ".pyw", ".rb", ".pl", ".lua", ".js", ".mjs", ".cjs", ".ts"];
function splitShellWordsSimple(command) {
  const out = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && ch === "\\" && i + 1 < command.length) {
        cur += command[++i];
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      cur += command[++i];
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur)
    out.push(cur);
  return out.length ? out : [command];
}
function commandScriptPath(command) {
  const parts = splitShellWordsSimple(command);
  for (const p of parts) {
    const lo = p.toLowerCase();
    if (SCRIPT_EXTS.some((ext) => lo.endsWith(ext)))
      return p;
  }
  for (const p of parts) {
    if (p.includes("/") || p.startsWith("~"))
      return p;
  }
  return parts[0] ?? command;
}
function isHermesApprovalMtimeFresh(entry, env = process.env) {
  if (!entry || !entry.script_mtime_at_approval)
    return true;
  const recordedMs = Date.parse(String(entry.script_mtime_at_approval));
  if (!Number.isFinite(recordedMs))
    return false;
  let p = commandScriptPath(entry.command);
  if (!p)
    return true;
  if (p.startsWith("~/"))
    p = join2(env.HOME || homedir(), p.slice(2));
  try {
    const st = statSync(p);
    return Math.abs(st.mtimeMs - recordedMs) <= 2;
  } catch {
    return false;
  }
}
function inspectHermesAllowlist(allowlistPath) {
  let st;
  try {
    st = lstatSync(allowlistPath);
  } catch (e) {
    if (e.code === "ENOENT") {
      return { exists: false, valid: true, approvals: [] };
    }
    return {
      exists: true,
      valid: false,
      error: { code: "GSKILLS_HERMES_ALLOWLIST_REFUSED", message: `Cannot stat ${allowlistPath}: ${e.message}` },
      approvals: []
    };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      exists: true,
      valid: false,
      error: { code: "GSKILLS_HERMES_ALLOWLIST_REFUSED", message: `${allowlistPath} is a symbolic link or non-regular file.` },
      approvals: []
    };
  }
  if (st.size > HERMES_ALLOWLIST_MAX_BYTES) {
    return {
      exists: true,
      valid: false,
      error: { code: "GSKILLS_HERMES_ALLOWLIST_REFUSED", message: `${allowlistPath} exceeds the 1 MiB safety limit.` },
      approvals: []
    };
  }
  try {
    const raw = readFileSync(allowlistPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        exists: true,
        valid: false,
        error: { code: "GSKILLS_HERMES_ALLOWLIST_REFUSED", message: `${allowlistPath} must contain a JSON object.` },
        approvals: []
      };
    }
    const obj = parsed;
    if (obj.approvals !== void 0 && !Array.isArray(obj.approvals)) {
      return {
        exists: true,
        valid: false,
        error: { code: "GSKILLS_HERMES_ALLOWLIST_REFUSED", message: `${allowlistPath} "approvals" field must be an array.` },
        approvals: []
      };
    }
    const approvals = (Array.isArray(obj.approvals) ? obj.approvals : []).filter((e) => Boolean(e && typeof e === "object" && !Array.isArray(e) && typeof e.event === "string" && typeof e.command === "string"));
    return { exists: true, valid: true, approvals };
  } catch (e) {
    return {
      exists: true,
      valid: false,
      error: { code: "GSKILLS_HERMES_ALLOWLIST_REFUSED", message: `Malformed JSON in ${allowlistPath}: ${e.message}` },
      approvals: []
    };
  }
}
var PYTHON_FLOCK_RMW = `
import datetime, errno, fcntl, json, os, shlex, stat, sys, tempfile, time

SCRIPT_EXTS = (".sh", ".bash", ".zsh", ".fish", ".py", ".pyw", ".rb", ".pl", ".lua", ".js", ".mjs", ".cjs", ".ts")
MAX_BYTES = 1024 * 1024

def command_script_path(command):
    try:
        parts = shlex.split(command) or [command]
    except ValueError:
        return command
    for p in parts:
        if p.lower().endswith(SCRIPT_EXTS):
            return p
    for p in parts:
        if "/" in p or p.startswith("~"):
            return p
    return parts[0]

def script_mtime_iso(command):
    p = command_script_path(command)
    try:
        mtime = os.path.getmtime(os.path.expanduser(p)) if p else None
    except OSError:
        return None
    if mtime is None:
        return None
    return datetime.datetime.fromtimestamp(mtime, tz=datetime.timezone.utc).isoformat().replace("+00:00", "Z")

def utc_now_iso():
    return datetime.datetime.now(tz=datetime.timezone.utc).isoformat().replace("+00:00", "Z")

def fail(code, msg):
    sys.stdout.write(json.dumps({"ok": False, "code": code, "message": msg}))
    sys.exit(0)

req = json.loads(sys.stdin.read())
allowlist_path = req["allowlistPath"]
lock_path = allowlist_path + ".lock"
timeout_ms = int(req.get("timeoutMs", 3000))
mode = req["mode"]
dry_run = bool(req.get("dryRun", False))
is_upgrade = bool(req.get("isUpgrade", False))
force_approve = bool(req.get("forceApprove", False))

parent = os.path.dirname(allowlist_path)
if parent and not dry_run:
    os.makedirs(parent, mode=0o700, exist_ok=True)

for target in (allowlist_path, lock_path):
    try:
        st = os.lstat(target)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            fail("ALLOWLIST_REFUSED", f"{target} is a symbolic link or non-regular file.")
    except FileNotFoundError:
        pass

lock_fd = None
if not dry_run:
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    try:
        lock_fd = os.open(lock_path, flags, 0o600)
    except OSError as exc:
        fail("ALLOWLIST_REFUSED", f"Cannot open lockfile {lock_path}: {exc}")

    deadline = time.monotonic() + (timeout_ms / 1000.0)
    locked = False
    while True:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            locked = True
            break
        except OSError as exc:
            if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK):
                os.close(lock_fd)
                fail("LOCK_BUSY", f"flock failed on {lock_path}: {exc}")
            if time.monotonic() >= deadline:
                os.close(lock_fd)
                fail("LOCK_BUSY", f"Timed out waiting {timeout_ms}ms for Hermes allowlist lock {lock_path}.")
            time.sleep(0.025)

try:
    existed = os.path.exists(allowlist_path)
    if existed:
        st = os.lstat(allowlist_path)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            fail("ALLOWLIST_REFUSED", f"{allowlist_path} is a symbolic link or non-regular file.")
        if st.st_size > MAX_BYTES:
            fail("ALLOWLIST_REFUSED", f"{allowlist_path} exceeds 1 MiB safety limit.")
        with open(allowlist_path, "r", encoding="utf-8-sig") as fh:
            raw_text = fh.read()
        try:
            data = json.loads(raw_text)
        except Exception as exc:
            fail("ALLOWLIST_REFUSED", f"Malformed JSON in {allowlist_path}: {exc}")
        if not isinstance(data, dict):
            fail("ALLOWLIST_REFUSED", f"{allowlist_path} must contain a JSON object.")
        if "approvals" in data and not isinstance(data["approvals"], list):
            fail("ALLOWLIST_REFUSED", f"{allowlist_path} approvals field must be a JSON array.")
        if "approvals" not in data:
            data["approvals"] = []
    else:
        data = {"approvals": []}

    before_json = json.dumps(data, sort_keys=True, indent=2) + "\\n"
    approvals = list(data.get("approvals", []))

    def matches(entry, ev, cmd):
        return isinstance(entry, dict) and entry.get("event") == ev and entry.get("command") == cmd

    added = []
    already_present = []
    refreshed = []
    revoked_by_user = []
    pruned = []
    removed = []

    if mode == "approve":
        initial_approvals = list(approvals)
        prior_owned = {(t["event"], t["command"]) for t in req.get("priorOwned", [])}
        prune_set = {(t["event"], t["command"]) for t in req.get("pruneApprovals", [])}
        want_list = req.get("approvals", [])
        want_set = {(t["event"], t["command"]) for t in want_list}
        respect_live = req.get("respectLiveRevocationsOf") or []
        revoked_after_events = set()
        for rt in respect_live:
            rev, rcmd = rt["event"], rt["command"]
            if not any(matches(e, rev, rcmd) for e in initial_approvals):
                revoked_after_events.add(rev)

        # Prune stale gskills approvals that are no longer desired
        if prune_set:
            kept = []
            for e in approvals:
                pair = (e.get("event"), e.get("command")) if isinstance(e, dict) else (None, None)
                if pair in prune_set and pair not in want_set:
                    pruned.append({"event": pair[0], "command": pair[1]})
                    continue
                kept.append(e)
            approvals = kept

        now_iso = utc_now_iso()
        for t in want_list:
            ev, cmd = t["event"], t["command"]
            if ev in revoked_after_events:
                revoked_by_user.append({"event": ev, "command": cmd})
                continue
            idx = next((i for i, e in enumerate(approvals) if matches(e, ev, cmd)), None)
            mtime_now = script_mtime_iso(cmd)
            if idx is not None:
                entry = dict(approvals[idx])
                if (ev, cmd) in prior_owned or force_approve:
                    if mtime_now and entry.get("script_mtime_at_approval") != mtime_now:
                        entry["script_mtime_at_approval"] = mtime_now
                        approvals[idx] = entry
                        refreshed.append({"event": ev, "command": cmd})
                already_present.append({"event": ev, "command": cmd})
            else:
                # Respect prior user revocation on upgrade unless explicitly forced!
                # If gskills owned a hook for this event before, and none of the prior owned
                # tuples for this event remain in the allowlist, the user revoked it.
                prior_for_event = [p for p in prior_owned if p[0] == ev]
                any_prior_still_present = any(
                    any(matches(e, pe, pc) for e in initial_approvals) for (pe, pc) in prior_for_event
                )
                if is_upgrade and prior_for_event and not any_prior_still_present and not force_approve:
                    revoked_by_user.append({"event": ev, "command": cmd})
                    continue
                approvals.append({
                    "event": ev,
                    "command": cmd,
                    "approved_at": now_iso,
                    "script_mtime_at_approval": mtime_now,
                })
                added.append({"event": ev, "command": cmd})
    elif mode == "revoke":
        rem_set = {(t["event"], t["command"]) for t in req.get("removeApprovals", [])}
        kept = []
        for e in approvals:
            pair = (e.get("event"), e.get("command")) if isinstance(e, dict) else (None, None)
            if pair in rem_set:
                removed.append({"event": pair[0], "command": pair[1]})
                continue
            kept.append(e)
        approvals = kept

    data["approvals"] = approvals
    after_json = json.dumps(data, sort_keys=True, indent=2) + "\\n"
    changed = (not existed and bool(added)) or (existed and after_json != before_json)

    if changed and not dry_run:
        fd, tmp_path = tempfile.mkstemp(prefix=".shell-hooks-allowlist.", suffix=".tmp", dir=parent or ".")
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(after_json)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_path, allowlist_path)
            try:
                os.chmod(allowlist_path, 0o600)
            except OSError:
                pass
        except Exception:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise

    sys.stdout.write(json.dumps({
        "ok": True,
        "changed": changed,
        "added": added,
        "alreadyPresent": already_present,
        "refreshed": refreshed,
        "revokedByUser": revoked_by_user,
        "pruned": pruned,
        "removed": removed,
    }))
finally:
    if lock_fd is not None:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        except OSError:
            pass
        try:
            os.close(lock_fd)
        except OSError:
            pass
`;
function updateHermesAllowlist(allowlistPath, ops, opts = {}) {
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? 3e3;
  const python = resolveHermesPython(opts.hermesBin, env);
  if (!python) {
    throw new HermesAllowlistError("GSKILLS_HERMES_ALLOWLIST_REFUSED", "Cannot update Hermes allowlist: python3 was not found beside hermes or on PATH. Install Python 3 or put Hermes venv on PATH.", { allowlistPath, missingPython: true });
  }
  const payload = JSON.stringify({
    allowlistPath,
    timeoutMs,
    mode: ops.mode,
    approvals: ops.approvals ?? [],
    priorOwned: ops.priorOwned ?? [],
    pruneApprovals: ops.pruneApprovals ?? [],
    removeApprovals: ops.removeApprovals ?? [],
    isUpgrade: Boolean(ops.isUpgrade),
    forceApprove: Boolean(ops.forceApprove),
    respectLiveRevocationsOf: ops.respectLiveRevocationsOf ?? [],
    dryRun: Boolean(ops.dryRun)
  });
  const parentDir = dirname2(allowlistPath);
  const safeCwd = existsSync(parentDir) ? parentDir : void 0;
  const r = spawnSync(python, ["-I", "-c", PYTHON_FLOCK_RMW], {
    input: payload,
    encoding: "utf8",
    env,
    ...safeCwd ? { cwd: safeCwd } : {},
    timeout: Math.max(1e4, timeoutMs + 5e3)
  });
  if (r.error || r.status !== 0) {
    const detail = (r.stderr || r.error?.message || `exit ${r.status}`).trim();
    throw new HermesAllowlistError("GSKILLS_HERMES_ALLOWLIST_REFUSED", `Failed to update Hermes allowlist ${allowlistPath}: ${detail}`, { allowlistPath, stderr: detail });
  }
  let out;
  try {
    out = JSON.parse(r.stdout.trim());
  } catch (e) {
    throw new HermesAllowlistError("GSKILLS_HERMES_ALLOWLIST_REFUSED", `Unexpected allowlist helper output: ${e.message}`, { allowlistPath, stdout: r.stdout.slice(0, 300) });
  }
  if (!out.ok) {
    const code = out.code === "LOCK_BUSY" ? "GSKILLS_HERMES_LOCK_BUSY" : "GSKILLS_HERMES_ALLOWLIST_REFUSED";
    throw new HermesAllowlistError(code, String(out.message || "Hermes allowlist update refused."), { allowlistPath });
  }
  return {
    changed: Boolean(out.changed),
    added: out.added ?? [],
    alreadyPresent: out.alreadyPresent ?? [],
    refreshed: out.refreshed ?? [],
    revokedByUser: out.revokedByUser ?? [],
    pruned: out.pruned ?? [],
    removed: out.removed ?? []
  };
}

// dist/util/shell-words.js
function shellWords(command) {
  if (process.platform === "win32") {
    if (/^[\w:\\.~-]+(?: "[^"]*")+$/.test(command))
      return command.slice(0, -1).split(/" "| "/);
    if (/^&(?: '(?:[^']|'')*')+$/.test(command))
      return [...command.matchAll(/ '((?:[^']|'')*)'/g)].map((m) => m[1].replaceAll("''", "'"));
  }
  const words = [];
  let word = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === " " || c === "	" || c === "\n") {
      if (word !== null)
        words.push(word);
      word = null;
      continue;
    }
    word ??= "";
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close < 0)
        return null;
      word += command.slice(i + 1, close);
      i = close;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        if (command[j] === "\\" && j + 1 < command.length && '$`"\\\n'.includes(command[j + 1]))
          j++;
        word += command[j];
      }
      if (j >= command.length)
        return null;
      i = j;
    } else if (c === "\\" && i + 1 < command.length) {
      word += command[++i];
    } else {
      word += c;
    }
  }
  if (word !== null)
    words.push(word);
  return words;
}

// dist/util/carriers.js
import { homedir as homedir2 } from "node:os";
import { join as join3, relative } from "node:path";
import { access, constants, readFile as readFile2, stat as stat2 } from "node:fs/promises";
var LANE_PAYLOAD_CHARS_DEFAULT = 4e3;
var LANE_PAYLOAD_CHARS_MIN = 500;
var LANE_PAYLOAD_CHARS_MAX = 1e4;
var CONFIG_CAP_BYTES = 1024 * 1024;
async function readJsonFile(path, cap = CONFIG_CAP_BYTES) {
  if ((await stat2(path)).size > cap)
    throw new Error("too large");
  return JSON.parse((await readFile2(path, "utf8")).replace(/^\uFEFF/, ""));
}
var HERMES_TRUTHY = /* @__PURE__ */ new Set(["1", "true", "yes", "on"]);
var HERMES_SCRIPT_EXTS = [".sh", ".bash", ".zsh", ".fish", ".py", ".pyw", ".rb", ".pl", ".lua", ".js", ".mjs", ".cjs", ".ts"];
function isTruthyEnv(v) {
  return typeof v === "string" && HERMES_TRUTHY.has(v.trim().toLowerCase());
}
function expandTilde(p, env) {
  const home = env.HOME || env.USERPROFILE || homedir2();
  if (p === "~")
    return home;
  if (p.startsWith("~/") || p.startsWith("~\\"))
    return join3(home, p.slice(2));
  return p;
}
async function hermesScriptRunnable(command, env) {
  const words = shellWords(command);
  if (!words || words.length === 0)
    return false;
  const first = words[0];
  const script = words.find((p) => HERMES_SCRIPT_EXTS.some((ext) => p.toLowerCase().endsWith(ext))) ?? words.find((p) => p.includes("/") || p.startsWith("~")) ?? first;
  const expanded = expandTilde(script, env);
  try {
    const st = await stat2(expanded);
    if (!st.isFile())
      return false;
    await access(expanded, first === script ? constants.X_OK : constants.R_OK);
    if (first !== script && (first.includes("/") || first.startsWith("~"))) {
      const firstExp = expandTilde(first, env);
      const fst = await stat2(firstExp);
      if (!fst.isFile())
        return false;
      await access(firstExp, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}
async function scanRouterCarriers(harness, event, cwd, runtime, adapters, env = process.env) {
  let first, firstStandalone, firstLegacy;
  const eventKey = event === "user-prompt" ? "UserPromptSubmit" : "SessionStart";
  const entries = [];
  if (harness === "codex") {
    entries.push(...await (adapters?.effectiveCodexHooks?.(eventKey, cwd) ?? codexInventory(runtime, eventKey, cwd, env)));
  } else if (harness === "claude-code") {
    for (const p of [
      ...runtime.paths.claudeManagedSettings,
      join3(cwd, ".claude", "settings.local.json"),
      join3(cwd, ".claude", "settings.json"),
      runtime.paths.claudeUserSettings
    ]) {
      try {
        const doc = await readJsonFile(p);
        for (const group of doc.hooks?.[eventKey] ?? [])
          for (const entry of group?.hooks ?? [])
            if (entry && typeof entry === "object")
              entries.push(entry);
      } catch {
        continue;
      }
    }
  } else if (harness === "gemini") {
    const geminiEventKey = event === "user-prompt" ? "BeforeAgent" : "SessionStart";
    if (runtime.paths.geminiSettingsFile) {
      try {
        const doc = await readJsonFile(runtime.paths.geminiSettingsFile);
        if (doc.hooksConfig?.enabled !== false) {
          for (const group of doc.hooks?.[geminiEventKey] ?? [])
            for (const entry of group?.hooks ?? [])
              if (entry && typeof entry === "object")
                entries.push(entry);
        }
      } catch {
      }
    }
  } else if (harness === "muse") {
    if (runtime.paths.museSettingsFile) {
      try {
        const doc = await readJsonFile(runtime.paths.museSettingsFile);
        if (doc.schema_version === void 0 || doc.schema_version === 1) {
          for (const group of doc.hooks?.[eventKey] ?? [])
            for (const entry of group?.hooks ?? [])
              if (entry && typeof entry === "object")
                entries.push(entry);
        }
      } catch {
      }
    }
  } else if (harness === "hermes" && event === "user-prompt") {
    if (!isTruthyEnv(env.HERMES_SAFE_MODE) && runtime.paths.hermesConfigFile) {
      try {
        const st = await stat2(runtime.paths.hermesConfigFile);
        if (st.isFile() && st.size <= CONFIG_CAP_BYTES) {
          const doc = yaml.load((await readFile2(runtime.paths.hermesConfigFile, "utf8")).replace(/^\uFEFF/, ""));
          const rawAuto = doc?.hooks_auto_accept;
          const autoAccept = isTruthyEnv(env.HERMES_ACCEPT_HOOKS) || rawAuto === true || typeof rawAuto === "string" && HERMES_TRUTHY.has(rawAuto.trim().toLowerCase());
          const approvedCommands = /* @__PURE__ */ new Set();
          if (!autoAccept && runtime.paths.hermesAllowlistFile) {
            try {
              const al = await readJsonFile(runtime.paths.hermesAllowlistFile);
              if (Array.isArray(al?.approvals)) {
                for (const item of al.approvals) {
                  if (item && typeof item === "object" && item.event === "pre_llm_call" && typeof item.command === "string") {
                    if (!isHermesApprovalMtimeFresh(item, env))
                      continue;
                    approvedCommands.add(item.command);
                  }
                }
              }
            } catch {
            }
          }
          const preLlm = doc?.hooks?.pre_llm_call;
          if (Array.isArray(preLlm)) {
            for (const rawEntry of preLlm) {
              if (!rawEntry || typeof rawEntry !== "object")
                continue;
              const cmd = rawEntry.command;
              if (typeof cmd !== "string")
                continue;
              const isApproved = autoAccept || approvedCommands.has(cmd);
              if (!isApproved)
                continue;
              if (!await hermesScriptRunnable(cmd, env))
                continue;
              entries.push(rawEntry);
            }
          }
        }
      } catch {
      }
    }
  }
  const parsed = entries.flatMap((entry) => {
    if (typeof entry.command !== "string")
      return [];
    const words = shellWords(entry.command) ?? [];
    const dispatcher = harness === "hermes" ? dispatcherScript(words, "pre-llm-call", "hermes") ?? dispatcherScript(words, "user-prompt", "hermes") : harness === "gemini" ? event === "user-prompt" ? dispatcherScript(words, "before-agent", "gemini") ?? dispatcherScript(words, "user-prompt", "gemini") : dispatcherScript(words, "session-start", "gemini") : dispatcherScript(words, event === "user-prompt" ? "user-prompt" : "session-start", harness);
    if (!dispatcher && !(harness === "codex" || harness === "hermes" ? isSkillResolverCommand(entry.command) : isSkillResolverEntry(entry)))
      return [];
    const vars = {};
    const last = dispatcher ? words.slice(words.indexOf(dispatcher) + 4) : [];
    const first2 = words.slice(/(?:^|[\\/])env$/.test(words[0] ?? "") ? 1 : 0);
    for (const word of [...last, ...first2]) {
      const match = /^([A-Z_][A-Z0-9_]*)=([\s\S]*)$/.exec(word);
      if (!match)
        break;
      vars[match[1]] = match[2];
    }
    const standalone = Boolean(dispatcher || vars.GSKILLS_HOOK_LANE || entry._gskills === SKILL_RESOLVER_MARKER);
    return [{ vars, standalone }];
  });
  const inherited = { ...env };
  const rootKeys = ["GBRAIN_HOME", "GSKILLS_HOME", "GSKILLS_STATE_ROOT"];
  for (const { vars, standalone } of parsed) {
    if ((standalone ? "gskills" : "gbrain") !== runtime.hostId)
      continue;
    const assigned = rootKeys.filter((key) => Object.hasOwn(vars, key));
    if (!assigned.length || assigned.some((key) => vars[key] !== env[key]))
      continue;
    const settings = { ...env, ...vars };
    try {
      const root = (standalone ? gskillsStateRoot : gbrainStateRoot)(settings, settings.HOME || settings.USERPROFILE || homedir2());
      if (relative(root, runtime.paths.stateRoot) !== "")
        continue;
      const s = await readLaneSettings(runtime.paths.configFile, settings);
      if (!s.enabled || !s.harnesses.includes(harness))
        continue;
      for (const key of assigned)
        delete inherited[key];
    } catch {
      continue;
    }
  }
  for (const { vars, standalone } of parsed) {
    try {
      const settings = { ...inherited, ...vars };
      const root = (standalone ? gskillsStateRoot : gbrainStateRoot)(settings, settings.HOME || settings.USERPROFILE || homedir2());
      const own = relative(root, runtime.paths.stateRoot) === "";
      const file = own ? runtime.paths.configFile : adapters?.resolveForeignConfigFile?.(root, vars) ?? join3(root, "config.json");
      const s = await readLaneSettings(file, settings);
      if (!s.enabled || !s.harnesses.includes(harness))
        continue;
      const candidate = {
        owner: own ? runtime.paths.stateRoot : root,
        host: standalone ? "gskills" : "gbrain",
        legacy: !standalone && vars.GSKILLS_CORE_ROUTER !== "1"
      };
      first ??= candidate;
      if (standalone)
        firstStandalone ??= candidate;
      if (candidate.legacy)
        firstLegacy ??= candidate;
    } catch {
      continue;
    }
  }
  const winner = event === "user-prompt" ? firstLegacy ?? first : event === "session-start" && runtime.hostId === "gskills" && firstLegacy ? firstStandalone : first;
  return {
    owner: winner?.owner,
    legacy: !!winner?.legacy && event === "user-prompt",
    shouldYield: !!winner && (winner.host !== runtime.hostId || relative(winner.owner, runtime.paths.stateRoot) !== "")
  };
}
async function skillResolverOwner(...args) {
  return (await scanRouterCarriers(...args)).owner;
}
async function readLaneSettings(configFile, env) {
  const base = {
    state: "ok",
    enabled: false,
    harnesses: [],
    payloadChars: LANE_PAYLOAD_CHARS_DEFAULT,
    autoRebuild: env.GBRAIN_SKILLS_NO_AUTOREBUILD !== "1" && env.GSKILLS_SKILLS_NO_AUTOREBUILD !== "1",
    section: {}
  };
  let cfg;
  try {
    cfg = await readJsonFile(configFile);
  } catch (e) {
    return { ...base, state: e.code === "ENOENT" ? "absent" : "unreadable" };
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg))
    return { ...base, state: "unreadable" };
  const r = cfg.skills?.resolver;
  if (!r || typeof r !== "object")
    return base;
  const chars = r.lane_payload_chars;
  const validChars = chars === void 0 || Number.isInteger(chars) && chars >= LANE_PAYLOAD_CHARS_MIN && chars <= LANE_PAYLOAD_CHARS_MAX;
  return {
    state: validChars ? "ok" : "invalid",
    enabled: r.enabled === true,
    harnesses: Array.isArray(r.harnesses) ? r.harnesses.filter((h) => typeof h === "string") : [],
    payloadChars: validChars && chars !== void 0 ? chars : LANE_PAYLOAD_CHARS_DEFAULT,
    autoRebuild: base.autoRebuild && r.auto_rebuild !== false,
    section: r
  };
}

// dist/resolver/compose.js
import { createHash as createHash2 } from "node:crypto";
import { existsSync as existsSync2, realpathSync as realpathSync4, statSync as statSync2 } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { isAbsolute, join as join4, resolve as resolve2 } from "node:path";
var MAX_REACHABLE_NODES = 64;
var SKILL_PROBE_CAP_BYTES = 65536;
var PERMANENT_COMPOSE_DEFECTS = /* @__PURE__ */ new Set([
  "compose_missing",
  "compose_audience_blocked",
  "compose_excluded",
  "compose_host_shadowed",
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
    case "compose_host_shadowed":
      return target ? composeHostShadowedFix(target, { catalog: extra }) : "this prerequisite is shadowed by a local skill in the current host configuration";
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
var FRONTMATTER_CLOSED_RE = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
var PATH_LOAD_HARNESSES = /* @__PURE__ */ new Set(["codex", "pi", "cursor", "gemini", "muse"]);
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
function findExactInLoaded(loaded, id, check, filter, isDisabledPluginDoc, isHostShadowedDoc) {
  for (let c = 0; c < loaded.length; c++) {
    const catalog = loaded[c];
    const doc = isDisabledPluginDoc ? findLiveDocInCatalog(catalog, c, id, isDisabledPluginDoc, check) : catalog.ix.docOfId(id, check);
    if (doc >= 0) {
      if (isHostShadowedDoc?.(c, doc))
        continue;
      const target = { c, doc, meta: catalog.ix.meta(doc), catalog };
      if (!filter || filter(target))
        return target;
    }
  }
  return null;
}
function bindComposeTarget(loaded, parentMeta, ref, harness, others, check, parentCatalog, hidden, isDisabledPluginDoc, isHostShadowedDoc) {
  if (!COMPOSE_SKILL_ID_RE.test(ref))
    return { ok: false, reason: "compose_invalid" };
  const idParentNs = parentMeta.id.indexOf(":") > 0 ? parentMeta.id.slice(0, parentMeta.id.indexOf(":")) : void 0;
  const rawParentNs = idParentNs ?? parentMeta.ns;
  const parentNs = namespaceOf(parentMeta, parentCatalog);
  const parentTrust = parentCatalog ? classifySkillTrust(parentMeta, parentCatalog) : null;
  const installNs = Boolean(rawParentNs || parentNs) && parentTrust && isMarketplaceDisambiguatedRecord(parentMeta, parentCatalog) ? parentTrust.provider === "bundled:gsk" ? "gsk@gsk-local" : parentTrust.provider.startsWith("plugin:") && parentTrust.provider.includes("@") ? parentTrust.provider.slice("plugin:".length) : void 0 : void 0;
  const sameNsCandidates = [];
  for (const candNs of [installNs, rawParentNs, parentNs]) {
    if (candNs && !sameNsCandidates.includes(candNs))
      sameNsCandidates.push(candNs);
  }
  const trustedOnly = (t) => classifySkillTrust(t.meta, t.catalog).trusted;
  const checkDisabledOnly = (id) => {
    if (!isDisabledPluginDoc)
      return false;
    let sawDisabled = false;
    for (let c = 0; c < loaded.length; c++) {
      const catalog = loaded[c];
      const doc = catalog.ix.docOfId(id, check);
      if (doc >= 0) {
        if (!isDisabledPluginDoc(c, doc))
          return false;
        sawDisabled = true;
      }
    }
    return sawDisabled;
  };
  const verifyShadowLoadable = (target) => {
    const dispId = displayPluginSkillId(target.meta);
    const canLoadByPath = Boolean(target.meta.path) && harness !== void 0 && PATH_LOAD_HARNESSES.has(harness);
    const targetSameProvider = Boolean(parentTrust && classifySkillTrust(target.meta, target.catalog).provider === parentTrust.provider);
    const targetHidden = Boolean(hidden?.has(target.meta.id) || hidden?.has(dispId));
    const targetAudBlocked = Boolean(others && target.meta.aud === 1);
    const trustedParent = Boolean(parentTrust?.trusted);
    if (!canLoadByPath && isShadowedByLivePluginSibling(target.catalog, target.c, target.doc, isDisabledPluginDoc, check)) {
      if (targetAudBlocked) {
        return { ok: false, reason: "compose_audience_blocked", hidden: true, sameProvider: targetSameProvider };
      }
      if (targetHidden) {
        return { ok: false, reason: "compose_excluded", hidden: true, sameProvider: targetSameProvider };
      }
      if (trustedParent) {
        const probeIdsEarly = dispId !== target.meta.id ? [target.meta.id, dispId] : [target.meta.id];
        for (const probeId of probeIdsEarly) {
          for (let ec = 0; ec < target.c; ec++) {
            const cat = loaded[ec];
            const edoc = isDisabledPluginDoc ? findLiveDocInCatalog(cat, ec, probeId, isDisabledPluginDoc, check) : cat.ix.docOfId(probeId, check);
            if (edoc < 0)
              continue;
            if (isHostShadowedDoc?.(ec, edoc))
              continue;
            const em = cat.ix.meta(edoc);
            if (others && em.aud === 1) {
              return { ok: false, reason: "compose_audience_blocked", hidden: true, sameProvider: targetSameProvider };
            }
            if (hidden?.has(em.id) || hidden?.has(displayPluginSkillId(em))) {
              return { ok: false, reason: "compose_excluded", hidden: true, sameProvider: targetSameProvider };
            }
            break;
          }
        }
        const primaryDoc = target.catalog.ix.docOfId(dispId, check);
        if (primaryDoc >= 0 && primaryDoc !== target.doc && !isDisabledPluginDoc?.(target.c, primaryDoc)) {
          const pm = target.catalog.ix.meta(primaryDoc);
          if (others && pm.aud === 1) {
            return { ok: false, reason: "compose_audience_blocked", hidden: true, sameProvider: targetSameProvider };
          }
          if (hidden?.has(pm.id) || hidden?.has(dispId)) {
            return { ok: false, reason: "compose_excluded", hidden: true, sameProvider: targetSameProvider };
          }
        } else {
          for (let d = 0; d < target.doc; d++) {
            if ((d & 63) === 0)
              check();
            if (isDisabledPluginDoc?.(target.c, d))
              continue;
            const m = target.catalog.ix.meta(d);
            if (m.id === dispId || canonicalPluginSkillId(m) === dispId) {
              if (others && m.aud === 1) {
                return { ok: false, reason: "compose_audience_blocked", hidden: true, sameProvider: targetSameProvider };
              }
              if (hidden?.has(m.id) || hidden?.has(dispId)) {
                return { ok: false, reason: "compose_excluded", hidden: true, sameProvider: targetSameProvider };
              }
              break;
            }
          }
        }
      }
      return { ok: false, reason: "compose_ambiguous" };
    }
    const probeIds = dispId !== target.meta.id ? [target.meta.id, dispId] : [target.meta.id];
    for (const probeId of probeIds) {
      const first = findExactInLoaded(loaded, probeId, check, void 0, isDisabledPluginDoc, isHostShadowedDoc);
      if (first && (first.c !== target.c || first.doc !== target.doc)) {
        if (!canLoadByPath) {
          if (targetAudBlocked) {
            return { ok: false, reason: "compose_audience_blocked", hidden: true, sameProvider: targetSameProvider };
          }
          if (targetHidden) {
            return { ok: false, reason: "compose_excluded", hidden: true, sameProvider: targetSameProvider };
          }
          const firstSameProvider = Boolean(parentTrust && classifySkillTrust(first.meta, first.catalog).provider === parentTrust.provider);
          if (trustedParent || firstSameProvider) {
            if (others && first.meta.aud === 1) {
              return { ok: false, reason: "compose_audience_blocked", hidden: true, sameProvider: targetSameProvider };
            }
            if (hidden?.has(first.meta.id) || hidden?.has(displayPluginSkillId(first.meta))) {
              return { ok: false, reason: "compose_excluded", hidden: true, sameProvider: targetSameProvider };
            }
          }
          return {
            ok: false,
            reason: "compose_ambiguous",
            ...first.c !== target.c ? { shadowedBy: { c: first.c, doc: first.doc }, targetRec: { c: target.c, doc: target.doc } } : {}
          };
        }
      }
    }
    return { ok: true, target };
  };
  const colon = ref.indexOf(":");
  if (colon > 0) {
    if (parentTrust?.trusted) {
      const exactTrusted = findExactInLoaded(loaded, ref, check, trustedOnly, isDisabledPluginDoc, isHostShadowedDoc);
      if (exactTrusted)
        return verifyShadowLoadable(exactTrusted);
      if (ref.startsWith("gsk:")) {
        const gskLocalTrusted = findExactInLoaded(loaded, `gsk@gsk-local:${ref.slice(4)}`, check, trustedOnly, isDisabledPluginDoc, isHostShadowedDoc);
        if (gskLocalTrusted)
          return verifyShadowLoadable(gskLocalTrusted);
      }
    }
    const exact = findExactInLoaded(loaded, ref, check, void 0, isDisabledPluginDoc, isHostShadowedDoc);
    if (exact)
      return verifyShadowLoadable(exact);
    if (ref.startsWith("gsk:") && (harness === "codex" || !parentNs && !loaded.some((l) => l.name === CLAUDE_PLUGINS_CATALOG))) {
      if (parentTrust?.trusted) {
        const bareTrusted = findExactInLoaded(loaded, ref.slice(4), check, trustedOnly, isDisabledPluginDoc, isHostShadowedDoc);
        if (bareTrusted)
          return verifyShadowLoadable(bareTrusted);
      }
      const bare2 = findExactInLoaded(loaded, ref.slice(4), check, void 0, isDisabledPluginDoc, isHostShadowedDoc);
      if (bare2)
        return verifyShadowLoadable(bare2);
    }
    if (checkDisabledOnly(ref))
      return { ok: false, reason: "compose_excluded", hidden: true };
    return { ok: false, reason: "compose_missing" };
  }
  if (parentTrust?.trusted) {
    for (const nsCandidate of sameNsCandidates) {
      const sameNs = findExactInLoaded(loaded, `${nsCandidate}:${ref}`, check, trustedOnly, isDisabledPluginDoc, isHostShadowedDoc);
      if (sameNs)
        return verifyShadowLoadable(sameNs);
    }
    const bareTrusted = findExactInLoaded(loaded, ref, check, trustedOnly, isDisabledPluginDoc, isHostShadowedDoc);
    if (bareTrusted)
      return verifyShadowLoadable(bareTrusted);
    if (!parentNs) {
      const gskTrusted = findExactInLoaded(loaded, `gsk:${ref}`, check, trustedOnly, isDisabledPluginDoc, isHostShadowedDoc);
      if (gskTrusted)
        return verifyShadowLoadable(gskTrusted);
      const gskLocalTrusted = findExactInLoaded(loaded, `gsk@gsk-local:${ref}`, check, trustedOnly, isDisabledPluginDoc, isHostShadowedDoc);
      if (gskLocalTrusted)
        return verifyShadowLoadable(gskLocalTrusted);
    }
  }
  for (const nsCandidate of sameNsCandidates) {
    const needProviderMatch = Boolean(parentTrust && !parentTrust.trusted && (nsCandidate !== rawParentNs || parentTrust.provider.startsWith("plugin:")));
    const filter = needProviderMatch ? (t) => classifySkillTrust(t.meta, t.catalog).provider === parentTrust.provider : void 0;
    const sameNs = findExactInLoaded(loaded, `${nsCandidate}:${ref}`, check, filter, isDisabledPluginDoc, isHostShadowedDoc);
    if (sameNs)
      return verifyShadowLoadable(sameNs);
  }
  const bare = findExactInLoaded(loaded, ref, check, void 0, isDisabledPluginDoc, isHostShadowedDoc);
  if (bare)
    return { ok: true, target: bare };
  if (!parentNs) {
    const gsk = findExactInLoaded(loaded, `gsk:${ref}`, check, void 0, isDisabledPluginDoc, isHostShadowedDoc);
    if (gsk)
      return { ok: true, target: gsk };
  }
  if (sameNsCandidates.some((nsCandidate) => checkDisabledOnly(`${nsCandidate}:${ref}`)) || !parentNs && checkDisabledOnly(`gsk:${ref}`)) {
    return { ok: false, reason: "compose_excluded", hidden: true };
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
function expandSinglePrimary(cand, opts, loadedBodyIds, boundRecordById) {
  const { loaded, config, harness, others, excluded, hidden, preloaded, namesOnly, depLast, check } = opts;
  const rootCatalog = loaded[cand.c];
  const rootMeta = rootCatalog.ix.meta(cand.doc);
  const rootId = rootMeta.id;
  const rootNamesOnly = namesOnly || rootCatalog.receipt.catalog.hints === "names_only";
  const lessonDec = opts.lessonDecisionOf ?? ((c, doc) => evaluateLessonBoundary(loaded[c].ix.meta(doc), { audience: others ? "others" : "owner", receipt: loaded[c].receipt }));
  const rootLesDec = lessonDec(cand.c, cand.doc);
  const rootIsLes = rootLesDec.allow && rootLesDec.isLesson;
  const rootVaulted = rootIsLes && rootLesDec.vaulted;
  const basePrimaryLine = {
    id: displayPluginSkillId(rootMeta),
    name: rootMeta.name,
    summary: rootMeta.summary,
    ...!rootVaulted && rootMeta.path ? { path: rootMeta.path } : {},
    ...rootIsLes ? { rev: rootLesDec.rev, ...rootVaulted ? { vaulted: true } : {} } : {},
    namesOnly: rootNamesOnly,
    ...!rootNamesOnly && rootMeta.hdocs?.length ? { hardeningDocs: rootMeta.hdocs } : {},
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
  const isRawRefHidden = (parentMeta, parentCatalog, ref) => {
    if (!hidden?.size)
      return false;
    const idNs = parentMeta.id.indexOf(":") > 0 ? parentMeta.id.slice(0, parentMeta.id.indexOf(":")) : void 0;
    const rawNs = idNs ?? parentMeta.ns;
    const pNs = namespaceOf(parentMeta, parentCatalog);
    const pTrust = parentCatalog ? classifySkillTrust(parentMeta, parentCatalog) : null;
    const instNs = Boolean(rawNs || pNs) && pTrust && isMarketplaceDisambiguatedRecord(parentMeta, parentCatalog) ? pTrust.provider === "bundled:gsk" ? "gsk@gsk-local" : pTrust.provider.startsWith("plugin:") && pTrust.provider.includes("@") ? pTrust.provider.slice("plugin:".length) : void 0 : void 0;
    const refColon = ref.indexOf(":");
    if (hidden.has(ref)) {
      const refNs = refColon > 0 ? ref.slice(0, refColon) : void 0;
      if (refNs && (refNs === instNs || refNs === rawNs || refNs === pNs)) {
        return "same_provider";
      }
      return "other";
    }
    if (refColon < 0) {
      if (instNs && hidden.has(`${instNs}:${ref}`) || rawNs && hidden.has(`${rawNs}:${ref}`) || pNs && hidden.has(`${pNs}:${ref}`)) {
        return "same_provider";
      }
      if (!pNs && hidden.has(`gsk:${ref}`)) {
        return "other";
      }
    } else if (ref.startsWith("gsk:") && hidden.has(ref.slice(4))) {
      return "other";
    }
    return false;
  };
  const normHostShadowed = opts.hostShadowed?.size ? expandStockSkillIds(opts.hostShadowed) : void 0;
  const isTrustedHostShadowedDoc = (c, doc) => isTrustedHostShadowedSkill(loaded[c].ix.meta(doc), loaded[c], normHostShadowed);
  const safeReplacedBy = (depMeta, depTrust, depCatalog) => {
    const rep = depMeta.rep;
    if (!rep)
      return void 0;
    if (hidden?.has(rep) || isRawRefHidden(depMeta, depCatalog, rep))
      return void 0;
    if (others && depTrust.trusted && isHostShadowedId(rep, normHostShadowed))
      return void 0;
    const boundRep = bindComposeTarget(loaded, depMeta, rep, harness, false, check, depCatalog, hidden);
    if (boundRep.ok) {
      if (hidden?.has(boundRep.target.meta.id))
        return void 0;
      if (others && boundRep.target.meta.aud === 1)
        return void 0;
      if (!lessonDec(boundRep.target.c, boundRep.target.doc).allow)
        return void 0;
      if (others && depTrust.trusted && isTrustedHostShadowedSkill(boundRep.target.meta, boundRep.target.catalog, normHostShadowed))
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
      let bound = bindComposeTarget(loaded, uNode.meta, rawEdge.id, harness, others, check, uNode.catalog, hidden, opts.isDisabledPluginDoc);
      if (!uNode.trust.trusted && normHostShadowed?.size) {
        if (bound.ok && isTrustedHostShadowedDoc(bound.target.c, bound.target.doc)) {
          const retry = bindComposeTarget(loaded, uNode.meta, rawEdge.id, harness, others, check, uNode.catalog, hidden, opts.isDisabledPluginDoc, isTrustedHostShadowedDoc);
          if (retry.ok)
            bound = retry;
        } else if (!bound.ok && bound.reason === "compose_ambiguous" && !bound.hidden && bound.shadowedBy !== void 0 && isTrustedHostShadowedDoc(bound.shadowedBy.c, bound.shadowedBy.doc)) {
          const retry = bindComposeTarget(loaded, uNode.meta, rawEdge.id, harness, others, check, uNode.catalog, hidden, opts.isDisabledPluginDoc, isTrustedHostShadowedDoc);
          if (retry.ok && (!bound.targetRec || retry.target.c === bound.targetRec.c && retry.target.doc === bound.targetRec.doc)) {
            bound = retry;
          }
        }
      }
      if (!bound.ok) {
        const effUntrusted = !uNode.trust.trusted || !uNode.governingTrust.trusted;
        const untrustedCrossOrigin = !uNode.governingTrust.trusted && uNode.governingTrust.provider !== uNode.trust.provider;
        if (bound.hidden) {
          const downgradeHiddenExcluded = effUntrusted && (bound.reason === "compose_excluded" || bound.reason === "compose_audience_blocked") && (!bound.sameProvider || untrustedCrossOrigin);
          unresolved.push({ from: u, rawRef: "", req: downgradeHiddenExcluded ? false : edgeReq, reason: bound.reason, hidden: true });
        } else {
          const rawHidden = isRawRefHidden(uNode.meta, uNode.catalog, rawEdge.id);
          if (rawHidden) {
            const reason = bound.reason === "compose_missing" ? "compose_excluded" : bound.reason;
            const downgradeRawHidden = effUntrusted && reason === "compose_excluded" && (rawHidden !== "same_provider" || untrustedCrossOrigin);
            unresolved.push({ from: u, rawRef: "", req: downgradeRawHidden ? false : edgeReq, reason, hidden: true });
          } else if (uNode.trust.trusted && bound.reason === "compose_missing" && (rawEdge.id.includes(":") || !namespaceOf(uNode.meta, uNode.catalog) || namespaceOf(uNode.meta, uNode.catalog) === "gsk") && isHostShadowedId(rawEdge.id, normHostShadowed)) {
            const sReason = lookupHostShadowedReason(opts.hostShadowedReasons, rawEdge.id);
            unresolved.push({
              from: u,
              rawRef: others ? "" : rawEdge.id,
              req: edgeReq,
              reason: "compose_host_shadowed",
              hidden: others,
              shadowStockInstalled: sReason?.stockInstalled ?? false,
              shadowCatalog: sReason?.catalog ?? rootCatalog.name
            });
          } else {
            unresolved.push({ from: u, rawRef: rawEdge.id, req: edgeReq, reason: bound.reason });
          }
        }
        continue;
      }
      const { target } = bound;
      const vMeta = target.meta;
      const vId = vMeta.id;
      const vTrust = classifySkillTrust(vMeta, target.catalog);
      const crossImmediate = !uNode.trust.trusted && vTrust.provider !== uNode.trust.provider;
      const crossOrigin = !uNode.governingTrust.trusted && vTrust.provider !== uNode.governingTrust.provider;
      const crossTrustedToUntrusted = uNode.trust.trusted && !vTrust.trusted;
      const isCrossSourceUntrusted = crossImmediate || crossOrigin || crossTrustedToUntrusted;
      const restrictingProv = crossImmediate ? uNode.trust.provider : crossOrigin ? uNode.governingTrust.provider : vTrust.provider;
      const untrustedCallerCross = crossImmediate || crossOrigin;
      if (others && vMeta.aud === 1 || !lessonDec(target.c, target.doc).allow) {
        unresolved.push({ from: u, rawRef: "", req: untrustedCallerCross ? false : edgeReq, reason: "compose_audience_blocked", hidden: true });
        continue;
      }
      const vCanon = canonicalPluginSkillId(vMeta);
      if (hidden?.has(vId) || vCanon !== null && hidden?.has(vCanon) || opts.isDisabledPluginDoc?.(target.c, target.doc)) {
        unresolved.push({ from: u, rawRef: "", req: untrustedCallerCross ? false : edgeReq, reason: "compose_excluded", hidden: true });
        continue;
      }
      if ((vTrust.trusted || uNode.trust.trusted) && (isHostShadowedId(vId, normHostShadowed) || vCanon !== null && isHostShadowedId(vCanon, normHostShadowed))) {
        if (!uNode.trust.trusted && isCrossSourceUntrusted && edgeReq && (vMeta.aud === 1 || isTargetMutatingOrUnknown(target))) {
          hadCrossSourceBlocked = true;
          blockedRequiredFrom.add(u);
        }
        const sReason = lookupHostShadowedReason(opts.hostShadowedReasons, vId, vCanon);
        unresolved.push({
          from: u,
          rawRef: others ? "" : displayPluginSkillId(vMeta),
          req: !uNode.trust.trusted ? false : edgeReq,
          reason: "compose_host_shadowed",
          hidden: others,
          shadowStockInstalled: sReason?.stockInstalled ?? vTrust.trusted,
          shadowCatalog: sReason?.catalog ?? (vTrust.trusted ? target.catalog.name : rootCatalog.name)
        });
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
      const isProhibited = Boolean(opts.isProhibitedTarget?.(vMeta));
      const isPreloaded = isProhibited ? false : opts.preloadedMatch ? opts.preloadedMatch(target) : Boolean(preloaded?.has(vId) && isIdUniqueInLoaded(vId) || vCanon !== null && preloaded?.has(vCanon) && isIdUniqueInLoaded(vId));
      if (!isPreloaded && (isProhibited || excluded.has(vId) || vCanon !== null && excluded.has(vCanon))) {
        unresolved.push({ from: u, rawRef: vCanon ?? vId, req: edgeReq, reason: "compose_excluded" });
        continue;
      }
      if (vMeta.dep === 1) {
        unresolved.push({ from: u, rawRef: vId, req: edgeReq, reason: "compose_deprecated", replacedBy: safeReplacedBy(vMeta, vTrust, target.catalog) });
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
      const fix = ue.reason === "compose_host_shadowed" ? composeHostShadowedFix(ue.rawRef, { stockInstalled: ue.shadowStockInstalled, catalog: ue.shadowCatalog, cliPrefix: opts.rebuildCommandPrefix, parent: basePrimaryLine.id }) : composeFixFor(ue.reason, ue.rawRef, ue.replacedBy);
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
  const reqNodesWithRoot = [nodes.get(rootId), ...reqNodes];
  let groupReqTokens = 0;
  const groupCharged = /* @__PURE__ */ new Set();
  for (const node of reqNodesWithRoot) {
    const id = node.meta.id;
    if (groupCharged.has(id))
      continue;
    groupCharged.add(id);
    const { tokens, unknown } = skillTokenCost(node.meta);
    if (unknown)
      diagnostics.push({ code: "compose_tok_unknown", parent: rootId, child: id });
    groupReqTokens += tokens;
  }
  if (reqNodes.length > 0 && groupReqTokens > config.skillTokenBudget) {
    const overChild = reqNodes[0].meta.id;
    const fix = composeFixFor("compose_required_budget_exceeded");
    diagnostics.push({ code: "compose_required_budget_exceeded", parent: rootId, child: overChild, fix });
    return makeBlockedResult("deferred", { code: "compose_required_budget_exceeded", childLabel: overChild, fix });
  }
  let groupRunningBody = groupReqTokens;
  let turnBodyDelta = 0;
  const turnCharged = new Set(loadedBodyIds);
  const admittedBodyIds = [];
  for (const node of reqNodesWithRoot) {
    const id = node.meta.id;
    if (turnCharged.has(id))
      continue;
    turnCharged.add(id);
    turnBodyDelta += skillTokenCost(node.meta).tokens;
    admittedBodyIds.push(id);
  }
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
    if (opts.allowOptionalChild && !opts.allowOptionalChild(optNode.meta, optNode.c, optNode.doc)) {
      hadOptionalOmitted = true;
      diagnostics.push({ code: "compose_optional_dropped", parent: rootId, child: id, detail: "anti_trigger" });
      continue;
    }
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
    const branchNewGroupIds = [];
    const branchUnknowns = [];
    for (const bn of branchNodes) {
      const bid = bn.meta.id;
      if (groupCharged.has(bid))
        continue;
      const { tokens, unknown } = skillTokenCost(bn.meta);
      if (unknown)
        branchUnknowns.push(bid);
      branchDelta += tokens;
      branchNewGroupIds.push(bid);
    }
    if (groupRunningBody + branchDelta > config.skillTokenBudget) {
      hadOptionalOmitted = true;
      diagnostics.push({ code: "compose_optional_dropped", parent: rootId, child: id, detail: "budget" });
      continue;
    }
    for (const uid of branchUnknowns)
      diagnostics.push({ code: "compose_tok_unknown", parent: rootId, child: uid });
    for (const nid of branchNewGroupIds)
      groupCharged.add(nid);
    groupRunningBody += branchDelta;
    for (const bn of branchNodes) {
      const bid = bn.meta.id;
      if (!turnCharged.has(bid)) {
        turnCharged.add(bid);
        turnBodyDelta += skillTokenCost(bn.meta).tokens;
        admittedBodyIds.push(bid);
      }
      admittedOpt.push(bn);
      admittedOptIds.add(bid);
      admittedParents.add(bid);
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
    const dispChildId = displayPluginSkillId(cm.meta);
    const compactDep = Boolean(depLast && (depLast[cm.meta.id] !== void 0 || depLast[dispChildId] !== void 0));
    const optReqParents = cm.mode === "optional" ? admittedReqParents.get(cm.meta.id) : void 0;
    const renderMode = optReqParents?.length ? "required" : cm.mode;
    const renderBy = (optReqParents?.length ? optReqParents : [rootId]).map((pid) => {
      const n = nodes.get(pid);
      return n ? displayPluginSkillId(n.meta) : pid;
    });
    const cLesDec = lessonDec(cm.c, cm.doc);
    const cIsLes = cLesDec.allow && cLesDec.isLesson;
    const cVaulted = cIsLes && cLesDec.vaulted;
    return {
      id: dispChildId,
      name: cm.meta.name,
      summary: cm.meta.summary,
      ...!cVaulted && cm.meta.path ? { path: cm.meta.path } : {},
      ...cIsLes ? { rev: cLesDec.rev, ...cVaulted ? { vaulted: true } : {} } : {},
      namesOnly: childNamesOnly,
      composedBy: renderBy,
      composeMode: renderMode,
      ...cm.sections && !childNamesOnly ? { sections: cm.sections } : {},
      ...cm.role && !childNamesOnly ? { role: cm.role } : {},
      ...!childNamesOnly && cm.meta.hdocs?.length ? { hardeningDocs: cm.meta.hdocs } : {},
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
    bodyTokensDelta: turnBodyDelta,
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
      const res = expandSinglePrimary(cand, opts, loadedBodyIds, boundRecordById);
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
var DEFAULT_PROMOTE_COMPOSE_CONFIG = {
  maxDepth: COMPOSE_MAX_DEPTH_DEFAULT,
  maxChildren: COMPOSE_MAX_CHILDREN_DEFAULT,
  skillTokenBudget: COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT,
  disabled: false,
  explicitlyDisabled: false,
  invalid: null
};
function promoteComposingParents(opts) {
  const { loaded, picked, harness, others, excluded, hidden, check, isDisabledPluginDoc } = opts;
  const config = opts.config ?? DEFAULT_PROMOTE_COMPOSE_CONFIG;
  if (config.disabled)
    return;
  const minRatioFrac = opts.minRatioFrac ?? COMPOSE_PARENT_PROMOTE_MIN_RATIO_FRAC;
  const n = picked.length;
  if (n < 2)
    return;
  const keyOf = (c, doc) => `${c}:${doc}`;
  const indexByKey = /* @__PURE__ */ new Map();
  const boundRecordById = /* @__PURE__ */ new Map();
  for (let i = 0; i < n; i++) {
    const cand = picked[i];
    const k = keyOf(cand.c, cand.doc);
    indexByKey.set(k, i);
    const m = loaded[cand.c].ix.meta(cand.doc);
    if (!boundRecordById.has(m.id))
      boundRecordById.set(m.id, k);
  }
  const expandOpts = {
    loaded,
    picked: picked.map((p) => ({ c: p.c, doc: p.doc, id: loaded[p.c].ix.meta(p.doc).id, explicit: p.explicit })),
    config,
    harness,
    others,
    excluded,
    hidden,
    hostShadowed: opts.hostShadowed,
    hostShadowedReasons: opts.hostShadowedReasons,
    rebuildCommandPrefix: opts.rebuildCommandPrefix,
    preloaded: opts.preloaded,
    ...opts.isProhibitedTarget ? { isProhibitedTarget: opts.isProhibitedTarget } : {},
    namesOnly: Boolean(opts.namesOnly),
    depLast: opts.depLast,
    check,
    isDisabledPluginDoc,
    ...opts.lessonDecisionOf ? { lessonDecisionOf: opts.lessonDecisionOf } : {}
  };
  const emptyBodyIds = /* @__PURE__ */ new Set();
  const rawPrecedes = Array.from({ length: n }, () => /* @__PURE__ */ new Set());
  let anyEdge = false;
  for (let p = 0; p < n; p++) {
    const candP = picked[p];
    const catP = loaded[candP.c];
    const metaP = catP.ix.meta(candP.doc);
    if (!metaP.cmp?.some((e) => e.req === 1))
      continue;
    let single;
    try {
      single = expandSinglePrimary({ c: candP.c, doc: candP.doc, id: metaP.id, explicit: candP.explicit }, expandOpts, emptyBodyIds, boundRecordById);
    } catch (e) {
      if (e instanceof ResolverError && e.code === "skill_resolve_timeout")
        throw e;
      opts.onInternalError?.(e);
      continue;
    }
    if (!single.group || single.group.status !== "runnable" && single.group.status !== "optional_omitted")
      continue;
    const rootTrust = classifySkillTrust(metaP, catP);
    for (const ch of single.children) {
      if (ch.mode !== "required")
        continue;
      const h = indexByKey.get(keyOf(ch.c, ch.doc));
      if (h === void 0 || h === p)
        continue;
      const candH = picked[h];
      if (candH.explicit)
        continue;
      const childTrust = classifySkillTrust(ch.meta, loaded[ch.c]);
      if (!rootTrust.trusted && childTrust.trusted)
        continue;
      if (!candP.explicit && !(candH.ratio > 0 && candP.ratio >= minRatioFrac * candH.ratio))
        continue;
      rawPrecedes[p].add(h);
      anyEdge = true;
    }
  }
  if (!anyEdge)
    return;
  const precedes = /* @__PURE__ */ new Map();
  const canReach = (from, target) => {
    const stack = [from];
    const seen = /* @__PURE__ */ new Set([from]);
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === target)
        return true;
      for (const nxt of precedes.get(cur) ?? []) {
        if (!seen.has(nxt)) {
          seen.add(nxt);
          stack.push(nxt);
        }
      }
    }
    return false;
  };
  for (let p = 0; p < n; p++) {
    for (const h of rawPrecedes[p]) {
      if (rawPrecedes[h].has(p))
        continue;
      const from = picked[p];
      const to = picked[h];
      if (canReach(to, from))
        continue;
      let s = precedes.get(from);
      if (!s) {
        s = /* @__PURE__ */ new Set();
        precedes.set(from, s);
      }
      s.add(to);
    }
  }
  if (precedes.size === 0)
    return;
  for (let pass = 0; pass < n; pass++) {
    let moved = false;
    for (let i = 0; i < picked.length; i++) {
      const target = picked[i];
      const promoters = [];
      for (let j = i + 1; j < picked.length; j++) {
        const cand = picked[j];
        if (precedes.get(cand)?.has(target))
          promoters.push(cand);
      }
      if (promoters.length === 0)
        continue;
      const promoSet = new Set(promoters);
      const next = [];
      for (let k = 0; k < i; k++)
        next.push(picked[k]);
      for (const pr of promoters)
        next.push(pr);
      for (let k = i; k < picked.length; k++) {
        if (!promoSet.has(picked[k]))
          next.push(picked[k]);
      }
      picked.splice(0, picked.length, ...next);
      moved = true;
      break;
    }
    if (!moved)
      break;
  }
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
      if (head?.bytes.includes("composes")) {
        const parsed = parseSkillDoc(head.bytes.toString("utf8"));
        found = Boolean(parsed.composes?.length || parsed.composesProblems?.length);
      }
    } catch {
    }
  }
  catalog.ix.diskComposesCache.set(doc, found);
  return found;
}
function catalogRebuildCommand(receipt, prefix) {
  if (receipt.build.rebuild_argv?.length)
    return receipt.build.rebuild_argv.map(shellQuote).join(" ");
  if (receipt.catalog.source?.kind === "json" && receipt.catalog.source.stdin === true) {
    if (receipt.build.args?.length && receipt.build.args.includes("--from-json")) {
      return receipt.build.args.map(shellQuote).join(" ");
    }
    return `${formatCliPrefix(prefix)}skills index build --catalog ${shellQuote(receipt.catalog.name)} --from-json -`;
  }
  return `${formatCliPrefix(prefix)}skills index build --catalog ${shellQuote(receipt.catalog.name)}`;
}
function diagnoseLegacyComposeIndex(receipt, prefix) {
  if (receipt.catalog.composes === 1)
    return null;
  const cmd = catalogRebuildCommand(receipt, prefix);
  return {
    code: "composes_unsupported_by_index",
    catalog: receipt.catalog.name,
    fix: composeFixFor("composes_unsupported_by_index", void 0, cmd)
  };
}
function projectCatalogNameForClaude(cwd, userHome) {
  try {
    const real = realpathSync4(cwd);
    const user = (() => {
      try {
        return realpathSync4(userHome);
      } catch {
        return userHome;
      }
    })();
    if (real === user)
      return null;
    if (!existsSync2(join4(real, ".claude", "skills")))
      return null;
    return `claude-code-project-${createHash2("sha256").update(real).digest("hex").slice(0, 16)}`;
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
  const candidateCatalogs = opts.catalogs ? [...opts.catalogs] : opts.pathRouted ? ["claude-code-user"] : ["claude-code-user", CLAUDE_PLUGINS_CATALOG];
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
    if (!existsSync2(stamp)) {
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
      return `rec:${createHash2("sha256").update(key2).digest("hex")}`;
    };
    const claudePluginCat = opened.find((c) => c.receipt.catalog.source.kind === "claude_plugins");
    const effectiveDisabledPlugins = opts.disabledClaudePlugins ?? (claudePluginCat ? readDisabledClaudePlugins(projectRoot ?? "", {
      claudeDir: claudePluginCat.receipt.catalog.source.claude_dir ?? join4(env.HOME || env.USERPROFILE || homedir3(), ".claude"),
      userHome: env.HOME || env.USERPROFILE || homedir3(),
      managedSettingsPath: env.CLAUDE_MANAGED_SETTINGS_PATH === "" ? null : env.CLAUDE_MANAGED_SETTINGS_PATH
    }) : []);
    const isDisabledPluginDoc = createDisabledClaudePluginChecker(opened, effectiveDisabledPlugins);
    const findAllExact = (id) => {
      const hits = [];
      for (let c = 0; c < opened.length; c++) {
        const catalog = opened[c];
        const doc = findLiveDocInCatalog(catalog, c, id, isDisabledPluginDoc, check);
        if (doc >= 0)
          hits.push({ c, doc, meta: catalog.ix.meta(doc), catalog });
      }
      return hits;
    };
    const findAllByPath = (rawPath) => {
      let trimmed = rawPath.trim();
      if (!trimmed)
        return [];
      const userHome = env.HOME || env.USERPROFILE || homedir3();
      if (trimmed === "~")
        trimmed = userHome;
      else if (trimmed.startsWith("~/") || trimmed.startsWith("~\\"))
        trimmed = join4(userHome, trimmed.slice(2));
      let absPath;
      if (isAbsolute(trimmed))
        absPath = resolve2(trimmed);
      else if (event.cwd)
        absPath = resolve2(event.cwd, trimmed);
      else
        return [];
      let realTarget;
      try {
        realTarget = realpathSync4(absPath);
        if (!statSync2(realTarget).isFile())
          return [];
      } catch {
        return [];
      }
      const hits = [];
      for (let c = 0; c < opened.length; c++) {
        const catalog = opened[c];
        for (let doc = 0; doc < catalog.ix.n; doc++) {
          if ((doc & 63) === 0)
            check();
          if (isDisabledPluginDoc?.(c, doc))
            continue;
          if (isShadowedByLivePluginSibling(catalog, c, doc, isDisabledPluginDoc, check))
            continue;
          const meta = catalog.ix.meta(doc);
          if (!meta.path)
            continue;
          try {
            if (realpathSync4(meta.path) === realTarget) {
              hits.push({ c, doc, meta, catalog });
              break;
            }
          } catch {
          }
        }
      }
      return hits;
    };
    const hostShadowedSet = expandStockSkillIds(opts.hostShadowed);
    const isTargetTrustedHostShadowed = (t) => isTrustedHostShadowedSkill(t.meta, t.catalog, hostShadowedSet);
    let exactMatches = [];
    if (event.id) {
      exactMatches = findAllExact(event.id);
      if (exactMatches.length === 0 && !event.id.includes(":")) {
        exactMatches = findAllExact(`gsk:${event.id}`);
      }
      if (exactMatches.length > 1 && hostShadowedSet.size) {
        const liveMatches = exactMatches.filter((t) => !isTargetTrustedHostShadowed(t));
        if (liveMatches.length > 0)
          exactMatches = liveMatches;
      }
    } else if (event.file_path) {
      exactMatches = findAllByPath(event.file_path);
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
    const effectiveCallerScope = opts.callerScope ?? resolveCallerScopeForWorkspace(stateRoot, projectRoot || event.cwd || "", { env }).scope;
    let revocationsSnap = opts.revocations;
    const getActivationRevocations = () => {
      if (!revocationsSnap) {
        revocationsSnap = loadRevocationStore(stateRoot, {
          path: effectiveCallerScope.revocations_path,
          maxAgeS: effectiveCallerScope.revocations_max_age_s,
          authorityId: effectiveCallerScope.authority_id
        });
      }
      return revocationsSnap;
    };
    const activationLessonDecisionOf = (c, doc) => {
      const m = opened[c].ix.meta(doc);
      if (!m.les)
        return { allow: true, isLesson: false };
      return evaluateLessonBoundary(m, {
        callerScope: effectiveCallerScope,
        audience: opts.audience,
        revocations: getActivationRevocations(),
        receipt: opened[c].receipt,
        env
      });
    };
    if (found && (others && found.meta.aud === 1 || !activationLessonDecisionOf(found.c, found.doc).allow)) {
      return { block: "", tokens: 0, skipped: "withheld", diagnostics: [], commit: noop };
    }
    if (found && isTargetTrustedHostShadowed(found)) {
      return { block: "", tokens: 0, skipped: others ? "withheld" : "host_shadowed", diagnostics: [], commit: noop };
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
      ...hostShadowedSet.size ? { hostShadowed: hostShadowedSet } : {},
      ...opts.hostShadowedReasons ? { hostShadowedReasons: opts.hostShadowedReasons } : {},
      ...opts.rebuildCommandPrefix ? { rebuildCommandPrefix: opts.rebuildCommandPrefix } : {},
      preloadedMatch: (target) => alreadyActivated.has(activationRecordToken(target)),
      namesOnly: found.catalog.receipt.catalog.hints === "names_only",
      check,
      ...isDisabledPluginDoc ? { isDisabledPluginDoc } : {},
      lessonDecisionOf: activationLessonDecisionOf,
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
      const revPart = c.rev ? ` rev: ${quoted(c.rev)}` : "";
      const pathPart = !c.vaulted && c.path ? ` path: ${quoted(c.path)}` : "";
      const secPart = !compact && !c.namesOnly && c.sections?.length ? ` sections: [${c.sections.map(quoted).join(",")}]` : "";
      return `- id: ${quoted(c.id)}${revPart}${pathPart}${secPart}`;
    };
    const hasLessonRev = unactivated.some((c) => Boolean(c.rev));
    const wrap = (lines) => [
      `<composed_skills parent=${quoted(found.meta.id)}>`,
      "Load required composed skills before following parent rules:",
      ...lines,
      ...hasLessonRev ? [LESSON_CITE_FOOTER] : [],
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
      diagnostics: [{ code, parent: event.id ?? event.file_path ?? "", fix: composeFixFor(code) }],
      error: { code, message: String(e?.message ?? e) },
      commit: noop
    };
  } finally {
    for (const c of opened)
      c.ix.close();
  }
}

export {
  isMarketplaceDisambiguatedRecord,
  isUnreceiptedProjectCatalog,
  classifySkillTrust,
  isHostShadowedId,
  isTrustedHostShadowedSkill,
  composeHostShadowedFix,
  validateCodexHooks,
  tokenize,
  codexTrustPrefix,
  SKILL_RESOLVER_LANE,
  SKILL_RESOLVER_MARKER,
  SKILL_RESOLVER_LANE_TOKEN,
  isSkillResolverCommand,
  isSkillResolverEntry,
  dispatcherScript,
  HERMES_ALLOWLIST_MAX_BYTES,
  HermesAllowlistError,
  resolveHermesPython,
  isHermesApprovalMtimeFresh,
  inspectHermesAllowlist,
  updateHermesAllowlist,
  shellWords,
  LANE_PAYLOAD_CHARS_DEFAULT,
  LANE_PAYLOAD_CHARS_MIN,
  LANE_PAYLOAD_CHARS_MAX,
  readJsonFile,
  scanRouterCarriers,
  skillResolverOwner,
  readLaneSettings,
  PERMANENT_COMPOSE_DEFECTS,
  composeFixFor,
  bindComposeTarget,
  expandComposedSkills,
  promoteComposingParents,
  hasDiskComposesOnLegacyIndex,
  catalogRebuildCommand,
  diagnoseLegacyComposeIndex,
  resolveClaudeSkillActivation
};
