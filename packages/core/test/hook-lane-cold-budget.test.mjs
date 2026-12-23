import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  decodeLaneOutput,
  LANE_DEADLINE_MS,
  LANE_WORKER_START_MS,
  runSkillResolverLane,
} from '@gskills/core/hook-lane';
import {
  buildSkillIndex,
  resolveSkills,
  ResolverError,
} from '@gskills/core/resolver';
import {
  LARGE_CATALOG_DEADLINE_MS,
  LARGE_CATALOG_SKILLS,
  WARM_DEADLINE_MS,
  warmDeadlineMs,
} from '../dist/resolver/limits.js';
import { loadSession, sessionKey } from '../dist/resolver/session.js';
import { runtime } from './runtime.mjs';

function makeComposeCatalog(dir, { extraSkills = 0 } = {}) {
  const skillsDir = join(dir, 'skills');
  mkdirSync(join(skillsDir, 'fixture-compose-leaf'), { recursive: true });
  mkdirSync(join(skillsDir, 'fixture-compose-parent'), { recursive: true });
  writeFileSync(
    join(skillsDir, 'fixture-compose-leaf', 'SKILL.md'),
    [
      '---',
      'name: fixture-compose-leaf',
      'description: Reusable leaf checklist for composable skill resolution',
      'triggers:',
      '  - leaf checklist',
      '---',
      '# Fixture Compose Leaf',
      '',
      'Apply the leaf checklist step by step.',
    ].join('\n') + '\n',
    'utf8',
  );
  writeFileSync(
    join(skillsDir, 'fixture-compose-parent', 'SKILL.md'),
    [
      '---',
      'name: fixture-compose-parent',
      'description: Generate a polished QR poster report using the composable leaf checklist',
      'triggers:',
      '  - qr poster report',
      '  - make a QR poster',
      'composes:',
      '  - skill: fixture-compose-leaf',
      '    mode: required',
      '---',
      '# Fixture Compose Parent',
      '',
      'Generate the QR poster report.',
    ].join('\n') + '\n',
    'utf8',
  );
  for (let i = 0; i < extraSkills; i++) {
    const slug = 'filler-skill-' + String(i).padStart(3, '0');
    mkdirSync(join(skillsDir, slug), { recursive: true });
    writeFileSync(
      join(skillsDir, slug, 'SKILL.md'),
      [
        '---',
        'name: ' + slug,
        'description: Synthetic filler workflow #' + i + ' for catalog size tests',
        '---',
        '# ' + slug,
        '',
        'Filler body ' + i,
      ].join('\n') + '\n',
      'utf8',
    );
  }
  return skillsDir;
}

function readLaneLogs(stateRoot) {
  const dir = join(stateRoot, 'skill-index', 'logs');
  const files = readdirSync(dir).filter((f) => f.startsWith('lane-') && f.endsWith('.jsonl')).sort();
  return files.flatMap((f) =>
    readFileSync(join(dir, f), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  );
}

const CLOCK_IMPORT = "import './controlled-clock.mjs';";

/**
 * Put the hook, and any worker that starts with CLOCK_IMPORT, on one clock that moves only when the worker sleeps.
 * The product's own limits still decide the outcome; the machine's speed doesn't count towards them.
 */
function controlClock(t, dir) {
  writeFileSync(
    join(dir, 'controlled-clock.mjs'),
    [
      "import { parentPort } from 'node:worker_threads';",
      "const channel = new BroadcastChannel(" + JSON.stringify(dir) + ");",
      "const sleeping = new Map();",
      "let now = 0;",
      "let ready = false;",
      "let nextId = 0;",
      "performance.now = () => now;",
      "const post = parentPort.postMessage.bind(parentPort);",
      "parentPort.postMessage = (m) => { if (m?.ready === true) ready = true; post(m); };",
      "globalThis.setTimeout = (fn, ms) => { const id = nextId++; sleeping.set(id, fn); channel.postMessage({ id, ms, ready }); };",
      "channel.onmessage = ({ data }) => { now = data.now; sleeping.get(data.id)(); };",
    ].join('\n') + '\n',
    'utf8',
  );

  let now = 0;
  let turnSent;
  let readySeen;
  const watchWorker = (worker) => {
    turnSent = new Promise((resolve) => {
      const post = worker.postMessage.bind(worker);
      worker.postMessage = (m) => { post(m); resolve(); };
    });
    readySeen = new Promise((resolve) => worker.on('message', (m) => { if (m?.ready === true) resolve(); }));
  };
  const channel = new BroadcastChannel(dir);
  channel.onmessage = async ({ data }) => {
    // The hook must have sent the turn, and started the turn's budget if the worker is ready, before time moves.
    await turnSent;
    if (data.ready) await readySeen;
    await new Promise((resolve) => setImmediate(resolve));
    now += data.ms;
    t.mock.timers.tick(data.ms);
    channel.postMessage({ id: data.id, now });
  };
  process.on('worker', watchWorker);
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => {
    process.off('worker', watchWorker);
    channel.close();
  });
}

