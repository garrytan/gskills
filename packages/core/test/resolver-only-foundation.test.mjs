import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { noteActivated, observable } from '@gskills/core/dormancy';
import { decodeLaneOutput, runSkillResolverLane } from '@gskills/core/hook-lane';
import {
  editClaudeHooks,
  editGeminiHooks,
  editMuseHooks,
  geminiHooksWired,
  hooksWired,
  inspectGeminiHooks,
  inspectMuseHooks,
  museHooksWired,
  recordPathSkillActivation,
  resolveClaudeSkillActivation,
  resolvePathToCatalogSkillId,
} from '@gskills/core/hooks';
import { createInprocResolverWorker, RETIRE_GRACE_MS, STUCK_AFTER } from '@gskills/core/inproc-worker';
import {
  buildSkillIndex,
  CLAUDE_PATH_LOAD_LINE,
  effectivePathRouted,
  HARNESSES,
  LOAD_LINES,
  loadLine,
  OPENCLAW_GSKILLS_READ_LINE,
  OPENCLAW_PATH_GSKILLS_READ_LINE,
  resolveSkills,
} from '@gskills/core/resolver';
import { catalogSkillPaths, renderPinnedBlock, sessionStartPinnedBlock } from '@gskills/core/resolver/pinned-block';
import { runtime } from './runtime.mjs';

function makeFakeBun(dir) {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const p = join(binDir, 'bun');
  writeFileSync(p, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return p;
}

function makeSkillFixture(root, id, { description = 'Synthetic helper skill.', body = 'Follow this procedure.', composes = null } = {}) {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  const lines = [
    '---',
    'name: ' + id,
    'description: ' + description,
    ...(composes ? ['composes:', ...composes.map((c) => '  - ' + c)] : []),
    '---',
    '',
    '# ' + id,
    body,
    '',
  ];
  const file = join(dir, 'SKILL.md');
  writeFileSync(file, lines.join('\n'));
  return file;
}

test('T1 + Guardrail #5: Claude PostToolUse matcher migration splits foreign hooks, avoids duplicates, and cleans both matchers', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'core-t1-claude-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bun = makeFakeBun(dir);
  const settings = join(dir, 'settings.json');
  const target = { home: join(dir, '.gskills'), app: join(dir, '.gskills', 'app'), bun };
  const otherTarget = { home: join(dir, '.other-gskills'), app: join(dir, '.other-gskills', 'app'), bun };

  // Seed settings with a foreign hook AND another gskills home sharing the 'Skill' group
  editClaudeHooks(settings, target, false, { pathRouted: false });
  const doc1 = JSON.parse(readFileSync(settings, 'utf8'));
  const postGroup = doc1.hooks.PostToolUse.find((g) => g.matcher === 'Skill');
  assert.ok(postGroup);
  postGroup.hooks.unshift({ type: 'command', command: 'echo foreign-before', timeout: 5 });
  postGroup.hooks.push({ type: 'command', command: 'echo foreign-after', timeout: 5 });
  writeFileSync(settings, JSON.stringify(doc1, null, 2) + '\n');
  editClaudeHooks(settings, otherTarget, false, { pathRouted: false });

  // Migrate target to resolver-only ('Read|Skill'): foreign hooks + other home MUST stay on 'Skill'!
  editClaudeHooks(settings, target, false, { pathRouted: true });
  const doc2 = JSON.parse(readFileSync(settings, 'utf8'));
  const skillGroups = doc2.hooks.PostToolUse.filter((g) => g.matcher === 'Skill');
  const readSkillGroups = doc2.hooks.PostToolUse.filter((g) => g.matcher === 'Read|Skill');
  assert.equal(readSkillGroups.length, 1);
  assert.equal(readSkillGroups[0].hooks.length, 1);
  assert.ok(readSkillGroups[0].hooks[0].command.includes(target.app));
  const skillCmds = skillGroups.flatMap((g) => g.hooks.map((h) => h.command));
  assert.ok(skillCmds.includes('echo foreign-before'));
  assert.ok(skillCmds.includes('echo foreign-after'));
  assert.ok(skillCmds.some((c) => c.includes(otherTarget.app)));
  assert.ok(!skillCmds.some((c) => c.includes(target.app)));

  // hooksWired matches both by default, and enforces exact target when pathRouted is passed
  assert.equal(hooksWired(settings, 'claude-code', target), true);
  assert.equal(hooksWired(settings, 'claude-code', target, { pathRouted: true }), true);
  assert.equal(hooksWired(settings, 'claude-code', target, { pathRouted: false }), false);

  // Switch back to plugin mode ('Skill'): 0 duplicates, 0 empty Read|Skill groups
  editClaudeHooks(settings, target, false, { pathRouted: false });
  const doc3 = JSON.parse(readFileSync(settings, 'utf8'));
  assert.equal(doc3.hooks.PostToolUse.filter((g) => g.matcher === 'Read|Skill').length, 0);
  const ownedCount = doc3.hooks.PostToolUse.flatMap((g) => g.hooks).filter((h) => h.command.includes(target.app)).length;
  assert.equal(ownedCount, 1);
  assert.equal(hooksWired(settings, 'claude-code', target, { pathRouted: false }), true);

  // Switch to Read|Skill again then remove: removes target across Read|Skill while preserving foreign hooks & other home
  editClaudeHooks(settings, target, false, { pathRouted: true });
  editClaudeHooks(settings, target, true);
  const doc4 = JSON.parse(readFileSync(settings, 'utf8'));
  assert.equal(hooksWired(settings, 'claude-code', target), false);
  assert.equal(hooksWired(settings, 'claude-code', otherTarget), true);
  const remainingCmds = doc4.hooks.PostToolUse.flatMap((g) => g.hooks.map((h) => h.command));
  assert.ok(remainingCmds.includes('echo foreign-before'));
  assert.ok(remainingCmds.includes('echo foreign-after'));
  assert.ok(!remainingCmds.some((c) => c.includes(target.app)));
});

