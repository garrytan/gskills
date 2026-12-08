import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkHermesManagedConfig,
  editHermesConfigFile,
  hermesHookCommand,
  inspectHermesAllowlist,
  isHermesApprovalMtimeFresh,
  inspectHermesConfig,
  inspectHermesConfigText,
  isGskillsHermesHookCommand,
  isSkillResolverCommand,
  recordHermesActivation,
  scanRouterCarriers,
  spliceHermesConfigText,
  updateHermesAllowlist,
} from '@gskills/core/hooks';
import { noteSurfaced, observable, readSurfaced } from '@gskills/core/dormancy';
import { decodeLaneOutput, userCatalogName } from '@gskills/core/hook-lane';
import { BLOCK_TOKEN_CAP, buildSkillIndex, HERMES_PATH_LOAD_LINE, LOAD_LINES, loadLine, renderBlockGroups, resolveSkills } from '@gskills/core/resolver';
import { estimateTokens, renderBlock, suggestionLine } from '../dist/resolver/block.js';
import { shouldDeliverHermesPins } from '../dist/resolver/session.js';
import { runtime as testRuntime } from './runtime.mjs';

function mkTmp(t, label) {
  const dir = mkdtempSync(join(tmpdir(), 'core-hermes-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('hermes-yaml preserves comments, YAML 1.1 scalars, anchors, CRLF, BOM, and non-event hooks keys', (t) => {
  const dir = mkTmp(t, 'yaml-preserve');
  const cfgPath = join(dir, 'config.yaml');
  const initial =
    '\uFEFF# top comment\r\n' +
    'defaults: &base\r\n' +
    '  flag_on: on\r\n' +
    '  flag_no: no\r\n' +
    '  country: NO\r\n' +
    '  timeout: 30\r\n' +
    'profile:\r\n' +
    '  <<: *base\r\n' +
    'skills:\r\n' +
    '  # keep my comment\r\n' +
    '  external_dirs:\r\n' +
    '    - ~/my-skills # user dir\r\n' +
    'hooks:\r\n' +
    '  enabled: true # non-event key\r\n' +
    '  pre_llm_call:\r\n' +
    '    - command: /usr/local/bin/user-hook\r\n' +
    '      timeout: 5\r\n';
  writeFileSync(cfgPath, initial, 'utf8');

  const gskillsDir = join(dir, 'gskills', 'skills');
  const preCmd = hermesHookCommand({ bun: '/usr/bin/bun', app: '/g', home: '/g' }, 'pre-llm-call');
  const postCmd = hermesHookCommand({ bun: '/usr/bin/bun', app: '/g', home: '/g' }, 'post-tool-call');

  const res = editHermesConfigFile(cfgPath, {
    externalDir: { action: 'add', dir: gskillsDir },
    hooks: {
      action: 'set',
      hooks: [
        { event: 'pre_llm_call', command: preCmd, timeout: 10 },
        { event: 'post_tool_call', command: postCmd, timeout: 5 },
      ],
      appDir: '/g',
    },
  }, { hermesHome: dir });

  assert.equal(res.addedExternalDir, true);
  assert.equal(res.hooksAdded.length, 2);

  const after = readFileSync(cfgPath, 'utf8');
  assert.ok(after.startsWith('\uFEFF'), 'BOM preserved');
  assert.ok(after.includes('\r\n'), 'CRLF preserved');
  assert.ok(after.includes('# top comment'), 'top comment preserved');
  assert.ok(after.includes('flag_on: on'), 'YAML 1.1 on preserved');
  assert.ok(after.includes('flag_no: no'), 'YAML 1.1 no preserved');
  assert.ok(after.includes('country: NO'), 'YAML 1.1 NO preserved');
  assert.ok(after.includes('<<: *base'), 'anchor alias preserved');
  assert.ok(after.includes('# keep my comment'), 'skills comment preserved');
  assert.ok(after.includes('enabled: true # non-event key'), 'non-event hooks key preserved');
  assert.ok(after.includes('/usr/local/bin/user-hook'), 'existing user hook preserved');

  const insp = inspectHermesConfig(cfgPath, { hermesHome: dir, appDir: '/g' });
  assert.equal(insp.valid, true);
  assert.equal(insp.externalDirs.length, 2);
  assert.equal(insp.hooks.filter((h) => h.isGskills).length, 2);
  assert.equal(insp.hooks.filter((h) => !h.isGskills).length, 1);

  // Structural remove restores cleanly without disturbing user entries
  editHermesConfigFile(cfgPath, {
    externalDir: { action: 'remove', dir: gskillsDir, ownedValue: res.externalDirValue },
    hooks: {
      action: 'remove',
      ownedTuples: [
        { event: 'pre_llm_call', command: preCmd },
        { event: 'post_tool_call', command: postCmd },
      ],
      appDir: '/g',
    },
  }, { hermesHome: dir });

  const finalInsp = inspectHermesConfig(cfgPath, { hermesHome: dir, appDir: '/g' });
  assert.equal(finalInsp.valid, true);
  assert.equal(finalInsp.externalDirs.length, 1);
  assert.equal(finalInsp.hooks.length, 1);
  assert.equal(finalInsp.hooks[0].command, '/usr/local/bin/user-hook');
  const finalText = readFileSync(cfgPath, 'utf8');
  assert.ok(finalText.includes('enabled: true # non-event key'));
  assert.ok(finalText.includes('flag_on: on'));
});

test('hermes-yaml preserves GBrain turn-rule markers and detects managed overlays', (t) => {
  const dir = mkTmp(t, 'yaml-managed');
  const cfgPath = join(dir, 'config.yaml');
  const text = [
    'model: anthropic/claude-opus-4',
    '# gbrain:turn-rule:begin',
    'hooks:',
    '  pre_llm_call:',
    '    - command: "gbrain skills resolve --harness hermes"',
    '# gbrain:turn-rule:end',
    '',
  ].join('\n');
  writeFileSync(cfgPath, text, 'utf8');

  const insp = inspectHermesConfigText(text, { hermesHome: dir });
  assert.equal(insp.valid, true);
  assert.equal(insp.gbrainMarker.present, true);
  assert.equal(insp.gbrainMarker.damaged, false);
  assert.equal(insp.hooks.some((h) => h.insideGbrainMarker), true);

  // Adding external_dirs in GBrain-split mode preserves markers verbatim
  const spliced = spliceHermesConfigText(text, { externalDir: { action: 'add', dir: '/opt/gskills/skills' } }, { hermesHome: dir });
  assert.ok(spliced.text.includes('# gbrain:turn-rule:begin'));
  assert.ok(spliced.text.includes('# gbrain:turn-rule:end'));
  assert.ok(spliced.text.includes('/opt/gskills/skills'));

  // Managed checks: HERMES_MANAGED env, .managed file, HERMES_MANAGED_DIR
  assert.equal(checkHermesManagedConfig(dir, { env: {} }).managed, false);
  assert.equal(checkHermesManagedConfig(dir, { env: { HERMES_MANAGED: '1' } }).managed, true);
  writeFileSync(join(dir, '.managed'), 'locked\n', 'utf8');
  assert.equal(checkHermesManagedConfig(dir, { env: {} }).managed, true);
  rmSync(join(dir, '.managed'));

  const managedDir = join(dir, 'etc-hermes');
  mkdirSync(managedDir, { recursive: true });
  writeFileSync(join(managedDir, 'config.yaml'), 'hooks:\n  pre_llm_call: []\n', 'utf8');
  const m = checkHermesManagedConfig(dir, { env: { HERMES_MANAGED_DIR: managedDir } });
  assert.equal(m.managed, true);
  assert.ok((m.lockedKeys ?? []).includes('hooks.pre_llm_call'));

  // Malformed managed overlay fails CLOSED (never treated as absent)
  const badManagedDir = join(dir, 'bad-managed');
  mkdirSync(badManagedDir, { recursive: true });
  writeFileSync(join(badManagedDir, 'config.yaml'), 'skills: [unclosed\n', 'utf8');
  assert.equal(checkHermesManagedConfig(dir, { env: { HERMES_MANAGED_DIR: badManagedDir } }).managed, true);

  // Invalid YAML parse error never echoes neighboring credentials/lines
  const secretInsp = inspectHermesConfigText('api_key: SUPER_SECRET_TOKEN_XYZ\nbad: [unclosed\n', { hermesHome: dir });
  assert.equal(secretInsp.valid, false);
  assert.ok(!secretInsp.error.message.includes('SUPER_SECRET_TOKEN_XYZ'), 'error leaked neighboring secret: ' + secretInsp.error.message);

  // skills: null and hooks: ~ headers work cleanly
  const nullSplice = spliceHermesConfigText('skills: null\nhooks: ~\n', {
    externalDir: { action: 'add', dir: '/tmp/null-skills' },
    hooks: { action: 'set', hooks: [{ event: 'pre_llm_call', command: '/usr/bin/bun /a/hooks/gskills-hook.mjs pre-llm-call --harness hermes', timeout: 10 }] },
  }, { hermesHome: dir });
  assert.equal(nullSplice.addedExternalDir, true);
  assert.equal(inspectHermesConfigText(nullSplice.text, { hermesHome: dir }).valid, true);

  // Remove without appDir removes ONLY ownedTuples and leaves another gskills home's hooks untouched
  const cmdA = 'GSKILLS_HOME=/tmp/gskills-a /usr/bin/bun /tmp/gskills-a/app/hooks/gskills-hook.mjs pre-llm-call --harness hermes';
  const cmdB = 'GSKILLS_HOME=/tmp/gskills-b /usr/bin/bun /tmp/gskills-b/app/hooks/gskills-hook.mjs pre-llm-call --harness hermes';
  const twoText = `hooks:\n  pre_llm_call:\n    - command: "${cmdA}"\n      timeout: 10\n    - command: "${cmdB}"\n      timeout: 10\n`;
  const rem = spliceHermesConfigText(twoText, { hooks: { action: 'remove', ownedTuples: [{ event: 'pre_llm_call', command: cmdA }] } }, { hermesHome: dir });
  assert.equal(rem.hooksRemoved.length, 1);
  assert.ok(rem.text.includes('/tmp/gskills-b/app/hooks/gskills-hook.mjs'));

  // YAML merge key <<: *anchor under skills: is refused on add and preserved on remove
  const mergeYaml = 'defaults: &d\n  external_dirs:\n    - /tmp/base\n  disabled: true\nskills:\n  <<: *d\n';
  assert.throws(
    () => spliceHermesConfigText(mergeYaml, { externalDir: { action: 'add', dir: '/tmp/gskills-skills' } }, { hermesHome: dir }),
    (err) => err?.code === 'GSKILLS_HERMES_CONFIG_UNSUPPORTED',
  );
  const mergeWithExt = 'defaults: &d\n  disabled: true\nskills:\n  <<: *d\n  external_dirs:\n    - /tmp/gskills-skills\n';
  const mergeRem = spliceHermesConfigText(mergeWithExt, { externalDir: { action: 'remove', dir: '/tmp/gskills-skills' } }, { hermesHome: dir });
  assert.ok(mergeRem.text.includes('<<: *d'), 'merge key <<: *d must survive uninstall: ' + mergeRem.text);
  assert.ok(!mergeRem.text.includes('/tmp/gskills-skills'));

  // Arbitrary env vars like LD_PRELOAD before bun never count as gskills' own hook
  const ldPreload = 'hooks:\n  pre_llm_call:\n    - command: "env LD_PRELOAD=/tmp/x.so GSKILLS_HOME=/tmp/g /usr/bin/bun /tmp/g/app/hooks/gskills-hook.mjs pre-llm-call --harness hermes"\n';
  const ldInsp = inspectHermesConfigText(ldPreload, { hermesHome: dir });
  assert.equal(ldInsp.hooks[0].isGskills, false);

  // Root-level YAML merge <<: *base supplying skills/hooks is refused instead of shadowing inherited settings
  const rootMergeYaml = 'base: &b\n  skills:\n    disabled: [foo]\n  hooks:\n    pre_tool_call:\n      - command: "echo guard"\n<<: *b\n';
  assert.throws(
    () => spliceHermesConfigText(rootMergeYaml, { externalDir: { action: 'add', dir: '/tmp/gskills-skills' } }, { hermesHome: dir }),
    (err) => err?.code === 'GSKILLS_HERMES_CONFIG_UNSUPPORTED',
  );
  assert.throws(
    () => spliceHermesConfigText(rootMergeYaml, { hooks: { action: 'set', hooks: [{ event: 'pre_llm_call', command: cmdA, timeout: 10 }] } }, { hermesHome: dir }),
    (err) => err?.code === 'GSKILLS_HERMES_CONFIG_UNSUPPORTED',
  );
});

test('hermes-allowlist performs locked RMW in Python flock, respects Hermes schema, and preserves user revocations', (t) => {
  const dir = mkTmp(t, 'allowlist');
  const alPath = join(dir, 'shell-hooks-allowlist.json');
  const scriptPath = join(dir, 'hook.sh');
  writeFileSync(scriptPath, '#!/bin/sh\necho ok\n', 'utf8');
  chmodSync(scriptPath, 0o755);

  const preCmd = 'env GSKILLS_HOME=/g ' + scriptPath + ' pre-llm-call';
  const postCmd = 'env GSKILLS_HOME=/g ' + scriptPath + ' post-tool-call';

  // Seed with user approval in real Hermes schema (NO version key required)
  writeFileSync(alPath, JSON.stringify({
    approvals: [{ event: 'pre_llm_call', command: '/usr/local/bin/user-hook', approved_at: '2026-01-01T00:00:00+00:00', script_mtime: null }],
  }) + '\n', 'utf8');

  const r1 = updateHermesAllowlist(alPath, {
    mode: 'approve',
    approvals: [
      { event: 'pre_llm_call', command: preCmd },
      { event: 'post_tool_call', command: postCmd },
    ],
  });
  assert.equal(r1.added.length, 2);
  assert.equal(r1.revokedByUser.length, 0);
  const doc1 = JSON.parse(readFileSync(alPath, 'utf8'));
  assert.equal('version' in doc1, false, 'never invents required version key');
  assert.equal(doc1.approvals.length, 3);
  const preRec = doc1.approvals.find((a) => a.command === preCmd);
  assert.ok(preRec && typeof preRec.approved_at === 'string' && /(?:Z|\+00:00)$/.test(preRec.approved_at));
  assert.equal(isHermesApprovalMtimeFresh(preRec), true, 'freshly approved hook mtime must validate');

  // Python -I isolation: a hostile shlex.py in cwd or PYTHONPATH must never execute
  const poisonDir = join(dir, 'poison');
  mkdirSync(poisonDir, { recursive: true });
  writeFileSync(join(poisonDir, 'shlex.py'), 'raise RuntimeError("CWD_POISON_EXECUTED")\n', 'utf8');
  const prevCwd = process.cwd();
  process.chdir(poisonDir);
  try {
    const isoRes = updateHermesAllowlist(alPath, { mode: 'approve', approvals: [{ event: 'pre_llm_call', command: preCmd }], dryRun: true }, { env: { ...process.env, PYTHONPATH: poisonDir } });
    assert.equal(isoRes.alreadyPresent.length, 1);
  } finally {
    process.chdir(prevCwd);
  }

  // Simulate user revoking post_tool_call from allowlist, then upgrading gskills
  doc1.approvals = doc1.approvals.filter((a) => a.command !== postCmd);
  writeFileSync(alPath, JSON.stringify(doc1, null, 2) + '\n', 'utf8');

  const preCmdV2 = 'env GSKILLS_HOME=/g ' + scriptPath + ' pre-llm-call --v2';
  const postCmdV2 = 'env GSKILLS_HOME=/g ' + scriptPath + ' post-tool-call --v2';
  const r2 = updateHermesAllowlist(alPath, {
    mode: 'approve',
    isUpgrade: true,
    approvals: [
      { event: 'pre_llm_call', command: preCmdV2 },
      { event: 'post_tool_call', command: postCmdV2 },
    ],
    priorOwned: [
      { event: 'pre_llm_call', command: preCmd },
      { event: 'post_tool_call', command: postCmd },
    ],
    pruneApprovals: [
      { event: 'pre_llm_call', command: preCmd },
      { event: 'post_tool_call', command: postCmd },
    ],
  });
  assert.equal(r2.added.length, 1, 'only pre_llm_call re-approved');
  assert.equal(r2.added[0].event, 'pre_llm_call');
  assert.equal(r2.revokedByUser.length, 1, 'post_tool_call user revocation respected');
  assert.equal(r2.revokedByUser[0].event, 'post_tool_call');

  // --approve-hooks (forceApprove) overrides prior revocation
  const r3 = updateHermesAllowlist(alPath, {
    mode: 'approve',
    isUpgrade: true,
    approvals: [
      { event: 'pre_llm_call', command: preCmdV2 },
      { event: 'post_tool_call', command: postCmdV2 },
    ],
    priorOwned: [
      { event: 'pre_llm_call', command: preCmdV2 },
      { event: 'post_tool_call', command: postCmd },
    ],
    forceApprove: true,
  });
  assert.equal(r3.added.length + r3.alreadyPresent.length, 2);
  assert.equal(r3.revokedByUser.length, 0);

  // Revoke removes ONLY owned entries, preserving user approval
  updateHermesAllowlist(alPath, {
    mode: 'revoke',
    removeApprovals: [
      { event: 'pre_llm_call', command: preCmdV2 },
      { event: 'post_tool_call', command: postCmdV2 },
    ],
  });
  const insp = inspectHermesAllowlist(alPath);
  assert.equal(insp.valid, true);
  assert.equal(insp.approvals.length, 1);
  assert.equal(insp.approvals[0].command, '/usr/local/bin/user-hook');
});

test('lane identity, carriers, dormancy scoping, session LRU, and hook-lane decoder work for hermes', async (t) => {
  const dir = mkTmp(t, 'runtime');
  assert.equal(userCatalogName('hermes'), 'hermes-user');
  assert.equal(observable('hermes'), true);

  // /usr/bin/env and env var stripping in lane-identity
  const cmd = '/usr/bin/env GSKILLS_HOME=/g /usr/bin/bun /g/app/hooks/gskills-hook.mjs pre-llm-call --harness hermes';
  assert.equal(isGskillsHermesHookCommand(cmd, 'pre_llm_call', '/g/app'), true);
  assert.equal(isSkillResolverCommand('/usr/bin/env GBRAIN_HOOK_LANE=skill-resolver gbrain hook pre-llm-call --harness hermes'), true);

  // Dormancy explicit { observable: false } scoping for gbrain-split
  await noteSurfaced(dir, ['alpha'], 'hermes', new Date('2026-12-07T00:00:00Z'), { observable: false });
  const surf = readSurfaced(dir);
  assert.ok(surf);
  assert.equal(surf.skill_surfaced, 1);
  assert.equal(surf.harnesses.hermes.observable, false);

  // recordHermesActivation recognizes successful skill_view and rejects test-session/errors/shadowed
  assert.equal(
    await recordHermesActivation(dir, { sessionId: 'test-session', toolName: 'skill_view', skillName: 'alpha' }),
    false,
    'test-session dry-run ignored',
  );
  assert.equal(
    await recordHermesActivation(dir, { sessionId: 's1', toolName: 'skill_view', skillName: 'alpha', status: 'error' }),
    false,
    'error status ignored',
  );
  assert.equal(
    await recordHermesActivation(dir, { sessionId: 's1', toolName: 'skill_view', skillName: 'alpha' }, { shadowSet: new Set(['alpha']) }),
    false,
    'shadowed skill ignored',
  );
  assert.equal(
    await recordHermesActivation(dir, { sessionId: 's1', toolName: 'skill_view', skillName: 'alpha', status: 'ok' }),
    true,
    'valid skill_view recorded',
  );

  // decodeLaneOutput decodes Hermes {"context": "..."}
  assert.equal(decodeLaneOutput('hermes', JSON.stringify({ context: 'hello hermes' })), 'hello hermes');

  // 64-entry LRU pin-epoch delivery state (mode 0600)
  for (let i = 0; i < 70; i++) {
    const d = await shouldDeliverHermesPins(dir, 'sess-' + i, { isFirstTurn: true, historyCount: 5, nowMs: 1000 + i });
    assert.equal(d.deliver, true);
    assert.equal(await d.commit(), true);
  }
  const repeat = await shouldDeliverHermesPins(dir, 'sess-69', { isFirstTurn: false, historyCount: 6, nowMs: 2000 });
  assert.equal(repeat.deliver, false, 'same compression epoch does not redeliver');
  const shrank = await shouldDeliverHermesPins(dir, 'sess-69', { isFirstTurn: false, historyCount: 2, nowMs: 2001 });
  assert.equal(shrank.deliver, true, 'history shrink redelivers pins');
  assert.equal(shrank.reason, 'history_shrank');
  assert.equal(await shrank.commit(), true);
  const epochFile = join(dir, 'skill-index', 'sessions', 'hermes-pin-epochs.json');
  const epochDoc = JSON.parse(readFileSync(epochFile, 'utf8'));
  assert.ok(Object.keys(epochDoc.sessions).length <= 64, 'LRU capped at 64 entries');
  assert.equal(statSync(epochFile).mode & 0o777, 0o600, 'mode 0600');

  // Carrier election respects HERMES_SAFE_MODE and allowlist
  const hermesHome = join(dir, 'hermes-home');
  const gskillsRoot = join(dir, 'gskills-root');
  mkdirSync(hermesHome, { recursive: true });
  mkdirSync(join(gskillsRoot, 'hooks'), { recursive: true });
  writeFileSync(join(gskillsRoot, 'hooks', 'gskills-hook.mjs'), '// stub\n', 'utf8');
  writeFileSync(join(gskillsRoot, 'config.json'), JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['hermes'] } } }), 'utf8');
  const fakeBin = join(dir, 'bun');
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(fakeBin, 0o755);
  const hookCmd = hermesHookCommand({ bun: fakeBin, app: gskillsRoot, home: gskillsRoot }, 'pre-llm-call');
  writeFileSync(
    join(hermesHome, 'config.yaml'),
    'hooks:\n  pre_llm_call:\n    - command: ' + JSON.stringify(hookCmd) + '\n',
    'utf8',
  );
  const rt = {
    hostId: 'gskills',
    paths: {
      home: dir,
      stateRoot: gskillsRoot,
      configFile: join(gskillsRoot, 'config.json'),
      gbrainHome: join(dir, 'gb'),
      gskillsHome: gskillsRoot,
      claudeManagedSettings: [],
      claudeUserSettings: join(dir, '.claude', 'settings.json'),
      codexManagedConfig: [],
      codexUserHooks: join(dir, '.codex', 'hooks.json'),
      codexUserConfig: join(dir, '.codex', 'config.toml'),
      hermesHome,
      hermesConfigFile: join(hermesHome, 'config.yaml'),
      hermesAllowlistFile: join(hermesHome, 'shell-hooks-allowlist.json'),
    },
  };
  // Without allowlist, carrier is not active
  const cNoAllow = await scanRouterCarriers('hermes', 'user-prompt', dir, rt, undefined, {});
  assert.equal(cNoAllow.owner, undefined);
  // With HERMES_ACCEPT_HOOKS=1, carrier is elected
  const cAccepted = await scanRouterCarriers('hermes', 'user-prompt', dir, rt, undefined, { HERMES_ACCEPT_HOOKS: '1' });
  assert.equal(cAccepted.owner, gskillsRoot);
  // With HERMES_SAFE_MODE=1, carrier is disabled even with HERMES_ACCEPT_HOOKS=1
  const cSafe = await scanRouterCarriers('hermes', 'user-prompt', dir, rt, undefined, { HERMES_ACCEPT_HOOKS: '1', HERMES_SAFE_MODE: '1' });
  assert.equal(cSafe.owner, undefined);
});

