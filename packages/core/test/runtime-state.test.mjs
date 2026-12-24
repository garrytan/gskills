import assert from 'node:assert/strict';
import test from 'node:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { buildSkillIndex, catalogStatus, createBudgetLedger, PickerHttpError, readRouterSpend, resolveSkills } from '@gskills/core/resolver';
import { dormancyRecorder as history, noteActivated, noteSurfaced, readSurfaced } from '@gskills/core/dormancy';
import {
  editClaudeHooks,
  editCodexHooks,
  editGeminiHooks,
  editMuseHooks,
  geminiHooksWired,
  hooksWired,
  museHooksWired,
  recordClaudeActivation,
  validateCodexHooks,
  codexTrustPrefix,
  scanRouterCarriers,
} from '@gskills/core/hooks';
import { readJsonSource, readPackManifests } from '@gskills/core/packs';
import { CLAUDE_PLUGINS_CATALOG, runSkillResolverLane, userCatalogName } from '@gskills/core/hook-lane';
import { bundledStaleness, hostVersionStale, isValidReceiptShape, readReceipt } from '@gskills/core/resolver/catalog-files';
import { pickerPrompt, pickSkills, PickerHttpError as RouterPickerHttpError } from '@gskills/core/resolver/router';
import { __setBudgetLedgerStageHookForTests as ledgerStageHook, __setPickerTransportForTests as transport } from '@gskills/core/testing';
import { estimateTokens } from '../dist/resolver/block.js';
import { runtime, skills } from './runtime.mjs';

const root = (t) => {
  const p = mkdtempSync(join(tmpdir(), 'runtime-'));
  t.after(() => rmSync(p, { recursive: true, force: true }));
  return p;
};
const json = (p) => JSON.parse(readFileSync(p, 'utf8'));
const put = (p, j) => writeFileSync(p, JSON.stringify(j));
const ms = Date.UTC(2026, 0, 2);
const request = (id, at = ms) => ({
  reservationId: id,
  model: 'test',
  estimateUsd: 0.1,
  dispatchedTimeoutFallbackUsd: 0.02,
  maxUsdPerDay: 0.5,
  ttlMs: 30000,
  nowMs: at,
});

test('v1 projection includes external charges and concurrent holds; terminal transitions apply once', async (t) => {
  const h = root(t),
    dir = join(h, 'skill-index'),
    p = join(dir, 'router-spend.json');
  mkdirSync(dir);
  put(p, { v: 1, day: '2026-01-02', charged_usd: 0.2 });
  const l = createBudgetLedger(h);
  const admitted = await Promise.all(
    ['alpha', 'beta', 'gamma', 'extra'].map((id) => l.reserve(request(id)).then((result) => ({ id, ...result }))),
  );
  assert.equal(admitted.filter((r) => r.ok).length, 3);
  const [one, two, three] = admitted.filter((r) => r.ok).map((r) => r.id);
  assert.deepEqual(json(p), { v: 1, day: '2026-01-02', charged_usd: 0.5 });
  put(p, { ...json(p), charged_usd: 0.51 });
  assert.equal(await l.finalize(one, '2026-01-02', 'pre_dispatch_abort', 0, ms), true);
  assert.equal(await l.finalize(one, '2026-01-02', 'settled', 0.08, ms), false);
  assert.equal(await l.finalize(two, '2026-01-02', 'settled', 0.03, ms), true);
  assert.equal((await l.readSpend(ms + 30000)).settled_usd, 0.26);
  assert.equal(await l.finalize(three, '2026-01-02', 'settled', 0.09, ms + 30000), false);
  assert.equal((await l.reserve(request('skew', ms + 65000))).ok, true);
  assert.equal((await l.readSpend(ms)).settled_usd, 0.28);
  assert.equal(Object.keys(json(join(dir, 'router-reservations.json')).recent_finalized).length, 3);
  assert.equal(await l.finalize('noop', '2026-01-02', 'settled', 0, ms), false);
  assert.equal(Object.keys(json(join(dir, 'router-reservations.json')).recent_finalized).length, 4);
  assert.equal((await l.readSpend(ms + 720000)).active_reserved_usd, 0);
  assert.equal(await l.finalize('noop', '2026-01-02', 'settled', 0, ms + 720000), false);
  assert.deepEqual(json(join(dir, 'router-reservations.json')).recent_finalized, {});
  put(p + '.lock', { token: 'test', expires_ms: Date.now() + 10000 });
  const abort = new AbortController();
  const waiting = l.reserve(request('cancelled'), abort.signal);
  abort.abort();
  assert.equal((await waiting).reason, 'aborted');
  unlinkSync(p + '.lock');
  assert.equal((await l.readSpend(ms)).charged_usd, 0.28);
});

test('dispatched timeouts use a confirmed cache receipt for this prompt only; actual 4xx refunds', async (t) => {
  const h = root(t);
  t.after(() => transport(null));
  let receipt;
  const config = { model: 'anthropic:claude-haiku-5-5', promptVersion: null, maxUsdPerDay: 0.5 };
  const opts = {
    configFile: join(h, 'none'),
    onCacheReceipt: (r) => {
      receipt = r;
    },
  };
  const s = [{ id: 'books', description: 'sort books' }],
    msg = 'please sort books';
  const pick = (list = s, extra = {}, time = 5000) =>
    pickSkills(h, msg, list, config, time, {}, () => ms, { ...opts, ...extra });
  transport(async () => ({
    text: '{"needed":false,"skills":[]}',
    usage: { input: 20, cacheRead: 100, cacheWrite: 0, output: 10 },
  }));
  const warmup = await pick();
  assert.equal(warmup.ok, true);
  assert.equal(receipt.at, ms);
  let dispatched = 0;
  transport(() => {
    dispatched += 1;
    return new Promise(() => {});
  });
  const fallback = (items, rate) =>
    Math.round(estimateTokens(pickerPrompt(items)) * rate + (64 + estimateTokens(msg)) * 0.1 + 32 * 0.5) / 1e6;
  const expectDispatchedTimeout = async (list, extra, rate) => {
    const before = dispatched;
    const outcome = await pick(list, { finalizeDeadlineMs: performance.now() + 5_500, ...extra }, 500);
    assert.equal(dispatched, before + 1);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, 'timeout');
    assert.equal(outcome.usd, fallback(list, rate));
  };
  await expectDispatchedTimeout(s, { cacheReceipt: receipt }, 0.01);
  await expectDispatchedTimeout(s, {}, 0.125);
  await expectDispatchedTimeout([], { cacheReceipt: receipt }, 0.125);
  let errorCalls = 0;
  transport(async () => {
    errorCalls += 1;
    throw new PickerHttpError(401);
  });
  const authError = await pick();
  assert.equal(errorCalls, 1);
  assert.equal(authError.ok, false);
  assert.equal(authError.code, 'provider_error');
  assert.equal(authError.usd, 0);
  const spend = await createBudgetLedger(h).readSpend(ms);
  assert.equal(spend.active_reserved_usd, 0);
  assert.equal(
    spend.settled_usd,
    Math.round((warmup.usd + fallback(s, 0.01) + fallback(s, 0.125) + fallback([], 0.125)) * 1e6) / 1e6,
  );
});

test('pre-dispatch aborts charge zero, skip transport, and leave no active hold', async (t) => {
  t.after(() => transport(null));
  const config = { model: 'anthropic:claude-haiku-5-5', promptVersion: null, maxUsdPerDay: 0.5 };
  const s = [{ id: 'books', description: 'sort books' }],
    msg = 'please sort books';
  let transportCalls = 0;
  transport(async () => {
    transportCalls += 1;
    return { text: '{"needed":false,"skills":[]}', usage: { input: 20, cacheRead: 0, cacheWrite: 0, output: 10 } };
  });

  const lockedHome = root(t);
  const dir = join(lockedHome, 'skill-index');
  const lockPath = join(dir, 'router-spend.json.lock');
  mkdirSync(dir);
  put(lockPath, { token: 'test', expires_ms: Date.now() + 60000 });
  const lockedAbort = await pickSkills(lockedHome, msg, s, config, 10, {}, () => ms, {
    configFile: join(lockedHome, 'none'),
  });
  unlinkSync(lockPath);
  assert.equal(lockedAbort.ok, false);
  assert.equal(lockedAbort.code, 'timeout');
  assert.equal(lockedAbort.usd, 0);
  assert.equal(transportCalls, 0);
  const lockedSpend = await createBudgetLedger(lockedHome).readSpend(ms);
  assert.equal(lockedSpend.active_reserved_usd, 0);
  assert.equal(lockedSpend.settled_usd, 0);

  const postReserveHome = root(t);
  const realLedger = createBudgetLedger(postReserveHome);
  let reservedOk = false;
  let reservedSpent = 0;
  let finalizedReason = null;
  const abortAfterReserveLedger = {
    readSpend: (at) => realLedger.readSpend(at),
    async reserve(req, signal) {
      const out = await realLedger.reserve(req, signal);
      reservedOk = out.ok;
      reservedSpent = out.spentUsd;
      if (out.ok && signal && !signal.aborted) {
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      }
      return out;
    },
    finalize(id, day, reason, charge, at) {
      finalizedReason = reason;
      return realLedger.finalize(id, day, reason, charge, at);
    },
  };
  const postReserveAbort = await pickSkills(postReserveHome, msg, s, config, 500, {}, () => ms, {
    configFile: join(postReserveHome, 'none'),
    budgetLedger: abortAfterReserveLedger,
    finalizeDeadlineMs: performance.now() + 5_500,
  });
  assert.equal(reservedOk, true);
  assert.ok(reservedSpent > 0);
  assert.equal(finalizedReason, 'pre_dispatch_abort');
  assert.equal(postReserveAbort.ok, false);
  assert.equal(postReserveAbort.code, 'timeout');
  assert.equal(postReserveAbort.usd, 0);
  assert.equal(transportCalls, 0);
  const postReserveSpend = await realLedger.readSpend(ms);
  assert.equal(postReserveSpend.active_reserved_usd, 0);
  assert.equal(postReserveSpend.settled_usd, 0);
});

