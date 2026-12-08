import {
  REF_FILE_CAP_BYTES,
  SKILL_FILE_CAP_BYTES,
  boundBody,
  cleanText,
  parseReferenceDoc,
  parseSkillDoc,
  parseSkillJobs,
  restricted
} from "./chunk-V26TDM2D.js";
import {
  listingKey,
  skippedEntry
} from "./chunk-MLSJIZ3Z.js";
import {
  ResolverError
} from "./chunk-KHFIKT6P.js";
import {
  readBounded,
  readHeadRegular
} from "./chunk-DJ35NZBS.js";

// dist/resolver/sources.js
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

// dist/resolver/routing.js
var SKILLS_BLOCK_BEGIN = "<!-- gbrain:skills:begin -->";
var SKILLS_BLOCK_END = "<!-- gbrain:skills:end -->";
function parseRoutingTable(content) {
  const rows = [];
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  let inBlock = false;
  for (const [i, line] of lines.entries()) {
    if (line.trim() === SKILLS_BLOCK_BEGIN && lines.slice(i + 1).some((l) => l.trim() === SKILLS_BLOCK_END)) {
      inBlock = true;
      continue;
    }
    if (line.trim() === SKILLS_BLOCK_END) {
      inBlock = false;
      continue;
    }
    if (inBlock)
      continue;
    if (line.startsWith("|") && !line.includes("---")) {
      const cols = line.split("|").map((c) => c.trim()).filter(Boolean);
      if (cols.length < 2)
        continue;
      const [trigger, target] = cols;
      if (trigger.toLowerCase() === "trigger" || trigger.toLowerCase() === "skill")
        continue;
      if (target.startsWith("GStack:") || target.startsWith("Check ") || target.startsWith("Read "))
        continue;
      const m = target.match(/`skills\/([^`]+)\/SKILL\.md`/);
      if (m)
        rows.push({ trigger, skill: m[1].split("/").pop() });
      continue;
    }
    const list = line.match(/^-\s+\*\*([a-z][a-z0-9-]+)\*\*\s*:\s*(.+)$/) ?? line.match(/^-\s+([a-z][a-z0-9-]+)\s*:\s*(.+)$/);
    if (!list)
      continue;
    const cleaned = list[2].trim().replace(/\s*(?:→|->)\s*`skills\/[^`]+`\s*$/, "");
    for (const t of cleaned.split("|").map((s) => s.trim()).filter((s) => s.length > 0 && s !== "..."))
      rows.push({ trigger: t, skill: list[1] });
  }
  return rows;
}