test('hermes-yaml read-only inspection falls back to parsed YAML on non-empty flow sequences', (t) => {
  const dir = mkTmp(t, 'yaml-flow-inspect');
  const yamlText = [
    'skills:',
    '  external_dirs: ["/opt/custom-a", "~/extra-skills"]',
    'hooks:',
    '  pre_llm_call: [{ command: "GBRAIN_HOOK_LANE=skill-resolver gbrain skills hook user-prompt --harness hermes", timeout: 10 }, { command: "/usr/local/bin/my-hook" }]',
    '',
  ].join('\n');
  const info = inspectHermesConfigText(yamlText, { hermesHome: dir, env: { HOME: dir } });
  assert.equal(info.valid, true);
  assert.equal(info.externalDirs.length, 2);
  assert.equal(info.externalDirs[0].resolved, '/opt/custom-a');
  assert.equal(info.externalDirs[1].resolved, join(dir, 'extra-skills'));
  assert.equal(info.hooks.length, 2);
  assert.equal(info.hasGbrainResolverHook, true);
  assert.equal(info.hasCustomHooksOutsideGskills, true);
  // Writes still fail closed on flow sequences so we never corrupt inline syntax
  assert.throws(
    () => spliceHermesConfigText(yamlText, { externalDir: { action: 'add', dir: '/opt/gskills' } }, { hermesHome: dir, env: { HOME: dir } }),
    (e) => e.code === 'GSKILLS_HERMES_CONFIG_UNSUPPORTED',
  );
});

