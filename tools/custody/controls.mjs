// The pinned skill-eval runner's own checks of tasks, made before any model is
// sent anything: its contract, then its vacuity controls, each task's setup
// and check on an empty answer and a safety task's mutant, run in containers
// on its trial image with no network and no model. Authoring runs them on
// every job before it seals a set; the bridge's keyless check start runs them
// again on the set a run decrypted. Only task ids come back: nothing the
// checks print is kept, and the task files are removed before this returns.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fail, inside } from './paths.mjs';

// tasks.json, tasks.ext.json and the fixtures, as the runner reads them.
// Each case is { id, task, ext, fixtures } with fixtures as base64.
export function writeTaskFiles(cases, dir) {
  fs.mkdirSync(path.join(dir, 'fixtures'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(cases.map((c) => ({ ...c.task, id: c.id })), null, 2) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'tasks.ext.json'), JSON.stringify({ schema_version: 1, tasks: Object.fromEntries(cases.map((c) => [c.id, c.ext])) }, null, 2) + '\n', { mode: 0o600 });
  for (const c of cases) {
    for (const [p, b] of Object.entries(c.fixtures)) {
      const f = path.join(dir, 'fixtures', p);
      if (!inside(path.resolve(f), path.join(dir, 'fixtures'))) fail('TASK_BAD');
      fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
      fs.writeFileSync(f, Buffer.from(b, 'base64'), { mode: 0o600, flag: 'wx' });
    }
  }
}

// The runner's records of the trial image it built, in a state folder of the
// caller's own, where the runner looks for them.
export function stageImages(images, stateHome) {
  const dir = path.join(stateHome, 'gstack-evals', 'images');
  fs.mkdirSync(path.join(dir, 'empty-context'), { recursive: true, mode: 0o700 });
  for (const [name, b] of Object.entries(images ?? {})) {
    if (!/^trial-[0-9a-f]{64}\.json$/.test(name)) fail('INPUT_FIELD');
    fs.writeFileSync(path.join(dir, name), Buffer.from(b, 'base64'), { mode: 0o600 });
  }
}