function cleanProdEnv(base = process.env) {
  const env = { ...base };
  delete env.GBRAIN_TEST_SKILL_LANE_DEADLINE_MS;
  delete env.GBRAIN_TEST_SKILL_LANE_START_MS;
  delete env.GBRAIN_TEST_SKILL_LANE_STALL;
  delete env.GSKILLS_RESOLVER;
  return env;
}

test('cold one-shot hook-lane budget separates cold worker bounds from WARM_DEADLINE_MS', () => {
  assert.equal(WARM_DEADLINE_MS, 50);
  assert.equal(LARGE_CATALOG_DEADLINE_MS, 100);
  assert.equal(warmDeadlineMs(LARGE_CATALOG_SKILLS + 1) - WARM_DEADLINE_MS, 50);
  assert.ok(LANE_DEADLINE_MS >= 250, `LANE_DEADLINE_MS (${LANE_DEADLINE_MS}) must cover cold one-shot worker resolve + commit`); // pregate-literal: LANE_WORKER_START_MS=250 floor for cold one-shot LANE_DEADLINE_MS, not the old worker-start constant
  assert.ok(LANE_WORKER_START_MS >= 750 && LANE_WORKER_START_MS < 1500, `LANE_WORKER_START_MS (${LANE_WORKER_START_MS}) must cover contended cold worker boot while staying below 1500 ms slow-start stall`);
});

test('deterministic cold-worker startup + cold first-turn resolve delivers composed Claude path-routed skills under production defaults', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'core-hook-cold-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const skillsDir = makeComposeCatalog(dir);
  const stateRoot = join(dir, 'state');
  const rt = { ...runtime(stateRoot), pathRouted: true };
  await buildSkillIndex({ catalog: 'claude-code-user', harness: 'claude-code', dirs: [skillsDir] }, { runtime: rt });
  writeFileSync(
    rt.paths.configFile,
    JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['claude-code'], session_token_budget: 8000 } } }),
  );
  controlClock(t, dir);

  const resolveUrl = import.meta.resolve('@gskills/core/resolver');
  const delayedWorker = join(dir, 'delayed-cold-worker.mjs');
  writeFileSync(
    delayedWorker,
    [
      CLOCK_IMPORT,
      "import { parentPort } from 'node:worker_threads';",
      "import { resolveSkills } from " + JSON.stringify(resolveUrl) + ";",
      "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
      "// Deterministically simulate contended cold worker boot",
      "await sleep(320);",
      "parentPort.postMessage({ ready: true });",
      "const msg = await new Promise((resolve) => parentPort.once('message', resolve));",
      "// Deterministically simulate contended cold first-turn JIT + index + compose",
      "await sleep(110);",
      "const res = await resolveSkills(msg.input, {",
      "  runtime: msg.runtime,",
      "  catalogs: msg.catalogs,",
      "  deadlineMs: msg.deadlineMs,",
      "  failOpen: true,",
      "  router: false,",
      "  offline: true,",
      "  callerScope: msg.callerScope,",
      "  allowOptInHint: msg.allowOptInHint,",
      "});",
      "parentPort.postMessage({ output: res.output, pending: res.pending ?? null });",
    ].join('\n') + '\n',
    'utf8',
  );

  let rawLine = '';
  let exitCalls = 0;
  await runSkillResolverLane('user-prompt', 'claude-code', {
    runtime: rt,
    env: cleanProdEnv(),
    offline: true,
    workerEntryUrl: pathToFileURL(delayedWorker),
    stdin: Readable.from([JSON.stringify({
      session_id: 'cold-compose-sess-1',
      prompt: 'Please generate a QR poster report',
      cwd: dir,
    })]),
    write: async (line) => { rawLine += line; },
    exit: () => { exitCalls += 1; },
  });

  assert.equal(exitCalls, 0, 'healthy cold turn must not trigger deadline exit');
  const block = decodeLaneOutput('claude-code', rawLine);
  assert.ok(block.includes('fixture-compose-parent'), `expected parent skill in block, got: ${block}`);
  assert.ok(block.includes('fixture-compose-leaf'), `expected composed leaf skill in block, got: ${block}`);
  assert.ok(block.includes(join(skillsDir, 'fixture-compose-parent', 'SKILL.md')));
  assert.ok(block.includes('Read'));
  assert.ok(!block.includes('gsk:'));
  assert.doesNotMatch(block, /\bSkill\b/);

  const logs = readLaneLogs(stateRoot);
  assert.equal(logs.at(-1)?.outcome, 'delivered');
  assert.equal(logs.at(-1)?.worker_ms, 320);
  assert.equal(logs.at(-1)?.ms, 430);
  assert.equal(loadSession(stateRoot, sessionKey('on', 'claude-code', 'cold-compose-sess-1')).turn, 1);
});