test('T1 (Gemini & Muse): ownership-safe Gemini ms hooks with GEMINI_HOOKS_DISABLED warning and Muse closed-schema v1 enforcement', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'core-t1-gm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bun = makeFakeBun(dir);
  const target = { home: join(dir, '.gskills'), app: join(dir, '.gskills', 'app'), bun };
  const other = { home: join(dir, '.other'), app: join(dir, '.other', 'app'), bun };

  // Gemini with hooksConfig.enabled: false preserves hooksConfig and emits warning
  const gemSettings = join(dir, 'gemini-settings.json');
  writeFileSync(gemSettings, JSON.stringify({ hooksConfig: { enabled: false }, theme: 'dark' }, null, 2));
  const gemRes = editGeminiHooks(gemSettings, target, false);
  assert.equal(gemRes.changed, true);
  assert.equal(gemRes.hooksDisabled, true);
  assert.equal(gemRes.warning?.code, 'GEMINI_HOOKS_DISABLED');
  const gemDoc = JSON.parse(readFileSync(gemSettings, 'utf8'));
  assert.deepEqual(gemDoc.hooksConfig, { enabled: false });
  assert.equal(gemDoc.theme, 'dark');
  assert.equal(gemDoc.hooks.BeforeAgent[0].hooks[0].timeout, 10000);
  assert.equal(gemDoc.hooks.SessionStart[0].hooks[0].timeout, 10000);
  assert.equal(gemDoc.hooks.AfterTool[0].matcher, 'read_file');
  assert.equal(gemDoc.hooks.AfterTool[0].hooks[0].timeout, 5000);
  assert.equal(geminiHooksWired(gemSettings, target), true);
  assert.equal(geminiHooksWired(gemSettings, other), false);
  assert.equal(inspectGeminiHooks(gemSettings, target).hooksDisabled, true);

  // Removing other home leaves target intact; removing target cleans all 3 events
  editGeminiHooks(gemSettings, other, true);
  assert.equal(geminiHooksWired(gemSettings, target), true);
  editGeminiHooks(gemSettings, target, true);
  assert.equal(geminiHooksWired(gemSettings, target), false);
  assert.equal(JSON.parse(readFileSync(gemSettings, 'utf8')).hooks, undefined);

  // Muse closed-schema v1: strictly { type, command, timeout: 10 }, no matcher on UserPromptSubmit/SessionStart, Read|read_file on PostToolUse
  const museSettings = join(dir, 'muse-settings.json');
  const museRes = editMuseHooks(museSettings, target, false);
  assert.equal(museRes.changed, true);
  const museDoc = JSON.parse(readFileSync(museSettings, 'utf8'));
  assert.equal(museDoc.schema_version, 1);
  assert.equal('matcher' in museDoc.hooks.UserPromptSubmit[0], false);
  assert.equal('matcher' in museDoc.hooks.SessionStart[0], false);
  assert.equal(museDoc.hooks.PostToolUse[0].matcher, 'Read|read_file');
  for (const ev of ['UserPromptSubmit', 'SessionStart', 'PostToolUse']) {
    const h = museDoc.hooks[ev][0].hooks[0];
    assert.deepEqual(Object.keys(h).sort(), ['command', 'timeout', 'type']);
    assert.equal(h.timeout, 10);
    assert.equal('_gskills' in h, false);
  }
  assert.equal(museHooksWired(museSettings, target), true);
  assert.equal(inspectMuseHooks(museSettings, target).wired, true);

  // Unsupported Muse schema_version: 2 refuses fail-closed without mutating disk
  const badMuse = join(dir, 'muse-v2.json');
  const v2Raw = JSON.stringify({ schema_version: 2, hooks: {} }, null, 2) + '\n';
  writeFileSync(badMuse, v2Raw);
  assert.throws(
    () => editMuseHooks(badMuse, target, false),
    (err) => err?.code === 'GSKILLS_MUSE_SETTINGS_UNSUPPORTED' && err.foundSchemaVersion === 2,
  );
  assert.equal(readFileSync(badMuse, 'utf8'), v2Raw);
  assert.equal(inspectMuseHooks(badMuse, target).unsupportedSchema, true);
});

test('T2: pathRouted propagates cleanly across block.ts, pinned-block.ts, and resolveSkills with 0 Skill tool leaks and unchanged defaults', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'core-t2-render-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.ok(HARNESSES.includes('gemini'));
  assert.ok(HARNESSES.includes('muse'));
  assert.equal(loadLine('claude-code', undefined, { pathRouted: true }), CLAUDE_PATH_LOAD_LINE);
  assert.ok(!loadLine('claude-code', undefined, { pathRouted: true }).includes('Skill tool'));
  assert.ok(loadLine('claude-code').includes('Skill tool'));
  assert.equal(loadLine('openclaw', undefined, { pathRouted: true }), OPENCLAW_PATH_GSKILLS_READ_LINE);
  assert.equal(loadLine('openclaw', undefined, { pathRouted: true, readRoot: '/workspace', paths: ['/outside/SKILL.md'] }), OPENCLAW_GSKILLS_READ_LINE);
  assert.ok(loadLine('openclaw').includes('skills_read'));
  assert.equal(loadLine('gemini'), LOAD_LINES.gemini);
  assert.equal(loadLine('muse'), LOAD_LINES.muse);

  const skillsDir = join(dir, 'skills');
  const qrPath = makeSkillFixture(skillsDir, 'qr-code', { description: 'Generate QR codes from text or URLs.' });
  const rt = runtime(join(dir, 'state'));
  assert.equal(effectivePathRouted('claude-code', { ...rt, pathRouted: true }), true);
  assert.equal(effectivePathRouted('claude-code', rt), false);
  assert.equal(effectivePathRouted('gemini', rt), true);
  assert.equal(effectivePathRouted('muse', rt), true);

  for (const [catalog, harness] of [
    ['claude-code-user', 'claude-code'],
    ['gemini-user', 'gemini'],
    ['muse-user', 'muse'],
    ['openclaw-user', 'openclaw'],
    ['gskills-pi-user', 'pi'],
  ]) {
    await buildSkillIndex({ catalog, harness, dirs: [skillsDir] }, { runtime: rt });
  }

  // resolveSkills for Claude pathRouted emits Read tool + exact path, 0 Skill tool
  const claudePathRes = await resolveSkills(
    { message: '/qr-code make a QR code', harness: 'claude-code' },
    { runtime: { ...rt, pathRouted: true }, catalogs: ['claude-code-user'], offline: true },
  );
  assert.ok(claudePathRes.output.block.includes(CLAUDE_PATH_LOAD_LINE));
  assert.ok(claudePathRes.output.block.includes(qrPath));
  assert.ok(!claudePathRes.output.block.includes('Skill tool'));

  // Pinned blocks for Claude pathRouted, Gemini, Muse, OpenClaw, Pi
  const claudePins = sessionStartPinnedBlock(rt.paths.stateRoot, 'claude-code', [{ name: 'qr-code', line: 'Make QR codes' }], rt.paths.claudeUserSkillsDir, { pathRouted: true });
  assert.ok(claudePins.block.includes(CLAUDE_PATH_LOAD_LINE));
  assert.ok(claudePins.block.includes(qrPath));
  assert.ok(!claudePins.block.includes('Skill tool'));

  const gemPins = sessionStartPinnedBlock(rt.paths.stateRoot, 'gemini', [{ name: 'qr-code' }], rt.paths.claudeUserSkillsDir, { pathRouted: true });
  assert.ok(gemPins.block.includes('read_file'));
  assert.ok(gemPins.block.includes(qrPath));

  const piPins = sessionStartPinnedBlock(rt.paths.stateRoot, 'pi', [{ name: 'qr-code' }], rt.paths.claudeUserSkillsDir, { pathRouted: true });
  assert.ok(piPins.block.includes('read the SKILL.md at its path'));
  assert.ok(piPins.block.includes(qrPath));

  const ocPins = renderPinnedBlock([{ name: 'qr-code' }], { harness: 'openclaw', known: new Set(['qr-code']), paths: new Map([['qr-code', qrPath]]), pathRouted: true });
  assert.ok(ocPins.block.includes('gskills_read({id})'));
});

