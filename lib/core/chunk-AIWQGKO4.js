import {
  catalogSkills
} from "./chunk-PN6WL7QV.js";
import {
  codexTrustPrefix,
  dispatcherScript,
  isHostShadowedId,
  isMarketplaceDisambiguatedRecord,
  isSkillResolverCommand,
  isTrustedHostShadowedSkill,
  isUnreceiptedProjectCatalog,
  shellWords,
  tokenize,
  validateCodexHooks
} from "./chunk-ZWIWUVSV.js";
import {
  confirmSessionTaskRead,
  sessionKey
} from "./chunk-QKSU26MU.js";
import {
  canonicalPluginSkillId,
  expandStockSkillIds,
  readReceipt,
  readResolverSettings
} from "./chunk-TEBEAZ2I.js";
import {
  yaml
} from "./chunk-4GYOXQJG.js";
import {
  lookupTrustedMandatoryCheck,
  recordMandatoryCheckTelemetry
} from "./chunk-QGSS6RK3.js";
import {
  HOOK_FIELD_CAP,
  readHookFields
} from "./chunk-KK3WHJRD.js";
import {
  noteActivated,
  observable
} from "./chunk-OK6DKQHK.js";
import {
  writeFileDurable
} from "./chunk-DJ35NZBS.js";

// dist/hooks.js
import { randomUUID } from "node:crypto";
import { existsSync as existsSync2, lstatSync as lstatSync2, mkdirSync as mkdirSync2, readFileSync as readFileSync2, realpathSync, statSync as statSync2, unlinkSync, writeFileSync } from "node:fs";
import { homedir as homedir2, hostname } from "node:os";
import { basename, dirname as dirname2, isAbsolute as isAbsolute2, join as join2, relative, resolve as resolve2 } from "node:path";

