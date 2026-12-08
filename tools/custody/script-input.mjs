// Skills that ship scripts: what a skill says its script reads, and the check
// that a job's fixtures are input the script parses. A skill with a scripts/
// folder declares one script in script-input.json beside its contract lines
// (cases/<skill>/), never in the skill folder, which is what is tested: how to
// run it on a file or folder in a task's work folder, which work-folder paths
// are its input, and what in its JSON output shows that it read something. The
// declaration's plain description and its sample input are what the writer is
// told; nothing else about the script reaches a model. The check runs each
// job's setup and then the script on what the setup left, in the pinned
// runner's trial image with no network and no provider key, the way the
// controls run (controls.mjs). Only one word per job comes back: fed, none or
// unread.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURE_PATH } from './author.mjs';
import { writeTaskFiles } from './controls.mjs';
import { CustodyError, fail, sha256 } from './paths.mjs';

// The share of a script skill's sealed scored jobs that must hand its script
// input it reads. It is set here only, and each set's manifest records it.
export const SCRIPT_SHARE = 0.5;
export const DECLARATION = 'script-input.json';
const KEYS = ['version', 'script', 'args', 'input', 'exit', 'parsed', 'about', 'sample', 'sample_setup'];
const PLACEHOLDERS = ['{input}', '{dir}', '{out}'];
const JSON_PATH = /^(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)?$/;
const GLOB = /^(?!\/)(?!(?:.*\/)?\.{1,2}(?:\/|$))[A-Za-z0-9._*?/-]{1,200}$/;
const MAX_SAMPLE = 64 * 1024;
const MAX_DECLARATION = 256 * 1024;
const MAX_COPY = 16 * 1024 * 1024;
// Bounds on one job's check: each run of the script, the runs per job, the
// bytes of output read from a run, and each of the setup and probe containers.
const LIMITS = { runMs: 10_000, maxRuns: 10, maxBytes: 1024 * 1024 };
const STEP_MS = 120_000;

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;

// A work-folder glob as a regular expression: ** crosses folders, * and ?
// don't.
export function globRe(g) {
  return new RegExp('^' + g.split(/(\*\*\/|\*\*|\*|\?)/).map((t) => (t === '**/' ? '(?:.*/)?' : t === '**' ? '.*' : t === '*' ? '[^/]*' : t === '?' ? '[^/]' : t.replace(/[.+^$\{}()|[\]\\]/g, '\\$&'))).join('') + '$');
}

// Every file under dir with its size, symlinks left out, or null when the
// folder doesn't exist or is a symlink.
function files(dir) {
  if (!dir || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push({ p, size: fs.statSync(p).size });
    }
  };
  walk(dir);
  return out;
}

function valid(d, skillDir) {
  if (!isObj(d) || Object.keys(d).some((k) => !KEYS.includes(k)) || d.version !== 1) return false;
  if (!isText(d.script, 200) || !d.script.startsWith('scripts/') || !FIXTURE_PATH.test(d.script)) return false;
  if (!fs.lstatSync(path.join(skillDir, d.script), { throwIfNoEntry: false })?.isFile()) return false;
  if (!Array.isArray(d.args) || d.args.length > 20 || !d.args.every((a) => isText(a, 200) && (a.match(/\{[^}]*\}/g) ?? []).every((p) => PLACEHOLDERS.includes(p)))) return false;
  if (!d.args.some((a) => a.includes('{input}') || a.includes('{dir}'))) return false;
  const input = [d.input].flat();
  if (!input.length || input.length > 10 || !input.every((g) => typeof g === 'string' && GLOB.test(g) && !g.includes('***') && (g.match(/\*+/g) ?? []).length <= 3)) return false;
  if (d.exit !== undefined && !(Array.isArray(d.exit) && d.exit.length > 0 && d.exit.length <= 10 && d.exit.every((n) => Number.isInteger(n) && n >= 0 && n <= 255))) return false;
  const p = d.parsed;
  if (!isObj(p) || Object.keys(p).some((k) => k !== 'json' && k !== 'where') || typeof p.json !== 'string' || !JSON_PATH.test(p.json)) return false;
  if (p.where !== undefined && !(isText(p.where, 200) && JSON_PATH.test(p.where))) return false;
  if (!isText(d.about, 2000) || !isObj(d.sample)) return false;
  if (d.sample_setup !== undefined && !isText(d.sample_setup, 1000)) return false;
  const sample = Object.entries(d.sample);
  if (!sample.length || sample.length > 10 || !sample.every(([k, v]) => FIXTURE_PATH.test(k) && typeof v === 'string')) return false;
  if (sample.reduce((n, [, v]) => n + Buffer.byteLength(v), 0) > MAX_SAMPLE) return false;
  return sample.some(([k]) => input.some((g) => globRe(g).test(k)));
}