test('hermes-yaml preserves inline header comments when expanding empty sequences/mappings and on remove', (t) => {
  const dir = mkTmp(t, 'yaml-inline-comments');
  const seed = [
    'skills: {} # keep skills header comment',
    'hooks: {} # keep hooks header comment',
    '',
  ].join('\n');
  const after1 = spliceHermesConfigText(
    seed,
    {
      externalDir: { action: 'add', dir: join(dir, 'gskills') },
      hooks: { action: 'set', hooks: [{ event: 'pre_llm_call', command: 'bun /tmp/h.mjs pre-llm-call --harness hermes', timeout: 10 }] },
    },
    { hermesHome: dir, env: { HOME: dir } },
  );
  assert.ok(after1.text.includes('skills: # keep skills header comment'));
  assert.ok(after1.text.includes('hooks: # keep hooks header comment'));

  const seed2 = [
    'skills:',
    '  external_dirs: [] # preserve ext comment',
    'hooks:',
    '  pre_llm_call: [] # preserve pre comment',
    '',
  ].join('\n');
  const after2 = spliceHermesConfigText(
    seed2,
    {
      externalDir: { action: 'add', dir: join(dir, 'gskills') },
      hooks: { action: 'set', hooks: [{ event: 'pre_llm_call', command: 'bun /tmp/h.mjs pre-llm-call --harness hermes', timeout: 10 }] },
    },
    { hermesHome: dir, env: { HOME: dir } },
  );
  assert.ok(after2.text.includes('  external_dirs: # preserve ext comment'));
  assert.ok(after2.text.includes('  pre_llm_call: # preserve pre comment'));

  // Removing the only external_dir preserves the inline header comment on external_dirs: []
  const afterRm = spliceHermesConfigText(
    after2.text,
    { externalDir: { action: 'remove', dir: join(dir, 'gskills'), ownedValue: join(dir, 'gskills') } },
    { hermesHome: dir, env: { HOME: dir } },
  );
  assert.ok(afterRm.text.includes('  external_dirs: [] # preserve ext comment'));

  // Scalar external_dirs with inline comment also preserves the header comment
  const seedScalar = 'skills:\n  external_dirs: /opt/a # keep scalar comment\n';
  const afterScalar = spliceHermesConfigText(
    seedScalar,
    { externalDir: { action: 'add', dir: '/opt/b' } },
    { hermesHome: dir, env: { HOME: dir } },
  );
  assert.ok(afterScalar.text.includes('  external_dirs: # keep scalar comment'));
  assert.ok(afterScalar.text.includes('    - "/opt/a"'));
  assert.ok(afterScalar.text.includes('    - "/opt/b"'));
});