// dist/util/hermes-yaml.js
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
var HERMES_CONFIG_MAX_BYTES = 1024 * 1024;
var GBRAIN_TURN_RULE_BEGIN = "# gbrain:turn-rule:begin";
var GBRAIN_TURN_RULE_END = "# gbrain:turn-rule:end";
var HermesYamlError = class extends Error {
  code;
  details;
  constructor(code, message, details = {}) {
    super(message);
    this.name = "HermesYamlError";
    this.code = code;
    this.details = details;
  }
};
var MANAGED_FALSE = /* @__PURE__ */ new Set(["false", "0", "no", "off", "brew", "homebrew"]);
var sha256 = (data) => createHash("sha256").update(data).digest("hex");
function resolveHermesPath(entry, hermesHome, env = process.env) {
  const userHome = env.HOME || homedir();
  let expanded = entry.trim().replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b) => {
    const key = a || b;
    return env[key] !== void 0 ? String(env[key]) : m;
  });
  if (expanded === "~")
    expanded = userHome;
  else if (expanded.startsWith("~/") || expanded.startsWith("~\\"))
    expanded = join(userHome, expanded.slice(2));
  return isAbsolute(expanded) ? resolve(expanded) : resolve(hermesHome, expanded);
}
function checkHermesManagedConfig(hermesHome, opts = {}) {
  const env = opts.env ?? process.env;
  const envManaged = (env.HERMES_MANAGED ?? "").trim().toLowerCase();
  if (envManaged && !MANAGED_FALSE.has(envManaged)) {
    return {
      managed: true,
      reason: "hermes_managed_env",
      detail: `HERMES_MANAGED=${env.HERMES_MANAGED} marks this Hermes installation as declaratively managed`
    };
  }
  const markerPath = join(hermesHome, ".managed");
  if (existsSync(markerPath)) {
    let label = "";
    try {
      label = readFileSync(markerPath, "utf8").trim().toLowerCase();
    } catch {
      label = "managed";
    }
    if (!label || !MANAGED_FALSE.has(label)) {
      return {
        managed: true,
        reason: "hermes_managed_marker",
        detail: `${markerPath} marks this Hermes home as declaratively managed`,
        managedFile: markerPath
      };
    }
  }
  let candidateDirs;
  if (opts.managedDirs) {
    candidateDirs = [...opts.managedDirs];
  } else {
    const override = (env.HERMES_MANAGED_DIR ?? "").trim();
    if (override)
      candidateDirs = [override];
    else if (env.GSKILLS_IGNORE_SYSTEM_HERMES_MANAGED === "1")
      candidateDirs = [];
    else
      candidateDirs = ["/etc/hermes"];
  }
  const touched = new Set(opts.touchedKeys ?? ["skills.external_dirs", "hooks.pre_llm_call", "hooks.post_tool_call"]);
  for (const dir of candidateDirs) {
    const cfgPath = join(dir, "config.yaml");
    let st;
    try {
      st = statSync(cfgPath);
    } catch (e) {
      const code = e?.code;
      if (code === "ENOENT" || code === "ENOTDIR")
        continue;
      return {
        managed: true,
        reason: "managed_overlay",
        detail: `Managed Hermes policy at ${cfgPath} cannot be read (${code ?? "error"})`,
        managedFile: cfgPath
      };
    }
    if (!st.isFile() || st.size > HERMES_CONFIG_MAX_BYTES) {
      return {
        managed: true,
        reason: "managed_overlay",
        detail: `Managed Hermes policy at ${cfgPath} is not a readable regular file within size limit`,
        managedFile: cfgPath
      };
    }
    let doc;
    try {
      doc = yaml.load(readFileSync(cfgPath, "utf8"));
    } catch {
      return {
        managed: true,
        reason: "managed_overlay",
        detail: `Managed Hermes policy at ${cfgPath} could not be parsed as YAML`,
        managedFile: cfgPath
      };
    }
    if (doc === null || doc === void 0)
      continue;
    if (typeof doc !== "object" || Array.isArray(doc)) {
      return {
        managed: true,
        reason: "managed_overlay",
        detail: `Managed Hermes policy at ${cfgPath} is not a YAML mapping`,
        managedFile: cfgPath
      };
    }
    const root = doc;
    const locked = [];
    const skills = root.skills;
    if (touched.has("skills.external_dirs") && skills && typeof skills === "object" && !Array.isArray(skills) && Object.hasOwn(skills, "external_dirs")) {
      locked.push("skills.external_dirs");
    }
    const hooks = root.hooks;
    if (hooks && typeof hooks === "object" && !Array.isArray(hooks)) {
      if (touched.has("hooks.pre_llm_call") && Object.hasOwn(hooks, "pre_llm_call"))
        locked.push("hooks.pre_llm_call");
      if (touched.has("hooks.post_tool_call") && Object.hasOwn(hooks, "post_tool_call"))
        locked.push("hooks.post_tool_call");
    } else if (hooks !== void 0 && (touched.has("hooks.pre_llm_call") || touched.has("hooks.post_tool_call"))) {
      locked.push("hooks");
    }
    if (locked.length) {
      return {
        managed: true,
        reason: "managed_overlay",
        detail: `Managed Hermes policy at ${cfgPath} locks ${locked.join(", ")}`,
        managedFile: cfgPath,
        lockedKeys: locked
      };
    }
  }
  return { managed: false };
}
function findInlineCommentStart(raw) {
  let quote2 = null;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote2 === '"') {
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === "\\") {
        esc = true;
        continue;
      }
      if (ch === '"')
        quote2 = null;
      continue;
    }
    if (quote2 === "'") {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i++;
          continue;
        }
        quote2 = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote2 = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1])))
      return i;
  }
  return -1;
}
function stripInlineComment(raw) {
  const idx = findInlineCommentStart(raw);
  return idx === -1 ? raw.trim() : raw.slice(0, idx).trim();
}
function extractInlineComment(raw) {
  const idx = findInlineCommentStart(raw);
  if (idx === -1)
    return "";
  const tail = raw.slice(idx).trimEnd();
  return tail ? " " + tail : "";
}
function unquoteKey(raw) {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') || s.startsWith("'") && s.endsWith("'")) {
    try {
      const parsed = yaml.load(s, { schema: yaml.FAILSAFE_SCHEMA });
      if (typeof parsed === "string")
        return parsed;
    } catch {
    }
    return s.slice(1, -1);
  }
  return s;
}
function leadingSpaces(line) {
  let n = 0;
  while (n < line.length && line[n] === " ")
    n++;
  return n;
}
function isBlankOrComment(line) {
  const t = line.trim();
  return t.length === 0 || t.startsWith("#");
}
function startsBlockScalar(valuePart) {
  const cleaned = stripInlineComment(valuePart);
  const m = /^(?:(?:[&*!][^\s]+)\s+)*([|>])([+-]?)([1-9]?)([+-]?)$/.exec(cleaned);
  if (!m)
    return { isBlock: false, explicitIndent: null };
  return { isBlock: true, explicitIndent: m[3] ? Number(m[3]) : null };
}
function hasUnsupportedToken(valuePart) {
  const cleaned = stripInlineComment(valuePart);
  if (!cleaned)
    return null;
  if (/^[&*]/.test(cleaned))
    return "YAML anchor or alias";
  if (/^!/.test(cleaned))
    return "YAML custom tag";
  if (cleaned === "[]" || cleaned === "{}")
    return null;
  if (cleaned.startsWith("[") || cleaned.startsWith("{"))
    return "YAML flow collection";
  return null;
}
function hasAnchorOrTagPrefix(valuePart) {
  const cleaned = stripInlineComment(valuePart);
  if (!cleaned)
    return null;
  if (/^[&*]/.test(cleaned))
    return "YAML anchor or alias";
  if (/^!/.test(cleaned))
    return "YAML custom tag";
  return null;
}
function scanTopSections(lines) {
  const sections = /* @__PURE__ */ new Map();
  const ordered = [];
  let inBlockScalar = false;
  let blockParentIndent = -1;
  let blockMinIndent = -1;
  let beginLine = -1;
  let endLine = -1;
  let beginCount = 0;
  let endCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === GBRAIN_TURN_RULE_BEGIN) {
      beginCount++;
      if (beginLine < 0)
        beginLine = i;
    }
    if (trimmed === GBRAIN_TURN_RULE_END) {
      endCount++;
      endLine = i;
    }
    if (inBlockScalar) {
      if (trimmed.length === 0)
        continue;
      const ind2 = leadingSpaces(line);
      if (ind2 > blockParentIndent && (blockMinIndent < 0 || ind2 >= blockMinIndent))
        continue;
      inBlockScalar = false;
      blockParentIndent = -1;
      blockMinIndent = -1;
    }
    if (isBlankOrComment(line))
      continue;
    if (trimmed === "---" || trimmed === "...")
      continue;
    if (line.startsWith("	")) {
      throw new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", `Tab indentation at line ${i + 1} is not valid YAML.`, { line: i + 1 });
    }
    const ind = leadingSpaces(line);
    if (ind === 0) {
      const kv = /^(<<|[A-Za-z0-9_.-]+|"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s*):(.*)$/.exec(line);
      if (kv) {
        const key = unquoteKey(kv[1]);
        if (sections.has(key)) {
          throw new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", `Duplicate top-level key "${key}" in config.yaml (line ${i + 1}).`, { key, line: i + 1 });
        }
        if (ordered.length > 0)
          ordered[ordered.length - 1].endLine = i;
        const sec = { key, startLine: i, endLine: lines.length, headerRest: kv[2], contentEndLine: i + 1 };
        sections.set(key, sec);
        ordered.push(sec);
        const bs = startsBlockScalar(kv[2]);
        if (bs.isBlock) {
          inBlockScalar = true;
          blockParentIndent = 0;
          blockMinIndent = bs.explicitIndent ?? -1;
        }
      }
    } else {
      const kv = /^\s*(?:-\s+)?(?:[A-Za-z0-9_.-]+|"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*:(.*)$/.exec(line);
      if (kv) {
        const bs = startsBlockScalar(kv[1]);
        if (bs.isBlock) {
          inBlockScalar = true;
          blockParentIndent = ind;
          blockMinIndent = bs.explicitIndent ? ind + bs.explicitIndent : -1;
        }
      }
    }
  }
  for (const sec of ordered) {
    let end = sec.endLine;
    while (end > sec.startLine + 1) {
      const prev = lines[end - 1];
      if (prev.trim().length === 0) {
        end--;
        continue;
      }
      if (leadingSpaces(prev) === 0 && prev.startsWith("#")) {
        if (prev.trim() === GBRAIN_TURN_RULE_END)
          break;
        end--;
        continue;
      }
      break;
    }
    sec.contentEndLine = end;
  }
  const damaged = beginCount !== endCount || beginCount > 1 || beginLine >= 0 && endLine >= 0 && endLine < beginLine;
  const present = beginCount === 1 && endCount === 1 && endLine > beginLine;
  return { sections, ordered, gbrainMarker: { present, damaged, beginLine, endLine } };
}
function scanChildSections(lines, section) {
  const children = /* @__PURE__ */ new Map();
  const ordered = [];
  let childIndent = -1;
  let inBlockScalar = false;
  let blockParentIndent = -1;
  for (let i = section.startLine + 1; i < section.endLine; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (inBlockScalar) {
      if (trimmed.length === 0)
        continue;
      if (leadingSpaces(line) > blockParentIndent)
        continue;
      inBlockScalar = false;
      blockParentIndent = -1;
    }
    if (isBlankOrComment(line))
      continue;
    const ind = leadingSpaces(line);
    if (ind === 0)
      break;
    if (childIndent < 0)
      childIndent = ind;
    if (ind === childIndent) {
      const kv = /^\s*(<<|[A-Za-z0-9_.-]+|"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s*):(.*)$/.exec(line);
      if (kv) {
        const key = unquoteKey(kv[1]);
        if (children.has(key)) {
          throw new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", `Duplicate key "${section.key}.${key}" in config.yaml (line ${i + 1}).`, { key: `${section.key}.${key}`, line: i + 1 });
        }
        if (ordered.length > 0)
          ordered[ordered.length - 1].endLine = i;
        const ch = { key, indent: ind, startLine: i, endLine: section.endLine, contentEndLine: i + 1, headerRest: kv[2] };
        children.set(key, ch);
        ordered.push(ch);
        const bs = startsBlockScalar(kv[2]);
        if (bs.isBlock) {
          inBlockScalar = true;
          blockParentIndent = ind;
        }
      }
    } else if (ind > childIndent) {
      const kv = /^\s*(?:-\s+)?(?:[A-Za-z0-9_.-]+|"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*:(.*)$/.exec(line);
      if (kv && startsBlockScalar(kv[1]).isBlock) {
        inBlockScalar = true;
        blockParentIndent = ind;
      }
    }
  }
  for (const ch of ordered) {
    let end = ch.endLine;
    while (end > ch.startLine + 1) {
      const prev = lines[end - 1];
      if (prev.trim().length === 0) {
        end--;
        continue;
      }
      if (prev.trimStart().startsWith("#") && leadingSpaces(prev) <= ch.indent) {
        end--;
        continue;
      }
      break;
    }
    ch.contentEndLine = end;
  }
  return { children, ordered, childIndent: childIndent > 0 ? childIndent : 2 };
}
function scanSequenceItems(lines, child, keyPath) {
  const items = [];
  let seqIndent = -1;
  let inBlockScalar = false;
  let blockParentIndent = -1;
  for (let i = child.startLine + 1; i < child.contentEndLine; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (inBlockScalar) {
      if (trimmed.length === 0)
        continue;
      if (leadingSpaces(line) > blockParentIndent)
        continue;
      inBlockScalar = false;
      blockParentIndent = -1;
    }
    if (isBlankOrComment(line))
      continue;
    const ind = leadingSpaces(line);
    if (seqIndent < 0) {
      if (/^\s*-(?:\s|$)/.test(line)) {
        seqIndent = ind;
      } else {
        throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", `Expected a YAML block sequence under ${keyPath} (line ${i + 1}).`, { key: keyPath, line: i + 1 });
      }
    }
    if (ind === seqIndent && /^\s*-(?:\s|$)/.test(line)) {
      if (items.length > 0)
        items[items.length - 1].endLine = i;
      const afterDash = line.slice(ind + 1).trimStart();
      const unsup = hasUnsupportedToken(afterDash);
      if (unsup) {
        throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", `Unsupported ${unsup} in ${keyPath} at line ${i + 1}.`, { key: keyPath, line: i + 1 });
      }
      items.push({ startLine: i, endLine: child.contentEndLine, indent: seqIndent, firstLineAfterDash: afterDash, rawText: "" });
      const kv = /^(?:[A-Za-z0-9_.-]+|"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*:(.*)$/.exec(afterDash);
      if (kv && startsBlockScalar(kv[1]).isBlock) {
        inBlockScalar = true;
        blockParentIndent = ind + 2;
      }
    } else if (ind > seqIndent) {
      const kv = /^\s*(?:[A-Za-z0-9_.-]+|"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*:(.*)$/.exec(line);
      if (kv) {
        const unsup = hasAnchorOrTagPrefix(kv[1]);
        if (unsup) {
          throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", `Unsupported ${unsup} in ${keyPath} at line ${i + 1}.`, { key: keyPath, line: i + 1 });
        }
        if (startsBlockScalar(kv[1]).isBlock) {
          inBlockScalar = true;
          blockParentIndent = ind;
        }
      }
    }
  }
  for (const item of items) {
    let end = item.endLine;
    while (end > item.startLine + 1) {
      const prev = lines[end - 1];
      if (prev.trim().length === 0) {
        end--;
        continue;
      }
      if (prev.trimStart().startsWith("#") && leadingSpaces(prev) <= item.indent) {
        end--;
        continue;
      }
      break;
    }
    item.endLine = end;
    item.rawText = lines.slice(item.startLine, item.endLine).join("\n");
  }
  return { items, seqIndent: seqIndent >= 0 ? seqIndent : child.indent + 2 };
}
function parseYamlRootStrict(text) {
  const clean = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (!clean.trim())
    return {};
  let parsed;
  try {
    parsed = yaml.load(clean);
  } catch (e) {
    const ye = e;
    const reason = typeof ye?.reason === "string" && ye.reason.trim() ? ye.reason.trim() : String(ye?.message ?? "parse error").split("\n")[0].trim();
    const loc = typeof ye?.mark?.line === "number" ? ` at line ${ye.mark.line + 1}${typeof ye.mark.column === "number" ? `, column ${ye.mark.column + 1}` : ""}` : "";
    throw new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", `Invalid YAML in config.yaml${loc}: ${reason}`, {
      ...typeof ye?.mark?.line === "number" ? { line: ye.mark.line + 1 } : {}
    });
  }
  if (parsed === null || parsed === void 0)
    return {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", "Hermes config.yaml root must be a YAML mapping, not a scalar or list.");
  }
  return parsed;
}
function decodeScalarItem(itemText) {
  const parsed = yaml.load(itemText, { schema: yaml.FAILSAFE_SCHEMA });
  if (Array.isArray(parsed) && parsed.length === 1 && typeof parsed[0] === "string")
    return parsed[0];
  if (typeof parsed === "string")
    return parsed;
  throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", "skills.external_dirs items must be plain or quoted strings.");
}
function parseHookItem(itemText) {
  try {
    const parsed = yaml.load(itemText);
    const entry = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return null;
    const rec = entry;
    return {
      command: typeof rec.command === "string" ? rec.command : void 0,
      matcher: typeof rec.matcher === "string" ? rec.matcher : void 0,
      timeout: typeof rec.timeout === "number" ? rec.timeout : void 0
    };
  } catch {
    return null;
  }
}
function isGskillsHermesHookCommand(command2, event, appDir) {
  const words = shellWords(command2);
  if (!words)
    return false;
  const sub = event === "post_tool_call" ? "post-tool-call" : "pre-llm-call";
  const script = dispatcherScript(words, sub, "hermes") ?? (event === "pre_llm_call" ? dispatcherScript(words, "user-prompt", "hermes") : void 0);
  if (!script)
    return false;
  if (!appDir)
    return true;
  return resolve(script) === resolve(join(appDir, "hooks", "gskills-hook.mjs"));
}
function formatYamlScalar(value) {
  return JSON.stringify(value);
}
function formatHookItemLines(spec, seqIndent) {
  const pad = " ".repeat(seqIndent);
  const subPad = " ".repeat(seqIndent + 2);
  const out = [`${pad}- command: ${formatYamlScalar(spec.command)}`];
  if (spec.matcher)
    out.push(`${subPad}matcher: ${formatYamlScalar(spec.matcher)}`);
  if (spec.timeout !== void 0)
    out.push(`${subPad}timeout: ${spec.timeout}`);
  return out;
}
function inspectHermesConfig(configPath, opts = {}) {
  const env = opts.env ?? process.env;
  const hermesHome = opts.hermesHome ?? dirname(configPath);
  const emptyResult = {
    exists: false,
    valid: true,
    gbrainMarker: { present: false, damaged: false, beginLine: -1, endLine: -1 },
    hasGbrainResolverHook: false,
    hasAnyHooksSection: false,
    hasCustomHooksOutsideGskills: false,
    hooksAutoAccept: false,
    externalDirs: [],
    hooks: [],
    disabledSkills: []
  };
  let lst;
  try {
    lst = lstatSync(configPath);
  } catch (e) {
    if (e.code === "ENOENT")
      return emptyResult;
    return { ...emptyResult, exists: true, valid: false, error: { code: "GSKILLS_HERMES_CONFIG_REFUSED", message: `Cannot stat ${configPath}: ${e.message}` } };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { ...emptyResult, exists: true, valid: false, error: { code: "GSKILLS_HERMES_CONFIG_REFUSED", message: `${configPath} is a symbolic link or non-regular file.` } };
  }
  if (lst.size > HERMES_CONFIG_MAX_BYTES) {
    return { ...emptyResult, exists: true, valid: false, error: { code: "GSKILLS_HERMES_CONFIG_REFUSED", message: `${configPath} exceeds the 1 MiB safety limit.` } };
  }
  const raw = readFileSync(configPath, "utf8");
  return inspectHermesConfigText(raw, { hermesHome, env, appDir: opts.appDir });
}
function inspectHermesConfigText(rawText, opts) {
  const env = opts.env ?? process.env;
  const clean = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  const lines = clean.split(/\r?\n/);
  let doc;
  let scanned;
  try {
    doc = parseYamlRootStrict(rawText);
    scanned = scanTopSections(lines);
  } catch (e) {
    const err = e instanceof HermesYamlError ? e : new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", e.message);
    return {
      exists: true,
      valid: false,
      error: { code: err.code, message: err.message },
      gbrainMarker: { present: false, damaged: false, beginLine: -1, endLine: -1 },
      hasGbrainResolverHook: false,
      hasAnyHooksSection: false,
      hasCustomHooksOutsideGskills: false,
      hooksAutoAccept: false,
      externalDirs: [],
      hooks: [],
      disabledSkills: []
    };
  }
  const externalDirs = [];
  const skillsSec = scanned.sections.get("skills");
  if (skillsSec) {
    try {
      const { children } = scanChildSections(lines, skillsSec);
      const extChild = children.get("external_dirs");
      if (extChild) {
        const rest = stripInlineComment(extChild.headerRest);
        if (rest && rest !== "[]" && rest !== "~" && rest !== "null" && !hasUnsupportedToken(rest)) {
          const val = String(yaml.load(rest, { schema: yaml.FAILSAFE_SCHEMA }) ?? "").trim();
          if (val)
            externalDirs.push({ raw: val, resolved: resolveHermesPath(val, opts.hermesHome, env), startLine: extChild.startLine, endLine: extChild.startLine + 1 });
        } else if (rest && rest !== "[]" && rest !== "~" && rest !== "null") {
          const rawExt = doc.skills?.external_dirs;
          const list = typeof rawExt === "string" ? [rawExt] : Array.isArray(rawExt) ? rawExt.filter((x) => typeof x === "string") : [];
          for (const val of list) {
            if (val.trim())
              externalDirs.push({ raw: val.trim(), resolved: resolveHermesPath(val.trim(), opts.hermesHome, env), startLine: extChild.startLine, endLine: extChild.startLine + 1 });
          }
        } else if (!rest) {
          const { items } = scanSequenceItems(lines, extChild, "skills.external_dirs");
          for (const it of items) {
            const val = decodeScalarItem(it.rawText).trim();
            if (val)
              externalDirs.push({ raw: val, resolved: resolveHermesPath(val, opts.hermesHome, env), startLine: it.startLine, endLine: it.endLine });
          }
        }
      }
    } catch {
      const rawExt = doc.skills?.external_dirs;
      const list = typeof rawExt === "string" ? [rawExt] : Array.isArray(rawExt) ? rawExt.filter((x) => typeof x === "string") : [];
      for (const val of list) {
        if (val.trim())
          externalDirs.push({ raw: val.trim(), resolved: resolveHermesPath(val.trim(), opts.hermesHome, env), startLine: -1, endLine: -1 });
      }
    }
  }
  const hooks = [];
  const hooksSec = scanned.sections.get("hooks");
  const gm = scanned.gbrainMarker;
  let hasGbrainResolverHook = false;
  let hasCustomHooksOutsideGskills = false;
  if (hooksSec) {
    try {
      const { children } = scanChildSections(lines, hooksSec);
      for (const [evName, ch] of children) {
        if (evName !== "pre_llm_call" && evName !== "post_tool_call")
          continue;
        const rest = stripInlineComment(ch.headerRest);
        if (rest && rest !== "[]") {
          if (rest === "~" || rest === "null")
            continue;
          const docHooks = doc.hooks;
          const rawList = docHooks && typeof docHooks === "object" && !Array.isArray(docHooks) ? docHooks[evName] : void 0;
          if (Array.isArray(rawList)) {
            const insideGbrainMarker = gm.present && ch.startLine > gm.beginLine && ch.startLine < gm.endLine;
            for (const rawItem of rawList) {
              const obj = rawItem && typeof rawItem === "object" ? rawItem : null;
              const cmd = typeof obj?.command === "string" ? obj.command : void 0;
              if (!cmd)
                continue;
              const isGskills = isGskillsHermesHookCommand(cmd, evName, opts.appDir);
              const isGbrain = isSkillResolverCommand(cmd);
              if (isGbrain)
                hasGbrainResolverHook = true;
              if (!isGskills && !insideGbrainMarker)
                hasCustomHooksOutsideGskills = true;
              hooks.push({
                event: evName,
                command: cmd,
                ...typeof obj?.matcher === "string" ? { matcher: obj.matcher } : {},
                ...typeof obj?.timeout === "number" ? { timeout: obj.timeout } : {},
                startLine: ch.startLine,
                endLine: ch.startLine + 1,
                isGskills,
                isGbrainResolver: isGbrain,
                insideGbrainMarker
              });
            }
          }
          continue;
        }
        const { items } = scanSequenceItems(lines, ch, `hooks.${evName}`);
        for (const it of items) {
          const entry = parseHookItem(it.rawText);
          if (!entry?.command)
            continue;
          const isGskills = isGskillsHermesHookCommand(entry.command, evName, opts.appDir);
          const isGbrain = isSkillResolverCommand(entry.command);
          const insideGbrainMarker = gm.present && it.startLine > gm.beginLine && it.endLine <= gm.endLine;
          if (isGbrain)
            hasGbrainResolverHook = true;
          if (!isGskills && !insideGbrainMarker)
            hasCustomHooksOutsideGskills = true;
          hooks.push({
            event: evName,
            command: entry.command,
            matcher: entry.matcher,
            timeout: entry.timeout,
            startLine: it.startLine,
            endLine: it.endLine,
            isGskills,
            isGbrainResolver: isGbrain,
            insideGbrainMarker
          });
        }
      }
    } catch {
      const docHooks = doc.hooks;
      if (docHooks && typeof docHooks === "object" && !Array.isArray(docHooks)) {
        for (const [evName, rawList] of Object.entries(docHooks)) {
          if (!Array.isArray(rawList))
            continue;
          for (const rawItem of rawList) {
            const cmd = rawItem && typeof rawItem === "object" ? rawItem.command : void 0;
            if (typeof cmd !== "string")
              continue;
            const isGskills = isGskillsHermesHookCommand(cmd, evName, opts.appDir);
            const isGbrain = isSkillResolverCommand(cmd);
            if (isGbrain)
              hasGbrainResolverHook = true;
            if (!isGskills)
              hasCustomHooksOutsideGskills = true;
            hooks.push({ event: evName, command: cmd, startLine: -1, endLine: -1, isGskills, isGbrainResolver: isGbrain, insideGbrainMarker: false });
          }
        }
      }
    }
  }
  const rawAuto = doc.hooks_auto_accept;
  const hooksAutoAccept = rawAuto === true || typeof rawAuto === "string" && ["1", "true", "yes", "on"].includes(rawAuto.trim().toLowerCase());
  const rawDisabled = doc.skills?.disabled;
  const disabledSkills = Array.isArray(rawDisabled) ? rawDisabled.filter((x) => typeof x === "string") : [];
  return {
    exists: true,
    valid: true,
    gbrainMarker: gm,
    hasGbrainResolverHook,
    hasAnyHooksSection: Boolean(hooksSec),
    hasCustomHooksOutsideGskills,
    hooksAutoAccept,
    externalDirs,
    hooks,
    disabledSkills
  };
}
function spliceHermesConfigText(rawText, ops, opts) {
  const env = opts.env ?? process.env;
  const hasBom = rawText.startsWith("\uFEFF");
  const body = hasBom ? rawText.slice(1) : rawText;
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const hadTrailingNewline = body.length === 0 ? true : body.endsWith("\n");
  parseYamlRootStrict(rawText);
  let lines = body.length === 0 ? [] : body.replace(/\r?\n$/, "").split(/\r?\n/);
  const originalLines = [...lines];
  let addedExternalDir = false;
  let externalDirValue = null;
  let removedExternalDir = false;
  const hooksAdded = [];
  const hooksRemoved = [];
  const snippetParts = [];
  const preScan = scanTopSections(lines);
  const gbrainSliceBefore = preScan.gbrainMarker.present ? lines.slice(preScan.gbrainMarker.beginLine, preScan.gbrainMarker.endLine + 1).join("\n") : null;
  if (ops.externalDir) {
    const targetDir = ops.externalDir.dir;
    const targetResolved = resolveHermesPath(targetDir, opts.hermesHome, env);
    const scanned = scanTopSections(lines);
    const skillsSec = scanned.sections.get("skills");
    if (ops.externalDir.action === "add") {
      snippetParts.push(`skills:
  external_dirs:
    - ${formatYamlScalar(targetDir)}`);
      if (scanned.sections.has("<<") && !skillsSec) {
        throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", 'Refusing to append skills: into a config.yaml containing a root YAML merge key ("<<"); use --config-plan.', { key: "<<" });
      }
      if (!skillsSec) {
        if (lines.length > 0 && lines[lines.length - 1].trim() !== "")
          lines.push("");
        lines.push("skills:", "  external_dirs:", `    - ${formatYamlScalar(targetDir)}`);
        addedExternalDir = true;
        externalDirValue = targetDir;
      } else {
        const headerUnsup = hasUnsupportedToken(skillsSec.headerRest);
        if (headerUnsup) {
          throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", `Unsupported ${headerUnsup} on skills: section.`, { key: "skills" });
        }
        const headerRestClean = stripInlineComment(skillsSec.headerRest);
        const skillsComment = extractInlineComment(skillsSec.headerRest);
        if (headerRestClean === "{}" || headerRestClean === "~" || headerRestClean === "null") {
          lines.splice(skillsSec.startLine, 1, `skills:${skillsComment}`, "  external_dirs:", `    - ${formatYamlScalar(targetDir)}`);
          addedExternalDir = true;
          externalDirValue = targetDir;
        } else if (headerRestClean) {
          throw new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", 'Hermes config.yaml "skills" key must be a YAML mapping.', { key: "skills" });
        } else {
          const { children, childIndent } = scanChildSections(lines, skillsSec);
          if (children.has("<<")) {
            throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", 'Refusing to edit skills section containing a YAML merge key ("<<"); use --config-plan.', { key: "skills.<<" });
          }
          const extChild = children.get("external_dirs");
          const pad = " ".repeat(childIndent);
          const itemPad = " ".repeat(childIndent + 2);
          if (!extChild) {
            lines.splice(skillsSec.contentEndLine, 0, `${pad}external_dirs:`, `${itemPad}- ${formatYamlScalar(targetDir)}`);
            addedExternalDir = true;
            externalDirValue = targetDir;
          } else {
            const unsup = hasUnsupportedToken(extChild.headerRest);
            if (unsup) {
              throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", `Unsupported ${unsup} in skills.external_dirs (line ${extChild.startLine + 1}). Convert skills.external_dirs to a block sequence.`, { key: "skills.external_dirs", line: extChild.startLine + 1 });
            }
            const restClean = stripInlineComment(extChild.headerRest);
            const extComment = extractInlineComment(extChild.headerRest);
            if (restClean === "[]" || restClean === "~" || restClean === "null") {
              lines.splice(extChild.startLine, 1, `${pad}external_dirs:${extComment}`, `${itemPad}- ${formatYamlScalar(targetDir)}`);
              addedExternalDir = true;
              externalDirValue = targetDir;
            } else if (restClean) {
              const origVal = String(yaml.load(restClean, { schema: yaml.FAILSAFE_SCHEMA }) ?? "").trim();
              const origResolved = resolveHermesPath(origVal, opts.hermesHome, env);
              if (origResolved === targetResolved) {
                addedExternalDir = false;
                externalDirValue = origVal;
              } else {
                lines.splice(extChild.startLine, 1, `${pad}external_dirs:${extComment}`, `${itemPad}- ${formatYamlScalar(origVal)}`, `${itemPad}- ${formatYamlScalar(targetDir)}`);
                addedExternalDir = true;
                externalDirValue = targetDir;
              }
            } else {
              const { items, seqIndent } = scanSequenceItems(lines, extChild, "skills.external_dirs");
              const existingMatch = items.find((it) => resolveHermesPath(decodeScalarItem(it.rawText), opts.hermesHome, env) === targetResolved);
              if (existingMatch) {
                addedExternalDir = false;
                externalDirValue = decodeScalarItem(existingMatch.rawText);
              } else {
                const insertAt = items.length ? items[items.length - 1].endLine : extChild.startLine + 1;
                const seqPad = " ".repeat(seqIndent);
                lines.splice(insertAt, 0, `${seqPad}- ${formatYamlScalar(targetDir)}`);
                addedExternalDir = true;
                externalDirValue = targetDir;
              }
            }
          }
        }
      }
    } else if (ops.externalDir.action === "remove" && skillsSec) {
      const headerUnsup = hasUnsupportedToken(skillsSec.headerRest);
      if (headerUnsup) {
        throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", `Unsupported ${headerUnsup} on skills: section.`, { key: "skills" });
      }
      const { children, ordered: skillChildren } = scanChildSections(lines, skillsSec);
      const extChild = children.get("external_dirs");
      if (extChild) {
        const unsup = hasUnsupportedToken(extChild.headerRest);
        if (unsup) {
          throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", `Unsupported ${unsup} in skills.external_dirs.`, { key: "skills.external_dirs", line: extChild.startLine + 1 });
        }
        const restClean = stripInlineComment(extChild.headerRest);
        const matchVal = (rawVal) => ops.externalDir.ownedValue && rawVal === ops.externalDir.ownedValue || resolveHermesPath(rawVal, opts.hermesHome, env) === targetResolved;
        if (restClean && restClean !== "[]" && restClean !== "~" && restClean !== "null") {
          const origVal = String(yaml.load(restClean, { schema: yaml.FAILSAFE_SCHEMA }) ?? "").trim();
          if (matchVal(origVal)) {
            lines.splice(extChild.startLine, 1);
            removedExternalDir = true;
          }
        } else if (!restClean) {
          const { items } = scanSequenceItems(lines, extChild, "skills.external_dirs");
          const toRemove = items.filter((it) => matchVal(decodeScalarItem(it.rawText)));
          if (toRemove.length) {
            for (const it of [...toRemove].reverse()) {
              lines.splice(it.startLine, it.endLine - it.startLine);
            }
            removedExternalDir = true;
            if (toRemove.length === items.length) {
              const afterScan = scanTopSections(lines).sections.get("skills");
              if (afterScan) {
                const { children: afterChildren, ordered: afterSkillKids } = scanChildSections(lines, afterScan);
                const emptyExt = afterChildren.get("external_dirs");
                if (emptyExt) {
                  const headerComment = extractInlineComment(emptyExt.headerRest);
                  const hasCommentsUnder = lines.slice(emptyExt.startLine + 1, emptyExt.contentEndLine).some((l) => l.trim().startsWith("#"));
                  if (!hasCommentsUnder && !headerComment) {
                    lines.splice(emptyExt.startLine, emptyExt.contentEndLine - emptyExt.startLine);
                  } else {
                    lines[emptyExt.startLine] = " ".repeat(emptyExt.indent) + "external_dirs: []" + headerComment;
                  }
                }
                const finalScan = scanTopSections(lines).sections.get("skills");
                if (finalScan && afterSkillKids.length <= 1) {
                  const { ordered: remKids } = scanChildSections(lines, finalScan);
                  const hasRemaining = lines.slice(finalScan.startLine + 1, finalScan.contentEndLine).some((l) => l.trim().length > 0);
                  if (remKids.length === 0 && !hasRemaining) {
                    let rmStart = finalScan.startLine;
                    let rmEnd = finalScan.contentEndLine;
                    if (rmStart > 0 && lines[rmStart - 1].trim() === "" && rmEnd >= lines.length)
                      rmStart--;
                    lines.splice(rmStart, rmEnd - rmStart);
                  }
                }
              }
            }
          }
        }
        if (removedExternalDir && skillChildren.length === 1) {
          const finalScan = scanTopSections(lines).sections.get("skills");
          if (finalScan) {
            const { ordered: remKids } = scanChildSections(lines, finalScan);
            const hasRemaining = lines.slice(finalScan.startLine + 1, finalScan.contentEndLine).some((l) => l.trim().length > 0);
            if (remKids.length === 0 && !hasRemaining) {
              let rmStart = finalScan.startLine;
              const rmEnd = finalScan.contentEndLine;
              if (rmStart > 0 && lines[rmStart - 1].trim() === "" && rmEnd >= lines.length)
                rmStart--;
              lines.splice(rmStart, rmEnd - rmStart);
            }
          }
        }
      }
    }
  }
  if (ops.hooks) {
    const scanned = scanTopSections(lines);
    if (scanned.gbrainMarker.present || scanned.gbrainMarker.damaged) {
      const hooksSec = scanned.sections.get("hooks");
      const hooksInsideMarker = Boolean(hooksSec && scanned.gbrainMarker.present && hooksSec.startLine >= scanned.gbrainMarker.beginLine && hooksSec.startLine <= scanned.gbrainMarker.endLine);
      if (hooksInsideMarker || scanned.gbrainMarker.damaged) {
        throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", "Hermes hooks: is managed inside GBrain markers (# gbrain:turn-rule:begin/end); gskills leaves hooks: to GBrain in GBrain-managed profiles.", { key: "hooks" });
      }
    }
    const ownedTupleSet = new Set((ops.hooks.ownedTuples ?? []).map((t) => `${t.event}\0${t.command}`));
    const matchesOwnedHook = (event, cmd) => {
      if (ownedTupleSet.has(`${event}\0${cmd}`))
        return true;
      if (ops.hooks.action === "remove" && !ops.hooks.appDir)
        return false;
      return isGskillsHermesHookCommand(cmd, event, ops.hooks.appDir);
    };
    if (ops.hooks.action === "set") {
      const wanted = ops.hooks.hooks ?? [];
      if (wanted.length) {
        const snippetLines = ["hooks:"];
        const byEvent = /* @__PURE__ */ new Map();
        for (const spec of wanted) {
          const list = byEvent.get(spec.event) ?? [];
          list.push(spec);
          byEvent.set(spec.event, list);
        }
        for (const [ev, specs] of byEvent) {
          snippetLines.push(`  ${ev}:`);
          for (const s of specs)
            snippetLines.push(...formatHookItemLines(s, 4));
        }
        snippetParts.push(snippetLines.join("\n"));
        for (const [ev, specs] of byEvent) {
          const curScan = scanTopSections(lines);
          let hooksSec = curScan.sections.get("hooks");
          if (curScan.sections.has("<<") && !hooksSec) {
            throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", 'Refusing to append hooks: into a config.yaml containing a root YAML merge key ("<<"); use --config-plan.', { key: "<<" });
          }
          if (!hooksSec) {
            if (lines.length > 0 && lines[lines.length - 1].trim() !== "")
              lines.push("");
            lines.push("hooks:", `  ${ev}:`, ...specs.flatMap((s) => formatHookItemLines(s, 4)));
            for (const s of specs)
              hooksAdded.push({ event: s.event, command: s.command, matcher: s.matcher, timeout: s.timeout });
            continue;
          }
          const hUnsup = hasUnsupportedToken(hooksSec.headerRest);
          if (hUnsup) {
            throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", `Unsupported ${hUnsup} on hooks: section.`, { key: "hooks" });
          }
          const hRest = stripInlineComment(hooksSec.headerRest);
          const hooksComment = extractInlineComment(hooksSec.headerRest);
          if (hRest === "{}" || hRest === "~" || hRest === "null") {
            lines.splice(hooksSec.startLine, 1, `hooks:${hooksComment}`, `  ${ev}:`, ...specs.flatMap((s) => formatHookItemLines(s, 4)));
            for (const s of specs)
              hooksAdded.push({ event: s.event, command: s.command, matcher: s.matcher, timeout: s.timeout });
            continue;
          }
          if (hRest) {
            throw new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", 'Hermes config.yaml "hooks" key must be a YAML mapping.', { key: "hooks" });
          }
          const { children, childIndent } = scanChildSections(lines, hooksSec);
          if (children.has("<<")) {
            throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", 'Refusing to edit hooks section containing a YAML merge key ("<<"); use --config-plan.', { key: "hooks.<<" });
          }
          const evChild = children.get(ev);
          const pad = " ".repeat(childIndent);
          if (!evChild) {
            lines.splice(hooksSec.contentEndLine, 0, `${pad}${ev}:`, ...specs.flatMap((s) => formatHookItemLines(s, childIndent + 2)));
            for (const s of specs)
              hooksAdded.push({ event: s.event, command: s.command, matcher: s.matcher, timeout: s.timeout });
            continue;
          }
          const evUnsup = hasUnsupportedToken(evChild.headerRest);
          if (evUnsup) {
            throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", `Unsupported ${evUnsup} in hooks.${ev} (line ${evChild.startLine + 1}). Convert hooks.${ev} to a block sequence.`, { key: `hooks.${ev}`, line: evChild.startLine + 1 });
          }
          const evRest = stripInlineComment(evChild.headerRest);
          const evComment = extractInlineComment(evChild.headerRest);
          if (evRest === "[]" || evRest === "~" || evRest === "null") {
            lines.splice(evChild.startLine, 1, `${pad}${ev}:${evComment}`, ...specs.flatMap((s) => formatHookItemLines(s, childIndent + 2)));
            for (const s of specs)
              hooksAdded.push({ event: s.event, command: s.command, matcher: s.matcher, timeout: s.timeout });
            continue;
          }
          if (evRest) {
            throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", `Unsupported scalar value on hooks.${ev} (line ${evChild.startLine + 1}).`, { key: `hooks.${ev}`, line: evChild.startLine + 1 });
          }
          const { items, seqIndent } = scanSequenceItems(lines, evChild, `hooks.${ev}`);
          const existingOwned = items.filter((it) => {
            const p = parseHookItem(it.rawText);
            return Boolean(p?.command && matchesOwnedHook(ev, p.command));
          });
          const desiredLines = specs.flatMap((s) => formatHookItemLines(s, seqIndent));
          const alreadyIdentical = existingOwned.length === specs.length && existingOwned.every((it, idx) => {
            const p = parseHookItem(it.rawText);
            const want = specs[idx];
            return p?.command === want.command && (p.matcher ?? void 0) === (want.matcher ?? void 0) && (p.timeout ?? void 0) === (want.timeout ?? void 0);
          });
          if (alreadyIdentical)
            continue;
          if (existingOwned.length) {
            for (const extra of existingOwned.slice(1).reverse()) {
              const p = parseHookItem(extra.rawText);
              if (p?.command)
                hooksRemoved.push({ event: ev, command: p.command });
              lines.splice(extra.startLine, extra.endLine - extra.startLine);
            }
            const first = existingOwned[0];
            const prevP = parseHookItem(first.rawText);
            if (prevP?.command)
              hooksRemoved.push({ event: ev, command: prevP.command });
            lines.splice(first.startLine, first.endLine - first.startLine, ...desiredLines);
          } else {
            const insertAt = items.length ? items[items.length - 1].endLine : evChild.startLine + 1;
            lines.splice(insertAt, 0, ...desiredLines);
          }
          for (const s of specs)
            hooksAdded.push({ event: s.event, command: s.command, matcher: s.matcher, timeout: s.timeout });
        }
      }
    } else if (ops.hooks.action === "remove") {
      const targetEvents = ["pre_llm_call", "post_tool_call"];
      for (const ev of targetEvents) {
        const curScan = scanTopSections(lines);
        const hooksSec = curScan.sections.get("hooks");
        if (!hooksSec)
          break;
        const hUnsup = hasUnsupportedToken(hooksSec.headerRest);
        if (hUnsup) {
          throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", `Unsupported ${hUnsup} on hooks: section.`, { key: "hooks" });
        }
        const { children } = scanChildSections(lines, hooksSec);
        const evChild = children.get(ev);
        if (!evChild)
          continue;
        const evUnsup = hasUnsupportedToken(evChild.headerRest);
        if (evUnsup) {
          throw new HermesYamlError("GSKILLS_HERMES_CONFIG_UNSUPPORTED", `Unsupported ${evUnsup} in hooks.${ev}.`, { key: `hooks.${ev}`, line: evChild.startLine + 1 });
        }
        const evRest = stripInlineComment(evChild.headerRest);
        if (evRest)
          continue;
        const { items } = scanSequenceItems(lines, evChild, `hooks.${ev}`);
        const toRemove = items.filter((it) => {
          const p = parseHookItem(it.rawText);
          return Boolean(p?.command && matchesOwnedHook(ev, p.command));
        });
        if (!toRemove.length)
          continue;
        for (const it of [...toRemove].reverse()) {
          const p = parseHookItem(it.rawText);
          if (p?.command)
            hooksRemoved.push({ event: ev, command: p.command });
          lines.splice(it.startLine, it.endLine - it.startLine);
        }
        if (toRemove.length === items.length) {
          const afterHooks = scanTopSections(lines).sections.get("hooks");
          if (afterHooks) {
            const { children: afterChildren } = scanChildSections(lines, afterHooks);
            const emptyEv = afterChildren.get(ev);
            if (emptyEv) {
              const hasCommentsUnder = lines.slice(emptyEv.startLine + 1, emptyEv.contentEndLine).some((l) => l.trim().startsWith("#"));
              if (!hasCommentsUnder) {
                lines.splice(emptyEv.startLine, emptyEv.contentEndLine - emptyEv.startLine);
              }
            }
          }
        }
      }
      const finalHooks = scanTopSections(lines).sections.get("hooks");
      if (finalHooks && hooksRemoved.length > 0) {
        const { ordered: remKids } = scanChildSections(lines, finalHooks);
        const hasRemaining = lines.slice(finalHooks.startLine + 1, finalHooks.contentEndLine).some((l) => l.trim().length > 0);
        if (remKids.length === 0 && !hasRemaining) {
          let rmStart = finalHooks.startLine;
          const rmEnd = finalHooks.contentEndLine;
          if (rmStart > 0 && lines[rmStart - 1].trim() === "" && rmEnd >= lines.length)
            rmStart--;
          lines.splice(rmStart, rmEnd - rmStart);
        }
      }
    }
  }
  const allBlank = lines.every((l) => l.trim() === "");
  if (allBlank && originalLines.length === 0)
    lines = [];
  const nextBody = lines.length === 0 ? "" : lines.join(eol) + (hadTrailingNewline || lines.length !== originalLines.length ? eol : "");
  const nextText = (hasBom ? "\uFEFF" : "") + nextBody;
  const changed = nextText !== rawText;
  if (changed) {
    parseYamlRootStrict(nextText);
    const postClean = nextText.startsWith("\uFEFF") ? nextText.slice(1) : nextText;
    const postLines = postClean.length === 0 ? [] : postClean.replace(/\r?\n$/, "").split(/\r?\n/);
    const postScan = scanTopSections(postLines);
    if (gbrainSliceBefore !== null) {
      const postSlice = postScan.gbrainMarker.present ? postLines.slice(postScan.gbrainMarker.beginLine, postScan.gbrainMarker.endLine + 1).join("\n") : null;
      if (postSlice !== gbrainSliceBefore) {
        throw new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", "Internal verification failed: GBrain marker block changed unexpectedly.");
      }
    }
    const postInspect = inspectHermesConfigText(nextText, { hermesHome: opts.hermesHome, env });
    if (!postInspect.valid) {
      throw new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", `Post-edit verification failed: ${postInspect.error?.message ?? "invalid YAML"}`);
    }
    if (ops.externalDir?.action === "add") {
      const wantResolved = resolveHermesPath(ops.externalDir.dir, opts.hermesHome, env);
      if (!postInspect.externalDirs.some((d) => d.resolved === wantResolved)) {
        throw new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", "Post-edit verification failed: skills.external_dirs missing expected path.");
      }
    }
    if (ops.hooks?.action === "set") {
      for (const want of ops.hooks.hooks ?? []) {
        if (!postInspect.hooks.some((h) => h.event === want.event && h.command === want.command)) {
          throw new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", `Post-edit verification failed: hooks.${want.event} missing expected entry.`);
        }
      }
    }
  }
  return {
    changed,
    text: nextText,
    addedExternalDir,
    externalDirValue,
    removedExternalDir,
    hooksAdded,
    hooksRemoved,
    snippet: snippetParts.join("\n\n")
  };
}
function editHermesConfigFile(configPath, ops, opts = {}) {
  const env = opts.env ?? process.env;
  const hermesHome = opts.hermesHome ?? dirname(configPath);
  const maxRetries = opts.maxRetries ?? 3;
  const touchedKeys = [];
  if (ops.externalDir)
    touchedKeys.push("skills.external_dirs");
  if (ops.hooks) {
    touchedKeys.push("hooks.pre_llm_call", "hooks.post_tool_call");
  }
  if (!opts.dryRun) {
    const managed = checkHermesManagedConfig(hermesHome, { env, managedDirs: opts.managedDirs, touchedKeys });
    if (managed.managed) {
      throw new HermesYamlError("GSKILLS_HERMES_CONFIG_MANAGED", managed.detail ?? "Hermes config.yaml is managed.", {
        reason: managed.reason,
        managedFile: managed.managedFile,
        lockedKeys: managed.lockedKeys
      });
    }
  }
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let beforeStat = null;
    try {
      beforeStat = lstatSync(configPath);
    } catch (e) {
      if (e.code !== "ENOENT") {
        throw new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", `Cannot access ${configPath}: ${e.message}`);
      }
    }
    if (beforeStat) {
      if (beforeStat.isSymbolicLink() || !beforeStat.isFile()) {
        throw new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", `Refusing to edit ${configPath}: symbolic links and non-regular files are not supported.`);
      }
      if (beforeStat.size > HERMES_CONFIG_MAX_BYTES) {
        throw new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", `Refusing to edit ${configPath}: file exceeds 1 MiB safety limit.`);
      }
    }
    const beforeBuf = beforeStat ? readFileSync(configPath) : null;
    const beforeHash = beforeBuf ? sha256(beforeBuf) : null;
    const beforeText = beforeBuf ? beforeBuf.toString("utf8") : "";
    const spliced = spliceHermesConfigText(beforeText, ops, { hermesHome, env });
    if (!spliced.changed || opts.dryRun) {
      return { ...spliced, beforeText: beforeStat ? beforeText : null, afterText: spliced.text, configPath, written: false };
    }
    opts.onBeforeCommit?.(attempt);
    let nowStat = null;
    try {
      nowStat = lstatSync(configPath);
    } catch (e) {
      if (e.code !== "ENOENT")
        throw e;
    }
    if (nowStat && (nowStat.isSymbolicLink() || !nowStat.isFile())) {
      throw new HermesYamlError("GSKILLS_HERMES_CONFIG_REFUSED", `${configPath} changed into a symbolic link or non-regular file during edit.`);
    }
    const nowHash = nowStat ? sha256(readFileSync(configPath)) : null;
    if (nowHash !== beforeHash || beforeStat && nowStat && (nowStat.ino !== beforeStat.ino || nowStat.size !== beforeStat.size || nowStat.mode !== beforeStat.mode)) {
      if (attempt < maxRetries)
        continue;
      throw new HermesYamlError("GSKILLS_HERMES_CONFIG_CONFLICT", `${configPath} was modified concurrently by another process after ${maxRetries} retries.`, { configPath, retries: maxRetries });
    }
    const dir = dirname(configPath);
    mkdirSync(dir, { recursive: true, mode: 448 });
    const mode = beforeStat ? beforeStat.mode & 511 : 384;
    const tmp = join(dir, `.config.yaml.gskills-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
      const fd = openSync(tmp, "wx", mode);
      try {
        writeSync(fd, spliced.text, null, "utf8");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        chmodSync(tmp, mode);
      } catch {
      }
      renameSync(tmp, configPath);
      try {
        const dirFd = openSync(dir, "r");
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
      } catch {
      }
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
    return { ...spliced, beforeText: beforeStat ? beforeText : null, afterText: spliced.text, configPath, written: true };
  }
  throw new HermesYamlError("GSKILLS_HERMES_CONFIG_CONFLICT", `${configPath} could not be updated due to concurrent modifications.`, { configPath, retries: maxRetries });
}

// dist/hooks.js
var CLAUDE_POST_MATCHERS = /* @__PURE__ */ new Set(["Skill", "Read|Skill"]);
var GEMINI_AFTER_TOOL_MATCHERS = /* @__PURE__ */ new Set(["read_file", "read_file|run_shell_command"]);
var MUSE_POST_MATCHERS = /* @__PURE__ */ new Set(["Read|read_file", "read_file", "Read"]);
var events = { UserPromptSubmit: "user-prompt", SessionStart: "session-start", PostToolUse: "post-tool-use" };
var claudeTargetMatcher = (event, opts) => event === "PostToolUse" ? opts?.postToolUseMatcher ?? (opts?.pathRouted ? "Read|Skill" : "Skill") : "";
var quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
function command(target, sub, harness) {
  const windows = process.platform === "win32";
  const settings = [
    "GSKILLS_HOME=" + target.home,
    ...target.stateRoot ? ["GSKILLS_STATE_ROOT=" + target.stateRoot] : []
  ];
  const run = [
    target.bun,
    ...windows ? ["--no-env-file", "--config=NUL", "--tsconfig-override=C:\\NUL", "--env-file=C:\\NUL"] : ["--no-env-file", "--config=/dev/null", "--tsconfig-override=/dev/null", "--env-file=/dev/null"],
    join2(target.app, "hooks", "gskills-hook.mjs"),
    sub,
    "--harness",
    harness
  ];
  if (!windows)
    return "env " + [...settings, ...run].map(quote).join(" ");
  const words = [...run, ...settings].map((s) => s.replace(/\\+$/, /=[A-Za-z]:\\+$/.test(s) ? "\\." : ""));
  if (harness === "claude-code" || harness === "hermes")
    return words.map(quote).join(" ");
  if (/^[\w:\\.~-]+$/.test(words[0]) && !/["$`%]/.test(words.join("")))
    return words[0] + words.slice(1).map((s) => ' "' + s + '"').join("");
  return "&" + words.map((s) => " '" + s.replaceAll("'", "''") + "'").join("");
}
function owned(item, sub, harness, target) {
  if (item?.type !== "command" || typeof item.command !== "string")
    return false;
  const words = shellWords(item.command);
  if (!words)
    return false;
  return dispatcherScript(words, sub, harness) === join2(target.app, "hooks", "gskills-hook.mjs");
}
function ownedBunPresent(item) {
  const words = typeof item.command === "string" ? shellWords(item.command) : null;
  if (!words)
    return false;
  const flag = words.indexOf("--no-env-file");
  return flag > 0 && existsSync2(words[flag - 1]);
}
function hooksWired(file, harness, target, opts) {
  if (harness === "gemini")
    return geminiHooksWired(file, target);
  if (harness === "muse")
    return museHooksWired(file, target);
  try {
    const doc = JSON.parse(readFileSync2(file, "utf8"));
    if (harness === "codex")
      validateCodexHooks(doc);
    const explicitMatcher = opts?.postToolUseMatcher ?? (opts?.pathRouted !== void 0 ? opts.pathRouted ? "Read|Skill" : "Skill" : null);
    return Object.entries(events).every(([event, sub]) => {
      if (harness === "codex" && event === "PostToolUse")
        return true;
      const matchesGroup = (g) => {
        const gm = g.matcher ?? "";
        if (event !== "PostToolUse")
          return gm === "";
        if (explicitMatcher !== null)
          return gm === explicitMatcher;
        return CLAUDE_POST_MATCHERS.has(gm);
      };
      return Boolean(doc.hooks?.[event]?.some((g) => matchesGroup(g) && g.hooks?.some((h) => owned(h, sub, harness, target) && ownedBunPresent(h))));
    });
  } catch {
    return false;
  }
}
function edit(doc, harness, target, remove, claudeOpts) {
  const changed = /* @__PURE__ */ new Set();
  const moves = /* @__PURE__ */ new Map();
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || doc.hooks !== void 0 && (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks)))
    throw new Error("Invalid hooks object.");
  for (const [event, sub] of Object.entries(events)) {
    const copies = harness === "codex" && process.platform === "win32";
    const wanted = !remove && !(harness === "codex" && event === "PostToolUse");
    if (!wanted && !remove && !copies)
      continue;
    const state = event.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
    const targetMatcher = harness === "claude-code" ? claudeTargetMatcher(event, claudeOpts) : event === "PostToolUse" ? "Skill" : "";
    const isKnownMatcher = (gm) => event === "PostToolUse" && harness === "claude-code" ? CLAUDE_POST_MATCHERS.has(gm) : gm === targetMatcher;
    const groups = doc.hooks?.[event] ?? [];
    if (!Array.isArray(groups))
      throw new Error("Invalid hook groups.");
    let kept = false;
    let migratedTemplate = null;
    const out = [];
    groups.forEach((g, gi) => {
      if (!g || typeof g !== "object" || Array.isArray(g) || g.hooks !== void 0 && !Array.isArray(g.hooks))
        throw new Error("Invalid hook group.");
      if (!g.hooks?.length) {
        out.push(g);
        return;
      }
      const gm = g.matcher ?? "";
      const exactMatcher = gm === targetMatcher;
      const knownMatcher = isKnownMatcher(gm);
      const items = [];
      g.hooks.forEach((h, hi) => {
        const key = state + ":" + gi + ":" + hi;
        if (copies && owned(h, sub, "claude-code", target)) {
          moves.set(key, null);
          return;
        }
        if (remove !== "copies" && knownMatcher && owned(h, sub, harness, target)) {
          if (remove) {
            moves.set(key, null);
            return;
          }
          if (exactMatcher && !kept) {
            kept = true;
            const next = { ...h, command: command(target, sub, harness) };
            delete next._gskills;
            if (next.command !== h.command)
              changed.add(state + ":" + out.length + ":" + items.length);
            items.push(next);
            moves.set(key, state + ":" + out.length + ":" + (items.length - 1));
            return;
          }
          if (!exactMatcher && !kept && !migratedTemplate) {
            const next = { ...h, command: command(target, sub, harness) };
            delete next._gskills;
            migratedTemplate = next;
          }
          moves.set(key, null);
          return;
        }
        items.push(h);
        moves.set(key, state + ":" + out.length + ":" + (items.length - 1));
      });
      if (items.length)
        out.push({ ...g, hooks: items });
    });
    if (wanted && !kept) {
      changed.add(state + ":" + out.length + ":0");
      const item = migratedTemplate ?? {
        type: "command",
        command: command(target, sub, harness),
        timeout: harness === "codex" ? 15 : 5
      };
      out.push({
        ...targetMatcher ? { matcher: targetMatcher } : {},
        hooks: [item]
      });
    }
    if (out.length)
      (doc.hooks ??= {})[event] = out;
    else if (doc.hooks)
      delete doc.hooks[event];
  }
  return { moves, changed };
}
var contents = (path) => {
  try {
    return readFileSync2(path, "utf8");
  } catch (e) {
    if (e.code === "ENOENT")
      return null;
    throw e;
  }
};
function destination(p) {
  try {
    lstatSync2(p);
  } catch (e) {
    if (e.code === "ENOENT")
      return join2(realpathSync(dirname2(p)), basename(p));
    throw e;
  }
  return realpathSync(p);
}
function withLock(p, fn) {
  const lock = p + ".lock", token = JSON.stringify({ host: hostname(), pid: process.pid, id: randomUUID() });
  const acquire = () => writeFileSync(lock, token, { flag: "wx", mode: 384 });
  try {
    acquire();
  } catch (e) {
    if (e.code !== "EEXIST" || !lstatSync2(lock).isFile())
      throw e;
    const raw = contents(lock), old = JSON.parse(raw ?? "null");
    if (old?.host !== hostname() || !Number.isSafeInteger(old.pid) || old.pid <= 0 || !/^[\da-f-]{36}$/.test(old.id))
      throw e;
    try {
      process.kill(old.pid, 0);
      throw e;
    } catch (probe) {
      if (probe.code !== "ESRCH")
        throw e;
    }
    const reap = lock + ".reap-" + old.id;
    writeFileSync(reap, "", { flag: "wx", mode: 384 });
    try {
      if (contents(lock) === raw)
        unlinkSync(lock);
      acquire();
    } finally {
      unlinkSync(reap);
    }
  }
  try {
    return fn();
  } finally {
    if (contents(lock) === token)
      unlinkSync(lock);
  }
}
function editClaudeHooks(settings, target, remove = false, opts = {}) {
  mkdirSync2(dirname2(settings), { recursive: true, mode: 448 });
  const p = destination(settings);
  withLock(p, () => {
    const old = contents(p), doc = JSON.parse(old ?? "{}"), before = JSON.stringify(doc);
    edit(doc, "claude-code", target, remove, opts);
    if (JSON.stringify(doc) !== before)
      writeFileDurable(p, JSON.stringify(doc, null, 2) + "\n");
  });
}
function editScopedEventGroups(doc, harness, target, remove, specs) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || doc.hooks !== void 0 && (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks))) {
    throw new Error("Invalid hooks object.");
  }
  for (const spec of specs) {
    const groups = doc.hooks?.[spec.event] ?? [];
    if (!Array.isArray(groups))
      throw new Error("Invalid hook groups.");
    let kept = false;
    const out = [];
    for (const g of groups) {
      if (!g || typeof g !== "object" || Array.isArray(g) || g.hooks !== void 0 && !Array.isArray(g.hooks)) {
        throw new Error("Invalid hook group.");
      }
      if (!g.hooks?.length) {
        out.push(g);
        continue;
      }
      const gm = typeof g.matcher === "string" ? g.matcher : "";
      const hasMatcherKey = Object.hasOwn(g, "matcher") && g.matcher !== void 0 && g.matcher !== null && g.matcher !== "";
      const exactMatcher = spec.targetMatcher === null ? !hasMatcherKey : gm === spec.targetMatcher;
      const knownMatcher = spec.targetMatcher === null ? !hasMatcherKey || spec.knownMatchers.has(gm) : spec.knownMatchers.has(gm);
      const items = [];
      for (const h of g.hooks) {
        if (knownMatcher && owned(h, spec.sub, harness, target)) {
          if (remove)
            continue;
          if (exactMatcher && !kept) {
            kept = true;
            if (spec.strictKeys) {
              items.push({ type: "command", command: command(target, spec.sub, harness), timeout: spec.timeout });
            } else {
              const next = { ...h, type: "command", command: command(target, spec.sub, harness), timeout: spec.timeout };
              delete next._gskills;
              items.push(next);
            }
            continue;
          }
          continue;
        }
        items.push(h);
      }
      if (items.length)
        out.push({ ...g, hooks: items });
    }
    if (!remove && !kept) {
      const nextItem = {
        type: "command",
        command: command(target, spec.sub, harness),
        timeout: spec.timeout
      };
      const nextGroup = spec.targetMatcher !== null ? { matcher: spec.targetMatcher, hooks: [nextItem] } : { hooks: [nextItem] };
      out.push(nextGroup);
    }
    if (out.length)
      (doc.hooks ??= {})[spec.event] = out;
    else if (doc.hooks)
      delete doc.hooks[spec.event];
  }
  if (doc.hooks && Object.keys(doc.hooks).length === 0)
    delete doc.hooks;
}
var geminiSpecs = (opts) => {
  const afterMatcher = opts?.afterToolMatcher ?? "read_file";
  const knownAfter = /* @__PURE__ */ new Set([...GEMINI_AFTER_TOOL_MATCHERS, afterMatcher]);
  return [
    { event: "BeforeAgent", sub: "before-agent", targetMatcher: null, knownMatchers: /* @__PURE__ */ new Set([""]), timeout: 1e4 },
    { event: "SessionStart", sub: "session-start", targetMatcher: null, knownMatchers: /* @__PURE__ */ new Set([""]), timeout: 1e4 },
    { event: "AfterTool", sub: "after-tool", targetMatcher: afterMatcher, knownMatchers: knownAfter, timeout: 5e3 }
  ];
};
function editGeminiHooks(settings, target, remove = false, opts = {}) {
  mkdirSync2(dirname2(settings), { recursive: true, mode: 448 });
  const p = destination(settings);
  return withLock(p, () => {
    const old = contents(p);
    const doc = JSON.parse(old ?? "{}");
    const before = JSON.stringify(doc);
    editScopedEventGroups(doc, "gemini", target, remove, geminiSpecs(opts));
    const after = JSON.stringify(doc);
    const changed = after !== before;
    if (changed)
      writeFileDurable(p, JSON.stringify(doc, null, 2) + "\n");
    const hooksDisabled = doc.hooksConfig?.enabled === false;
    return {
      changed,
      hooksDisabled,
      ...hooksDisabled && !remove ? {
        warning: {
          code: "GEMINI_HOOKS_DISABLED",
          settingsFile: settings,
          fix: "Enable hooks in " + settings + ' by setting "hooksConfig": { "enabled": true }.'
        }
      } : {}
    };
  });
}
function inspectGeminiHooks(file, target, opts = {}) {
  if (!existsSync2(file)) {
    return { exists: false, valid: true, wired: false, hooksDisabled: false, missingEvents: ["BeforeAgent", "SessionStart", "AfterTool"] };
  }
  try {
    const doc = JSON.parse(readFileSync2(file, "utf8"));
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      return { exists: true, valid: false, wired: false, hooksDisabled: false, missingEvents: ["BeforeAgent", "SessionStart", "AfterTool"], error: "Invalid settings JSON root." };
    }
    const hooksDisabled = doc.hooksConfig?.enabled === false;
    const missingEvents = [];
    for (const spec of geminiSpecs(opts)) {
      const ok = Boolean(doc.hooks?.[spec.event]?.some((g) => {
        const gm = typeof g.matcher === "string" ? g.matcher : "";
        const matcherOk = spec.targetMatcher === null ? gm === "" : spec.knownMatchers.has(gm);
        return matcherOk && g.hooks?.some((h) => owned(h, spec.sub, "gemini", target) && ownedBunPresent(h));
      }));
      if (!ok)
        missingEvents.push(spec.event);
    }
    return { exists: true, valid: true, wired: missingEvents.length === 0, hooksDisabled, missingEvents };
  } catch (e) {
    return { exists: true, valid: false, wired: false, hooksDisabled: false, missingEvents: ["BeforeAgent", "SessionStart", "AfterTool"], error: String(e?.message ?? e) };
  }
}
function geminiHooksWired(file, target, opts = {}) {
  return inspectGeminiHooks(file, target, opts).wired;
}
var MUSE_SPECS = [
  { event: "UserPromptSubmit", sub: "user-prompt", targetMatcher: null, knownMatchers: /* @__PURE__ */ new Set([""]), timeout: 10, strictKeys: true },
  { event: "SessionStart", sub: "session-start", targetMatcher: null, knownMatchers: /* @__PURE__ */ new Set([""]), timeout: 10, strictKeys: true },
  { event: "PostToolUse", sub: "post-tool-use", targetMatcher: "Read|read_file", knownMatchers: MUSE_POST_MATCHERS, timeout: 10, strictKeys: true }
];
var ALLOWED_MUSE_HANDLER_KEYS = /* @__PURE__ */ new Set(["type", "command", "timeout"]);
function isStrictMuseHandler(item) {
  const keys = Object.keys(item);
  return keys.every((k) => ALLOWED_MUSE_HANDLER_KEYS.has(k)) && item.type === "command" && typeof item.command === "string" && typeof item.timeout === "number" && Number.isInteger(item.timeout) && item.timeout > 0;
}
function editMuseHooks(settings, target, remove = false) {
  mkdirSync2(dirname2(settings), { recursive: true, mode: 448 });
  const p = destination(settings);
  return withLock(p, () => {
    const old = contents(p);
    const doc = JSON.parse(old ?? "{}");
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      throw new Error("Invalid Muse settings JSON root.");
    }
    if (doc.schema_version !== void 0 && doc.schema_version !== 1) {
      throw Object.assign(new Error(`Unsupported Muse settings schema_version: ${String(doc.schema_version)} (expected 1).`), {
        code: "GSKILLS_MUSE_SETTINGS_UNSUPPORTED",
        settingsFile: settings,
        foundSchemaVersion: doc.schema_version
      });
    }
    const before = JSON.stringify(doc);
    if (!remove && doc.schema_version === void 0) {
      doc.schema_version = 1;
    }
    editScopedEventGroups(doc, "muse", target, remove, MUSE_SPECS);
    const after = JSON.stringify(doc);
    const changed = after !== before;
    if (changed)
      writeFileDurable(p, JSON.stringify(doc, null, 2) + "\n");
    return { changed };
  });
}
function inspectMuseHooks(file, target) {
  if (!existsSync2(file)) {
    return {
      exists: false,
      valid: true,
      schemaVersion: void 0,
      unsupportedSchema: false,
      wired: false,
      missingEvents: ["UserPromptSubmit", "SessionStart", "PostToolUse"]
    };
  }
  try {
    const doc = JSON.parse(readFileSync2(file, "utf8"));
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      return {
        exists: true,
        valid: false,
        schemaVersion: void 0,
        unsupportedSchema: false,
        wired: false,
        missingEvents: ["UserPromptSubmit", "SessionStart", "PostToolUse"],
        error: "Invalid Muse settings JSON root."
      };
    }
    const unsupportedSchema = doc.schema_version !== void 0 && doc.schema_version !== 1;
    if (unsupportedSchema) {
      return {
        exists: true,
        valid: false,
        schemaVersion: doc.schema_version,
        unsupportedSchema: true,
        wired: false,
        missingEvents: ["UserPromptSubmit", "SessionStart", "PostToolUse"],
        error: `Unsupported schema_version: ${String(doc.schema_version)}`
      };
    }
    const missingEvents = [];
    for (const spec of MUSE_SPECS) {
      const ok = Boolean(doc.hooks?.[spec.event]?.some((g) => {
        const hasMatcherKey = Object.hasOwn(g, "matcher");
        const matcherOk = spec.targetMatcher === null ? !hasMatcherKey : g.matcher === spec.targetMatcher;
        return matcherOk && g.hooks?.some((h) => owned(h, spec.sub, "muse", target) && isStrictMuseHandler(h) && ownedBunPresent(h));
      }));
      if (!ok)
        missingEvents.push(spec.event);
    }
    const wired = doc.schema_version === 1 && missingEvents.length === 0;
    return { exists: true, valid: true, schemaVersion: doc.schema_version, unsupportedSchema: false, wired, missingEvents };
  } catch (e) {
    return {
      exists: true,
      valid: false,
      schemaVersion: void 0,
      unsupportedSchema: false,
      wired: false,
      missingEvents: ["UserPromptSubmit", "SessionStart", "PostToolUse"],
      error: String(e?.message ?? e)
    };
  }
}
function museHooksWired(file, target) {
  return inspectMuseHooks(file, target).wired;
}
var CLAUDE_SKILL_ID_RE = /^[\w.-]+(?::[\w.-]+)?$/;
var CLAUDE_SESSION_ID_RE = /^[\x21-\x7e]{1,256}$/;
async function claudeSkillActivation(stream) {
  const f = (await readHookFields(stream, { strings: ["hook_event_name", "tool_name", "tool_input.skill", "session_id", "cwd", "agent_id", "subagent_id"] }, 512))?.strings;
  const id = f?.["tool_input.skill"];
  if (f?.hook_event_name !== "PostToolUse" || f.tool_name !== "Skill" || !id || !CLAUDE_SKILL_ID_RE.test(id)) {
    return null;
  }
  const session_id = f.session_id && CLAUDE_SESSION_ID_RE.test(f.session_id) ? f.session_id : void 0;
  const cwd = f.cwd ? f.cwd : void 0;
  const rawAgent = f.agent_id || f.subagent_id;
  const agent_id = rawAgent && CLAUDE_SESSION_ID_RE.test(rawAgent) ? rawAgent : void 0;
  return { id, ...session_id ? { session_id } : {}, ...cwd ? { cwd } : {}, ...agent_id ? { agent_id } : {} };
}
async function recordClaudeActivation(home, stream, now = /* @__PURE__ */ new Date()) {
  const ev = await claudeSkillActivation(stream);
  return Boolean(ev && await noteActivated(home, ev.id, "claude-code", now));
}
function shiftTables(text, prefixes, { moves, changed }) {
  if (!text || !changed.size && ![...moves].some(([k, v]) => k !== v))
    return text;
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const seen = /* @__PURE__ */ new Set();
  let table = [], drop = false, untrust = false;
  for (const st of tokenize(text)) {
    if (st.type === "header") {
      table = st.path;
      drop = false;
      untrust = false;
      if (table[0] !== "hooks" || table[1] !== "state")
        continue;
      if (table.length === 2 && !st.array)
        continue;
      if (st.array || table.length !== 3)
        throw new Error("Unsupported hook state table spelling.");
      const parts = /^(.*):([a-z_]+:\d+:\d+)$/.exec(table[2]);
      if (!parts || !prefixes.has(parts[1]))
        continue;
      const dest = moves.has(parts[2]) ? moves.get(parts[2]) : parts[2];
      if ((dest === null || changed.has(dest)) && lines[st.start - 1]?.trimEnd() === "# gskills: trusts its own hook below; gskills rewrites or removes this table")
        lines[st.start - 1] = "";
      if (dest === null) {
        drop = true;
        lines[st.start] = "";
        if (lines[st.start - 1] === "" && lines[st.start - 2]?.trim() === "")
          lines[st.start - 2] = "";
        continue;
      }
      const newKey = parts[1] + ":" + dest;
      if (seen.has(newKey))
        throw new Error("Conflicting hook state entries.");
      seen.add(newKey);
      untrust = changed.has(dest);
      if (dest !== parts[2]) {
        const line = lines[st.start], next = line.replace(/:([a-z_]+:\d+:\d+)(["']\s*\])/, (_m, _k, tail) => ":" + dest + tail);
        if (line === next)
          throw new Error("Cannot safely move an escaped hook position.");
        lines[st.start] = next;
      }
    } else {
      const full = [...table, ...st.key];
      if (full[0] === "hooks" && (full.length === 1 || full[1] === "state" && table.length !== 3))
        throw new Error("Unsupported inline hook state.");
      if (drop || untrust && st.key[0] === "trusted_hash")
        for (let i = st.start; i <= st.end; i++)
          lines[i] = "";
    }
  }
  return lines.join("");
}
function publish(p, text) {
  if (text === null) {
    if (existsSync2(p))
      unlinkSync(p);
  } else
    writeFileDurable(p, text, existsSync2(p) ? statSync2(p).mode & 511 : 384);
}
function editCodexHooks(hooks, config, target, remove = false) {
  mkdirSync2(dirname2(config), { recursive: true, mode: 448 });
  mkdirSync2(dirname2(hooks), { recursive: true, mode: 448 });
  const p = destination(hooks), c = destination(config), journal = c + ".gskills-hook-journal";
  if (p === c)
    throw new Error("The Codex hook and config files must differ.");
  withLock(p, () => {
    function recover() {
      const raw = contents(journal);
      if (raw === null)
        return;
      const j = JSON.parse(raw);
      const valid = (pair) => Array.isArray(pair) && pair.length === 2 && pair.every((x) => typeof x === "string" || x === null);
      if (j.hooks !== p || j.config !== c || !valid(j.old) || !valid(j.next))
        throw new Error("Unrecognized hook transaction journal.");
      const files = [p, c];
      const disk = files.map(contents);
      if (disk.some((t, i) => t !== j.old[i] && t !== j.next[i]))
        throw new Error("Hook files changed during recovery; leaving both untouched.");
      for (const [i, file] of files.entries())
        if (disk[i] !== j.old[i])
          publish(file, j.old[i]);
      unlinkSync(journal);
    }
    recover();
    const old = [contents(p), contents(c)], doc = JSON.parse(old[0] ?? "{}");
    validateCodexHooks(doc);
    const before = JSON.stringify(doc), moves = edit(doc, "codex", target, remove);
    validateCodexHooks(doc);
    if (before === JSON.stringify(doc))
      return;
    const toml = shiftTables(old[1] ?? "", /* @__PURE__ */ new Set([resolve2(hooks), codexTrustPrefix(hooks, { CODEX_HOME: "set" })]), moves);
    const next = [JSON.stringify(doc, null, 2) + "\n", toml === (old[1] ?? "") ? old[1] : toml];
    writeFileDurable(journal, JSON.stringify({ hooks: p, config: c, old, next }));
    try {
      publish(p, next[0]);
      if (next[1] !== old[1])
        publish(c, next[1]);
      unlinkSync(journal);
    } catch (e) {
      recover();
      throw e;
    }
  });
}
var HERMES_POST_TOOL_FIELDS = {
  strings: ["hook_event_name", "session_id", "tool_name", "tool_input.name", "tool_input.path", "tool_input.file_path", "extra.status", "extra.result", "extra.sender_id"]
};
function hermesHookCommand(target, sub) {
  return command(target, sub, "hermes");
}
function isHermesSkillViewError(status, result) {
  if (status && /^(?:error|failed|denied|blocked)$/i.test(status.trim()))
    return true;
  if (!result)
    return false;
  const trimmed = result.trim();
  if (/^(?:error:|skill not found)/i.test(trimmed))
    return true;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed.success === false || parsed.ok === false || parsed.found === false)
        return true;
      if (typeof parsed.error === "string" && parsed.error.trim().length > 0)
        return true;
    } catch {
      if (/"success"\s*:\s*false|"error"\s*:\s*"/.test(trimmed))
        return true;
    }
  }
  return false;
}
function extractHermesReadFileSkill(filePath, skillRoots, homeDir) {
  if (!filePath || !skillRoots?.length)
    return null;
  let trimmed = filePath.trim();
  if (!trimmed)
    return null;
  if (trimmed === "~")
    trimmed = homeDir;
  else if (trimmed.startsWith("~/") || trimmed.startsWith("~\\"))
    trimmed = join2(homeDir, trimmed.slice(2));
  const absPath = resolve2(trimmed);
  for (const rawRoot of skillRoots) {
    if (!rawRoot)
      continue;
    const absRoot = resolve2(rawRoot);
    const rel = relative(absRoot, absPath);
    if (!rel || rel.startsWith("..") || isAbsolute2(rel))
      continue;
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)[/\\]SKILL\.md$/.exec(rel);
    if (m)
      return m[1];
  }
  return null;
}
async function recordHermesActivation(stateRoot, eventOrStream, opts = {}) {
  let ev;
  if (eventOrStream && typeof eventOrStream === "object" && Symbol.asyncIterator in eventOrStream) {
    const f = (await readHookFields(eventOrStream, HERMES_POST_TOOL_FIELDS, HOOK_FIELD_CAP))?.strings;
    if (!f)
      return false;
    ev = {
      hookEventName: f.hook_event_name,
      sessionId: f.session_id,
      toolName: f.tool_name,
      skillName: f["tool_input.name"],
      filePath: f["tool_input.path"] || f["tool_input.file_path"],
      status: f["extra.status"],
      result: f["extra.result"],
      senderId: f["extra.sender_id"]
    };
  } else {
    ev = eventOrStream ?? {};
  }
  if (ev.sessionId === "test-session")
    return false;
  let rawName = "";
  if (ev.toolName === "skill_view") {
    rawName = (ev.skillName ?? "").trim();
  } else if (ev.toolName === "read_file") {
    rawName = extractHermesReadFileSkill(ev.filePath, opts.skillRoots, opts.homeDir ?? homedir2()) ?? "";
  } else {
    return false;
  }
  if (!rawName || !/^[\w.-]+(?::[\w.-]+)?$/.test(rawName))
    return false;
  if (isHermesSkillViewError(ev.status, ev.result))
    return false;
  if (opts.installedSet && !opts.installedSet.has(rawName))
    return false;
  if (opts.shadowSet?.has(rawName))
    return false;
  if (opts.disabledSet?.has(rawName))
    return false;
  const now = opts.now ?? /* @__PURE__ */ new Date();
  const activated = await noteActivated(stateRoot, rawName, "hermes", now);
  const sid = typeof ev.sessionId === "string" && ev.sessionId.trim() ? ev.sessionId.trim() : null;
  const effectiveActorId = (typeof opts.actorId === "string" && opts.actorId.trim() ? opts.actorId.trim() : void 0) ?? (typeof ev.actorId === "string" && ev.actorId.trim() ? ev.actorId.trim() : void 0) ?? (typeof ev.senderId === "string" && ev.senderId.trim() ? ev.senderId.trim() : void 0);
  if (sid) {
    try {
      const appSettings = readResolverSettings(opts.configFile ?? join2(stateRoot, "config.json"), opts.env ?? process.env);
      if (appSettings.applicability.mode === "on" && appSettings.applicability.invalid === null) {
        await confirmSessionTaskRead(stateRoot, sessionKey("on", "hermes", sid), rawName, {
          ...effectiveActorId ? { actorId: effectiveActorId } : {},
          ...opts.audience ? { audience: opts.audience } : {},
          now: now.getTime()
        });
      }
    } catch {
    }
  }
  return activated;
}
function isFailedToolRead(ev) {
  if (ev.isError === true)
    return true;
  if (ev.toolResponseError !== void 0 && ev.toolResponseError !== null && ev.toolResponseError !== false && ev.toolResponseError !== "") {
    return true;
  }
  return isHermesSkillViewError(ev.toolStatus, ev.toolResult);
}
function resolvePathToCatalogSkillId(filePath, catalogPaths, opts = {}) {
  if (!filePath || !catalogPaths.size)
    return null;
  let trimmed = filePath.trim();
  if (!trimmed)
    return null;
  const userHome = opts.homeDir ?? homedir2();
  if (trimmed === "~")
    trimmed = userHome;
  else if (trimmed.startsWith("~/") || trimmed.startsWith("~\\"))
    trimmed = join2(userHome, trimmed.slice(2));
  let absPath;
  if (isAbsolute2(trimmed)) {
    absPath = resolve2(trimmed);
  } else if (opts.cwd && opts.cwd.trim()) {
    absPath = resolve2(opts.cwd.trim(), trimmed);
  } else {
    return null;
  }
  let realTarget;
  try {
    realTarget = realpathSync(absPath);
    if (!statSync2(realTarget).isFile())
      return null;
  } catch {
    return null;
  }
  for (const [id, skillPath] of catalogPaths) {
    if (!skillPath)
      continue;
    try {
      if (realpathSync(skillPath) === realTarget)
        return id;
    } catch {
    }
  }
  return null;
}
async function recordPathSkillActivation(stateRoot, harness, catalogs, event, opts = {}) {
  if (!observable(harness))
    return { activated: false, id: null };
  if (isFailedToolRead(event))
    return { activated: false, id: null };
  if (!event.filePath)
    return { activated: false, id: null };
  let matchedId = null;
  let matchedCanon = null;
  let matchedCatalog = null;
  let matchedMeta = null;
  for (const catalog of catalogs) {
    const cat = catalogSkills(stateRoot, catalog);
    if (!cat)
      continue;
    matchedId = resolvePathToCatalogSkillId(event.filePath, cat.paths, { cwd: opts.cwd ?? event.cwd, homeDir: opts.homeDir });
    if (matchedId) {
      matchedCatalog = catalog;
      matchedMeta = cat.metas.get(matchedId) ?? null;
      matchedCanon = cat.canonicalIds.get(matchedId) ?? canonicalPluginSkillId({ id: matchedId, name: "" });
      break;
    }
  }
  if (!matchedId)
    return { activated: false, id: null };
  if (opts.authorizedIds && !opts.authorizedIds.has(matchedId))
    return { activated: false, id: null };
  const rc = matchedCatalog ? readReceipt(stateRoot, matchedCatalog) : null;
  const catView = rc && matchedCatalog ? { name: matchedCatalog, receipt: rc } : null;
  const disambigCanon = matchedMeta ? isMarketplaceDisambiguatedRecord(matchedMeta, catView) ? matchedCanon : null : null;
  const emptyCanon = /* @__PURE__ */ new Map();
  const normHidden = opts.hiddenIds?.size ? expandStockSkillIds(opts.hiddenIds) : void 0;
  if (isHostShadowedId(matchedId, normHidden, emptyCanon) || disambigCanon !== null && isHostShadowedId(disambigCanon, normHidden, emptyCanon)) {
    return { activated: false, id: null };
  }
  const normHostShadowed = opts.hostShadowedIds?.size ? expandStockSkillIds(opts.hostShadowedIds) : void 0;
  if (normHostShadowed?.size) {
    const shadowed = !rc && matchedCatalog && isUnreceiptedProjectCatalog(matchedCatalog) ? false : matchedMeta ? isTrustedHostShadowedSkill(matchedMeta, catView, normHostShadowed, [disambigCanon]) : isHostShadowedId(matchedId, normHostShadowed, emptyCanon) || disambigCanon !== null && isHostShadowedId(disambigCanon, normHostShadowed, emptyCanon);
    if (shadowed)
      return { activated: false, id: null };
  }
  const now = opts.now ?? /* @__PURE__ */ new Date();
  const sessionId = typeof event.sessionId === "string" && event.sessionId.trim() ? event.sessionId.trim() : null;
  const dedupeKey = sessionId ? `${now.toISOString().slice(0, 10)}\0${sessionId}\0${matchedId}` : null;
  if (dedupeKey && opts.sessionSeen?.has(dedupeKey))
    return { activated: false, id: matchedId };
  const activated = await noteActivated(stateRoot, matchedId, harness, now);
  if (activated === true && dedupeKey && opts.sessionSeen) {
    if (opts.sessionSeen.size >= 4096) {
      const oldest = opts.sessionSeen.values().next().value;
      if (oldest !== void 0)
        opts.sessionSeen.delete(oldest);
    }
    opts.sessionSeen.add(dedupeKey);
  }
  const appSettings = readResolverSettings(opts.configFile ?? join2(stateRoot, "config.json"), opts.env ?? process.env);
  const appOn = appSettings.applicability.mode === "on" && appSettings.applicability.invalid === null;
  let mandatoryCheck = false;
  if (appOn && matchedCatalog) {
    const checkInfo = lookupTrustedMandatoryCheck(stateRoot, matchedCatalog, matchedId);
    if (checkInfo.mandatory) {
      mandatoryCheck = true;
      await recordMandatoryCheckTelemetry(stateRoot, harness, {
        event: "mandatory_check_read",
        skill_id: matchedId,
        ...checkInfo.gate_ids.length ? { gate_ids: checkInfo.gate_ids } : {},
        ...sessionId ? { session_id: sessionId } : {}
      }, now);
    }
  }
  if (appOn && sessionId) {
    try {
      const sKey = sessionKey("on", harness, sessionId);
      await confirmSessionTaskRead(stateRoot, sKey, matchedId, {
        ...matchedCatalog ? { catalog: matchedCatalog } : {},
        ...mandatoryCheck ? { mandatoryCheck: true } : {},
        ...event.actorId ? { actorId: event.actorId } : {},
        ...opts.audience ? { audience: opts.audience } : {},
        now: now.getTime()
      });
    } catch {
    }
  }
  return { activated, id: matchedId };
}
async function recordMandatoryCheckSkillActivation(stateRoot, harness, catalogs, skillId, opts = {}) {
  let matchedMandatory = false;
  let matchedCatalog;
  for (const cat of catalogs) {
    const info = lookupTrustedMandatoryCheck(stateRoot, cat, skillId);
    if (info.mandatory) {
      matchedMandatory = true;
      matchedCatalog = cat;
      await recordMandatoryCheckTelemetry(stateRoot, harness, {
        event: "mandatory_check_read",
        skill_id: skillId,
        ...info.gate_ids.length ? { gate_ids: info.gate_ids } : {},
        ...opts.sessionId ? { session_id: opts.sessionId } : {}
      }, opts.now);
      break;
    }
  }
  const sid = typeof opts.sessionId === "string" && opts.sessionId.trim() ? opts.sessionId.trim() : null;
  if (sid) {
    try {
      const appSettings = readResolverSettings(opts.configFile ?? join2(stateRoot, "config.json"), opts.env ?? process.env);
      if (appSettings.applicability.mode === "on" && appSettings.applicability.invalid === null) {
        await confirmSessionTaskRead(stateRoot, sessionKey("on", harness, sid), skillId, {
          ...matchedCatalog ? { catalog: matchedCatalog } : {},
          ...matchedMandatory ? { mandatoryCheck: true } : {},
          ...opts.actorId ? { actorId: opts.actorId } : {},
          ...opts.audience ? { audience: opts.audience } : {},
          ...opts.allowEstablish ? { allowEstablish: true } : {},
          now: (opts.now ?? /* @__PURE__ */ new Date()).getTime()
        });
      }
    } catch {
    }
  }
  return matchedMandatory;
}

export {
  HERMES_CONFIG_MAX_BYTES,
  GBRAIN_TURN_RULE_BEGIN,
  GBRAIN_TURN_RULE_END,
  HermesYamlError,
  resolveHermesPath,
  checkHermesManagedConfig,
  isGskillsHermesHookCommand,
  inspectHermesConfig,
  inspectHermesConfigText,
  spliceHermesConfigText,
  editHermesConfigFile,
  hooksWired,
  editClaudeHooks,
  editGeminiHooks,
  inspectGeminiHooks,
  geminiHooksWired,
  editMuseHooks,
  inspectMuseHooks,
  museHooksWired,
  claudeSkillActivation,
  recordClaudeActivation,
  editCodexHooks,
  HERMES_POST_TOOL_FIELDS,
  hermesHookCommand,
  recordHermesActivation,
  resolvePathToCatalogSkillId,
  recordPathSkillActivation,
  recordMandatoryCheckSkillActivation
};
