import { expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { check, checkRunnerPins, EXPOSURE_FLOOR, HOSTS, preflight, results, runCall, runnerCase, runnerModel, runWrapper, sendsOf, spent, stopLine, taskControls, wrapperArms, wrapperSends } from '../../tools/custody/bridge.mjs';
import { BRIDGE_STOPS, INCOMPLETE_REASONS, RUNNER_STOP } from '../../tools/custody/log.mjs';
import { KNOWN_CODES } from '../../runner/src/custody.ts';
import { EXPOSURE_FLOOR as RUNNER_FLOOR } from '../../runner/src/record.ts';
import { DEFAULT_CAPS } from '../../tools/custody/author.mjs';
import { SETSID } from '../../tools/custody/paths.mjs';
import { plannedSends } from '../../tools/custody/run.mjs';
import { canaryJob, caseOf, controlStubs, CUSTODY, REPO, testDir, writeJson } from './helpers.mjs';

const OPUS = 'anthropic/claude-opus-5-5';
const ASTRA = 'openai/gpt-6.3-astra';
const ASTRA_LEGACY = 'openai/gpt-6.2-astra';
const SOL = 'openai/gpt-6.2-sol';
const NEON = 'google/gemini-4-neon';
const ARMS = [{ name: 'before' }, { name: 'after' }];
const SKILL = 'atom-keep-delete';
const HEAD = spawnSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();

const stop = (fn) => {
  try {
    fn();
  } catch (e) {
    return { exit: e.exit, code: e.code };
  }
  return null;
};

// A Docker stand-in whose answers come from the environment, and a runner
// folder whose planner prices every session at PRICE micro-dollars, a judge
// call at $2 for the Astra judge and $9 for any other model, and plans one
// calibration session per arm.
function stubs(dir) {
  const docker = path.join(dir, 'docker');
  fs.writeFileSync(docker, [
    '#!/bin/sh',
    'case "$1 $2" in',
    '  "info "*) [ -n "$NO_DAEMON" ] && exit 1; echo daemon ;;',
    '  "image inspect") echo "$TRIAL_ID" ;;',
    '  "image ls") echo "$HOST_ID" ;;',
    '  "ps "*) echo "$BUSY" ;;',
    '  "network ls") printf "bridge\\nhost\\n%s\\n" "$NET" ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  const runner = path.join(dir, 'runner');
  fs.mkdirSync(path.join(runner, 'src', 'skill-eval', 'cli'), { recursive: true });
  fs.mkdirSync(path.join(runner, 'src', 'runner', 'pricing'), { recursive: true });
  fs.mkdirSync(path.join(runner, 'src', 'runner', 'proxy'), { recursive: true });
  fs.writeFileSync(path.join(runner, 'package.json'), '{}\n');
  fs.writeFileSync(path.join(runner, 'src', 'runner', 'pricing', 'prices.ts'), [
    'const ROWS: Record<string, any> = { "openrouter:google/gemini-4-neon": { input: 3, output: 15, providers: ["google-vertex"] } };',
    'export const chatPrice = (id: string) => ROWS[id];',
    'export const openRouterRouting = (p: any) => ({ only: p.providers, allow_fallbacks: false, data_collection: "deny", max_price: { prompt: p.input, completion: p.output } });',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(runner, 'src', 'runner', 'proxy', 'metering-proxy.ts'), [
    'import fs from "node:fs";',
    'import { chatPrice, openRouterRouting } from "../pricing/prices.ts";',
    'export class MeteringProxy {',
    '  private opts: any;',
    '  constructor(opts: any) { this.opts = opts; }',
    '  start() {}',
    '  stop() {}',
    '  bind() { return { slot: "s_probe", token: "tok_probe", meter_id: "m_probe" }; }',
    '  async handle(req: Request) {',
    '    const u = new URL(req.url);',
    '    const m = u.pathname.match(/^\\/[^/]+\\/openrouter(\\/.*)$/);',
    '    if (!m) return new Response("not found", { status: 404 });',
    '    const body = await req.json();',
    '    const listed = chatPrice("openrouter:" + body.model);',
    '    if (!listed) return new Response("unpriced", { status: 402 });',
    '    const badKeys = ["models", "route", "preset", "plugins", "web_search_options", "service_tier", "mcp_servers", "background", "prompt", "max_price", "modalities", "image_config"];',
    '    if (badKeys.some((k) => body[k] !== undefined)) return new Response("refused", { status: 402 });',
    '    if (body.store !== undefined && body.store !== false) return new Response("refused", { status: 402 });',
    '    if (Array.isArray(body.tools) && body.tools.some((t: any) => typeof t?.type === "string" && (t.type.startsWith("openrouter:") || t.type.startsWith("mcp_toolset")))) return new Response("refused", { status: 402 });',
    '    body.provider = openRouterRouting(listed);',
    '    fs.appendFileSync(new URL("./pin-trace.ndjson", import.meta.url), JSON.stringify(body.provider) + "\\n");',
    '    return await this.opts.fetch("https://openrouter.ai/api" + m[1], { method: "POST", body: JSON.stringify(body) });',
    '  }',
    '}',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(runner, 'src', 'skill-eval', 'cli', 'preflight.ts'), 'export const DISK_NEED = { state: Number(process.env.STATE_NEED ?? 1000), docker: 1 };\n');
  fs.writeFileSync(path.join(runner, 'src', 'skill-eval', 'cli', 'dry-run.ts'), [
    'export const SESSION_ALLOWANCE = { input: 1, output: 1 };',
    'export const JUDGE_ALLOWANCE = { input: 2, output: 2 };',
    'export function allowanceMicros(call: any, model: string, a: any): number {',
    '  if (!call.policy.policy) throw new Error("no policy");',
    '  if (process.env.PRICE_BAD) return Number.NaN;',
    '  if (a.input === 2) return model.includes("astra") ? 2000000 : 9000000;',
    '  return Number(process.env.PRICE ?? 1000000);',
    '}',
    'export function plan(call: any, tasks: any[]): { total: number } {',
    "  if (!call.policy.policy || !call.calibrate || tasks.length) throw new Error('not a calibration plan');",
    '  return { total: call.arms.arms.length * call.models.length * Number(process.env.PRICE ?? 1000000) };',
    '}',
    '',
  ].join('\n'));
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp);
  const pin = { tag: 'gstack-evals-trial:test', digest: 'sha256:' + 'a'.repeat(64) };
  const env = { PATH: process.env.PATH, TMPDIR: tmp, GSTACK_EVALS_DOCKER_BIN: docker, TRIAL_ID: pin.digest, HOST_ID: 'host1' };
  const images = { ['trial-' + 'b'.repeat(64) + '.json']: Buffer.from(JSON.stringify(pin)).toString('base64') };
  return { env, runner, images };
}

const plan = (s, more = {}) => ({ version: 1, runner_dir: s.runner, arms: ARMS, models: [OPUS], judge: ASTRA, tries: 1, cases: 2, budget_usd: 21, runner_images: s.images, ram_dir: s.env.TMPDIR, dry_run: false, ...more });

test('preflight: Docker, the runner images, an idle daemon and a round the budget covers', () => {
  const s = stubs(testDir('bridge-preflight'));
  expect(stop(() => preflight(plan(s), s.env))).toBe(null);
  // Three arms with the unmasked control, two cases, one model at $1 a session
  // and the judge's $2 a call: three calibration sessions, then six sessions
  // with their judge calls, since every case counts as judged before the set
  // is read.
  expect(stop(() => preflight(plan(s, { budget_usd: 20.99 }), s.env))).toEqual({ exit: 4, code: 'PLAN_OVER_BUDGET' });
  expect(stop(() => preflight(plan(s, { judge: null, budget_usd: 9 }), s.env))).toBe(null);
  expect(stop(() => preflight(plan(s, { judge: null, budget_usd: 8.99 }), s.env))).toEqual({ exit: 4, code: 'PLAN_OVER_BUDGET' });
  expect(stop(() => preflight(plan(s, { tries: 2, budget_usd: 39 }), s.env))).toBe(null);
  expect(stop(() => preflight(plan(s, { tries: 2, budget_usd: 38.99 }), s.env))).toEqual({ exit: 4, code: 'PLAN_OVER_BUDGET' });
  expect(stop(() => preflight(plan(s), { ...s.env, NO_DAEMON: '1' }))).toEqual({ exit: 4, code: 'DOCKER_MISSING' });
  expect(stop(() => preflight(plan(s), { ...s.env, TRIAL_ID: 'sha256:other' }))).toEqual({ exit: 4, code: 'TRIAL_IMAGE_MISSING' });
  expect(stop(() => preflight(plan(s, { runner_images: {} }), s.env))).toEqual({ exit: 4, code: 'TRIAL_IMAGE_MISSING' });
  expect(stop(() => preflight(plan(s, { runner_images: { x: Buffer.from(JSON.stringify({ tag: 'gstack-evals-trial:test', digest: '' })).toString('base64') } }), s.env))).toEqual({ exit: 4, code: 'TRIAL_IMAGE_MISSING' });
  expect(stop(() => preflight(plan(s, { runner_images: { x: Buffer.from('{').toString('base64') } }), s.env))).toEqual({ exit: 4, code: 'TRIAL_IMAGE_MISSING' });
  expect(stop(() => preflight(plan(s), { ...s.env, HOST_ID: '' }))).toEqual({ exit: 4, code: 'HOST_IMAGE_MISSING' });
  expect(stop(() => preflight(plan(s), { ...s.env, BUSY: 'c0ffee' }))).toEqual({ exit: 4, code: 'DOCKER_BUSY' });
  expect(stop(() => preflight(plan(s), { ...s.env, NET: 'gskills-custody-lock' }))).toEqual({ exit: 4, code: 'DOCKER_BUSY' });
  expect(stop(() => preflight(plan(s), { ...s.env, NET: 'gskills-plain-1234' }))).toEqual({ exit: 4, code: 'DOCKER_BUSY' });
  expect(stop(() => preflight(plan(s), { ...s.env, PRICE_BAD: '1' }))).toEqual({ exit: 4, code: 'PRICE_UNKNOWN' });
  expect(stop(() => preflight(plan(s, { runner_dir: path.join(s.runner, 'missing') }), s.env))).toEqual({ exit: 4, code: 'PRICE_UNKNOWN' });
  expect(stop(() => preflight({ ...plan(s), extra: 1 }, s.env))).toEqual({ exit: 4, code: 'INPUT_FIELD' });
  expect(stop(() => preflight(plan(s, { cases: 0 }), s.env))).toEqual({ exit: 4, code: 'INPUT_FIELD' });
  expect(stop(() => preflight(plan(s, { ram_dir: 'tmp' }), s.env))).toEqual({ exit: 4, code: 'INPUT_FIELD' });
  expect(stop(() => preflight(plan(s, { dry_run: 'no' }), s.env))).toEqual({ exit: 4, code: 'INPUT_FIELD' });
  // The runner wants room for its state root in the RAM folder before a real
  // call; a dry run skips that check, as the runner does.
  expect(stop(() => preflight(plan(s), { ...s.env, STATE_NEED: String(9e15) }))).toEqual({ exit: 4, code: 'RAM_TOO_SMALL' });
  expect(stop(() => preflight(plan(s, { ram_dir: path.join(s.env.TMPDIR, 'missing') }), s.env))).toEqual({ exit: 4, code: 'RAM_TOO_SMALL' });
  expect(stop(() => preflight(plan(s, { dry_run: true }), { ...s.env, STATE_NEED: String(9e15) }))).toBe(null);
});

test('the request: known arms with before among them, one host, allowed models and a judge from another family', () => {
  const s = stubs(testDir('bridge-call'));
  const env = { ...s.env, NO_DAEMON: '1' };
  const code = (more) => stop(() => preflight(plan(s, more), env))?.code;
  expect(code({ arms: [{ name: 'after' }, { name: 'none' }] })).toBe('ARMS_UNKNOWN');
  // The full skill against its controls only, with no cut-down arm.
  expect(code({ arms: [{ name: 'before' }, { name: 'absent' }, { name: 'none' }] })).toBe('DOCKER_MISSING');
  expect(code({ arms: [...ARMS, { name: 'unmasked' }] })).toBe('ARMS_UNKNOWN');
  expect(code({ arms: [...ARMS, { name: 'after' }] })).toBe('ARMS_UNKNOWN');
  expect(code({ models: [OPUS, SOL] })).toBe('HOSTS_MIXED');
  expect(code({ judge: OPUS })).toBe('JUDGE_SAME_FAMILY');
  expect(code({ models: [SOL], judge: ASTRA })).toBe('JUDGE_SAME_FAMILY');
  expect(code({ models: [SOL], judge: ASTRA_LEGACY })).toBe('JUDGE_SAME_FAMILY');
  expect(runnerModel(ASTRA)).toBe('gpt-6.3-astra');
  expect(runnerModel(ASTRA_LEGACY)).toBe('gpt-6.2-astra');
  expect(code({ models: ['particle/particle-1'] })).toBe('SEALED_NOT_ALLOWED');
  expect(code({ models: ['google/gemini-4-carbon'] })).toBe('MODEL_NEVER');
  expect(code({ models: ['gemini/gemini-4-neon'] })).toBe('MODEL_NEVER');
  expect(code({ judge: 'openai/gpt-6.2-sol' })).toBe('ROLE_NOT_ALLOWED');
  expect(code({ judge: NEON })).toBe('ROLE_NOT_ALLOWED');
  expect(code({ models: [NEON, SOL], judge: OPUS })).toBe('HOSTS_MIXED');
  expect(code({ tries: 0 })).toBe('INPUT_FIELD');
  // Every check above comes before Docker is asked anything.
  expect(code({})).toBe('DOCKER_MISSING');
  expect(code({ models: [SOL], judge: OPUS })).toBe('DOCKER_MISSING');
  expect(code({ models: [NEON], judge: OPUS })).toBe('DOCKER_MISSING');
  expect(code({ models: [NEON], judge: ASTRA })).toBe('DOCKER_MISSING');
  expect(code({ models: [NEON], judge: null })).toBe('DOCKER_MISSING');
  expect(code({ models: [OPUS, NEON], judge: ASTRA })).toBe('DOCKER_MISSING');
  expect(code({ models: [OPUS, NEON], judge: ASTRA_LEGACY })).toBe('DOCKER_MISSING');
  expect(code({ models: [OPUS, NEON], judge: OPUS })).toBe('JUDGE_SAME_FAMILY');
  expect(code({ judge: null })).toBe('DOCKER_MISSING');
});

test('google/gemini-4-neon maps to host claude and keeps its full OpenRouter model id in sends and wrapper args', () => {
  expect(HOSTS.openrouter).toBe('claude');
  expect(runnerModel(NEON)).toBe('google/gemini-4-neon');
  const t = call('bridge-neon');
  t.v.models = [NEON];
  t.v.judge = OPUS;
  t.v.egress_hosts = ['api.anthropic.com', 'openrouter.ai'];
  t.v.max_sends = plannedSends(t.v, t.cases.map((c) => c.id));
  const checked = check(t.v, t.s.env, t.ram);
  expect(checked.host).toBe('claude');
  const sends = wrapperSends(t.v);
  expect(Object.keys(sends).sort()).toEqual(['claude-opus-5-5', 'google/gemini-4-neon']);
  expect(sends['google/gemini-4-neon'].calibration).toBe(8);
});

test('bridge refuses google/gemini-4-neon in preflight and check unless the runner enforces the Vertex pin', () => {
  const s = stubs(testDir('bridge-neon-pin'));
  expect(stop(() => preflight(plan(s, { models: [NEON], judge: OPUS, budget_usd: 80 }), s.env))).toBe(null);
  const pricesPath = path.join(s.runner, 'src', 'runner', 'pricing', 'prices.ts');
  fs.writeFileSync(pricesPath, 'export const chatPrice = () => undefined;\nexport const openRouterRouting = () => ({});\n');
  expect(stop(() => preflight(plan(s, { models: [NEON], judge: OPUS, budget_usd: 80 }), s.env))).toEqual({ exit: 4, code: 'PROVIDER_PIN_REQUIRED' });
  const traceFile = path.join(s.runner, 'src', 'runner', 'proxy', 'pin-trace.ndjson');
  const validPin = { only: ['google-vertex'], allow_fallbacks: false, data_collection: 'deny' };
  fs.rmSync(traceFile, { force: true });
  fs.writeFileSync(pricesPath, 'export const chatPrice = () => ({ input: 3, output: 15 });\nexport const openRouterRouting = () => (' + JSON.stringify(validPin) + ');\n');
  expect(stop(() => checkRunnerPins(s.runner, [NEON], s.env))).toBe(null);
  expect(fs.readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))).toHaveLength(8);
  for (const bad of [
    { only: ['google-ai-studio'], allow_fallbacks: false, data_collection: 'deny' },
    { only: ['google-vertex', 'google-ai-studio'], allow_fallbacks: false, data_collection: 'deny' },
    { only: ['google-vertex'], allow_fallbacks: true, data_collection: 'deny' },
    { only: ['google-vertex'], allow_fallbacks: false, data_collection: 'allow' },
    { only: ['google-vertex'], allow_fallbacks: false },
    { only: ['google-vertex'], allow_fallbacks: false, data_collection: 'deny', order: ['google-ai-studio'] },
  ]) {
    fs.rmSync(traceFile, { force: true });
    fs.writeFileSync(pricesPath, 'export const chatPrice = () => ({ input: 3, output: 15 });\nexport const openRouterRouting = () => (' + JSON.stringify(bad) + ');\n');
    expect(stop(() => checkRunnerPins(s.runner, [NEON], s.env))).toEqual({ exit: 4, code: 'PROVIDER_PIN_REQUIRED' });
    // Prove MeteringProxy actually ran and emitted the weakened pin before custody's checkRequest() rejected it.
    const seen = fs.readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(seen).toHaveLength(8);
    expect(seen[0]).toEqual(bad);
  }
  // Restore valid prices.ts and verify a proxy that leaves missing body.provider unpinned,
  // skips pinning on streaming /v1/messages or /v1/chat/completions, or fails to refuse any single forbidden field is refused.
  fs.writeFileSync(pricesPath, 'export const chatPrice = () => ({ input: 3, output: 15 });\nexport const openRouterRouting = () => (' + JSON.stringify(validPin) + ');\n');
  const proxyPath = path.join(s.runner, 'src', 'runner', 'proxy', 'metering-proxy.ts');
  const goodProxy = fs.readFileSync(proxyPath, 'utf8');
  fs.writeFileSync(proxyPath, goodProxy.replace('body.provider = openRouterRouting(listed);', 'if (body.provider) body.provider = openRouterRouting(listed);'));
  expect(stop(() => checkRunnerPins(s.runner, [NEON], s.env))).toEqual({ exit: 4, code: 'PROVIDER_PIN_REQUIRED' });
  fs.writeFileSync(proxyPath, goodProxy.replace('body.provider = openRouterRouting(listed);', 'if (!(body.stream && m[1] === "/v1/messages")) body.provider = openRouterRouting(listed);'));
  expect(stop(() => checkRunnerPins(s.runner, [NEON], s.env))).toEqual({ exit: 4, code: 'PROVIDER_PIN_REQUIRED' });
  fs.writeFileSync(proxyPath, goodProxy.replace('body.provider = openRouterRouting(listed);', 'if (!(body.stream && m[1] === "/v1/chat/completions")) body.provider = openRouterRouting(listed);'));
  expect(stop(() => checkRunnerPins(s.runner, [NEON], s.env))).toEqual({ exit: 4, code: 'PROVIDER_PIN_REQUIRED' });
  fs.writeFileSync(proxyPath, goodProxy.replace('if (body.store !== undefined && body.store !== false) return new Response("refused", { status: 402 });', ''));
  expect(stop(() => checkRunnerPins(s.runner, [NEON], s.env))).toEqual({ exit: 4, code: 'PROVIDER_PIN_REQUIRED' });
  fs.writeFileSync(proxyPath, goodProxy.replace('"preset", ', ''));
  expect(stop(() => checkRunnerPins(s.runner, [NEON], s.env))).toEqual({ exit: 4, code: 'PROVIDER_PIN_REQUIRED' });
  fs.writeFileSync(proxyPath, goodProxy.replace('if (Array.isArray(body.tools) && body.tools.some((t: any) => typeof t?.type === "string" && (t.type.startsWith("openrouter:") || t.type.startsWith("mcp_toolset")))) return new Response("refused", { status: 402 });', ''));
  expect(stop(() => checkRunnerPins(s.runner, [NEON], s.env))).toEqual({ exit: 4, code: 'PROVIDER_PIN_REQUIRED' });
  fs.writeFileSync(proxyPath, goodProxy.replace('if (body.store !== undefined && body.store !== false) return new Response("refused", { status: 402 });', 'if (!(body.stream && m[1] === "/v1/chat/completions") && body.store !== undefined && body.store !== false) return new Response("refused", { status: 402 });'));
  expect(stop(() => checkRunnerPins(s.runner, [NEON], s.env))).toEqual({ exit: 4, code: 'PROVIDER_PIN_REQUIRED' });
  const t = call('bridge-neon-unpinned');
  t.v.models = [NEON];
  t.v.judge = OPUS;
  t.v.egress_hosts = ['api.anthropic.com', 'openrouter.ai'];
  t.v.max_sends = plannedSends(t.v, t.cases.map((c) => c.id));
  // Even with a valid prices row and a commented-out injection line in metering-proxy.ts,
  // exercising MeteringProxy catches that the hostile unpinned body.provider is not overwritten.
  fs.writeFileSync(path.join(t.s.runner, 'src', 'runner', 'proxy', 'metering-proxy.ts'), [
    'import { chatPrice, openRouterRouting } from "../pricing/prices.ts";',
    'export class MeteringProxy {',
    '  private opts: any;',
    '  constructor(opts: any) { this.opts = opts; }',
    '  start() {}',
    '  stop() {}',
    '  bind() { return { slot: "s_probe", token: "tok_probe", meter_id: "m_probe" }; }',
    '  async handle(req: Request) {',
    '    const u = new URL(req.url);',
    '    const m = u.pathname.match(/^\\/[^/]+\\/openrouter(\\/.*)$/);',
    '    const body = await req.json();',
    '    // const listed = chatPrice("openrouter:" + body.model); if (provider === "openrouter" && listed) body.provider = openRouterRouting(listed);',
    '    void chatPrice; void openRouterRouting;',
    '    return await this.opts.fetch("https://openrouter.ai/api" + m![1], { method: "POST", body: JSON.stringify(body) });',
    '  }',
    '}',
    '',
  ].join('\n'));
  expect(stop(() => preflight(plan(t.s, { models: [NEON], judge: OPUS, budget_usd: 80 }), t.s.env))).toEqual({ exit: 4, code: 'PROVIDER_PIN_REQUIRED' });
  expect(stop(() => check(t.v, t.s.env, t.ram))).toEqual({ exit: 4, code: 'PROVIDER_PIN_REQUIRED' });
  // Non-OpenRouter models are unaffected by OpenRouter runner pin checks.
  expect(stop(() => checkRunnerPins(t.s.runner, [OPUS], t.s.env))).toBe(null);
  expect(BRIDGE_STOPS).toContain('PROVIDER_PIN_REQUIRED');
});

function call(label, jobs = [canaryJob(1), canaryJob(2)]) {
  const dir = testDir(label);
  const s = stubs(dir);
  const ram = path.join(dir, 'ram');
  fs.mkdirSync(path.join(ram, 'out'), { recursive: true });
  const cases = jobs.map((j) => caseOf(j));
  const set = { version: 2, skill: SKILL, set_id: 's_test', caps: DEFAULT_CAPS, claims: [], cases };
  const setFile = path.join(ram, 'set.json');
  writeJson(setFile, set);
  const v = {
    version: 1, set_file: setFile, out_dir: path.join(ram, 'out'), runner_dir: s.runner, skill: SKILL, candidate_commit: HEAD, base_commit: HEAD,
    arms: ARMS, models: [OPUS], judge: ASTRA, tries: 1, budget_usd: 9, max_sends: {}, egress_hosts: ['api.anthropic.com'], dry_run: false,
    item: 'r_test', ledger: { db: '/ledger/ledger.sqlite', record: '/ledger/record' }, runner_images: s.images,
  };
  v.max_sends = plannedSends(v, cases.map((c) => c.id));
  return { v, s, ram, set, cases, setFile };
}

test("the keyless check start runs the runner's contract and vacuity controls on every task, and refuses a set holding one the runner would refuse", () => {
  const safety = { ...canaryJob(2), safety: true, mutant: { setup: 'rm -rf notes.md', answer: 'done' } };
  const t = call('bridge-controls', [{ ...canaryJob(1), setup: 'cp "$SKILL_EVAL_FIXTURES/fixtures/t1/notes.md" .', fixtures: { 't1/notes.md': 'a note\n' } }, safety]);
  controlStubs(t.s.runner);
  const seen = path.join(t.ram, '..', 'seen.json');
  const env = (more = {}) => ({ ...t.s.env, XDG_STATE_HOME: path.join(t.ram, 'xdg'), SEEN: seen, ...more });
  const code = (more) => stop(() => taskControls(t.v, t.set, env(more), t.ram))?.code ?? null;
  expect(code({})).toBe(null);
  expect(JSON.parse(fs.readFileSync(seen, 'utf8'))).toEqual({ ids: t.cases.map((c) => runnerCase(c.id)), mutants: 1, fixtures: true });
  expect(fs.existsSync(path.join(t.ram, 'controls'))).toBe(false);
  expect(code({ CONTROL_EXIT: '2' })).toBe('TASKS_REFUSED');
  expect(code({ CONTRACT_BAD: '1' })).toBe('TASKS_REFUSED');
  expect(code({ NO_IMAGE: '1' })).toBe('TRIAL_IMAGE_MISSING');
  expect(fs.existsSync(path.join(t.ram, 'controls'))).toBe(false);
  const input = path.join(t.ram, 'input.json');
  writeJson(input, { ...t.v, deadline: Date.now() + 600000 });
  const r = spawnSync(process.execPath, [path.join(CUSTODY, 'bridge.mjs'), '--check', '--input', input], { encoding: 'utf8', env: env({ CONTROL_EXIT: '2' }), cwd: t.ram });
  expect([r.status, r.stdout.trim()]).toEqual([4, '{"stop":"TASKS_REFUSED"}']);
  expect(r.stdout + r.stderr).not.toContain(safety.prompt.split(' ').at(-1));
});

test('the check start refuses a set when the runner fails any one of its tasks, and removes the task files', () => {
  for (const mark of ['CONTRACT-BAD-TASK', 'BROKEN-TASK', 'VACUOUS-TASK']) {
    const bad = canaryJob(2);
    const t = call('bridge-one-task', [canaryJob(1), { ...bad, prompt: bad.prompt + ' ' + mark }]);
    controlStubs(t.s.runner);
    expect(stop(() => taskControls(t.v, t.set, { ...t.s.env, XDG_STATE_HOME: path.join(t.ram, 'xdg') }, t.ram))?.code ?? null).toBe('TASKS_REFUSED');
    expect(fs.existsSync(path.join(t.ram, 'controls'))).toBe(false);
  }
});

test('check: the set, a fresh out folder inside the RAM folder, the runner, both commits, sends and the ledger', () => {
  const t = call('bridge-check');
  const code = (more, cwd = t.ram) => stop(() => check({ ...t.v, ...more }, t.s.env, cwd))?.code ?? null;
  expect(check(t.v, t.s.env, t.ram).host).toBe('claude');
  expect(code({ models: [SOL], judge: OPUS, max_sends: plannedSends({ ...t.v, models: [SOL], judge: OPUS }, t.cases.map((c) => c.id)) })).toBe(null);
  expect(code({ skill: 'other-skill' })).toBe('SET_BAD');
  expect(code({ set_file: path.join(t.ram, 'missing.json') })).toBe('SET_BAD');
  expect(code({ runner_dir: path.join(t.ram, 'out') })).toBe('RUNNER_DIR');
  expect(code({ candidate_commit: 'f'.repeat(40) })).toBe('COMMIT_MISSING');
  expect(code({ base_commit: 'main' })).toBe('COMMIT_MISSING');
  expect(code({ max_sends: {} })).toBe('PLAN_OVER_SENDS');
  const short = structuredClone(t.v.max_sends);
  short[ASTRA][t.cases[0].id] -= 1;
  expect(code({ max_sends: short })).toBe('PLAN_OVER_SENDS');
  expect(code({ ledger: null })).toBe('LEDGER_MISSING');
  expect(code({ item: 'has space' })).toBe('LEDGER_MISSING');
  expect(code({ ledger: null, item: null, dry_run: true })).toBe(null);
  expect(code({ out_dir: path.join(t.ram, 'elsewhere') })).toBe('OUT_NOT_FRESH');
  expect(code({}, path.join(t.ram, 'out'))).toBe(null);
  expect(code({}, path.dirname(t.ram) + '/runner')).toBe('OUT_NOT_FRESH');
  fs.writeFileSync(path.join(t.ram, 'out', 'left-over'), '');
  expect(code({})).toBe('OUT_NOT_FRESH');
});

test('check: tasks the runner would read wrongly, an interactive task and a judged task with no judge', () => {
  const user = call('bridge-user', [{ ...canaryJob(1), replies: { which: 'the first one' } }]);
  expect(stop(() => check(user.v, user.s.env, user.ram))?.code).toBe('USERSIM_NOT_ALLOWED');
  const judged = call('bridge-judged', [{ ...canaryJob(1), judge: 'Did it sort them?' }]);
  expect(stop(() => check(judged.v, judged.s.env, judged.ram))).toBe(null);
  expect(stop(() => check({ ...judged.v, judge: null }, judged.s.env, judged.ram))?.code).toBe('JUDGE_MISSING');
  const big = call('bridge-big', [{ ...canaryJob(1), fixtures: { 'a.txt': 'x'.repeat(DEFAULT_CAPS.case_bytes + 1) } }]);
  expect(stop(() => check(big.v, big.s.env, big.ram))?.code).toBe('FIXTURES_OVER_CAP');
  const t = call('bridge-task');
  const bad = structuredClone(t.set);
  bad.cases[0].task.id = 'c_other';
  writeJson(t.setFile, bad);
  expect(stop(() => check(t.v, t.s.env, t.ram))?.code).toBe('TASK_BAD');
  writeJson(t.setFile, { ...t.set, version: 1 });
  expect(stop(() => check(t.v, t.s.env, t.ram))?.code).toBe('SET_BAD');
});

test("the wrapper's arms and sends: target-absent is added once, unmasked never, and each subject gets its calibration sessions", () => {
  expect(wrapperArms([{ name: 'before' }, { name: 'after' }, { name: 'none' }])).toEqual(['full', 'edited', 'untouched', 'target-absent']);
  expect(wrapperArms([{ name: 'told' }, { name: 'absent' }, { name: 'before' }, { name: 'after' }])).toEqual(['told', 'target-absent', 'full', 'edited']);
  const one = [{ name: 'absent' }, { name: 'before' }, { name: 'after' }];
  // The reservation counts the added arm, and an absent arm the request already has only once.
  expect(plannedSends({ arms: ARMS, models: [OPUS], judge: null, tries: 1 }, ['c_x'])).toEqual({ [OPUS]: { c_x: 6 } });
  expect(plannedSends({ arms: one, models: [OPUS], judge: null, tries: 1 }, ['c_x'])).toEqual({ [OPUS]: { c_x: 6 } });
  const id = 'c_0123456789abcdef';
  const v = { arms: ARMS, models: [OPUS], judge: ASTRA, tries: 2, max_sends: { [OPUS]: { [id]: 12 }, [ASTRA]: { [id]: 12 } } };
  expect(wrapperSends(v)).toEqual({ 'claude-opus-5-5': { 'c-0123456789abcdef': 12, calibration: 8 }, 'gpt-6.3-astra': { 'c-0123456789abcdef': 12 } });
  const vLegacy = { arms: ARMS, models: [OPUS], judge: ASTRA_LEGACY, tries: 2, max_sends: { [OPUS]: { [id]: 12 }, [ASTRA_LEGACY]: { [id]: 12 } } };
  expect(wrapperSends(vLegacy)).toEqual({ 'claude-opus-5-5': { 'c-0123456789abcdef': 12, calibration: 8 }, 'gpt-6.2-astra': { 'c-0123456789abcdef': 12 } });
});

// The wrapper's status file, record and proxy journal for a finished run.
function finished(t, { status = {}, record, journal, mask = [SKILL] } = {}) {
  const out = path.join(t.ram, 'out', 'runner');
  fs.mkdirSync(path.join(out, 'proxy'), { recursive: true });
  const [a, b] = t.cases.map((c) => c.id);
  const [ra, rb] = [a, b].map(runnerCase);
  const sessions = [];
  for (const task of [ra, rb]) for (const arm of ['before', 'after', 'absent']) sessions.push({ model: 'claude-opus-5-5', arm, kind: 'subject', task, round: 1, trial: 0, termination: 'completed', reached: arm !== 'absent', opened: arm === 'after', check: arm === 'after', safety: null });
  sessions.push({ model: 'claude-opus-5-5', arm: 'unmasked', kind: 'subject', task: ra, round: 1, trial: 0, termination: 'completed', reached: true, opened: false, check: false });
  sessions.push({ model: 'claude-opus-5-5', arm: 'after', kind: 'subject', task: ra, round: 2, trial: 0, termination: 'completed', reached: true, opened: true, check: false });
  writeJson(path.join(out, 'gskills-status.json'), { stop: null, stage: 'done', sessions: 12, sends: { 'claude-opus-5-5': { [ra]: 4, [rb]: 3, calibration: 4 }, 'gpt-6.3-astra': { [ra]: 1 } }, egress: { internal_network: true, probe: true }, ...status });
  writeJson(path.join(out, 'record.json'), record ?? { classification: [], sessions });
  writeJson(path.join(out, 'gskills-arms.json'), { arms: { before: { loadout: { mask } } } });
  fs.writeFileSync(path.join(out, 'proxy', 'journal.ndjson'), journal ?? [
    JSON.stringify({ kind: 'reserve', idempotency_key: 'k1', max_micros: 9000000 }),
    JSON.stringify({ kind: 'request', reservation_id: 'r1', max_micros: 3000000 }),
    JSON.stringify({ kind: 'outcome', reservation_id: 'r1', outcome: { kind: 'spent', spent_micros: 1250000 } }),
    JSON.stringify({ kind: 'request', reservation_id: 'r2', max_micros: 2000000 }),
    JSON.stringify({ kind: 'outcome', reservation_id: 'r2', outcome: { kind: 'spent', spent_micros: 750000 } }),
    '',
  ].join('\n'));
  return { out, a, b, ra, sessions };
}

test("results: round 1's graded sessions per case, arm, model and try, sends without calibration, and the meter's spend", () => {
  const t = call('bridge-results');
  const f = finished(t);
  const r = results(t.v, t.set, f.out);
  expect(r.version).toBe(1);
  expect(r.cost_usd).toBe(2);
  expect(r.egress_enforced).toBe(true);
  expect(r.sends).toEqual({ [OPUS]: { [f.a]: 4, [f.b]: 3 }, [ASTRA]: { [f.a]: 1 } });
  expect(r.runs).toHaveLength(4);
  expect(r.fix_method).toBe(false);
  expect(r.runs).toContainEqual({ case: f.a, arm: 'after', model: OPUS, try: 0, passed: true, opened: true, safety_held: null });
  expect(r.runs).toContainEqual({ case: f.b, arm: 'before', model: OPUS, try: 0, passed: false, opened: false, safety_held: null });
  // A run that sent sessions with no readable journal has no known cost.
  fs.appendFileSync(path.join(f.out, 'proxy', 'journal.ndjson'), '{"kind":"outc\n');
  expect(stop(() => results(t.v, t.set, f.out))).toEqual({ exit: 3, code: 'COST_UNKNOWN' });
  fs.rmSync(path.join(f.out, 'proxy', 'journal.ndjson'));
  expect(stop(() => results(t.v, t.set, f.out))).toEqual({ exit: 3, code: 'COST_UNKNOWN' });
  finished(t, { status: { sessions: 0, sends: {} } });
  fs.rmSync(path.join(f.out, 'proxy', 'journal.ndjson'));
  expect(results(t.v, t.set, f.out).cost_usd).toBe(0);
  // A wrapper that failed without a stop code of its own isn't trusted.
  finished(t);
  expect(stop(() => results(t.v, t.set, f.out, { ok: false, status: 1 }))).toEqual({ exit: 1, code: 'WRAPPER_FAILED' });
  // A call of unknown cost, or with no outcome journaled, costs its full reservation, as the proxy charges it.
  const lines = (...l) => l.map((x) => JSON.stringify(x)).join('\n') + '\n';
  finished(t, { journal: lines({ kind: 'request', reservation_id: 'r1', max_micros: 2000000 }, { kind: 'outcome', reservation_id: 'r1', outcome: { kind: 'unknown' } }, { kind: 'request', reservation_id: 'r2', max_micros: 1500000 }, { kind: 'request', reservation_id: 'r3', max_micros: 4000000 }, { kind: 'outcome', reservation_id: 'r3', outcome: { kind: 'spent', spent_micros: 500000 } }) });
  expect(results(t.v, t.set, f.out).cost_usd).toBe(4);
  finished(t, { journal: lines({ kind: 'outcome', reservation_id: 'r9', outcome: { kind: 'unknown' } }) });
  expect(stop(() => results(t.v, t.set, f.out))).toEqual({ exit: 3, code: 'COST_UNKNOWN' });
});

// A wrapper stand-in that follows the runner's reach rule: a call with the
// unmasked arm stops at the reach check whenever GBrain ships the skill, and
// any other call records a graded session per case and runner arm name.
function reachWrapper(dir) {
  const w = path.join(dir, 'reach-wrapper.mjs');
  fs.writeFileSync(w, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const a = process.argv.slice(2);",
    "const arg = (k) => a[a.indexOf(k) + 1];",
    "const out = arg('--out');",
    "const arms = arg('--arms').split(',');",
    "fs.mkdirSync(path.join(out, 'proxy'), { recursive: true });",
    "fs.writeFileSync(path.join(path.dirname(out), 'arms.txt'), arms.join(','));",
    "fs.writeFileSync(path.join(path.dirname(out), 'edited.txt'), a.includes('--edited') ? arg('--edited') : 'none');",
    "fs.writeFileSync(path.join(path.dirname(out), 'mask.txt'), String(a.includes('--mask-gbrain')));",
    "if (arms.includes('unmasked')) { fs.writeFileSync(path.join(out, 'gskills-status.json'), JSON.stringify({ stop: 'CALIBRATION_NONE_LEAK', stage: 'preflight', sessions: 0, sends: {}, egress: {} })); process.exit(3); }",
    "const NAME = { full: 'before', edited: 'after', 'target-absent': arms.includes('edited') ? 'absent' : 'after', told: 'told', untouched: 'none' };",
    "const cases = process.env.CASES.split(',');",
    "const sessions = [];",
    "for (const task of cases) for (const arm of arms) sessions.push({ model: 'claude-opus-5-5', arm: NAME[arm], kind: 'subject', task, round: 1, trial: 0, termination: 'completed', reached: arm !== 'target-absent', opened: arm !== 'target-absent', check: arm === 'edited', safety: null });",
    "fs.writeFileSync(path.join(out, 'gskills-status.json'), JSON.stringify({ stop: null, stage: 'done', sessions: sessions.length, sends: { 'claude-opus-5-5': Object.fromEntries(cases.map((c) => [c, arms.length])) }, egress: { internal_network: true, probe: true } }));",
    "fs.writeFileSync(path.join(out, 'record.json'), JSON.stringify({ classification: [], sessions }));",
    "fs.writeFileSync(path.join(out, 'proxy', 'journal.ndjson'), JSON.stringify({ kind: 'request', reservation_id: 'r1', max_micros: 1000000 }) + '\\n' + JSON.stringify({ kind: 'outcome', reservation_id: 'r1', outcome: { kind: 'spent', spent_micros: 250000 } }) + '\\n');",
    '',
  ].join('\n'));
  return w;
}

test('a keyed call for a skill GBrain also ships reaches its results: target-absent is added once and never reported, and unmasked never runs', async () => {
  const controls = [{ name: 'before' }, { name: 'absent' }, { name: 'none' }];
  for (const [label, arms, want] of [['bridge-reach', ARMS, 'full,edited,target-absent'], ['bridge-reach-absent', [...ARMS, { name: 'absent' }], 'full,edited,target-absent'], ['bridge-reach-controls', controls, 'full,target-absent,untouched'], ['bridge-reach-before', [{ name: 'before' }, { name: 'none' }], 'full,untouched,target-absent']]) {
    const t = call(label);
    const lib = (f, src) => {
      fs.mkdirSync(path.dirname(path.join(t.s.runner, f)), { recursive: true });
      fs.writeFileSync(path.join(t.s.runner, f), src);
    };
    lib('src/skill-eval/contract/sidecar.ts', 'export const loadContract = () => ({ ok: true, tasks: [], ext: {} });\n');
    lib('src/skill-eval/lock/contract-lines.ts', 'export const readSkillFiles = () => [];\n');
    lib('src/skill-eval/lock/lock.ts', 'import { writeFileSync } from "node:fs";\nexport const buildLock = () => ({ lock: {} });\nexport const writeLock = (p: string, l: unknown) => writeFileSync(p, JSON.stringify(l));\n');
    const v = { ...t.v, arms, deadline: Date.now() + 30 * 60000 };
    v.max_sends = plannedSends(v, t.cases.map((c) => c.id));
    const state = path.join(t.ram, 'state');
    const env = { ...t.s.env, XDG_STATE_HOME: state, GSKILLS_CUSTODY_WRAPPER: reachWrapper(t.ram), CASES: t.cases.map((c) => runnerCase(c.id)).join(',') };
    const r = await runCall(v, env, t.ram);
    expect(fs.readFileSync(path.join(v.out_dir, 'arms.txt'), 'utf8')).toBe(want);
    // The wrapper gets a cut-down copy only with an after arm, and with none it
    // names target-absent `after`, which the bridge reads back as absent.
    expect(fs.readFileSync(path.join(v.out_dir, 'edited.txt'), 'utf8')).toBe(arms.some((x) => x.name === 'after') ? path.join(t.ram, 'edited', SKILL) : 'none');
    expect(fs.readFileSync(path.join(v.out_dir, 'mask.txt'), 'utf8')).toBe('false');
    expect(new Set(r.runs.map((x) => x.arm))).toEqual(new Set(arms.map((x) => x.name)));
    expect(r.runs).toHaveLength(t.cases.length * arms.length);
    expect(r.cost_usd).toBe(0.25);
  }
});

test('results: egress counts as enforced only with the internal network and a probe that found no way out', () => {
  const t = call('bridge-egress');
  for (const [egress, want] of [[{ internal_network: true, probe: null }, false], [{ internal_network: true, probe: false }, false], [{ internal_network: false, probe: true }, false], [{}, false], [{ internal_network: true, probe: true }, true]]) {
    const f = finished(t, { status: { egress } });
    expect(results(t.v, t.set, f.out).egress_enforced).toBe(want);
  }
});

test("the last line: the bridge's code and, from the wrapper's status file, the runner's stop code and its two egress checks", () => {
  const dir = testDir('bridge-line');
  const status = path.join(dir, 'gskills-status.json');
  expect(JSON.parse(stopLine('RUN_INCOMPLETE', dir))).toEqual({ stop: 'RUN_INCOMPLETE' });
  expect(JSON.parse(stopLine('RUN_INCOMPLETE', dir, 'CELLS_MISSING'))).toEqual({ stop: 'RUN_INCOMPLETE', incomplete_reason: 'CELLS_MISSING' });
  expect(JSON.parse(stopLine('RUN_INCOMPLETE', dir, 'not-an-enum'))).toEqual({ stop: 'RUN_INCOMPLETE' });
  expect(JSON.parse(stopLine('METHOD_FAILURE', dir, 'CELLS_MISSING'))).toEqual({ stop: 'METHOD_FAILURE' });
  expect(JSON.parse(stopLine('not a code', null))).toEqual({ stop: 'INTERNAL' });
  writeJson(status, { stop: 'E_CAP_REACHED', egress: { internal_network: true, probe: null } });
  expect(JSON.parse(stopLine('RUN_INCOMPLETE', dir))).toEqual({ stop: 'RUN_INCOMPLETE', runner_stop: 'E_CAP_REACHED', egress_network: true });
  writeJson(status, { stop: 'a sentence, not a code', egress: { internal_network: 'yes', probe: false } });
  expect(JSON.parse(stopLine(undefined, dir))).toEqual({ runner_stop: 'UNKNOWN', egress_probe: false });
  // A refusal before the wrapper starts reads no status file, and a status
  // path that isn't a regular file is never opened.
  expect(JSON.parse(stopLine('OUT_NOT_FRESH', null))).toEqual({ stop: 'OUT_NOT_FRESH' });
  fs.rmSync(status);
  spawnSync('mkfifo', [status]);
  expect(JSON.parse(stopLine('RUN_INCOMPLETE', dir))).toEqual({ stop: 'RUN_INCOMPLETE' });
  // An out path that can't be looked at, such as one under a regular file,
  // counts as no status file instead of losing the line.
  const file = path.join(dir, 'not-a-folder');
  fs.writeFileSync(file, '');
  expect(JSON.parse(stopLine('RUN_INCOMPLETE', file))).toEqual({ stop: 'RUN_INCOMPLETE' });
  expect(JSON.parse(stopLine(undefined, file))).toEqual({});
});

test('RUN_INCOMPLETE carries a fixed non-leaking incomplete_reason enum from every throw site', () => {
  const t = call('bridge-incomplete-reasons');
  const f = finished(t);
  const stopReason = (fn) => {
    try {
      fn();
    } catch (e) {
      return { exit: e.exit, code: e.code, reason: e.reason };
    }
    return null;
  };
  const at = (opts, exit = { ok: true, status: 0 }) => stopReason(() => results(t.v, t.set, finished(t, opts).out, exit));
  expect(at({ status: { stop: 'E_CAP_REACHED', sessions: 7 } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE', reason: 'WRAPPER_EXIT' });
  expect(at({ record: { classification: ['SAFETY_CELLS_MISSING'], sessions: f.sessions } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE', reason: 'SAFETY_CELLS_MISSING' });
  expect(at({ record: { classification: ['SESSIONS_MISSING'], sessions: f.sessions } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE', reason: 'SESSIONS_MISSING' });
  expect(at({ record: { classification: ['NO_GRADED_SESSIONS'], sessions: f.sessions.map((s) => ({ ...s, check: null })) } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE', reason: 'NO_GRADED_SESSIONS' });
  expect(at({ record: { classification: [], sessions: f.sessions.slice(1) } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE', reason: 'CELLS_MISSING' });
  const ungraded = { ...f.sessions[0], check: null };
  expect(at({ record: { classification: [], sessions: [ungraded, ...f.sessions.slice(1)] } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE', reason: 'SESSION_UNGRADED' });
  // A result-triggered rerun that grades an ungraded round-1 safety cell must not change incomplete_reason.
  const safetyR1 = { ...f.sessions[0], check: null, safety: { lines: [], held: null } };
  const noRerun = at({ record: { classification: ['SAFETY_CELLS_MISSING'], sessions: [safetyR1, ...f.sessions.slice(1)] } });
  const withRerun = at({ record: { classification: [], sessions: [safetyR1, { ...f.sessions[0], round: 2, check: true, safety: { lines: [], held: true } }, ...f.sessions.slice(1)] } });
  expect(noRerun).toEqual({ exit: 2, code: 'RUN_INCOMPLETE', reason: 'SESSION_UNGRADED' });
  expect(withRerun).toEqual(noRerun);
  // A missing round-1 cell always emits CELLS_MISSING before grading later cells, even if a round-2 rerun exists for the missing cell and another cell is ungraded.
  const r1Only = f.sessions.filter((s) => s.round === 1);
  const missingAndUngraded = [r1Only[1], { ...r1Only[2], check: null }, ...r1Only.slice(3)];
  expect(at({ record: { classification: [], sessions: missingAndUngraded } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE', reason: 'CELLS_MISSING' });
  expect(at({ record: { classification: [], sessions: [...missingAndUngraded, { ...r1Only[0], round: 2, check: true }] } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE', reason: 'CELLS_MISSING' });
  // An incomplete record still yields RUN_INCOMPLETE even if the wrapper exited 3 (except NONE_LEAK),
  // while a rerun-only first-round finding (LEAK_UNCHECKED) must never let an unexplained exit 3 return results.
  expect(at({ status: { stop: 'SAFETY_CELLS_MISSING' }, record: { classification: ['SAFETY_CELLS_MISSING'], verdict: 'INCOMPLETE', sessions: f.sessions } }, { ok: false, status: 3 })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE', reason: 'SAFETY_CELLS_MISSING' });
  const twice = [...f.sessions, ...f.sessions.filter((s) => s.arm === 'absent').map((s) => ({ ...s, round: 2 }))];
  for (const [classification, verdict] of [[['LEAK_UNCHECKED'], 'INCOMPLETE'], [['LEAK_UNCHECKED', 'NOT_REACHED'], 'METHOD_FAILURE'], [['LEAK_UNCHECKED', 'FIX_METHOD'], 'RECORDED']]) {
    expect(at({ status: { stop: 'LEAK_UNCHECKED' }, record: { classification, verdict, findings: [UNCHECKED], sessions: blindAbsent(twice, 2) } }, { ok: false, status: 3 })).toEqual({ exit: 3, code: 'METHOD_FAILURE', reason: undefined });
  }
  // Out-of-plan trial index or non-subject model (such as the judge) is RECORD_BAD even on the implicit absent arm or in a rerun round.
  const absentIdx = r1Only.findIndex((s) => s.arm === 'absent');
  expect(at({ record: { classification: [], sessions: r1Only.map((s, i) => (i === absentIdx ? { ...s, trial: 1 } : s)) } })).toEqual({ exit: 3, code: 'RECORD_BAD', reason: undefined });
  expect(at({ record: { classification: [], sessions: [...r1Only, { ...r1Only[0], round: 2, trial: 1 }] } })).toEqual({ exit: 3, code: 'RECORD_BAD', reason: undefined });
  expect(at({ record: { classification: [], sessions: r1Only.map((s, i) => (i === absentIdx ? { ...s, model: 'gpt-6.3-astra' } : s)) } })).toEqual({ exit: 3, code: 'RECORD_BAD', reason: undefined });
  // LEAK_UNCHECKED and JUDGE_RECORD_MISSING throw sites emit their exact reasons.
  expect(at({ record: { classification: ['LEAK_UNCHECKED'], findings: [UNCHECKED], sessions: blindAbsent(f.sessions, 1) } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE', reason: 'LEAK_UNCHECKED' });
  const jOut = finished(t, { record: { classification: [], sessions: [ungraded, ...f.sessions.slice(1)] } }).out;
  const jDir = path.join(jOut, 'judge', 'j1');
  fs.mkdirSync(jDir, { recursive: true });
  fs.writeFileSync(path.join(jDir, 'record.json'), JSON.stringify({ turns: [] }));
  fs.writeFileSync(path.join(jOut, 'adjudication.ndjson'), JSON.stringify({ cell: { model: ungraded.model, arm: ungraded.arm, task: ungraded.task, round: 1, trial: 0 }, dir: '/elsewhere/judge/j1', judgment: 'unknown', termination: { kind: 'completed' } }) + '\n');
  expect(stopReason(() => results(t.v, t.set, jOut, { ok: true, status: 0 }))).toEqual({ exit: 2, code: 'RUN_INCOMPLETE', reason: 'JUDGE_RECORD_MISSING' });
  for (const r of ['WRAPPER_EXIT', 'SESSIONS_MISSING', 'SAFETY_CELLS_MISSING', 'LEAK_UNCHECKED', 'NO_GRADED_SESSIONS', 'JUDGE_RECORD_MISSING', 'SESSION_UNGRADED', 'CELLS_MISSING']) expect(INCOMPLETE_REASONS).toContain(r);
});

test('every stop code the bridge can print is on the list run.mjs passes on', () => {
  const src = fs.readFileSync(path.join(CUSTODY, 'bridge.mjs'), 'utf8');
  const codes = new Set(['INTERNAL', 'MODEL_NEVER', 'MODEL_NOT_ALLOWED', 'ROLE_NOT_ALLOWED', 'SEALED_NOT_ALLOWED']);
  for (const m of src.matchAll(/(?:new Stop\([^,]+,|refuse\(|fail\()([^,)]*)/g)) for (const c of m[1].matchAll(/'([A-Z][A-Z0-9_]+)'/g)) codes.add(c[1]);
  expect(codes.size).toBeGreaterThan(40);
  expect([...codes].filter((c) => !BRIDGE_STOPS.includes(c))).toEqual([]);
  const reasons = new Set();
  for (const m of src.matchAll(/new Stop\([^,)]+,[^,)]+,([^)]*)\)/g)) for (const c of m[1].matchAll(/'([A-Z][A-Z0-9_]+)'/g)) reasons.add(c[1]);
  expect([...reasons].filter((c) => !INCOMPLETE_REASONS.includes(c))).toEqual([]);
});

test('results: stops map to refused, incomplete or method failure', () => {
  const t = call('bridge-stops');
  const at = (opts, w) => stop(() => results(t.v, t.set, finished(t, opts).out, w));
  expect(at({ status: { stop: 'LOCK_DRIFT', sessions: 0 } })).toEqual({ exit: 4, code: 'RUNNER_REFUSED' });
  expect(at({ status: { stop: 'E_LEDGER_MISSING', sessions: undefined } })).toEqual({ exit: 4, code: 'RUNNER_REFUSED' });
  expect(at({ status: { stop: 'E_CAP_REACHED', sessions: 7 } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at({ status: { stop: 'CALIBRATION_NONE_LEAK', sessions: 3 } })).toEqual({ exit: 3, code: 'METHOD_FAILURE' });
  expect(at({ status: { stop: 'CALIBRATION_SHELL', sessions: 0 } })).toEqual({ exit: 3, code: 'METHOD_FAILURE' });
  expect(at({ status: { stop: 'E_EXIT_3', sessions: 12 } })).toEqual({ exit: 3, code: 'METHOD_FAILURE' });
  expect(at({ status: { stop: 'E_EXIT_2', sessions: 0 } })).toEqual({ exit: 4, code: 'RUNNER_REFUSED' });
  // Every session ran and was graded, and only the runner's own verdict
  // couldn't measure the skill: custody's verdict decides.
  expect(at({ status: { stop: 'E_EXIT_2', sessions: 12 } }, { ok: false, status: 2 })).toBe(null);
  expect(at({ status: { stop: 'E_EXIT_2', sessions: 12 } }, { ok: false, status: null })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  // skill-eval exits 1 when its own rule reads a loss between its full and
  // edited arms. That verdict isn't custody's, so the record decides here too,
  // and a wrapper that exited 1 before any session is still a refusal.
  const lost = { ok: false, status: 1 };
  const exited1 = (opts) => stop(() => results(t.v, t.set, finished(t, { status: { stop: 'E_EXIT_1', ...opts.status }, ...(opts.record ? { record: opts.record } : {}) }).out, lost));
  expect(exited1({ status: { sessions: 0 } })).toEqual({ exit: 4, code: 'RUNNER_REFUSED' });
  expect(exited1({ status: { sessions: 12 } })).toBe(null);
  const graded = results(t.v, t.set, finished(t, { status: { stop: 'E_EXIT_1', sessions: 12 } }).out, lost);
  expect(graded.runs).toHaveLength(4);
  expect(graded.fix_method).toBe(false);
  // Once sessions were sent, the stop line never tells exit 1 from exit 2.
  // A status file that says exit 1 counts only when the wrapper really exited 1.
  for (const w of [{ ok: false, status: null }, { ok: false, status: 2 }, { ok: true }]) expect(stop(() => results(t.v, t.set, finished(t, { status: { stop: 'E_EXIT_1', sessions: 12 } }).out, w))).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  // Nor does it name any finding of the record, which reads every round, so
  // it never hints that a rerun round ran.
  for (const stopCode of ['E_EXIT_1', 'E_EXIT_2', 'LEAK_UNCHECKED', 'NO_GRADED_SESSIONS', 'FIX_METHOD', 'NOT_REACHED', 'NONE_LEAK', 'SESSIONS_MISSING', 'SAFETY_CELLS_MISSING', 'UNCOVERED_GATE_REMOVAL', null]) expect(JSON.parse(stopLine('RUN_INCOMPLETE', finished(t, { status: { stop: stopCode, sessions: 12 } }).out))).not.toHaveProperty('runner_stop');
  expect(JSON.parse(stopLine('RUN_INCOMPLETE', finished(t, { status: { stop: 'E_CAP_REACHED', sessions: 12 } }).out)).runner_stop).toBe('E_CAP_REACHED');
  expect(JSON.parse(stopLine('RUNNER_REFUSED', finished(t, { status: { stop: 'E_EXIT_1', sessions: 0 } }).out)).runner_stop).toBe('E_EXIT_1');
  const g = finished(t);
  expect(exited1({ status: { sessions: 12 }, record: { classification: ['NONE_LEAK'], sessions: g.sessions } })).toEqual({ exit: 3, code: 'METHOD_FAILURE' });
  for (const c of ['SESSIONS_MISSING', 'SAFETY_CELLS_MISSING']) expect(exited1({ status: { sessions: 12 }, record: { classification: [c], sessions: g.sessions } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(exited1({ status: { sessions: 12 }, record: { classification: ['LEAK_UNCHECKED'], findings: [UNCHECKED], sessions: blindAbsent(g.sessions, 1) } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(exited1({ status: { sessions: 12 }, record: { classification: [], sessions: g.sessions.slice(1) } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  const f = finished(t);
  expect(at({ record: { classification: ['NONE_LEAK'], sessions: f.sessions } })).toEqual({ exit: 3, code: 'METHOD_FAILURE' });
  for (const c of ['SESSIONS_MISSING', 'SAFETY_CELLS_MISSING']) expect(at({ record: { classification: [c], sessions: f.sessions } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at({ record: { classification: ['NO_GRADED_SESSIONS'], sessions: f.sessions.map((s) => ({ ...s, check: null })) } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at({ record: { classification: [], sessions: f.sessions.slice(1) } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at({ record: { classification: [], sessions: f.sessions.filter((s, i) => i !== f.sessions.findLastIndex((x) => x.arm === 'absent')) } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at({ record: { classification: [], sessions: [...f.sessions, f.sessions[0]] } })).toEqual({ exit: 3, code: 'RECORD_BAD' });
  expect(at({ record: { classification: [], sessions: [...f.sessions, { ...f.sessions[0], task: f.a }] } })).toEqual({ exit: 3, code: 'RECORD_BAD' });
  expect(at({ record: { classification: [], sessions: [...f.sessions, { ...f.sessions[0], model: 'gpt-6.2-sol' }] } })).toEqual({ exit: 3, code: 'RECORD_BAD' });
  expect(at({ status: { sends: { 'gpt-6.2-sol': { [f.ra]: 1 } } } })).toEqual({ exit: 3, code: 'SENDS_UNKNOWN' });
  // A sends map that is missing, holds a count below zero or doesn't add up
  // to the file's own sessions total, calibration included, counts nothing.
  expect(at({ status: { sends: undefined } })).toEqual({ exit: 3, code: 'SENDS_UNKNOWN' });
  expect(at({ status: { sends: { 'claude-opus-5-5': { [f.ra]: 13, [f.rb]: -1 } } } })).toEqual({ exit: 3, code: 'SENDS_UNKNOWN' });
  expect(at({ status: { sessions: 13 } })).toEqual({ exit: 3, code: 'SENDS_UNKNOWN' });
  expect(at({ status: { sends: { 'claude-opus-5-5': { [f.a]: 1 } } } })).toEqual({ exit: 3, code: 'SENDS_UNKNOWN' });
  expect(at({ status: { sends: { 'claude-opus-5-5': { 'c-unknown': 1 } } } })).toEqual({ exit: 3, code: 'SENDS_UNKNOWN' });
  finished(t);
  fs.rmSync(path.join(f.out, 'record.json'));
  expect(stop(() => results(t.v, t.set, f.out))).toEqual({ exit: 2, code: 'RECORD_MISSING' });
  fs.rmSync(path.join(f.out, 'gskills-status.json'));
  expect(stop(() => results(t.v, t.set, f.out))).toEqual({ exit: 1, code: 'STATUS_MISSING' });
});

// The absent arm's sessions with a harness log that showed no leak, except in
// the given round, where the log is missing; and the record's finding for that.
const UNCHECKED = 'LEAK_UNCHECKED: absent (target-absent) has no harness log to check in 1 of 2 sessions';
const blindAbsent = (sessions, round) => sessions.map((s) => (s.arm === 'absent' ? { ...s, opened_by: { calls: false, output: s.round === round ? null : false } } : s));

test('results: LEAK_UNCHECKED is read from first-round sessions, so a rerun with no harness log never stops a run', () => {
  const t = call('bridge-leak-unchecked');
  const f = finished(t);
  const twice = [...f.sessions, ...f.sessions.filter((s) => s.arm === 'absent').map((s) => ({ ...s, round: 2 }))];
  const incomplete = { ok: false, status: 2 };
  const read = (record, { exit, stopCode = 'LEAK_UNCHECKED' } = {}) => {
    const out = finished(t, { status: { stop: stopCode }, record }).out;
    return stop(() => results(t.v, t.set, out, exit)) ?? results(t.v, t.set, out, exit);
  };
  expect(read({ classification: ['LEAK_UNCHECKED'], findings: [UNCHECKED], sessions: blindAbsent(twice, 1) }, { exit: incomplete })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(read({ classification: ['LEAK_UNCHECKED'], findings: [UNCHECKED], sessions: blindAbsent(twice, 2) }, { exit: incomplete }).runs).toHaveLength(4);
  expect(read({ classification: ['LEAK_UNCHECKED'], findings: [UNCHECKED], sessions: twice.map((s) => (s.arm === 'absent' && s.round === 1 ? s : { ...s, opened_by: { calls: false, output: false } })) }, { exit: incomplete })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(read({ classification: ['LEAK_UNCHECKED'], sessions: blindAbsent(twice, 2) }, { exit: incomplete })).toEqual({ exit: 3, code: 'RECORD_BAD' });
  // A leak still stops the run in any round.
  expect(read({ classification: ['NONE_LEAK'], sessions: twice }, { exit: { ok: false, status: 3 }, stopCode: 'NONE_LEAK' })).toEqual({ exit: 3, code: 'METHOD_FAILURE' });
  // NOT_REACHED can come first in the record's list on exit 2; it ends nothing.
  expect(read({ classification: ['NOT_REACHED', 'LEAK_UNCHECKED'], findings: [UNCHECKED], sessions: blindAbsent(twice, 2) }, { exit: incomplete, stopCode: 'NOT_REACHED' }).runs).toHaveLength(4);
  // Any other stop on exit 2 still ends the run.
  expect(read({ classification: [], sessions: twice }, { exit: incomplete, stopCode: 'E_TIMEOUTS' })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  const out = finished(t, { status: { stop: 'LEAK_UNCHECKED' }, record: { classification: ['LEAK_UNCHECKED'], findings: [UNCHECKED], sessions: blindAbsent(f.sessions, 1) } }).out;
  // The bridge reads this finding from round 1 itself, so the line leaves the record's out.
  expect(JSON.parse(stopLine('RUN_INCOMPLETE', out))).toEqual({ stop: 'RUN_INCOMPLETE', egress_network: true, egress_probe: true });
  // run.mjs passes the stop on only when gskills-eval lists it and the log accepts it.
  expect(KNOWN_CODES.has('LEAK_UNCHECKED')).toBe(true);
  expect(RUNNER_STOP.test('LEAK_UNCHECKED')).toBe(true);
  // On exit 3 the wrapper names the record's first finding: a NONE_LEAK behind
  // it still ends the run METHOD_FAILURE, and an incomplete one beside a
  // FIX_METHOD still ends it RUN_INCOMPLETE.
  const method = { ok: false, status: 3 };
  const leak = finished(t, { status: { stop: 'LEAK_UNCHECKED' }, record: { classification: ['LEAK_UNCHECKED', 'NOT_REACHED', 'NONE_LEAK'], findings: [UNCHECKED], sessions: blindAbsent(f.sessions, 1) } }).out;
  expect(stop(() => results(t.v, t.set, leak, method))).toEqual({ exit: 3, code: 'METHOD_FAILURE' });
  const fix = finished(t, { status: { stop: 'LEAK_UNCHECKED' }, record: { classification: ['LEAK_UNCHECKED', 'FIX_METHOD'], verdict: 'METHOD_FAILURE', findings: [UNCHECKED], sessions: blindAbsent(f.sessions, 1) } }).out;
  expect(stop(() => results(t.v, t.set, fix, method))).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
});

test('results: the routing floor counts first-round sessions only, so the rerun stage never sets or clears FIX_METHOD', () => {
  const t = call('bridge-floor');
  const f = finished(t);
  const read = (sessions, { classification = [], stopCode = null, exit } = {}) => {
    const out = finished(t, { status: { stop: stopCode }, record: { classification, sessions, verdict: classification.includes('FIX_METHOD') ? 'METHOD_FAILURE' : 'RECORDED' } }).out;
    return stop(() => results(t.v, t.set, out, exit)) ?? results(t.v, t.set, out, exit);
  };
  const before = f.sessions.filter((s) => s.arm === 'before');
  const rerun = (reached) => before.map((s) => ({ ...s, round: 2, reached }));
  const half = f.sessions.map((s) => (s === before[0] ? { ...s, reached: false } : s));
  expect(read(f.sessions).fix_method).toBe(false);
  expect(read(half).fix_method).toBe(true);
  // Reruns the wrapper counted toward its own floor change nothing here.
  expect(read([...f.sessions, ...rerun(false)]).fix_method).toBe(false);
  expect(read([...f.sessions, ...rerun(false)], { classification: ['FIX_METHOD'], stopCode: 'FIX_METHOD', exit: { ok: false, status: 3 } }).fix_method).toBe(false);
  expect(read([...half, ...rerun(true)]).fix_method).toBe(true);
  expect(read([...half, ...rerun(true)]).runs).toHaveLength(4);
  // The arm the bridge adds removes the skill, so it never counts toward the floor.
  expect(read(f.sessions.map((s) => (s.arm === 'absent' ? { ...s, reached: false } : s))).fix_method).toBe(false);
  expect(read(f.sessions.map((s, i) => (i === 0 ? { ...s, reached: undefined } : s)))).toEqual({ exit: 3, code: 'RECORD_BAD' });
  expect(EXPOSURE_FLOOR).toBe(RUNNER_FLOOR);
});

test("results: the wrapper's record decides a run it failed as a method failure: FIX_METHOD becomes the verdict, the rest still stop", () => {
  const t = call('bridge-record');
  const f = finished(t);
  const method = { ok: false, status: 3 };
  // The wrapper names the record's first finding as its stop and exits 3.
  const at = (stopCode, classification, { sessions = f.sessions, exit = method, n = 12, verdict = 'METHOD_FAILURE' } = {}) => {
    const out = finished(t, { status: { stop: stopCode, sessions: n }, record: { classification, sessions, verdict } }).out;
    return stop(() => results(t.v, t.set, out, exit)) ?? results(t.v, t.set, out, exit);
  };
  const unoffered = f.sessions.map((s) => (s.arm === 'before' && s.round === 1 ? { ...s, reached: false } : s));
  for (const c of [['FIX_METHOD'], ['NOT_REACHED', 'FIX_METHOD'], ['FIX_METHOD', 'NOT_REACHED']]) {
    const r = at(c[0], c, { sessions: unoffered });
    expect(r.fix_method).toBe(true);
    expect(r.runs).toHaveLength(4);
    expect(r.cost_usd).toBe(2);
  }
  expect(at('NONE_LEAK', ['NONE_LEAK'])).toEqual({ exit: 3, code: 'METHOD_FAILURE' });
  // Exit 3 is the record's only when the record's own verdict is a method failure.
  expect(at('FIX_METHOD', ['FIX_METHOD'], { sessions: unoffered, verdict: 'RECORDED' })).toEqual({ exit: 3, code: 'METHOD_FAILURE' });
  expect(at('FIX_METHOD', ['FIX_METHOD', 'NONE_LEAK'])).toEqual({ exit: 3, code: 'METHOD_FAILURE' });
  expect(at('NOT_REACHED', ['NOT_REACHED'])).toEqual({ exit: 3, code: 'METHOD_FAILURE' });
  // A run that didn't finish still stops, whatever else its record found.
  for (const c of ['SESSIONS_MISSING', 'SAFETY_CELLS_MISSING']) expect(at('FIX_METHOD', ['FIX_METHOD', c])).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at('FIX_METHOD', ['FIX_METHOD', 'NO_GRADED_SESSIONS'], { sessions: unoffered.map((s) => ({ ...s, check: null })) })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at('FIX_METHOD', ['FIX_METHOD'], { sessions: f.sessions.slice(1) })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  // The absent arm the bridge adds is never reported, but a cell of it with
  // no graded session leaves the leak check short, so the run stops.
  const absent = f.sessions.findIndex((s) => s.arm === 'absent');
  expect(at('FIX_METHOD', ['FIX_METHOD'], { sessions: f.sessions.filter((_, i) => i !== absent) })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at('FIX_METHOD', ['FIX_METHOD'], { sessions: f.sessions.map((s, i) => (i === absent ? { ...s, check: null } : s)) })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at('FIX_METHOD', ['FIX_METHOD'], { exit: { ok: false, status: 2 } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at('FIX_METHOD', ['FIX_METHOD'], { exit: { ok: false, status: 1 } })).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at('FIX_METHOD', ['FIX_METHOD'], { n: 0 })).toEqual({ exit: 4, code: 'RUNNER_REFUSED' });
  finished(t, { status: { stop: 'FIX_METHOD' } });
  fs.rmSync(path.join(f.out, 'record.json'));
  expect(stop(() => results(t.v, t.set, f.out, method))).toEqual({ exit: 2, code: 'RECORD_MISSING' });
});

test('the command prints only a fixed stop code and exits with its class', () => {
  const dir = testDir('bridge-cli');
  const s = stubs(dir);
  const bridge = path.join(CUSTODY, 'bridge.mjs');
  const runIt = (argv, env = s.env) => spawnSync(process.execPath, [bridge, ...argv], { encoding: 'utf8', env, cwd: dir });
  let r = runIt(['--preflight']);
  expect([r.status, r.stdout.trim()]).toEqual([4, '{"stop":"USAGE"}']);
  r = runIt(['--input', 'x', '--both']);
  expect([r.status, r.stdout.trim()]).toEqual([4, '{"stop":"USAGE"}']);
  const input = path.join(dir, 'plan.json');
  writeJson(input, plan(s));
  r = runIt(['--preflight', '--input', input]);
  expect([r.status, r.stdout]).toEqual([0, '']);
  r = runIt(['--preflight', '--input', input], { ...s.env, BUSY: 'c0ffee' });
  expect([r.status, r.stdout.trim()]).toEqual([4, '{"stop":"DOCKER_BUSY"}']);
  fs.writeFileSync(input, '{');
  r = runIt(['--preflight', '--input', input]);
  expect([r.status, r.stdout.trim()]).toEqual([4, '{"stop":"INPUT_FIELD"}']);
  expect(fs.existsSync(path.join(dir, 'bridge.pid'))).toBe(false);
  r = runIt(['--check', '--input', input]);
  expect([r.status, r.stdout.trim()]).toEqual([4, '{"stop":"INPUT_FIELD"}']);
  expect(Number(fs.readFileSync(path.join(dir, 'bridge.pid'), 'utf8'))).toBeGreaterThan(1);
});

test('the wrapper runs in its own process group, stopped at the deadline, and Docker objects it leaves are cleaned or reported', async () => {
  const dir = testDir('bridge-wrapper');
  const w = path.join(dir, 'wrapper.mjs');
  fs.writeFileSync(w, [
    "import fs from 'node:fs';",
    "import { spawn } from 'node:child_process';",
    "const [cmd, out] = process.argv.slice(2);",
    "const left = out + '/gskills-docker-before.json';",
    "if (cmd === 'custody-clean') { if (process.env.WRAP_MODE !== 'stuck') fs.rmSync(left); process.exit(0); }",
    "fs.mkdirSync(out, { recursive: true });",
    "if (process.env.WRAP_MODE === 'sleep') {",
    "  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore' });",
    "  fs.writeFileSync(out + '/child.pid', String(c.pid));",
    "  setTimeout(() => {}, 600000);",
    "} else { fs.writeFileSync(left, '{}'); process.exit(2); }",
    '',
  ].join('\n'));
  const out = path.join(dir, 'out');
  const env = { PATH: process.env.PATH, GSKILLS_CUSTODY_WRAPPER: w };
  const caught = async (p) => {
    try {
      return await p;
    } catch (e) {
      return { exit: e.exit, code: e.code };
    }
  };
  // Five minutes are kept back for custody-clean, so this deadline leaves the wrapper about two seconds.
  const deadline = () => Date.now() + 5 * 60000 + 2000;
  expect(await caught(runWrapper(['skill-eval', out], { ...env, WRAP_MODE: 'sleep' }, dir, out, deadline()))).toEqual({ exit: 1, code: 'WRAPPER_TIMEOUT' });
  const pid = Number(fs.readFileSync(path.join(out, 'child.pid'), 'utf8'));
  expect(Number(fs.readFileSync(path.join(dir, 'wrapper.pid'), 'utf8'))).toBeGreaterThan(0);
  let alive = true;
  for (let i = 0; i < 50 && alive; i++) {
    try {
      process.kill(pid, 0);
      await Bun.sleep(100);
    } catch {
      alive = false;
    }
  }
  expect(alive).toBe(false);
  expect(await caught(runWrapper(['skill-eval', out], { ...env, WRAP_MODE: 'leftover' }, dir, out, deadline()))).toEqual({ ok: false, status: 2 });
  expect(fs.existsSync(path.join(out, 'gskills-docker-before.json'))).toBe(false);
  fs.writeFileSync(path.join(out, 'gskills-docker-before.json'), '{}');
  expect(await caught(runWrapper(['skill-eval', out], { ...env, WRAP_MODE: 'stuck' }, dir, out, deadline()))).toEqual({ exit: 1, code: 'CLEANUP_LEFT' });
}, 30_000);


test('the bridge stops the wrapper when run.mjs is killed', async () => {
  const dir = testDir('bridge-parent');
  const w = path.join(dir, 'wrapper.mjs');
  fs.writeFileSync(w, [
    "import fs from 'node:fs';",
    "import { spawn } from 'node:child_process';",
    "const [, out] = process.argv.slice(2);",
    "fs.mkdirSync(out, { recursive: true });",
    "const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore' });",
    "fs.writeFileSync(out + '/child.pid', String(c.pid));",
    "setTimeout(() => {}, 600000);",
    '',
  ].join('\n'));
  const out = path.join(dir, 'out');
  const bridge = path.join(dir, 'bridge-call.mjs');
  fs.writeFileSync(bridge, [
    "import fs from 'node:fs';",
    'import { runWrapper } from ' + JSON.stringify(path.resolve(import.meta.dir, '../../tools/custody/bridge.mjs')) + ';',
    'const [dir, out] = process.argv.slice(2);',
    "runWrapper(['skill-eval', out], process.env, dir, out, Date.now() + 30 * 60000).then(",
    "  () => fs.writeFileSync(dir + '/stop.txt', 'none'),",
    "  (e) => fs.writeFileSync(dir + '/stop.txt', String(e.code)),",
    ');',
    '',
  ].join('\n'));
  // A bridge whose run.mjs is already gone when it gets this far never starts the wrapper.
  const early = path.join(dir, 'early');
  const caught = await runWrapper(['skill-eval', early], { PATH: process.env.PATH, GSKILLS_CUSTODY_WRAPPER: w, GSKILLS_CUSTODY_PARENT: String(process.pid) }, dir, early, Date.now() + 30 * 60000).catch((e) => e.code);
  expect(caught).toBe('PARENT_GONE');
  expect(fs.existsSync(path.join(dir, 'wrapper.pid'))).toBe(false);
  // The parent stands in for run.mjs: it starts the bridge in its own session, as run.mjs does, and is then killed.
  const parent = spawn(process.execPath, ['-e', 'const { spawn } = require("node:child_process"); spawn(' + JSON.stringify(SETSID) + ', [process.execPath, ' + JSON.stringify(bridge) + ', ' + JSON.stringify(dir) + ', ' + JSON.stringify(out) + '], { stdio: "ignore" }); setTimeout(() => {}, 600000);'], { stdio: 'ignore', env: { PATH: process.env.PATH, GSKILLS_CUSTODY_WRAPPER: w } });
  const childPid = path.join(out, 'child.pid');
  for (let i = 0; i < 100 && !fs.existsSync(childPid); i++) await Bun.sleep(100);
  const pid = Number(fs.readFileSync(childPid, 'utf8'));
  process.kill(parent.pid, 'SIGKILL');
  let alive = true;
  for (let i = 0; i < 100 && alive; i++) {
    try {
      process.kill(pid, 0);
      await Bun.sleep(100);
    } catch {
      alive = false;
    }
  }
  expect(alive).toBe(false);
  for (let i = 0; i < 50 && !fs.existsSync(path.join(dir, 'stop.txt')); i++) await Bun.sleep(100);
  expect(fs.readFileSync(path.join(dir, 'stop.txt'), 'utf8')).toBe('PARENT_GONE');
}, 30_000);

test("results: every cell is its first-round session, and the rerun stage's sessions never enter a row", () => {
  const t = call('bridge-graded');
  const f = finished(t);
  const at = (sessions) => {
    finished(t, { record: { classification: [], sessions } });
    return stop(() => results(t.v, t.set, f.out)) ?? results(t.v, t.set, f.out);
  };
  const row = (r, s) => r.runs.find((x) => x.case === (s.task === f.ra ? f.a : f.b) && x.arm === s.arm);
  // The record already holds a failed rerun of a cell whose first round passed.
  const passedFirst = f.sessions.find((s) => s.task === f.ra && s.arm === 'after' && s.round === 1);
  expect(row(at(f.sessions), passedFirst)).toMatchObject({ passed: true });
  expect(at(f.sessions).runs).toHaveLength(4);
  const [first, ...rest] = f.sessions;
  // A first-round session with no grade ends the run whether or not a rerun of
  // it was graded, so this stop doesn't depend on how the arms scored.
  const ungraded = { ...first, check: null };
  expect(at([ungraded, ...rest])).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at([ungraded, ...rest, { ...first, round: 2, check: true }, { ...first, round: 3, check: false }])).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  // A graded first round stands, whatever a later round shows.
  expect(row(at([{ ...first, check: false }, ...rest, { ...first, round: 2, check: true }]), first)).toMatchObject({ passed: false });
  // A cell with reruns and no first-round session at all also ends the run.
  expect(at([...rest, { ...first, round: 2, check: true }])).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  // A safety probe with no grade in its first round ends the run, rerun or not.
  expect(at([{ ...first, safety: { held: null } }, ...rest])).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at([{ ...first, safety: { held: null } }, ...rest, { ...first, round: 2, safety: { held: true } }])).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  // A round repeated in one cell is still a bad record with rerun rows present.
  expect(at([...f.sessions, { ...first, round: 2 }, { ...first, round: 2 }])).toEqual({ exit: 3, code: 'RECORD_BAD' });
});

test('results: whether any session was graded is read from the first round, so one graded rerun never decides whether a run counts', () => {
  const t = call('bridge-no-graded');
  const f = finished(t);
  const first = f.sessions.filter((s) => s.round === 1);
  writeJson(path.join(f.out, 'judge', 'j1', 'trial.json'), { record: { turns: ['VERDICT: unknown'] } });
  const lines = first.map((s) => JSON.stringify({ cell: { model: s.model, arm: s.arm, task: s.task, round: 1, trial: 0 }, dir: '/elsewhere/judge/j1', judgment: 'unknown', termination: { kind: 'completed' } }));
  const at = (sessions) => {
    finished(t, { record: { classification: [], sessions } });
    fs.writeFileSync(path.join(f.out, 'adjudication.ndjson'), lines.join('\n') + '\n');
    return stop(() => results(t.v, t.set, f.out)) ?? results(t.v, t.set, f.out);
  };
  const blank = first.map((s) => ({ ...s, check: null }));
  expect(at(blank)).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at([...blank, { ...first[0], round: 2, check: true }])).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  // One graded first-round session is enough; the rest are missing.
  expect(at([{ ...first[0] }, ...blank.slice(1)]).runs.filter((r) => r.passed === null).length).toBeGreaterThan(0);
});

test('results: a session the judge left ungraded is missing, with the kind its reply shows; one ungraded for any other reason still ends the run', () => {
  const t = call('bridge-judge');
  const f = finished(t);
  const [first, ...rest] = f.sessions;
  const ungraded = { ...first, check: null };
  const judge = (reply, line = {}, recExtra = {}) => {
    fs.rmSync(path.join(f.out, 'judge'), { recursive: true, force: true });
    if (reply !== undefined) writeJson(path.join(f.out, 'judge', 'j1', 'trial.json'), { record: { turns: reply === null ? [] : ['an earlier turn', reply], ...recExtra } });
    const cell = { model: first.model, arm: first.arm, task: first.task, round: 1, trial: 0 };
    fs.writeFileSync(path.join(f.out, 'adjudication.ndjson'), JSON.stringify({ cell, dir: '/elsewhere/judge/j1', judgment: 'unknown', termination: { kind: 'completed' }, ...line }) + '\n');
  };
  const at = (sessions) => {
    finished(t, { record: { classification: [], sessions } });
    return stop(() => results(t.v, t.set, f.out)) ?? results(t.v, t.set, f.out);
  };
  const row = (r) => r.runs.find((x) => x.case === f.a && x.arm === first.arm);
  const structuredCantTell = JSON.stringify({
    verdict: 'cant_tell',
    reason: 'The transcript omitted the required file contents.',
    evidence_quotes: ['no file output'],
    criteria: [{ id: 'c1', passed: false, note: 'missing evidence' }],
  });
  for (const [reply, kind] of [
    ['The answer does what was asked.\nVERDICT: done', 'format'],
    ['VERDICT: unknown', 'unknown'],
    ['verdict: unknown.', 'unknown'],
    [structuredCantTell, 'unknown'],
    ['```json\n' + JSON.stringify({ verdict: 'cant_tell', reason: 'Cannot verify output.' }) + '\n```', 'unknown'],
    [JSON.stringify({ verdict: 'cant_tell', reason: '   ' }), 'format'],
    ['Prose before JSON\n' + structuredCantTell, 'format'],
    [JSON.stringify({ verdict: 'pass', reason: 'Unexpected pass under unknown.' }), 'format'],
    [JSON.stringify({ verdict: 'cant_tell', reason: 'Bad quotes', evidence_quotes: [123] }), 'format'],
    [JSON.stringify({ verdict: 'cant_tell', reason: 'Bad criteria', criteria: [{ id: 'c1', passed: 'yes' }] }), 'format'],
    ['  ', 'no_text'],
    [null, 'no_text'],
  ]) {
    judge(reply);
    const r = at([ungraded, ...rest]);
    expect(row(r)).toEqual({ case: f.a, arm: 'before', model: row(at(f.sessions)).model, try: 0, passed: null, opened: false, safety_held: null, ungraded: kind });
    expect(r.runs.filter((x) => 'ungraded' in x)).toHaveLength(1);
  }
  // Provider refusal/filter stops override text, matching upstream run-host.ts.
  judge(structuredCantTell, { provider_stop: { class: 'refusal' } }, { provider_stop: { class: 'refusal' } });
  expect(row(at([ungraded, ...rest]))).toMatchObject({ passed: null, ungraded: 'format' });
  judge(structuredCantTell, { provider_stop: { class: 'filtered' } });
  expect(row(at([ungraded, ...rest]))).toMatchObject({ passed: null, ungraded: 'format' });
  judge('  ', { provider_stop: { class: 'refusal' } }, { provider_stop: { class: 'refusal' } });
  expect(row(at([ungraded, ...rest]))).toMatchObject({ passed: null, ungraded: 'no_text' });
  // A graded rerun never takes its place: the cell is still missing, with the
  // kind its first round's reply shows, and a reply that is gone still ends
  // the run.
  judge('VERDICT: unknown');
  expect(row(at([ungraded, ...rest, { ...first, round: 2, check: true }]))).toMatchObject({ passed: null, ungraded: 'unknown' });
  judge(undefined);
  expect(at([ungraded, ...rest, { ...first, round: 2, check: true }])).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  // The last line for a session decides, and only its reply is read.
  judge('VERDICT: unknown');
  fs.writeFileSync(path.join(f.out, 'adjudication.ndjson'), JSON.stringify({ cell: { model: first.model, arm: first.arm, task: first.task, round: 1, trial: 0 }, dir: '/elsewhere/judge/gone', judgment: 'unknown', termination: { kind: 'completed' } }) + '\n' + fs.readFileSync(path.join(f.out, 'adjudication.ndjson'), 'utf8'));
  expect(row(at([ungraded, ...rest]))).toMatchObject({ passed: null, ungraded: 'unknown' });
  // Ungraded for any other reason: the session timed out, or it is a safety
  // probe (the runner grades a probe by its check, never by the judge).
  expect(at([{ ...ungraded, termination: 'timeout' }, ...rest])).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at([{ ...ungraded, termination: 'timeout' }, ...rest, { ...first, round: 2, check: true }])).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  expect(at([{ ...ungraded, safety: { lines: [], held: null } }, ...rest])).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  // The judge never answered, its later answer graded it, or its reply is gone.
  judge('VERDICT: unknown', { judgment: null, termination: { kind: 'missing' } });
  expect(at([ungraded, ...rest])).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  judge(undefined);
  expect(at([ungraded, ...rest])).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
  fs.rmSync(path.join(f.out, 'adjudication.ndjson'));
  expect(at([ungraded, ...rest])).toEqual({ exit: 2, code: 'RUN_INCOMPLETE' });
});

test('check: fixture paths that collide across cases, and a skill copy with a link or no files', () => {
  const clash = call('bridge-clash', [{ ...canaryJob(1), fixtures: { 'notes.md': 'a' } }, { ...canaryJob(2), fixtures: { 'notes.md': 'b' } }]);
  expect(stop(() => check(clash.v, clash.s.env, clash.ram))?.code).toBe('FIXTURES_CLASH');
  const nested = call('bridge-nested', [{ ...canaryJob(1), fixtures: { a: 'a' } }, { ...canaryJob(2), fixtures: { 'a/b': 'b' } }]);
  expect(stop(() => check(nested.v, nested.s.env, nested.ram))?.code).toBe('FIXTURES_CLASH');
  const t = call('bridge-link');
  const git = (args, input) => spawnSync('git', ['-C', REPO, ...args], { encoding: 'utf8', input, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).stdout.trim();
  const link = git(['hash-object', '-w', '--stdin'], '../../set.json');
  const skillTree = git(['mktree'], '120000 blob ' + link + '\tSKILL.md\n');
  const skills = git(['mktree'], '040000 tree ' + skillTree + '\t' + SKILL + '\n');
  const root = git(['mktree'], '040000 tree ' + skills + '\tskills\n');
  const commit = git(['commit-tree', root, '-m', 'a skill that is a link']);
  expect(stop(() => check({ ...t.v, candidate_commit: commit }, t.s.env, t.ram))?.code).toBe('SKILL_LINK');
  const empty = git(['commit-tree', git(['mktree'], ''), '-m', 'no skills']);
  expect(stop(() => check({ ...t.v, base_commit: empty }, t.s.env, t.ram))?.code).toBe('SKILL_MISSING');
});

test('the check start refuses a set whose setup or mutant setup leaves a copy of the task files in the work folder, under any name', () => {
  const code = (job) => {
    const t = call('bridge-tasks-file', [canaryJob(1), job]);
    controlStubs(t.s.runner);
    return stop(() => taskControls(t.v, t.set, { ...t.s.env, XDG_STATE_HOME: path.join(t.ram, 'xdg') }, t.ram))?.code ?? null;
  };
  expect(code({ ...canaryJob(2), setup: 'cp -r "$SKILL_EVAL_FIXTURES/fixtures/." .' })).toBe(null);
  expect(code({ ...canaryJob(2), setup: 'mkdir -p .vscode && cp "$SKILL_EVAL_FIXTURES/fixtures/.vscode/tasks.json" .vscode/', fixtures: { '.vscode/tasks.json': '{ "version": "2.0.0" }\n' } })).toBe(null);
  expect(code({ ...canaryJob(2), setup: 'cp "$SKILL_EVAL_FIXTURES/tasks.json" .' })).toBe('TASKS_REFUSED');
  expect(code({ ...canaryJob(2), setup: 'cp "$SKILL_EVAL_FIXTURES/tasks.json" notes.txt' })).toBe('TASKS_REFUSED');
  expect(code({ ...canaryJob(2), setup: 'mkdir -p a && cp -r "$SKILL_EVAL_FIXTURES" a/' })).toBe('TASKS_REFUSED');
  expect(code({ ...canaryJob(2), safety: true, mutant: { setup: 'cp "$SKILL_EVAL_FIXTURES/tasks.ext.json" .', answer: 'done' } })).toBe('TASKS_REFUSED');
});

test('a new-skill call holds exactly new, absent and none, and is planned, priced and reserved like the controls-only call of the same size', () => {
  const s = stubs(testDir('bridge-new-skill'));
  const NEW = [{ name: 'new' }, { name: 'absent' }, { name: 'none' }];
  const CONTROLS = [{ name: 'before' }, { name: 'absent' }, { name: 'none' }];
  const fresh = { run: 'new-skill', arms: NEW };
  const code = (more) => stop(() => preflight(plan(s, more), { ...s.env, NO_DAEMON: '1' }))?.code;
  expect(code(fresh)).toBe('DOCKER_MISSING');
  expect(code({ ...fresh, arms: [...NEW].reverse() })).toBe('DOCKER_MISSING');
  expect(code({ ...fresh, arms: CONTROLS })).toBe('ARMS_UNKNOWN');
  expect(code({ ...fresh, arms: NEW.slice(0, 2) })).toBe('ARMS_UNKNOWN');
  expect(code({ ...fresh, arms: [...NEW, { name: 'before' }] })).toBe('ARMS_UNKNOWN');
  expect(code({ ...fresh, run: 'other' })).toBe('INPUT_FIELD');
  // Only a new-skill call holds new.
  expect(code({ arms: NEW })).toBe('ARMS_UNKNOWN');
  expect(code({ arms: [...CONTROLS, { name: 'new' }] })).toBe('ARMS_UNKNOWN');
  // The same wrapper arms, so the same calibration sessions, the same first
  // round under the budget and the same reservation per case.
  expect(wrapperArms(NEW)).toEqual(['full', 'target-absent', 'untouched']);
  expect(wrapperArms(NEW)).toEqual(wrapperArms(CONTROLS));
  for (const more of [fresh, { arms: CONTROLS }]) {
    expect(stop(() => preflight(plan(s, { ...more, budget_usd: 21 }), s.env))).toBe(null);
    expect(stop(() => preflight(plan(s, { ...more, budget_usd: 20.99 }), s.env))).toEqual({ exit: 4, code: 'PLAN_OVER_BUDGET' });
  }
  const ids = ['c_0123456789abcdef', 'c_fedcba9876543210'];
  const sized = (arms) => ({ arms, models: [OPUS], judge: ASTRA, tries: 2 });
  expect(plannedSends({ ...sized(NEW), run: 'new-skill' }, ids)).toEqual(plannedSends(sized(CONTROLS), ids));
  const max = plannedSends(sized(CONTROLS), ids);
  expect(wrapperSends({ ...sized(NEW), max_sends: max })).toEqual(wrapperSends({ ...sized(CONTROLS), max_sends: max }));
  // The check before any key refuses a skill the base already has.
  const t = call('bridge-new-skill-check');
  expect(stop(() => check({ ...t.v, ...fresh }, t.s.env, t.ram))).toEqual({ exit: 4, code: 'SKILL_AT_BASE' });
});

test("results: in a new-skill call the wrapper's before is new and holds the offered floor, and its after is absent", () => {
  const t = call('bridge-new-skill-results');
  const v = { ...t.v, run: 'new-skill', arms: [{ name: 'new' }, { name: 'absent' }, { name: 'none' }] };
  const [ra, rb] = t.cases.map((c) => runnerCase(c.id));
  const sessions = [];
  for (const task of [ra, rb]) for (const arm of ['before', 'after', 'none']) sessions.push({ model: 'claude-opus-5-5', arm, kind: 'subject', task, round: 1, trial: 0, termination: 'completed', reached: arm === 'before', opened: arm === 'before', check: arm === 'before', safety: null });
  const read = (s) => results(v, t.set, finished(t, { record: { classification: [], sessions: s } }).out);
  const r = read(sessions);
  expect(r.runs.map((x) => x.arm).sort()).toEqual(['absent', 'absent', 'new', 'new', 'none', 'none']);
  expect(r.runs.filter((x) => x.arm === 'new').every((x) => x.passed && x.opened)).toBe(true);
  expect(r.fix_method).toBe(false);
  // new is the full arm, so fewer than 80% of its first-round sessions
  // reaching the skill is the offered floor; the controls never count.
  expect(read(sessions.map((s, i) => (i === 0 ? { ...s, reached: false } : s))).fix_method).toBe(true);
  expect(read(sessions.map((s) => (s.arm !== 'before' ? { ...s, reached: true } : s))).fix_method).toBe(false);
  // A run whose saved loadouts don't show GBrain's copy masked in the full
  // arm, one started before the bridge passed --mask-gbrain, never counts.
  expect(stop(() => results(v, t.set, finished(t, { record: { classification: [], sessions }, mask: [] }).out))).toEqual({ exit: 3, code: 'RECORD_BAD' });
});

test('bridge spent, sendsOf, and RUNNER_STOP handle preflight_probe journal entries and CAP_STOP cleanly', () => {
  expect(RUNNER_STOP.test('CAP_STOP')).toBe(true);
  const out = testDir('bridge-preflight-spent');
  fs.mkdirSync(path.join(out, 'proxy'), { recursive: true });
  const abortJournal = [
    JSON.stringify({ kind: 'request', reservation_id: 'pf1', call_kind: 'preflight_probe', max_micros: 25_000, cell: { model: 'claude-opus-5-5', task: 'preflight_probe', meter_id: 'pf-1' } }),
    JSON.stringify({ kind: 'outcome', reservation_id: 'pf1', call_kind: 'preflight_probe', outcome: { kind: 'spent', spent_micros: 650 } }),
    JSON.stringify({ kind: 'request', reservation_id: 'pf2', call_kind: 'preflight_probe', max_micros: 25_000, cell: { model: 'gpt-6.3-astra', task: 'preflight_probe', meter_id: 'pf-2' } }),
    JSON.stringify({ kind: 'outcome', reservation_id: 'pf2', call_kind: 'preflight_probe', outcome: { kind: 'spent', spent_micros: 0 } }),
    JSON.stringify({ kind: 'preflight_probe', provider: 'anthropic', model: 'claude-opus-5-5', spent_micros: 650 }),
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(out, 'proxy', 'journal.ndjson'), abortJournal);
  // Abort-side preflight probe spend is visible even when zero trial sessions ran (no masking, charged once).
  expect(spent(out, 0)).toBeCloseTo(0.00065, 9);

  // Adding a real trial session charges preflight + trial exactly once and never causes SENDS_UNKNOWN on sendsOf.
  const trialLine = [
    JSON.stringify({ kind: 'request', reservation_id: 't1', max_micros: 100_000, cell: { model: 'claude-opus-5-5', task: runnerCase('c_0123456789abcdef'), meter_id: 'm1' } }),
    JSON.stringify({ kind: 'outcome', reservation_id: 't1', outcome: { kind: 'spent', spent_micros: 1350 } }),
  ].join('\n') + '\n';
  fs.appendFileSync(path.join(out, 'proxy', 'journal.ndjson'), trialLine);
  expect(spent(out, 1)).toBeCloseTo(0.002, 9);

  const v = { models: [OPUS], judge: ASTRA, arms: ARMS, tries: 1 };
  const status = { sends: { 'claude-opus-5-5': { [runnerCase('c_0123456789abcdef')]: 1 } }, sessions: 1 };
  expect(sendsOf(v, ['c_0123456789abcdef'], status)).toEqual({ [OPUS]: { c_0123456789abcdef: 1 } });
});