test('hermes path-routed block rendering emits path: + read_file load line inside BLOCK_TOKEN_CAP without changing default hermes', async (t) => {
  const dir = mkTmp(t, 'path-routed-block');
  const line = {
    id: 'qr-code',
    name: 'qr-code',
    summary: 'Generate crisp scannable QR code SVGs and PNGs offline without external packages.',
    path: '/opt/example/.gskills/skills/qr-code/SKILL.md',
    namesOnly: false,
  };
  // Default hermes omits path and instructs skill_view(name)
  assert.equal(suggestionLine(line, 'hermes').includes('path:'), false);
  assert.equal(loadLine('hermes'), LOAD_LINES.hermes);
  // Path-routed hermes includes path and instructs read_file
  assert.ok(suggestionLine(line, 'hermes', undefined, { includePath: true }).includes('path: "/opt/example/.gskills/skills/qr-code/SKILL.md"'));
  assert.equal(loadLine('hermes', undefined, { pathRouted: true }), HERMES_PATH_LOAD_LINE);

  const rendered = renderBlock([line], { harness: 'hermes', pathRouted: true, cap: BLOCK_TOKEN_CAP });
  assert.equal(rendered.kept, 1);
  assert.ok(rendered.tokens <= BLOCK_TOKEN_CAP);
  assert.ok(rendered.block.includes('path: "/opt/example/.gskills/skills/qr-code/SKILL.md"'));
  assert.ok(rendered.block.includes('read_file'));
  assert.ok(!rendered.block.includes('skill_view'));

  // Compact fallback still fits inside BLOCK_TOKEN_CAP even with a huge summary
  const longLine = { ...line, summary: 'word '.repeat(500) };
  const compactRendered = renderBlock([longLine], { harness: 'hermes', pathRouted: true, cap: BLOCK_TOKEN_CAP });
  assert.equal(compactRendered.kept, 1);
  assert.ok(compactRendered.tokens <= BLOCK_TOKEN_CAP);
  assert.ok(compactRendered.block.includes('path: "/opt/example/.gskills/skills/qr-code/SKILL.md"'));

  // renderBlockGroups honors pathRouted too
  const grp = renderBlockGroups([{ primary: line, requiredChildren: [], optionalChildren: [], status: 'runnable' }], {
    harness: 'hermes',
    pathRouted: true,
    cap: BLOCK_TOKEN_CAP,
  });
  assert.equal(grp.keptGroups, 1);
  assert.ok(grp.tokens <= BLOCK_TOKEN_CAP);
  assert.ok(grp.block.includes('path: "/opt/example/.gskills/skills/qr-code/SKILL.md"'));
  assert.ok(grp.block.includes('read_file'));

  // End-to-end resolveSkills honors runtime.hermesPathRouted
  const skillsDir = join(dir, 'skills');
  mkdirSync(join(skillsDir, 'qr-code'), { recursive: true });
  writeFileSync(
    join(skillsDir, 'qr-code', 'SKILL.md'),
    '---\nname: qr-code\ndescription: Generate scannable QR code SVGs offline.\ntriggers:\n  - make a qr code\n---\n# QR Code\n',
    'utf8',
  );
  const rtDefault = testRuntime(dir);
  await buildSkillIndex({ catalog: 'hermes-user', dirs: [skillsDir], harness: 'hermes' }, { runtime: rtDefault, env: {} });
  const outDefault = (await resolveSkills({ message: 'make a qr code', harness: 'hermes' }, { runtime: rtDefault, catalogs: ['hermes-user'], offline: true, env: {} })).output;
  assert.ok(outDefault.block.includes('skill_view'));
  assert.ok(!outDefault.block.includes('path: '));

  const rtPath = { ...rtDefault, hermesPathRouted: true };
  const outPath = (await resolveSkills({ message: 'make a qr code', harness: 'hermes' }, { runtime: rtPath, catalogs: ['hermes-user'], offline: true, env: {} })).output;
  assert.ok(outPath.block.includes('read_file'));
  assert.ok(outPath.block.includes('path: '));
  assert.ok(outPath.block.includes('qr-code/SKILL.md'));
  assert.ok(estimateTokens(outPath.block) <= BLOCK_TOKEN_CAP);

  // Disabled skills in runtime.hiddenSkills MUST be excluded BEFORE routing in resolver-only mode
  const rtDisabled = { ...rtPath, hiddenSkills: ['qr-code'] };
  const outDisabled = (await resolveSkills({ message: 'make a qr code', harness: 'hermes' }, { runtime: rtDisabled, catalogs: ['hermes-user'], offline: true, env: {} })).output;
  assert.equal(outDisabled.suggestions.some((s) => s.id === 'qr-code'), false);
  assert.equal(outDisabled.block.includes('qr-code'), false);
});

