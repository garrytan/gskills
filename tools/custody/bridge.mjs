// The bridge between custody and the pinned skill-eval runner. run.mjs starts
// it three times: once before anything is decrypted (--preflight: Docker, the
// runner's images and the price of the plan), once after decryption with no
// provider key (--check: the input and the set's shape), and once with the keys
// to run the set through runner/bin/gskills-eval in its custody mode. It reads
// the wrapper's status file and record, and writes results.json in the shape
// run.mjs reads. Everything it writes stays under its working folder, which is
// custody's RAM folder. The contract is in docs/custody.md ("The runner
// contract"). It prints only fixed codes, never a line of a task.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { checkCaps, fixtureBytes, fixtureClash, FIXTURE_PATH, fromTask, normPath } from './author.mjs';
import { ID, INCOMPLETE_REASONS } from './log.mjs';
import { CustodyError, fail, isMain, killGroup, REPO_DIR, SETSID } from './paths.mjs';
import { runControls, stageImages, trialImagesInDaemon, writeTaskFiles } from './controls.mjs';
import { NEW_SKILL, NEW_SKILL_ARMS, newSkillCommit, newSkillProblem } from './newskill.mjs';
import { checkModel, checkRequest, modelFamily, MODELS, OPENROUTER_PROXY_FORBIDDEN } from './providers.mjs';
import { plannedSends } from './run.mjs';

// Custody's arm names are the runner's names for the wrapper's arms. Every
// call holds target-absent once, the arm that masks every copy of the skill:
// the bridge adds it when the request has no absent arm and then never
// reports it, and a run where it reaches or opens the skill is a method
// failure. The runner's unmasked arm is the control that proves that check
// fails, so it never runs here. A new-skill run's copy of the skill, new, is
// the wrapper's full arm installed from custody's own commit (newskill.mjs),
// with --mask-gbrain, so GBrain's own copy of a skill with the same name is
// masked there as it is in absent: new holds the candidate's copy and no
// other, and the wrapper's reach check stops the call before any session
// (CALIBRATION_ORIGINAL_LEAK) if GBrain's copy is still on disk, in its
// resolver or served by gbrain bundled-skill.
export const ARMS = { before: 'full', after: 'edited', told: 'told', absent: 'target-absent', none: 'untouched', new: 'full' };
export const HOSTS = { anthropic: 'claude', openai: 'codex', openrouter: 'claude' };
export const EXIT = { ok: 0, incomplete: 2, method: 3, refused: 4 };
// Calibration sessions per subject model: one per arm, plus the runner's
// shell, config, egress, base and user-simulator checks at most.
const CALIBRATION_EXTRA = 5;
const INCOMPLETE = ['SESSIONS_MISSING', 'SAFETY_CELLS_MISSING', 'NO_GRADED_SESSIONS', 'LEAK_UNCHECKED'];
// The record's findings the wrapper can name as its stop when the record ends
// a run as a method failure: it names the record's first finding, which may be
// NOT_REACHED beside the one that failed the run.
const METHOD_FINDINGS = ['FIX_METHOD', 'NONE_LEAK', 'NOT_REACHED'];
// The wrapper's stops for skill-eval's own verdict on a run whose sessions ran:
// exit 1 when its rule reads a loss, exit 2 when it can't measure the skill.
const RUNNER_VERDICT_EXITS = ['E_EXIT_1', 'E_EXIT_2'];
const FIRST_ROUND_FINDINGS = ['LEAK_UNCHECKED', 'NO_GRADED_SESSIONS'];
const HOLDS = [ARMS.before, ARMS.after, ARMS.told];
export const EXPOSURE_FLOOR = 0.8;
const INPUT_KEYS = ['version', 'deadline', 'set_file', 'out_dir', 'runner_dir', 'skill', 'candidate_commit', 'base_commit', 'arms', 'models', 'judge', 'tries', 'budget_usd', 'max_sends', 'egress_hosts', 'dry_run', 'item', 'ledger', 'runner_images'];
const PREFLIGHT_KEYS = ['version', 'runner_dir', 'arms', 'models', 'judge', 'tries', 'cases', 'budget_usd', 'runner_images', 'ram_dir', 'dry_run'];

// The keys an input must have: the fixed list, and run when it names one.
const keysOf = (keys, v) => [...keys, ...(Object.hasOwn(v, 'run') ? ['run'] : [])].sort().join();

class Stop extends Error {
  constructor(exit, code, reason) {
    super(code);
    this.exit = exit;
    this.code = code;
    if (reason !== undefined) this.reason = reason;
  }
}
const refuse = (code) => {
  throw new Stop(EXIT.refused, code);
};

export const runnerModel = (id) => MODELS[id].api;
// The runner's task ids are kebab-case, so a custody case c_<hex> is c-<hex>
// in every file the runner reads or writes.
export const runnerCase = (id) => id.replace('_', '-');
const hostOf = (models) => [...new Set(models.map((m) => HOSTS[MODELS[m]?.provider]))];
// The wrapper's arms for a request, in the order it plans them.
export const wrapperArms = (arms) => {
  const w = arms.map((a) => ARMS[a.name]);
  return w.includes('target-absent') ? w : [...w, 'target-absent'];
};

// What both the plan and the run need from the request: every arm a name the
// wrapper knows, before among them, every model on custody's list for sealed
// bodies and on one host, and a judge from another family. A request with no
// after arm compares the full skill with its controls only. A new-skill run
// holds exactly new and the two controls, and only a new-skill run holds new.
function checkCall(v) {
  if (v.run !== undefined && v.run !== NEW_SKILL) refuse('INPUT_FIELD');
  if (!Array.isArray(v.arms) || !v.arms.every((a) => a && Object.hasOwn(ARMS, a.name)) || new Set(v.arms.map((a) => a.name)).size !== v.arms.length) refuse('ARMS_UNKNOWN');
  const names = v.arms.map((a) => a.name);
  const fresh = v.run === NEW_SKILL;
  if (fresh ? (names.length !== Object.keys(NEW_SKILL_ARMS).length || !names.every((n) => Object.hasOwn(NEW_SKILL_ARMS, n))) : (!names.includes('before') || names.includes('new'))) refuse('ARMS_UNKNOWN');
  if (!Array.isArray(v.models) || !v.models.length) refuse('INPUT_FIELD');
  try {
    for (const m of v.models) checkModel(m, { role: MODELS[m]?.roles.includes('subject') ? 'subject' : 'confirmation', sealed: true });
    if (v.judge !== null) checkModel(v.judge, { role: 'judge', sealed: true });
  } catch (e) {
    refuse(e instanceof CustodyError ? e.code : 'MODEL_NOT_ALLOWED');
  }
  const hosts = hostOf(v.models);
  if (hosts.length !== 1 || !hosts[0]) refuse('HOSTS_MIXED');
  if (v.judge !== null && v.models.some((m) => modelFamily(m) === modelFamily(v.judge))) refuse('JUDGE_SAME_FAMILY');
  if (!Number.isSafeInteger(v.tries) || v.tries < 1 || !(v.budget_usd > 0)) refuse('INPUT_FIELD');
  return hosts[0];
}