test('legacy v1 suggestion writer and core activation updates preserve both histories', async (t) => {
  const h = root(t),
    p = join(h, 'skill-surfaced.json'),
    a = join(h, 'skill-activated.json');
  await noteSurfaced(h, ['gsk:books'], 'codex', new Date(ms));
  await noteActivated(h, 'gsk:books', 'claude-code', new Date(ms));
  const v1 = json(p);
  assert.equal(v1.skill_surfaced, 1);
  v1.skills.books = { last: '2026-01-03', days: 2 };
  v1.skills.maps = { last: '2026-01-03', days: 1 };
  put(p, v1);
  await noteActivated(h, 'books', 'openclaw', new Date(ms + 86400000));
  await noteSurfaced(h, ['books'], 'codex', new Date(ms + 2 * 86400000));
  const r = await history.read(h);
  assert.deepEqual(r, history.readSync(h));
  assert.equal(r.skills.books.surfaced_days, 3);
  assert.equal(r.skills.books.activated_days, 2);
  assert.equal(r.skills.maps.surfaced_days, 1);
  assert.equal(r.skills.maps.activated_last, null);
  assert.equal(r.harnesses.codex.activation_observable, false);
  assert.equal(r.harnesses.openclaw.activation_observable, true);
  assert.equal(statSync(a).mode & 0o777, 0o600);
  assert.equal(json(p).skill_surfaced, 1);
  assert.equal(await history.noteActivated(h, 'books', 'codex'), false);
  put(p, r);
  unlinkSync(a);
  assert.deepEqual(history.readSync(h), r);
  await noteActivated(h, 'new', 'claude-code', new Date(ms));
  assert.equal(json(p).skill_surfaced, 1);
  assert.equal(history.readSync(h).skills.books.activated_days, 2);
});

test('only successful Skill events record their ID, never arguments or output', async (t) => {
  const h = root(t),
    payload = {
      hook_event_name: 'PostToolUse',
      tool_name: 'Skill',
      tool_input: { skill: 'gsk:books', args: 'private text' },
      tool_response: 'private text',
    };
  assert.equal(await recordClaudeActivation(h, Readable.from([JSON.stringify(payload)])), true);
  assert.equal(
    await recordClaudeActivation(h, Readable.from([JSON.stringify({ ...payload, tool_name: 'Read' })])),
    false,
  );
  assert.doesNotMatch(readFileSync(join(h, 'skill-activated.json'), 'utf8'), /private text|gsk:/);
});

test('bundled receipts age with the bundle and picker, not the host', async (t) => {
  const h = root(t),
    host = runtime(h),
    catalog = 'books',
    adapters = { bundledSource: async () => ({ ...readJsonSource(JSON.stringify(skills)), kind: 'bundled' }) };
  const opts = { runtime: host, adapters, env: {} };
  const receipt = await buildSkillIndex({ catalog, bundled: true }, opts),
    p = join(h, 'skill-index/books/receipt.json');
  assert.match(receipt.bundled_content_hash, /^[a-f0-9]{64}$/);
  assert.equal((await catalogStatus(catalog, { ...opts, runtime: { ...host, hostVersion: 'other' } })).fresh, true);
  delete receipt.bundled_content_hash;
  put(p, receipt);
  await resolveSkills({ message: 'list books' }, { ...opts, catalogs: [catalog], offline: true });
  assert.match(json(p).bundled_content_hash, /^[a-f0-9]{64}$/);
  assert.equal(json(p).build.generation, receipt.build.generation);
  const changed = {
    ...opts,
    adapters: {
      bundledSource: async () => ({
        ...readJsonSource(JSON.stringify([...skills, { id: 'roads', name: 'roads', description: 'map roads' }])),
        kind: 'bundled',
      }),
    },
  };
  assert.equal((await catalogStatus(catalog, changed)).stale_reason, 'bundled_content_changed');
  const fresh = json(p);
  fresh.picker_prompt_version = 0;
  put(p, fresh);
  assert.equal((await catalogStatus(catalog, opts)).stale_reason, 'picker_prompt_changed');
});

test('Claude edits only intrinsically owned items; malformed JSON is never repaired by overwrite', (t) => {
  const h = root(t),
    p = join(h, 'settings.json'),
    target = { home: h, app: h, bun: '/bin/bun' };
  const foreign = { type: 'command', command: 'echo books' };
  editClaudeHooks(p, target);
  const doc = json(p),
    group = doc.hooks.SessionStart[0];
  group.hooks[0]._gskills = 'legacy';
  group.hooks.unshift(foreign);
  put(p, doc);
  editClaudeHooks(p, target);
  assert.equal(json(p).hooks.SessionStart[0].hooks[1]._gskills, undefined);
  assert.equal(json(p).hooks.PostToolUse[0].matcher, 'Skill');
  editClaudeHooks(p, target, true);
  assert.deepEqual(json(p).hooks, { SessionStart: [{ hooks: [foreign] }] });
  writeFileSync(p, '{');
  assert.throws(() => editClaudeHooks(p, target));
  assert.equal(readFileSync(p, 'utf8'), '{');
});

test('Codex leaves approvals to the host, preserving foreign decisions and symlink spellings', (t) => {
  const h = root(t),
    real = join(h, 'real'),
    alias = join(h, 'alias');
  mkdirSync(real);
  symlinkSync(real, alias);
  const hooked = join(real, 'custom.json'),
    p = join(alias, 'hooks.json'),
    config = join(alias, 'config.toml');
  put(hooked, { hooks: {} });
  symlinkSync(hooked, p);
  const target = { home: h, app: h, bun: '/bin/bun' };
  editCodexHooks(p, config, target);
  assert.throws(() => statSync(config));
  assert.equal(codexTrustPrefix(p, {}), p);
  assert.equal(codexTrustPrefix(p, { CODEX_HOME: alias }), join(real, 'hooks.json'));
  const d = json(p),
    foreign = { type: 'command', command: 'echo books' };
  d.hooks.UserPromptSubmit[0].hooks.push(foreign);
  d.hooks.UserPromptSubmit.push({ hooks: [foreign] });
  put(hooked, d);
  const table = (key, body) => '[hooks.state.' + JSON.stringify(key) + ']\n' + body + '\n';
  writeFileSync(
    config,
    table(p + ':user_prompt_submit:0:1', 'enabled = false') +
      table(join(real, 'hooks.json') + ':user_prompt_submit:1:0', 'trusted_hash = "old"'),
  );
  editCodexHooks(p, config, target, true);
  assert.deepEqual(json(hooked).hooks, { UserPromptSubmit: [{ hooks: [foreign] }, { hooks: [foreign] }] });
  assert.equal(
    readFileSync(config, 'utf8'),
    table(p + ':user_prompt_submit:0:0', 'enabled = false') +
      table(join(real, 'hooks.json') + ':user_prompt_submit:1:0', 'trusted_hash = "old"'),
  );
  for (const bad of [
    { extra: 1 },
    { hooks: { Bad: [] } },
    { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'x', _gskills: 'x' }] }] } },
  ])
    assert.throws(() => validateCodexHooks(bad));
});

test('active legacy entries win even after a standalone entry with the same state root', async (t) => {
  const h = root(t),
    host = runtime(join(h, '.gbrain'));
  mkdirSync(host.paths.stateRoot);
  put(host.paths.configFile, { skills: { resolver: { enabled: true, harnesses: ['claude-code'] } } });
  const groups = (command) => [{ hooks: [{ type: 'command', command }] }];
  host.paths.claudeManagedSettings = [join(h, 'managed.json')];
  put(host.paths.claudeManagedSettings[0], {
    hooks: { UserPromptSubmit: groups('GSKILLS_HOOK_LANE=skill-resolver gskills hook user-prompt') },
  });
  put(host.paths.claudeUserSettings, {
    hooks: { UserPromptSubmit: groups('GBRAIN_HOOK_LANE=skill-resolver gbrain hook user-prompt') },
  });
  assert.equal(
    (
      await scanRouterCarriers(
        'claude-code',
        'user-prompt',
        h,
        host,
        {},
        { HOME: h, GSKILLS_STATE_ROOT: host.paths.stateRoot },
      )
    ).legacy,
    true,
  );
  assert.equal((await scanRouterCarriers('claude-code', 'session-start', h, host, {}, { HOME: h })).legacy, false);
});
test('on Windows, Codex hooks need no POSIX shell and replace older and copied ones', async (t) => {
  const h = root(t),
    p = join(h, 'hooks.json'),
    home = join(h, 'a home'),
    target = { home, app: join(home, 'app'), bun: '\\\\server\\bin\\bun.exe', stateRoot: home };
  const script = join(target.app, 'hooks', 'gskills-hook.mjs'),
    foreign = { type: 'command', command: 'echo books' };
  const older = (sub, harness) =>
    ['GSKILLS_HOME=' + home, 'GSKILLS_STATE_ROOT=' + home, target.bun, '--no-env-file', '--config=NUL', script, sub, '--harness', harness]
      .reduce((line, word) => line + " '" + word + "'", 'env');
  const copy = (sub) => ({ type: 'command', command: older(sub, 'claude-code'), timeout: 5 });
  const before = {
    PostToolUse: [{ matcher: 'Skill', hooks: [copy('post-tool-use')] }, { matcher: 'Read', hooks: [foreign] }],
    UserPromptSubmit: [{ hooks: [copy('user-prompt'), { type: 'command', command: older('user-prompt', 'codex'), timeout: 15 }, foreign] }],
  };
  put(p, { hooks: before });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    const own = JSON.parse(JSON.stringify(before));
    own.PostToolUse.shift();
    own.UserPromptSubmit[0].hooks.shift();
    editCodexHooks(p, join(h, 'config.toml'), target, 'copies');
    assert.deepEqual(json(p).hooks, own);
    put(p, { hooks: before });
    for (const end of ['', '\\']) editCodexHooks(p, join(h, 'config.toml'), { ...target, home: home + end });
    const hooks = json(p).hooks;
    const command = [target.bun, '--no-env-file', '--config=NUL', '--tsconfig-override=C:\\NUL', '--env-file=C:\\NUL', script, 'user-prompt', '--harness', 'codex', 'GSKILLS_HOME=' + home, 'GSKILLS_STATE_ROOT=' + home]
      .map((word, i) => (i ? '"' + word + '"' : word))
      .join(' ');
    assert.deepEqual(hooks.UserPromptSubmit, [{ hooks: [{ type: 'command', command, timeout: 15 }, foreign] }]);
    assert.deepEqual(hooks.PostToolUse, [{ matcher: 'Read', hooks: [foreign] }]);
    assert.equal(hooks.SessionStart.length, 1);
    mkdirSync(home);
    const host = { ...runtime(home), hostId: 'gbrain' };
    put(host.paths.configFile, { skills: { resolver: { enabled: true, harnesses: ['codex'] } } });
    const adapters = { effectiveCodexHooks: async () => [{ command }] };
    assert.equal((await scanRouterCarriers('codex', 'user-prompt', h, host, adapters, { HOME: h })).shouldYield, true);
    editCodexHooks(p, join(h, 'config.toml'), target, true);
    assert.deepEqual(json(p).hooks, { PostToolUse: [{ matcher: 'Read', hooks: [foreign] }], UserPromptSubmit: [{ hooks: [foreign] }] });
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});
test('on Windows, hook commands start with the full path of Bun and are recognized again', (t) => {
  const h = root(t),
    p = join(h, 'settings.json');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    const target = { home: 'D:\\', app: join(h, "O'Neil app"), bun: join(h, "O'Neil", 'bun'), stateRoot: h };
    mkdirSync(join(h, "O'Neil"));
    writeFileSync(target.bun, '');
    const powershell = "& '" + target.bun.replace("'", "''") + "' '--no-env-file' ";
    for (const [edit, wired, event, start] of [
      [(remove) => editGeminiHooks(p, target, remove), () => geminiHooksWired(p, target), 'BeforeAgent', powershell],
      [(remove) => editMuseHooks(p, target, remove), () => museHooksWired(p, target), 'SessionStart', powershell],
      [(remove) => editClaudeHooks(p, target, remove), () => hooksWired(p, 'claude-code', target), 'SessionStart', "'" + target.bun.replace("'", "'\\''") + "' '--no-env-file' "],
    ]) {
      rmSync(p, { force: true });
      edit();
      const command = json(p).hooks[event][0].hooks[0].command;
      assert.ok(command.startsWith(start), command);
      assert.ok(command.includes(" 'GSKILLS_HOME=D:\\.'"), command);
      assert.equal(wired(), true);
      edit(true);
      assert.deepEqual(json(p).hooks ?? {}, {});
    }
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});
test('pack manifests are read as a consistent pair without rewriting either file', (t) => {
  const h = root(t),
    dir = join(h, 'packs');
  mkdirSync(dir);
  const base = { schema_version: 1, routing: 'explicit-opt-in', default_pack: 'core' };
  const registry = {
    ...base,
    packs: {
      core: { default: true, description: 'Basic', skills: ['one'] },
      extra: { description: 'Extra', skills: ['two'] },
      full: { description: 'All', includes_packs: ['core', 'extra'] },
    },
  };
  const optIn = {
    ...base,
    source: 'garrytan/gstack',
    core_skills: ['one'],
    packs: { extra: { description: 'Extra', count: 1, skills: ['two'] } },
    skills: [
      {
        name: 'other-name',
        dir: 'two',
        pack: 'extra',
        description: 'Two',
        path: 'two/SKILL.md',
        template_path: 'two/SKILL.md.tmpl',
      },
    ],
  };
  const r = join(dir, 'skill-packs.json'),
    o = join(dir, 'opt-in-manifest.json');
  put(r, registry);
  put(o, optIn);
  assert.deepEqual(readPackManifests(h), { registry, optIn });
  assert.equal(readFileSync(r, 'utf8'), JSON.stringify(registry));
  assert.equal(readFileSync(o, 'utf8'), JSON.stringify(optIn));
  put(o, { ...optIn, schema_version: 2 });
  assert.throws(() => readPackManifests(h));
});