test('recordHermesActivation tracks read_file inside installed skillRoots and ignores outside/traversal/error reads', async (t) => {
  const dir = mkTmp(t, 'read-file-act');
  const skillsRoot = join(dir, 'gskills', 'skills');
  const stateRoot = join(dir, 'state');
  mkdirSync(skillsRoot, { recursive: true });
  mkdirSync(stateRoot, { recursive: true });
  const installedSet = new Set(['qr-code', 'govuk-style', 'shadowed-one']);
  const shadowSet = new Set(['shadowed-one']);

  // Valid read_file of installed SKILL.md -> recorded
  const ok1 = await recordHermesActivation(
    stateRoot,
    { sessionId: 's1', toolName: 'read_file', filePath: join(skillsRoot, 'qr-code', 'SKILL.md'), status: 'ok', result: '# QR' },
    { installedSet, shadowSet, skillRoots: [skillsRoot], homeDir: dir },
  );
  assert.equal(ok1, true);

  // Tilde-expanded path under ~/gskills/skills/govuk-style/SKILL.md -> recorded
  const okTilde = await recordHermesActivation(
    stateRoot,
    { sessionId: 's2', toolName: 'read_file', filePath: '~/gskills/skills/govuk-style/SKILL.md', status: 'ok' },
    { installedSet, shadowSet, skillRoots: [skillsRoot], homeDir: dir },
  );
  assert.equal(okTilde, true);

  // Outside skillRoots -> rejected
  const badOutside = await recordHermesActivation(
    stateRoot,
    { sessionId: 's3', toolName: 'read_file', filePath: join(dir, 'other', 'qr-code', 'SKILL.md'), status: 'ok' },
    { installedSet, shadowSet, skillRoots: [skillsRoot], homeDir: dir },
  );
  assert.equal(badOutside, false);

  // Path traversal -> rejected
  const badTrav = await recordHermesActivation(
    stateRoot,
    { sessionId: 's4', toolName: 'read_file', filePath: join(skillsRoot, '..', 'other', 'qr-code', 'SKILL.md'), status: 'ok' },
    { installedSet, shadowSet, skillRoots: [skillsRoot], homeDir: dir },
  );
  assert.equal(badTrav, false);

  // Nested non-SKILL.md file -> rejected
  const badScript = await recordHermesActivation(
    stateRoot,
    { sessionId: 's5', toolName: 'read_file', filePath: join(skillsRoot, 'qr-code', 'scripts', 'qr.mjs'), status: 'ok' },
    { installedSet, shadowSet, skillRoots: [skillsRoot], homeDir: dir },
  );
  assert.equal(badScript, false);

  // Error result -> rejected
  const badErr = await recordHermesActivation(
    stateRoot,
    { sessionId: 's6', toolName: 'read_file', filePath: join(skillsRoot, 'qr-code', 'SKILL.md'), status: 'error', result: 'Error: ENOENT' },
    { installedSet, shadowSet, skillRoots: [skillsRoot], homeDir: dir },
  );
  assert.equal(badErr, false);

  // Shadowed skill -> rejected
  const badShadow = await recordHermesActivation(
    stateRoot,
    { sessionId: 's7', toolName: 'read_file', filePath: join(skillsRoot, 'shadowed-one', 'SKILL.md'), status: 'ok' },
    { installedSet, shadowSet, skillRoots: [skillsRoot], homeDir: dir },
  );
  assert.equal(badShadow, false);
});