function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, ...opts });
  return { ok: !r.error && r.status === 0, status: r.status, out: r.stdout ?? '' };
}

const docker = (env, argv) => run(env.GSTACK_EVALS_DOCKER_BIN || 'docker', argv, { env });

// The trial image the runner records it built, and gskills-eval's host image
// on top of it, must both be in the daemon, and the daemon must hold no other
// run: custody's cleanup prunes the daemon's whole build cache.
function checkDocker(env, images) {
  if (!docker(env, ['info', '--format', '{{.ID}}']).ok) refuse('DOCKER_MISSING');
  if (!trialImagesInDaemon(images, env)) refuse('TRIAL_IMAGE_MISSING');
  if (!docker(env, ['image', 'ls', '--quiet', '--filter', 'reference=gskills-eval-host:*']).out.trim()) refuse('HOST_IMAGE_MISSING');
  const busy = docker(env, ['ps', '--all', '--quiet']);
  const nets = docker(env, ['network', 'ls', '--format', '{{.Name}}']);
  if (!busy.ok || !nets.ok || busy.out.trim() || nets.out.split('\n').some((n) => n === 'gskills-custody-lock' || n.startsWith('gskills-plain-'))) refuse('DOCKER_BUSY');
}

// From the pinned runner's own planner, in micro-dollars: the price of one
// session and of one judge call for each model at its allowance, and its
// calibration sessions for these models and arms; and the free space its
// preflight wants under the state root, in bytes.
function runnerNeeds(runnerDir, models, judge, arms, env) {
  const call = { models, arms: { arms: arms.map((name) => ({ name })), base: null }, trials: 1, parallel: 1, timeoutS: 1, judgeModel: judge, usersimModel: judge, calibrate: true };
  const script = 'import { allowanceMicros, plan, SESSION_ALLOWANCE, JUDGE_ALLOWANCE } from ' + JSON.stringify(path.join(runnerDir, 'src/skill-eval/cli/dry-run.ts')) + ';\n' +
    'import { DISK_NEED } from ' + JSON.stringify(path.join(runnerDir, 'src/skill-eval/cli/preflight.ts')) + ';\n' +
    "import { readFileSync } from 'node:fs';\n" +
    'const policy = JSON.parse(readFileSync(' + JSON.stringify(path.join(REPO_DIR, 'runner', 'policy.json')) + ", 'utf8'));\n" +
    'const out = {};\n' +
    'for (const m of ' + JSON.stringify([...new Set([...models, ...(judge ? [judge] : [])])]) + ') out[m] = { session: allowanceMicros({ policy: { policy } }, m, SESSION_ALLOWANCE), judge: allowanceMicros({ policy: { policy } }, m, JUDGE_ALLOWANCE) };\n' +
    'const calibration = plan({ policy: { policy }, ...' + JSON.stringify(call) + ' }, []).total;\n' +
    'console.log(JSON.stringify({ prices: out, calibration, state: DISK_NEED.state }));\n';
  const file = path.join(env.TMPDIR, 'custody-price.ts');
  fs.writeFileSync(file, script, { mode: 0o600 });
  const r = run('bun', [file], { env, cwd: runnerDir });
  fs.rmSync(file, { force: true });
  let need;
  try {
    need = JSON.parse(r.out.trim().split('\n').pop());
  } catch {
    refuse('PRICE_UNKNOWN');
  }
  if (!r.ok || !need?.prices || !Number.isSafeInteger(need.state) || !Number.isSafeInteger(need.calibration) || Object.values(need.prices).some((p) => !Number.isSafeInteger(p?.session) || !Number.isSafeInteger(p?.judge))) refuse('PRICE_UNKNOWN');
  return need;
}