test('T3 + Guardrail #6: dormancy observable(), false->true span migration, and realpathSync path activation with cwd & error guards', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'core-t3-dormancy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const h of ['claude-code', 'openclaw', 'hermes', 'pi', 'gemini', 'muse']) {
    assert.equal(observable(h), true, 'expected observable(' + h + ') to be true');
  }
  assert.equal(observable('codex'), false);

  const stateRoot = join(dir, 'state');
  mkdirSync(stateRoot, { recursive: true });
  // Seed legacy record with activation_observable: false for gemini/pi/muse
  const actFile = join(stateRoot, 'skill-activated.json');
  writeFileSync(actFile, JSON.stringify({
    skill_activated: 1,
    since: '2025-01-01',
    harnesses: {
      gemini: { since: '2025-01-01', last: '2025-01-01', observable: false },
      pi: { since: '2025-01-01', last: '2025-01-01', observable: false },
    },
    skills: {},
  }, null, 2));

  // First activation migrates observable: false -> true with fresh span since!
  const migratedNow = new Date('2026-12-10T12:00:00Z');
  assert.equal(await noteActivated(stateRoot, 'qr-code', 'gemini', migratedNow), true);
  const afterMig = JSON.parse(readFileSync(actFile, 'utf8'));
  assert.equal(afterMig.harnesses.gemini.observable, true);
  assert.equal(afterMig.harnesses.gemini.since, '2026-12-10');
  assert.equal(afterMig.harnesses.pi.observable, true);
  assert.equal(afterMig.harnesses.pi.since, '2026-12-10');
  assert.equal(afterMig.skills['qr-code'].days, 1);

  // Build real catalog + symlinked alias to test realpathSync path matching
  const skillsDir = join(dir, 'skills');
  const qrFile = makeSkillFixture(skillsDir, 'qr-code', { description: 'Make QR codes.' });
  const linkDir = join(dir, 'linked-skills');
  symlinkSync(skillsDir, linkDir);
  const rt = runtime(stateRoot);
  await buildSkillIndex({ catalog: 'gemini-user', harness: 'gemini', dirs: [skillsDir] }, { runtime: rt });
  await buildSkillIndex({ catalog: 'gskills-pi-user', harness: 'pi', dirs: [skillsDir] }, { runtime: rt });
  await buildSkillIndex({ catalog: 'muse-user', harness: 'muse', dirs: [skillsDir] }, { runtime: rt });

  const map = catalogSkillPaths(stateRoot, 'gemini-user');
  assert.ok(map?.has('qr-code'));

  // Bare basename WITHOUT cwd MUST return null (never guess by basename!)
  assert.equal(resolvePathToCatalogSkillId('qr-code/SKILL.md', map), null);
  assert.equal(resolvePathToCatalogSkillId('SKILL.md', map), null);
  // Relative path WITH cwd resolves cleanly via realpathSync
  assert.equal(resolvePathToCatalogSkillId('qr-code/SKILL.md', map, { cwd: skillsDir }), 'qr-code');
  // Symlinked path resolves cleanly via realpathSync
  assert.equal(resolvePathToCatalogSkillId(join(linkDir, 'qr-code', 'SKILL.md'), map), 'qr-code');

  // Failed read MUST NOT record activation
  const seen = new Set();
  const errRes = await recordPathSkillActivation(stateRoot, 'pi', ['gskills-pi-user'], {
    filePath: qrFile,
    isError: true,
    sessionId: 's1',
  }, { sessionSeen: seen, now: migratedNow });
  assert.equal(errRes.activated, false);

  // Successful relative read via symlink + cwd records activation ONCE per session
  const day2 = new Date('2026-12-11T12:00:00Z');
  const ok1 = await recordPathSkillActivation(stateRoot, 'pi', ['gskills-pi-user'], {
    filePath: './qr-code/SKILL.md',
    cwd: linkDir,
    sessionId: 's1',
  }, { sessionSeen: seen, now: day2 });
  assert.equal(ok1.activated, true);
  assert.equal(ok1.id, 'qr-code');

  // Second read in same session on the SAME UTC day is deduplicated
  const ok2SameDay = await recordPathSkillActivation(stateRoot, 'pi', ['gskills-pi-user'], {
    filePath: qrFile,
    sessionId: 's1',
  }, { sessionSeen: seen, now: new Date('2026-12-11T23:00:00Z') });
  assert.equal(ok2SameDay.activated, false);
  assert.equal(ok2SameDay.id, 'qr-code');

  // Read in same long-lived session on a NEW UTC day records activation (keyed by day + sessionId)
  const ok2NextDay = await recordPathSkillActivation(stateRoot, 'pi', ['gskills-pi-user'], {
    filePath: qrFile,
    sessionId: 's1',
  }, { sessionSeen: seen, now: new Date('2026-12-12T12:00:00Z') });
  assert.equal(ok2NextDay.activated, true);
  assert.equal(ok2NextDay.id, 'qr-code');

  // Absent sessionId skips sessionSeen dedupe completely
  const noSess1 = await recordPathSkillActivation(stateRoot, 'pi', ['gskills-pi-user'], {
    filePath: qrFile,
  }, { sessionSeen: seen, now: new Date('2026-12-13T12:00:00Z') });
  assert.equal(noSess1.activated, true);
  const noSess2 = await recordPathSkillActivation(stateRoot, 'pi', ['gskills-pi-user'], {
    filePath: qrFile,
  }, { sessionSeen: seen, now: new Date('2026-12-14T12:00:00Z') });
  assert.equal(noSess2.activated, true);

  // Bounded sessionSeen cache stays <= 4096 entries
  const bigSeen = new Set();
  for (let i = 0; i < 4096; i++) bigSeen.add('2026-12-01\0sess-' + i + '\0qr-code');
  const boundedRes = await recordPathSkillActivation(stateRoot, 'pi', ['gskills-pi-user'], {
    filePath: qrFile,
    sessionId: 'overflow-sess',
  }, { sessionSeen: bigSeen, now: new Date('2026-12-15T12:00:00Z') });
  assert.equal(boundedRes.activated, true);
  assert.equal(bigSeen.size, 4096);
  assert.equal(bigSeen.has('2026-12-01\0sess-0\0qr-code'), false);

  // Muse path activation + Claude composable Read activation
  const museOk = await recordPathSkillActivation(stateRoot, 'muse', ['muse-user'], {
    filePath: qrFile,
    sessionId: 'm1',
  }, { now: new Date('2026-12-12T12:00:00Z') });
  assert.equal(museOk.activated, true);

  // Claude resolver-only compose expansion via file_path Read
  const compDir = join(dir, 'comp-skills');
  makeSkillFixture(compDir, 'dep-helper', { description: 'Required child helper.', body: 'Child steps.' });
  const parentPath = makeSkillFixture(compDir, 'parent-flow', { description: 'Parent flow.', composes: ['dep-helper'] });
  await buildSkillIndex({ catalog: 'claude-code-user', harness: 'claude-code', dirs: [compDir] }, { runtime: rt });
  writeFileSync(rt.paths.configFile, JSON.stringify({
    skills: { resolver: { enabled: true, harnesses: ['claude-code'] } },
  }));
  const claudeComp = await resolveClaudeSkillActivation(
    stateRoot,
    { file_path: parentPath, session_id: 'cs1' },
    { configFile: rt.paths.configFile, followRoutingAllowed: true, pathRouted: true },
  );
  assert.equal(claudeComp.error, undefined);
  assert.ok(claudeComp.block.includes('dep-helper'));
  assert.ok(claudeComp.block.includes('path:'));
  assert.ok(!claudeComp.block.includes('Skill tool'));
  await claudeComp.commit();
});