// dist/resolver/sources.js
var MAX_SKILLS = 1e4;
var MAX_DIRS_VISITED = 1e5;
var MAX_DEPTH = 12;
var JSON_SOURCE_CAP_BYTES = 8 * 1024 * 1024;
var JSON_INPUT_CAP_BYTES = 64 * 1024 * 1024;
var CLAUDE_PLUGIN_FILE_CAP_BYTES = 4 * 1024 * 1024;
var ROUTING_FILE_CAP_BYTES = 1024 * 1024;
var MAX_ID = 256;
var MAX_NAME = 256;
var MAX_DESCRIPTION = 8192;
var MAX_TRIGGERS = 256;
var MAX_TRIGGER_CHARS = 512;
var MAX_ROUTING_ROWS = 256;
var MAX_REF_FILES = 64;
var MAX_REF_SUBDIRS = 64;
var MAX_TOTAL_REF_FILES = 16384;
var MAX_REF_TRIGGERS = 256;
var MAX_REF_DESC_CHARS = 8192;
var MAX_REF_BODY_BYTES = 8 * 1024;
var cut = (s, n) => s.length <= n ? s : s.slice(0, n);
var boundTriggers = (t) => t.slice(0, MAX_TRIGGERS).map((x) => cut(x, MAX_TRIGGER_CHARS));
function unreadable(dir, why) {
  return new ResolverError("skill_source_unreadable", `The skill directory ${dir} cannot be read (${why}).`, { suggestion: "Pass an existing directory you can read with --dir." });
}
function tooLarge(what) {
  return new ResolverError("skill_catalog_too_large", `The catalog is over its bound: ${what}.`, { suggestion: `Index at most ${MAX_SKILLS.toLocaleString("en-US")} skills per catalog; split the source into several catalogs.` });
}
var PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function pluginNamespace(skillDir, root, cache) {
  for (let d = skillDir; d === root || d.startsWith(root + sep); d = dirname(d)) {
    let ns = cache.get(d);
    if (ns === void 0) {
      ns = null;
      const manifest = join(d, ".claude-plugin", "plugin.json");
      if (existsSync(manifest)) {
        try {
          const b = readBounded(manifest, 64 * 1024);
          const name = b === "too_large" ? void 0 : JSON.parse(b.toString("utf8")).name;
          if (typeof name === "string" && PLUGIN_NAME.test(name))
            ns = name;
        } catch {
        }
      }
      cache.set(d, ns);
    }
    if (ns)
      return ns;
    if (d === root)
      break;
  }
  return void 0;
}
function allowSkillRetryTarget(targetReal, targetStat, prevRealDir, isSym, inside) {
  const base = basename(targetReal);
  return targetStat.isFile() && dirname(targetReal) === prevRealDir && !skippedEntry(base) && (isSym ? inside(targetReal) || base === "SKILL.md" : base === "SKILL.md");
}
function readRegularWithRetry(full, real, st, cap, allowTarget, reader = readHeadRegular) {
  let curReal = real;
  let curSt = st;
  for (let attempt = 0; attempt < 2; attempt++) {
    let head = null;
    let errCode;
    try {
      head = reader(curReal, cap, curSt);
    } catch (e) {
      errCode = e?.code;
      if (errCode !== "ENOENT" && errCode !== "ELOOP")
        return { head: null, real: curReal, raced: false };
    }
    if (head)
      return { head, real: curReal, raced: false };
    let nextReal;
    let nextSt;
    try {
      nextReal = realpathSync(full);
      nextSt = statSync(nextReal);
    } catch (e) {
      const code = e?.code;
      return { head: null, real: curReal, raced: code === "ENOENT" };
    }
    if (!nextSt.isFile() || !allowTarget(nextReal, nextSt))
      return { head: null, real: curReal, raced: false };
    if (errCode !== "ENOENT" && nextReal === curReal && nextSt.dev === curSt.dev && nextSt.ino === curSt.ino)
      return { head: null, real: curReal, raced: false };
    curReal = nextReal;
    curSt = nextSt;
  }
  return { head: null, real: curReal, raced: true };
}
function readSkillReferences(skillDir, inside, fp, fpDirsSeen, budget) {
  if (budget.refFiles >= MAX_TOTAL_REF_FILES)
    return {};
  let skillReal;
  try {
    skillReal = realpathSync(skillDir);
  } catch {
    return {};
  }
  const nestedSkillCache = /* @__PURE__ */ new Map();
  const hasNestedSkill = (p, isDir) => {
    if (isDir && p === skillReal)
      return true;
    const rel = relative(skillReal, p);
    if (!rel)
      return false;
    const segs = rel.split(sep).filter(Boolean);
    const limit = isDir ? segs.length : segs.length - 1;
    let cur = skillReal;
    for (let i = 0; i < limit; i++) {
      cur = join(cur, segs[i]);
      let has = nestedSkillCache.get(cur);
      if (has === void 0) {
        if (++budget.visited > MAX_DIRS_VISITED)
          throw tooLarge(`more than ${MAX_DIRS_VISITED} directories under the --dir roots`);
        try {
          const curMtime = statSync(cur).mtimeMs;
          const curListed = readdirSync(cur, { withFileTypes: true });
          has = curListed.some((e) => e.name === "SKILL.md");
          if (!fpDirsSeen.has(cur)) {
            fpDirsSeen.add(cur);
            fp.dirs.push([cur, curMtime, listingKey(cur, curListed)]);
          }
        } catch {
          has = existsSync(join(cur, "SKILL.md"));
        }
        nestedSkillCache.set(cur, has);
      }
      if (has)
        return true;
    }
    return false;
  };
  const allowed = (p) => {
    if (!inside(p) || !(p === skillReal || p.startsWith(skillReal + sep)))
      return false;
    const rel = relative(skillReal, p);
    return !rel || !rel.split(sep).some((seg) => seg !== "" && skippedEntry(seg));
  };
  const refRoot = join(skillDir, "references");
  let rootReal;
  try {
    lstatSync(refRoot);
    rootReal = realpathSync(refRoot);
    if (!allowed(rootReal) || !statSync(rootReal).isDirectory())
      return {};
  } catch {
    return {};
  }
  if (hasNestedSkill(rootReal, true))
    return {};
  const visited = /* @__PURE__ */ new Set([rootReal]);
  const seenFiles = /* @__PURE__ */ new Set();
  const queue = [[refRoot, 0]];
  const triggers = [];
  const seenTrig = /* @__PURE__ */ new Set();
  const descs = [];
  let descChars = 0;
  const bodies = [];
  let bodyBytes = 0;
  const refs = [];
  const pending = [];
  let refCount = 0;
  let subdirsQueued = 0;
  while (queue.length && refCount < MAX_REF_FILES && budget.refFiles < MAX_TOTAL_REF_FILES) {
    if (++budget.visited > MAX_DIRS_VISITED)
      throw tooLarge(`more than ${MAX_DIRS_VISITED} directories under the --dir roots`);
    const [dir, depth] = queue.shift();
    let listed;
    try {
      const mtime = statSync(dir).mtimeMs;
      listed = readdirSync(dir, { withFileTypes: true });
      if (!fpDirsSeen.has(dir)) {
        fpDirsSeen.add(dir);
        fp.dirs.push([dir, mtime, listingKey(dir, listed)]);
      }
    } catch {
      continue;
    }
    const names = listed.map((e) => e.name).filter((n) => !skippedEntry(n)).sort();
    for (const name of names) {
      if (refCount >= MAX_REF_FILES || budget.refFiles >= MAX_TOTAL_REF_FILES)
        break;
      const full = join(dir, name);
      let real;
      let st;
      try {
        const l = lstatSync(full);
        if (l.isSymbolicLink()) {
          real = realpathSync(full);
          if (!allowed(real))
            continue;
          st = statSync(real);
        } else {
          st = l;
          real = realpathSync(full);
          if (!allowed(real))
            continue;
        }
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (depth < 1 && subdirsQueued < MAX_REF_SUBDIRS && !visited.has(real) && !hasNestedSkill(real, true)) {
          visited.add(real);
          subdirsQueued++;
          queue.push([full, depth + 1]);
        }
        continue;
      }
      const lowerName = name.toLowerCase();
      const lowerReal = basename(real).toLowerCase();
      if (!st.isFile() || lowerName === "skill.md" || lowerReal === "skill.md" || !lowerName.endsWith(".md") || !lowerReal.endsWith(".md"))
        continue;
      if (hasNestedSkill(real, false) || seenFiles.has(real))
        continue;
      const refRead = readRegularWithRetry(full, real, st, REF_FILE_CAP_BYTES, (tr, ts) => allowed(tr) && ts.isFile() && basename(tr).toLowerCase().endsWith(".md") && basename(tr).toLowerCase() !== "skill.md" && !hasNestedSkill(tr, false));
      if (!refRead.head) {
        if (refRead.raced)
          fp.files.push([refRead.real, -1, -1]);
        continue;
      }
      real = refRead.real;
      if (seenFiles.has(real))
        continue;
      const head = refRead.head;
      seenFiles.add(real);
      const text = head.bytes.toString("utf8");
      refCount++;
      budget.refFiles++;
      fp.files.push([real, head.size, head.mtimeMs]);
      const stemName = name.slice(0, -3);
      const parsed = parseReferenceDoc(text, stemName);
      let childDesc = "";
      if (parsed.description && descChars < MAX_REF_DESC_CHARS) {
        const chunk = cut(parsed.description, MAX_REF_DESC_CHARS - descChars);
        if (chunk) {
          descs.push(chunk);
          descChars += chunk.length + 1;
          childDesc = chunk;
        }
      }
      let childBody = "";
      if (parsed.body && bodyBytes < MAX_REF_BODY_BYTES) {
        const rem = MAX_REF_BODY_BYTES - bodyBytes;
        const buf = Buffer.from(parsed.body, "utf8");
        const chunk = buf.length <= rem ? parsed.body : buf.subarray(0, rem).toString("utf8").replace(/\uFFFD+$/, "");
        if (chunk) {
          bodies.push(chunk);
          bodyBytes += Buffer.byteLength(chunk, "utf8") + 1;
          childBody = chunk;
        }
      }
      pending.push({ parsed, childDesc, childBody });
    }
  }
  const childTrigs = pending.map(() => []);
  const childSeen = pending.map(() => /* @__PURE__ */ new Set());
  let dupAssoc = 0;
  const maxDupAssoc = MAX_REF_TRIGGERS * 3;
  const admit = (idx, rawTrig) => {
    const c = cut(rawTrig, MAX_TRIGGER_CHARS);
    if (!c)
      return;
    const key = c.toLowerCase();
    if (childSeen[idx].has(key))
      return;
    if (!seenTrig.has(key)) {
      if (seenTrig.size >= MAX_REF_TRIGGERS)
        return;
      seenTrig.add(key);
      triggers.push(c);
      childSeen[idx].add(key);
      childTrigs[idx].push(c);
    } else if (dupAssoc < maxDupAssoc) {
      dupAssoc++;
      childSeen[idx].add(key);
      childTrigs[idx].push(c);
    }
  };
  let maxSec = 0;
  for (let i = 0; i < pending.length; i++) {
    const p = pending[i].parsed;
    const nPrimary = p.primaryTriggerCount ?? p.triggers.length;
    for (let j = 0; j < nPrimary; j++)
      admit(i, p.triggers[j]);
    const sec = p.triggers.length - nPrimary;
    if (sec > maxSec)
      maxSec = sec;
  }
  for (let slot = 0; slot < maxSec; slot++) {
    for (let i = 0; i < pending.length; i++) {
      const p = pending[i].parsed;
      const nPrimary = p.primaryTriggerCount ?? p.triggers.length;
      const t = p.triggers[nPrimary + slot];
      if (t !== void 0)
        admit(i, t);
    }
  }
  for (let i = 0; i < pending.length; i++) {
    const { childDesc, childBody } = pending[i];
    const ct = childTrigs[i];
    if (ct.length || childDesc || childBody)
      refs.push({ triggers: ct, description: childDesc, body: childBody });
  }
  return {
    ...triggers.length ? { refTriggers: triggers } : {},
    ...descs.length ? { refDescription: descs.join(" . ") } : {},
    ...bodies.length ? { refBody: bodies.join("\n") } : {},
    ...refs.length ? { refs } : {}
  };
}
function readDirSources(dirs, rootNamespaces = [], harness) {
  const maxDepth = harness === "claude-code" ? 1 : MAX_DEPTH;
  const skills = [];
  const skipped = [];
  const fp = { dirs: [], files: [] };
  const fpDirsSeen = /* @__PURE__ */ new Set();
  const seen = /* @__PURE__ */ new Map();
  const nsCache = /* @__PURE__ */ new Map();
  const budget = { visited: 0, refFiles: 0 };
  let files = 0;
  for (const [di, given] of dirs.entries()) {
    let root;
    try {
      root = realpathSync(given);
      if (!statSync(root).isDirectory())
        throw unreadable(given, "not a directory");
    } catch (e) {
      if (e instanceof ResolverError)
        throw e;
      throw unreadable(given, e.code ?? "unreadable");
    }
    const visitedReal = /* @__PURE__ */ new Set([root]);
    const readable = [root];
    const inside = (p) => readable.some((r) => p === r || p.startsWith(r + sep));
    let level = [root];
    for (let depth = 0; level.length && depth <= maxDepth; depth++) {
      const next = [];
      for (const dir of level) {
        if (++budget.visited > MAX_DIRS_VISITED)
          throw tooLarge(`more than ${MAX_DIRS_VISITED} directories under the --dir roots`);
        let entries;
        try {
          const mtime = statSync(dir).mtimeMs;
          const listed = readdirSync(dir, { withFileTypes: true });
          if (!fpDirsSeen.has(dir)) {
            fpDirsSeen.add(dir);
            fp.dirs.push([dir, mtime, listingKey(dir, listed)]);
          }
          entries = listed.map((e) => e.name).filter((n) => !skippedEntry(n)).sort();
        } catch {
          skipped.push({ reason: "unreadable", path: dir });
          continue;
        }
        for (const name of entries) {
          const full = join(dir, name);
          let real = full;
          let at = full;
          let st;
          let isSym = false;
          try {
            const l = lstatSync(full);
            if (l.isSymbolicLink()) {
              isSym = true;
              real = realpathSync(full);
              st = statSync(real);
              if (inside(real))
                at = real;
              else if (st.isDirectory() && existsSync(join(real, "SKILL.md")))
                readable.push(real);
              else if (!(st.isFile() && name === "SKILL.md" && basename(real) === "SKILL.md")) {
                skipped.push({ reason: "symlink_outside_root", path: full });
                continue;
              }
            } else
              st = l;
          } catch {
            skipped.push({ reason: "unreadable", path: full });
            continue;
          }
          if (st.isDirectory()) {
            if (depth < maxDepth && !visitedReal.has(real)) {
              visitedReal.add(real);
              next.push(at);
            }
            continue;
          }
          if (!st.isFile() || name !== "SKILL.md" || harness === "claude-code" && depth !== 1)
            continue;
          if (++files > MAX_SKILLS)
            throw tooLarge(`more than ${MAX_SKILLS} SKILL.md files`);
          let prevRealDir;
          try {
            prevRealDir = realpathSync(dirname(real));
          } catch {
            skipped.push({ reason: "unreadable", path: full });
            continue;
          }
          const skillRead = readRegularWithRetry(full, real, st, SKILL_FILE_CAP_BYTES, (tr, ts) => allowSkillRetryTarget(tr, ts, prevRealDir, isSym, inside));
          if (!skillRead.head) {
            const failPath = isSym ? skillRead.real : real;
            if (skillRead.raced)
              fp.files.push([failPath, -1, -1]);
            skipped.push({ reason: "unreadable", path: failPath });
            continue;
          }
          if (isSym)
            real = skillRead.real;
          const head = skillRead.head;
          const text = head.bytes.toString("utf8");
          fp.files.push([real, head.size, head.mtimeMs]);
          const doc = parseSkillDoc(text);
          const skillDir = dirname(at);
          const name0 = cut(doc.name ?? basename(skillDir), MAX_NAME);
          const ns = pluginNamespace(skillDir, root, nsCache) ?? rootNamespaces[di];
          const id = cut(ns ? `${ns}:${name0}` : name0, MAX_ID);
          if (!doc.modelInvocable) {
            skipped.push({ reason: "not_model_invocable", id, path: real });
            continue;
          }
          if (!doc.eligible) {
            skipped.push({ reason: "ineligible", id, path: real });
            continue;
          }
          const won = seen.get(id);
          if (won !== void 0) {
            skipped.push({ reason: "duplicate_id", id, path: real, kept: won });
            continue;
          }
          seen.set(id, real);
          const refs = readSkillReferences(skillDir, inside, fp, fpDirsSeen, budget);
          skills.push({
            id,
            name: name0,
            description: cut(doc.description, MAX_DESCRIPTION),
            ...doc.whenToUse ? { whenToUse: cut(doc.whenToUse, MAX_DESCRIPTION) } : {},
            triggers: boundTriggers(doc.triggers),
            routing: [],
            body: doc.body,
            ...refs,
            path: real,
            ...ns ? { namespace: ns } : {},
            ...deprecation(doc.deprecated, doc.replacedBy),
            ...doc.audience ? { audience: doc.audience } : {},
            ...doc.jobs ? { jobs: doc.jobs } : {}
          });
        }
      }
      level = next.sort();
    }
  }
  return { kind: "dir", skills, skipped, fingerprint: fp };
}
var deprecation = (deprecated, replacedBy) => deprecated ? { deprecated: true, ...replacedBy ? { replacedBy: cut(replacedBy, MAX_ID) } : {} } : {};
function invalid(message) {
  return new ResolverError("skill_source_invalid", message, { suggestion: "Pass a JSON array of {id, name, description, when_to_use?, triggers?, routing?, body?, path?, eligible?, disable_model_invocation?, deprecated?, replaced_by?, gbrain_jobs?} objects, or OpenClaw's skills list --json output as is (at most 10,000 entries, 64 MB)." });
}
var optStr = (v) => v === void 0 || typeof v === "string";
var optStrList = (v) => v === void 0 || Array.isArray(v) && v.every((x) => typeof x === "string");
var optBool = (v) => v === void 0 || typeof v === "boolean";
var OPENCLAW_HIDDEN = ["disabled", "blockedByAllowlist", "blockedByAgentFilter"];
function settledBody(text) {
  let b = boundBody(text);
  for (let next = boundBody(b); next !== b; next = boundBody(b))
    b = next;
  return b;
}
function badField(o, openclaw) {
  if (!openclaw && (typeof o.id !== "string" || !o.id.trim() || o.id.length > MAX_ID))
    return `id (a required string of at most ${MAX_ID} characters)`;
  if (typeof o.name !== "string" || !o.name.trim() || openclaw && o.name.length > MAX_ID)
    return "name (a required string)";
  for (const f of ["description", "when_to_use", "body", "path", "replaced_by", "audience"])
    if (!optStr(o[f]))
      return `${f} (a string)`;
  for (const f of ["triggers", "routing"])
    if (!optStrList(o[f]))
      return `${f} (an array of strings)`;
  for (const f of ["eligible", "disable_model_invocation", "deprecated", ...openclaw ? [...OPENCLAW_HIDDEN, "modelVisible"] : []])
    if (!optBool(o[f]))
      return `${f} (a boolean)`;
  return null;
}
function readJsonSource(text) {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > JSON_INPUT_CAP_BYTES)
    throw invalid("The JSON catalog is over 64 MB.");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid("The JSON catalog does not parse.");
  }
  const doc = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  const list = Array.isArray(parsed) ? parsed : doc && Array.isArray(doc.skills) ? doc.skills : null;
  if (!list)
    throw invalid('The JSON catalog must be an array of skills (or {"skills": [...]}).');
  if (list.length > MAX_SKILLS)
    throw invalid(`The JSON catalog has ${list.length} skills; the bound is ${MAX_SKILLS}.`);
  const openclaw = !!doc && ("workspaceDir" in doc || "managedSkillsDir" in doc);
  const bodyOf = bytes > JSON_SOURCE_CAP_BYTES ? settledBody : boundBody;
  const skills = [];
  const skipped = [];
  const seen = /* @__PURE__ */ new Map();
  list.forEach((e, i) => {
    const o = e;
    const bad = o && typeof o === "object" && !Array.isArray(o) ? badField(o, openclaw) : "the entry (an object)";
    if (bad) {
      const named = o && typeof o === "object" && typeof o.name === "string" ? ` (${cut(cleanText(o.name), 64)})` : "";
      const hint = !openclaw && o && typeof o === "object" && o.id === void 0 && typeof o.name === "string" ? " OpenClaw's skills list --json output is accepted as is, with its workspaceDir and managedSkillsDir." : "";
      throw invalid(`Entry ${i}${named} is not a valid skill: ${bad} is wrong or missing.${hint}`);
    }
    const id = (openclaw ? o.name : o.id).trim();
    const at = typeof o.path === "string" && o.path ? { path: o.path } : {};
    if (o.disable_model_invocation === true) {
      skipped.push({ reason: "not_model_invocable", id, ...at });
      return;
    }
    if (o.eligible === false || openclaw && (OPENCLAW_HIDDEN.some((f) => o[f] === true) || o.modelVisible === false)) {
      skipped.push({ reason: "ineligible", id, ...at });
      return;
    }
    if (seen.has(id)) {
      skipped.push({ reason: "duplicate_id", id, kept: id });
      return;
    }
    seen.set(id, id);
    const whenToUse = cut(cleanText(o.when_to_use ?? ""), MAX_DESCRIPTION);
    const jobs = parseSkillJobs(o.gbrain_jobs).jobs;
    skills.push({
      id,
      name: cut(cleanText(o.name), MAX_NAME),
      description: cut(cleanText(o.description ?? ""), MAX_DESCRIPTION),
      ...whenToUse ? { whenToUse } : {},
      triggers: boundTriggers((o.triggers ?? []).map(cleanText).filter(Boolean)),
      routing: (o.routing ?? []).map(cleanText).filter(Boolean).slice(0, MAX_ROUTING_ROWS),
      body: typeof o.body === "string" ? bodyOf(o.body) : "",
      ...at,
      ...deprecation(o.deprecated === true, typeof o.replaced_by === "string" ? cleanText(o.replaced_by) : void 0),
      ...restricted(o.audience) ? { audience: "owner" } : {},
      ...jobs.length ? { jobs } : {}
    });
  });
  if (bytes <= JSON_SOURCE_CAP_BYTES)
    return { kind: "json", skills, skipped, snapshot: text };
  for (const e of list) {
    const o = e;
    if (typeof o.body === "string")
      o.body = settledBody(o.body);
  }
  return { kind: "json", skills, skipped, snapshot: JSON.stringify(parsed) };
}
function mergeSkillFolders(json, folders) {
  const byName = /* @__PURE__ */ new Map();
  for (const s of folders.skills) {
    if (!byName.has(s.name))
      byName.set(s.name, s);
    const dirName = s.path ? basename(dirname(s.path)) : void 0;
    if (dirName && !byName.has(dirName))
      byName.set(dirName, s);
  }
  const skills = json.skills.map((s) => {
    const f = byName.get(s.name) ?? byName.get(s.id);
    if (!f)
      return s;
    return {
      ...s,
      description: s.description || f.description,
      ...s.whenToUse ?? f.whenToUse ? { whenToUse: s.whenToUse ?? f.whenToUse } : {},
      triggers: s.triggers.length ? s.triggers : f.triggers,
      body: s.body || f.body,
      ...s.refTriggers ?? f.refTriggers ? { refTriggers: s.refTriggers ?? f.refTriggers } : {},
      ...s.refDescription ?? f.refDescription ? { refDescription: s.refDescription ?? f.refDescription } : {},
      ...s.refBody ?? f.refBody ? { refBody: s.refBody ?? f.refBody } : {},
      ...s.refs ?? f.refs ? { refs: s.refs ?? f.refs } : {},
      ...s.path ?? f.path ? { path: s.path ?? f.path } : {},
      ...deprecation(s.deprecated ?? f.deprecated, s.replacedBy ?? f.replacedBy),
      ...s.audience ?? f.audience ? { audience: s.audience ?? f.audience } : {},
      ...s.jobs ?? f.jobs ? { jobs: s.jobs ?? f.jobs } : {}
    };
  });
  return { ...json, skills };
}
function readSmallJson(path) {
  try {
    const b = readBounded(path, CLAUDE_PLUGIN_FILE_CAP_BYTES);
    return b === "too_large" ? null : JSON.parse(b.toString("utf8"));
  } catch {
    return null;
  }
}
function claudePluginRoots(claudeDir) {
  const settingsPath = join(claudeDir, "settings.json");
  const installedPath = join(claudeDir, "plugins", "installed_plugins.json");
  const enabled = readSmallJson(settingsPath)?.enabledPlugins;
  const installed = readSmallJson(installedPath)?.plugins;
  const files = [settingsPath, installedPath].filter((f) => existsSync(f));
  const roots = [];
  const namespaces = [];
  if (!enabled || typeof enabled !== "object" || !installed || typeof installed !== "object")
    return { roots, namespaces, files };
  for (const id of Object.keys(installed).sort()) {
    if (!Object.hasOwn(enabled, id) || enabled[id] !== true)
      continue;
    const raw = installed[id];
    const installs = Array.isArray(raw) ? raw : [raw];
    const install = installs.find((x) => x && typeof x === "object" && (x.scope === void 0 || x.scope === "user") && typeof x.installPath === "string" && isAbsolute(x.installPath));
    if (!install)
      continue;
    const path = install.installPath;
    try {
      if (!statSync(path).isDirectory())
        continue;
    } catch {
      continue;
    }
    const plugin = id.split("@")[0];
    roots.push(path);
    namespaces.push(PLUGIN_NAME.test(plugin) ? plugin : void 0);
  }
  return { roots, namespaces, files };
}
function readClaudePluginSources(claudeDir) {
  const { roots, namespaces, files } = claudePluginRoots(claudeDir);
  const read = roots.length ? readDirSources(roots, namespaces) : { kind: "dir", skills: [], skipped: [], fingerprint: { dirs: [], files: [] } };
  const fp = read.fingerprint;
  const pluginsDir = join(claudeDir, "plugins");
  try {
    fp.dirs.unshift([pluginsDir, statSync(pluginsDir).mtimeMs]);
  } catch {
  }
  for (const f of files) {
    try {
      const st = statSync(f);
      fp.files.unshift([f, st.size, st.mtimeMs]);
    } catch {
    }
  }
  return { ...read, kind: "claude_plugins" };
}
function applyRouting(skills, path) {
  let real;
  try {
    real = realpathSync(path);
  } catch (e) {
    throw unreadable(path, e.code ?? "unreadable");
  }
  const b = readBounded(real, ROUTING_FILE_CAP_BYTES);
  if (b === "too_large")
    throw new ResolverError("skill_source_invalid", "The routing file is over 1 MB.", { suggestion: "Pass one RESOLVER-style routing table of at most 1 MB with --routing." });
  const st = statSync(real);
  const rows = parseRoutingTable(b.toString("utf8"));
  const byName = /* @__PURE__ */ new Map();
  for (const s of skills) {
    if (!byName.has(s.name))
      byName.set(s.name, s);
    const dirName = s.path ? basename(dirname(s.path)) : void 0;
    if (dirName && !byName.has(dirName))
      byName.set(dirName, s);
  }
  let unmatched = 0;
  for (const r of rows) {
    const s = byName.get(r.skill);
    if (!s) {
      unmatched++;
      continue;
    }
    const t = cleanText(r.trigger);
    const key = t.toLowerCase();
    if (!t || s.triggers.some((x) => x.toLowerCase() === key) || s.routing.some((x) => x.toLowerCase() === key) || s.routing.length >= MAX_ROUTING_ROWS)
      continue;
    s.routing.push(t);
  }
  return { rows: rows.length, unmatched, stat: [real, st.size, st.mtimeMs] };
}

export {
  JSON_INPUT_CAP_BYTES,
  readDirSources,
  readJsonSource,
  mergeSkillFolders,
  readClaudePluginSources,
  applyRouting
};