// Every OpenRouter model in a sealed request must be pinned by the runner's
// own MeteringProxy before decryption or key handoff. Exercises MeteringProxy
// in-process with a scrubbed environment (no real keys) and a capture-only
// fetch upstream on both /v1/messages and /v1/chat/completions, probing both
// a missing provider field and a hostile unpinned provider override plus
// verifying forbidden OpenRouter rerouting fields are refused before upstream
// fetch, and validating every captured outgoing URL and serialized request
// body through custody's own checkRequest().
const PIN_ROUTES = ['/v1/messages', '/v1/chat/completions'];
const PIN_MARKER = 'CUSTODY_PIN_PROBE:';
const PIN_TIMEOUT_MS = 60_000;
export function checkRunnerPins(runnerDir, models, env, scratchDir = env?.TMPDIR) {
  const pinned = models.filter((m) => MODELS[m]?.provider === 'openrouter');
  if (!pinned.length) return;
  const proxyFile = path.join(runnerDir, 'src', 'runner', 'proxy', 'metering-proxy.ts');
  if (!fs.existsSync(proxyFile)) refuse('PROVIDER_PIN_REQUIRED');
  if (!scratchDir || !fs.existsSync(scratchDir)) refuse('PROVIDER_PIN_REQUIRED');
  const script = [
    'import fs from "node:fs";',
    'import os from "node:os";',
    'import path from "node:path";',
    'import { MeteringProxy } from ' + JSON.stringify(proxyFile) + ';',
    'const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-"));',
    'const captured: Record<string, Array<{ url: string; body: unknown }>> = {};',
    'let cur = "";',
    'const ledger: any = {',
    '  reserve: async () => ({ ok: true, reservation: { reservation_id: "probe_res" } }),',
    '  settle: async () => ({ ok: true }),',
    '};',
    'const proxy = new MeteringProxy({',
    '  ledger, leaseId: "probe", host: "127.0.0.1",',
    '  managementSocket: path.join(dir, "m.sock"), managementToken: "custody-pin-probe-token-0123456789",',
    '  journal: path.join(dir, "j.ndjson"), retry: { attempts: 1, elapsed_ms: 5000 },',
    '  env: { OPENROUTER_API_KEY: "probe-key" },',
    '  fetch: async (url: string, init?: RequestInit) => {',
    '    const parsed = JSON.parse(String(init?.body ?? "null"));',
    '    (captured[cur] ??= []).push({ url: String(url), body: parsed });',
    '    if (parsed?.stream === true && String(url).endsWith("/v1/messages")) {',
    '      const sse = [',
    '        "event: message_start",',
    '        "data: " + JSON.stringify({ type: "message_start", message: { id: "msg_p", type: "message", role: "assistant", model: parsed.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }),',
    '        "",',
    '        "event: message_delta",',
    '        "data: " + JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 1, output_tokens: 1, cost: 0.00001 } }),',
    '        "",',
    '        "event: message_stop",',
    '        "data: " + JSON.stringify({ type: "message_stop" }),',
    '        "",',
    '      ].join("\\n");',
    '      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });',
    '    }',
    '    if (parsed?.stream === true) {',
    '      const sse = [',
    '        "data: " + JSON.stringify({ id: "p", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.00001 } }),',
    '        "",',
    '        "data: [DONE]",',
    '        "",',
    '      ].join("\\n");',
    '      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });',
    '    }',
    '    return new Response(JSON.stringify({ id: "p", choices: [{ finish_reason: "stop", message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });',
    '  },',
    '});',
    'proxy.start();',
    'async function main() {',
    '  for (const model of ' + JSON.stringify(pinned.map(runnerModel)) + ') {',
    '    cur = model;',
    '    const b = proxy.bind({ cell: { run_id: "p", task_id: "t", arm: "a", model, trial: 0 }, models: ["openrouter:" + model], allowance_micros: 100_000_000 });',
    '    const base = { model, max_tokens: 16, messages: [{ role: "user", content: "ping" }] };',
    '    const fieldSample: Record<string, unknown> = {',
    '      models: [model], route: "fallback", preset: "@preset/x", plugins: [{ id: "web" }],',
    '      web_search_options: {}, service_tier: "flex", mcp_servers: [], background: true,',
    '      prompt: { id: "p1" }, max_price: { prompt: 1 }, modalities: ["text", "image"], image_config: {},',
    '    };',
    '    const badFields: Array<Record<string, unknown>> = [',
    '      ...' + JSON.stringify(OPENROUTER_PROXY_FORBIDDEN) + '.map((k: string) => { if (!Object.hasOwn(fieldSample, k)) throw new Error("missing sample: " + k); return { [k]: fieldSample[k] }; }),',
    '      { store: true },',
    '      { tools: [{ type: "openrouter:web_search" }] },',
    '      { tools: [{ type: "mcp_toolset", mcp_server_name: "x" }] },',
    '    ];',
    '    const hostile = { only: ["google-ai-studio"], allow_fallbacks: true, data_collection: "allow", zdr: false, order: ["google-ai-studio"], ignore: ["google-ai-studio"] };',
    '    for (const route of ' + JSON.stringify(PIN_ROUTES) + ') {',
    '      const payloads: Array<Record<string, unknown>> = [',
    '        { ...base, provider: hostile },',
    '        base,',
    '        { ...base, stream: true, provider: hostile },',
    '        { ...base, stream: true },',
    '      ];',
    '      for (const payload of payloads) {',
    '        const req = new Request("http://127.0.0.1/" + b.slot + "/openrouter" + route, {',
    '          method: "POST",',
    '          headers: { "content-type": "application/json", authorization: "Bearer " + b.token },',
    '          body: JSON.stringify(payload),',
    '        });',
    '        const res = await (proxy as any).handle(req, "127.0.0.1");',
    '        if (!res.ok) { process.exitCode = 2; return; }',
    '        await res.text();',
    '      }',
    '      for (const extra of [{}, { stream: true }]) {',
    '        for (const bad of badFields) {',
    '          const before = (captured[cur] ?? []).length;',
    '          const badReq = new Request("http://127.0.0.1/" + b.slot + "/openrouter" + route, {',
    '            method: "POST",',
    '            headers: { "content-type": "application/json", authorization: "Bearer " + b.token },',
    '            body: JSON.stringify({ ...base, ...extra, ...bad }),',
    '          });',
    '          const badRes = await (proxy as any).handle(badReq, "127.0.0.1");',
    '          if (badRes.ok || (captured[cur] ?? []).length !== before) { process.exitCode = 2; return; }',
    '        }',
    '      }',
    '    }',
    '  }',
    '  console.log(' + JSON.stringify(PIN_MARKER) + ' + JSON.stringify(captured));',
    '}',
    'try {',
    '  await main();',
    '} finally {',
    '  proxy.stop();',
    '  fs.rmSync(dir, { recursive: true, force: true });',
    '}',
    '',
  ].join('\n');
  const probeDir = fs.mkdtempSync(path.join(scratchDir, 'custody-pins-'));
  const file = path.join(probeDir, 'probe.ts');
  const probeEnv = { PATH: env?.PATH ?? process.env.PATH, TMPDIR: probeDir };
  let r;
  try {
    fs.writeFileSync(file, script, { flag: 'wx', mode: 0o600 });
    r = run('bun', [file], { env: probeEnv, cwd: runnerDir, timeout: PIN_TIMEOUT_MS, killSignal: 'SIGKILL' });
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
  const markerLine = r.out.trim().split('\n').findLast((line) => line.startsWith(PIN_MARKER));
  let captured;
  try {
    if (!markerLine) refuse('PROVIDER_PIN_REQUIRED');
    captured = JSON.parse(markerLine.slice(PIN_MARKER.length));
  } catch {
    refuse('PROVIDER_PIN_REQUIRED');
  }
  if (!r.ok || !captured || typeof captured !== 'object' || Array.isArray(captured)) refuse('PROVIDER_PIN_REQUIRED');
  const expectedByRoute = { '/api/v1/messages': 4, '/api/v1/chat/completions': 4 };
  const expectedTotal = Object.values(expectedByRoute).reduce((a, b) => a + b, 0);
  for (const m of pinned) {
    const key = runnerModel(m);
    const sends = Object.hasOwn(captured, key) ? captured[key] : null;
    if (!Array.isArray(sends) || sends.length !== expectedTotal) refuse('PROVIDER_PIN_REQUIRED');
    const seen = new Map();
    const streamed = new Map();
    for (const s of sends) {
      if (!s || typeof s.url !== 'string') refuse('PROVIDER_PIN_REQUIRED');
      try {
        checkRequest(s.url, s.body, m);
        const p = new URL(s.url).pathname;
        seen.set(p, (seen.get(p) ?? 0) + 1);
        if (s.body?.stream === true) streamed.set(p, (streamed.get(p) ?? 0) + 1);
      } catch {
        refuse('PROVIDER_PIN_REQUIRED');
      }
    }
    if (Object.entries(expectedByRoute).some(([rt, n]) => seen.get(rt) !== n || streamed.get(rt) !== 2)) refuse('PROVIDER_PIN_REQUIRED');
  }
}

// Before anything is decrypted: Docker, the images, a budget that covers the
// calibration sessions and then the first round the way the runner checks it
// before starting that round (every case in every arm, for every model and
// try, each session and, when the request names a judge, its judge call at
// their allowances; the set isn't read yet, so every case counts as judged),
// and for a counted run the free space the runner wants for its state root,
// which is in custody's RAM folder.
export function preflight(v, env) {
  if (!v || Object.keys(v).sort().join() !== keysOf(PREFLIGHT_KEYS, v) || v.version !== 1) refuse('INPUT_FIELD');
  if (!Number.isSafeInteger(v.cases) || v.cases < 1 || typeof v.dry_run !== 'boolean' || typeof v.ram_dir !== 'string' || !path.isAbsolute(v.ram_dir)) refuse('INPUT_FIELD');
  checkCall(v);
  checkDocker(env, v.runner_images);
  checkRunnerPins(v.runner_dir, v.models, env, env.TMPDIR);
  const judge = v.judge ? runnerModel(v.judge) : null;
  const need = runnerNeeds(v.runner_dir, v.models.map(runnerModel), judge, wrapperArms(v.arms), env);
  const cell = (m) => need.prices[runnerModel(m)].session + (judge ? need.prices[judge].judge : 0);
  const round = v.models.reduce((s, m) => s + cell(m) * wrapperArms(v.arms).length * v.cases * v.tries, need.calibration);
  if (round > Math.round(v.budget_usd * 1e6)) refuse('PLAN_OVER_BUDGET');
  if (v.dry_run) return;
  let free = 0;
  try {
    const s = fs.statfsSync(v.ram_dir);
    free = s.bavail * s.bsize;
  } catch {}
  if (free < need.state) refuse('RAM_TOO_SMALL');
}

function readInput(file) {
  let v;
  try {
    v = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    refuse('INPUT_FIELD');
  }
  if (!v || typeof v !== 'object' || Object.keys(v).sort().join() !== keysOf(INPUT_KEYS, v) || v.version !== 1 || !Number.isSafeInteger(v.deadline)) refuse('INPUT_FIELD');
  return v;
}

function readSet(file, skill) {
  let set;
  try {
    set = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    refuse('SET_BAD');
  }
  if (!set || set.version !== 2 || set.skill !== skill || !Array.isArray(set.cases) || !set.cases.length || !Array.isArray(set.claims)) refuse('SET_BAD');
  try {
    checkCaps(set.caps);
  } catch {
    refuse('SET_BAD');
  }
  let total = 0;
  for (const c of set.cases) {
    if (!ID.case.test(c?.id ?? '') || c.task?.id !== c.id || !fromTask(c)) refuse('TASK_BAD');
    if (c.ext.user !== undefined) refuse('USERSIM_NOT_ALLOWED');
    if (!Object.keys(c.fixtures).every((p) => FIXTURE_PATH.test(p) && normPath(p) === p)) refuse('TASK_BAD');
    const bytes = fixtureBytes(c.fixtures);
    total += bytes;
    if (bytes > set.caps.case_bytes) refuse('FIXTURES_OVER_CAP');
  }
  if (total > set.caps.set_bytes) refuse('FIXTURES_OVER_CAP');
  if (fixtureClash(set.cases)) refuse('FIXTURES_CLASH');
  return set;
}

const realDir = (p) => {
  try {
    return fs.statSync(p).isDirectory() ? fs.realpathSync(p) : null;
  } catch {
    return null;
  }
};

const inside = (child, dir) => child === dir || child.startsWith(dir + path.sep);

const commitIn = (commit) => /^[0-9a-f]{40}$/.test(commit ?? '') && run('git', ['-C', REPO_DIR, 'cat-file', '-e', commit + '^{commit}']).ok;

// After decryption and before any key: the input, the set and the folders.
// Nothing here compares the candidate with the sealed tasks or claims, so a
// refusal tells the requester nothing about what the set covers.
export function check(v, env, cwd = process.cwd()) {
  const host = checkCall(v);
  const set = readSet(v.set_file, v.skill);
  if (set.cases.some((c) => c.ext.judge !== undefined) && v.judge === null) refuse('JUDGE_MISSING');
  const here = fs.realpathSync(cwd);
  const out = realDir(v.out_dir);
  if (!out || !inside(out, here) || fs.readdirSync(out).length) refuse('OUT_NOT_FRESH');
  if (!realDir(v.runner_dir) || !fs.existsSync(path.join(v.runner_dir, 'package.json'))) refuse('RUNNER_DIR');
  checkRunnerPins(v.runner_dir, v.models, env, env?.TMPDIR || here);
  if (!commitIn(v.candidate_commit) || !commitIn(v.base_commit)) refuse('COMMIT_MISSING');
  // A link in a skill copy could point at the set in the RAM folder. A
  // new-skill run takes only the candidate's copy, into custody's own commit.
  let gskills = v.base_commit;
  if (v.run === NEW_SKILL) {
    const problem = newSkillProblem(REPO_DIR, v);
    if (problem) refuse(problem);
    gskills = newSkillCommit(REPO_DIR, v, cwd, env) ?? refuse('SKILL_MISSING');
  } else {
    for (const c of [v.candidate_commit, v.base_commit]) {
      const tree = run('git', ['-C', REPO_DIR, 'ls-tree', '-r', c, '--', 'skills/' + v.skill]);
      if (!tree.ok || !tree.out.trim()) refuse('SKILL_MISSING');
      if (tree.out.split('\n').some((l) => /^(120000|160000) /.test(l))) refuse('SKILL_LINK');
    }
  }
  if (!v.max_sends || typeof v.max_sends !== 'object') refuse('INPUT_FIELD');
  const need = plannedSends(v, set.cases.map((c) => c.id));
  for (const [m, per] of Object.entries(need)) for (const [c, n] of Object.entries(per)) if ((v.max_sends[m]?.[c] ?? 0) < n) refuse('PLAN_OVER_SENDS');
  if (!v.dry_run && (!v.ledger || typeof v.ledger.db !== 'string' || typeof v.ledger.record !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(v.item ?? ''))) refuse('LEDGER_MISSING');
  return { host, set, gskills };
}

const archive = (commit, skill, dest) => {
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  const tar = path.join(path.dirname(dest), path.basename(dest) + '.tar');
  if (!run('git', ['-C', REPO_DIR, 'archive', '--format=tar', '-o', tar, commit, 'skills/' + skill]).ok) fail('SKILL_MISSING');
  const x = run('tar', ['-xf', tar, '-C', dest, '--strip-components=2']);
  fs.rmSync(tar, { force: true });
  if (!x.ok || !fs.existsSync(path.join(dest, 'SKILL.md'))) fail('SKILL_MISSING');
};

// The set's cases under the runner's task ids.
const runnerCases = (set) => set.cases.map((c) => ({ ...c, id: runnerCase(c.id) }));

// The pinned runner's own checks of every task (controls.mjs), which it makes
// only once the keys are handed over. The keyless check start makes them, so
// a set holding a task the runner would refuse is refused here, where the
// refusal provably sent nothing.
export function taskControls(v, set, env, cwd = process.cwd()) {
  stageImages(v.runner_images, env.XDG_STATE_HOME);
  const r = runControls(runnerCases(set), { runnerDir: v.runner_dir, dir: path.join(cwd, 'controls'), env });
  if (r.stop === 'TRIAL_IMAGE_MISSING') refuse('TRIAL_IMAGE_MISSING');
  if (r.stop || r.failed.length) refuse('TASKS_REFUSED');
}

function writeTasks(v, set, gskills, cwd, env) {
  const dir = path.join(cwd, 'tasks');
  writeTaskFiles(runnerCases(set), dir);
  const before = path.join(cwd, 'before', v.skill);
  archive(gskills, v.skill, before);
  const claims = path.join(cwd, 'claims.json');
  fs.writeFileSync(claims, JSON.stringify({ lines: set.claims.map((l) => ({ id: 'sealed', file: l.file, text_sha256: l.text_sha256, tasks: l.tasks.map(runnerCase) })) }), { mode: 0o600 });
  const R = v.runner_dir;
  const script = [
    'import { readFileSync } from "node:fs";',
    'import { createHash } from "node:crypto";',
    'import { loadContract } from ' + JSON.stringify(path.join(R, 'src/skill-eval/contract/sidecar.ts')) + ';',
    'import { readSkillFiles } from ' + JSON.stringify(path.join(R, 'src/skill-eval/lock/contract-lines.ts')) + ';',
    'import { buildLock, writeLock } from ' + JSON.stringify(path.join(R, 'src/skill-eval/lock/lock.ts')) + ';',
    'const [tasks, ext, before, policy, claims, lockPath, skill] = process.argv.slice(2);',
    'const contract = loadContract(tasks, ext);',
    'if (!contract.ok) process.exit(4);',
    'const { lock } = buildLock({ lockPath, tasks: contract.tasks, ext: contract.ext, policy: { path: policy, sha256: createHash("sha256").update(readFileSync(policy)).digest("hex") }, skillName: skill, before: readSkillFiles(before), previous: JSON.parse(readFileSync(claims, "utf8")) });',
    'writeLock(lockPath, lock);',
  ].join('\n');
  const file = path.join(cwd, 'lock.ts');
  fs.writeFileSync(file, script + '\n', { mode: 0o600 });
  const lock = run('bun', [file, path.join(dir, 'tasks.json'), path.join(dir, 'tasks.ext.json'), before, path.join(REPO_DIR, 'runner', 'policy.json'), claims, path.join(dir, 'tasks.lock.json'), v.skill], { env, cwd: R, stdio: ['ignore', 'inherit', 'inherit'] });
  if (!lock.ok) fail('LOCK_FAILED');
  const genv = { ...env, GIT_AUTHOR_NAME: 'custody', GIT_AUTHOR_EMAIL: 'custody@localhost', GIT_COMMITTER_NAME: 'custody', GIT_COMMITTER_EMAIL: 'custody@localhost', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  for (const argv of [['init', '-q'], ['add', '-A'], ['commit', '-q', '--no-gpg-sign', '-m', 'sealed tasks']]) if (!run('git', ['-C', dir, ...argv], { env: genv }).ok) fail('LOCK_FAILED');
  return dir;
}

// max-sends.json for the wrapper: custody's reservation per model and case
// under the runner's model names, plus each subject's calibration sessions.
export function wrapperSends(v) {
  const out = {};
  for (const [m, per] of Object.entries(v.max_sends)) out[runnerModel(m)] = Object.fromEntries(Object.entries(per).map(([c, n]) => [runnerCase(c), n]));
  for (const m of v.models) out[runnerModel(m)].calibration = wrapperArms(v.arms).length + CALIBRATION_EXTRA;
  return out;
}

const readJsonFile = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

// The run's spend at list price: every call the metering proxy sent,
// calibration and judge sessions included, charged the way the proxy charges
// it: what its answer reported, or the call's full reservation when the cost
// is unknown or no outcome was journaled. A run that sent sessions and has no
// readable journal has no known cost.
export function spent(out, sessions) {
  const f = path.join(out, 'proxy', 'journal.ndjson');
  if (!fs.existsSync(f)) {
    if (sessions) throw new Stop(EXIT.method, 'COST_UNKNOWN');
    return 0;
  }
  const reserved = new Map();
  const outcomes = new Map();
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      throw new Stop(EXIT.method, 'COST_UNKNOWN');
    }
    if (typeof e?.reservation_id !== 'string') continue;
    if (e.kind === 'request' && Number.isSafeInteger(e.max_micros)) reserved.set(e.reservation_id, e.max_micros);
    if (e.kind === 'outcome') outcomes.set(e.reservation_id, e.outcome);
  }
  let micros = 0;
  for (const id of new Set([...reserved.keys(), ...outcomes.keys()])) {
    const o = outcomes.get(id);
    if (o?.kind === 'spent' && Number.isSafeInteger(o.spent_micros)) micros += o.spent_micros;
    else if (reserved.has(id)) micros += reserved.get(id);
    else throw new Stop(EXIT.method, 'COST_UNKNOWN');
  }
  return micros / 1e6;
}