// The skill's declaration, read from file, or null for a skill that ships no
// scripts and has no declaration. A declaration beside a skill folder with no
// scripts/ (a SKILL.md copied out of its folder, say) stops authoring with
// SCRIPT_INPUT_BAD, so a declared skill is never authored without the check,
// and so does a scripts/ folder that is a symlink, or a skill whose folder in
// this repository's skills/ has scripts/ while --skill-file is read elsewhere.
// A skill with any file under scripts/ and no declaration stops authoring with
// SCRIPT_INPUT_UNDECLARED; one whose declaration is malformed,
// names a script that isn't a file of the skill, has a sample its own globs
// don't match, or is too large to read or copy stops it with SCRIPT_INPUT_BAD.
export function loadScriptInput(skillDir, file, skill) {
  try {
    return readScriptInput(skillDir, file, skill);
  } catch (e) {
    if (e instanceof CustodyError) throw e;
    fail('SCRIPT_INPUT_BAD');
  }
}

function readScriptInput(skillDir, file, skill) {
  if (fs.lstatSync(path.join(skillDir, 'scripts'), { throwIfNoEntry: false })?.isSymbolicLink()) fail('SCRIPT_INPUT_BAD');
  const own = skill && path.join(REPO_SKILLS, skill);
  if (own && fs.lstatSync(path.join(own, 'scripts'), { throwIfNoEntry: false }) && fs.realpathSync(own) !== fs.realpathSync(skillDir)) fail('SCRIPT_INPUT_BAD');
  const st = file && fs.lstatSync(file, { throwIfNoEntry: false });
  if (!files(path.join(skillDir, 'scripts'))?.length) {
    if (st) fail('SCRIPT_INPUT_BAD');
    return null;
  }
  if (!st) fail('SCRIPT_INPUT_UNDECLARED');
  if (!st.isFile() || st.size > MAX_DECLARATION) fail('SCRIPT_INPUT_BAD');
  const text = fs.readFileSync(file, 'utf8');
  let d;
  try {
    d = JSON.parse(text);
  } catch {
    fail('SCRIPT_INPUT_BAD');
  }
  if (!valid(d, skillDir)) fail('SCRIPT_INPUT_BAD');
  if ([...files(skillDir), ...(files(libOf(skillDir)) ?? [])].reduce((n, f) => n + f.size, 0) > MAX_COPY) fail('SCRIPT_INPUT_BAD');
  return { script: d.script, args: d.args, input: [d.input].flat(), exit: d.exit ?? [0], parsed: d.parsed, about: d.about, sample: d.sample, sampleSetup: d.sample_setup, sha256: sha256(text), skillDir };
}

const REPO_SKILLS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills');

// The repository's lib/, which a skill's scripts may import, for a skill
// folder that sits in a skills/ folder; null for one anywhere else.
const libOf = (skillDir) => (path.basename(path.dirname(path.resolve(skillDir))) === 'skills' ? path.join(skillDir, '..', '..', 'lib') : null);

// What the writer is told about the script, from the declaration only.
export function writerNote(s) {
  return 'SCRIPT INPUT:\nThis skill ships the script ' + s.script + '. ' + s.about + '\nWhen a job gives the agent input for this script, its setup must leave that input in the work folder at a path matching ' + s.input.map((g) => JSON.stringify(g)).join(' or ') + ', written exactly in the format of this example, which the script reads (work-folder path: file text):\n' + JSON.stringify(s.sample, null, 2) + '\nWrite new content in that format; a job whose file repeats the example is thrown away.' + (s.sampleSetup ? '\nThe example is input only after these shell commands have run in the work folder, so a job\'s setup must do the same after writing its files:\n' + s.sampleSetup : '') + "\nHand the script such input in most jobs: at least " + Math.round(SCRIPT_SHARE * 100) + "% of the jobs in a set must, and a job whose input the script can't read stays in the set but doesn't count toward that share.";
}

