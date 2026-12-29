// The install GBrain starts when it connects an agent for the first time:
//   install.mjs --from-gbrain <new|upgrade> --harness <list> --usage-counts <on|ask|off> [--time-limit <seconds>]
// Standard output gets one JSON document, whatever happens. The install itself
// runs in a process of its own, which this one stops when the time is up.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { harnessLabel } from './harnesses.mjs';
import { unfinishedInstall } from './install-run.mjs';
import { installFiles, MANIFEST_NAME } from './manifest.mjs';
import { isWithdrawn, releaseOrigin, remoteTags } from './release.mjs';
import { firstCounts, neverHere } from './telemetry-first.mjs';
import { count, fromGbrainFile, readChoice, saveChoice } from './telemetry.mjs';
import { BUN_SAFE_FLAGS, cleanVersion, gskillsPaths, homeCommand, readJson, runsThisHome, sha256, shellQuote, writeJson } from './util.mjs';

const SELF = fileURLToPath(import.meta.url);
const PROGRAMS = ['claude-code', 'codex'];
const EXIT = { installed: 0, current: 10, skipped: 11, failed: 1 };
const DAY_MS = 24 * 3600_000;
const and = (list) => list.map(harnessLabel).join(' and ');

function parse(argv) {
  const o = { who: null, harness: null, counts: 'off', limit: 45 };
  const wrong = (what) => { throw Object.assign(new Error(what), { usage: true }); };
  const one = (flag, value, allowed) => (allowed.includes(value) ? value : wrong(flag + ' takes ' + allowed.join(', ') + (value === undefined ? '.' : ', not "' + value + '".')));
  for (let i = 0; i < argv.length; i++) {
    const [flag, ...rest] = argv[i].split('=');
    const value = () => (rest.length ? rest.join('=') : argv[++i]);
    if (flag === '--from-gbrain') o.who = one(flag, value(), ['new', 'upgrade']);
    else if (flag === '--usage-counts') o.counts = one(flag, value(), ['on', 'ask', 'off']);
    else if (flag === '--harness') o.harness = [...new Set((value() ?? '').split(',').map((h) => one(flag, h.trim(), PROGRAMS)))];
    else if (flag === '--time-limit') {
      const v = value();
      o.limit = /^\d{1,3}$/.test(v ?? '') && +v >= 5 && +v <= 600 ? +v : wrong('--time-limit takes whole seconds from 5 to 600.');
    } else wrong('"' + argv[i] + '" doesn\'t go with --from-gbrain.');
  }
  if (!o.harness) wrong('--from-gbrain needs --harness with ' + PROGRAMS.join(', ') + ' or both.');
  return o;
}

// The release this folder says it is, once every file is byte for byte what
// its manifest lists and nothing else is there.
function checkedRelease(srcDir) {
  const changed = (what) => Object.assign(new Error('The unpacked files are not the release they should be: ' + what + '. Nothing was installed.'), { code: 'GSKILLS_RELEASE_DIGEST_MISMATCH', fix: 'Download the archive again and check its SHA-256.' });
  let raw;
  let manifest;
  let want;
  try {
    raw = fs.readFileSync(path.join(srcDir, MANIFEST_NAME));
    manifest = JSON.parse(raw);
    want = new Map(installFiles(manifest).map((f) => [f.path, f]));
  } catch { throw changed(MANIFEST_NAME + ' is missing or unreadable'); }
  if (!/^v\d+\.\d+\.\d+$/.test(manifest.tag ?? '') || !/^[0-9a-f]{40}$/.test(manifest.commit ?? '')) throw changed(MANIFEST_NAME + ' names no release');
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const at = rel + e.name;
      if (e.isDirectory()) { walk(path.join(dir, e.name), at + '/'); continue; }
      if (at === MANIFEST_NAME && e.isFile()) continue;
      const f = want.get(at);
      if (!f || !e.isFile()) throw changed(at + ' doesn\'t belong there');
      const full = path.join(dir, e.name);
      if (sha256(fs.readFileSync(full)) !== f.sha256) throw changed(at + ' differs');
      if (((fs.statSync(full).mode & 0o111) !== 0) !== f.executable) throw changed(at + ' has another file mode');
      want.delete(at);
    }
  };
  walk(srcDir, '');
  if (want.size) throw changed(want.keys().next().value + ' is missing');
  return { tag: manifest.tag, commit: manifest.commit, manifest_sha256: sha256(raw) };
}