test('eviction keeps manually invoked skills and resolves equal dates by canonical ID', async (t) => {
  const h = root(t),
    p = join(h, 'skill-surfaced.json');
  const skills = Object.fromEntries(
    Array.from({ length: 2000 }, (_, i) => ['book-' + String(i).padStart(4, '0'), { last: '2025-01-01', days: 1 }]),
  );
  put(p, { skill_surfaced: 1, since: '2025-01-01', skills, harnesses: {} });
  await noteActivated(h, 'manual', 'claude-code', new Date(ms));
  const v2 = history.readSync(h);
  assert.equal(Object.keys(v2.skills).length, 2000);
  assert.equal(v2.skills.manual.surfaced_last, null);
  assert.equal(v2.skills.manual.activated_days, 1);
  assert.equal(v2.skills['book-0000'], undefined);
  assert.equal(v2.skills['book-0001'].surfaced_days, 1);
});

test('Codex recovers a partially written pair, but refuses a conflicting user edit', (t) => {
  const h = root(t),
    hooks = join(h, 'hooks.json'),
    config = join(h, 'config.toml'),
    journal = config + '.gskills-hook-journal';
  const target = { app: h, home: h, bun: '/bin/bun' },
    old = ['{"hooks":{}}\n', '# user config\n'],
    next = ['{}\n', '# interrupted\n'];
  const partial = () => {
    writeFileSync(hooks, next[0]);
    writeFileSync(config, old[1]);
    put(journal, { hooks, config, old, next });
  };
  partial();
  editCodexHooks(hooks, config, target, true);
  assert.equal(readFileSync(hooks, 'utf8'), old[0]);
  assert.equal(readFileSync(config, 'utf8'), old[1]);
  partial();
  writeFileSync(config, '# user edit after interruption\n');
  assert.throws(() => editCodexHooks(hooks, config, target));
  assert.equal(readFileSync(config, 'utf8'), '# user edit after interruption\n');
});

test('modifying an owned command retires its approval but keeps an explicit disable', (t) => {
  const h = root(t),
    hooks = join(h, 'hooks.json'),
    config = join(h, 'config.toml'),
    target = { app: h, home: h, bun: '/bin/bun' };
  editCodexHooks(hooks, config, target);
  const state = '[hooks.state.' + JSON.stringify(hooks + ':session_start:0:0') + ']\n';
  writeFileSync(config, state + 'trusted_hash = "prior decision"\nenabled = false\n');
  editCodexHooks(hooks, config, { ...target, bun: '/other/bun' });
  assert.equal(readFileSync(config, 'utf8'), state + 'enabled = false\n');
});
test('Codex hooks install, reinstall and uninstall under a plain [hooks.state] parent table', (t) => {
  const h = root(t),
    hooks = join(h, 'hooks.json'),
    config = join(h, 'config.toml'),
    target = { app: h, home: h, bun: '/bin/bun' };
  const theirs = (name) => ({ hooks: [{ type: 'command', command: 'echo ' + name }] });
  const key = (i) => JSON.stringify(hooks + ':session_start:' + i + ':0');
  const table = (i, body) => '[hooks.state.' + key(i) + ']\n' + body + '\n';
  const settings = (last) =>
    'model = "example"\n\n[hooks.state] # mine\n\n' + table(0, 'enabled = true\ntrusted_hash = "a"') + '\n' + table(last, 'trusted_hash = "b"');

  put(hooks, { hooks: { SessionStart: [theirs('a'), theirs('b')] } });
  writeFileSync(config, settings(1));
  editCodexHooks(hooks, config, target);
  assert.deepEqual(json(hooks).hooks.SessionStart.slice(0, 2), [theirs('a'), theirs('b')]);
  assert.equal(readFileSync(config, 'utf8'), settings(1));

  const installed = json(hooks);
  editCodexHooks(hooks, config, target);
  assert.deepEqual(json(hooks), installed);
  editCodexHooks(hooks, config, { ...target, bun: '/other/bun' });
  assert.equal(readFileSync(config, 'utf8'), settings(1));

  const moved = json(hooks);
  moved.hooks.SessionStart = [theirs('a'), moved.hooks.SessionStart[2], theirs('b')];
  put(hooks, moved);
  writeFileSync(config, settings(2) + '\n' + table(1, 'trusted_hash = "gskills"'));
  editCodexHooks(hooks, config, target, true);
  assert.deepEqual(json(hooks).hooks, { SessionStart: [theirs('a'), theirs('b')] });
  assert.equal(readFileSync(config, 'utf8').trimEnd(), settings(1).trimEnd());

  for (const bad of ['[[hooks.state]]\n', '[hooks.state]\n' + key(0) + ' = { enabled = true }\n']) {
    writeFileSync(config, bad);
    const before = readFileSync(hooks, 'utf8');
    assert.throws(() => editCodexHooks(hooks, config, { ...target, bun: '/third/bun' }) ?? editCodexHooks(hooks, config, target, true));
    assert.equal(readFileSync(config, 'utf8'), bad);
    assert.equal(readFileSync(hooks, 'utf8'), before);
  }
});
test('both hosts elect one prompt winner independent of the calling host; SessionStart keeps standalone pins', async (t) => {
  const h = root(t),
    home = join(h, '.gbrain');
  mkdirSync(home);
  const env = { HOME: h, GSKILLS_STATE_ROOT: home };
  const hosts = ['gskills', 'gbrain'].map((hostId) => ({ ...runtime(home), hostId }));
  put(hosts[0].paths.configFile, { skills: { resolver: { enabled: true, harnesses: ['codex'] } } });
  const gskills = 'GSKILLS_HOOK_LANE=skill-resolver gskills hook user-prompt';
  const legacy = 'GBRAIN_HOOK_LANE=skill-resolver gbrain hook user-prompt';
  const current = 'GSKILLS_CORE_ROUTER=1 ' + legacy;
  for (const [entries, winner] of [
    [[gskills, legacy], 'gbrain'],
    [[legacy, gskills], 'gbrain'],
    [[gskills, current], 'gskills'],
    [[current, gskills], 'gbrain'],
  ]) {
    const adapters = { effectiveCodexHooks: async () => entries.map((command) => ({ command })) };
    const results = await Promise.all(
      hosts.map((host) => scanRouterCarriers('codex', 'user-prompt', h, host, adapters, env)),
    );
    assert.deepEqual(
      hosts.filter((_, i) => !results[i].shouldYield).map((host) => host.hostId),
      [winner],
    );
    assert.equal(
      (
        await scanRouterCarriers(
          'codex',
          'session-start',
          h,
          hosts[0],
          {
            effectiveCodexHooks: async () =>
              [legacy, gskills].map((command) => ({ command: command.replace('user-prompt', 'session-start') })),
          },
          env,
        )
      ).shouldYield,
      false,
    );
  }
});

