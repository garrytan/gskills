// The anonymous usage counts. Nothing is written or sent unless choice.json
// says so: a home without that file never sends, whatever its version. The first
// install writes it (telemetry-first.mjs); nothing else turns the counts on.
// docs/telemetry.md lists what is sent; clean() is the only way into a report.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { asksFirst, inTemp, shortLived, standInUrl } from './telemetry-where.mjs';
import { BUN_SAFE_FLAGS, homeCommand, writeJson } from './util.mjs';

const LISTS = JSON.parse(fs.readFileSync(new URL('./telemetry-lists.json', import.meta.url), 'utf8'));
const ENDPOINT = 'https://frugpmstpnojnhfyimgv.supabase.co/functions/v1/gskills-telemetry-ingest';
const DAY_MS = 24 * 3600_000;
const KEEP_DAYS = 7;
const MAX_EVENTS = 50;
const MAX_FILE = 256 * 1024;
const TIMEOUT_MS = 5_000;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION_RE = /^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,5})$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const TAG_RE = /^v(\d+\.\d+\.\d+)$/;
const ON = LISTS.tier;
const CI = ['CI', 'CONTINUOUS_INTEGRATION', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'CIRCLECI', 'JENKINS_URL', 'TEAMCITY_VERSION', 'TF_BUILD', 'BITBUCKET_BUILD_NUMBER', 'CODEBUILD_BUILD_ID'];

const at = (paths, name) => path.join(paths.gskills, 'telemetry', name);
const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const truthy = (v) => !['', '0', 'false', 'no', 'off'].includes(String(v ?? '').trim().toLowerCase());
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const nextMidnight = (ms) => { const d = new Date(ms); d.setHours(24, 0, 0, 0); return d.toISOString(); };
const list = (paths) => { try { return fs.readdirSync(path.join(paths.gskills, 'telemetry')); } catch { return []; } };
const waiting = (paths) => list(paths).filter((n) => /^(events|part-[\w-]+)\.jsonl$/.test(n)).sort().map((n) => at(paths, n));

// The saved choice. Anything missing, unreadable or odd counts as never chosen.
export function readChoice(paths) {
  const c = read(at(paths, 'choice.json'));
  const okay = c?.schema === 1 && ['off', ...ON].includes(c.choice)
    && (c.choice === 'off' || Number.isFinite(Date.parse(c.send_after)))
    && (c.choice !== 'community' || ID_RE.test(c.id ?? ''));
  return okay ? c : null;
}

export function saveChoice(paths, choice, by, nowMs = Date.now()) {
  const prior = readChoice(paths);
  // An ID that was ever sent stays here, so telemetry forget can still name it.
  const id = prior?.id ?? (choice === 'community' ? randomUUID() : null);
  const saved = {
    schema: 1, choice, by, chosen_at: new Date(nowMs).toISOString(),
    ...(choice === 'off' ? {} : { send_after: prior?.choice === choice ? prior.send_after : nextMidnight(nowMs) }),
    ...(id ? { id } : {}),
  };
  writeJson(at(paths, 'choice.json'), saved, 0o600);
  if (prior?.choice !== choice) for (const f of waiting(paths)) fs.rmSync(f, { force: true });
  return saved;
}

// The folder outside any gskills home. An older gskills leaves it behind too.
export const tracesDir = (paths) => path.join(paths.home, '.local', 'state', 'gskills');

// Says that an install GBrain started has not finished yet (from-gbrain.mjs).
export const fromGbrainFile = (paths) => path.join(paths.gskills, 'from-gbrain.json');

// What an uninstall leaves: the choice alone, or off when there was none, so
// the next install can tell that gskills was here before.
export function keepChoice(paths) {
  if (!readChoice(paths)) saveChoice(paths, 'off', 'uninstall');
  fs.rmSync(fromGbrainFile(paths), { force: true });
  // The next install may go to another folder, where this file isn't found.
  if (path.resolve(paths.gskills) !== path.join(path.resolve(paths.home), '.gskills')) {
    fs.mkdirSync(tracesDir(paths), { recursive: true });
    fs.writeFileSync(path.join(tracesDir(paths), 'installed-before'), 'gskills was installed here before, so a new install does not turn on usage counts by itself.\n');
  }
  for (const n of list(paths)) if (n !== 'choice.json') fs.rmSync(at(paths, n), { recursive: true, force: true });
  return at(paths, 'choice.json');
}

