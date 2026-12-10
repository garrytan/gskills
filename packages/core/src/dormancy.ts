import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type Stats } from 'node:fs';
import { lstat, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './resolver/fsutil.js';

export const SURFACED_FILE = 'skill-surfaced.json';
export const ACTIVATED_FILE = 'skill-activated.json';
export const SURFACED_MAX = 2000;
const CAP_BYTES = 512 * 1024;
export const utcDay = (d: Date) => d.toISOString().slice(0, 10);
interface Days {
  last: string;
  days: number;
}
interface Span {
  since: string;
  last: string;
}
export interface SurfacedRecord {
  skill_surfaced: 1;
  since: string;
  harnesses: Record<string, Span>;
  skills: Record<string, Days>;
}
export interface SurfacedSkillEntryV2 {
  surfaced_last: string | null;
  surfaced_days: number;
  activated_last: string | null;
  activated_days: number;
}
export interface SurfacedRecordV2 {
  skill_surfaced: 2;
  since: string;
  harnesses: Record<string, Span & { activation_observable: boolean }>;
  skills: Record<string, SurfacedSkillEntryV2>;
}
export interface NoteSurfacedOptions {
  observable?: boolean;
}
export interface DormancyRecorder {
  readSync(home: string): SurfacedRecordV2 | null;
  read(home: string): Promise<SurfacedRecordV2 | null>;
  noteSurfaced(home: string, names: readonly string[], harness: string, now?: Date, opts?: NoteSurfacedOptions): Promise<boolean>;
  noteActivated(home: string, id: string, harness: string, now?: Date): Promise<boolean>;
}

const day = (s: unknown): s is string => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(s + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
};
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export const observable = (h: string) =>
  h === 'claude-code' || h === 'openclaw' || h === 'hermes' || h === 'pi' || h === 'gemini' || h === 'muse';
const canonical = (s: string) => s.replace(/^gsk:/, '');
const validId = (s: string) => !!s && s.length <= 128 && !/[\u0000-\u001f]/.test(s);
const empty = (since: string): SurfacedRecordV2 => ({
  skill_surfaced: 2,
  since,
  skills: Object.create(null),
  harnesses: Object.create(null),
});
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
interface MergeResult {
  rec: SurfacedRecordV2 | null;
  skippedSurfaced: boolean;
  skippedActivated: boolean;
  migratedHarnesses: Set<string>;
}
function merge(surfaced: unknown, activated: unknown): MergeResult {
  let rec: SurfacedRecordV2 | null = null;
  let skippedSurfaced = false;
  let skippedActivated = false;
  const migratedHarnesses = new Set<string>();
  for (const [doc, side] of [
    [surfaced, false],
    [activated, true],
  ] as const) {
    if (doc === undefined) continue;
    if (
      !obj(doc) ||
      !day(doc.since) ||
      !obj(doc.skills) ||
      !obj(doc.harnesses) ||
      (side ? doc.skill_activated !== 1 : doc.skill_surfaced !== 1 && doc.skill_surfaced !== 2)
    )
      throw new Error('Unsupported dormancy record');
    const v2 = !side && doc.skill_surfaced === 2;
    let skipped = false;
    const rawHarnesses = Object.entries(doc.harnesses);
    const parsedHarnesses: Array<[string, { since: string; last: string; obs?: boolean }]> = [];
    for (const [h, span] of rawHarnesses) {
      if (
        !validId(h) ||
        !obj(span) ||
        !day(span.since) ||
        !day(span.last) ||
        (side && typeof span.observable !== 'boolean') ||
        (v2 && typeof span.activation_observable !== 'boolean')
      ) {
        skipped = true;
        continue;
      }
      const obs = v2
        ? (span.activation_observable as boolean)
        : typeof span.observable === 'boolean'
          ? (span.observable as boolean)
          : undefined;
      parsedHarnesses.push([h, { since: span.since, last: span.last, obs }]);
    }
    if (rawHarnesses.length > 0 && parsedHarnesses.length === 0) throw new Error('Invalid dormancy harness entry');
    const rawSkills = Object.entries(doc.skills);
    const parsedSkills: Array<[string, SurfacedSkillEntryV2]> = [];
    let validSkills = 0;
    for (const [raw, v] of rawSkills) {
      const id = canonical(raw);
      if (!validId(id) || !obj(v)) {
        skipped = true;
        continue;
      }
      const parsed: SurfacedSkillEntryV2 = {
        surfaced_last: null,
        surfaced_days: 0,
        activated_last: null,
        activated_days: 0,
      };
      let hasAny = false;
      let hadInvalidField = false;
      for (const kind of ['activated', 'surfaced'] as const) {
        if (!v2 && side !== (kind === 'activated')) continue;
        const l = `${kind}_last` as const,
          d = `${kind}_days` as const;
        const last = v[v2 ? l : 'last'],
          days = v[v2 ? d : 'days'];
        if (v2 && last === null && days === 0) continue;
        if (!day(last) || typeof days !== 'number' || !Number.isSafeInteger(days) || days <= 0) {
          skipped = true;
          hadInvalidField = true;
          continue;
        }
        hasAny = true;
        parsed[l] = last;
        parsed[d] = days;
      }
      if (hasAny) {
        validSkills++;
        parsedSkills.push([id, parsed]);
      } else if (v2 && !hadInvalidField) {
        validSkills++;
      } else {
        skipped = true;
      }
    }
    if (rawSkills.length > 0 && validSkills === 0) throw new Error('Invalid dormancy skill entry');
    rec ??= empty(doc.since);
    if (doc.since < rec.since) rec.since = doc.since;
    for (const [h, span] of parsedHarnesses) {
      const prev = rec.harnesses[h];
      const isObs =
        h === 'hermes'
          ? side
            ? true
            : prev?.activation_observable === true
              ? true
              : span.obs !== undefined
                ? span.obs
                : observable(h)
          : observable(h);
      if (span.obs === false && isObs === true) migratedHarnesses.add(h);
      rec.harnesses[h] = {
        since: prev && prev.since < span.since ? prev.since : span.since,
        last: prev && prev.last > span.last ? prev.last : span.last,
        activation_observable: isObs,
      };
    }
    for (const [id, parsed] of parsedSkills) {
      const entry = rec.skills[id] ?? {
        surfaced_last: null,
        surfaced_days: 0,
        activated_last: null,
        activated_days: 0,
      };
      if (parsed.surfaced_last) {
        if (!entry.surfaced_last || parsed.surfaced_last > entry.surfaced_last) entry.surfaced_last = parsed.surfaced_last;
        entry.surfaced_days = Math.max(parsed.surfaced_days, entry.surfaced_days);
      }
      if (parsed.activated_last) {
        if (!entry.activated_last || parsed.activated_last > entry.activated_last) entry.activated_last = parsed.activated_last;
        entry.activated_days = Math.max(parsed.activated_days, entry.activated_days);
      }
      rec.skills[id] = entry;
    }
    if (skipped) {
      if (side) skippedActivated = true;
      else skippedSurfaced = true;
    }
  }
  if (rec) trim(rec);
  return { rec, skippedSurfaced, skippedActivated, migratedHarnesses };
}
function trim(rec: SurfacedRecordV2) {
  const latest = (e: SurfacedSkillEntryV2) =>
    (e.surfaced_last ?? '') >= (e.activated_last ?? '') ? (e.surfaced_last ?? '') : (e.activated_last ?? '');
  const keys = Object.keys(rec.skills);
  if (keys.length > SURFACED_MAX)
    for (const id of keys
      .sort((a, b) => cmp(latest(rec.skills[a]), latest(rec.skills[b])) || cmp(a, b))
      .slice(0, -SURFACED_MAX))
      delete rec.skills[id];
}
function validateSize(file: Stats) {
  if (!file.isFile() || file.size > CAP_BYTES) throw new Error('Not a bounded regular dormancy file');
}
function readOne(path: string): unknown {
  let raw: string;
  try {
    const noFollow = constants.O_NOFOLLOW ?? 0;
    if (!noFollow) validateSize(lstatSync(path));
    const fd = openSync(path, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0));
    try {
      const st = fstatSync(fd);
      validateSize(st);
      if (!noFollow) {
        const cur = lstatSync(path);
        if (!cur.isFile() || cur.dev !== st.dev || cur.ino !== st.ino) {
          throw new Error('Not a bounded regular dormancy file');
        }
      }
      raw = readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  return JSON.parse(raw);
}
const readSync: DormancyRecorder['readSync'] = (home) => {
  try {
    return merge(readOne(join(home, SURFACED_FILE)), readOne(join(home, ACTIVATED_FILE))).rec;
  } catch {
    return null;
  }
};
const read: DormancyRecorder['read'] = async (home) => {
  try {
    const parts = await Promise.all(
      [SURFACED_FILE, ACTIVATED_FILE].map(async (file) => {
        const p = join(home, file);
        try {
          validateSize(await lstat(p));
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
          throw e;
        }
        return JSON.parse(await readFile(p, 'utf8'));
      }),
    );
    return merge(parts[0], parts[1]).rec;
  } catch {
    return null;
  }
};
function projection(rec: SurfacedRecordV2, activation: boolean) {
  const skills = Object.fromEntries(
    Object.entries(rec.skills).flatMap(([id, v]) => {
      const last = activation ? v.activated_last : v.surfaced_last;
      return last ? [[id, { last, days: activation ? v.activated_days : v.surfaced_days }]] : [];
    }),
  );
  const harnesses = Object.fromEntries(
    Object.entries(rec.harnesses).map(([id, s]) => [
      id,
      {
        since: s.since,
        last: s.last,
        ...(activation ? { observable: s.activation_observable } : id === 'hermes' && s.activation_observable === false ? { observable: false } : {}),
      },
    ]),
  );
  return { ...(activation ? { skill_activated: 1 } : { skill_surfaced: 1 }), since: rec.since, harnesses, skills };
}
export function readSurfaced(home: string): SurfacedRecord | null {
  try {
    const rec = merge(readOne(join(home, SURFACED_FILE)), undefined).rec;
    return rec ? (projection(rec, false) as SurfacedRecord) : null;
  } catch {
    return null;
  }
}
async function note(home: string, names: readonly string[], harness: string, now: Date, activation: boolean, obsOverride?: boolean) {
  if (!validId(harness) || (activation && !observable(harness))) return false;
  const today = utcDay(now),
    p = join(home, SURFACED_FILE),
    a = join(home, ACTIVATED_FILE),
    lock = p + '.lock';
  for (let i = 0; ; i++) {
    try {
      await writeFile(lock, '', { flag: 'wx', mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || i === 3) return false;
      if (
        Date.now() -
          (await stat(lock).then(
            (s) => s.mtimeMs,
            () => Date.now(),
          )) >
        5000
      )
        await unlink(lock).catch(() => {});
      else await new Promise((r) => setTimeout(r, 5));
    }
  }
  try {
    let surfaced: unknown;
    let rec: SurfacedRecordV2;
    let recovered = false;
    let migratedObs = false;
    try {
      try {
        surfaced = readOne(p);
      } catch (e) {
        if (!activation && e instanceof SyntaxError) {
          surfaced = undefined;
          recovered = true;
        } else {
          throw e;
        }
      }
      const merged = merge(surfaced, readOne(a));
      rec = merged.rec ?? empty(today);
      if ((!activation && merged.skippedSurfaced) || (activation && merged.skippedActivated)) {
        recovered = true;
      }
      if (merged.migratedHarnesses.size > 0) {
        recovered = true;
        migratedObs = true;
        for (const mh of merged.migratedHarnesses) {
          if (rec.harnesses[mh]) {
            rec.harnesses[mh] = {
              since: today,
              last: rec.harnesses[mh]!.last > today ? rec.harnesses[mh]!.last : today,
              activation_observable: true,
            };
          }
        }
      }
    } catch {
      return false;
    }
    const span = rec.harnesses[harness];
    const targetObs = activation ? observable(harness) : harness === 'hermes' && obsOverride !== undefined ? obsOverride : observable(harness);
    let changed = span?.last !== today || span?.activation_observable !== targetObs;
    rec.harnesses[harness] = {
      since: span?.since ?? today,
      last: span && span.last > today ? span.last : today,
      activation_observable: targetObs,
    };
    for (const raw of names) {
      const id = canonical(raw);
      if (!validId(id)) continue;
      const v = (rec.skills[id] ??= { surfaced_last: null, surfaced_days: 0, activated_last: null, activated_days: 0 });
      const last = activation ? 'activated_last' : 'surfaced_last',
        days = activation ? 'activated_days' : 'surfaced_days';
      if (v[last] && v[last]! >= today) continue;
      v[last] = today;
      v[days]++;
      changed = true;
    }
    const migrate = obj(surfaced) && surfaced.skill_surfaced === 2;
    const persistBoth = migrate || migratedObs;
    if (!changed && !persistBoth && !recovered) return false;
    trim(rec);
    const docs = [
      ...(activation || persistBoth ? [[a, projection(rec, true)] as const] : []),
      ...(!activation || persistBoth ? [[p, projection(rec, false)] as const] : []),
    ] as const;
    const writes = docs.map(([file, doc]) => [file, JSON.stringify(doc) + '\n'] as const);
    if (writes.some(([, text]) => Buffer.byteLength(text) > CAP_BYTES)) return false;
    for (const [file, text] of writes) writeFileAtomic(file as string, text);
    return true;
  } finally {
    await unlink(lock).catch(() => {});
  }
}
export const noteSurfaced = (home: string, names: readonly string[], harness: string, now = new Date(), opts?: NoteSurfacedOptions) =>
  note(home, names, harness, now, false, opts?.observable);
export const noteActivated = (home: string, id: string, harness: string, now = new Date()) =>
  note(home, [id], harness, now, true);
export const dormancyRecorder: DormancyRecorder = { readSync, read, noteSurfaced, noteActivated };