test('deterministic fast-boot worker with 90 ms cold first turn delivers composed skills without timing out', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'core-hook-cold-turn-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const skillsDir = makeComposeCatalog(dir);
  const stateRoot = join(dir, 'state');
  const rt = { ...runtime(stateRoot), pathRouted: true };
  await buildSkillIndex({ catalog: 'claude-code-user', harness: 'claude-code', dirs: [skillsDir] }, { runtime: rt });
  writeFileSync(
    rt.paths.configFile,
    JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['claude-code'], session_token_budget: 8000 } } }),
  );
  controlClock(t, dir);

  const resolveUrl = import.meta.resolve('@gskills/core/resolver');
  const turnDelayWorker = join(dir, 'cold-turn-worker.mjs');
  writeFileSync(
    turnDelayWorker,
    [
      CLOCK_IMPORT,
      "import { parentPort } from 'node:worker_threads';",
      "import { resolveSkills } from " + JSON.stringify(resolveUrl) + ";",
      "parentPort.postMessage({ ready: true });",
      "const msg = await new Promise((resolve) => parentPort.once('message', resolve));",
      "await new Promise((r) => setTimeout(r, 90));",
      "const res = await resolveSkills(msg.input, {",
      "  runtime: msg.runtime,",
      "  catalogs: msg.catalogs,",
      "  deadlineMs: msg.deadlineMs,",
      "  failOpen: true,",
      "  router: false,",
      "  offline: true,",
      "  callerScope: msg.callerScope,",
      "  allowOptInHint: msg.allowOptInHint,",
      "});",
      "parentPort.postMessage({ output: res.output, pending: res.pending ?? null });",
    ].join('\n') + '\n',
    'utf8',
  );

  let rawLine = '';
  await runSkillResolverLane('user-prompt', 'claude-code', {
    runtime: rt,
    env: cleanProdEnv(),
    offline: true,
    workerEntryUrl: pathToFileURL(turnDelayWorker),
    stdin: Readable.from([JSON.stringify({
      session_id: 'cold-turn-sess-1',
      prompt: 'Please generate a QR poster report',
      cwd: dir,
    })]),
    write: async (line) => { rawLine += line; },
    exit: () => {},
  });

  const block = decodeLaneOutput('claude-code', rawLine);
  assert.ok(block.includes('fixture-compose-parent'));
  assert.ok(block.includes('fixture-compose-leaf'));
  const logs = readLaneLogs(stateRoot);
  assert.equal(logs.at(-1)?.outcome, 'delivered');
  assert.equal(logs.at(-1)?.ms, 90, 'the whole slow first turn must count towards the budget');
});