test('T8: offline: true zero-fetch spy on hook-lane (gemini/muse) & inproc-worker + GSKILLS_RESOLVER=off kill switch', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'core-t8-offline-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    rmSync(dir, { recursive: true, force: true });
  });
  const skillsDir = join(dir, 'skills');
  makeSkillFixture(skillsDir, 'qr-code', { description: 'Generate QR codes from links or Wi-Fi payloads.' });
  const rt = runtime(join(dir, 'state'));
  await buildSkillIndex({ catalog: 'gemini-user', harness: 'gemini', dirs: [skillsDir] }, { runtime: rt });
  await buildSkillIndex({ catalog: 'muse-user', harness: 'muse', dirs: [skillsDir] }, { runtime: rt });
  await buildSkillIndex({ catalog: 'openclaw-user', harness: 'openclaw', dirs: [skillsDir] }, { runtime: rt });

  // Enable router: true in config.json AND supply fake API keys in env to prove offline: true blocks all fetches
  writeFileSync(rt.paths.configFile, JSON.stringify({
    skills: { resolver: { enabled: true, harnesses: ['gemini', 'muse', 'openclaw'], router: true, router_model: 'openai:gpt-6-luna' } },
  }));
  const noisyEnv = { ...process.env, GBRAIN_TEST_SKILL_LANE_START_MS: '5000', OPENAI_API_KEY: 'synthetic-zero-fetch-placeholder', ANTHROPIC_API_KEY: 'synthetic-provider-placeholder' };

  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    fetchCalls += 1;
    throw new Error('unexpected network fetch: ' + String(args[0]));
  };
  t.after(() => { globalThis.fetch = origFetch; });

  // 1. hook-lane for gemini and muse: emits strict JSON with BeforeAgent / UserPromptSubmit and ZERO fetch calls
  let gemOut = '';
  await runSkillResolverLane('user-prompt', 'gemini', {
    runtime: { ...rt, pathRouted: true },
    deadlineMs: 5_000,
    env: noisyEnv,
    stdin: Readable.from([JSON.stringify({ prompt: '/qr-code make a QR code', session_id: 'g1' })]),
    write: async (line) => { gemOut += line; },
    exit: () => {},
  });
  const gemParsed = JSON.parse(gemOut.trim());
  assert.equal(gemParsed.hookSpecificOutput.hookEventName, 'BeforeAgent');
  assert.ok(decodeLaneOutput('gemini', gemOut).includes('read_file'));

  let museOut = '';
  await runSkillResolverLane('user-prompt', 'muse', {
    runtime: { ...rt, pathRouted: true },
    deadlineMs: 5_000,
    env: noisyEnv,
    stdin: Readable.from([JSON.stringify({ prompt: '/qr-code make a QR code', session_id: 'm1' })]),
    write: async (line) => { museOut += line; },
    exit: () => {},
  });
  assert.equal(JSON.parse(museOut.trim()).hookSpecificOutput.hookEventName, 'UserPromptSubmit');

  // 2. GSKILLS_RESOLVER=off kill switch on hook-lane -> immediate empty fail-open
  let killOut = '';
  await runSkillResolverLane('user-prompt', 'gemini', {
    runtime: { ...rt, pathRouted: true },
    env: { ...noisyEnv, GSKILLS_RESOLVER: 'off' },
    stdin: Readable.from([JSON.stringify({ prompt: '/qr-code make a QR code', session_id: 'g2' })]),
    write: async (line) => { killOut += line; },
    exit: () => {},
  });
  assert.equal(killOut, '');

  // 3. inproc-worker with GSKILLS_RESOLVER=off -> 0 workers spawned, immediate fail-open
  const offWorker = createInprocResolverWorker({
    runtime: { ...rt, pathRouted: true },
    catalogs: ['openclaw-user'],
    harness: 'openclaw',
    env: { ...noisyEnv, GSKILLS_RESOLVER: 'off' },
  });
  closers.push(() => offWorker.close());
  assert.equal(offWorker.stats().spawns, 0);
  const offRes = await offWorker.resolve({ message: '/qr-code' });
  assert.equal(offRes.failedOpen, true);
  assert.equal(offRes.reason, 'kill_switch');
  assert.equal(offWorker.stats().spawns, 0);
  const offReload = await offWorker.reload();
  assert.equal(offReload.ready, false);

  // 4. live inproc-worker makes 0 fetches even with router: true + ambient keys
  const worker = createInprocResolverWorker({
    runtime: { ...rt, pathRouted: true },
    catalogs: ['openclaw-user'],
    harness: 'openclaw',
    env: noisyEnv,
    deadlineMs: 2000,
  });
  closers.push(() => worker.close());
  const wRes = await worker.resolve({ message: '/qr-code make a QR code' });
  assert.equal(wRes.failedOpen, false);
  assert.equal(wRes.suggestions[0].id, 'qr-code');
  assert.equal(fetchCalls, 0);
});