// Runs the installer in a process group of its own and ends the whole group at
// the deadline, or when this process is told to stop.
function runChild(args, env, deadline) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...(process.versions.bun ? BUN_SAFE_FLAGS : []), SELF, ...args], { env, detached: true, stdio: ['ignore', 2, 'pipe'] });
    let tail = '';
    let stopped = null;
    const kill = (signal) => { try { process.kill(-child.pid, signal); } catch {} };
    const stop = (why) => {
      if (stopped) return;
      stopped = why;
      kill('SIGTERM');
      setTimeout(() => { kill('SIGKILL'); done(null); }, 1000);
    };
    const timer = setTimeout(() => stop('time'), Math.max(0, deadline - Date.now()));
    const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
    const onSignal = () => stop('signal');
    for (const s of signals) process.on(s, onSignal);
    let over = false;
    const done = (code) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      for (const s of signals) process.off(s, onSignal);
      child.stderr.destroy();
      resolve({ code, stopped, tail });
    };
    child.stderr.on('data', (d) => { tail = (tail + d).slice(-64_000); process.stderr.write(d); });
    child.on('error', (e) => { tail += e.message; done(null); });
    child.on('close', (code) => { if (!stopped) done(code); });
    // A process the installer left behind can hold the pipe open.
    child.on('exit', (code) => { if (!stopped) setTimeout(() => done(code), 500); });
  });
}

const lastDay = (ms) => ms > Date.now() - DAY_MS && ms < Date.now() + 60_000;

// Whether a GBrain folder and what is in it, two levels deep, are all from the
// last day. A brain keeps the date it was made in a file on the second level,
// where PGlite writes the seconds since 1970 as if they were milliseconds. On a
// Mac that moves the file's birth date back with it.
function allNew(dir, depth = 2) {
  const st = fs.statSync(dir);
  const real = (ms) => (ms < 1e11 ? ms * 1000 : ms);
  if (!lastDay(real(st.mtimeMs)) || !lastDay(real(st.birthtimeMs || st.mtimeMs))) return false;
  return !depth || !st.isDirectory() || fs.readdirSync(dir).every((n) => allNew(path.join(dir, n), depth - 1));
}

// Whether GBrain itself is new here, by what it left on disk. An older install
// has files from before today, whatever the caller says, also when this call is
// for a second brain in another folder.
function gbrainIsNew(paths, env, counts) {
  try {
    if (/^(0|off|false|no)$/i.test((env.GBRAIN_TELEMETRY ?? '').trim())) return false;
    const first = path.join(paths.home, '.gbrain');
    if (!allNew(paths.gbrainDir) || (fs.lstatSync(first, { throwIfNoEntry: false }) && !allNew(first))) return false;
    const settings = readJson(path.join(paths.gbrainDir, 'telemetry', 'settings.json'), null);
    if (!settings || counts !== 'on') return true;
    return ['anonymous', 'community'].includes(settings.tier) && lastDay(Date.parse(settings.default_on_at));
  } catch { return false; }
}

function uninstallCommand(paths, env) {
  const wrapper = path.join(paths.bunBin, 'gskills');
  const command = homeCommand(paths, env, 'uninstall');
  return command !== 'gskills uninstall' && runsThisHome(paths, wrapper) ? shellQuote(wrapper) + ' uninstall' : command;
}

const next = (list) => list.map((h) => 'Start a new ' + harnessLabel(h) + ' session to load the skills.' + (h === 'codex' ? ' Then approve GSkills\' hooks once with /hooks.' : ''));

function childEnv(env) {
  const out = { ...env, GSKILLS_INSTALLING: '1' };
  if (path.isAbsolute(env.GBRAIN_BIN ?? '')) out.PATH = path.dirname(env.GBRAIN_BIN) + path.delimiter + (env.PATH ?? '');
  return out;
}