test('compose_deadline withholding all primaries reports block_reason error and lane outcome timeout instead of deduped/empty', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'core-compose-dl-obs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const skillsDir = makeComposeCatalog(dir);
  const stateRoot = join(dir, 'state');
  const rt = { ...runtime(stateRoot), pathRouted: true };
  await buildSkillIndex({ catalog: 'claude-code-user', harness: 'claude-code', dirs: [skillsDir] }, { runtime: rt });
  writeFileSync(
    rt.paths.configFile,
    JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['claude-code'], session_token_budget: 8000 } } }),
  );
  controlClock(t, dir);

  // 1. Direct resolveSkills check
  const direct = await resolveSkills(
    { message: 'Please generate a QR poster report', harness: 'claude-code', session_id: 'obs-1' },
    {
      runtime: rt,
      catalogs: ['claude-code-user'],
      offline: true,
      failOpen: true,
      beforeExpandCompose: () => {
        throw new ResolverError('skill_resolve_timeout', 'simulated compose timeout', { suggestion: 'retry' });
      },
    },
  );
  assert.equal(direct.output.block, '');
  assert.equal(direct.output.suggestions.length, 0);
  assert.equal(direct.output.compose?.error?.code, 'compose_deadline');
  assert.equal(direct.output.block_reason, 'error', 'compose_deadline must not be mislabeled as deduped');

  // 2. Hook-lane telemetry check
  const resolveUrl = import.meta.resolve('@gskills/core/resolver');
  const dlWorker = join(dir, 'compose-dl-worker.mjs');
  writeFileSync(
    dlWorker,
    [
      CLOCK_IMPORT,
      "import { parentPort } from 'node:worker_threads';",
      "import { resolveSkills, ResolverError } from " + JSON.stringify(resolveUrl) + ";",
      "parentPort.postMessage({ ready: true });",
      "const msg = await new Promise((resolve) => parentPort.once('message', resolve));",
      "const res = await resolveSkills(msg.input, {",
      "  runtime: msg.runtime,",
      "  catalogs: msg.catalogs,",
      "  deadlineMs: msg.deadlineMs,",
      "  failOpen: true,",
      "  router: false,",
      "  offline: true,",
      "  beforeExpandCompose: () => { throw new ResolverError('skill_resolve_timeout', 'simulated compose deadline', { suggestion: 'retry' }); },",
      "});",
      "parentPort.postMessage({ output: res.output, pending: res.pending ?? null });",
    ].join('\n') + '\n',
    'utf8',
  );

  let rawLine = '';
  await runSkillResolverLane('user-prompt', 'claude-code', {
    runtime: rt,
    env: cleanProdEnv(),
    offline: true,
    workerEntryUrl: pathToFileURL(dlWorker),
    stdin: Readable.from([JSON.stringify({
      session_id: 'obs-lane-1',
      prompt: 'Please generate a QR poster report',
      cwd: dir,
    })]),
    write: async (line) => { rawLine += line; },
    exit: () => {},
  });
  assert.equal(rawLine, '');
  const lastLog = readLaneLogs(stateRoot).at(-1);
  assert.equal(lastLog?.outcome, 'timeout', `compose_deadline must log timeout, got: ${JSON.stringify(lastLog)}`);
  assert.equal(lastLog?.code, 'compose_deadline');
  assert.equal(typeof lastLog?.deadline_ms, 'number');
});