test('file election ignores unapproved, disabled and modified Codex project hooks', async (t) => {
  const h = root(t),
    home = join(h, '.gbrain');
  mkdirSync(home);
  mkdirSync(join(h, '.codex'));
  const host = runtime(home),
    project = join(h, '.codex', 'hooks.json'),
    env = { HOME: h, GSKILLS_STATE_ROOT: home };
  put(host.paths.configFile, { skills: { resolver: { enabled: true, harnesses: ['codex'] } } });
  const entry = { type: 'command', command: 'GBRAIN_HOOK_LANE=skill-resolver gbrain hook user-prompt', timeout: 15 };
  const wire = () => put(project, { hooks: { UserPromptSubmit: [{ hooks: [entry] }] } });
  const sub = join(h, 'sub');
  mkdirSync(sub);
  mkdirSync(join(h, '.git'));
  const active = async (cwd = h) => (await scanRouterCarriers('codex', 'user-prompt', cwd, host, {}, env)).shouldYield;
  const table = '[hooks.state.' + JSON.stringify(project + ':user_prompt_submit:0:0') + ']\n';
  const projectTrust = '[projects.' + JSON.stringify(h) + ']\ntrust_level = "trusted"\n';
  const approval = 'trusted_hash = "sha256:0d8b9f9e85193afedd9494890cad0bb20803a5d25c8c8b08942722be82709785"\n';
  wire();
  assert.equal(await active(), false);
  writeFileSync(host.paths.codexConfigFile, table + approval);
  assert.equal(await active(), false);
  writeFileSync(host.paths.codexConfigFile, projectTrust + table + approval);
  assert.equal(await active(), true);
  assert.equal(await active(sub), true);
  writeFileSync(host.paths.codexConfigFile, 'created = 1979-05-27 07:32:00\n' + projectTrust + table + approval);
  assert.equal(await active(sub), true);
  writeFileSync(host.paths.codexConfigFile, projectTrust + table + approval + 'broken = [');
  assert.equal(await active(sub), false);
  writeFileSync(host.paths.codexConfigFile, projectTrust + table + approval + 'enabled = false\n');
  assert.equal(await active(), false);
  writeFileSync(host.paths.codexConfigFile, projectTrust + table + approval);
  entry.timeout = 10;
  wire();
  assert.equal(await active(), false);
});

test('malformed accounting and history fail closed without overwriting evidence', async (t) => {
  const h = root(t);
  mkdirSync(join(h, 'skill-index'));
  const p = join(h, 'skill-index/router-reservations.json'),
    a = join(h, 'skill-activated.json');
  writeFileSync(p, '{');
  writeFileSync(a, '{');
  assert.equal((await createBudgetLedger(h).reserve(request('bad'))).reason, 'ledger_unavailable');
  assert.equal(await noteSurfaced(h, ['books'], 'codex'), false);
  assert.equal(readFileSync(p, 'utf8'), '{');
  assert.equal(readFileSync(a, 'utf8'), '{');
});
test('a linked hook never lends its own state root to an earlier standalone entry', async (t) => {
  const h = root(t),
    homes = ['first', 'linked'].map((key) => join(h, key));
  const hosts = homes.map(runtime),
    settings = join(h, 'settings.json');
  for (const host of hosts) {
    mkdirSync(host.paths.stateRoot);
    put(host.paths.configFile, { skills: { resolver: { enabled: true, harnesses: ['claude-code'] } } });
    host.paths.claudeUserSettings = settings;
  }
  const hooks = homes.map((path, i) => ({
    type: 'command',
    command:
      'env GSKILLS_HOME=' +
      path +
      (i ? ' GSKILLS_STATE_ROOT=' + path : '') +
      ' /bin/bun /app/hooks/gskills-hook.mjs user-prompt --harness claude-code',
  }));
  put(settings, { hooks: { UserPromptSubmit: [{ hooks }] } });
  const votes = await Promise.all(
    hosts.map((host, i) =>
      scanRouterCarriers(
        'claude-code',
        'user-prompt',
        h,
        host,
        { resolveForeignConfigFile: (p) => join(p, 'settings.json') },
        { HOME: h, GSKILLS_HOME: homes[i], ...(i ? { GSKILLS_STATE_ROOT: homes[i] } : {}) },
      ),
    ),
  );
  assert.deepEqual(
    votes.map((v) => v.shouldYield),
    [false, true],
  );
});
test('both history readers and writers refuse unsupported or damaged existing records', async (t) => {
  const h = root(t),
    surfaced = join(h, 'skill-surfaced.json'),
    activated = join(h, 'skill-activated.json');
  const since = '2026-01-01',
    skills = { books: { last: since, days: 7 } };
  const valid = [
    { skill_surfaced: 1, since, harnesses: {}, skills },
    { skill_activated: 1, since, harnesses: {}, skills },
  ];
  for (const [i, path] of [surfaced, activated].entries()) {
    const version = i ? 'skill_activated' : 'skill_surfaced';
    const cases = [
      ...(i ? ['{'] : []),
      'null',
      '[]',
      '{}',
      JSON.stringify({ ...valid[i], [version]: 99 }),
      JSON.stringify({ ...valid[i], since: null }),
      JSON.stringify({ ...valid[i], skills: [] }),
      JSON.stringify({ ...valid[i], skills: { books: { last: since } } }),
      ' '.repeat(512 * 1024) + '{}',
    ];
    for (const corrupt of cases) {
      put(surfaced, valid[0]);
      put(activated, valid[1]);
      writeFileSync(path, corrupt);
      const before = [surfaced, activated].map((p) => readFileSync(p));
      assert.equal(history.readSync(h), null);
      assert.equal(await history.read(h), null);
      for (const write of [
        () => noteSurfaced(h, ['maps'], 'claude-code'),
        () => noteActivated(h, 'maps', 'claude-code'),
      ]) {
        assert.equal(await write(), false);
        assert.deepEqual(
          [surfaced, activated].map((p) => readFileSync(p)),
          before,
        );
      }
    }
  }
  const realTarget = join(h, 'outside-dormancy.json');
  const validPayload = JSON.stringify({
    skill_surfaced: 1,
    since: '2026-11-01',
    harnesses: { 'claude-code': { since: '2026-11-01', last: '2026-11-01' } },
    skills: { maps: { last: '2026-11-01', days: 1 } },
  });
  writeFileSync(realTarget, validPayload);
  unlinkSync(surfaced);
  symlinkSync(realTarget, surfaced);
  assert.equal(history.readSync(h), null);
  assert.equal(await history.read(h), null);
  assert.equal(readSurfaced(h), null);
  assert.equal(await noteSurfaced(h, ['maps'], 'claude-code'), false);
  assert.equal(readFileSync(realTarget, 'utf8'), validPayload);
});

test('noteSurfaced recovers corrupt unparseable skill-surfaced.json with a fresh v1 record', async (t) => {
  const h = root(t),
    surfaced = join(h, 'skill-surfaced.json');
  for (const raw of ['not json', '{']) {
    writeFileSync(surfaced, raw);
    assert.equal(readSurfaced(h), null);
    assert.equal(history.readSync(h), null);
    assert.equal(await noteSurfaced(h, ['pack-list'], 'claude-code', new Date('2026-11-04T08:00:00Z')), true);
    const rec = readSurfaced(h);
    assert.equal(rec.skill_surfaced, 1);
    assert.equal(rec.since, '2026-11-04');
    assert.deepEqual(rec.skills['pack-list'], { last: '2026-11-04', days: 1 });
  }
  writeFileSync(surfaced, 'not json');
  await noteActivated(h, 'books', 'claude-code', new Date('2026-11-01T00:00:00Z')).catch(() => {});
  const activated = join(h, 'skill-activated.json');
  put(activated, { skill_activated: 1, since: '2026-11-01', harnesses: { 'claude-code': { since: '2026-11-01', last: '2026-11-01', observable: true } }, skills: { books: { last: '2026-11-01', days: 3 } } });
  const activatedBefore = readFileSync(activated, 'utf8');
  assert.equal(await noteSurfaced(h, ['pack-list'], 'claude-code', new Date('2026-11-04T08:00:00Z')), true);
  assert.equal(readFileSync(activated, 'utf8'), activatedBefore);
  assert.equal(history.readSync(h).skills.books.activated_days, 3);
});

test('budget ledger recovers malformed day, honors external reset/rollback, and keeps readSpend read-only', async (t) => {
  const clean = root(t);
  const cleanSpend = await createBudgetLedger(clean).readSpend(ms);
  assert.deepEqual(cleanSpend, { day: '2026-01-02', settled_usd: 0, active_reserved_usd: 0, charged_usd: 0 });
  assert.equal(existsSync(join(clean, 'skill-index')), false);

  const h = root(t),
    dir = join(h, 'skill-index'),
    spendPath = join(dir, 'router-spend.json'),
    sidePath = join(dir, 'router-reservations.json');
  mkdirSync(dir);
  const l = createBudgetLedger(h);

  // Corrupt JSON does not throw from readSpend, fails closed in reserve(), and does not reset daily cap or overwrite disk
  put(spendPath, { v: 1, day: '2026-01-02', charged_usd: 0.49 });
  assert.equal((await l.reserve(request('cap-before-corrupt'))).reason, 'daily_cap');
  for (const corrupt of ['not json', '{"v":1,', '{"v":2,"day":"2026-01-02","charged_usd":0}', '{"v":1,"day":"2026-01-02","charged_usd":-1}']) {
    writeFileSync(spendPath, corrupt);
    assert.deepEqual(await l.readSpend(ms), { day: '2026-01-02', settled_usd: 0, active_reserved_usd: 0, charged_usd: 0 });
    assert.equal(readFileSync(spendPath, 'utf8'), corrupt);
    const blocked = await l.reserve(request('blocked-' + corrupt.length));
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'ledger_unavailable');
    assert.equal(readFileSync(spendPath, 'utf8'), corrupt);
  }

  // Malformed v1.day rolls forward cleanly to today
  for (const badDay of ['zzzz-bad', '2026-99-99']) {
    put(spendPath, { v: 1, day: badDay, charged_usd: 999 });
    const res = await l.reserve(request('malformed-' + badDay.replace(/[^a-z0-9]/g, '')), undefined);
    assert.equal(res.ok, true);
    assert.equal(res.day, '2026-01-02');
    assert.equal(json(spendPath).day, '2026-01-02');
    assert.equal(json(spendPath).charged_usd, 0.1);
  }

  // External day change does not let stale router-reservations.json resurrect prior spend
  put(spendPath, { v: 1, day: '2026-01-02', charged_usd: 0.49 });
  assert.equal((await l.reserve(request('capped'))).reason, 'daily_cap');
  put(spendPath, { v: 1, day: '2000-01-01', charged_usd: 5 });
  const afterOldDay = await l.reserve(request('after-old-day'));
  assert.equal(afterOldDay.ok, true);
  assert.equal(afterOldDay.spentUsd, 0.1);
  assert.equal(json(spendPath).day, '2026-01-02');

  // External deletion of router-spend.json resets settled spend and clears stale holds
  unlinkSync(spendPath);
  const afterDelete = await l.reserve(request('after-delete'));
  assert.equal(afterDelete.ok, true);
  assert.equal(afterDelete.spentUsd, 0.1);

  // Same-day external rollback lower than last_projected reconciles cleanly while preserving active holds when L >= active
  assert.equal(await l.finalize('after-delete', '2026-01-02', 'settled', 0.2, ms), true);
  assert.equal((await l.reserve(request('live-hold'))).ok, true);
  assert.equal(json(spendPath).charged_usd, 0.3);
  put(spendPath, { v: 1, day: '2026-01-02', charged_usd: 0.22 });
  assert.deepEqual(await l.readSpend(ms), { day: '2026-01-02', settled_usd: 0.12, active_reserved_usd: 0.1, charged_usd: 0.22 });
  assert.equal(await l.finalize('live-hold', '2026-01-02', 'settled', 0.03, ms), true);
  assert.equal((await l.readSpend(ms)).charged_usd, 0.15);

  // Same-day external reset below active holds clears stale holds down to v1.charged_usd
  assert.equal((await l.reserve(request('reset-hold'))).ok, true);
  put(spendPath, { v: 1, day: '2026-01-02', charged_usd: 0 });
  assert.deepEqual(await l.readSpend(ms), { day: '2026-01-02', settled_usd: 0, active_reserved_usd: 0, charged_usd: 0 });
  const postReset = await l.reserve(request('fresh-after-reset'));
  assert.equal(postReset.ok, true);
  assert.equal(postReset.spentUsd, 0.1);

  // Symlink at router-spend.json is refused fail-closed without overwriting target
  const victim = join(h, 'victim.json');
  writeFileSync(victim, 'keep');
  unlinkSync(spendPath);
  symlinkSync(victim, spendPath);
  assert.equal((await l.reserve(request('symlink-test'))).reason, 'ledger_unavailable');
  assert.equal(readFileSync(victim, 'utf8'), 'keep');
  assert.deepEqual(await l.readSpend(ms), { day: '2026-01-02', settled_usd: 0, active_reserved_usd: 0, charged_usd: 0 });
});