// What went wrong in the installer's process, or null.
function failure(r, o) {
  if (r.stopped) return { code: 'GSKILLS_FROM_GBRAIN_STOPPED', message: r.stopped === 'time' ? 'The install was stopped after ' + o.limit + ' seconds.' : 'The install was told to stop.', fix: 'Start the same install again; it finishes the job.' };
  if (r.code === 0) return null;
  try {
    const { code, message, fix = null } = JSON.parse(r.tail.split('\n').reverse().find((l) => l.startsWith('{"error"'))).error;
    return { code, message, fix };
  } catch { return { code: 'GSKILLS_UNEXPECTED', message: 'The installer ended without saying why.', fix: 'Start the same install again.' }; }
}

async function answer(argv, { srcDir, env, started }) {
  const o = parse(argv);
  const caller = process.ppid;
  const paths = gskillsPaths(env);
  const skipped = (reason, message) => ({ status: 'skipped', reason, message });
  if (env.GSKILLS_INSTALLING) return skipped('called_by_gskills', 'GSkills is already being installed.');
  if (process.platform === 'win32') return skipped('unsupported_system', 'GSkills doesn\'t come with GBrain on Windows yet.');
  const release = checkedRelease(srcDir);
  const about = { version: cleanVersion(release.tag), commit: release.commit };
  const marker = fromGbrainFile(paths);

  const state = readJson(paths.state, null);
  const unfinished = unfinishedInstall(paths);
  const adding = readJson(marker, null)?.adding ?? [];
  // What GBrain passes when somebody asks for GSkills by name.
  const asked = o.who === 'upgrade' && o.counts === 'off';
  if (state && (!unfinished || adding.length)) {
    const active = Object.keys(state.harnesses ?? {}).filter((h) => state.harnesses[h]?.status !== 'failed');
    const source = readJson(paths.receipt, null)?.source;
    const installed = { version: source?.kind === 'release' ? cleanVersion(source.tag) : null, commit: source?.commit ?? null, programs: active, skills: Object.keys(state.skills ?? {}).length };
    const missing = [...new Set([...o.harness.filter((h) => !active.includes(h)), ...(unfinished ? adding : [])])];
    if (!missing.length) {
      fs.rmSync(marker, { force: true });
      return { ...installed, status: 'current', message: 'GSkills is already installed for ' + and(o.harness) + '.' };
    }
    const all = [...new Set([...active, ...missing])].join(',');
    // Somebody asked for it: the installed gskills adds the program itself, at
    // the version, level and sets it has. The usage counts are not touched.
    if (!asked || !fs.existsSync(path.join(paths.app, 'lib', 'install', 'from-gbrain.mjs'))) {
      fs.rmSync(marker, { force: true });
      return { ...installed, ...skipped('other_program', 'GSkills is installed, but not for ' + and(missing) + '. To add it, run this from a gskills checkout: install.mjs --harness ' + all) };
    }
    writeJson(marker, { schema_version: 1, adding: missing, started_at: new Date(started).toISOString() }, 0o600);
    const error = failure(await runChild(['--harness', all, '--yes', '--quiet', '--json'], { ...childEnv(env), GSKILLS_FROM_GBRAIN_CHILD: JSON.stringify({ app: paths.app }) }, started + o.limit * 1000), o);
    if (error) return { ...installed, status: 'failed', message: 'GSkills was not added to ' + and(missing) + ': ' + error.message, error };
    fs.rmSync(marker, { force: true });
    return { ...installed, status: 'installed', programs: missing, message: 'GSkills added to ' + and(missing) + ': ' + installed.skills + ' skills. Remove it there: ' + uninstallCommand(paths, env) + ' --harness ' + missing.join(','), next: next(missing) };
  }
  if (!neverHere(paths, env) && !fs.existsSync(marker) && (!asked || state || unfinished)) return { ...about, ...skipped('earlier_gskills', 'GSkills was on this computer before, so it was left as it is.') };

  const origin = releaseOrigin(null, env);
  let withdrawn = false;
  try { withdrawn = isWithdrawn(remoteTags(origin, { ...env, GSKILLS_FETCH_TIMEOUT_MS: '5000' }, release.tag), release); } catch {}
  if (withdrawn) return { ...about, ...skipped('withdrawn', 'This GSkills version was called back, so it was not installed.') };

  // "Off" is saved before anything else, so an install that stops anywhere, and
  // every later one, finds that answer. Another call may have come this far
  // while this one waited: only the one that finds nothing at all and makes the
  // marker can turn the counts on, and each of the others takes that away again.
  const wantsCounts = neverHere(paths, env) && o.who === 'new' && o.counts !== 'off' && gbrainIsNew(paths, env, o.counts);
  let mine = true;
  fs.mkdirSync(paths.gskills, { recursive: true });
  try { fs.closeSync(fs.openSync(marker, 'wx', 0o600)); } catch (e) { if (e.code !== 'EEXIST') throw e; mine = false; }
  writeJson(marker, { schema_version: 1, tag: release.tag, started_at: new Date(started).toISOString() }, 0o600);
  const before = readChoice(paths);
  const off = before && before.choice !== 'off' ? before : saveChoice(paths, 'off', before?.by ?? 'install');

  const args = ['--harness', o.harness.join(','), '--level', '0', '--yes', '--quiet', '--json', '--install-profile', 'gbrain'];
  const r = await runChild(args, { ...childEnv(env), GSKILLS_FROM_GBRAIN_CHILD: JSON.stringify({ release: { kind: 'release', origin, ...release, commit_pinned: false } }) }, started + o.limit * 1000);
  const programs = { ...about, programs: o.harness, usage_counts: { state: 'off', text: null, agent: null } };
  const error = failure(r, o);
  if (error) return { ...programs, status: 'failed', message: 'GSkills was not installed: ' + error.message, error };
  const skills = Object.keys(readJson(paths.state).skills).length;
  // Without GBrain nobody shows the notice about the counts, so they stay off.
  if (process.ppid === caller && wantsCounts && mine && !before && readChoice(paths)?.chosen_at === off.chosen_at) {
    programs.usage_counts = firstCounts(paths, env, o.counts);
    count(paths, env, { event: 'install', ok: true });
  }
  fs.rmSync(marker, { force: true });
  return {
    ...programs, status: 'installed', skills,
    message: 'GSkills added: ' + skills + ' skills for ' + and(o.harness) + '. Remove: ' + uninstallCommand(paths, env),
    next: next(o.harness),
  };
}