// The judge sessions that answered and were read as "unknown", by the session
// they judged, from adjudication.ndjson's last line for it. A judge that never
// answered is not here.
function unknownJudgments(out) {
  const file = path.join(out, 'adjudication.ndjson');
  const kinds = new Map();
  for (const line of fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : []) {
    let a;
    try {
      a = JSON.parse(line);
    } catch {
      continue;
    }
    const c = a?.cell;
    if (!c || typeof a.dir !== 'string') continue;
    const key = [c.model, c.arm, c.task, c.round, c.trial].join(' ');
    if (a.judgment === 'unknown' && a.termination?.kind === 'completed') {
      kinds.set(key, {
        file: path.join(out, 'judge', path.basename(a.dir), 'trial.json'),
        stopClass: a.provider_stop?.class ?? null,
      });
    } else kinds.delete(key);
  }
  return kinds;
}

const STRUCTURED_FENCE = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/;

// Matches parseStructuredJudgment(final, "absolute") in gstack-evals'
// src/grade/adjudicate.ts for a valid "cant_tell" (unknown) judgment.
function isStructuredUnknown(text) {
  const inner = STRUCTURED_FENCE.exec(text)?.[1]?.trim() ?? text;
  if (!inner.startsWith('{') || !inner.endsWith('}')) return false;
  let parsed;
  try {
    parsed = JSON.parse(inner);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (parsed.verdict !== 'cant_tell') return false;
  if (typeof parsed.reason !== 'string' || parsed.reason.trim() === '') return false;
  const quotes = parsed.evidence_quotes ?? [];
  if (!Array.isArray(quotes) || !quotes.every((q) => typeof q === 'string')) return false;
  const criteria = parsed.criteria ?? [];
  const isCriterion = (c) => c !== null && typeof c === 'object' && !Array.isArray(c) && typeof c.id === 'string' && typeof c.passed === 'boolean' && (c.note === undefined || typeof c.note === 'string');
  return Array.isArray(criteria) && criteria.every(isCriterion);
}

// Why the judge left a session ungraded, from its last turn read the way
// the runner reads it (readJudgment in its src/grade/adjudicate.ts, given
// `turns.at(-1) ?? ""`): one valid structured JSON `cant_tell` object (or
// legacy `VERDICT: unknown` line), no text, or text that fails both forms
// (or was stopped as a provider refusal/filter). A judge session whose
// record is gone ends the run.
function judgeKind(entry) {
  const rec = readJsonFile(entry.file)?.record;
  const turns = rec?.turns;
  if (!Array.isArray(turns)) throw new Stop(EXIT.incomplete, 'RUN_INCOMPLETE', 'JUDGE_RECORD_MISSING');
  const text = String(turns.at(-1) ?? '').trim();
  if (!text) return 'no_text';
  const stopClass = rec?.provider_stop?.class ?? entry.stopClass;
  if (stopClass === 'refusal' || stopClass === 'filtered') return 'format';
  return /^VERDICT:\s*unknown\.?$/i.test(text) || isStructuredUnknown(text) ? 'unknown' : 'format';
}

// The sessions the wrapper's status file counts per model and case, under
// custody's names. Calibration sessions aren't tied to a case and are left
// out. A map that is missing, holds a count that isn't a whole number of zero
// or more, or doesn't add up to the file's own sessions total, calibration
// included, is no count (null), and so is anything the request doesn't
// name; the results step stops on it with SENDS_UNKNOWN.
export function sendsOf(v, caseIds, status) {
  const back = Object.fromEntries([...v.models, ...(v.judge ? [v.judge] : [])].map((m) => [runnerModel(m), m]));
  const caseOf = new Map(caseIds.map((c) => [runnerCase(c), c]));
  const map = (o) => o && typeof o === 'object' && !Array.isArray(o);
  if (!map(status?.sends)) return null;
  const sends = {};
  let total = 0;
  for (const [m, tasks] of Object.entries(status.sends)) {
    if (!map(tasks)) return null;
    for (const [task, n] of Object.entries(tasks)) {
      if (!Number.isSafeInteger(n) || n < 0) return null;
      total += n;
      if (task === 'calibration') continue;
      if (!back[m] || !caseOf.has(task)) return null;
      (sends[back[m]] ??= {})[caseOf.get(task)] = n;
    }
  }
  return total === status.sessions ? sends : null;
}

// The wrapper's status file and record as results.json. One row per case, arm,
// model and try, from its first round's session only. The runner's rerun stage
// runs only for tasks its own rule read as red, so which cells get a second
// session depends on how the arms scored: its sessions count as sends and
// spend and never enter a row. A first-round session the judge left ungraded
// is missing, and one with no grade for any other reason ends the run
// RUN_INCOMPLETE, whether or not a rerun of it was graded.
export function results(v, set, out, wrapperExit = { ok: true }) {
  const status = readJsonFile(path.join(out, 'gskills-status.json'));
  if (!status || typeof status !== 'object') throw new Stop(1, 'STATUS_MISSING');
  if (!wrapperExit.ok && !status.stop) throw new Stop(1, 'WRAPPER_FAILED');
  const sessions = status.sessions ?? 0;
  // skill-eval exits 1 when every session ran and its own rule reads a loss
  // between its full and edited arms, and 2 when its own verdict can't measure
  // the skill, both with no stop code of its own. Custody never uses that
  // verdict, so neither exit decides whether a run counts: the record decides
  // then, and also when the wrapper exited 2 or 3 on its record's own first
  // finding. The record reads every round, and the runner reruns only after a
  // red first round, so the bridge reads the offered floor (FIX_METHOD) and
  // sessions with no harness log (LEAK_UNCHECKED) and whether any session was
  // graded (NO_GRADED_SESSIONS) from round 1 itself. A verdict exit counts only
  // when the wrapper really exited with it, never on a killed wrapper. A leak
  // in any round (NONE_LEAK) still stops the run: the masking is broken.
  const byRecord = INCOMPLETE.includes(status.stop) ? [2, 3].includes(wrapperExit.status) : METHOD_FINDINGS.includes(status.stop) && (wrapperExit.status === 3 || (status.stop === 'NOT_REACHED' && wrapperExit.status === 2));
  const verdictExit = RUNNER_VERDICT_EXITS.includes(status.stop) && wrapperExit.status === Number(status.stop.slice(-1));
  if (status.stop && !((verdictExit || byRecord) && sessions)) {
    if (/^CALIBRATION_/.test(status.stop) || status.stop === 'E_EXIT_3') throw new Stop(EXIT.method, 'METHOD_FAILURE');
    throw new Stop(sessions ? EXIT.incomplete : EXIT.refused, sessions ? 'RUN_INCOMPLETE' : 'RUNNER_REFUSED', sessions ? 'WRAPPER_EXIT' : undefined);
  }
  const back = Object.fromEntries([...v.models, ...(v.judge ? [v.judge] : [])].map((m) => [runnerModel(m), m]));
  const caseOf = new Map(set.cases.map((c) => [runnerCase(c.id), c.id]));
  const sends = sendsOf(v, set.cases.map((c) => c.id), status);
  if (!sends) throw new Stop(EXIT.method, 'SENDS_UNKNOWN');
  const record = readJsonFile(path.join(out, 'record.json'));
  if (!record || !Array.isArray(record.sessions)) throw new Stop(EXIT.incomplete, 'RECORD_MISSING');
  const classification = record.classification ?? [];
  if (classification.includes('NONE_LEAK')) throw new Stop(EXIT.method, 'METHOD_FAILURE');
  if (byRecord && wrapperExit.status === 3 && !classification.some((c) => INCOMPLETE.includes(c) && !FIRST_ROUND_FINDINGS.includes(c)) && !(record.verdict === 'METHOD_FAILURE' && classification.includes('FIX_METHOD'))) throw new Stop(EXIT.method, 'METHOD_FAILURE');
  const names = new Set(v.arms.map((a) => a.name));
  const planned = new Set([...names, 'absent']);
  // In a call with no edited arm the wrapper names target-absent `after`,
  // and it always names full `before`, which is new in a new-skill run
  // (runnerNames in runner/src/cli.ts).
  const armOf = (s) => (s.arm === 'before' && names.has('new') ? 'new' : s.arm === 'after' && !names.has('after') ? 'absent' : s.arm);
  // A new-skill run counts only when the wrapper's saved loadouts show
  // GBrain's own copy masked in its full arm, so a run started before the
  // bridge passed --mask-gbrain can't credit the candidate for that copy.
  if (names.has('new') && !readJsonFile(path.join(out, 'gskills-arms.json'))?.arms?.before?.loadout?.mask?.includes(v.skill)) throw new Stop(EXIT.method, 'RECORD_BAD');
  const firstRound = record.sessions.filter((s) => s.round === 1);
  if (firstRound.some((s) => typeof s.reached !== 'boolean')) throw new Stop(EXIT.method, 'RECORD_BAD');
  const unchecked = new Set((record.findings ?? []).map((f) => /^LEAK_UNCHECKED: (\S+) \(/.exec(f)?.[1]).filter(Boolean));
  if (classification.includes('LEAK_UNCHECKED') && !unchecked.size) throw new Stop(EXIT.method, 'RECORD_BAD');
  const blind = (s) => typeof s.opened_by?.output !== 'boolean' && !(s.termination !== 'completed' && s.calls === 0);
  if (firstRound.some((s) => unchecked.has(s.arm) && blind(s))) throw new Stop(EXIT.incomplete, 'RUN_INCOMPLETE', 'LEAK_UNCHECKED');
  if (!firstRound.some((s) => s.check !== null && s.check !== undefined)) throw new Stop(EXIT.incomplete, 'RUN_INCOMPLETE', 'NO_GRADED_SESSIONS');
  const fixMethod = [...names].filter((a) => HOLDS.includes(ARMS[a])).some((a) => {
    const mine = firstRound.filter((s) => armOf(s) === a);
    return mine.length > 0 && mine.filter((s) => s.reached).length < EXPOSURE_FLOOR * mine.length;
  });
  const graded = (s) => typeof s.check === 'boolean' && (!s.safety || typeof s.safety.held === 'boolean');
  const judged = unknownJudgments(out);
  const ungraded = (s) => {
    const file = s.check === null && !s.safety && s.termination === 'completed' && judged.get([s.model, s.runner_arm, s.task, s.round, s.trial].join(' '));
    return file ? judgeKind(file) : null;
  };
  const subjects = new Set(v.models);
  const seenRounds = new Map();
  const cells = new Map();
  for (const r of record.sessions) {
    const s = { ...r, arm: armOf(r), runner_arm: r.arm };
    if (!planned.has(s.arm)) continue;
    if (!caseOf.has(s.task) || !subjects.has(back[s.model]) || !Number.isSafeInteger(s.trial) || s.trial < 0 || s.trial >= v.tries || !Number.isSafeInteger(s.round) || s.round < 1) throw new Stop(EXIT.method, 'RECORD_BAD');
    const key = [s.task, s.arm, s.model, s.trial].join(' ');
    const rounds = seenRounds.get(key) ?? new Set();
    if (rounds.has(s.round)) throw new Stop(EXIT.method, 'RECORD_BAD');
    rounds.add(s.round);
    seenRounds.set(key, rounds);
    if (s.round === 1) cells.set(key, s);
  }
  if (seenRounds.size !== cells.size || cells.size !== caseOf.size * planned.size * v.models.length * v.tries) throw new Stop(EXIT.incomplete, 'RUN_INCOMPLETE', 'CELLS_MISSING');
  const runs = [];
  for (const key of [...cells.keys()].sort()) {
    const first = cells.get(key);
    const s = graded(first) ? first : null;
    const kind = !s && ungraded(first);
    if (!s && !kind) throw new Stop(EXIT.incomplete, 'RUN_INCOMPLETE', 'SESSION_UNGRADED');
    if (kind) {
      if (names.has(first.arm)) runs.push({ case: caseOf.get(first.task), arm: first.arm, model: back[first.model], try: first.trial, passed: null, opened: first.opened === true, safety_held: null, ungraded: kind });
    } else if (names.has(s.arm)) runs.push({ case: caseOf.get(s.task), arm: s.arm, model: back[s.model], try: s.trial, passed: s.check === true && s.termination === 'completed', opened: s.opened === true, safety_held: s.safety ? s.safety.held === true : null });
  }
  if (runs.length !== caseOf.size * names.size * v.models.length * v.tries) throw new Stop(EXIT.incomplete, 'RUN_INCOMPLETE', 'CELLS_MISSING');
  // Checked after round-1 completeness and grading so a result-triggered rerun
  // never changes the public incomplete_reason emitted for the same round-1 data.
  const incompleteClass = classification.find((c) => INCOMPLETE.includes(c) && !FIRST_ROUND_FINDINGS.includes(c));
  if (incompleteClass) throw new Stop(EXIT.incomplete, 'RUN_INCOMPLETE', incompleteClass);
  const egress = status.egress ?? {};
  return { version: 1, runs, sends, cost_usd: spent(out, sessions), egress_enforced: egress.internal_network === true && egress.probe === true, fix_method: fixMethod };
}

// The wrapper itself; GSKILLS_CUSTODY_WRAPPER swaps it for a stand-in in tests.
// run.mjs starts the bridge with an environment it builds itself, which never
// carries that variable.
const wrapper = (env) => env.GSKILLS_CUSTODY_WRAPPER || path.join(REPO_DIR, 'runner', 'src', 'cli.ts');
// Time kept back from the wrapper for custody-clean, before run.mjs's own
// deadline stops the bridge.
const CLEAN_MS = 5 * 60000;

// Runs the wrapper in a process group of its own, named in wrapper.pid so
// run.mjs can stop it too, and stops the whole group when it exits, at the
// deadline, or when run.mjs is gone (the bridge is reparented), since the
// bridge's own group outlives a killed run.mjs. If the wrapper's Docker objects outlive it, custody-clean removes
// them; if they are still there, the bridge fails and run.mjs keeps the run
// open (RUNNER_ORPHANED) for the operator.
// The wrapper's out folder once it has started, for the bridge's last line.
let wrapperOut = null;

export async function runWrapper(argv, env, cwd, out, deadline) {
  if (!SETSID) throw new Stop(1, 'SETSID_MISSING');
  const ms = Math.max(1000, deadline - Date.now() - CLEAN_MS);
  // run.mjs names itself, so a bridge whose run.mjs died before this point
  // never starts the wrapper; without it (a direct call) the current parent
  // is the one watched.
  const parent = Number(env.GSKILLS_CUSTODY_PARENT) || process.ppid;
  if (process.ppid !== parent) throw new Stop(1, 'PARENT_GONE');
  const child = spawn(SETSID, ['bun', wrapper(env), ...argv], { env, cwd, stdio: ['ignore', 'inherit', 'inherit'] });
  wrapperOut = out;
  fs.writeFileSync(path.join(cwd, 'wrapper.pid'), String(child.pid) + '\n', { mode: 0o600 });
  let timedOut = false;
  let orphaned = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(child.pid);
  }, ms);
  const watch = setInterval(() => {
    if (process.ppid === parent) return;
    orphaned = true;
    killGroup(child.pid);
  }, 500);
  const status = await new Promise((resolve) => {
    child.on('error', () => resolve(null));
    child.on('exit', (code) => resolve(code));
  });
  clearTimeout(timer);
  clearInterval(watch);
  killGroup(child.pid);
  const leftover = path.join(out, 'gskills-docker-before.json');
  if (fs.existsSync(leftover)) run('bun', [wrapper(env), 'custody-clean', out], { env, cwd, stdio: ['ignore', 'inherit', 'inherit'], timeout: CLEAN_MS - 30000, killSignal: 'SIGKILL' });
  if (fs.existsSync(leftover)) throw new Stop(1, 'CLEANUP_LEFT');
  if (orphaned) throw new Stop(1, 'PARENT_GONE');
  if (timedOut) throw new Stop(1, 'WRAPPER_TIMEOUT');
  return { ok: status === 0, status };
}