test('hook-lane preserves fail-open timeout guards on slow-start and late stalls and keeps large-catalog extension', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'core-hook-stalls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const skillsDir = makeComposeCatalog(dir, { extraSkills: LARGE_CATALOG_SKILLS + 2 });
  const stateRoot = join(dir, 'state');
  const rt = { ...runtime(stateRoot), pathRouted: true };
  await buildSkillIndex({ catalog: 'claude-code-user', harness: 'claude-code', dirs: [skillsDir] }, { runtime: rt });
  writeFileSync(
    rt.paths.configFile,
    JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['claude-code'], session_token_budget: 8000 } } }),
  );
  controlClock(t, dir);

  // 1. Large-catalog extension adds LARGE_CATALOG_DEADLINE_MS - WARM_DEADLINE_MS (+50 ms) above LANE_DEADLINE_MS
  const captureWorker = join(dir, 'capture-deadline-worker.mjs');
  const capturedPath = join(dir, 'captured.json');
  writeFileSync(
    captureWorker,
    [
      CLOCK_IMPORT,
      "import { writeFileSync } from 'node:fs';",
      "import { parentPort } from 'node:worker_threads';",
      "parentPort.postMessage({ ready: true });",
      "const msg = await new Promise((resolve) => parentPort.once('message', resolve));",
      "writeFileSync(" + JSON.stringify(capturedPath) + ", JSON.stringify({ deadlineMs: msg.deadlineMs }));",
      "parentPort.postMessage({ output: { schema_version: 1, gbrain_version: '0.0.0', catalog: 'claude-code-user', catalog_hash: null, index_hash: null, ranker: { id: 'bm25f', version: 4, variant: null, k: 5 }, no_skill: true, no_skill_reason: 'no_match', budget_exhausted: false, block_reason: 'no_match', suggestions: [], block: '', block_tokens: 0, tokenizer: 'ws', deduped: [], shadow: false, meta: { timing_ms: 0, index_age_s: 0, index_stale: false } }, pending: null });",
    ].join('\n') + '\n',
    'utf8',
  );
  await runSkillResolverLane('user-prompt', 'claude-code', {
    runtime: rt,
    env: cleanProdEnv(),
    offline: true,
    workerEntryUrl: pathToFileURL(captureWorker),
    stdin: Readable.from([JSON.stringify({ session_id: 'large-1', prompt: 'Please generate a QR poster report', cwd: dir })]),
    write: async () => {},
    exit: () => {},
  });
  const captured = JSON.parse(readFileSync(capturedPath, 'utf8'));
  const expectedExtra = LARGE_CATALOG_DEADLINE_MS - WARM_DEADLINE_MS;
  assert.ok(
    captured.deadlineMs > LANE_DEADLINE_MS,
    `large catalog (> ${LARGE_CATALOG_SKILLS} skills) must extend worker deadline above LANE_DEADLINE_MS (${LANE_DEADLINE_MS} + ${expectedExtra} - reserve), got ${captured.deadlineMs}`,
  );

  const productWorker = join(dir, 'product-worker.mjs');
  writeFileSync(productWorker, `${CLOCK_IMPORT}\nimport ${JSON.stringify(new URL('../dist/resolver/hook-entry.js', import.meta.url).href)};\n`, 'utf8');

  // 2. slow-start stall (1500 ms > LANE_WORKER_START_MS) still fails open before worker ready
  let slowOut = '';
  let slowExit = null;
  await runSkillResolverLane('user-prompt', 'claude-code', {
    runtime: rt,
    env: { ...cleanProdEnv(), GBRAIN_TEST_SKILL_LANE_STALL: 'slow-start' },
    offline: true,
    workerEntryUrl: pathToFileURL(productWorker),
    stdin: Readable.from([JSON.stringify({ session_id: 'stall-slow', prompt: 'Please generate a QR poster report', cwd: dir })]),
    write: async (line) => { slowOut += line; },
    exit: (code) => { slowExit = code; },
  });
  assert.equal(slowExit, 0);
  assert.equal(slowOut, '');
  const slowLog = readLaneLogs(stateRoot).at(-1);
  assert.equal(slowLog?.outcome, 'timeout');
  assert.equal(slowLog?.code, 'skill_resolve_timeout');
  assert.equal(slowLog?.worker_ms, undefined, 'slow-start must time out before worker ready');

  // 3. late stall still fails open past LANE_DEADLINE_MS
  let lateOut = '';
  let lateExit = null;
  await runSkillResolverLane('user-prompt', 'claude-code', {
    runtime: rt,
    env: { ...cleanProdEnv(), GBRAIN_TEST_SKILL_LANE_STALL: 'late' },
    offline: true,
    workerEntryUrl: pathToFileURL(productWorker),
    stdin: Readable.from([JSON.stringify({ session_id: 'stall-late', prompt: 'Please generate a QR poster report', cwd: dir })]),
    write: async (line) => { lateOut += line; },
    exit: (code) => { lateExit = code; },
  });
  assert.equal(lateExit, 0);
  assert.equal(lateOut, '');
  const lateLog = readLaneLogs(stateRoot).at(-1);
  assert.equal(lateLog?.outcome, 'timeout');
  assert.equal(lateLog?.code, 'skill_resolve_timeout');
});