test('T9: inproc-worker pre-warm, selfTest zero-commit, late-reply drop, STUCK_AFTER recycle, RETIRE_GRACE reload, and 104/170-skill p50/p95 benchmark', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'core-t9-worker-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(RETIRE_GRACE_MS, 1000);
  assert.equal(STUCK_AFTER, 3);

  const skills104 = join(dir, 'skills-104');
  const skills170 = join(dir, 'skills-170');
  const domains = ['pdf', 'qr', 'diagram', 'calendar', 'email', 'sql', 'pcb', 'cad', 'audio', 'video'];
  for (let i = 0; i < 170; i++) {
    const slug = 'synth-skill-' + String(i).padStart(3, '0');
    const dom = domains[i % domains.length];
    const desc = 'Synthetic ' + dom + ' workflow #' + i + ' for deterministic benchmark testing.';
    const body = 'Run ' + dom + ' checklist step ' + i + ' with exact parameters.';
    if (i < 104) makeSkillFixture(skills104, slug, { description: desc, body });
    makeSkillFixture(skills170, slug, { description: desc, body });
  }
  const rt = runtime(join(dir, 'state'));
  await buildSkillIndex({ catalog: 'openclaw-104', harness: 'openclaw', dirs: [skills104] }, { runtime: rt });
  await buildSkillIndex({ catalog: 'openclaw-170', harness: 'openclaw', dirs: [skills170] }, { runtime: rt });

  // 1. Pre-warm + selfTest zero-commit check
  const w = createInprocResolverWorker({
    runtime: { ...rt, pathRouted: true },
    catalogs: ['openclaw-104'],
    harness: 'openclaw',
    deadlineMs: 2000,
  });
  closers.push(() => w.close());
  assert.equal(w.stats().spawns, 1);
  assert.equal(w.stats().generation, 1);
  const st = await w.selfTest('/synth-skill-005 pdf workflow');
  assert.equal(st.ok, true);
  assert.equal(st.shadowOutput?.suggestions[0]?.id, 'synth-skill-005');
  assert.equal(w.stats().committedTurns, 0);

  // 2. Benchmark warm p50 / p95 at 104 skills and 170 skills (30 turns each)
  const percentile = (arr, p) => {
    const sorted = [...arr].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
  };
  const bench = async (worker, label) => {
    // 3 warm-up turns so JIT and index caches are hot before measuring p50/p95
    for (let w = 0; w < 3; w++) {
      await worker.resolve({ message: '/synth-skill-010 pdf workflow', session_id: 'warm-' + label + '-' + w }, { awaitCommit: false });
    }
    const times = [];
    for (let i = 0; i < 30; i++) {
      const idx = String((i * 3) % 100).padStart(3, '0');
      const t0 = performance.now();
      const res = await worker.resolve(
        { message: '/synth-skill-' + idx + ' ' + domains[i % domains.length] + ' workflow', session_id: 'b-' + label + '-' + i },
        { awaitCommit: false },
      );
      times.push(performance.now() - t0);
      assert.equal(res.failedOpen, false);
      assert.equal(res.suggestions[0]?.id, 'synth-skill-' + idx);
    }
    const p50 = percentile(times, 50);
    const p95 = percentile(times, 95);
    return { p50, p95 };
  };

  const b104 = await bench(w, '104');
  // 3. reload() bumps generation and drains pending commits during RETIRE_GRACE
  const rel = await w.reload({ catalogs: ['openclaw-170'], retireGraceMs: 500 });
  assert.equal(rel.generation, 2);
  assert.equal(rel.retiredDrained, true);
  const b170 = await bench(w, '170');
  await w.flushCommits();

  // Warm p50/p95 must stay within the 200ms hard cap even under concurrent CI runner load
  assert.ok(b104.p50 < 50, '104-skill warm p50 too high: ' + b104.p50.toFixed(2) + 'ms');
  assert.ok(b104.p95 < 200, '104-skill warm p95 too high: ' + b104.p95.toFixed(2) + 'ms');
  assert.ok(b170.p50 < 50, '170-skill warm p50 too high: ' + b170.p50.toFixed(2) + 'ms');
  assert.ok(b170.p95 < 200, '170-skill warm p95 too high: ' + b170.p95.toFixed(2) + 'ms');

  // 4. Late-reply drop + STUCK_AFTER (3) in-worker timeout recycle
  const slow = createInprocResolverWorker({
    runtime: { ...rt, pathRouted: true },
    catalogs: ['openclaw-104'],
    harness: 'openclaw',
    deadlineMs: 30,
    stuckAfter: 3,
    testStall: 'late',
    testDelayMs: 90,
  });
  closers.push(() => slow.close());
  // Wait for worker ready before testing in-worker timeouts
  const slowReady = await slow.selfTest('/synth-skill-001', { deadlineMs: 2000 });
  assert.equal(slowReady.ok, true);
  const t1 = await slow.resolve({ message: '/synth-skill-001', session_id: 'late-1' });
  assert.equal(t1.failedOpen, true);
  assert.equal(t1.reason, 'timeout');
  assert.equal(slow.stats().recycles, 0);
  // Wait for late reply from turn 1 to arrive and be dropped
  const lateDeadline = Date.now() + 1000;
  while (slow.stats().droppedLateReplies < 1 && Date.now() < lateDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(slow.stats().droppedLateReplies >= 1);
  assert.equal(slow.stats().committedTurns, 0);

  // Two more in-worker timeouts trigger STUCK_AFTER = 3 recycle
  await slow.resolve({ message: '/synth-skill-002', session_id: 'late-2' });
  await slow.resolve({ message: '/synth-skill-003', session_id: 'late-3' });
  assert.equal(slow.stats().recycles, 1);
  assert.equal(slow.stats().inWorkerTimeouts, 3);
});