test('budget ledger recovers cleanly from crashes after each file replacement without erasing settled spend', async (t) => {
  t.after(() => ledgerStageHook(null));

  // Case 1: Crash during finalize (hold release $0.40 settled + $0.10 hold -> $0.40) after each stage
  for (const crashStage of ['side-pending', 'v1']) {
    const h = root(t);
    const dir = join(h, 'skill-index');
    const spendPath = join(dir, 'router-spend.json');
    const sidePath = join(dir, 'router-reservations.json');
    mkdirSync(dir);
    put(spendPath, { v: 1, day: '2026-01-02', charged_usd: 0.4 });
    const l = createBudgetLedger(h);
    assert.equal((await l.reserve(request('hold-rel'))).ok, true);
    assert.equal(json(spendPath).charged_usd, 0.5);

    ledgerStageHook((stage) => {
      if (stage === crashStage) throw new Error('simulated crash at ' + stage);
    });
    assert.equal(await l.finalize('hold-rel', '2026-01-02', 'client_error_4xx', 0, ms), false);
    ledgerStageHook(null);

    assert.ok(json(sidePath).pending_projection);
    assert.equal(json(spendPath).charged_usd, crashStage === 'side-pending' ? 0.5 : 0.4);
    assert.deepEqual(await l.readSpend(ms), {
      day: '2026-01-02',
      settled_usd: 0.4,
      active_reserved_usd: 0,
      charged_usd: 0.4,
    });
    // Even past the original hold TTL, settled spend stays $0.40 (never drops to $0.30 or $0.32)
    assert.deepEqual(await l.readSpend(ms + 60000), {
      day: '2026-01-02',
      settled_usd: 0.4,
      active_reserved_usd: 0,
      charged_usd: 0.4,
    });
    // Next write converges both files and clears pending_projection
    const next = await l.reserve({ ...request('after-rel', ms + 60000), estimateUsd: 0.05 });
    assert.equal(next.ok, true);
    assert.equal(next.spentUsd, 0.45);
    assert.equal(json(spendPath).charged_usd, 0.45);
    assert.equal(json(sidePath).pending_projection, undefined);
    assert.equal(json(sidePath).settled_usd, 0.4);
  }

  // Case 2: Crash during reserve ($0.40 settled -> +$0.10 hold) after each stage; TTL expiry charges $0.42, never $0.32
  for (const crashStage of ['side-pending', 'v1']) {
    const h = root(t);
    const dir = join(h, 'skill-index');
    const spendPath = join(dir, 'router-spend.json');
    const sidePath = join(dir, 'router-reservations.json');
    mkdirSync(dir);
    put(spendPath, { v: 1, day: '2026-01-02', charged_usd: 0.4 });
    const l = createBudgetLedger(h);

    ledgerStageHook((stage) => {
      if (stage === crashStage) throw new Error('simulated crash at ' + stage);
    });
    assert.equal((await l.reserve(request('hold-res'))).reason, 'ledger_unavailable');
    ledgerStageHook(null);

    assert.ok(json(sidePath).pending_projection);
    assert.deepEqual(await l.readSpend(ms), {
      day: '2026-01-02',
      settled_usd: 0.4,
      active_reserved_usd: 0.1,
      charged_usd: 0.5,
    });
    // TTL expiry after interrupted reserve adds $0.02 fallback to $0.40 -> $0.42
    assert.deepEqual(await l.readSpend(ms + 30000), {
      day: '2026-01-02',
      settled_usd: 0.42,
      active_reserved_usd: 0,
      charged_usd: 0.42,
    });
    assert.equal(await l.finalize('noop', '2026-01-02', 'settled', 0, ms + 30000), false);
    assert.equal(json(spendPath).charged_usd, 0.42);
    assert.equal(json(sidePath).pending_projection, undefined);
    assert.equal(json(sidePath).settled_usd, 0.42);
  }

  // Case 3: Intervening same-day v1 write after interrupted settle fails closed without clearing pending_projection or understating spend
  {
    const h = root(t);
    const dir = join(h, 'skill-index');
    const spendPath = join(dir, 'router-spend.json');
    const sidePath = join(dir, 'router-reservations.json');
    mkdirSync(dir);
    const l = createBudgetLedger(h);
    assert.equal(
      (await l.reserve({ ...request('big-hold'), estimateUsd: 1, dispatchedTimeoutFallbackUsd: 0.2, maxUsdPerDay: 5 })).ok,
      true,
    );
    ledgerStageHook((stage) => {
      if (stage === 'side-pending') throw new Error('simulated crash');
    });
    assert.equal(await l.finalize('big-hold', '2026-01-02', 'settled', 1.5, ms), false);
    ledgerStageHook(null);
    // Older client adds $0.20 onto the stale $1.00 v1 file -> $1.20 (matches neither $1.00 nor $1.50)
    put(spendPath, { v: 1, day: '2026-01-02', charged_usd: 1.2 });
    const sideBefore = readFileSync(sidePath, 'utf8');
    assert.equal((await l.reserve({ ...request('after-ambiguous'), maxUsdPerDay: 5 })).reason, 'ledger_unavailable');
    assert.equal(readFileSync(sidePath, 'utf8'), sideBefore);
    assert.ok(json(sidePath).pending_projection);
    assert.equal((await l.readSpend(ms)).charged_usd, 1.7);
    // Next day rolls over cleanly instead of staying wedged forever
    const nextDay = await l.reserve({ ...request('next-day-ok', ms + 86400000), maxUsdPerDay: 5 });
    assert.equal(nextDay.ok, true);
    assert.equal(nextDay.day, '2026-01-03');
    assert.equal(json(sidePath).pending_projection, undefined);
  }

  // Case 4: Sidecar near 1 MiB refuses an admission that would exceed MAX_LEDGER_BYTES without bricking recovery
  {
    const h = root(t);
    const dir = join(h, 'skill-index');
    const spendPath = join(dir, 'router-spend.json');
    const sidePath = join(dir, 'router-reservations.json');
    mkdirSync(dir);
    const reservations = {};
    for (let i = 0; i < 4740; i++) {
      const id = 'hold_' + String(i).padStart(4, '0') + '_' + 'x'.repeat(110);
      reservations[id] = { est_usd: 0.000001, fallback_usd: 0, at_ms: ms, exp_ms: ms + 30000 };
    }
    const baseState = {
      v: 1,
      day: '2026-01-02',
      settled_usd: 0,
      last_projected_charged_usd: 0.00474,
      reservations,
      recent_finalized: {},
    };
    let idx = 4740;
    while (Buffer.byteLength(JSON.stringify(baseState) + '\n', 'utf8') < 1048400) {
      const id = 'hold_' + String(idx++).padStart(4, '0') + '_' + 'x'.repeat(110);
      baseState.reservations[id] = { est_usd: 0.000001, fallback_usd: 0, at_ms: ms, exp_ms: ms + 30000 };
    }
    while (Buffer.byteLength(JSON.stringify(baseState) + '\n', 'utf8') > 1048560) {
      const k = Object.keys(baseState.reservations).pop();
      delete baseState.reservations[k];
    }
    const count = Object.keys(baseState.reservations).length;
    baseState.last_projected_charged_usd = Math.round(count * 0.000001 * 1e6) / 1e6;
    const exactSide = JSON.stringify(baseState) + '\n';
    assert.ok(Buffer.byteLength(exactSide, 'utf8') <= 1048576);
    assert.ok(Buffer.byteLength(exactSide, 'utf8') > 1048350);
    writeFileSync(sidePath, exactSide);
    put(spendPath, { v: 1, day: '2026-01-02', charged_usd: baseState.last_projected_charged_usd });
    const l = createBudgetLedger(h);
    const overflow = await l.reserve({
      ...request('overflow_' + 'y'.repeat(110)),
      estimateUsd: 0.01,
      dispatchedTimeoutFallbackUsd: 0,
      maxUsdPerDay: 5,
    });
    assert.equal(overflow.ok, false);
    assert.equal(overflow.reason, 'ledger_unavailable');
    assert.equal(readFileSync(sidePath, 'utf8'), exactSide);
    // Once holds expire, the next reserve succeeds cleanly because the last readable sidecar stayed intact
    const recovered = await l.reserve({
      ...request('after-expiry', ms + 30000),
      estimateUsd: 0.01,
      dispatchedTimeoutFallbackUsd: 0,
      maxUsdPerDay: 5,
    });
    assert.equal(recovered.ok, true);
  }
});