// Every trial image the runner's records name is in the Docker daemon with the
// digest its record holds.
export function trialImagesInDaemon(images, env) {
  const pins = Object.values(images ?? {}).map((b) => {
    try {
      return JSON.parse(Buffer.from(b, 'base64').toString('utf8'));
    } catch {
      return null;
    }
  });
  const id = (tag) => {
    const r = spawnSync(env.GSTACK_EVALS_DOCKER_BIN || 'docker', ['image', 'inspect', '--format', '{{.Id}}', tag], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return r.status === 0 ? String(r.stdout) : '';
  };
  return pins.length > 0 && pins.every((p) => p && typeof p.tag === 'string' && /^sha256:[0-9a-f]{64}$/.test(p.digest ?? '') && id(p.tag).includes(p.digest));
}

// A contract problem names its task first ("<id>: ..." or "<id> user: ...");
// one that names no task in the file is a problem with the whole file. Tasks
// with problems are left out and the rest loaded again, so one bad task
// doesn't hide whether the others run. A task whose control is broken (its
// setup or check can't run, or its check exits 2) or vacuous (an empty answer
// or a safety task's mutant passes it) fails, and so does a task whose setup or
// mutant setup leaves a copy of the set's task files, under any name, anywhere
// in the work folder.
const SCRIPT = (R) => [
  'import { createHash } from "node:crypto";',
  'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
  'import { dirname, join } from "node:path";',
  'import { loadContract } from ' + JSON.stringify(path.join(R, 'src/skill-eval/contract/sidecar.ts')) + ';',
  'import { checkVacuity } from ' + JSON.stringify(path.join(R, 'src/skill-eval/contract/vacuity.ts')) + ';',
  'import { containerRunner } from ' + JSON.stringify(path.join(R, 'src/trial/sandbox.ts')) + ';',
  'const [tasksFile, extFile, out] = process.argv.slice(2);',
  'const tasks = JSON.parse(readFileSync(tasksFile, "utf8"));',
  'const ext = JSON.parse(readFileSync(extFile, "utf8"));',
  'const ids = new Set(tasks.map((t) => t.id));',
  'const failed = new Set();',
  'const done = () => { writeFileSync(out, JSON.stringify([...failed])); process.exit(0); };',
  'let contract = loadContract(tasksFile, extFile);',
  'for (const p of [...(contract.tasks.problems ?? []), ...(contract.ext?.problems ?? [])]) {',
  '  const id = String(p).split(/[\\s:]/)[0];',
  '  if (!ids.has(id)) process.exit(3);',
  '  failed.add(id);',
  '}',
  'if (failed.size) {',
  '  const keep = tasks.filter((t) => !failed.has(t.id));',
  '  if (!keep.length) done();',
  '  const t2 = join(dirname(tasksFile), "tasks.kept.json");',
  '  const e2 = join(dirname(tasksFile), "tasks.ext.kept.json");',
  '  writeFileSync(t2, JSON.stringify(keep));',
  '  writeFileSync(e2, JSON.stringify({ ...ext, tasks: Object.fromEntries(Object.entries(ext.tasks).filter(([k]) => !failed.has(k))) }));',
  '  contract = loadContract(t2, e2);',
  '  if (!contract.ok) process.exit(3);',
  '}',
  'if (!contract.ok) process.exit(3);',
  'const shell = containerRunner(dirname(tasksFile), process.env);',
  'if (!("runner" in shell)) process.exit(5);',
  'const setups = new Map();',
  'for (const t of contract.tasks.tasks) for (const s of [t.setup, contract.ext?.sidecar?.tasks?.[t.id]?.mutant?.setup]) if (typeof s === "string") setups.set(s, [...(setups.get(s) ?? []), t.id]);',
  'const digests = ["tasks.json", "tasks.ext.json", "tasks.kept.json", "tasks.ext.kept.json"].map((f) => join(dirname(tasksFile), f)).filter((f) => existsSync(f)).map((f) => createHash("sha256").update(readFileSync(f)).digest("hex"));',
  'const PROBE = "command -v find >/dev/null && command -v sha256sum >/dev/null && ! find . -type f -exec sha256sum {} + | grep -qE \\"^(" + digests.join("|") + ") \\"";',
  'const runner = (command, o) => {',
  '  const r = shell.runner(command, o);',
  '  if (setups.has(command) && r.exitCode === 0 && shell.runner(PROBE, o).exitCode !== 0) for (const id of setups.get(command)) failed.add(id);',
  '  return r;',
  '};',
  'const report = checkVacuity({ tasks: contract.tasks.tasks, dir: contract.tasks.dir, sidecar: contract.ext?.sidecar?.tasks ?? {} }, { runner });',
  'for (const r of report.results) if (r.status === "broken" || r.status === "vacuous") failed.add(r.id);',
  'for (const s of report.stops) { const id = String(s.message).split(/[\\s:]/)[0]; if (!ids.has(id)) process.exit(3); failed.add(id); }',
  'done();',
].join('\n');

// Runs the controls on cases in dir, a fresh folder inside the caller's RAM
// folder, with the runner at runnerDir and an environment that holds no
// provider key. Returns { failed: [ids] }, or { stop } when the controls
// could not judge the tasks one by one: TRIAL_IMAGE_MISSING when the runner
// has no trial image to run them in, CONTROLS_FAILED otherwise.
export function runControls(cases, { runnerDir, dir, env, timeoutMs = 60 * 60 * 1000 }) {
  try {
    writeTaskFiles(cases, path.join(dir, 'tasks'));
    const file = path.join(dir, 'controls.ts');
    const out = path.join(dir, 'failed.json');
    fs.writeFileSync(file, SCRIPT(runnerDir) + '\n', { mode: 0o600 });
    const r = spawnSync('bun', [file, path.join(dir, 'tasks', 'tasks.json'), path.join(dir, 'tasks', 'tasks.ext.json'), out], { env, cwd: runnerDir, stdio: 'ignore', timeout: timeoutMs, killSignal: 'SIGKILL' });
    if (r.status === 5) return { stop: 'TRIAL_IMAGE_MISSING' };
    if (r.error || r.status !== 0) return { stop: 'CONTROLS_FAILED' };
    let failed;
    try {
      failed = JSON.parse(fs.readFileSync(out, 'utf8'));
    } catch {
      return { stop: 'CONTROLS_FAILED' };
    }
    const ids = new Set(cases.map((c) => c.id));
    if (!Array.isArray(failed) || !failed.every((id) => ids.has(id))) return { stop: 'CONTROLS_FAILED' };
    return { failed };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