export async function fromGbrain(argv, { srcDir, env = process.env, started = Date.now() }) {
  let a;
  try { a = await answer(argv, { srcDir, env, started }); } catch (e) {
    const message = e?.message ?? String(e);
    a = { status: 'failed', message: (e?.usage ? 'GBrain called GSkills the wrong way: ' : 'GSkills was not installed: ') + message, error: { code: e?.usage ? 'GSKILLS_USAGE' : e?.code ?? 'GSKILLS_UNEXPECTED', message, fix: e?.fix ?? null } };
  }
  const doc = { schema_version: 1, product: 'gskills', status: a.status, reason: null, message: '', version: null, commit: null, programs: [], skills: null, usage_counts: null, next: [], seconds: Math.round((Date.now() - started) / 100) / 10, error: null };
  process.stdout.write(JSON.stringify({ ...doc, ...a }) + '\n');
  return a.error?.code === 'GSKILLS_USAGE' && !a.commit ? 2 : EXIT[a.status];
}

// The installer itself, started by runChild.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF)) {
  const { GSKILLS_FROM_GBRAIN_CHILD: how, ...env } = process.env;
  const { app, release } = JSON.parse(how);
  const { install } = await import(app ? pathToFileURL(path.join(app, 'lib', 'install', 'main.mjs')).href : './main.mjs');
  process.exitCode = await install(process.argv.slice(2), app ? { srcDir: app, env, fromInstalled: true } : { srcDir: path.resolve(path.dirname(SELF), '..', '..'), env, release });
}