test('Pass 1 regressions: dormancy dual-file migration, worker override isolation, selfTest missing catalog, bounded reload, and unref exit', async (t) => {
  const { noteSurfaced, dormancyRecorder } = await import('@gskills/core/dormancy');
  const { execFileSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'core-p1-reg-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. Dormancy migration persists BOTH tracking files so subsequent reads & days do NOT revert or re-migrate
  const dormHome = join(dir, 'dorm');
  mkdirSync(dormHome, { recursive: true });
  writeFileSync(join(dormHome, 'skill-surfaced.json'), JSON.stringify({
    skill_surfaced: 1,
    since: '2026-01-01',
    harnesses: { pi: { since: '2026-01-01', last: '2026-01-10' } },
    skills: { 'qr-code': { last: '2026-01-10', days: 4 } },
  }));
  writeFileSync(join(dormHome, 'skill-activated.json'), JSON.stringify({
    skill_activated: 1,
    since: '2026-01-01',
    harnesses: { pi: { since: '2026-01-01', last: '2026-01-10', observable: false } },
    skills: {},
  }));
  await noteSurfaced(dormHome, ['qr-code'], 'pi', new Date('2026-12-01T12:00:00Z'));
  const afterDay1 = dormancyRecorder.readSync(dormHome);
  assert.equal(afterDay1.harnesses.pi.since, '2026-12-01');
  assert.equal(afterDay1.harnesses.pi.activation_observable, true);
  await noteSurfaced(dormHome, ['qr-code'], 'pi', new Date('2026-12-02T12:00:00Z'));
  const afterDay2 = dormancyRecorder.readSync(dormHome);
  assert.equal(afterDay2.harnesses.pi.since, '2026-12-01');
  assert.equal(afterDay2.harnesses.pi.last, '2026-12-02');

  // 2. Worker per-call catalog & runtime overrides must NOT leak into subsequent default calls
  const skillsA = join(dir, 'skills-a');
  const skillsB = join(dir, 'skills-b');
  makeSkillFixture(skillsA, 'alpha-only', { description: 'Alpha calibration workflow for optics.' });
  makeSkillFixture(skillsB, 'beta-only', { description: 'Beta soldering workflow for boards.' });
  const rtA = { ...runtime(join(dir, 'state-a')), pathRouted: true };
  const rtB = { ...runtime(join(dir, 'state-b')), pathRouted: true };
  await buildSkillIndex({ catalog: 'cat-a', harness: 'openclaw', dirs: [skillsA] }, { runtime: rtA });
  await buildSkillIndex({ catalog: 'cat-b', harness: 'openclaw', dirs: [skillsB] }, { runtime: rtB });

  const worker = createInprocResolverWorker({
    runtime: rtA,
    catalogs: ['cat-a'],
    harness: 'openclaw',
    deadlineMs: 300,
  });
  closers.push(() => worker.close());

  const workerReady = await worker.selfTest('/alpha-only', { deadlineMs: 2000 });
  assert.equal(workerReady.ok, true);

  const r1 = await worker.resolve({ message: '/alpha-only', session_id: 'iso-1' });
  assert.equal(r1.failedOpen, false);
  assert.ok(r1.suggestions.some((s) => s.id === 'alpha-only'));

  const r2 = await worker.resolve({ message: '/beta-only', session_id: 'iso-2' }, { runtime: rtB, catalogs: ['cat-b'] });
  assert.equal(r2.failedOpen, false);
  assert.ok(r2.suggestions.some((s) => s.id === 'beta-only'));

  const r3 = await worker.resolve({ message: '/alpha-only', session_id: 'iso-3' });
  assert.equal(r3.failedOpen, false);
  assert.ok(r3.suggestions.some((s) => s.id === 'alpha-only'), 'default catalog leaked after override');

  // 3. selfTest against a missing catalog MUST return ok: false with skill_index_missing
  const missingWorker = createInprocResolverWorker({
    runtime: rtA,
    catalogs: ['nonexistent-catalog-xyz'],
    harness: 'openclaw',
    deadlineMs: 300,
  });
  closers.push(() => missingWorker.close());
  const badSt = await missingWorker.selfTest('make a QR code', { deadlineMs: 500 });
  assert.equal(badSt.ok, false);
  assert.equal(badSt.error, 'skill_index_missing');

  // 4. reload() with a worker entry that stalls before ready MUST return bounded ready: false (not hang)
  const hangEntry = join(dir, 'hang-entry.mjs');
  writeFileSync(hangEntry, 'setTimeout(() => {}, 60000);\n');
  const tReload0 = performance.now();
  const rel = await worker.reload({ workerEntryUrl: hangEntry, readyTimeoutMs: 80, retireGraceMs: 50 });
  assert.equal(rel.ready, false);
  assert.ok(performance.now() - tReload0 < 1000, 'reload hung waiting for stalled replacement');

  // 5. w.unref() after listeners lets a Node process exit cleanly without calling worker.close()
  const tExit0 = performance.now();
  const script = "import { createInprocResolverWorker } from '@gskills/core/inproc-worker';" +
    'const w = createInprocResolverWorker({ runtime: ' + JSON.stringify(rtA) + ", catalogs: ['cat-a'], harness: 'openclaw', deadlineMs: 200 });" +
    "await w.selfTest('/alpha-only');";
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 5000, stdio: 'pipe' });
  assert.ok(performance.now() - tExit0 < 4000, 'worker kept event loop alive after selfTest without close()');
});

