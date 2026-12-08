import {
  yaml
} from "./chunk-B4ZKPO7F.js";
import {
  gbrainStateRoot,
  gskillsStateRoot
} from "./chunk-3P36CTXW.js";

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
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
function codexTrustPrefix(p, env = process.env) {
  return env.CODEX_HOME ? join(realpathSync(dirname(p)), basename(p)) : resolve(p);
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
  if (words.length - i === 4 && /(?:^|[\\/])hooks[\\/]gskills-hook\.mjs$/.test(words[i] ?? "") && words[i + 1] === sub && words[i + 2] === "--harness" && words[i + 3] === harness)
    return words[i];
}

// dist/util/hermes-allowlist.js
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync as realpathSync2, statSync } from "node:fs";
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
      const real = realpathSync2(hermesBin);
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
    const dispatcher = harness === "hermes" ? dispatcherScript(words, "pre-llm-call", "hermes") ?? dispatcherScript(words, "user-prompt", "hermes") : dispatcherScript(words, event === "user-prompt" ? "user-prompt" : "session-start", harness);
    if (!dispatcher && !(harness === "codex" || harness === "hermes" ? isSkillResolverCommand(entry.command) : isSkillResolverEntry(entry)))
      return [];
    const vars = {};
    for (let i = /(?:^|[\\/])env$/.test(words[0] ?? "") ? 1 : 0; i < words.length; i++) {
      const match = /^([A-Z_][A-Z0-9_]*)=([\s\S]*)$/.exec(words[i]);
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

// dist/resolver/hook-input.js
var HOOK_FIELD_CAP = 8192;
var KEY_CAP_BYTES = 256;
var COMMA = 44;
var QUOTE = 34;
var BACKSLASH = 92;
var OPEN_OBJECT = 123;
var CLOSE_OBJECT = 125;
var OPEN_ARRAY = 91;
var CLOSE_ARRAY = 93;
function skipScan(t, i, s) {
  const open = s.open, n = t.length, count = s.count;
  let inStr = s.inStr, esc = s.esc, nb = -1;
  if (count && count.any === null) {
    while (i < n && isSpace(t[i]))
      i++;
    if (i === n)
      return -1;
    count.any = t[i] !== CLOSE_ARRAY;
  }
  while (i < n) {
    if (esc) {
      esc = false;
      i++;
      continue;
    }
    if (inStr) {
      if (nb < i) {
        nb = t.indexOf(BACKSLASH, i);
        if (nb < 0)
          nb = n;
      }
      const q = t.indexOf(QUOTE, i);
      i = Math.min(q < 0 ? n : q, nb);
      if (i === n)
        break;
      if (t[i++] === BACKSLASH)
        esc = true;
      else
        inStr = false;
      continue;
    }
    let c = 0;
    for (; i < n; i++) {
      c = t[i];
      if (c === QUOTE || c === OPEN_OBJECT || c === CLOSE_OBJECT || c === OPEN_ARRAY || c === CLOSE_ARRAY || count && c === COMMA)
        break;
    }
    if (i === n)
      break;
    i++;
    if (c === COMMA) {
      if (open.length === 1)
        count.commas++;
    } else if (c === QUOTE)
      inStr = true;
    else if (c === OPEN_OBJECT || c === OPEN_ARRAY)
      open.push(c);
    else if (open.pop() !== (c === CLOSE_OBJECT ? OPEN_OBJECT : OPEN_ARRAY))
      return -2;
    else if (open.length === 0)
      return i;
  }
  s.inStr = inStr;
  s.esc = esc;
  return -1;
}
function stringStop(t, i) {
  for (; i < t.length; i++) {
    const c = t[i];
    if (c === QUOTE || c === BACKSLASH)
      return i;
  }
  return i;
}
var NUMBER_END = /* @__PURE__ */ new Set(["zero", "int", "frac", "exp"]);
var isSpace = (c) => c === 32 || c === 10 || c === 13 || c === 9;
var isDigit = (c) => c >= 48 && c <= 57;
function numberStep(n, c) {
  const digit = isDigit(c);
  const exp = c === 101 || c === 69;
  switch (n) {
    case "sign":
      return c === 48 ? "zero" : digit ? "int" : null;
    case "zero":
      return c === 46 ? "dot" : exp ? "e" : void 0;
    case "int":
      return digit ? "int" : c === 46 ? "dot" : exp ? "e" : void 0;
    case "dot":
      return digit ? "frac" : null;
    case "frac":
      return digit ? "frac" : exp ? "e" : void 0;
    case "e":
      return digit ? "exp" : c === 43 || c === 45 ? "esign" : null;
    case "esign":
      return digit ? "exp" : null;
    case "exp":
      return digit ? "exp" : void 0;
  }
}
function decodeKept(s) {
  let raw = Buffer.concat(s.raw).toString("utf8");
  if (s.over) {
    const m = /(\\+)(u[0-9a-fA-F]{0,3})?$/.exec(raw);
    if (m && m[1].length % 2 === 1)
      raw = raw.slice(0, m.index + m[1].length - 1);
  }
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return void 0;
  }
}
async function readHookFields(stream, spec, cap) {
  if (stream.isTTY)
    return null;
  const wanted = new Set(spec.strings);
  const counted = new Set(spec.counts ?? []);
  const flagged = new Set(spec.flags ?? []);
  const paths = [...wanted, ...counted, ...flagged];
  const leaves = new Set(paths);
  const prefixes = new Set(paths.flatMap((p) => p.split(".").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("."))));
  const out = {};
  const counts = {};
  const flags = {};
  const stack = [];
  let mode = "value";
  let keyPath = null;
  let str = null;
  let skip = null;
  let literal = "";
  let num = null;
  const endValue = () => {
    mode = stack.length ? "after" : "done";
  };
  const endString = (s) => {
    str = null;
    const value = s.keep ? decodeKept(s) : "";
    if (value === void 0)
      return false;
    if (s.key) {
      const parent = stack.at(-1);
      const p = parent ? `${parent}.${value}` : value;
      keyPath = s.keep && !s.over && (leaves.has(p) || prefixes.has(p)) ? p : null;
      mode = "colon";
      return true;
    }
    if (s.keep)
      out[s.path] = value.slice(0, cap);
    endValue();
    return true;
  };
  const feed = (t) => {
    const gather = (s, from, to) => {
      if (!s.keep || to <= from)
        return;
      const n = Math.min(to - from, s.room);
      if (n > 0) {
        s.raw.push(Buffer.from(t.subarray(from, from + n)));
        s.room -= n;
      }
      if (n < to - from)
        s.over = true;
    };
    let i = 0;
    while (i < t.length) {
      if (skip) {
        const end = skipScan(t, i, skip);
        if (end === -1)
          return true;
        if (end === -2)
          return false;
        if (skip.count)
          counts[skip.count.path] = skip.count.any ? skip.count.commas + 1 : 0;
        skip = null;
        i = end;
        endValue();
        continue;
      }
      if (str) {
        if (str.esc) {
          str.esc = false;
          gather(str, i, i + 1);
          i++;
          continue;
        }
        const stop = stringStop(t, i);
        gather(str, i, stop);
        if (stop >= t.length)
          return true;
        i = stop + 1;
        if (t[stop] === BACKSLASH) {
          gather(str, stop, i);
          str.esc = true;
          continue;
        }
        if (!endString(str))
          return false;
        continue;
      }
      const c = t[i];
      if (literal) {
        if (c !== literal.charCodeAt(0))
          return false;
        literal = literal.slice(1);
        i++;
        if (!literal)
          endValue();
        continue;
      }
      if (num !== null) {
        const step = numberStep(num, c);
        if (step === null)
          return false;
        if (step !== void 0) {
          num = step;
          i++;
          continue;
        }
        if (!NUMBER_END.has(num))
          return false;
        num = null;
        endValue();
        continue;
      }
      i++;
      if (isSpace(c))
        continue;
      if (mode === "done")
        return false;
      if (mode === "colon") {
        if (c !== 58)
          return false;
        mode = "value";
        continue;
      }
      if (mode === "after") {
        if (c === 44) {
          mode = "key";
          continue;
        }
        if (c !== CLOSE_OBJECT)
          return false;
        stack.pop();
        endValue();
        continue;
      }
      if (mode === "key" || mode === "key-or-end") {
        if (c === CLOSE_OBJECT && mode === "key-or-end") {
          stack.pop();
          endValue();
          continue;
        }
        if (c !== QUOTE)
          return false;
        str = { key: true, path: null, keep: true, raw: [], room: KEY_CAP_BYTES, over: false, esc: false };
        continue;
      }
      const root = stack.length === 0;
      if (root && c !== OPEN_OBJECT)
        return false;
      const path = root ? "" : keyPath;
      if (c === OPEN_OBJECT && path !== null) {
        stack.push(path);
        mode = "key-or-end";
      } else if (c === OPEN_ARRAY && path !== null && counted.has(path))
        skip = { open: [c], inStr: false, esc: false, count: { path, commas: 0, any: null } };
      else if (c === OPEN_OBJECT || c === OPEN_ARRAY)
        skip = { open: [c], inStr: false, esc: false };
      else if (c === QUOTE) {
        const keep = path !== null && wanted.has(path);
        str = { key: false, path, keep, raw: [], room: keep ? cap * 6 + 12 : 0, over: false, esc: false };
      } else if (c === 116) {
        literal = "rue";
        if (path !== null && flagged.has(path))
          flags[path] = true;
      } else if (c === 102) {
        literal = "alse";
        if (path !== null && flagged.has(path))
          flags[path] = false;
      } else if (c === 110)
        literal = "ull";
      else if (c === 45)
        num = "sign";
      else if (isDigit(c))
        num = c === 48 ? "zero" : "int";
      else
        return false;
    }
    return true;
  };
  let bad = false;
  try {
    for await (const chunk of stream) {
      if (!bad)
        bad = !feed(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
  } catch {
    return null;
  }
  return bad || mode !== "done" || str || skip || literal || num !== null ? null : { strings: out, counts, flags };
}

export {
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
  HOOK_FIELD_CAP,
  readHookFields
};