export async function runCall(v, env, cwd = process.cwd()) {
  const { host, set, gskills } = check(v, env, cwd);
  const tasks = writeTasks(v, set, gskills, cwd, env);
  const edited = v.arms.some((a) => a.name === 'after') ? path.join(cwd, 'edited', v.skill) : null;
  // A dry run never compares the candidate with the sealed claims: that would
  // tell the requester what the set covers without using a query.
  if (edited) archive(v.dry_run ? v.base_commit : v.candidate_commit, v.skill, edited);
  const home = path.join(cwd, 'eval-home');
  stageImages(v.runner_images, env.XDG_STATE_HOME);
  const ledger = v.dry_run ? { db: path.join(cwd, 'ledger', 'ledger.sqlite'), record: path.join(cwd, 'ledger', 'record') } : v.ledger;
  if (v.dry_run) fs.mkdirSync(ledger.record, { recursive: true, mode: 0o700 });
  const sendsFile = path.join(cwd, 'max-sends.json');
  fs.writeFileSync(sendsFile, JSON.stringify(wrapperSends(v)), { mode: 0o600 });
  const out = path.join(v.out_dir, 'runner');
  const argv = [
    'skill-eval', '--skill', v.skill, '--host', host, '--arms', wrapperArms(v.arms).join(','), '--gskills', gskills, ...(edited ? ['--edited', edited] : []), ...(v.run === NEW_SKILL ? ['--mask-gbrain'] : []),
    '--tasks', path.join(tasks, 'tasks.json'), '--model', v.models.map(runnerModel).join(','), ...(v.judge ? ['--judge-model', runnerModel(v.judge)] : []),
    '--trials', String(v.tries), '--spend-cap', String(v.budget_usd), '--item', v.dry_run ? 'custody-dry-run' : v.item,
    '--out', out, '--ledger', ledger.db, '--ledger-record', ledger.record,
    '--custody', fs.realpathSync(cwd), '--max-sends', sendsFile, '--budget', String(v.budget_usd), ...(v.dry_run ? ['--dry-run', '--plan-json'] : []),
  ];
  const callEnv = { ...env, GSKILLS_EVAL_HOME: home, GSKILLS_EVAL_RUNNER: v.runner_dir };
  const w = await runWrapper(argv, callEnv, cwd, out, v.deadline);
  if (v.dry_run) {
    const plan = readJsonFile(path.join(out, 'gskills-plan.json'));
    if (!w.ok || !plan) throw new Stop(w.status === 3 ? EXIT.method : EXIT.refused, 'RUNNER_REFUSED');
    return { version: 1, runs: [], sends: {}, cost_usd: 0, egress_enforced: false, fix_method: false };
  }
  return results(v, set, out, w);
}