test('picker uses PICKER_RENDER_RESERVE_MS (20ms) and honors PickerHttpError instanceof across exports', async (t) => {
  const h = root(t);
  t.after(() => transport(null));
  const host = runtime(h);
  mkdirSync(h, { recursive: true });
  put(host.paths.configFile, { skills: { resolver: { router: true, router_model: 'google:gemini-3.5-flash-lite' } } });
  await buildSkillIndex({ catalog: 'books', fromJson: JSON.stringify(skills), fromJsonStdin: true }, { runtime: host });
  let calls = 0;
  transport(async () => {
    calls += 1;
    return { text: '{"needed":true,"skills":["catalog"]}', refused: false, usage: { input: 20, cacheRead: 0, cacheWrite: 0, output: 10 } };
  });
  const withFakeNow = async (initialMs, fn) => {
    const own = Object.getOwnPropertyDescriptor(performance, 'now');
    let current = initialMs;
    Object.defineProperty(performance, 'now', { value: () => current, configurable: true, writable: true });
    try {
      return await fn((ms) => { current = ms; });
    } finally {
      if (own) Object.defineProperty(performance, 'now', own);
      else delete performance.now;
    }
  };
  const memLedger = {
    readSpend: async () => ({ day: '2026-01-02', settled_usd: 0, active_reserved_usd: 0, charged_usd: 0 }),
    reserve: async () => ({ ok: true, day: '2026-01-02', spentUsd: 0.001 }),
    finalize: async () => true,
  };
  await resolveSkills(
    { message: 'sort my books', harness: 'claude-code' },
    { runtime: host, catalogs: ['books'], router: true, adapters: { budgetLedger: memLedger }, env: {} },
  );
  calls = 0;
  await withFakeNow(1000, async () => {
    const atReserve = await resolveSkills(
      { message: 'sort my books', harness: 'claude-code' },
      { runtime: host, catalogs: ['books'], router: true, deadlineMs: 20, adapters: { budgetLedger: memLedger }, env: {} },
    );
    assert.equal(calls, 0);
    assert.equal(atReserve.output.router.answered_by, 'words');
    assert.deepEqual(atReserve.output.router.fallback, { code: 'timeout' });
    const tight = await resolveSkills(
      { message: 'sort my books', harness: 'claude-code' },
      { runtime: host, catalogs: ['books'], router: true, deadlineMs: 120, adapters: { budgetLedger: memLedger }, env: {} },
    );
    assert.equal(calls, 1);
    assert.equal(tight.output.router.answered_by, 'picker');
    assert.equal(tight.output.suggestions[0].id, 'catalog');
  });

  transport(async () => {
    throw new RouterPickerHttpError(403);
  });
  assert.ok(new RouterPickerHttpError(403) instanceof PickerHttpError);
  const h2 = root(t);
  const host2 = runtime(h2);
  put(host2.paths.configFile, { skills: { resolver: { router: true, router_model: 'google:gemini-3.5-flash-lite' } } });
  await buildSkillIndex({ catalog: 'books', fromJson: JSON.stringify(skills), fromJsonStdin: true }, { runtime: host2 });
  const denied = await resolveSkills(
    { message: 'sort my books', harness: 'claude-code' },
    { runtime: host2, catalogs: ['books'], router: true, env: {} },
  );
  assert.equal(denied.output.router.fallback.code, 'provider_error');
  assert.equal(denied.output.router.est_usd, 0);
  assert.equal((await readRouterSpend(h2)).charged_usd, 0);

  // Deadline-limited turn with timed-out picker and delayed finalizer still returns word-ranked fallback
  const h3 = root(t);
  const host3 = runtime(h3);
  put(host3.paths.configFile, { skills: { resolver: { router: true, router_model: 'google:gemini-3.5-flash-lite', router_timeout_ms: 1500 } } });
  await buildSkillIndex({ catalog: 'books', fromJson: JSON.stringify(skills), fromJsonStdin: true }, { runtime: host3 });
  let finalizeStarted = false;
  let finalizeFinished = false;
  let releaseFinalize;
  const finalizeGate = new Promise((resolve) => {
    releaseFinalize = resolve;
  });
  let resolveFinalizeDone;
  const finalizeDone = new Promise((resolve) => {
    resolveFinalizeDone = resolve;
  });
  const fallbackTurn = await withFakeNow(1000, async (setNow) => {
    transport(() => {
      setNow(1100);
      return new Promise(() => {});
    });
    const delayedFinalizer = {
      readSpend: async () => ({ day: '2026-01-02', settled_usd: 0, active_reserved_usd: 0, charged_usd: 0 }),
      reserve: async () => ({ ok: true, day: '2026-01-02', spentUsd: 0.001 }),
      async finalize() {
        finalizeStarted = true;
        await finalizeGate;
        finalizeFinished = true;
        resolveFinalizeDone(true);
        return true;
      },
    };
    return await resolveSkills(
      { message: 'catalog books', harness: 'claude-code' },
      { runtime: host3, catalogs: ['books'], router: true, deadlineMs: 120, adapters: { budgetLedger: delayedFinalizer }, env: {} },
    );
  });
  assert.equal(fallbackTurn.output.error, undefined);
  assert.equal(fallbackTurn.output.router.answered_by, 'words');
  assert.deepEqual(fallbackTurn.output.router.fallback, { code: 'timeout' });
  assert.equal(fallbackTurn.output.suggestions[0].id, 'catalog');
  assert.equal(finalizeStarted, true);
  assert.equal(finalizeFinished, false);
  releaseFinalize();
  assert.equal(await finalizeDone, true);
  assert.equal(finalizeFinished, true);

  // Standalone Node CLI with top-level await does not exit 13 when finalizeDeadlineMs timer is the sole event-loop handle
  const h4 = root(t);
  const cliOut = execFileSync(
    'node',
    [
      '--input-type=module',
      '-e',
      [
        "import { pickSkills } from '@gskills/core/resolver/router';",
        "import { __setPickerTransportForTests } from '@gskills/core/testing';",
        '__setPickerTransportForTests(async () => ({ text: JSON.stringify({ needed: true, skills: ["books"] }), refused: false, usage: { input: 20, cacheRead: 0, cacheWrite: 0, output: 10 } }));',
        "const pendingLedger = { readSpend: async () => ({ day: '2026-01-02', settled_usd: 0, active_reserved_usd: 0, charged_usd: 0 }), reserve: async () => ({ ok: true, day: '2026-01-02', spentUsd: 0.001 }), finalize: () => new Promise(() => {}) };",
        "const out = await pickSkills(process.argv[1], 'sort books', [{ id: 'books', description: 'sort books' }], { model: 'google:gemini-3.5-flash-lite', promptVersion: null, maxUsdPerDay: 0.5 }, 20, {}, () => Date.UTC(2026, 0, 2), { configFile: process.argv[1] + '/none', budgetLedger: pendingLedger, finalizeDeadlineMs: performance.now() + 60 });",
        "console.log(JSON.stringify(out));",
      ].join('\n'),
      h4,
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  const parsedCli = JSON.parse(cliOut.trim());
  assert.equal(parsedCli.ok, true);
  assert.deepEqual(parsedCli.ids, ['books']);
});

test('non-bundled GBrain version skew, CLI prefix in skill_index_missing, and legacy bundled staleness', async (t) => {
  const h = root(t);
  const gbrainHost = { ...runtime(h), hostId: 'gbrain', hostVersion: '0.60.803.0', rebuildCommandPrefix: ['gbrain'] };
  const gskillsHost = { ...runtime(h), hostId: 'gskills', hostVersion: '1.0.0', rebuildCommandPrefix: ['gskills'] };

  // skill_index_missing uses host CLI prefix
  const missGbrain = await resolveSkills({ message: 'catalog' }, { runtime: gbrainHost, failOpen: true, catalogs: ['nope'] });
  assert.equal(missGbrain.output.error.code, 'skill_index_missing');
  assert.match(missGbrain.output.error.fix.suggestion, /gbrain skills index build/);
  const missGskills = await resolveSkills({ message: 'catalog' }, { runtime: gskillsHost, failOpen: true, catalogs: ['nope'] });
  assert.match(missGskills.output.error.fix.suggestion, /gskills skills index build/);

  // Non-bundled GBrain catalog reports gbrain_version_changed on same-host GBrain version skew
  const skillsDir = join(h, 'dir-skills');
  mkdirSync(join(skillsDir, 'catalog'), { recursive: true });
  writeFileSync(join(skillsDir, 'catalog/SKILL.md'), '---\nname: catalog\ndescription: Catalog books\n---\nBody\n');
  await buildSkillIndex({ catalog: 'd', dirs: [skillsDir] }, { runtime: gbrainHost });
  await buildSkillIndex({ catalog: 'j', fromJson: JSON.stringify(skills), fromJsonStdin: true }, { runtime: gbrainHost });
  for (const cat of ['d', 'j']) {
    const rp = join(h, 'skill-index', cat, 'receipt.json');
    put(rp, { ...json(rp), gbrain_version: '0.0.1' });
  }
  assert.equal((await resolveSkills({ message: 'catalog' }, { runtime: gbrainHost, catalogs: ['j'], offline: true })).output.meta.index_stale, true);
  assert.equal(existsSync(join(h, 'skill-index/j/stale.stamp')), false);
  assert.equal((await catalogStatus('j', { runtime: gbrainHost })).stale_reason, 'gbrain_version_changed');
  assert.equal((await resolveSkills({ message: 'catalog' }, { runtime: gbrainHost, catalogs: ['d'] })).output.meta.index_stale, true);
  assert.deepEqual(json(join(h, 'skill-index/d/stale.stamp')), { reason: 'gbrain_version_changed' });
  assert.equal((await catalogStatus('d', { runtime: gbrainHost })).stale_reason, 'gbrain_version_changed');

  // Dual-host cross-reads stay free of version thrashing
  assert.equal((await resolveSkills({ message: 'catalog' }, { runtime: gskillsHost, catalogs: ['j'], offline: true })).output.meta.index_stale, false);
  assert.equal((await catalogStatus('j', { runtime: gskillsHost })).fresh, true);
  await buildSkillIndex({ catalog: 'gs', fromJson: JSON.stringify(skills), fromJsonStdin: true }, { runtime: gskillsHost });
  assert.equal((await resolveSkills({ message: 'catalog' }, { runtime: gbrainHost, catalogs: ['gs'], offline: true })).output.meta.index_stale, false);
  assert.equal((await catalogStatus('gs', { runtime: gbrainHost })).fresh, true);

  // Legacy bundled receipt lacking bundled_content_hash reports gbrain_version_changed on version skew
  const adapters = { bundledSource: async () => ({ ...readJsonSource(JSON.stringify(skills)), kind: 'bundled' }) };
  const br = await buildSkillIndex({ catalog: 'gb', bundled: true }, { runtime: gbrainHost, adapters });
  const bp = join(h, 'skill-index/gb/receipt.json');
  delete br.bundled_content_hash;
  put(bp, { ...br, gbrain_version: '0.0.1' });
  assert.equal((await catalogStatus('gb', { runtime: gbrainHost, adapters })).stale_reason, 'gbrain_version_changed');

  // Malformed or partial receipts never throw TypeError in hostVersionStale, bundledStaleness, or resolveSkills
  for (const partial of [null, undefined, {}, { catalog: null }, { catalog: {} }, { catalog: { source: null } }, { catalog: { source: {} } }]) {
    assert.equal(hostVersionStale(partial, gbrainHost), true);
    assert.equal(hostVersionStale(partial, gskillsHost), false);
    assert.equal(bundledStaleness(h, 'gb', partial, '0.60.803.0', 'deadbeef'), null);
  }
  const jp = join(h, 'skill-index/j/receipt.json');
  const original = json(jp);
  for (const mutate of [
    (r) => { delete r.catalog.source; },
    (r) => { delete r.build; },
    (r) => { delete r.catalog.skipped; },
    (r) => { r.build.generation = 'bad'; },
  ]) {
    const damaged = structuredClone(original);
    mutate(damaged);
    put(jp, damaged);
    assert.equal(isValidReceiptShape(damaged), false);
    assert.equal(readReceipt(h, 'j'), null);
    const status = await catalogStatus('j', { runtime: gbrainHost });
    assert.equal(status.present, false);
    assert.equal(status.stale_reason, 'receipt_missing');
    const brokenRes = await resolveSkills({ message: 'catalog' }, { runtime: gbrainHost, failOpen: true, catalogs: ['j'], offline: true });
    assert.equal(brokenRes.output.error.code, 'skill_index_incompatible');
  }
  const repaired = await buildSkillIndex({ catalog: 'j', fromJson: JSON.stringify(skills), fromJsonStdin: true }, { runtime: gbrainHost });
  assert.equal(repaired.build.generation, 1);

  // Hook-lane scheduler uses the shared receipt-shape predicate: a receipt missing catalog.source schedules ONLY that catalog, not healthy siblings
  const laneHome = root(t);
  const laneHost = { ...runtime(laneHome), hostId: 'gbrain', hostVersion: '0.60.803.0', rebuildCommandPrefix: ['gbrain'] };
  const userCat = userCatalogName('claude-code');
  writeFileSync(laneHost.paths.configFile, JSON.stringify({ skills: { resolver: { enabled: true, auto_rebuild: true, harnesses: ['claude-code'] } } }));
  await buildSkillIndex({ catalog: userCat, dirs: [skillsDir] }, { runtime: laneHost });
  await buildSkillIndex({ catalog: CLAUDE_PLUGINS_CATALOG, dirs: [skillsDir] }, { runtime: laneHost });
  const userRp = join(laneHome, 'skill-index', userCat, 'receipt.json');
  const damagedUser = json(userRp);
  delete damagedUser.catalog.source;
  put(userRp, damagedUser);
  const spawned = [];
  await runSkillResolverLane('session-start', 'claude-code', {
    stdin: Readable.from([JSON.stringify({ session_id: 's1', cwd: laneHome, source: 'startup' })]),
    write: async () => {},
    env: { HOME: laneHome, GBRAIN_TEST_SKILL_LANE_START_MS: '5000' },
    deadlineMs: 5_000,
    runtime: laneHost,
    adapters: { spawn: { spawnDetached: (argv) => spawned.push(argv) } },
  });
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].includes(userCat));
  assert.ok(!spawned[0].includes(CLAUDE_PLUGINS_CATALOG));
});

