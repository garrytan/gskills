import {
  writeFileAtomic
} from "./chunk-DJ35NZBS.js";

// dist/dormancy.js
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { lstat, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
var SURFACED_FILE = "skill-surfaced.json";
var ACTIVATED_FILE = "skill-activated.json";
var SURFACED_MAX = 2e3;
var CAP_BYTES = 512 * 1024;
var utcDay = (d) => d.toISOString().slice(0, 10);
var day = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
var obj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
var observable = (h) => h === "claude-code" || h === "openclaw";
var canonical = (s) => s.replace(/^gsk:/, "");
var validId = (s) => !!s && s.length <= 128 && !/[\u0000-\u001f]/.test(s);
var empty = (since) => ({
  skill_surfaced: 2,
  since,
  skills: /* @__PURE__ */ Object.create(null),
  harnesses: /* @__PURE__ */ Object.create(null)
});
var cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function merge(surfaced, activated) {
  let rec = null;
  for (const [doc, side] of [
    [surfaced, false],
    [activated, true]
  ]) {
    if (doc === void 0)
      continue;
    if (!obj(doc) || !day(doc.since) || !obj(doc.skills) || !obj(doc.harnesses) || (side ? doc.skill_activated !== 1 : doc.skill_surfaced !== 1 && doc.skill_surfaced !== 2))
      throw new Error("Unsupported dormancy record");
    rec ??= empty(doc.since);
    if (doc.since < rec.since)
      rec.since = doc.since;
    for (const [h, span] of Object.entries(doc.harnesses)) {
      if (!obj(span) || !day(span.since) || !day(span.last) || side && typeof span.observable !== "boolean" || !side && doc.skill_surfaced === 2 && typeof span.activation_observable !== "boolean")
        throw new Error("Invalid dormancy harness entry");
      const prev = rec.harnesses[h];
      rec.harnesses[h] = {
        since: prev && prev.since < span.since ? prev.since : span.since,
        last: prev && prev.last > span.last ? prev.last : span.last,
        activation_observable: observable(h)
      };
    }
    for (const [raw, v] of Object.entries(doc.skills)) {
      const id = canonical(raw);
      if (!validId(id) || !obj(v))
        throw new Error("Invalid dormancy skill entry");
      const entry = rec.skills[id] ?? {
        surfaced_last: null,
        surfaced_days: 0,
        activated_last: null,
        activated_days: 0
      };
      for (const kind of ["activated", "surfaced"]) {
        const v2 = !side && doc.skill_surfaced === 2;
        if (!v2 && side !== (kind === "activated"))
          continue;
        const l = `${kind}_last`, d = `${kind}_days`;
        const last = v[v2 ? l : "last"], days = v[v2 ? d : "days"];
        if (v2 && last === null && days === 0)
          continue;
        if (!day(last) || typeof days !== "number" || !Number.isSafeInteger(days) || days <= 0)
          throw new Error("Invalid dormancy day count");
        if (!entry[l] || last > entry[l])
          entry[l] = last;
        entry[d] = Math.max(days, entry[d]);
        rec.skills[id] = entry;
      }
    }
  }
  if (rec)
    trim(rec);
  return rec;
}
function trim(rec) {
  const latest = (e) => (e.surfaced_last ?? "") >= (e.activated_last ?? "") ? e.surfaced_last ?? "" : e.activated_last ?? "";
  const keys = Object.keys(rec.skills);
  if (keys.length > SURFACED_MAX)
    for (const id of keys.sort((a, b) => cmp(latest(rec.skills[a]), latest(rec.skills[b])) || cmp(a, b)).slice(0, -SURFACED_MAX))
      delete rec.skills[id];
}
function validateSize(file) {
  if (!file.isFile() || file.size > CAP_BYTES)
    throw new Error("Not a bounded regular dormancy file");
}
function readOne(path) {
  let raw;
  try {
    const noFollow = constants.O_NOFOLLOW ?? 0;
    if (!noFollow)
      validateSize(lstatSync(path));
    const fd = openSync(path, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0));
    try {
      const st = fstatSync(fd);
      validateSize(st);
      if (!noFollow) {
        const cur = lstatSync(path);
        if (!cur.isFile() || cur.dev !== st.dev || cur.ino !== st.ino) {
          throw new Error("Not a bounded regular dormancy file");
        }
      }
      raw = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if (e.code === "ENOENT")
      return void 0;
    throw e;
  }
  return JSON.parse(raw);
}
var readSync = (home) => {
  try {
    return merge(readOne(join(home, SURFACED_FILE)), readOne(join(home, ACTIVATED_FILE)));
  } catch {
    return null;
  }
};
var read = async (home) => {
  try {
    const parts = await Promise.all([SURFACED_FILE, ACTIVATED_FILE].map(async (file) => {
      const p = join(home, file);
      try {
        validateSize(await lstat(p));
      } catch (e) {
        if (e.code === "ENOENT")
          return void 0;
        throw e;
      }
      return JSON.parse(await readFile(p, "utf8"));
    }));
    return merge(parts[0], parts[1]);
  } catch {
    return null;
  }
};
function projection(rec, activation) {
  const skills = Object.fromEntries(Object.entries(rec.skills).flatMap(([id, v]) => {
    const last = activation ? v.activated_last : v.surfaced_last;
    return last ? [[id, { last, days: activation ? v.activated_days : v.surfaced_days }]] : [];
  }));
  const harnesses = Object.fromEntries(Object.entries(rec.harnesses).map(([id, s]) => [
    id,
    { since: s.since, last: s.last, ...activation ? { observable: s.activation_observable } : {} }
  ]));
  return { ...activation ? { skill_activated: 1 } : { skill_surfaced: 1 }, since: rec.since, harnesses, skills };
}
function readSurfaced(home) {
  try {
    const rec = merge(readOne(join(home, SURFACED_FILE)), void 0);
    return rec ? projection(rec, false) : null;
  } catch {
    return null;
  }
}
async function note(home, names, harness, now, activation) {
  if (!validId(harness) || activation && !observable(harness))
    return false;
  const today = utcDay(now), p = join(home, SURFACED_FILE), a = join(home, ACTIVATED_FILE), lock = p + ".lock";
  for (let i = 0; ; i++) {
    try {
      await writeFile(lock, "", { flag: "wx", mode: 384 });
      break;
    } catch (e) {
      if (e.code !== "EEXIST" || i === 3)
        return false;
      if (Date.now() - await stat(lock).then((s) => s.mtimeMs, () => Date.now()) > 5e3)
        await unlink(lock).catch(() => {
        });
      else
        await new Promise((r) => setTimeout(r, 5));
    }
  }
  try {
    let surfaced;
    let rec;
    let recovered = false;
    try {
      try {
        surfaced = readOne(p);
      } catch (e) {
        if (!activation && e instanceof SyntaxError) {
          surfaced = void 0;
          recovered = true;
        } else {
          throw e;
        }
      }
      rec = merge(surfaced, readOne(a)) ?? empty(today);
    } catch {
      return false;
    }
    const span = rec.harnesses[harness];
    let changed = span?.last !== today;
    rec.harnesses[harness] = {
      since: span?.since ?? today,
      last: span && span.last > today ? span.last : today,
      activation_observable: observable(harness)
    };
    for (const raw of names) {
      const id = canonical(raw);
      if (!validId(id))
        continue;
      const v = rec.skills[id] ??= { surfaced_last: null, surfaced_days: 0, activated_last: null, activated_days: 0 };
      const last = activation ? "activated_last" : "surfaced_last", days = activation ? "activated_days" : "surfaced_days";
      if (v[last] && v[last] >= today)
        continue;
      v[last] = today;
      v[days]++;
      changed = true;
    }
    const migrate = obj(surfaced) && surfaced.skill_surfaced === 2;
    if (!changed && !migrate && !recovered)
      return false;
    trim(rec);
    const docs = [
      ...activation || migrate ? [[a, projection(rec, true)]] : [],
      ...!activation || migrate ? [[p, projection(rec, false)]] : []
    ];
    const writes = docs.map(([file, doc]) => [file, JSON.stringify(doc) + "\n"]);
    if (writes.some(([, text]) => Buffer.byteLength(text) > CAP_BYTES))
      return false;
    for (const [file, text] of writes)
      writeFileAtomic(file, text);
    return true;
  } finally {
    await unlink(lock).catch(() => {
    });
  }
}
var noteSurfaced = (home, names, harness, now = /* @__PURE__ */ new Date()) => note(home, names, harness, now, false);
var noteActivated = (home, id, harness, now = /* @__PURE__ */ new Date()) => note(home, [id], harness, now, true);
var dormancyRecorder = { readSync, read, noteSurfaced, noteActivated };

export {
  SURFACED_FILE,
  ACTIVATED_FILE,
  SURFACED_MAX,
  utcDay,
  readSurfaced,
  noteSurfaced,
  noteActivated,
  dormancyRecorder
};