// Runs in the trial image under bun, once per job, after the job's setup: the
// script on every work-folder file its globs match (or the folder holding it),
// up to maxRuns distinct runs. Exits 0 when a run exits with an allowed code
// and prints JSON whose value at parsed.json is something (a non-empty list,
// with an entry whose parsed.where is something when that is given; a number
// above 0; a non-empty string or object; true), 10 when nothing matched in a
// work folder it read whole, and 11 otherwise. Each run starts in a fresh
// folder of its own, so no file the setup wrote (a bunfig.toml or .env, say)
// can change how bun runs the script.
const PROBE = [
  'import { spawnSync } from "node:child_process";',
  'import { mkdtempSync, readdirSync, readFileSync } from "node:fs";',
  'import { dirname, join } from "node:path";',
  'const globRe = ' + globRe.toString() + ';',
  'const [checkFile, tasks, work, outRoot] = process.argv.slice(2);',
  'const c = JSON.parse(readFileSync(checkFile, "utf8"));',
  'const res = c.input.map(globRe);',
  'const found = [];',
  'let cut = false;',
  'const walk = (d, rel, depth) => {',
  '  if (depth > 12 || found.length >= 5000) { cut = true; return; }',
  '  let es;',
  '  try { es = readdirSync(d, { withFileTypes: true }); } catch { cut = true; return; }',
  '  for (const e of es.sort((a, b) => (a.name < b.name ? -1 : 1))) {',
  '    const r = rel ? rel + "/" + e.name : e.name;',
  '    if (e.isDirectory()) walk(join(d, e.name), r, depth + 1);',
  '    else if (e.isFile()) found.push(r);',
  '  }',
  '};',
  'walk(work, "", 0);',
  'const matches = found.filter((f) => res.some((re) => re.test(f)));',
  'if (!matches.length) process.exit(cut ? 11 : 10);',
  'const get = (v, p) => (p ? p.split(".") : []).reduce((x, k) => (x !== null && typeof x === "object" ? x[k] : undefined), v);',
  'const some = (v) => (Array.isArray(v) ? v.length > 0 : typeof v === "number" ? v > 0 : typeof v === "string" ? v.length > 0 : typeof v === "boolean" ? v : v !== null && typeof v === "object" && Object.keys(v).length > 0);',
  'const parse = (s) => { const t = String(s).trim(); for (const x of [t, t.split("\\n").filter(Boolean).at(-1) ?? ""]) { try { return { v: JSON.parse(x) }; } catch {} } return null; };',
  'const runs = new Set();',
  'for (const m of matches) {',
  '  const file = join(work, m);',
  '  const args = c.args.map((a) => a.replaceAll("{input}", file).replaceAll("{dir}", dirname(file)));',
  '  const key = JSON.stringify(args);',
  '  if (runs.has(key)) continue;',
  '  if (runs.size >= c.maxRuns) break;',
  '  runs.add(key);',
  '  const out = mkdtempSync(join(outRoot, "o-"));',
  '  const r = spawnSync("bun", [join(tasks, c.script), ...args.map((a) => a.replaceAll("{out}", out))], { cwd: out, env: process.env, encoding: "utf8", timeout: c.runMs, killSignal: "SIGKILL", maxBuffer: c.maxBytes, stdio: ["ignore", "pipe", "ignore"] });',
  '  if (r.error || !c.exit.includes(r.status)) continue;',
  '  const p = parse(r.stdout);',
  '  if (!p) continue;',
  '  const v = get(p.v, c.parsed.json);',
  '  if (c.parsed.where ? Array.isArray(v) && v.some((e) => some(get(e, c.parsed.where))) : some(v)) process.exit(0);',
  '}',
  'process.exit(11);',
].join('\n');

// Runs on this machine under bun from the runner checkout, as the controls do.
// For each job: a fresh tasks folder holding its fixtures, the skill and the
// probe, which the runner's containers mount read-only, a fresh work folder,
// then the job's setup and the probe, each in its own container from the
// runner's containerRunner. The probe starts in a folder made after the setup
// has finished, which is also its HOME. Both folders are removed before the
// next job.
const PROGRAM = (R) => [
  'import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";',
  'import { join } from "node:path";',
  'import { containerRunner } from ' + JSON.stringify(path.join(R, 'src/trial/sandbox.ts')) + ';',
  'const [jobsFile, template, out] = process.argv.slice(2);',
  'const jobs = JSON.parse(readFileSync(jobsFile, "utf8"));',
  "const q = (s) => \"'\" + s + \"'\";",
  'const seen = {};',
  'for (const j of jobs) {',
  '  cpSync(template, j.tasks, { recursive: true });',
  '  for (const d of ["work", "home", "out"]) mkdirSync(join(j.run, d), { recursive: true, mode: 0o700 });',
  '  const shell = containerRunner(j.tasks, process.env);',
  '  if (!("runner" in shell)) process.exit(5);',
  '  const o = { cwd: join(j.run, "work"), env: { PATH: process.env.PATH, HOME: join(j.run, "home"), LANG: "C.UTF-8", TERM: "dumb", SKILL_EVAL_FIXTURES: j.tasks }, timeoutMs: ' + STEP_MS + ' };',
  '  const set = typeof j.setup === "string" ? shell.runner(j.setup, o) : { exitCode: 0 };',
  '  const probe = join(j.run, "probe");',
  '  rmSync(probe, { recursive: true, force: true });',
  '  mkdirSync(probe, { mode: 0o700 });',
  '  const r = set.exitCode === 0 ? shell.runner(["bun", join(j.tasks, "probe.mjs"), join(j.tasks, "check.json"), j.tasks, o.cwd, join(j.run, "out")].map(q).join(" "), { ...o, cwd: probe, env: { ...o.env, HOME: probe } }) : null;',
  '  seen[j.id] = r?.exitCode === 0 ? "fed" : r?.exitCode === 10 ? "none" : "unread";',
  '  for (const d of [j.tasks, j.run]) try { rmSync(d, { recursive: true, force: true }); } catch {}',
  '}',
  'writeFileSync(out, JSON.stringify(seen));',
].join('\n');