test('missing files allow first writes; suggestions do not create or rewrite the activation file', async (t) => {
  const h = root(t),
    p = join(h, 'skill-activated.json');
  assert.equal(history.readSync(h), null);
  assert.equal(await history.read(h), null);
  assert.equal(await noteSurfaced(h, ['books'], 'codex', new Date(ms)), true);
  assert.throws(() => statSync(p), { code: 'ENOENT' });
  assert.deepEqual(history.readSync(h), await history.read(h));
  assert.equal(await noteActivated(h, 'books', 'claude-code', new Date(ms)), true);
  const before = statSync(p, { bigint: true });
  const bytes = readFileSync(p);
  assert.equal(await noteSurfaced(h, ['maps'], 'codex', new Date(ms + 86400000)), true);
  assert.deepEqual(readFileSync(p), bytes);
  assert.equal(statSync(p, { bigint: true }).ino, before.ino);
  assert.deepEqual(history.readSync(h), await history.read(h));
});
test('a disabled project assignment does not mask the shell root used by an active user hook', async (t) => {
  const h = root(t),
    shellBrain = join(h, 'shell-brain'),
    disabled = join(h, 'off'),
    own = join(h, 'standalone');
  const host = runtime(own);
  for (const [p, enabled] of [
    [join(shellBrain, '.gbrain'), true],
    [join(disabled, '.gbrain'), false],
  ]) {
    mkdirSync(p, { recursive: true });
    put(join(p, 'config.json'), { skills: { resolver: { enabled, harnesses: ['claude-code'] } } });
  }
  mkdirSync(own);
  put(host.paths.configFile, { skills: { resolver: { enabled: true, harnesses: ['claude-code'] } } });
  mkdirSync(join(h, '.claude'));
  const cmd = 'GBRAIN_HOOK_LANE=skill-resolver gbrain hook user-prompt';
  const wire = (p, commands) =>
    put(p, { hooks: { UserPromptSubmit: [{ hooks: commands.map((command) => ({ type: 'command', command })) }] } });
  wire(host.paths.claudeUserSettings, [
    cmd,
    'GSKILLS_HOME=' + own + ' GSKILLS_HOOK_LANE=skill-resolver gskills hook user-prompt',
  ]);
  const vote = () =>
    scanRouterCarriers(
      'claude-code',
      'user-prompt',
      h,
      host,
      {},
      { HOME: h, GBRAIN_HOME: shellBrain, GSKILLS_HOME: own },
    );
  const before = await vote();
  assert.equal(before.legacy, true);
  assert.equal(before.shouldYield, true);
  assert.equal(before.owner, join(shellBrain, '.gbrain'));
  wire(join(h, '.claude', 'settings.local.json'), ['GBRAIN_HOME=' + disabled + ' ' + cmd]);
  assert.deepEqual(await vote(), before);
});

test('a GBrain invocation preserves a standalone sibling’s shell root and ignores assignments after the executable', async (t) => {
  const h = root(t),
    sibling = join(h, 'active'),
    disabled = join(h, 'inactive'),
    home = join(h, '.gbrain');
  for (const [p, enabled] of [
    [sibling, true],
    [disabled, false],
    [home, true],
  ]) {
    mkdirSync(p);
    put(join(p, 'config.json'), { skills: { resolver: { enabled, harnesses: ['codex'] } } });
  }
  const host = { ...runtime(home), hostId: 'gbrain' };
  host.paths.configFile = join(home, 'config.json');
  const on = 'GSKILLS_HOOK_LANE=skill-resolver gskills hook user-prompt',
    own = 'GSKILLS_CORE_ROUTER=1 GBRAIN_HOME=' + h + ' GBRAIN_HOOK_LANE=skill-resolver gbrain hook user-prompt';
  const env = { HOME: h, GBRAIN_HOME: h, GSKILLS_STATE_ROOT: sibling };
  const run = (commands) =>
    scanRouterCarriers(
      'codex',
      'user-prompt',
      h,
      host,
      { effectiveCodexHooks: async () => commands.map((command) => ({ command })) },
      env,
    );
  const before = await run([on, own]);
  assert.equal(before.shouldYield, true);
  assert.equal(before.owner, sibling);
  assert.deepEqual(await run(['GSKILLS_STATE_ROOT=' + disabled + ' ' + on, on, own]), before);
  assert.deepEqual(await run([on, own + ' GSKILLS_STATE_ROOT=' + sibling]), before);
});

