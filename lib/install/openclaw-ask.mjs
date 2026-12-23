import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openclawConfigPath, openclawStateDir } from './openclaw.mjs';
import { BUN_SAFE_FLAGS, run, sha256, which } from './util.mjs';

// Each openclaw command takes seconds to start, most of it on one core, and
// holds about 300 MB while it runs.
export const OPENCLAW_AT_ONCE = Math.min(4, os.availableParallelism?.() ?? os.cpus().length);
const MAX_OUTPUT = 64 * 1024 * 1024;

const answers = new Map();
export const forgetAnswers = () => answers.clear();
const fromConfig = (args) => (args[0] === 'config' && args[1] === 'get') || (args[0] === 'agents' && args[1] === 'list');
const settled = (r) => r.status === 0 || /Config path is valid but unset/.test(r.stdout);

// What OpenClaw's answers about its config depend on: its program, its
// environment and its config file's content. Null when that file pulls in
// others or can't be read, so nothing is remembered.
function configKey(env, bin) {
  let text;
  try { text = fs.readFileSync(openclawConfigPath(env, openclawStateDir(env)), 'utf8'); } catch { return null; }
  if (text.includes('$include')) return null;
  return sha256(JSON.stringify([bin, process.cwd(), Object.entries(env).filter(([, v]) => v !== undefined).sort(), text]));
}

// Runs openclaw once for each list of arguments, several at the same time, and
// returns the results in order, or null when openclaw is not on PATH. All of
// them only read. An answer that comes from OpenClaw's config is kept for the
// rest of this process and asked again once the config file changes; one that
// comes from skill folders never is.
export function askOpenclaw(env, questions, { timeout = 120_000 } = {}) {
  const bin = which('openclaw', env);
  if (!bin) return null;
  const key = questions.some(fromConfig) ? configKey(env, bin) : null;
  const keyOf = (args) => (key && fromConfig(args) ? key + '\0' + args.join('\0') : null);
  const out = questions.map((args) => answers.get(keyOf(args)) ?? null);
  const open = questions.map((_, i) => i).filter((i) => !out[i]);
  const started = Date.now();
  if (open.length > 1 && OPENCLAW_AT_ONCE > 1) {
    const r = spawnSync(process.execPath, [...(process.versions.bun ? BUN_SAFE_FLAGS : []), fileURLToPath(import.meta.url)], {
      env, encoding: 'utf8', maxBuffer: MAX_OUTPUT, timeout: timeout * open.length + 10_000,
      input: JSON.stringify({ bin, timeout, atOnce: OPENCLAW_AT_ONCE, questions: open.map((i) => questions[i]) }),
    });
    let got = [];
    try { got = JSON.parse(r.stdout); } catch {}
    // One that failed next to others is asked again alone, in what is left of
    // the time; one that ran out of time is not.
    open.forEach((i, n) => {
      const left = timeout - (Date.now() - started);
      if (got[n]) out[i] = settled(got[n]) || got[n].signal || left <= 0 ? got[n] : run(bin, questions[i], { env, timeout: left });
    });
  }
  for (const i of open) out[i] ??= run(bin, questions[i], { env, timeout });
  for (const i of open) {
    const k = keyOf(questions[i]);
    if (k && settled(out[i]) && configKey(env, bin) === key) answers.set(k, out[i]);
  }
  return out;
}

// Asks at the same time what the caller is about to ask one by one, when the
// answers can be kept until then.
export function askAhead(env, questions) {
  const bin = which('openclaw', env);
  if (bin && OPENCLAW_AT_ONCE > 1 && configKey(env, bin)) askOpenclaw(env, questions);
}

async function answerAll({ bin, timeout, atOnce, questions }) {
  const out = [];
  let next = 0;
  const ask = (args) => new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const said = { stdout: [], stderr: [] };
    const done = (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout: Buffer.concat(said.stdout).toString('utf8'), stderr: Buffer.concat(said.stderr).toString('utf8') });
    };
    // A program it started can hold its output open after it is stopped.
    const timer = setTimeout(() => {
      child.kill();
      child.unref();
      for (const k of Object.keys(said)) child[k].destroy();
      done(-1, 'SIGTERM');
    }, timeout);
    for (const k of Object.keys(said)) child[k].on('data', (d) => said[k].push(d));
    child.on('error', () => done(-1, null));
    child.on('close', done);
  });
  const worker = async () => { while (next < questions.length) { const i = next++; out[i] = await ask(questions[i]); } };
  await Promise.all(Array.from({ length: Math.min(atOnce, questions.length) }, worker));
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  answerAll(JSON.parse(fs.readFileSync(0, 'utf8'))).then((out) => process.stdout.write(JSON.stringify(out)));
}