// Why this process may not count or send, whatever the choice is.
export function blockedBy(env) {
  if (truthy(env.DO_NOT_TRACK)) return 'DO_NOT_TRACK is set';
  const ci = CI.find((k) => truthy(env[k]));
  if (ci) return ci + ' is set, so this looks like CI';
  if (env.NODE_ENV === 'test') return 'NODE_ENV is test';
  return null;
}

// GSKILLS_TELEMETRY_URL can point only at this machine; tests use it. A home in
// the temp folder never gets the real address.
function endpoint(paths, env) {
  if (env.GSKILLS_TELEMETRY_URL !== undefined) return standInUrl(env);
  return inTemp(paths.gskills) ? null : ENDPOINT;
}

// Counts that a first install turned on, and nobody asked for, stop where they
// would not have started: this home may have moved since.
function moved(paths, env, choice) {
  if (choice.by !== 'install') return null;
  if (asksFirst()) return 'this computer\'s time zone is one where gskills asks first, and nobody said yes';
  return shortLived(paths, env) ? 'this looks like a container or a machine that is rebuilt each time' : null;
}

const active = (paths, env) => { const c = readChoice(paths); return c && c.choice !== 'off' && !blockedBy(env) && !moved(paths, env, c) ? c : null; };

export const installedVersion = (paths) => { const s = read(paths.receipt)?.source; return s?.kind === 'release' ? TAG_RE.exec(s.tag ?? '')?.[1] ?? null : null; };
export const installedCommit = (paths) => read(paths.receipt)?.source?.commit ?? null;

const pick = (name, v) => (LISTS[name].includes(v) ? v : null);
const version = (v) => (typeof v === 'string' && VERSION_RE.test(v) ? v : null);

// Rebuilds an event from the fixed lists, so nothing else can be in it. Skill
// events hold one name here; buildReport adds them up.
function clean(e) {
  const event = pick('event', e?.event);
  if (!event || !DAY_RE.test(e.day ?? '')) return null;
  const out = { day: e.day, version: version(e.version), event };
  if (event === 'skills') { const skill = pick('skills', e.skill); return skill && { ...out, skill }; }
  if (event === 'doctor') { const result = pick('result', e.result); return result && { ...out, result }; }
  if (typeof e.ok !== 'boolean') return null;
  return event === 'update' ? { ...out, ok: e.ok, from: version(e.from), to: version(e.to) } : { ...out, ok: e.ok };
}

