import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { gskillsPaths, readJson, writeJson } from '../../lib/install/util.mjs';
import { claudePluginUserFiles } from '../../lib/install/claude.mjs';
import { followPaths, standaloneDirs, writeRecords } from '../../lib/follow/follows.mjs';
import { refreshPluginHosts } from '../../lib/install/plugin-host.mjs';
import { legacyMigrationOffer } from '../../lib/install/receipt.mjs';
import { runMuseSettingsSmoke, validateMuseSettingsSmokeResult } from '../../tools/harness-proof/muse-settings-smoke.mjs';
import { bun, gskills, install, makeEnv, makeSource, REPO, run, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(120_000);

const CLAUDE_STANDIN = path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs');

function waitForLockFree(lockPath, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  const sab = new SharedArrayBuffer(4);
  const ia = new Int32Array(sab);
  while (Date.now() < deadline && fs.existsSync(lockPath)) {
    Atomics.wait(ia, 0, 0, 10);
  }
}
const MUSE_STANDIN = path.join(REPO, 'test', 'install', 'stand-ins', 'muse.mjs');
const MUSE_SMOKE_FIXTURE = path.join(REPO, 'test', 'install', 'fixtures', 'muse-resolver-only-smoke.json');

function makeHarnessEnv(root, { claude = false, muse = false, extraEnv = {} } = {}) {
  const shims = {};
  if (claude) {
    shims.claude = 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(CLAUDE_STANDIN) + ' "$@"';
  }
  if (muse) {
    shims.muse = 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(MUSE_STANDIN) + ' "$@"';
  }
  const binDir = shimBin(path.join(root, 'bin'), shims);
  const base = makeEnv(root);
  return {
    ...base,
    PATH: binDir + ':' + base.PATH,
    XDG_CONFIG_HOME: path.join(base.HOME, '.config'),
    XDG_DATA_HOME: path.join(base.HOME, '.local', 'share'),
    ...extraEnv,
  };
}

function makeStandaloneSource(root, label = 'skills-v1', { withCompose = false } = {}) {
  return finalizeStandaloneSource(makeSource(root, 'skills-v1', { name: label }), { withCompose });
}

function finalizeStandaloneSource(src, { withCompose }) {
  const skillsDir = path.join(src, 'skills');
  if (withCompose) {
    const childDir = path.join(skillsDir, 'fixture-compose-leaf');
    const parentDir = path.join(skillsDir, 'fixture-compose-parent');
    fs.mkdirSync(childDir, { recursive: true });
    fs.mkdirSync(parentDir, { recursive: true });
    fs.writeFileSync(
      path.join(childDir, 'SKILL.md'),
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
    fs.writeFileSync(
      path.join(parentDir, 'SKILL.md'),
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
    const setsPath = path.join(src, 'sets.json');
    if (fs.existsSync(setsPath)) {
      const setsDoc = readJson(setsPath);
      const firstSet = Object.keys(setsDoc.sets ?? {})[0];
      if (firstSet && Array.isArray(setsDoc.sets[firstSet].skills)) {
        setsDoc.sets[firstSet].skills.push('fixture-compose-leaf', 'fixture-compose-parent');
        writeJson(setsPath, setsDoc);
      }
    }
  }
  const modes = {};
  for (const e of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (e.isDirectory() && fs.existsSync(path.join(skillsDir, e.name, 'SKILL.md'))) {
      modes[e.name] = { brain_mode: 'none' };
    }
  }
  writeJson(path.join(src, 'brain-modes.json'), { skills: modes });
  return src;
}

describe('T16: Claude Code --resolver-only lifecycle, Guardrail #5, dormancy, compose, and GBrain conflict', () => {
  test('plugin default shows migration offer, persists on bare upgrade, and backs up user plugin edits when switching to --resolver-only', () => {
    const root = testDir('t16-claude-default-and-backup');
    const env = makeHarnessEnv(root, { claude: true });
    const src = makeStandaloneSource(root, 't16-backup');
    const paths = gskillsPaths(env);

    // 1. Default Claude Code install stays in plugin mode (gsk@gsk-local) and shows migration offer
    const rDefault = install(src, ['--harness', 'claude-code', '--level', '2', '--yes'], env);
    expect(rDefault.status, rDefault.out).toBe(0);

    const stDefault = readJson(paths.state);
    expect(stDefault.harnesses['claude-code'].resolver_only).toBe(false);
    expect(stDefault.harnesses['claude-code'].catalog).toBe('claude-code-plugins');
    expect(fs.existsSync(paths.marketplace)).toBe(true);

    const statusDef = gskills(['status', '--json'], env);
    expect(statusDef.status).toBe(0);
    const statusDefJson = JSON.parse(statusDef.stdout);
    expect(statusDefJson.harnesses['claude-code'].migration_offer).toContain('--resolver-only');

    // Bare upgrade MUST NOT silently flip existing plugin install to resolver-only
    const rBare = install(src, ['--harness', 'claude-code', '--yes'], env);
    expect(rBare.status, rBare.out).toBe(0);
    expect(readJson(paths.state).harnesses['claude-code'].resolver_only).toBe(false);

    // 2. Make a user edit inside the plugin folder (and ensure shared _brain-filing-rules.md is NOT falsely backed up)
    const pluginSkillFile = path.join(paths.marketplace, 'plugins', 'gsk', 'skills', 'fixture-plain-helper', 'USER_NOTE.txt');
    fs.writeFileSync(pluginSkillFile, 'user-plugin-edit-preserve-me\n', 'utf8');
    fs.writeFileSync(path.join(paths.marketplace, 'plugins', 'gsk', 'skills', '_brain-filing-rules.md'), 'shared rules\n', 'utf8');

    // 3. Switch to --resolver-only
    const rSwitch = install(src, ['--harness', 'claude-code', '--resolver-only', '--level', '2', '--yes'], env);
    expect(rSwitch.status, rSwitch.out).toBe(0);
    // Copy-paste proof command printed on stdout
    expect(rSwitch.out).toContain('gskills skills resolve --text "make a QR code" --harness claude-code --catalog claude-code-user');

    // Plugin edit was backed up before detaching plugin
    const keptDirs = fs.readdirSync(env.HOME).filter((n) => n.startsWith('gskills-kept-'));
    expect(keptDirs.length).toBeGreaterThanOrEqual(1);
    const backedUp = path.join(env.HOME, keptDirs[0], 'claude-marketplace', 'plugins', 'gsk', 'skills', 'fixture-plain-helper', 'USER_NOTE.txt');
    expect(fs.existsSync(backedUp)).toBe(true);
    expect(fs.readFileSync(backedUp, 'utf8')).toBe('user-plugin-edit-preserve-me\n');
    expect(fs.existsSync(path.join(env.HOME, keptDirs[0], 'claude-marketplace', 'plugins', 'gsk', 'skills', '_brain-filing-rules.md'))).toBe(false);

    // Plugin detached cleanly and claude-code-user catalog built
    expect(fs.existsSync(paths.marketplace)).toBe(false);
    const installedPlugins = readJson(path.join(paths.claude, 'plugins', 'installed_plugins.json'), { plugins: {} });
    expect(installedPlugins.plugins?.['gsk@gsk-local']).toBeUndefined();
    expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'claude-code-user', 'index.bin'))).toBe(true);
    expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'claude-code-plugins'))).toBe(false);
    expect(readJson(paths.claudeSettings).enabledPlugins?.['gsk@gsk-local']).toBeUndefined();

    const stRo = readJson(paths.state);
    expect(stRo.harnesses['claude-code'].resolver_only).toBe(true);
    expect(stRo.harnesses['claude-code'].catalog).toBe('claude-code-user');
    expect(typeof stRo.harnesses['claude-code'].resolver_only_since).toBe('string');
  });

  test('switches cleanly between plugin and --resolver-only in both directions with Guardrail #5 hook preservation and green status/doctor', () => {
    const root = testDir('t16-claude-roundtrip');
    const env = makeHarnessEnv(root, { claude: true });
    const src = makeStandaloneSource(root, 't16-roundtrip');
    const paths = gskillsPaths(env);

    // 1. Default plugin install + foreign hook inside PostToolUse matcher "Skill" (Guardrail #5)
    const rDefault = install(src, ['--harness', 'claude-code', '--level', '2', '--yes'], env);
    expect(rDefault.status, rDefault.out).toBe(0);

    const settingsBefore = readJson(paths.claudeSettings);
    const skillGroup = settingsBefore.hooks.PostToolUse.find((g) => g.matcher === 'Skill');
    expect(skillGroup).toBeTruthy();
    skillGroup.hooks.push({ type: 'command', command: 'echo foreign-skill-hook' });
    writeJson(paths.claudeSettings, settingsBefore);

    // 2. Forward switch to --resolver-only
    const rSwitch = install(src, ['--harness', 'claude-code', '--resolver-only', '--level', '2', '--yes'], env);
    expect(rSwitch.status, rSwitch.out).toBe(0);

    expect(fs.existsSync(paths.marketplace)).toBe(false);
    const installedPlugins = readJson(path.join(paths.claude, 'plugins', 'installed_plugins.json'), { plugins: {} });
    expect(installedPlugins.plugins?.['gsk@gsk-local']).toBeUndefined();
    expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'claude-code-user', 'index.bin'))).toBe(true);
    expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'claude-code-plugins'))).toBe(false);

    // Round-2 Guardrail #5: gskills moved to Read|Skill while foreign hook remained untouched in Skill
    const settingsAfter = readJson(paths.claudeSettings);
    expect(settingsAfter.enabledPlugins?.['gsk@gsk-local']).toBeUndefined();
    const readSkillGroup = settingsAfter.hooks.PostToolUse.find((g) => g.matcher === 'Read|Skill');
    const preservedForeignGroup = settingsAfter.hooks.PostToolUse.find((g) => g.matcher === 'Skill');
    expect(readSkillGroup).toBeTruthy();
    expect(readSkillGroup.hooks.some((h) => String(h.command).includes('gskills-hook.mjs'))).toBe(true);
    expect(preservedForeignGroup).toBeTruthy();
    expect(preservedForeignGroup.hooks.some((h) => h.command === 'echo foreign-skill-hook')).toBe(true);
    expect(preservedForeignGroup.hooks.some((h) => String(h.command).includes('gskills-hook.mjs'))).toBe(false);

    const stRo = readJson(paths.state);
    expect(stRo.harnesses['claude-code'].resolver_only).toBe(true);
    expect(stRo.harnesses['claude-code'].catalog).toBe('claude-code-user');
    expect(typeof stRo.harnesses['claude-code'].resolver_only_since).toBe('string');

    // Status and doctor are green; claude_plugin doctor is mode-gated; shadow probe passes
    const stCmd = gskills(['status', '--json'], env);
    expect(stCmd.status).toBe(0);
    const stJson = JSON.parse(stCmd.stdout);
    expect(stJson.harnesses['claude-code'].resolver_only).toBe(true);
    expect(stJson.harnesses['claude-code'].catalog).toBe('claude-code-user');
    expect(stJson.harnesses['claude-code'].index_fresh).toBe(true);
    expect(stJson.harnesses['claude-code'].hooks_wired).toBe(true);
    expect(stJson.harnesses['claude-code'].delivery_verified).toBe(true);
    expect(stJson.harnesses['claude-code'].migration_offer).toBeUndefined();

    const docCmd = gskills(['doctor', '--json'], env);
    expect(docCmd.status, docCmd.stdout).toBe(0);
    const docJson = JSON.parse(docCmd.stdout);
    expect(docJson.doctor.status).toBe('ok');
    expect(docJson.doctor.claude_plugin).toBeUndefined();
    expect(docJson.doctor.resolver_health['claude-code'].status).toBe('ok');
    expect(docJson.doctor.resolver_health['claude-code'].shadow_probe.ok).toBe(true);

    // 3. Add a foreign hook inside Read|Skill, then reverse switch back to plugin mode (--no-resolver-only)
    const settingsPreRev = readJson(paths.claudeSettings);
    const rsGroup = settingsPreRev.hooks.PostToolUse.find((g) => g.matcher === 'Read|Skill');
    expect(rsGroup).toBeTruthy();
    rsGroup.hooks.push({ type: 'command', command: 'echo foreign-read-skill-hook' });
    writeJson(paths.claudeSettings, settingsPreRev);

    const rReverse = install(src, ['--harness', 'claude-code', '--no-resolver-only', '--yes'], env);
    expect(rReverse.status, rReverse.out).toBe(0);

    const stRev = readJson(paths.state);
    expect(stRev.harnesses['claude-code'].resolver_only).toBe(false);
    expect(fs.existsSync(paths.marketplace)).toBe(true);
    expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'claude-code-user'))).toBe(false);

    // Guardrail #5 reverse direction: foreign hook in Read|Skill stays in Read|Skill, gskills returns to Skill
    const settingsRev = readJson(paths.claudeSettings);
    const revSkillHooks = settingsRev.hooks.PostToolUse.filter((g) => g.matcher === 'Skill').flatMap((g) => g.hooks ?? []);
    const revReadSkillHooks = settingsRev.hooks.PostToolUse.filter((g) => g.matcher === 'Read|Skill').flatMap((g) => g.hooks ?? []);
    expect(revSkillHooks.some((h) => String(h.command).includes('gskills-hook.mjs'))).toBe(true);
    expect(revSkillHooks.some((h) => h.command === 'echo foreign-skill-hook')).toBe(true);
    expect(revReadSkillHooks.some((h) => h.command === 'echo foreign-read-skill-hook')).toBe(true);
    expect(revReadSkillHooks.some((h) => String(h.command).includes('gskills-hook.mjs'))).toBe(false);

    const docRev = gskills(['doctor', '--json'], env);
    expect(docRev.status, docRev.stdout).toBe(0);
  });

  test('resolves path-routed + composed skills with Read dormancy, catches late GBrain conflict, and recovers on --no-resolver-only', () => {
    const root = testDir('t16-claude-resolve-conflict');
    const env = makeHarnessEnv(root, { claude: true });
    const src = makeStandaloneSource(root, 't16-resolve', { withCompose: true });
    const paths = gskillsPaths(env);

    const rInstall = install(src, ['--harness', 'claude-code', '--resolver-only', '--level', '2', '--yes'], env);
    expect(rInstall.status, rInstall.out).toBe(0);

    // 1. Path-routed resolution + composable skill expansion + Read dormancy (0 Skill tool leaks)
    const hookScript = path.join(paths.app, 'hooks', 'gskills-hook.mjs');
    const promptRes = run(
      bun(),
      ['--no-env-file', '--config=/dev/null', hookScript, 'user-prompt', '--harness', 'claude-code'],
      env,
      {
        input: JSON.stringify({
          session_id: 't16-sess-1',
          prompt: 'Please generate a QR poster report',
          cwd: root,
        }),
      },
    );
    expect(promptRes.status).toBe(0);
    const promptOut = JSON.parse(promptRes.stdout);
    const injected = promptOut.hookSpecificOutput?.additionalContext ?? '';
    expect(injected).toContain('fixture-compose-parent');
    expect(injected).toContain('fixture-compose-leaf');
    expect(injected).toContain(path.join(paths.skills, 'fixture-compose-parent', 'SKILL.md'));
    expect(injected).toContain('Read');
    expect(injected).not.toContain('gsk:');
    expect(injected).not.toMatch(/\bSkill\b/);

    // PostToolUse Read records activation and suppresses duplicate suggestion on next turn
    waitForLockFree(path.join(paths.gskills, 'skill-surfaced.json.lock'));
    const postRes = run(
      bun(),
      ['--no-env-file', '--config=/dev/null', hookScript, 'post-tool-use', '--harness', 'claude-code'],
      env,
      {
        input: JSON.stringify({
          session_id: 't16-sess-1',
          tool_name: 'Read',
          tool_input: { file_path: path.join(paths.skills, 'fixture-compose-parent', 'SKILL.md') },
          cwd: root,
        }),
      },
    );
    expect(postRes.status).toBe(0);
    const actDoc = readJson(path.join(paths.gskills, 'skill-activated.json'), null);
    expect(actDoc?.harnesses?.['claude-code']?.last).toBeTruthy();
    expect(actDoc?.skills?.['fixture-compose-parent']?.days).toBeGreaterThanOrEqual(1);

    // 2. Late GBrain Claude hook triggers yielded_no_plugin AND nonzero doctor error GSKILLS_DOCTOR_CLAUDE_GBRAIN_CONFLICT
    const settingsWithGbrain = readJson(paths.claudeSettings);
    settingsWithGbrain.hooks.UserPromptSubmit.push({
      hooks: [{ type: 'command', command: 'gbrain skills resolve --harness claude-code' }],
    });
    writeJson(paths.claudeSettings, settingsWithGbrain);

    const yieldRes = run(
      bun(),
      ['--no-env-file', '--config=/dev/null', hookScript, 'user-prompt', '--harness', 'claude-code'],
      env,
      {
        input: JSON.stringify({
          session_id: 't16-sess-2',
          prompt: 'Please generate a QR poster report',
          cwd: root,
        }),
      },
    );
    expect(yieldRes.status).toBe(0);
    expect(yieldRes.stdout || '').not.toContain('<relevant_skills>');

    const logDir = path.join(paths.gskills, 'skill-index', 'logs');
    const claudeLogs = fs.existsSync(logDir)
      ? fs.readdirSync(logDir).filter((f) => f.startsWith('claude-code-') && f.endsWith('.jsonl'))
      : [];
    expect(claudeLogs.length).toBeGreaterThanOrEqual(1);
    const logContent = claudeLogs.map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')).join('\n');
    expect(logContent).toContain('yielded_no_plugin');

    const conflictDoc = gskills(['doctor', '--json'], env);
    expect(conflictDoc.status).toBe(1);
    const conflictJson = JSON.parse(conflictDoc.stdout);
    expect(conflictJson.doctor.status).toBe('mismatch');
    expect(conflictJson.doctor.code).toBe('GSKILLS_DOCTOR_CLAUDE_GBRAIN_CONFLICT');
    expect(conflictJson.doctor.resolver_health['claude-code'].log_stats_24h.yielded_no_plugin).toBeGreaterThanOrEqual(1);

    // Install with --resolver-only while GBrain Claude hook is active fails closed
    const failGbrainInstall = install(src, ['--harness', 'claude-code', '--resolver-only', '--yes'], env);
    expect(failGbrainInstall.status).not.toBe(0);
    expect(failGbrainInstall.out).toContain('GSKILLS_USAGE');
    expect(failGbrainInstall.out).toContain('GBrain owns hooks');

    // 3. Removing the injected GBrain hook and switching back to plugin mode clears the conflict cleanly
    const settingsClean = readJson(paths.claudeSettings);
    settingsClean.hooks.UserPromptSubmit = settingsClean.hooks.UserPromptSubmit.filter(
      (g) => !(g.hooks ?? []).some((h) => String(h.command).includes('gbrain skills resolve')),
    );
    writeJson(paths.claudeSettings, settingsClean);

    const rRecover = install(src, ['--harness', 'claude-code', '--no-resolver-only', '--yes'], env);
    expect(rRecover.status, rRecover.out).toBe(0);
    expect(readJson(paths.state).harnesses['claude-code'].resolver_only).toBe(false);
    expect(fs.existsSync(paths.marketplace)).toBe(true);
    expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'claude-code-user'))).toBe(false);

    const docRecover = gskills(['doctor', '--json'], env);
    expect(docRecover.status, docRecover.stdout).toBe(0);
  });

  test('scoped partial uninstall on resolver-only Claude Code removes hooks and claude-code-user while retaining GSKILLS_HOME', () => {
    const root = testDir('t16-claude-partial-uninstall');
    const env = makeHarnessEnv(root, { claude: true });
    const src = makeStandaloneSource(root, 't16-un');
    const paths = gskillsPaths(env);

    const r1 = install(src, ['--harness', 'claude-code', '--resolver-only', '--yes'], env);
    expect(r1.status, r1.out).toBe(0);

    const u1 = gskills(['uninstall', '--harness', 'claude-code', '--yes'], env);
    expect(u1.status, u1.out).toBe(0);
    expect(fs.existsSync(paths.gskills)).toBe(true);
    expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'claude-code-user'))).toBe(false);
    const stAfter = readJson(paths.state);
    expect(stAfter.harnesses['claude-code']).toBeUndefined();
    expect(stAfter.all_harnesses_detached).toBe(true);
  });
});

