import {
  SKILL_RESOLVER_LANE,
  SKILL_RESOLVER_LANE_TOKEN,
  SKILL_RESOLVER_MARKER,
  codexTrustPrefix,
  dispatcherScript,
  isSkillResolverCommand,
  isSkillResolverEntry,
  readHookFields,
  scanRouterCarriers,
  shellWords,
  tokenize,
  validateCodexHooks
} from "./chunk-DUN2UYIW.js";
import "./chunk-3P36CTXW.js";
import {
  noteActivated
} from "./chunk-YDSNDEOZ.js";
import {
  writeFileDurable
} from "./chunk-DJ35NZBS.js";

// dist/hooks.js
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
var events = { UserPromptSubmit: "user-prompt", SessionStart: "session-start", PostToolUse: "post-tool-use" };
var matcher = (event) => event === "PostToolUse" ? "Skill" : "";
var quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
function command(target, sub, harness) {
  return "env " + [
    "GSKILLS_HOME=" + target.home,
    ...target.stateRoot ? ["GSKILLS_STATE_ROOT=" + target.stateRoot] : [],
    target.bun,
    "--no-env-file",
    "--config=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
    join(target.app, "hooks", "gskills-hook.mjs"),
    sub,
    "--harness",
    harness
  ].map(quote).join(" ");
}
function owned(item, sub, harness, target) {
  if (item?.type !== "command" || typeof item.command !== "string")
    return false;
  const words = shellWords(item.command);
  if (!words)
    return false;
  return dispatcherScript(words, sub, harness) === join(target.app, "hooks", "gskills-hook.mjs");
}
function hooksWired(file, harness, target) {
  try {
    const doc = JSON.parse(readFileSync(file, "utf8"));
    if (harness === "codex")
      validateCodexHooks(doc);
    return Object.entries(events).every(([event, sub]) => harness === "codex" && event === "PostToolUse" || doc.hooks?.[event]?.some((g) => (g.matcher ?? "") === matcher(event) && g.hooks?.some((h) => {
      if (!owned(h, sub, harness, target))
        return false;
      const words = shellWords(h.command);
      const flag = words.indexOf("--no-env-file");
      return flag > 0 && existsSync(words[flag - 1]);
    })));
  } catch {
    return false;
  }
}
function edit(doc, harness, target, remove) {
  const changed = /* @__PURE__ */ new Set();
  const moves = /* @__PURE__ */ new Map();
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || doc.hooks !== void 0 && (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks)))
    throw new Error("Invalid hooks object.");
  for (const [event, sub] of Object.entries(events)) {
    if (harness === "codex" && event === "PostToolUse")
      continue;
    const state = event.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
    const groups = doc.hooks?.[event] ?? [];
    if (!Array.isArray(groups))
      throw new Error("Invalid hook groups.");
    let kept = false;
    const out = [];
    groups.forEach((g, gi) => {
      if (!g || typeof g !== "object" || Array.isArray(g) || g.hooks !== void 0 && !Array.isArray(g.hooks))
        throw new Error("Invalid hook group.");
      if (!g.hooks?.length) {
        out.push(g);
        return;
      }
      const items = [];
      g.hooks.forEach((h, hi) => {
        const key = state + ":" + gi + ":" + hi;
        if ((g.matcher ?? "") === matcher(event) && owned(h, sub, harness, target)) {
          if (remove || kept) {
            moves.set(key, null);
            return;
          }
          kept = true;
          const next = { ...h, command: command(target, sub, harness) };
          delete next._gskills;
          if (next.command !== h.command)
            changed.add(state + ":" + out.length + ":" + items.length);
          items.push(next);
        } else
          items.push(h);
        moves.set(key, state + ":" + out.length + ":" + (items.length - 1));
      });
      if (items.length)
        out.push({ ...g, hooks: items });
    });
    if (!remove && !kept) {
      changed.add(state + ":" + out.length + ":0");
      out.push({
        ...matcher(event) ? { matcher: matcher(event) } : {},
        hooks: [{ type: "command", command: command(target, sub, harness), timeout: harness === "codex" ? 15 : 5 }]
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
    return readFileSync(path, "utf8");
  } catch (e) {
    if (e.code === "ENOENT")
      return null;
    throw e;
  }
};
function destination(p) {
  try {
    lstatSync(p);
  } catch (e) {
    if (e.code === "ENOENT")
      return join(realpathSync(dirname(p)), basename(p));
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
    if (e.code !== "EEXIST" || !lstatSync(lock).isFile())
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
function editClaudeHooks(settings, target, remove = false) {
  mkdirSync(dirname(settings), { recursive: true, mode: 448 });
  const p = destination(settings);
  withLock(p, () => {
    const old = contents(p), doc = JSON.parse(old ?? "{}"), before = JSON.stringify(doc);
    edit(doc, "claude-code", target, remove);
    if (JSON.stringify(doc) !== before)
      writeFileDurable(p, JSON.stringify(doc, null, 2) + "\n");
  });
}
async function recordClaudeActivation(home, stream, now = /* @__PURE__ */ new Date()) {
  const f = (await readHookFields(stream, { strings: ["hook_event_name", "tool_name", "tool_input.skill"] }, 256))?.strings;
  const id = f?.["tool_input.skill"];
  return f?.hook_event_name === "PostToolUse" && f.tool_name === "Skill" && !!id && /^[\w.-]+(?::[\w.-]+)?$/.test(id) && await noteActivated(home, id, "claude-code", now);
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
    if (existsSync(p))
      unlinkSync(p);
  } else
    writeFileDurable(p, text, existsSync(p) ? statSync(p).mode & 511 : 384);
}
function editCodexHooks(hooks, config, target, remove = false) {
  mkdirSync(dirname(config), { recursive: true, mode: 448 });
  mkdirSync(dirname(hooks), { recursive: true, mode: 448 });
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
    const toml = shiftTables(old[1] ?? "", /* @__PURE__ */ new Set([resolve(hooks), codexTrustPrefix(hooks, { CODEX_HOME: "set" })]), moves);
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
export {
  SKILL_RESOLVER_LANE,
  SKILL_RESOLVER_LANE_TOKEN,
  SKILL_RESOLVER_MARKER,
  codexTrustPrefix,
  dispatcherScript,
  editClaudeHooks,
  editCodexHooks,
  hooksWired,
  isSkillResolverCommand,
  isSkillResolverEntry,
  readHookFields,
  recordClaudeActivation,
  scanRouterCarriers,
  validateCodexHooks
};