// Notes one event for the next report. Never throws, and does nothing unless
// the person's choice is on.
export function count(paths, env, event, nowMs = Date.now()) {
  try {
    if (!active(paths, env)) return false;
    const e = clean({ version: installedVersion(paths), ...event, day: utcDay(nowMs) });
    const file = at(paths, 'events.jsonl');
    if (!e || (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_FILE) return false;
    fs.appendFileSync(file, JSON.stringify(e) + '\n', { mode: 0o600 });
    return true;
  } catch { return false; }
}

// A built-in skill counts when this install put it there: a skill of the
// person's own that happens to have the same name doesn't.
export function countSkill(paths, env, name) {
  if (!active(paths, env) || !LISTS.skills.includes(name)) return false;
  return ['installed', 'kept'].includes(read(paths.receipt)?.skills?.[name]?.status) && count(paths, env, { event: 'skills', skill: name });
}

function buildReport(paths, choice, nowMs, files = waiting(paths)) {
  const events = new Map();
  for (const file of files) {
    let lines = [];
    try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch {}
    for (const line of lines) {
      let e = null;
      try { e = clean(JSON.parse(line)); } catch {}
      const age = e ? nowMs - Date.parse(e.day + 'T00:00:00Z') : NaN;
      if (!(age >= -DAY_MS && age <= (KEEP_DAYS + 1) * DAY_MS)) continue;
      const { skill, ...rest } = e;
      const key = skill ? 'skills ' + e.day + ' ' + e.version : e.event === 'doctor' ? 'doctor ' + e.day : 'n' + events.size;
      const prior = events.get(key);
      if (skill) events.set(key, { ...rest, counts: { ...prior?.counts, [skill]: Math.min((prior?.counts[skill] ?? 0) + 1, 10_000) } });
      else events.set(key, rest);
    }
  }
  if (!events.size) return null;
  return {
    v: 1,
    tier: choice.choice,
    ...(choice.choice === 'community' ? { id: choice.id } : {}),
    os: pick('os', process.platform) ?? 'other',
    arch: pick('arch', process.arch) ?? 'other',
    events: [...events.values()].slice(-MAX_EVENTS),
  };
}

const attempts = (paths) => list(paths).filter((n) => n.startsWith('attempt-')).map((name) => ({ name, at: Date.parse(read(at(paths, name))?.at) || fs.statSync(at(paths, name), { throwIfNoEntry: false })?.mtimeMs || 0 }));

// Why nothing would be sent right now, or null when a report is due.
function holds(paths, env, nowMs = Date.now()) {
  const choice = readChoice(paths);
  if (!choice) return 'nobody turned the counts on';
  if (choice.choice === 'off') return 'usage counts are off';
  const why = blockedBy(env) ?? moved(paths, env, choice);
  if (why) return why;
  if (!endpoint(paths, env)) return env.GSKILLS_TELEMETRY_URL !== undefined ? 'GSKILLS_TELEMETRY_URL is set, and it is not an address on this machine' : 'this gskills home is in a temporary folder';
  if (nowMs < Date.parse(choice.send_after)) return 'the first counts go out after ' + new Date(choice.send_after).toLocaleString();
  if (attempts(paths).some((a) => Math.abs(nowMs - a.at) < DAY_MS)) return 'gskills already tried in the last 24 hours';
  if (!waiting(paths).length) return 'there is nothing to send yet';
  return null;
}

// Starts a report in a process of its own when one is due, and returns at once.
export function startSend(paths, env) {
  try {
    const cli = path.join(paths.app, 'lib', 'install', 'cli.mjs');
    if (holds(paths, env) || !fs.existsSync(cli)) return false;
    const child = spawn(process.execPath, [...(process.versions.bun ? BUN_SAFE_FLAGS : []), cli, 'telemetry', '--background'], { detached: true, stdio: 'ignore', windowsHide: true, cwd: paths.gskills, env: { ...env, GSKILLS_HOME: paths.gskills } });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { return false; }
}

const post = (url, body) => fetch(url, { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'Content-Type': 'application/json', 'User-Agent': 'gskills' } });

// Sends at most one report a day. The day is claimed with a new file before
// anything else, so two processes can't both send, and a failure waits a day.
export async function send(paths, env, nowMs = Date.now()) {
  if (holds(paths, env, nowMs)) return false;
  const before = readChoice(paths);
  // Another process may be sending: it renames the counts, so only the files
  // that were read here may go, never one that turned up since.
  const seen = waiting(paths);
  if (!buildReport(paths, before, nowMs, seen)) {
    for (const f of seen) fs.rmSync(f, { force: true });
    return false;
  }
  for (const a of attempts(paths)) if (Math.abs(nowMs - a.at) >= 3 * DAY_MS) fs.rmSync(at(paths, a.name), { force: true });
  try {
    fs.writeFileSync(at(paths, 'attempt-' + utcDay(nowMs) + '.json'), JSON.stringify({ at: new Date(nowMs).toISOString() }) + '\n', { flag: 'wx', mode: 0o600 });
  } catch { return false; }
  try { fs.renameSync(at(paths, 'events.jsonl'), at(paths, 'part-' + nowMs + '-' + process.pid + '.jsonl')); } catch {}
  const files = waiting(paths).filter((f) => !f.endsWith('events.jsonl'));
  const report = buildReport(paths, before, nowMs, files);
  const url = endpoint(paths, env);
  if (!report || !url) return false;
  const body = JSON.stringify(report);
  const log = (outcome) => writeJson(at(paths, 'sent.json'), [...(read(at(paths, 'sent.json')) ?? []).filter((x) => x.at !== new Date(nowMs).toISOString()), { at: new Date(nowMs).toISOString(), outcome, body }].slice(-10), 0o600);
  log('sending');
  const now = active(paths, env);
  if (now?.choice !== before.choice || now.id !== before.id) { log('not sent: the choice changed'); return false; }
  let status = 0;
  try {
    const res = await post(url, body);
    status = res.status;
    await res.arrayBuffer().catch(() => {});
  } catch {}
  const done = status >= 200 && status < 300;
  if (done || status === 400 || status === 413) for (const f of files) fs.rmSync(f, { force: true });
  log(done ? 'sent' : status ? 'the server answered ' + status : 'no answer');
  return done;
}

const SAYS = {
  off: 'Usage counts are off. gskills counts and sends nothing.',
  anonymous: 'Usage counts are on, without your name or any ID.',
  community: 'Usage counts are on, with a random ID for this install.',
};

async function forget(paths, env, log, json) {
  const prior = readChoice(paths);
  const last = prior?.id ? Math.max(0, ...attempts(paths).map((a) => a.at)) : 0;
  saveChoice(paths, 'off', 'user');
  if (!prior?.id) {
    const text = 'Usage counts are off now. What was sent without an ID can\'t be told apart from what others sent, so it can\'t be picked out. It is deleted after 90 days.';
    log(json ? JSON.stringify({ telemetry: { schema_version: 1, choice: 'off', forgotten: false, reason: 'no_id' } }) : text);
    return 0;
  }
  const url = blockedBy({ ...env, DO_NOT_TRACK: '' }) ? null : endpoint(paths, env);
  const since = Date.now() - last;
  if (url && since >= 0 && since < 2 * TIMEOUT_MS) await new Promise((r) => { setTimeout(r, 2 * TIMEOUT_MS - since); });
  let ok = false;
  if (url) { try { ok = (await post(url, JSON.stringify({ forget: prior.id }))).status === 200; } catch {} }
  if (!ok) throw new GskillsError('GSKILLS_TELEMETRY_FORGET_FAILED', 'Usage counts are off now, but the server did not confirm that it deleted what this install sent.', { fix: homeCommand(paths, env, 'telemetry forget') + '   (once you are online). Without it, everything is deleted after 90 days' });
  fs.rmSync(at(paths, 'sent.json'), { force: true });
  const { id: _id, ...rest } = readChoice(paths);
  writeJson(at(paths, 'choice.json'), rest, 0o600);
  log(json ? JSON.stringify({ telemetry: { schema_version: 1, choice: 'off', forgotten: true } }) : 'Usage counts are off now, and everything this install sent is deleted from the server.');
  return 0;
}

export async function telemetryCommand(args, { paths, env, json, log }) {
  if (args[0] === '--background') { await send(paths, env); return 0; }
  const word = args[0] ?? 'show';
  if (args.length > 1 || !['show', 'forget', 'off', ...ON].includes(word)) throw new GskillsError('GSKILLS_USAGE', 'gskills telemetry takes one of: off, anonymous, community, show, forget.', { fix: 'gskills telemetry show' });
  if (word === 'forget') return await forget(paths, env, log, json);
  if (word !== 'show') {
    if (word !== 'off' && !fs.existsSync(paths.state)) throw new GskillsError('GSKILLS_NOT_INSTALLED', 'gskills is not installed for this user (' + paths.state + ' is missing).', { fix: 'Run install.mjs from a gskills checkout.' });
    saveChoice(paths, word, 'user');
  }
  const saved = readChoice(paths);
  const choice = saved?.choice ?? 'off';
  const sent = (Array.isArray(read(at(paths, 'sent.json'))) ? read(at(paths, 'sent.json')) : []).at(-1) ?? null;
  const next = choice === 'off' ? null : buildReport(paths, saved, Date.now());
  const why = holds(paths, env);
  if (json) {
    log(JSON.stringify({ telemetry: { schema_version: 1, choice, chosen_by: saved?.by ?? null, waits_because: why, last_sent: sent, next } }));
    return 0;
  }
  const cmd = (sub) => homeCommand(paths, env, 'telemetry ' + sub);
  log(SAYS[choice]);
  if (word === 'show') {
    if (sent) log('Last report, ' + sent.at + ' (' + sent.outcome + '):\n  ' + sent.body);
    else log('Nothing has been sent from here.');
    if (next) log('Next report so far:\n  ' + JSON.stringify(next));
    if (choice !== 'off' && why) log('Nothing goes out now: ' + why + '.');
  } else if (choice !== 'off') {
    log('  At most one report a day goes out: whether installs, updates and checks worked, which of gskills\' own skills were used, your gskills version and your kind of system.');
    if (why) log('  Nothing goes out now: ' + why + '.');
  }
  log(choice === 'off' ? '  Turn them on: ' + cmd('anonymous') : '  Turn them off: ' + cmd('off') + '    See what is sent: ' + cmd('show'));
  return 0;
}