describe('T17: Muse Code --resolver-only closed-schema validator, plugin detach, CAS rollback, scoping, and real-binary fixture', () => {
  test('closed-schema validator fails closed with GSKILLS_MUSE_SETTINGS_UNSUPPORTED on schema_version != 1, malformed JSON, and unknown top-level keys', () => {
    const root = testDir('t17-muse-closed-schema');
    const env = makeHarnessEnv(root, { muse: true });
    const src = makeStandaloneSource(root, 't17-schema');
    const paths = gskillsPaths(env);
    fs.mkdirSync(path.dirname(paths.museSettings), { recursive: true });

    const cases = [
      { label: 'schema_version 2', content: JSON.stringify({ schema_version: 2, hooks: {} }) + '\n' },
      { label: 'malformed JSON', content: '{not-valid-json' },
      { label: 'non-object root', content: '[]\n' },
      { label: 'non-object hooks', content: JSON.stringify({ schema_version: 1, hooks: [] }) + '\n' },
    ];

    for (const c of cases) {
      fs.writeFileSync(paths.museSettings, c.content, 'utf8');
      const r = install(src, ['--harness', 'muse', '--resolver-only', '--yes'], env);
      expect(r.status, c.label).not.toBe(0);
      expect(r.out, c.label).toContain('GSKILLS_MUSE_SETTINGS_UNSUPPORTED');
      expect(fs.readFileSync(paths.museSettings, 'utf8'), c.label).toBe(c.content);
      expect(fs.existsSync(paths.state), c.label).toBe(false);
    }
  });

  test('switches Muse from plugin mode to --resolver-only (detaching plugin, strict v1 schema, delivery_verified false, refreshPluginHosts noop) and reverses cleanly', () => {
    const root = testDir('t17-muse-lifecycle');
    const env = makeHarnessEnv(root, { muse: true });
    const src = makeStandaloneSource(root, 't17-life');
    const paths = gskillsPaths(env);

    // 1. Default Muse plugin install
    const rDef = install(src, ['--harness', 'muse', '--yes'], env);
    expect(rDef.status, rDef.out).toBe(0);
    const museInstalledFile = path.join(env.XDG_DATA_HOME, 'muse', 'plugins', 'installed.json');
    expect(readJson(museInstalledFile).plugins.gsk).toBeTruthy();
    expect(readJson(paths.state).harnesses.muse.resolver_only).toBe(false);

    const statusDef = JSON.parse(gskills(['status', '--json'], env).stdout);
    expect(statusDef.harnesses.muse.migration_offer).toContain('--resolver-only');

    // Pre-seed a valid user hook in settings.json to verify preservation
    fs.mkdirSync(path.dirname(paths.museSettings), { recursive: true });
    writeJson(paths.museSettings, {
      schema_version: 1,
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo user-muse-hook', timeout: 5 }] }],
      },
    });

    // 2. Switch to --resolver-only
    const rRo = install(src, ['--harness', 'muse', '--resolver-only', '--yes'], env);
    expect(rRo.status, rRo.out).toBe(0);
    expect(rRo.out).toContain('gskills skills resolve --text "make a QR code" --harness muse --catalog muse-user');

    // Plugin detached cleanly
    expect(readJson(museInstalledFile, { plugins: {} }).plugins?.gsk).toBeUndefined();
    expect(fs.existsSync(path.join(paths.gskills, 'plugins', 'muse', 'gsk'))).toBe(false);

    // Closed-schema v1 validation on written ~/.config/muse/settings.json
    const mSet = readJson(paths.museSettings);
    expect(Object.keys(mSet).sort()).toEqual(['hooks', 'schema_version']);
    expect(mSet.schema_version).toBe(1);
    expect(mSet.hooks.SessionStart.some((g) => (g.hooks ?? []).some((h) => h.command === 'echo user-muse-hook'))).toBe(true);
    for (const ev of ['SessionStart', 'UserPromptSubmit', 'PostToolUse']) {
      const groups = mSet.hooks[ev];
      expect(Array.isArray(groups)).toBe(true);
      const ownedGroup = groups.find((g) => (g.hooks ?? []).some((h) => String(h.command).includes('gskills-hook.mjs')));
      expect(ownedGroup, ev).toBeTruthy();
      if (ev === 'PostToolUse') {
        expect(ownedGroup.matcher).toBe('Read|read_file');
      } else {
        expect(Object.hasOwn(ownedGroup, 'matcher')).toBe(false);
      }
      for (const h of ownedGroup.hooks) {
        expect(Object.hasOwn(h, '_gskills')).toBe(false);
        expect(Object.keys(h).sort()).toEqual(['command', 'timeout', 'type']);
        expect(h.type).toBe('command');
        expect(Number.isInteger(h.timeout) && h.timeout > 0).toBe(true);
      }
    }

    // State, status, and doctor reflect resolver_only + delivery_verified: false
    const stRo = readJson(paths.state);
    expect(stRo.harnesses.muse.resolver_only).toBe(true);
    expect(stRo.harnesses.muse.catalog).toBe('muse-user');
    expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'muse-user', 'index.bin'))).toBe(true);

    const statusRo = JSON.parse(gskills(['status', '--json'], env).stdout);
    expect(statusRo.harnesses.muse.resolver_only).toBe(true);
    expect(statusRo.harnesses.muse.catalog).toBe('muse-user');
    expect(statusRo.harnesses.muse.index_fresh).toBe(true);
    expect(statusRo.harnesses.muse.hooks_wired).toBe(true);
    expect(statusRo.harnesses.muse.delivery_verified).toBe(false);

    const docRo = gskills(['doctor', '--json'], env);
    expect(docRo.status, docRo.stdout).toBe(0);
    const docRoJson = JSON.parse(docRo.stdout);
    expect(docRoJson.doctor.status).toBe('ok');
    expect(docRoJson.doctor.plugin_hosts.muse.status).toBe('ok');
    expect(docRoJson.doctor.plugin_hosts.muse.mode).toBe('resolver-only');
    expect(docRoJson.doctor.plugin_hosts.muse.resolver_only).toBe(true);
    expect(docRoJson.doctor.resolver_health.muse.status).toBe('ok');
    expect(docRoJson.doctor.resolver_health.muse.shadow_probe.ok).toBe(true);

    // refreshPluginHosts MUST NOT reinstall the detached Muse plugin
    const refreshed = refreshPluginHosts(paths, stRo, env);
    expect(refreshed.muse).toBeUndefined();
    expect(readJson(museInstalledFile, { plugins: {} }).plugins?.gsk).toBeUndefined();

    // Hooks emit path-routed read_file/Read (0 Skill leaks) and PostToolUse tracks read_file
    const hookScript = path.join(paths.app, 'hooks', 'gskills-hook.mjs');
    const promptRes = run(
      bun(),
      ['--no-env-file', '--config=/dev/null', hookScript, 'user-prompt', '--harness', 'muse'],
      env,
      { input: JSON.stringify({ session_id: 't17-sess-1', prompt: 'run fixture-plain-helper now', cwd: root }) },
    );
    expect(promptRes.status).toBe(0);
    const promptOut = JSON.parse(promptRes.stdout);
    const ctx = promptOut.hookSpecificOutput?.additionalContext ?? '';
    expect(ctx).toContain('fixture-plain-helper');
    expect(ctx).toContain(path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md'));
    expect(ctx).not.toMatch(/\bSkill\b/);

    waitForLockFree(path.join(paths.gskills, 'skill-surfaced.json.lock'));
    const postRes = run(
      bun(),
      ['--no-env-file', '--config=/dev/null', hookScript, 'post-tool-use', '--harness', 'muse'],
      env,
      {
        input: JSON.stringify({
          session_id: 't17-sess-1',
          tool_name: 'read_file',
          tool_input: { path: path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md') },
          cwd: root,
        }),
      },
    );
    expect(postRes.status).toBe(0);
    const actDoc = readJson(path.join(paths.gskills, 'skill-activated.json'), null);
    expect(actDoc?.harnesses?.muse?.last).toBeTruthy();
    expect(actDoc?.skills?.['fixture-plain-helper']?.days).toBeGreaterThanOrEqual(1);

    // 3. Reverse switch (--no-resolver-only) removes Muse hooks, deletes muse-user, reinstalls plugin gsk
    const rRev = install(src, ['--harness', 'muse', '--no-resolver-only', '--yes'], env);
    expect(rRev.status, rRev.out).toBe(0);
    expect(readJson(paths.state).harnesses.muse.resolver_only).toBe(false);
    expect(readJson(museInstalledFile).plugins.gsk).toBeTruthy();
    expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'muse-user'))).toBe(false);
    const mSetAfter = readJson(paths.museSettings);
    expect(JSON.stringify(mSetAfter)).not.toContain('gskills-hook.mjs');
    expect(JSON.stringify(mSetAfter)).toContain('echo user-muse-hook');
  });

  test('CAS json_hooks rollback on Muse preserves concurrent foreign edits and comma-scoped mixed flags toggle harnesses independently', () => {
    const root = testDir('t17-muse-cas-and-scope');
    const env = makeHarnessEnv(root, { claude: true, muse: true });
    const src = makeStandaloneSource(root, 't17-scope');
    const paths = gskillsPaths(env);

    // Scoped install: --resolver-only=muse keeps claude-code in plugin mode
    const rScoped = install(src, ['--harness', 'claude-code,muse', '--resolver-only=muse', '--yes'], env);
    expect(rScoped.status, rScoped.out).toBe(0);
    const st1 = readJson(paths.state);
    expect(st1.harnesses['claude-code'].resolver_only).toBe(false);
    expect(st1.harnesses.muse.resolver_only).toBe(true);

    // Add a concurrent foreign hook to Muse settings.json after install, then rollback
    const curMuse = readJson(paths.museSettings);
    curMuse.hooks.SessionStart.push({ hooks: [{ type: 'command', command: 'echo concurrent-foreign-hook', timeout: 5 }] });
    writeJson(paths.museSettings, curMuse);

    const rb = gskills(['rollback'], env);
    expect(rb.status, rb.out).toBe(0);
    const rolledMuse = readJson(paths.museSettings);
    expect(JSON.stringify(rolledMuse)).toContain('echo concurrent-foreign-hook');
    expect(JSON.stringify(rolledMuse)).not.toContain('gskills-hook.mjs');

    // Fresh install again and swap modes with mixed flags in one command
    const r2 = install(src, ['--harness', 'claude-code,muse', '--resolver-only=muse', '--yes'], env);
    expect(r2.status, r2.out).toBe(0);
    const rSwap = install(src, ['--harness', 'claude-code,muse', '--resolver-only=claude-code', '--no-resolver-only=muse', '--yes'], env);
    expect(rSwap.status, rSwap.out).toBe(0);
    const stSwap = readJson(paths.state);
    expect(stSwap.harnesses['claude-code'].resolver_only).toBe(true);
    expect(stSwap.harnesses.muse.resolver_only).toBe(false);
    expect(fs.existsSync(paths.marketplace)).toBe(false);
    expect(readJson(path.join(env.XDG_DATA_HOME, 'muse', 'plugins', 'installed.json')).plugins.gsk).toBeTruthy();
  });

  test('interrupted mixed-scope --resume preserves both --resolver-only and --no-resolver-only scopes and dropped Muse retains pending_detach on hook removal failure', () => {
    const root = testDir('t17-resume-and-pending-detach');
    const env = makeHarnessEnv(root, { claude: true, muse: true });
    const src = makeStandaloneSource(root, 't17-res');
    const paths = gskillsPaths(env);

    // 1. Start with claude-code plugin + muse resolver-only
    const rInit = install(src, ['--harness', 'claude-code,muse', '--resolver-only=muse', '--yes'], env);
    expect(rInit.status, rInit.out).toBe(0);
    expect(readJson(paths.state).harnesses['claude-code'].resolver_only).toBe(false);
    expect(readJson(paths.state).harnesses.muse.resolver_only).toBe(true);

    // Simulate an install interrupted after recording mixed scopes (--resolver-only=claude-code --no-resolver-only=muse)
    const jDoc = readJson(paths.journal);
    jDoc.status = 'failed';
    jDoc.steps = [];
    jDoc.argv = ['--harness', 'claude-code,muse', '--resolver-only=claude-code', '--no-resolver-only=muse', '--yes'];
    writeJson(paths.journal, jDoc, 0o600);

    // Plain --resume must preserve BOTH scopes: claude-code -> resolver-only AND muse -> plugin
    const rResumed = install(src, ['--resume', '--yes'], env);
    expect(rResumed.status, rResumed.out).toBe(0);
    const stResumed = readJson(paths.state);
    expect(stResumed.harnesses['claude-code'].resolver_only).toBe(true);
    expect(stResumed.harnesses.muse.resolver_only).toBe(false);
    expect(readJson(path.join(env.XDG_DATA_HOME, 'muse', 'plugins', 'installed.json')).plugins.gsk).toBeTruthy();

    // 1b. Scoped CLI override on --resume over a saved bare --no-resolver-only expands cleanly without throwing
    const rBothRo = install(src, ['--harness', 'claude-code,muse', '--resolver-only', '--yes'], env);
    expect(rBothRo.status, rBothRo.out).toBe(0);
    const jDoc2 = readJson(paths.journal);
    jDoc2.status = 'failed';
    jDoc2.steps = [];
    jDoc2.argv = ['--harness', 'claude-code,muse', '--no-resolver-only', '--yes'];
    writeJson(paths.journal, jDoc2, 0o600);
    const rScopedOverride = install(src, ['--resume', '--resolver-only=claude-code', '--yes'], env);
    expect(rScopedOverride.status, rScopedOverride.out).toBe(0);
    const stOverride = readJson(paths.state);
    expect(stOverride.harnesses['claude-code'].resolver_only).toBe(true);
    expect(stOverride.harnesses.muse.resolver_only).toBe(false);

    // 2. Switch Muse back to resolver-only, corrupt settings.json, and drop Muse via --harness claude-code
    const rMuseRo = install(src, ['--harness', 'claude-code,muse', '--resolver-only=claude-code,muse', '--yes'], env);
    expect(rMuseRo.status, rMuseRo.out).toBe(0);
    const savedMuseSettings = fs.readFileSync(paths.museSettings, 'utf8');
    fs.writeFileSync(paths.museSettings, '{broken-json', 'utf8');

    const rDrop = install(src, ['--harness', 'claude-code', '--yes'], env);
    expect(rDrop.status, rDrop.out).toBe(0);
    const stDropped = readJson(paths.state);
    expect(stDropped.harnesses.muse).toBeUndefined();
    expect(stDropped.pending_detach?.muse?.pending_hooks).toBe(true);
    expect(stDropped.pending_detach?.muse?.resolver_only).toBe(true);
    expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'muse-user'))).toBe(true);

    // Repair settings.json and run scoped uninstall --harness muse --yes to clean up surviving hooks
    fs.writeFileSync(paths.museSettings, savedMuseSettings, 'utf8');
    const rClean = gskills(['uninstall', '--harness', 'muse', '--yes'], env);
    expect(rClean.status, rClean.out).toBe(0);
    expect(JSON.stringify(readJson(paths.museSettings))).not.toContain('gskills-hook.mjs');
    expect(readJson(paths.state).pending_detach?.muse).toBeUndefined();
  }, 20_000);

  test('redacted real-muse closed-schema smoke fixture passes CI validation and absent muse binary skips cleanly', () => {
    const fixture = readJson(MUSE_SMOKE_FIXTURE);
    const check = validateMuseSettingsSmokeResult(fixture);
    expect(check.ok, check.issues.join('; ')).toBe(true);
    expect(fixture.skipped).toBe(false);
    expect(fixture.probes.valid_v1_generated.session_start_hook_fired).toBe(true);
    expect(fixture.probes.valid_v1_generated.user_prompt_hook_fired).toBe(true);
    expect(fixture.probes.unknown_handler_field_rejected.matched_warning).toBe(true);
    expect(fixture.probes.unknown_top_level_key_warned.matched_warning).toBe(true);
    expect(fixture.probes.schema_version_2_rejected.matched_error).toBe(true);
    expect(fixture.probes.malformed_json_rejected.matched_error).toBe(true);

    // Absent binary skips cleanly, fails closed unless allowSkipped is opted in
    const skipped = runMuseSettingsSmoke({ museBin: path.join(REPO, '__nonexistent_muse_binary__'), env: { PATH: '' } });
    expect(skipped.skipped).toBe(true);
    expect(skipped.ok).toBe(true);
    expect(validateMuseSettingsSmokeResult(skipped).ok).toBe(false);
    expect(validateMuseSettingsSmokeResult(skipped, { allowSkipped: true }).ok).toBe(true);

    // If a real muse binary is supplied via MUSE_BIN (local dev / smoke runner), exercise it live too
    if (process.env.MUSE_BIN && fs.existsSync(process.env.MUSE_BIN)) {
      const live = runMuseSettingsSmoke({ museBin: process.env.MUSE_BIN });
      expect(live.skipped).toBe(false);
      expect(live.ok).toBe(true);
      expect(validateMuseSettingsSmokeResult(live).ok).toBe(true);
    }
  });

  test('Pass 1 regressions: no secret leak in GBrain hook error, multi-home detach safety, quiet sync preservation, Muse recovery on v2 settings, followed Claude path, and migration offer gating', () => {
    // 1. GBrain Claude hook conflict never leaks raw shell command in stderr or JSON context
    const rSecret = testDir('p1-gbrain-hook-redact');
    const envSecret = makeHarnessEnv(rSecret, { claude: true });
    const srcSecret = makeStandaloneSource(rSecret, 'p1-sec');
    const pSecret = gskillsPaths(envSecret);
    fs.mkdirSync(path.dirname(pSecret.claudeSettings), { recursive: true });
    const secretToken = 'CANARY_INLINE_SECRET_VALUE_98765';
    writeJson(pSecret.claudeSettings, {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'API_KEY=' + secretToken + ' gbrain hook user-prompt' }] }],
      },
    });
    const rRefused = install(srcSecret, ['--harness', 'claude-code', '--resolver-only', '--json', '--yes'], envSecret);
    expect(rRefused.status).not.toBe(0);
    expect(rRefused.out).not.toContain(secretToken);
    expect(rRefused.out).toContain('UserPromptSubmit');
    expect(legacyMigrationOffer('claude-code', { version: '2.1.0', resolver_only: false }, { paths: pSecret })).toBeNull();
    expect(legacyMigrationOffer('claude-code', { version: '2.1.0', resolver_only: false }, { state: { install_profile: 'gbrain' } })).toBeNull();

    // 2. Multi-home Claude detach does not unregister another GSKILLS_HOME's plugin
    const rMulti = testDir('p1-claude-multihome');
    const envHomeA = makeHarnessEnv(rMulti, { claude: true, extraEnv: { GSKILLS_HOME: path.join(rMulti, 'home-a') } });
    const envHomeB = { ...envHomeA, GSKILLS_HOME: path.join(rMulti, 'home-b') };
    const srcMulti = makeStandaloneSource(rMulti, 'p1-multi');
    const pA = gskillsPaths(envHomeA);
    const pB = gskillsPaths(envHomeB);
    expect(install(srcMulti, ['--harness', 'claude-code', '--yes'], envHomeA).status).toBe(0);
    expect(readJson(path.join(pA.claudePlugins, 'known_marketplaces.json'))['gsk-local'].installLocation).toBe(pA.marketplace);
    // Home B installs Claude --resolver-only sharing ~/.claude — must NOT unregister Home A's gsk@gsk-local
    const rB = install(srcMulti, ['--harness', 'claude-code', '--resolver-only', '--yes'], envHomeB);
    expect(rB.status, rB.out).toBe(0);
    expect(readJson(path.join(pA.claudePlugins, 'installed_plugins.json')).plugins['gsk@gsk-local']).toBeTruthy();
    expect(fs.existsSync(pB.marketplace)).toBe(false);

    // 3. Quiet unattended sync preserves Claude resolver_only when an external GBrain hook appears
    const rQuiet = testDir('p1-claude-quiet-sync');
    const envQuiet = makeHarnessEnv(rQuiet, { claude: true });
    const srcQuiet = makeStandaloneSource(rQuiet, 'p1-quiet');
    const pQuiet = gskillsPaths(envQuiet);
    expect(install(srcQuiet, ['--harness', 'claude-code', '--resolver-only', '--yes'], envQuiet).status).toBe(0);
    const qSet = readJson(pQuiet.claudeSettings);
    qSet.hooks.UserPromptSubmit.push({ hooks: [{ type: 'command', command: 'gbrain skills resolve --harness claude-code' }] });
    writeJson(pQuiet.claudeSettings, qSet);
    const rSync = install(srcQuiet, ['--harness', 'claude-code', '--yes', '--quiet'], envQuiet);
    expect(rSync.status, rSync.out).toBe(0);
    expect(readJson(pQuiet.state).harnesses['claude-code'].resolver_only).toBe(true);

    // 4. Muse --no-resolver-only recovers cleanly even when settings.json has unsupported schema_version: 2
    const rMuseRec = testDir('p1-muse-v2-recover');
    const envMuseRec = makeHarnessEnv(rMuseRec, { muse: true });
    const srcMuseRec = makeStandaloneSource(rMuseRec, 'p1-muse-rec');
    const pMuseRec = gskillsPaths(envMuseRec);
    expect(install(srcMuseRec, ['--harness', 'muse', '--resolver-only', '--yes'], envMuseRec).status).toBe(0);
    const v2Raw = JSON.stringify({ schema_version: 2, hooks: { FutureHook: [] } }, null, 2) + '\n';
    fs.writeFileSync(pMuseRec.museSettings, v2Raw, 'utf8');
    const rRecover = install(srcMuseRec, ['--harness', 'muse', '--no-resolver-only', '--yes'], envMuseRec);
    expect(rRecover.status, rRecover.out).toBe(0);
    expect(readJson(pMuseRec.state).harnesses.muse.resolver_only).toBe(false);
    expect(fs.readFileSync(pMuseRec.museSettings, 'utf8')).toBe(v2Raw);
    expect(fs.existsSync(path.join(pMuseRec.gskills, 'skill-index', 'muse-user'))).toBe(false);
    expect(readJson(pMuseRec.museInstalled).plugins.gsk).toBeTruthy();

    // 5. standaloneDirs resolves followed Claude Code plugins under fp.market/plugins/<plugin>/skills
    const rFollow = testDir('p1-claude-follow-dirs');
    const envFollow = makeHarnessEnv(rFollow, { claude: true });
    const pFollow = gskillsPaths(envFollow);
    const fp = followPaths(envFollow);
    const pluginSkillsDir = path.join(fp.market, 'plugins', 'acme-pack', 'skills');
    fs.mkdirSync(pluginSkillsDir, { recursive: true });
    writeRecords(fp, {
      schema: 1,
      sources: {
        'acme-pack': {
          identity: 'acme-pack',
          plugin: 'acme-pack',
          harnesses: ['claude-code'],
          destination: { router: null, embedding: null },
        },
      },
      built: {},
    });
    expect(standaloneDirs(pFollow, envFollow, 'claude-code')).toEqual([pFollow.skills, pluginSkillsDir]);

    // 6. claudePluginUserFiles detects edited files outside skills/ inside plugins/gsk/
    const rUser = testDir('p1-claude-plugin-non-skills');
    const envUser = makeHarnessEnv(rUser, { claude: true });
    const srcUser = makeStandaloneSource(rUser, 'p1-user-files');
    const pUser = gskillsPaths(envUser);
    expect(install(srcUser, ['--harness', 'claude-code', '--yes'], envUser).status).toBe(0);
    const customNote = path.join(pUser.marketplace, 'plugins', 'gsk', 'user-notes.txt');
    fs.writeFileSync(customNote, 'keep-me\n', 'utf8');
    const found = claudePluginUserFiles(pUser, readJson(pUser.state));
    expect(found).toContain(path.relative(pUser.gskills, customNote));

    // 7. Multi-home Claude uninstall safety: uninstalling Home B resolver-only must NOT unregister Home A's gsk@gsk-local
    const unB = gskills(['uninstall', '--yes'], envHomeB);
    expect(unB.status, unB.out).toBe(0);
    expect(readJson(path.join(pA.claudePlugins, 'installed_plugins.json')).plugins['gsk@gsk-local']).toBeTruthy();

    // 8. Bare reinstall of Muse resolver-only skips no-op json_hooks op so rollback keeps pre-existing Muse hooks
    const rNoop = testDir('p2-muse-noop-rb');
    const envNoop = makeHarnessEnv(rNoop, { muse: true });
    const srcNoop = makeStandaloneSource(rNoop, 'p2-noop');
    const pNoop = gskillsPaths(envNoop);
    expect(install(srcNoop, ['--harness', 'muse', '--resolver-only', '--yes'], envNoop).status).toBe(0);
    expect(install(srcNoop, ['--harness', 'muse', '--yes'], envNoop).status).toBe(0);
    const noopRb = gskills(['rollback'], envNoop);
    expect(noopRb.status, noopRb.out).toBe(0);
    expect(JSON.stringify(readJson(pNoop.museSettings))).toContain('gskills-hook.mjs');

    // 9. Doctor flags shadow_probe_failed (exit 1) when resolver-only index.bin is corrupted
    const rCorrupt = testDir('p2-doctor-corrupt');
    const envCorrupt = makeHarnessEnv(rCorrupt, { claude: true });
    const srcCorrupt = makeStandaloneSource(rCorrupt, 'p2-corrupt');
    const pCorrupt = gskillsPaths(envCorrupt);
    expect(install(srcCorrupt, ['--harness', 'claude-code', '--resolver-only', '--yes'], envCorrupt).status).toBe(0);
    fs.writeFileSync(path.join(pCorrupt.gskills, 'skill-index', 'claude-code-user', 'index.bin'), 'corrupt-binary-data');
    const docBad = gskills(['doctor', '--json'], envCorrupt);
    expect(docBad.status).not.toBe(0);
    const docBadJson = JSON.parse(docBad.stdout);
    expect(docBadJson.doctor.resolver_health['claude-code'].shadow_probe.ok).toBe(false);
    expect(docBadJson.doctor.resolver_health['claude-code'].problems.some((p) => p.kind === 'shadow_probe_failed')).toBe(true);

    // 10. runMuseSettingsSmoke fails closed when a stub muse binary crashes with SIGSEGV
    const rSig = testDir('p2-muse-signal');
    const badMuse = path.join(rSig, 'muse');
    fs.writeFileSync(badMuse, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Muse Code 1.4.28"; exit 0; fi\nkill -SEGV $$\n', { mode: 0o755 });
    const sigRes = runMuseSettingsSmoke({ museBin: badMuse });
    expect(sigRes.skipped).toBe(false);
    expect(sigRes.ok).toBe(false);
    expect(sigRes.probes.valid_v1_generated.ok).toBe(false);
  }, 20_000);
});