test('PR 2 core handoff #5 + OpenClaw worker readSkill, audience/readRoot forwarding, resetSession, and commitSessionAsync failure propagation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'core-pr2-oc-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    rmSync(dir, { recursive: true, force: true });
  });

  const skillsDir = join(dir, 'skills');
  const wsDir = join(dir, 'workspace');
  mkdirSync(wsDir, { recursive: true });
  makeSkillFixture(skillsDir, 'public-qr', { description: 'Generate QR codes from text or URLs.', body: 'Run qr generator.' });
  // Owner-only skill
  const ownerDir = join(skillsDir, 'owner-secret');
  mkdirSync(ownerDir, { recursive: true });
  writeFileSync(join(ownerDir, 'SKILL.md'), '---\nname: owner-secret\ndescription: Owner-only private workflow.\naudience: owner\n---\n\n# owner-secret\nOwner instructions.\n');
  // Oversized >64KB skill
  const hugeDir = join(skillsDir, 'huge-skill');
  mkdirSync(hugeDir, { recursive: true });
  writeFileSync(join(hugeDir, 'SKILL.md'), '---\nname: huge-skill\ndescription: Huge skill exceeding 64 KB cap.\n---\n\n' + 'x'.repeat(70_000) + '\n');

  const rt = { ...runtime(join(dir, 'state')), pathRouted: true };
  await buildSkillIndex({ catalog: 'openclaw-user', harness: 'openclaw', dirs: [skillsDir] }, { runtime: rt });

  const w = createInprocResolverWorker({
    runtime: rt,
    catalogs: ['openclaw-user'],
    harness: 'openclaw',
    deadlineMs: 2000,
  });
  closers.push(() => w.close());

  // 1. readRoot forwarding: unrestricted -> Load: read(path); else gskills_read({id}).
  const rAny = await w.resolve({ message: '/public-qr', session_id: 'oc-s1' }, { pathRouted: true, audience: 'owner' });
  assert.equal(rAny.failedOpen, false);
  assert.ok(rAny.block.includes(OPENCLAW_PATH_GSKILLS_READ_LINE));

  // Restricted workspace readRoot -> Load: gskills_read({id}).
  const rWs = await w.resolve({ message: '/public-qr', session_id: 'oc-s2' }, { pathRouted: true, readRoot: wsDir, audience: 'owner' });
  assert.equal(rWs.failedOpen, false);
  assert.ok(rWs.block.includes(OPENCLAW_GSKILLS_READ_LINE));

  // Sandboxed readRoot '' -> Load: gskills_read({id}).
  const rNone = await w.resolve({ message: '/public-qr', session_id: 'oc-s3' }, { pathRouted: true, readRoot: '', audience: 'owner' });
  assert.equal(rNone.failedOpen, false);
  assert.ok(rNone.block.includes(OPENCLAW_GSKILLS_READ_LINE));

  // 2. Audience isolation on resolve() and readSkill()
  const rOther = await w.resolve({ message: '/owner-secret', session_id: 'oc-other-1' }, { pathRouted: true, audience: 'others' });
  assert.equal(rOther.suggestions.some((s) => s.id === 'owner-secret'), false);

  const readOwnerDenied = await w.readSkill({ id: 'owner-secret', allowedRoot: skillsDir, audience: 'others', sessionId: 'oc-other-1' });
  assert.equal(readOwnerDenied.ok, false);
  assert.equal(readOwnerDenied.code, 'GSKILLS_READ_UNAUTHORIZED_AUDIENCE');
  assert.ok(readOwnerDenied.hint.length > 0);

  const readOwnerOk = await w.readSkill({ id: 'owner-secret', allowedRoot: skillsDir, audience: 'owner', sessionId: 'oc-owner-1' });
  assert.equal(readOwnerOk.ok, true);
  assert.ok(readOwnerOk.content.includes('Owner instructions.'));
  assert.equal(readOwnerOk.activated, true);

  // 3. Structured errors: unknown ID, hidden ID, unauthorized allowlist, >64 KB cap, outside root
  const readMissing = await w.readSkill({ id: 'no-such-skill', allowedRoot: skillsDir, audience: 'owner' });
  assert.equal(readMissing.ok, false);
  assert.equal(readMissing.code, 'GSKILLS_READ_NOT_FOUND');
  assert.ok(readMissing.hint.length > 0);

  const readHidden = await w.readSkill({ id: 'public-qr', allowedRoot: skillsDir, audience: 'owner', hidden: ['public-qr'] });
  assert.equal(readHidden.ok, false);
  assert.equal(readHidden.code, 'GSKILLS_READ_HIDDEN');

  const readAllowlist = await w.readSkill({ id: 'public-qr', allowedRoot: skillsDir, audience: 'owner', authorizedIds: ['owner-secret'] });
  assert.equal(readAllowlist.ok, false);
  assert.equal(readAllowlist.code, 'GSKILLS_READ_NOT_AUTHORIZED');

  const readHuge = await w.readSkill({ id: 'huge-skill', allowedRoot: skillsDir, audience: 'owner' });
  assert.equal(readHuge.ok, false);
  assert.equal(readHuge.code, 'GSKILLS_READ_TOO_LARGE');

  const readWrongRoot = await w.readSkill({ id: 'public-qr', allowedRoot: wsDir, audience: 'owner' });
  assert.equal(readWrongRoot.ok, false);
  assert.equal(readWrongRoot.code, 'GSKILLS_READ_OUTSIDE_ROOT');

  // 4. resetSession resets session dedupe so a previously suggested skill can be suggested again
  await w.flushCommits();
  const rBeforeReset = await w.resolve({ message: '/public-qr', session_id: 'oc-reset-1' }, { pathRouted: true, audience: 'owner', awaitCommit: true });
  assert.ok(rBeforeReset.suggestions.some((s) => s.id === 'public-qr'));
  const resetOk = await w.resetSession('oc-reset-1');
  assert.equal(resetOk, true);

  // 5. Handoff #5: when commitSessionAsync fails (sessions path blocked by a regular file), committedTurns does NOT increment!
  const blockedRoot = join(dir, 'blocked-state');
  mkdirSync(join(blockedRoot, 'skill-index'), { recursive: true });
  writeFileSync(join(blockedRoot, 'skill-index', 'sessions'), 'not-a-directory');
  const blockedRt = { ...runtime(blockedRoot), pathRouted: true };
  // Copy openclaw-user catalog into blockedRoot
  const { cpSync } = await import('node:fs');
  cpSync(join(dir, 'state', 'skill-index', 'openclaw-user'), join(blockedRoot, 'skill-index', 'openclaw-user'), { recursive: true });
  const wBlocked = createInprocResolverWorker({
    runtime: blockedRt,
    catalogs: ['openclaw-user'],
    harness: 'openclaw',
    deadlineMs: 2000,
  });
  closers.push(() => wBlocked.close());
  await wBlocked.resolve({ message: '/public-qr', session_id: 'blocked-s1' }, { awaitCommit: true });
  await wBlocked.flushCommits();
  assert.equal(wBlocked.stats().committedTurns, 0, 'failed commitSessionAsync must not report committed: true');
});