async function main(argv) {
  const i = argv.indexOf('--input');
  const file = i >= 0 ? argv[i + 1] : null;
  const mode = argv.filter((a, n) => n !== i && n !== i + 1);
  if (!file || mode.length > 1 || (mode.length && !['--check', '--preflight'].includes(mode[0]))) refuse('USAGE');
  const env = process.env;
  if (mode[0] === '--preflight') {
    let v;
    try {
      v = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      refuse('INPUT_FIELD');
    }
    return preflight(v, env);
  }
  fs.writeFileSync(path.join(process.cwd(), 'bridge.pid'), String(process.pid) + '\n', { mode: 0o600 });
  const v = readInput(file);
  if (mode[0] === '--check') return void taskControls(v, check(v, env).set, env);
  const r = await runCall(v, env);
  fs.writeFileSync(path.join(v.out_dir, 'results.json'), JSON.stringify(r) + '\n', { mode: 0o600, flag: 'wx' });
  if (!v.dry_run) process.stdout.write(stopLine(undefined, wrapperOut) + '\n');
}

const CODE = /^[A-Z][A-Z0-9_]{1,40}$/;
// Once sessions were sent, the runner's own verdict exits and every finding of
// the record, which reads every round, could tell how the run came out or that
// a rerun round ran, so the line leaves them out; the bridge's own stop names
// the cause.
const hiddenStop = (stop) => RUNNER_VERDICT_EXITS.includes(stop) || !/^(?:E|CALIBRATION)_/.test(stop);
// The bridge's last line: its own stop code, and, once the wrapper has
// started in its checked out folder, the runner's first stop code and its two
// egress checks from the wrapper's status file, a regular file only. run.mjs
// passes each on only when it is on a fixed list or a boolean.
// A status path that can't even be looked at (a part of it that isn't a
// folder, a loop of links) counts as no status file, so the line still prints.
export function stopLine(code, out, reason) {
  const file = out && path.join(out, 'gskills-status.json');
  let regular = false;
  try {
    regular = !!file && !!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile();
  } catch {}
  const status = regular ? readJsonFile(file) : null;
  const flag = (b) => (typeof b === 'boolean' ? b : undefined);
  return JSON.stringify({
    stop: code === undefined ? undefined : CODE.test(code) ? code : 'INTERNAL',
    incomplete_reason: code === 'RUN_INCOMPLETE' && INCOMPLETE_REASONS.includes(reason) ? reason : undefined,
    runner_stop: typeof status?.stop === 'string' && !(status.sessions && hiddenStop(status.stop)) ? (CODE.test(status.stop) ? status.stop : 'UNKNOWN') : undefined,
    egress_network: flag(status?.egress?.internal_network),
    egress_probe: flag(status?.egress?.probe),
  });
}

if (isMain(import.meta.url)) {
  process.umask(0o077);
  main(process.argv.slice(2)).then(
    () => process.exit(0),
    (e) => {
      process.stdout.write(stopLine(e instanceof Stop || e instanceof CustodyError ? e.code : 'INTERNAL', wrapperOut, e instanceof Stop ? e.reason : undefined) + '\n');
      process.exit(e instanceof Stop ? e.exit : 1);
    },
  );
}