const copyTree = (from, to) => fs.cpSync(from, to, { recursive: true, filter: (f) => !fs.lstatSync(f).isSymbolicLink() });

// Checks cases ({ id, task, ext, fixtures }) in dir, a fresh folder inside the
// caller's RAM folder, with an environment that holds no provider key.
// Returns { seen: { id: 'fed' | 'none' | 'unread' } }, or { stop }:
// TRIAL_IMAGE_MISSING when the runner has no trial image, SCRIPT_CHECK_FAILED
// when the check could not judge every job. dir is removed before it returns.
export function runScriptCheck(cases, s, { runnerDir, dir, env, timeoutMs = 4 * 60 * 60 * 1000 }) {
  try {
    const template = path.join(dir, 'template');
    copyTree(s.skillDir, path.join(template, 'skills', 'skill'));
    const lib = libOf(s.skillDir);
    if (files(lib)) copyTree(lib, path.join(template, 'lib'));
    fs.writeFileSync(path.join(template, 'probe.mjs'), PROBE + '\n', { mode: 0o600 });
    fs.writeFileSync(path.join(template, 'check.json'), JSON.stringify({ script: 'skills/skill/' + s.script, args: s.args, input: s.input, exit: s.exit, parsed: s.parsed, ...LIMITS }) + '\n', { mode: 0o600 });
    const jobs = cases.map((c, n) => {
      const tasks = path.join(dir, 't' + n);
      writeTaskFiles([c], tasks);
      return { id: c.id, tasks, run: path.join(dir, 'r' + n), ...(typeof c.task.setup === 'string' ? { setup: c.task.setup } : {}) };
    });
    const jobsFile = path.join(dir, 'jobs.json');
    const out = path.join(dir, 'seen.json');
    const file = path.join(dir, 'script-check.ts');
    fs.writeFileSync(jobsFile, JSON.stringify(jobs), { mode: 0o600 });
    fs.writeFileSync(file, PROGRAM(runnerDir) + '\n', { mode: 0o600 });
    const r = spawnSync('bun', [file, jobsFile, template, out], { env, cwd: runnerDir, stdio: 'ignore', timeout: timeoutMs, killSignal: 'SIGKILL' });
    if (r.status === 5) return { stop: 'TRIAL_IMAGE_MISSING' };
    if (r.error || r.status !== 0) return { stop: 'SCRIPT_CHECK_FAILED' };
    let seen;
    try {
      seen = JSON.parse(fs.readFileSync(out, 'utf8'));
    } catch {
      return { stop: 'SCRIPT_CHECK_FAILED' };
    }
    if (!isObj(seen) || Object.keys(seen).length !== cases.length || !cases.every((c) => ['fed', 'none', 'unread'].includes(seen[c.id]))) return { stop: 'SCRIPT_CHECK_FAILED' };
    return { seen };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The declaration's own sample as one job whose setup copies the sample into
// the work folder and then runs its sample_setup, if any: the check must find
// it fed before anything is sent.
export function sampleCase(s) {
  return {
    id: 'sample',
    task: { id: 'sample', prompt: 'sample', setup: 'cp -R "$SKILL_EVAL_FIXTURES/fixtures/sample/." .' + (s.sampleSetup ? ' && (\n' + s.sampleSetup + '\n)' : '') },
    ext: {},
    fixtures: Object.fromEntries(Object.entries(s.sample).map(([p, t]) => ['sample/' + p, Buffer.from(t, 'utf8').toString('base64')])),
  };
}