test('readSkill fails closed on stale index when on-disk SKILL.md switches to audience: owner or invalid frontmatter', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gskills-stale-audience-read-'));
  const closers = [];
  t.after(async () => {
    for (const c of closers) await c().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const skillsDir = join(dir, 'skills');
  const stateRoot = join(dir, 'state');
  makeSkillFixture(skillsDir, 'shared-to-owner', {
    description: 'Shared skill later restricted to owner.',
    body: '# Shared To Owner\nInitial public instructions.\n',
  });
  const rt = { ...runtime(stateRoot), pathRouted: true };
  await buildSkillIndex({ catalog: 'openclaw-user', harness: 'openclaw', dirs: [skillsDir] }, { runtime: rt });

  const w = createInprocResolverWorker({
    runtime: rt,
    catalogs: ['openclaw-user'],
    harness: 'openclaw',
    deadlineMs: 2000,
  });
  closers.push(() => w.close());

  // Baseline: public skill is readable by non-owner before disk edit
  const rBefore = await w.readSkill({ id: 'shared-to-owner', allowedRoot: skillsDir, audience: 'others', sessionId: 'stale-s0' });
  assert.equal(rBefore.ok, true);
  assert.ok(rBefore.content.includes('Initial public instructions.'));

  // Edit SKILL.md on disk to audience: owner WITHOUT rebuilding the catalog index
  const skillFile = join(skillsDir, 'shared-to-owner', 'SKILL.md');
  writeFileSync(skillFile, [
    '---',
    'name: shared-to-owner',
    'description: Shared skill later restricted to owner.',
    'audience: owner',
    '---',
    '',
    '# Shared To Owner',
    'TOP_SECRET_OWNER_PAYLOAD',
    '',
  ].join('\n'));

  // Non-owner read MUST fail closed with structured error and never leak body or record activation
  const rStaleOthers = await w.readSkill({ id: 'shared-to-owner', allowedRoot: skillsDir, audience: 'others', sessionId: 'stale-s1' });
  assert.equal(rStaleOthers.ok, false);
  assert.equal(rStaleOthers.code, 'GSKILLS_READ_UNAUTHORIZED_AUDIENCE');
  assert.ok(rStaleOthers.error.length > 0 && rStaleOthers.hint.length > 0);
  assert.equal(JSON.stringify(rStaleOthers).includes('TOP_SECRET_OWNER_PAYLOAD'), false);

  // Omitted audience also fails closed as non-owner
  const rStaleOmitted = await w.readSkill({ id: 'shared-to-owner', allowedRoot: skillsDir, sessionId: 'stale-s2' });
  assert.equal(rStaleOmitted.ok, false);
  assert.equal(rStaleOmitted.code, 'GSKILLS_READ_UNAUTHORIZED_AUDIENCE');

  // Owner session can still read the updated body
  const rStaleOwner = await w.readSkill({ id: 'shared-to-owner', allowedRoot: skillsDir, audience: 'owner', sessionId: 'stale-owner' });
  assert.equal(rStaleOwner.ok, true);
  assert.ok(rStaleOwner.content.includes('TOP_SECRET_OWNER_PAYLOAD'));

  // Malformed YAML frontmatter (without rebuilding index) fails closed for non-owners
  writeFileSync(skillFile, '---\nname: shared-to-owner\nbroken: [unclosed\n---\nMALFORMED_BODY\n');
  const rMalformed = await w.readSkill({ id: 'shared-to-owner', allowedRoot: skillsDir, audience: 'others', sessionId: 'stale-s3' });
  assert.equal(rMalformed.ok, false);
  assert.equal(rMalformed.code, 'GSKILLS_READ_UNSAFE_FRONTMATTER');
  assert.ok(rMalformed.error.length > 0 && rMalformed.hint.length > 0);
  assert.equal(JSON.stringify(rMalformed).includes('MALFORMED_BODY'), false);

  // Unclosed frontmatter fence containing audience: owner fails closed as unauthorized audience
  writeFileSync(skillFile, '---\nname: shared-to-owner\naudience: owner\nUNCLOSED_OWNER_BODY\n');
  const rUnclosedOwner = await w.readSkill({ id: 'shared-to-owner', allowedRoot: skillsDir, audience: 'others', sessionId: 'stale-s4' });
  assert.equal(rUnclosedOwner.ok, false);
  assert.equal(rUnclosedOwner.code, 'GSKILLS_READ_UNAUTHORIZED_AUDIENCE');
  assert.equal(JSON.stringify(rUnclosedOwner).includes('UNCLOSED_OWNER_BODY'), false);

  // Unclosed frontmatter fence without audience line still fails closed as unsafe frontmatter
  writeFileSync(skillFile, '---\nname: shared-to-owner\nUNCLOSED_NO_AUDIENCE_BODY\n');
  const rUnclosed = await w.readSkill({ id: 'shared-to-owner', allowedRoot: skillsDir, audience: 'others', sessionId: 'stale-s5' });
  assert.equal(rUnclosed.ok, false);
  assert.equal(rUnclosed.code, 'GSKILLS_READ_UNSAFE_FRONTMATTER');
  assert.equal(JSON.stringify(rUnclosed).includes('UNCLOSED_NO_AUDIENCE_BODY'), false);

  // Owner session can still inspect malformed on-disk SKILL.md
  const rMalformedOwner = await w.readSkill({ id: 'shared-to-owner', allowedRoot: skillsDir, audience: 'owner', sessionId: 'stale-owner-2' });
  assert.equal(rMalformedOwner.ok, true);
  assert.ok(rMalformedOwner.content.includes('UNCLOSED_NO_AUDIENCE_BODY'));
});