test('budget ledger retries contended locks across a bounded window and fails closed on sustained lock', async (t) => {
  const h = root(t),
    dir = join(h, 'skill-index'),
    lockPath = join(dir, 'router-spend.json.lock');
  mkdirSync(dir);
  const l = createBudgetLedger(h);

  put(lockPath, { token: 'holder', expires_ms: Date.now() + 10000 });
  const releaser = setTimeout(() => {
    try {
      unlinkSync(lockPath);
    } catch {}
  }, 120);
  try {
    const admitted = await l.reserve(request('after-contention'));
    assert.equal(admitted.ok, true);
    assert.equal(admitted.spentUsd, 0.1);
  } finally {
    clearTimeout(releaser);
  }

  put(lockPath, { token: 'stuck', expires_ms: Date.now() + 60000 });
  try {
    const blocked = await l.reserve(request('permanently-locked'));
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'ledger_unavailable');

    const abort = new AbortController();
    const abortTimer = setTimeout(() => abort.abort(), 15);
    try {
      const aborted = await l.reserve(request('fast-abort'), abort.signal);
      assert.equal(aborted.ok, false);
      assert.equal(aborted.reason, 'aborted');
    } finally {
      clearTimeout(abortTimer);
    }

    const shortTtl = await l.reserve({ ...request('expired-during-wait'), ttlMs: 80 });
    assert.equal(shortTtl.ok, false);
    assert.equal(shortTtl.reason, 'ledger_unavailable');
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {}
  }
  const postShortTtl = await l.readSpend(ms);
  assert.equal(postShortTtl.active_reserved_usd, 0.1);
  assert.equal(postShortTtl.settled_usd, 0);

  const hPick = root(t);
  t.after(() => transport(null));
  transport(async () => ({
    text: '{"needed":true,"skills":["books"]}',
    usage: { input: 20, cacheRead: 0, cacheWrite: 0, output: 10 },
  }));
  let finalizeStarted = false;
  let finalizeFinished = false;
  let releaseFinalize;
  const finalizeGate = new Promise((resolve) => {
    releaseFinalize = resolve;
  });
  let resolveFinalizeDone;
  const finalizeDone = new Promise((resolve) => {
    resolveFinalizeDone = resolve;
  });
  const slowFinalizer = {
    readSpend: async () => ({ day: '2026-01-02', settled_usd: 0, active_reserved_usd: 0, charged_usd: 0 }),
    reserve: async () => ({ ok: true, day: '2026-01-02', spentUsd: 0.001 }),
    async finalize() {
      finalizeStarted = true;
      await finalizeGate;
      finalizeFinished = true;
      resolveFinalizeDone(true);
      return true;
    },
  };
  const pickOut = await pickSkills(
    hPick,
    'sort books',
    [{ id: 'books', description: 'sort books' }],
    { model: 'google:gemini-3.5-flash-lite', promptVersion: null, maxUsdPerDay: 0.5 },
    80,
    {},
    () => ms,
    { configFile: join(hPick, 'none'), budgetLedger: slowFinalizer },
  );
  assert.equal(pickOut.ok, true);
  assert.deepEqual(pickOut.ids, ['books']);
  assert.equal(finalizeStarted, true);
  assert.equal(finalizeFinished, false);
  releaseFinalize();
  assert.equal(await finalizeDone, true);
  assert.equal(finalizeFinished, true);

  let timeoutFinalizeStarted = false;
  let timeoutFinalizeFinished = false;
  let releaseTimeoutFinalize;
  const timeoutFinalizeGate = new Promise((resolve) => {
    releaseTimeoutFinalize = resolve;
  });
  let resolveTimeoutFinalizeDone;
  const timeoutFinalizeDone = new Promise((resolve) => {
    resolveTimeoutFinalizeDone = resolve;
  });
  transport(() => new Promise(() => {}));
  const timedOutPick = await pickSkills(
    hPick,
    'sort books',
    [{ id: 'books', description: 'sort books' }],
    { model: 'google:gemini-3.5-flash-lite', promptVersion: null, maxUsdPerDay: 0.5 },
    25,
    {},
    () => ms,
    {
      configFile: join(hPick, 'none'),
      budgetLedger: {
        readSpend: async () => ({ day: '2026-01-02', settled_usd: 0, active_reserved_usd: 0, charged_usd: 0 }),
        reserve: async () => ({ ok: true, day: '2026-01-02', spentUsd: 0.001 }),
        async finalize() {
          timeoutFinalizeStarted = true;
          await timeoutFinalizeGate;
          timeoutFinalizeFinished = true;
          resolveTimeoutFinalizeDone(true);
          return true;
        },
      },
    },
  );
  assert.equal(timedOutPick.ok, false);
  assert.equal(timedOutPick.code, 'timeout');
  assert.equal(timeoutFinalizeStarted, true);
  assert.equal(timeoutFinalizeFinished, false);
  releaseTimeoutFinalize();
  assert.equal(await timeoutFinalizeDone, true);
  assert.equal(timeoutFinalizeFinished, true);
});

test('dormancy recovers valid entries alongside malformed legacy entries while failing closed on all-invalid maps', async (t) => {
  const h = root(t),
    surfaced = join(h, 'skill-surfaced.json'),
    activated = join(h, 'skill-activated.json');
  const day5 = new Date('2026-01-05T12:00:00Z');

  put(surfaced, {
    skill_surfaced: 1,
    since: '2026-01-01',
    harnesses: {
      'claude-code': { since: '2026-01-01', last: '2026-01-05' },
      'bad\u0001harness': { since: '2026-01-01', last: '2026-01-05' },
      'broken-harness': { since: '2026-01-01' },
      'bad-date-harness': { since: '2026-04-31', last: '2026-01-05' },
    },
    skills: {
      'gsk:books': { last: '2026-01-05', days: 4 },
      books: { last: '2026-01-06' },
      maps: { last: '2026-01-03', days: 2 },
      'bad\u0007name': { last: '2026-01-05', days: 1 },
      'zero-days': { last: '2026-01-05', days: 0 },
      'bad-date': { last: '2026-99-99', days: 2 },
      'leap-invalid': { last: '2026-02-29', days: 1 },
      'non-object': null,
    },
  });
  const rawBefore = readFileSync(surfaced, 'utf8');
  const syncRec = history.readSync(h);
  assert.deepEqual(await history.read(h), syncRec);
  assert.deepEqual(Object.keys(syncRec.harnesses), ['claude-code']);
  assert.deepEqual(Object.keys(syncRec.skills).sort(), ['books', 'maps']);
  assert.deepEqual(syncRec.skills.books, {
    surfaced_last: '2026-01-05',
    surfaced_days: 4,
    activated_last: null,
    activated_days: 0,
  });
  assert.deepEqual(readSurfaced(h).skills, {
    books: { last: '2026-01-05', days: 4 },
    maps: { last: '2026-01-03', days: 2 },
  });
  assert.equal(readFileSync(surfaced, 'utf8'), rawBefore);

  assert.equal(await noteSurfaced(h, ['books'], 'claude-code', day5), true);
  assert.equal(existsSync(activated), false);
  const healed = json(surfaced);
  assert.equal(healed.skill_surfaced, 1);
  assert.deepEqual(Object.keys(healed.harnesses), ['claude-code']);
  assert.deepEqual(healed.skills, {
    books: { last: '2026-01-05', days: 4 },
    maps: { last: '2026-01-03', days: 2 },
  });

  put(activated, {
    skill_activated: 1,
    since: '2026-01-02',
    harnesses: {
      'claude-code': { since: '2026-01-02', last: '2026-01-05', observable: true },
      'bad-obs': { since: '2026-01-02', last: '2026-01-05', observable: 'yes' },
    },
    skills: {
      books: { last: '2026-01-05', days: 2 },
      'corrupt-act': { last: '2026-02-30', days: 1 },
    },
  });
  const activatedCorruptBefore = readFileSync(activated, 'utf8');
  const surfacedStatBefore = statSync(surfaced, { bigint: true });
  const surfacedBytesBefore = readFileSync(surfaced, 'utf8');
  assert.equal(await noteSurfaced(h, ['books'], 'claude-code', day5), false);
  assert.equal(readFileSync(activated, 'utf8'), activatedCorruptBefore);
  assert.equal(await noteActivated(h, 'books', 'claude-code', day5), true);
  assert.equal(statSync(surfaced, { bigint: true }).ino, surfacedStatBefore.ino);
  assert.equal(readFileSync(surfaced, 'utf8'), surfacedBytesBefore);
  assert.deepEqual(json(activated).skills, { books: { last: '2026-01-05', days: 2 } });
  assert.deepEqual(Object.keys(json(activated).harnesses), ['claude-code']);

  const h2 = root(t),
    s2 = join(h2, 'skill-surfaced.json'),
    a2 = join(h2, 'skill-activated.json');
  put(s2, {
    skill_surfaced: 2,
    since: '2026-01-01',
    harnesses: {
      'claude-code': { since: '2026-01-01', last: '2026-01-05', activation_observable: true },
      'bad-v2-h': { since: '2026-01-01', last: '2026-01-05' },
    },
    skills: {
      books: { surfaced_last: '2026-01-05', surfaced_days: 3, activated_last: null, activated_days: 0 },
      'half-bad': { surfaced_last: '2026-01-05', surfaced_days: 2, activated_last: '2026-99-99', activated_days: 1 },
      'empty-v2': { surfaced_last: null, surfaced_days: 0, activated_last: null, activated_days: 0 },
    },
  });
  const v2Recovered = history.readSync(h2);
  assert.deepEqual(Object.keys(v2Recovered.skills).sort(), ['books', 'half-bad']);
  assert.deepEqual(v2Recovered.skills['half-bad'], {
    surfaced_last: '2026-01-05',
    surfaced_days: 2,
    activated_last: null,
    activated_days: 0,
  });
  assert.equal(await noteActivated(h2, 'books', 'claude-code', day5), true);
  assert.equal(json(s2).skill_surfaced, 1);
  assert.deepEqual(json(s2).skills, {
    books: { last: '2026-01-05', days: 3 },
    'half-bad': { last: '2026-01-05', days: 2 },
  });
  assert.deepEqual(json(a2).skills, { books: { last: '2026-01-05', days: 1 } });

  const hEmptyV2 = root(t),
    sEmptyV2 = join(hEmptyV2, 'skill-surfaced.json'),
    aEmptyV2 = join(hEmptyV2, 'skill-activated.json');
  put(sEmptyV2, {
    skill_surfaced: 2,
    since: '2026-01-01',
    harnesses: { 'claude-code': { since: '2026-01-01', last: '2026-01-05', activation_observable: true } },
    skills: { 'empty-v2': { surfaced_last: null, surfaced_days: 0, activated_last: null, activated_days: 0 } },
  });
  put(aEmptyV2, {
    skill_activated: 1,
    since: '2026-01-02',
    harnesses: { 'claude-code': { since: '2026-01-02', last: '2026-01-05', observable: true } },
    skills: { books: { last: '2026-01-05', days: 2 } },
  });
  assert.equal(history.readSync(hEmptyV2).skills.books.activated_days, 2);
  assert.deepEqual(await history.read(hEmptyV2), history.readSync(hEmptyV2));
  assert.equal(await noteActivated(hEmptyV2, 'maps', 'claude-code', day5), true);
  assert.equal(json(aEmptyV2).skills.books.days, 2);
  assert.equal(json(aEmptyV2).skills.maps.days, 1);

  const h3 = root(t),
    s3 = join(h3, 'skill-surfaced.json');
  const failClosedCases = [
    {
      skill_surfaced: 1,
      since: '2026-99-99',
      harnesses: {},
      skills: { books: { last: '2026-01-05', days: 1 } },
    },
    {
      skill_surfaced: 1,
      since: '2026-01-01',
      harnesses: { broken: { since: '2026-01-01' } },
      skills: { books: { last: '2026-01-05', days: 1 } },
    },
    {
      skill_surfaced: 1,
      since: '2026-01-01',
      harnesses: { 'claude-code': { since: '2026-01-01', last: '2026-01-05' } },
      skills: { 'bad\u0007only': { last: '2026-01-05', days: 1 } },
    },
  ];
  for (const doc of failClosedCases) {
    put(s3, doc);
    const before = readFileSync(s3, 'utf8');
    assert.equal(history.readSync(h3), null);
    assert.equal(await history.read(h3), null);
    assert.equal(readSurfaced(h3), null);
    assert.equal(await noteSurfaced(h3, ['maps'], 'claude-code', day5), false);
    assert.equal(await noteActivated(h3, 'maps', 'claude-code', day5), false);
    assert.equal(readFileSync(s3, 'utf8'), before);
  }
});
