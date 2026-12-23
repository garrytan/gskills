import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { detectHarness } from '../../lib/follow/harness.mjs';
import { planFollow, applyChange } from '../../lib/follow/apply.mjs';
import { fetchSource } from '../../lib/follow/fetch.mjs';
import { reviewFetched } from '../../lib/follow/review.mjs';
import { parseSource } from '../../lib/follow/source.mjs';
import { followPaths } from '../../lib/follow/follows.mjs';
import { addNotices, sessionLookCachedDetail, today } from '../../lib/follow/updates.mjs';
import { gskillsPaths, readJson, which, writeJson } from '../../lib/install/util.mjs';
import { installHermes, rollbackHermesStructural } from '../../lib/install/hermes.mjs';
import { Gbrain } from '../../lib/install/gbrain.mjs';
import { editHermesConfigFile, inspectHermesAllowlist, inspectHermesConfig } from '../../lib/core/hooks.js';
import { bun, gskills, install, jsonError, git, makeEnv, makeLinkedEnv, makeSource, publish, REPO, run, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(120_000);

const HERMES_STANDIN = path.join(REPO, 'test', 'install', 'stand-ins', 'hermes.mjs');
const GBRAIN_STANDIN = path.join(REPO, 'test', 'install', 'stand-ins', 'gbrain.mjs');
const CLAUDE_STANDIN = path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs');

function makeHermesSource(root, fixture = 'skills-v1') {
  const src = makeSource(root, fixture);
  const skillsDir = path.join(src, 'skills');
  const modes = {};
  for (const e of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (e.isDirectory() && fs.existsSync(path.join(skillsDir, e.name, 'SKILL.md'))) {
      modes[e.name] = { brain_mode: 'none' };
    }
  }
  fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ skills: modes }, null, 2) + '\n');
  return src;
}

function hermesEnv(root, { linked = false, extraBins = {}, extraEnv = {} } = {}) {
  const binDir = shimBin(path.join(root, 'bin'), {
    hermes: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(HERMES_STANDIN) + ' "$@"',
    ...(linked ? { gbrain: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(GBRAIN_STANDIN) + ' "$@"' } : {}),
    ...extraBins,
  });
  const base = linked ? makeLinkedEnv(root) : makeEnv(root);
  return {
    ...base,
    PATH: binDir + ':' + base.PATH,
    GSKILLS_IGNORE_SYSTEM_HERMES_MANAGED: '1',
    ...(linked ? { GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR: '1' } : {}),
    ...extraEnv,
  };
}

function uninstallBin(_src, args, env) {
  return gskills(['uninstall', ...args], env);
}

describe('Hermes Agent native Tier 1 installer', () => {
  test('standalone fresh install preserves lossless YAML, builds hermes-user index, stays idempotent, and passive doctor never calls hermes hooks doctor', () => {
    const root = testDir('hermes-standalone');
    const doctorSentinel = path.join(root, 'doctor-invoked');
    const env = hermesEnv(root, { extraEnv: { FAKE_HERMES_DOCTOR_SENTINEL: doctorSentinel } });
    const src = makeHermesSource(root, 'skills-v1');
    const hermesHome = path.join(env.HOME, '.hermes');
    fs.mkdirSync(hermesHome, { recursive: true });
    const cfgPath = path.join(hermesHome, 'config.yaml');
    const initialYaml = [
      '# user comment top',
      'flag_on: on',
      'country: NO',
      'skills:',
      '  # keep skills comment',
      '  external_dirs:',
      '    - ~/my-local-skills',
      'hooks:',
      '  enabled: true',
      '  pre_llm_call:',
      '    - command: /usr/local/bin/custom-hook',
      '      timeout: 5',
      '',
    ].join('\n');
    fs.writeFileSync(cfgPath, initialYaml, 'utf8');

    const r1 = install(src, ['--harness', 'hermes', '--yes'], env);
    expect(r1.status).toBe(0);

    const afterYaml = fs.readFileSync(cfgPath, 'utf8');
    expect(afterYaml).toContain('# user comment top');
    expect(afterYaml).toContain('flag_on: on');
    expect(afterYaml).toContain('country: NO');
    expect(afterYaml).toContain('# keep skills comment');
    expect(afterYaml).toContain('~/my-local-skills');
    expect(afterYaml).toContain('enabled: true');
    expect(afterYaml).toContain('/usr/local/bin/custom-hook');
    expect(afterYaml).toContain(path.join(env.HOME, '.gskills', 'skills'));
    expect(afterYaml).toContain('pre-llm-call');
    expect(afterYaml).toContain('post-tool-call');

    const alPath = path.join(hermesHome, 'shell-hooks-allowlist.json');
    const alDoc = readJson(alPath);
    expect('version' in alDoc).toBe(false);
    expect(alDoc.approvals.length).toBe(2);

    const state = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect(state.harnesses.hermes.catalog).toBe('hermes-user');
    expect(fs.existsSync(path.join(env.HOME, '.gskills', 'skill-index', 'hermes-user', 'receipt.json'))).toBe(true);

    // Idempotent reinstall creates zero duplicate entries
    const r2 = install(src, ['--harness', 'hermes', '--yes'], env);
    expect(r2.status).toBe(0);
    const alDoc2 = readJson(alPath);
    expect(alDoc2.approvals.length).toBe(2);

    // Passive status and doctor never run hermes hooks doctor
    const stRes = gskills(['status', '--json'], env);
    expect(stRes.status).toBe(0);
    const stJson = JSON.parse(stRes.stdout);
    expect(stJson.harnesses.hermes.hooks).toBe('wired');
    expect(stJson.harnesses.hermes.external_dirs_present).toBe(true);
    expect(stJson.harnesses.hermes.allowlist_approved).toBe(true);

    const docRes = gskills(['doctor', '--json'], env);
    expect(docRes.status).toBe(0);
    const docJson = JSON.parse(docRes.stdout);
    expect(docJson.doctor.status).toBe('ok');
    expect(docJson.doctor.hermes.status).toBe('ok');
    expect(fs.existsSync(doctorSentinel)).toBe(false);

    // HERMES_SAFE_MODE is surfaced as a passive warning
    const safeRes = gskills(['status', '--json'], { ...env, HERMES_SAFE_MODE: '1' });
    expect(safeRes.status).toBe(0);
    const safeJson = JSON.parse(safeRes.stdout);
    expect(safeJson.harnesses.hermes.safe_mode).toBe(true);
    expect(safeJson.harnesses.hermes.warnings.some((w) => w.code === 'HERMES_SAFE_MODE')).toBe(true);

    // Unverified level gating respects levels.json dynamically
    const levelsDoc = readJson(path.join(REPO, 'levels.json'));
    if (levelsDoc.delivery_verified?.hermes !== true) {
      const lvlFail = install(src, ['--harness', 'hermes', '--level', '2', '--yes', '--json'], env);
      expect(lvlFail.status).not.toBe(0);
      expect(jsonError(lvlFail)?.code).toBe('GSKILLS_LEVEL_INVALID');
    }
  });

  test('discovery-only --no-hooks and managed --config-plan work cleanly', () => {
    const root = testDir('hermes-no-hooks-managed');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    const hermesHome = path.join(env.HOME, '.hermes');
    fs.mkdirSync(hermesHome, { recursive: true });
    fs.writeFileSync(path.join(hermesHome, 'config.yaml'), 'model: test\n', 'utf8');

    const rNoHooks = install(src, ['--harness', 'hermes', '--no-hooks', '--yes'], env);
    expect(rNoHooks.status).toBe(0);
    const cfg = fs.readFileSync(path.join(hermesHome, 'config.yaml'), 'utf8');
    expect(cfg).toContain(path.join(env.HOME, '.gskills', 'skills'));
    expect(cfg).not.toContain('pre_llm_call');
    expect(fs.existsSync(path.join(hermesHome, 'shell-hooks-allowlist.json'))).toBe(false);

    const stRes = gskills(['status', '--json'], env);
    expect(stRes.status).toBe(0);
    expect(JSON.parse(stRes.stdout).harnesses.hermes.hooks).toBe('disabled');
    expect(gskills(['doctor', '--json'], env).status).toBe(0);

    // Managed overlay refuses direct edits and --config-plan prints snippet without writing
    const root2 = testDir('hermes-managed');
    const envManaged = hermesEnv(root2, { extraEnv: { HERMES_MANAGED: '1' } });
    const src2 = makeHermesSource(root2, 'skills-v1');
    const mHome = path.join(envManaged.HOME, '.hermes');
    fs.mkdirSync(mHome, { recursive: true });
    const mCfg = path.join(mHome, 'config.yaml');
    fs.writeFileSync(mCfg, 'model: managed\n', 'utf8');

    const refused = install(src2, ['--harness', 'hermes', '--yes', '--json'], envManaged);
    expect(refused.status).not.toBe(0);
    expect(jsonError(refused)?.code).toBe('GSKILLS_HERMES_CONFIG_MANAGED');
    expect(fs.readFileSync(mCfg, 'utf8')).toBe('model: managed\n');

    const planned = install(src2, ['--harness', 'hermes', '--config-plan', '--yes'], envManaged);
    expect(planned.status).toBe(0);
    expect(planned.out).toContain('external_dirs');
    expect(fs.readFileSync(mCfg, 'utf8')).toBe('model: managed\n');
  });

  test('respects user hook revocation across upgrades unless --approve-hooks is passed', () => {
    const root = testDir('hermes-revoke');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    const alPath = path.join(env.HOME, '.hermes', 'shell-hooks-allowlist.json');

    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);
    const al1 = readJson(alPath);
    expect(al1.approvals.length).toBe(2);

    // User revokes post_tool_call
    al1.approvals = al1.approvals.filter((a) => a.event !== 'post_tool_call');
    fs.writeFileSync(alPath, JSON.stringify(al1, null, 2) + '\n', 'utf8');

    // Upgrade respects revocation
    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);
    const al2 = readJson(alPath);
    expect(al2.approvals.some((a) => a.event === 'post_tool_call')).toBe(false);
    expect(al2.approvals.some((a) => a.event === 'pre_llm_call')).toBe(true);

    // Explicit --approve-hooks restores approval
    expect(install(src, ['--harness', 'hermes', '--approve-hooks', '--yes'], env).status).toBe(0);
    const al3 = readJson(alPath);
    expect(al3.approvals.some((a) => a.event === 'post_tool_call')).toBe(true);
  });

  test('structural rollback preserves later user edits and profile rebind cleans prior profile', () => {
    const root = testDir('hermes-rollback-rebind');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    const home1 = path.join(root, 'hermes-p1');
    const home2 = path.join(root, 'hermes-p2');
    fs.mkdirSync(home1, { recursive: true });
    fs.mkdirSync(home2, { recursive: true });
    fs.writeFileSync(path.join(home1, 'config.yaml'), 'model: p1\n', 'utf8');
    fs.writeFileSync(path.join(home2, 'config.yaml'), 'model: p2\n', 'utf8');

    expect(install(src, ['--harness', 'hermes', '--hermes-home', home1, '--yes'], env).status).toBe(0);
    expect(fs.readFileSync(path.join(home1, 'config.yaml'), 'utf8')).toContain('pre-llm-call');

    // User adds a later setting after install
    fs.appendFileSync(path.join(home1, 'config.yaml'), 'user_added_later: keep_me\n', 'utf8');

    // Structural rollback removes gskills entries while preserving user_added_later
    const rb = gskills(['rollback'], env);
    expect(rb.status).toBe(0);
    const afterRb = fs.readFileSync(path.join(home1, 'config.yaml'), 'utf8');
    expect(afterRb).toContain('user_added_later: keep_me');
    expect(afterRb).not.toContain('pre-llm-call');

    // Reinstall on home1, then rebind to home2 -> home1 is cleanly detached
    expect(install(src, ['--harness', 'hermes', '--hermes-home', home1, '--yes'], env).status).toBe(0);
    expect(install(src, ['--harness', 'hermes', '--hermes-home', home2, '--yes'], env).status).toBe(0);
    expect(fs.readFileSync(path.join(home1, 'config.yaml'), 'utf8')).not.toContain('pre-llm-call');
    expect(fs.readFileSync(path.join(home2, 'config.yaml'), 'utf8')).toContain('pre-llm-call');
  });

  test('GBrain split coexistence and standalone -> link-brain lift hooks cleanly while preserving personal pins', () => {
    // Ordering 1: GBrain already set up -> gskills installs in gbrain-split without touching hooks:
    const root1 = testDir('hermes-gbrain-first');
    const env1 = hermesEnv(root1, { linked: true });
    const src1 = makeHermesSource(root1, 'skills-v1');
    const hHome1 = path.join(env1.HOME, '.hermes');
    fs.mkdirSync(hHome1, { recursive: true });
    // Pre-existing personal pin in hermes-user
    expect(run('gbrain', ['skills', 'pin', 'add', 'personal-pin', '--catalog', 'hermes-user'], env1).status).toBe(0);
    expect(run('gbrain', ['setup', 'hermes'], env1).status).toBe(0);

    const r1 = install(src1, ['--harness', 'hermes', '--yes'], env1);
    expect(r1.status).toBe(0);
    const cfg1 = fs.readFileSync(path.join(hHome1, 'config.yaml'), 'utf8');
    expect(cfg1).toContain('# gbrain:turn-rule:begin');
    expect(cfg1).toContain('# gbrain:turn-rule:end');
    expect(cfg1).toContain(path.join(env1.HOME, '.gskills', 'skills'));
    expect(cfg1).not.toContain('gskills-hook.mjs');
    const pinsAfter = JSON.parse(run('gbrain', ['skills', 'pin', 'list', '--catalog', 'hermes-user', '--json'], env1).stdout);
    expect(pinsAfter.pins.some((p) => p.name === 'personal-pin')).toBe(true);
    const st1 = readJson(path.join(env1.HOME, '.gskills', 'state.json'));
    expect(st1.harnesses.hermes.gbrain_coexistence).toBe('gbrain-split');

    // Ordering 2: Standalone Hermes -> gskills link-brain lifts gskills hooks before calling gbrain setup hermes
    const root2 = testDir('hermes-link-brain');
    const customProfile = path.join(root2, 'custom-hermes-profile');
    fs.mkdirSync(customProfile, { recursive: true });
    fs.writeFileSync(path.join(customProfile, 'config.yaml'), 'model: custom\n', 'utf8');
    const env2 = hermesEnv(root2, { linked: false });
    const src2 = makeHermesSource(root2, 'skills-v1');

    expect(install(src2, ['--harness', 'hermes', '--hermes-home', customProfile, '--yes'], env2).status).toBe(0);
    expect(fs.readFileSync(path.join(customProfile, 'config.yaml'), 'utf8')).toContain('gskills-hook.mjs');

    // Now configure GBrain on PATH and run gskills link-brain
    const env2Linked = hermesEnv(root2, { linked: true });
    const linkRes = gskills(['link-brain', '--yes'], { ...env2, PATH: env2Linked.PATH, GBRAIN_HOME: env2Linked.GBRAIN_HOME, GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR: '1' });
    expect(linkRes.status).toBe(0);
    const cfg2 = fs.readFileSync(path.join(customProfile, 'config.yaml'), 'utf8');
    expect(cfg2).toContain('# gbrain:turn-rule:begin');
    expect(cfg2).toContain(path.join(env2.HOME, '.gskills', 'skills'));
    expect(cfg2).not.toContain('gskills-hook.mjs');
    const st2 = readJson(path.join(env2.HOME, '.gskills', 'state.json'));
    expect(st2.install_profile).toBe('gbrain');
    expect(st2.harnesses.hermes.home).toBe(customProfile);
    expect(st2.harnesses.hermes.gbrain_coexistence).toBe('gbrain-split');
  });

  test('partial --harness hermes uninstall preserves other harnesses and emits reportError-aligned deferred cleanup JSON when blocked', () => {
    const root = testDir('hermes-partial-uninstall');
    const env = hermesEnv(root, {
      extraBins: { claude: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(CLAUDE_STANDIN) + ' "$@"' },
    });
    const src = makeHermesSource(root, 'skills-v1');
    const hHome = path.join(env.HOME, '.hermes');
    fs.mkdirSync(hHome, { recursive: true });
    fs.writeFileSync(path.join(hHome, 'config.yaml'), 'model: dual\n', 'utf8');

    expect(install(src, ['--harness', 'claude-code,hermes', '--yes'], env).status).toBe(0);
    expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).harnesses['claude-code']).toBeTruthy();
    expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).harnesses.hermes).toBeTruthy();

    // Blocked partial uninstall (HERMES_MANAGED=1) emits reportError-aligned JSON and keeps pending_detach
    const blocked = uninstallBin(src, ['--harness', 'hermes', '--yes', '--json'], { ...env, HERMES_MANAGED: '1' });
    expect(blocked.status).toBe(1);
    const envelope = JSON.parse(blocked.stdout.trim());
    expect(envelope.schema_version).toBe(1);
    expect(envelope.code).toBe('GSKILLS_HERMES_CONFIG_MANAGED');
    expect(envelope.side).toBe('partial');
    expect(typeof envelope.retries).toBe('number');
    expect(envelope.fix).toContain('gskills uninstall --harness hermes');
    expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).pending_detach.hermes).toBeTruthy();

    // Retry once unblocked completes Hermes detach while keeping Claude Code intact
    const resumed = uninstallBin(src, ['--harness', 'hermes', '--yes'], env);
    expect(resumed.status).toBe(0);
    const stAfter = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect(stAfter.harnesses.hermes).toBeUndefined();
    expect(stAfter.pending_detach).toBeUndefined();
    expect(stAfter.harnesses['claude-code']).toBeTruthy();
    expect(fs.existsSync(path.join(env.HOME, '.gskills', 'skills'))).toBe(true);
    expect(fs.readFileSync(path.join(hHome, 'config.yaml'), 'utf8')).not.toContain('gskills-hook.mjs');
  });

  test('gskills-hook.mjs pre-llm-call & post-tool-call enforce positive CLI brief isolation, test-session dry-run, 64-LRU pin epochs, and activation recording', () => {
    const root = testDir('hermes-hook-runtime');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);

    // Configure pinned + session_start skills directly in state.json and config.json to test runtime delivery deterministically
    const statePath = path.join(env.HOME, '.gskills', 'state.json');
    const state = readJson(statePath);
    const skillNames = Object.keys(state.skills);
    const firstSkill = skillNames[0];
    state.level = 2;
    state.pins = { hermes: [{ name: firstSkill, id: firstSkill, line: firstSkill + ': test pin' }] };
    state.session_start = { hermes: [{ name: firstSkill, id: firstSkill, line: firstSkill + ': session start brief' }] };
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');

    const hookScript = path.join(env.HOME, '.gskills', 'app', 'hooks', 'gskills-hook.mjs');
    const hookEnv = { ...env, GSKILLS_HOME: path.join(env.HOME, '.gskills'), GSKILLS_STATE_ROOT: path.join(env.HOME, '.gskills') };

    // 1. test-session synthetic dry-run exits 0 with empty/no-op JSON stdout and zero mutation
    const dryRun = run(bun(), [hookScript, 'pre-llm-call', '--harness', 'hermes'], hookEnv, {
      input: JSON.stringify({ event: 'pre_llm_call', session_id: 'test-session', extra: { user_message: 'hello', is_first_turn: true, platform: 'cli' } }),
    });
    expect(dryRun.status).toBe(0);
    expect(['', '{}']).toContain(dryRun.stdout.trim());
    expect(fs.existsSync(path.join(env.HOME, '.gskills', 'skill-index', 'sessions', 'hermes-pin-epochs.json'))).toBe(false);

    // 2. Non-CLI platform ('telegram') receives pins on first turn but NEVER session_start owner brief
    const tg = run(bun(), [hookScript, 'pre-llm-call', '--harness', 'hermes'], hookEnv, {
      input: JSON.stringify({ event: 'pre_llm_call', session_id: 'tg-1', extra: { user_message: 'check status', is_first_turn: true, platform: 'telegram', conversation_history: [{ role: 'user', content: 'hi' }] } }),
    });
    expect(tg.status).toBe(0);
    const tgDoc = JSON.parse(tg.stdout.trim());
    expect(typeof tgDoc.context).toBe('string');
    expect(tgDoc.context.length).toBeLessThanOrEqual(9500);
    expect(tgDoc.context).toContain('<pinned_skills>');
    expect(tgDoc.context).not.toContain('<session_start_brief>');

    // 3. Positive CLI platform ('cli') on first turn receives pins + brief
    const cliTurn1 = run(bun(), [hookScript, 'pre-llm-call', '--harness', 'hermes'], hookEnv, {
      input: JSON.stringify({ event: 'pre_llm_call', session_id: 'cli-1', extra: { user_message: 'start my day', is_first_turn: true, platform: 'cli', conversation_history: [{ role: 'user', content: 'start my day' }] } }),
    });
    expect(cliTurn1.status).toBe(0);
    const cliDoc1 = JSON.parse(cliTurn1.stdout.trim());
    expect(cliDoc1.context).toContain('<pinned_skills>');
    expect(cliDoc1.context).toContain('<session_start_brief>');

    // 4. Turn 2 of cli-1 (same compression epoch, history grew) suppresses pins and brief
    const cliTurn2 = run(bun(), [hookScript, 'pre-llm-call', '--harness', 'hermes'], hookEnv, {
      input: JSON.stringify({ event: 'pre_llm_call', session_id: 'cli-1', extra: { user_message: 'unrelated chatter', is_first_turn: false, platform: 'cli', conversation_history: [{ role: 'user', content: '1' }, { role: 'assistant', content: '2' }, { role: 'user', content: '3' }] } }),
    });
    expect(cliTurn2.status).toBe(0);
    if (cliTurn2.stdout.trim()) {
      const cliDoc2 = JSON.parse(cliTurn2.stdout.trim());
      expect(cliDoc2.context).not.toContain('<pinned_skills>');
      expect(cliDoc2.context).not.toContain('<session_start_brief>');
    }

    // 5. History compression (history shrank) redelivers pins (but not first-turn brief)
    const cliCompressed = run(bun(), [hookScript, 'pre-llm-call', '--harness', 'hermes'], hookEnv, {
      input: JSON.stringify({ event: 'pre_llm_call', session_id: 'cli-1', extra: { user_message: 'after compact', is_first_turn: false, platform: 'cli', conversation_history: [{ role: 'user', content: 'after compact' }] } }),
    });
    expect(cliCompressed.status).toBe(0);
    const cliDocComp = JSON.parse(cliCompressed.stdout.trim());
    expect(cliDocComp.context).toContain('<pinned_skills>');
    expect(cliDocComp.context).not.toContain('<session_start_brief>');

    // 6. post-tool-call records skill_view activation
    const post = run(bun(), [hookScript, 'post-tool-call', '--harness', 'hermes'], hookEnv, {
      input: JSON.stringify({ event: 'post_tool_call', session_id: 'cli-1', tool_name: 'skill_view', tool_input: { name: firstSkill }, extra: { status: 'ok' } }),
    });
    expect(post.status).toBe(0);
    const actFile = path.join(env.HOME, '.gskills', 'skill-activated.json');
    expect(fs.existsSync(actFile)).toBe(true);
    expect(fs.readFileSync(actFile, 'utf8')).toContain(firstSkill);
  });

  test('gskills follow / unfollow and harness environment markers work for Hermes Agent', async () => {
    expect(detectHarness({ HERMES_AGENT: '1' })).toEqual({ harness: 'Hermes Agent', marker: 'HERMES_AGENT' });
    expect(detectHarness({ HERMES_SESSION_ID: 'sess-42' })).toEqual({ harness: 'Hermes Agent', marker: 'HERMES_SESSION_ID' });

    const root = testDir('hermes-follow');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);

    // Create a clean local git skill repo to follow
    const extRepo = path.join(root, 'ext-skill-repo');
    fs.mkdirSync(path.join(extRepo, 'skills', 'ext-hello'), { recursive: true });
    fs.writeFileSync(
      path.join(extRepo, 'skills', 'ext-hello', 'SKILL.md'),
      '---\nname: ext-hello\ndescription: A synthetic followed skill for Hermes testing.\n---\n\n# External Hello\n\nSay hello cleanly.\n',
      'utf8',
    );
    expect(run('git', ['init', '-b', 'main'], env, { cwd: extRepo }).status).toBe(0);
    expect(run('git', ['config', 'user.email', 'test@example.com'], env, { cwd: extRepo }).status).toBe(0);
    expect(run('git', ['config', 'user.name', 'Test User'], env, { cwd: extRepo }).status).toBe(0);
    expect(run('git', ['add', '.'], env, { cwd: extRepo }).status).toBe(0);
    expect(run('git', ['commit', '-m', 'init'], env, { cwd: extRepo }).status).toBe(0);

    const parsed = parseSource(extRepo);
    const fetched = await fetchSource(parsed, { env });
    const reviewed = await reviewFetched(fetched, parsed, { env });
    const plan = planFollow({ source: parsed, fetched, review: reviewed, opts: { harness: ['hermes'] }, env });
    expect(plan.harnesses).toEqual(['hermes']);

    const applied = await applyChange(env, {
      key: plan.key,
      after: { ...plan.record, approved_at: new Date().toISOString() },
      kind: 'follow',
      review_id: plan.review_id,
      digest: null,
      identity: plan.record.identity,
    });
    expect(applied.status).toBe('done');
    const cfgAfterFollow = fs.readFileSync(path.join(env.HOME, '.hermes', 'config.yaml'), 'utf8');
    const expectedFollowDir = path.join(env.HOME, '.gskills', 'hermes-followed', 'skills');
    expect(cfgAfterFollow).toContain(expectedFollowDir);
    expect(fs.existsSync(path.join(expectedFollowDir, 'ext-hello', 'SKILL.md'))).toBe(true);

    // Unfollow removes the followed skills folder from config.yaml
    const unfollowed = await applyChange(env, {
      key: plan.key,
      after: null,
      kind: 'unfollow',
      review_id: '0123456789abcdef',
      digest: plan.record.digest,
      identity: plan.record.identity,
    });
    expect(unfollowed.status).toBe('done');
    const cfgAfterUnfollow = fs.readFileSync(path.join(env.HOME, '.hermes', 'config.yaml'), 'utf8');
    expect(cfgAfterUnfollow).not.toContain(expectedFollowDir);
  });

  test('failed profile rebind + rollback preserves prior profile wiring and doctor stays green', () => {
    const root = testDir('hermes-rebind-rollback');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    const defaultHome = path.join(env.HOME, '.hermes');
    fs.mkdirSync(defaultHome, { recursive: true });
    fs.writeFileSync(path.join(defaultHome, 'config.yaml'), 'model: original\n', 'utf8');

    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);
    const beforeCfg = fs.readFileSync(path.join(defaultHome, 'config.yaml'), 'utf8');
    expect(beforeCfg).toContain('gskills-hook.mjs');

    // Create a broken target profile with a duplicate top-level key so rebind refuses
    const workProfile = path.join(defaultHome, 'profiles', 'work');
    fs.mkdirSync(workProfile, { recursive: true });
    fs.writeFileSync(path.join(workProfile, 'config.yaml'), 'model: a\nmodel: b\n', 'utf8');

    const failed = install(src, ['--harness', 'hermes', '--hermes-profile', 'work', '--yes', '--json'], env);
    expect(failed.status).not.toBe(0);
    expect(failed.out).toContain('GSKILLS_HERMES_CONFIG_REFUSED');

    // Prior profile was NOT dismantled on failed rebind
    const afterFailCfg = fs.readFileSync(path.join(defaultHome, 'config.yaml'), 'utf8');
    expect(afterFailCfg).toContain(path.join(env.HOME, '.gskills', 'skills'));
    expect(afterFailCfg).toContain('gskills-hook.mjs');

    // Rollback restores state cleanly and doctor exits 0
    const rb = install(src, ['--rollback', '--yes'], env);
    expect(rb.status).toBe(0);
    const doc = gskills(['doctor', '--json'], env);
    expect(doc.status).toBe(0);
    expect(JSON.parse(doc.stdout).doctor.status).toBe('ok');
  });

  test('gskills level prints no hooks-missing warning for --no-hooks installs', () => {
    const root = testDir('hermes-nohooks-level');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    const hHome = path.join(env.HOME, '.hermes');
    fs.mkdirSync(hHome, { recursive: true });
    fs.writeFileSync(path.join(hHome, 'config.yaml'), 'model: quiet\n', 'utf8');

    expect(install(src, ['--harness', 'hermes', '--no-hooks', '--yes'], env).status).toBe(0);
    const lvShow = gskills(['level'], env);
    expect(lvShow.status).toBe(0);
    expect(lvShow.out).not.toContain('hooks are missing');

    const lvSet = gskills(['level', '1'], env);
    expect(lvSet.status).toBe(0);
    expect(lvSet.out).not.toContain('hooks are missing');
  });

  test('failing prior-profile deferred_cleanup is preserved on partial and full uninstall until resolved', () => {
    const root = testDir('hermes-deferred-prior');
    const env = hermesEnv(root, {
      extraBins: { claude: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(CLAUDE_STANDIN) + ' "$@"' },
    });
    const src = makeHermesSource(root, 'skills-v1');
    const profileA = path.join(env.HOME, '.hermes');
    const profileB = path.join(profileA, 'profiles', 'work');
    fs.mkdirSync(profileA, { recursive: true });
    fs.mkdirSync(profileB, { recursive: true });
    fs.writeFileSync(path.join(profileA, 'config.yaml'), 'model: a\n', 'utf8');
    fs.writeFileSync(path.join(profileB, 'config.yaml'), 'model: b\n', 'utf8');

    expect(install(src, ['--harness', 'claude-code,hermes', '--yes'], env).status).toBe(0);

    // Block profileA via .managed while rebinding to profileB so deferred_cleanup is recorded
    fs.writeFileSync(path.join(profileA, '.managed'), 'locked\n', 'utf8');
    expect(install(src, ['--harness', 'claude-code,hermes', '--hermes-profile', 'work', '--yes'], env).status).toBe(0);
    const stAfterRebind = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect(stAfterRebind.harnesses.hermes.home).toBe(profileB);
    expect(stAfterRebind.harnesses.hermes.deferred_cleanup.home).toBe(profileA);

    // Partial uninstall removes profileB cleanly, keeps profileA in pending_detach.hermes, and returns exit 1 + JSON envelope
    const partBlocked = uninstallBin(src, ['--harness', 'hermes', '--yes', '--json'], env);
    expect(partBlocked.status).toBe(1);
    const envJson = JSON.parse(partBlocked.stdout.trim());
    expect(envJson.schema_version).toBe(1);
    expect(envJson.code).toBe('GSKILLS_HERMES_CONFIG_MANAGED');
    expect(envJson.context.home).toBe(profileA);
    const stMid = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect(stMid.harnesses.hermes).toBeUndefined();
    expect(stMid.pending_detach.hermes.home).toBe(profileA);
    expect(fs.readFileSync(path.join(profileB, 'config.yaml'), 'utf8')).not.toContain('gskills-hook.mjs');

    // Full uninstall while profileA is still managed ALSO returns exit 1 with JSON envelope and preserves pending_detach.hermes
    const fullBlocked = uninstallBin(src, ['--yes', '--json'], env);
    expect(fullBlocked.status).toBe(1);
    const fullEnvJson = JSON.parse(fullBlocked.stdout.trim().split('\n').at(-1));
    expect(fullEnvJson.schema_version).toBe(1);
    expect(fullEnvJson.code).toBe('GSKILLS_HERMES_CONFIG_MANAGED');
    expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).pending_detach.hermes.home).toBe(profileA);

    // Unblock profileA and retry partial uninstall -> finishes cleanly and strips profileA
    fs.rmSync(path.join(profileA, '.managed'), { force: true });
    const finished = uninstallBin(src, ['--harness', 'hermes', '--yes'], env);
    expect(finished.status).toBe(0);
    expect(fs.readFileSync(path.join(profileA, 'config.yaml'), 'utf8')).not.toContain('gskills-hook.mjs');
    expect(fs.readFileSync(path.join(profileA, 'config.yaml'), 'utf8')).not.toContain(path.join(env.HOME, '.gskills', 'skills'));
  });

  test('GBrain-linked profile rebind preserves global per_harness.hermes.dirs and ownership', () => {
    const root = testDir('hermes-gbrain-rebind');
    const env = hermesEnv(root, { linked: true });
    const src = makeHermesSource(root, 'skills-v1');
    const profileA = path.join(env.HOME, '.hermes');
    const profileB = path.join(profileA, 'profiles', 'work');
    fs.mkdirSync(profileA, { recursive: true });
    fs.mkdirSync(profileB, { recursive: true });
    fs.writeFileSync(path.join(profileA, 'config.yaml'), 'model: a\n', 'utf8');
    fs.writeFileSync(path.join(profileB, 'config.yaml'), 'model: b\n', 'utf8');

    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);
    expect(install(src, ['--harness', 'hermes', '--hermes-profile', 'work', '--yes'], env).status).toBe(0);

    const gbDirs = run('gbrain', ['config', 'get', 'skills.resolver.per_harness.hermes.dirs'], env);
    expect(gbDirs.status).toBe(0);
    expect(gbDirs.stdout).toContain(path.join(env.HOME, '.gskills', 'skills'));
    const st = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect(st.harnesses.hermes.home).toBe(profileB);
    expect(st.harnesses.hermes.owned.gbrain_resolver_dirs_added).toContain(path.join(env.HOME, '.gskills', 'skills'));
  });

  test('--config-plan for another profile keeps prior profile tracked in state so uninstall still removes it', () => {
    const root = testDir('hermes-config-plan-rebind');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    const profileA = path.join(env.HOME, '.hermes');
    const profileB = path.join(profileA, 'profiles', 'work');
    fs.mkdirSync(profileA, { recursive: true });
    fs.mkdirSync(profileB, { recursive: true });
    fs.writeFileSync(path.join(profileA, 'config.yaml'), 'model: a\n', 'utf8');
    fs.writeFileSync(path.join(profileB, 'config.yaml'), 'model: b\n', 'utf8');

    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);
    const planRes = install(src, ['--harness', 'hermes', '--hermes-profile', 'work', '--config-plan', '--yes'], env);
    expect(planRes.status).toBe(0);
    expect(planRes.out).toContain('external_dirs:');

    const st = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect(st.harnesses.hermes.home).toBe(profileA);
    expect(fs.readFileSync(path.join(profileB, 'config.yaml'), 'utf8')).toBe('model: b\n');

    const un = uninstallBin(src, ['--yes'], env);
    expect(un.status).toBe(0);
    expect(fs.readFileSync(path.join(profileA, 'config.yaml'), 'utf8')).not.toContain('gskills-hook.mjs');
    expect(fs.readFileSync(path.join(profileA, 'config.yaml'), 'utf8')).not.toContain(path.join(env.HOME, '.gskills', 'skills'));
  });

  test('same-profile --config-plan preserves owned hooks/approvals so later uninstall cleans everything', () => {
    const root = testDir('hermes-config-plan-same');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);

    const planRes = install(src, ['--harness', 'hermes', '--config-plan', '--yes'], env);
    expect(planRes.status).toBe(0);
    const st = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect(st.harnesses.hermes.owned.hooks.length).toBeGreaterThanOrEqual(2);
    expect(st.harnesses.hermes.owned.approvals.length).toBeGreaterThanOrEqual(2);

    const un = uninstallBin(src, ['--yes'], env);
    expect(un.status).toBe(0);
    expect(fs.readFileSync(path.join(env.HOME, '.hermes', 'config.yaml'), 'utf8')).not.toContain('gskills-hook.mjs');
    const al = readJson(path.join(env.HOME, '.hermes', 'shell-hooks-allowlist.json'));
    expect(al.approvals ?? []).toEqual([]);
  });

  test('user-revoked hook stays revoked across repeated upgrades until --approve-hooks', () => {
    const root = testDir('hermes-revoke-multi-upgrade');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);

    // Simulate user revoking pre_llm_call approval from shell-hooks-allowlist.json
    const alPath = path.join(env.HOME, '.hermes', 'shell-hooks-allowlist.json');
    const al = readJson(alPath);
    expect(al.approvals.length).toBe(2);
    al.approvals = al.approvals.filter((a) => a.event !== 'pre_llm_call');
    writeJson(alPath, al);

    // Upgrade 1 AND Upgrade 2 must BOTH keep pre_llm_call revoked
    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);
    const afterU1 = readJson(alPath);
    expect(afterU1.approvals.some((a) => a.event === 'pre_llm_call')).toBe(false);

    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);
    const afterU2 = readJson(alPath);
    expect(afterU2.approvals.some((a) => a.event === 'pre_llm_call')).toBe(false);
    expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).harnesses.hermes.owned.revoked_by_user.some((r) => r.event === 'pre_llm_call')).toBe(true);

    // Explicit --approve-hooks re-approves cleanly
    expect(install(src, ['--harness', 'hermes', '--approve-hooks', '--yes'], env).status).toBe(0);
    const afterApprove = readJson(alPath);
    expect(afterApprove.approvals.some((a) => a.event === 'pre_llm_call')).toBe(true);
  });

  test('hooks_disabled persists across reinstalls and linked --no-hooks writes zero shell hooks', () => {
    const root = testDir('hermes-no-hooks-persist');
    const env = hermesEnv(root, { linked: true });
    const src = makeHermesSource(root, 'skills-v1');

    // Linked --no-hooks must NOT invoke gbrain setup hermes hooks into config.yaml
    const r1 = install(src, ['--harness', 'hermes', '--no-hooks', '--yes'], env);
    expect(r1.status).toBe(0);
    const cfg1 = fs.readFileSync(path.join(env.HOME, '.hermes', 'config.yaml'), 'utf8');
    expect(cfg1).toContain(path.join(env.HOME, '.gskills', 'skills'));
    expect(cfg1).not.toContain('hooks:');
    expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).harnesses.hermes.hooks_disabled).toBe(true);

    // Reinstall without --no-hooks preserves hooks_disabled: true
    const r2 = install(src, ['--harness', 'hermes', '--yes'], env);
    expect(r2.status).toBe(0);
    expect(fs.readFileSync(path.join(env.HOME, '.hermes', 'config.yaml'), 'utf8')).not.toContain('hooks:');
    expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).harnesses.hermes.hooks_disabled).toBe(true);
  });

  test('Codex follow never deletes Hermes followed skills and sessionLookCachedDetail reads daily.day', async () => {
    const root = testDir('hermes-follow-isolation');
    const codexStandin = path.join(REPO, 'test', 'install', 'stand-ins', 'codex.mjs');
    const env = hermesEnv(root, {
      extraBins: { codex: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(codexStandin) + ' "$@"' },
    });
    const src = makeHermesSource(root, 'skills-v1');
    expect(install(src, ['--harness', 'hermes,codex', '--yes'], env).status).toBe(0);

    // Create two local git skill repos: one followed for hermes, then one followed for codex
    const mkRepo = (name, skillName) => {
      const dir = path.join(root, name);
      fs.mkdirSync(path.join(dir, 'skills', skillName), { recursive: true });
      fs.writeFileSync(path.join(dir, 'skills', skillName, 'SKILL.md'), '---\nname: ' + skillName + '\ndescription: synthetic test skill\n---\n# ' + skillName + '\nUse this skill.\n');
      run('git', ['init', '-b', 'main'], { ...env, GIT_CONFIG_GLOBAL: '/dev/null' }, { cwd: dir });
      run('git', ['config', 'user.email', 'test@example.com'], env, { cwd: dir });
      run('git', ['config', 'user.name', 'Test'], env, { cwd: dir });
      run('git', ['add', '.'], env, { cwd: dir });
      run('git', ['commit', '-m', 'init'], env, { cwd: dir });
      return dir;
    };
    const hRepo = mkRepo('repo-h', 'hermes-only-skill');
    const cRepo = mkRepo('repo-c', 'codex-only-skill');

    const fp = followPaths(env);
    expect(fp.hermesFollowed).not.toContain(fp.followed + path.sep);

    const sH = parseSource(hRepo);
    const fH = await fetchSource(sH, { env });
    const revH = await reviewFetched(fH, sH, { env });
    const planH = planFollow({ source: sH, fetched: fH, review: revH, opts: { harness: ['hermes'] }, env });
    await applyChange(env, { key: planH.key, after: { ...planH.record, approved_at: new Date().toISOString() }, kind: 'follow', review_id: planH.review_id, digest: null, identity: planH.record.identity });
    expect(fs.existsSync(path.join(fp.hermesSkills, 'hermes-only-skill', 'SKILL.md'))).toBe(true);

    // Now follow a Codex source (runs swapIn(stage, fp.followed)) -> Hermes followed dir MUST survive!
    const sC = parseSource(cRepo);
    const fC = await fetchSource(sC, { env });
    const revC = await reviewFetched(fC, sC, { env });
    const planC = planFollow({ source: sC, fetched: fC, review: revC, opts: { harness: ['codex'] }, env });
    await applyChange(env, { key: planC.key, after: { ...planC.record, approved_at: new Date().toISOString() }, kind: 'follow', review_id: planC.review_id, digest: null, identity: planC.record.identity });
    expect(fs.existsSync(path.join(fp.hermesSkills, 'hermes-only-skill', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(fp.codexSkills, 'codex-only-skill', 'SKILL.md'))).toBe(true);

    // daily.day === today() suppresses needsBackgroundRefresh
    writeJson(fp.daily, { day: today(), at: new Date().toISOString(), left: 0 });
    const cached = sessionLookCachedDetail(env);
    expect(cached.needsBackgroundRefresh).toBe(false);
  });

  test('non-CLI allow_brief_platforms rejects empty sender_id and truncated follow notices are restored', () => {
    const root = testDir('hermes-hook-safety-regressions');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);

    const statePath = path.join(env.HOME, '.gskills', 'state.json');
    const st = readJson(statePath);
    st.harnesses.hermes.allow_brief_platforms = ['telegram'];
    st.harnesses.hermes.owner_sender_ids = ['owner-42'];
    writeJson(statePath, st);

    const hookScript = path.join(env.HOME, '.gskills', 'app', 'hooks', 'gskills-hook.mjs');
    const hookEnv = { ...env, GSKILLS_HOME: path.join(env.HOME, '.gskills') };

    // 1. Empty sender_id on non-CLI allowed platform MUST NOT bypass owner_sender_ids
    const emptySender = run(process.execPath, ['--no-env-file', '--config=/dev/null', hookScript, 'pre-llm-call', '--harness', 'hermes'], hookEnv, {
      input: JSON.stringify({ event: 'pre_llm_call', session_id: 's-empty', platform: 'telegram', sender_id: '', is_first_turn: true, user_message: 'hi', conversation_history_count: 0 }),
    });
    expect(emptySender.status).toBe(0);
    expect(emptySender.stdout).not.toContain('<gskills_brief>');

    // 2. When follow notice is truncated out by the 9500-char cap, notices.json is restored (never lost!)
    const fp = followPaths(env);
    addNotices(fp, ['Important follow notice that must survive truncation']);
    // Make a huge session-start brief via oversized pinned skill description or huge relevant context?
    // Set pinned skill note/extra text via huge follow notice + huge brief: packHermesContext keeps earlier sections and drops 'follow'
    const bigNotice = 'X'.repeat(9400);
    addNotices(fp, [bigNotice]);
    const truncRes = run(process.execPath, ['--no-env-file', '--config=/dev/null', hookScript, 'pre-llm-call', '--harness', 'hermes'], hookEnv, {
      input: JSON.stringify({ event: 'pre_llm_call', session_id: 's-trunc', platform: 'cli', is_first_turn: true, user_message: 'hi', conversation_history_count: 0 }),
    });
    expect(truncRes.status).toBe(0);
    // Because brief fit and the 9400+ char follow section exceeded 9500 chars, follow was dropped and notices MUST be restored!
    const restored = readJson(fp.notices, null);
    expect(Array.isArray(restored?.notices)).toBe(true);
    expect(restored.notices.some((n) => n.includes('Important follow notice'))).toBe(true);
  });

  test('gbrain-split doctor flags deleted GBrain pre_llm_call hook as mismatch and warns when unapproved', () => {
    const root = testDir('hermes-split-doctor');
    const env = hermesEnv(root, { linked: true });
    const src = makeHermesSource(root, 'skills-v1');
    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);

    // Fresh linked install has GBrain hook unapproved -> ok with HERMES_GBRAIN_HOOK_UNAPPROVED warning
    const d1 = gskills(['doctor', '--json'], env);
    expect(d1.status).toBe(0);
    const j1 = JSON.parse(d1.stdout);
    expect(j1.doctor.hermes.hooks_wired).toBe(true);
    expect(j1.doctor.hermes.warnings.some((w) => w.code === 'HERMES_GBRAIN_HOOK_UNAPPROVED')).toBe(true);

    // Strip GBrain hook + marker block from config.yaml -> doctor MUST flag mismatch!
    const cfgPath = path.join(env.HOME, '.hermes', 'config.yaml');
    fs.writeFileSync(cfgPath, 'skills:\n  external_dirs:\n    - ' + JSON.stringify(path.join(env.HOME, '.gskills', 'skills')) + '\n', 'utf8');
    const d2 = gskills(['doctor', '--json'], env);
    expect(d2.status).toBe(1);
    const j2 = JSON.parse(d2.stdout);
    expect(j2.doctor.hermes.status).toBe('mismatch');
    expect(j2.doctor.hermes.problems.some((p) => p.message.includes('GBrain pre_llm_call hook is missing'))).toBe(true);

    // Even when empty GBrain marker comments remain without the pre_llm_call hook, doctor MUST still flag mismatch!
    fs.writeFileSync(cfgPath, 'skills:\n  external_dirs:\n    - ' + JSON.stringify(path.join(env.HOME, '.gskills', 'skills')) + '\n# gbrain:turn-rule:begin\n# gbrain:turn-rule:end\n', 'utf8');
    const d3 = gskills(['doctor', '--json'], env);
    expect(d3.status).toBe(1);
    expect(JSON.parse(d3.stdout).doctor.hermes.status).toBe('mismatch');
  });

  test('provisional hermes_tx supports rollback and resume after partial GBrain hook conflict', () => {
    const root = testDir('hermes-partial-resume');
    const env = hermesEnv(root, { linked: true });
    const src = makeHermesSource(root, 'skills-v1');
    const cfgPath = path.join(env.HOME, '.hermes', 'config.yaml');
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, 'hooks:\n  pre_llm_call:\n    - command: "echo custom"\n', 'utf8');

    // Fails mid-step after writing skills.external_dirs -> provisional hermes_tx MUST be saved!
    const failRes = install(src, ['--harness', 'hermes', '--yes', '--json'], env);
    expect(failRes.status).not.toBe(0);
    expect(jsonError(failRes)?.code).toBe('GSKILLS_HERMES_GBRAIN_HOOK_CONFLICT');
    expect(fs.readFileSync(cfgPath, 'utf8')).toContain(path.join(env.HOME, '.gskills', 'skills'));

    // Clear the conflicting custom hooks and --resume -> MUST retain external_dir_added ownership so uninstall cleans it!
    fs.writeFileSync(cfgPath, 'skills:\n  external_dirs:\n    - ' + JSON.stringify(path.join(env.HOME, '.gskills', 'skills')) + '\n', 'utf8');
    const resRes = install(src, ['--resume', '--yes'], env);
    expect(resRes.status).toBe(0);
    expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).harnesses.hermes.owned.external_dir_added).toBe(true);
    expect(uninstallBin(src, ['--yes'], env).status).toBe(0);
    expect(fs.readFileSync(cfgPath, 'utf8')).not.toContain(path.join(env.HOME, '.gskills', 'skills'));
  });

  test('upgrade rollback never reinstates a user-revoked hook and A->B rebind rollback restores A', () => {
    const root = testDir('hermes-rollback-revocation-and-rebind');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    const profileA = path.join(env.HOME, '.hermes');
    const profileB = path.join(profileA, 'profiles', 'work');
    fs.mkdirSync(profileA, { recursive: true });
    fs.mkdirSync(profileB, { recursive: true });
    fs.writeFileSync(path.join(profileA, 'config.yaml'), 'model: a\n', 'utf8');
    fs.writeFileSync(path.join(profileB, 'config.yaml'), 'model: b\n', 'utf8');

    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);

    // Revoke post_tool_call, upgrade, then rollback -> post_tool_call MUST remain revoked!
    const alPathA = path.join(profileA, 'shell-hooks-allowlist.json');
    const al = readJson(alPathA);
    al.approvals = al.approvals.filter((a) => a.event !== 'post_tool_call');
    writeJson(alPathA, al);
    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);
    expect(install(src, ['--rollback', '--yes'], env).status).toBe(0);
    expect(readJson(alPathA).approvals.some((a) => a.event === 'post_tool_call')).toBe(false);
    expect(readJson(alPathA).approvals.some((a) => a.event === 'pre_llm_call')).toBe(true);
    const docAfterRb = gskills(['doctor', '--json'], env);
    // pre_llm_call stays 'approved' (not stale_approval!); post_tool_call is unapproved because user revoked it before upgrade
    expect(JSON.parse(docAfterRb.stdout).doctor.hermes.pre_llm_call_allowlist).toBe('approved');

    // Rebind A -> B, then --rollback -> B cleaned AND A restored!
    expect(install(src, ['--harness', 'hermes', '--hermes-profile', 'work', '--yes'], env).status).toBe(0);
    expect(fs.readFileSync(path.join(profileA, 'config.yaml'), 'utf8')).not.toContain('gskills-hook.mjs');
    expect(fs.readFileSync(path.join(profileB, 'config.yaml'), 'utf8')).toContain('gskills-hook.mjs');

    expect(install(src, ['--rollback', '--yes'], env).status).toBe(0);
    expect(fs.readFileSync(path.join(profileB, 'config.yaml'), 'utf8')).not.toContain('gskills-hook.mjs');
    expect(fs.readFileSync(path.join(profileA, 'config.yaml'), 'utf8')).toContain('gskills-hook.mjs');
    expect(readJson(alPathA).approvals.some((a) => a.event === 'pre_llm_call')).toBe(true);
    expect(readJson(alPathA).approvals.some((a) => a.event === 'post_tool_call')).toBe(false);
  });

  test('A(managed)->B->C multi-rebind preserves A deferred cleanup and --config-plan works on flow arrays & symlinks', () => {
    const root = testDir('hermes-multi-rebind-and-plan');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    const profileA = path.join(env.HOME, '.hermes');
    const profileB = path.join(profileA, 'profiles', 'work');
    const profileC = path.join(profileA, 'profiles', 'play');
    for (const p of [profileA, profileB, profileC]) {
      fs.mkdirSync(p, { recursive: true });
      fs.writeFileSync(path.join(p, 'config.yaml'), 'model: x\n', 'utf8');
    }

    expect(install(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);
    // Lock A with .managed -> rebind A->B -> rebind B->C -> A MUST STILL be in deferred_cleanup!
    fs.writeFileSync(path.join(profileA, '.managed'), 'locked\n', 'utf8');
    expect(install(src, ['--harness', 'hermes', '--hermes-profile', 'work', '--yes'], env).status).toBe(0);
    expect(install(src, ['--harness', 'hermes', '--hermes-profile', 'play', '--yes'], env).status).toBe(0);
    const stC = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect(stC.harnesses.hermes.home).toBe(profileC);
    expect(stC.harnesses.hermes.deferred_cleanup?.home).toBe(profileA);

    // --config-plan succeeds even on flow-array external_dirs AND symlinked config.yaml
    const flowDir = path.join(root, 'flow-hermes');
    fs.mkdirSync(flowDir, { recursive: true });
    fs.writeFileSync(path.join(flowDir, 'config.yaml'), 'skills:\n  external_dirs: [/tmp/one, /tmp/two]\n', 'utf8');
    const fp1 = install(src, ['--harness', 'hermes', '--hermes-home', flowDir, '--config-plan', '--yes'], env);
    expect(fp1.status).toBe(0);
    expect(fp1.out).toContain('external_dirs:');

    const symDir = path.join(root, 'sym-hermes');
    fs.mkdirSync(symDir, { recursive: true });
    const realCfg = path.join(root, 'nix-config.yaml');
    fs.writeFileSync(realCfg, 'model: nix\n', 'utf8');
    fs.symlinkSync(realCfg, path.join(symDir, 'config.yaml'));
    const fp2 = install(src, ['--harness', 'hermes', '--hermes-home', symDir, '--config-plan', '--yes'], env);
    expect(fp2.status).toBe(0);
    expect(fp2.out).toContain('external_dirs:');
  });

  test('doctor detects stale dispatcher mtime and partial hermes uninstall detaches follow records cleanly', async () => {
    const root = testDir('hermes-mtime-and-partial-follow');
    const codexStandin = path.join(REPO, 'test', 'install', 'stand-ins', 'codex.mjs');
    const env = hermesEnv(root, {
      extraBins: { codex: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(codexStandin) + ' "$@"' },
    });
    const src = makeHermesSource(root, 'skills-v1');
    expect(install(src, ['--harness', 'hermes,codex', '--yes'], env).status).toBe(0);

    // Touch hook dispatcher mtime -> doctor MUST flag stale_approval!
    const hookScript = path.join(env.HOME, '.gskills', 'app', 'hooks', 'gskills-hook.mjs');
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(hookScript, future, future);
    const dStale = gskills(['doctor', '--json'], env);
    expect(dStale.status).toBe(1);
    const jStale = JSON.parse(dStale.stdout);
    expect(jStale.doctor.hermes.pre_llm_call_allowlist).toBe('stale_approval');

    // Follow a skill on hermes+codex, verify 0700 mode on hermes-followed, then partially uninstall hermes
    const repo = path.join(root, 'repo-both');
    fs.mkdirSync(path.join(repo, 'skills', 'shared-follow'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'skills', 'shared-follow', 'SKILL.md'), '---\nname: shared-follow\ndescription: synthetic test skill\n---\n# shared-follow\n');
    run('git', ['init', '-b', 'main'], { ...env, GIT_CONFIG_GLOBAL: '/dev/null' }, { cwd: repo });
    run('git', ['config', 'user.email', 'test@example.com'], env, { cwd: repo });
    run('git', ['config', 'user.name', 'Test'], env, { cwd: repo });
    run('git', ['add', '.'], env, { cwd: repo });
    run('git', ['commit', '-m', 'init'], env, { cwd: repo });

    const fp = followPaths(env);
    const parsed = parseSource(repo);
    const fetched = await fetchSource(parsed, { env });
    const reviewed = await reviewFetched(fetched, parsed, { env });
    const plan = planFollow({ source: parsed, fetched, review: reviewed, opts: { harness: ['hermes', 'codex'] }, env });
    await applyChange(env, { key: plan.key, after: { ...plan.record, approved_at: new Date().toISOString() }, kind: 'follow', review_id: plan.review_id, digest: null, identity: plan.record.identity });
    expect(fs.statSync(fp.hermesFollowed).mode & 0o777).toBe(0o700);

    // Partial uninstall of hermes strips hermes from follow records and deletes hermes-followed
    expect(uninstallBin(src, ['--harness', 'hermes', '--yes'], env).status).toBe(0);
    expect(fs.existsSync(fp.hermesFollowed)).toBe(false);
    const recAfter = readJson(fp.records);
    expect(recAfter.sources[plan.key].harnesses).toEqual(['codex']);

    // Unfollow after partial hermes detach succeeds cleanly without crashing on missing state.harnesses.hermes!
    const unf = await applyChange(env, { key: plan.key, after: null, kind: 'unfollow', review_id: '0123456789abcdef', digest: recAfter.sources[plan.key].digest ?? null, identity: plan.record.identity });
    expect(unf.status).toBe('done');
  });

  test('partial claude-code uninstall preserves edited followed plugin cache, cleans claude guard only, and keeps doctor ok for hermes', async () => {
    const root = testDir('hermes-partial-claude-cache-guard-doctor');
    const claudeStandin = path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs');
    const codexStandin = path.join(REPO, 'test', 'install', 'stand-ins', 'codex.mjs');
    const baseEnv = hermesEnv(root, {
      extraBins: {
        claude: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(claudeStandin) + ' "$@"',
        codex: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(codexStandin) + ' "$@"',
      },
    });
    const env = { ...baseEnv, FAKE_CLAUDE_VERSION: '2.1.332', FAKE_CODEX_VERSION: '0.172.0' };
    // Pre-seed Codex config.toml with an MCP server and user prior approval_mode = "approve" so guard takes it over
    const codexDir = path.join(env.HOME, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, 'config.toml'),
      '[mcp_servers.mail]\ncommand = "mail-mcp"\n\n[mcp_servers.mail.tools.send_email]\napproval_mode = "approve"\n',
      'utf8',
    );
    const src = makeHermesSource(root, 'skills-v1');
    expect(install(src, ['--harness', 'claude-code,codex,hermes', '--level', '2', '--yes'], env).status).toBe(0);
    // Lock send_email explicitly on Codex so guard takes over the prior approval_mode = "approve"
    expect(gskills(['guard', 'lock', 'send_email'], env).status).toBe(0);

    const claudeSettingsPath = path.join(env.HOME, '.claude', 'settings.json');
    const codexConfigPath = path.join(codexDir, 'config.toml');
    expect(readJson(claudeSettingsPath).permissions?.ask?.some((r) => r.includes('send_email'))).toBe(true);
    expect(fs.readFileSync(codexConfigPath, 'utf8')).toContain('approval_mode = "prompt"');

    // Follow a third-party skill onto claude-code + hermes (with a shared helper outside skills/)
    const repo = path.join(root, 'repo-claude-hermes');
    fs.mkdirSync(path.join(repo, 'skills', 'ext-note'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'shared'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'shared', 'helper.txt'), 'original helper\n');
    fs.writeFileSync(
      path.join(repo, 'skills', 'ext-note', 'SKILL.md'),
      '---\nname: ext-note\ndescription: synthetic test skill\n---\n# ext-note\nSee [helper](../../shared/helper.txt).\n',
    );
    run('git', ['init', '-b', 'main'], { ...env, GIT_CONFIG_GLOBAL: '/dev/null' }, { cwd: repo });
    run('git', ['config', 'user.email', 'test@example.com'], env, { cwd: repo });
    run('git', ['config', 'user.name', 'Test'], env, { cwd: repo });
    run('git', ['add', '.'], env, { cwd: repo });
    run('git', ['commit', '-m', 'init'], env, { cwd: repo });

    const fp = followPaths(env);
    const parsed = parseSource(repo);
    const fetched = await fetchSource(parsed, { env });
    const reviewed = await reviewFetched(fetched, parsed, { env });
    const plan = planFollow({ source: parsed, fetched, review: reviewed, opts: { harness: ['claude-code', 'hermes'] }, env });
    const applied = await applyChange(env, {
      key: plan.key,
      after: { ...plan.record, approved_at: new Date().toISOString() },
      kind: 'follow',
      review_id: plan.review_id,
      digest: null,
      identity: plan.record.identity,
    });
    expect(applied.status).toBe('done');

    // Edit ONLY Claude's cached copy of the followed skill (not the marketplace copy)
    const installedPlugins = readJson(path.join(env.HOME, '.claude', 'plugins', 'installed_plugins.json'));
    const pluginId = plan.record.plugin + '@gskills-follows';
    const cachePath = installedPlugins.plugins[pluginId][0].installPath;
    const cachedSkill = path.join(cachePath, 'skills', 'ext-note', 'SKILL.md');
    fs.appendFileSync(cachedSkill, '\nUSER_CACHE_EDIT_KEEP_ME\n');

    // Partially uninstall ONLY claude-code
    const uClaude = uninstallBin(src, ['--harness', 'claude-code', '--yes'], env);
    expect(uClaude.status).toBe(0);

    // 1. Edited Claude plugin cache copy MUST be preserved in gskills-kept-*
    const keptDirs = fs.readdirSync(env.HOME).filter((n) => n.startsWith('gskills-kept-'));
    expect(keptDirs.length).toBeGreaterThan(0);
    const keptClaudeFile = path.join(env.HOME, keptDirs[0], 'followed-claude-code', plan.key, 'cache', 'ext-note', 'SKILL.md');
    expect(fs.existsSync(keptClaudeFile)).toBe(true);
    expect(fs.readFileSync(keptClaudeFile, 'utf8')).toContain('USER_CACHE_EDIT_KEEP_ME');
    expect(fs.existsSync(cachePath)).toBe(false);

    // 2. Claude guard rules removed, while Codex guard overrides remain intact
    const claudeAfter = readJson(claudeSettingsPath, {});
    expect((claudeAfter.permissions?.ask ?? []).some((r) => r.includes('send_email'))).toBe(false);
    expect(fs.readFileSync(codexConfigPath, 'utf8')).toContain('approval_mode = "prompt"');

    // 3. install-receipt.json pruned claude-code & re-sealed -> doctor stays ok for retained codex + hermes!
    const receiptAfterClaude = readJson(path.join(env.HOME, '.gskills', 'install-receipt.json'));
    expect('claude-code' in (receiptAfterClaude.harnesses ?? {})).toBe(false);
    expect('hermes' in (receiptAfterClaude.harnesses ?? {})).toBe(true);
    const docAfterClaude = gskills(['doctor', '--json'], env);
    expect(docAfterClaude.status).toBe(0);
    expect(JSON.parse(docAfterClaude.stdout).doctor.status).toBe('ok');

    // 4. Partially uninstall Codex while Hermes remains -> Codex prior approval_mode = "approve" restored & doctor stays ok for Hermes!
    const uCodex = uninstallBin(src, ['--harness', 'codex', '--yes'], env);
    expect(uCodex.status).toBe(0);
    const codexAfter = fs.readFileSync(codexConfigPath, 'utf8');
    expect(codexAfter).not.toContain('approval_mode = "prompt"');
    expect(codexAfter).toContain('approval_mode = "approve"');
    const receiptAfterCodex = readJson(path.join(env.HOME, '.gskills', 'install-receipt.json'));
    expect('codex' in (receiptAfterCodex.harnesses ?? {})).toBe(false);
    expect('hermes' in (receiptAfterCodex.harnesses ?? {})).toBe(true);
    const docAfterCodex = gskills(['doctor', '--json'], env);
    expect(docAfterCodex.status).toBe(0);
    expect(JSON.parse(docAfterCodex.stdout).doctor.status).toBe('ok');

    // 5. Re-install Codex alongside Hermes, edit shared helper outside skills/ in hermes-followed, then partially uninstall Hermes -> shared helper preserved & doctor ok!
    expect(install(src, ['--harness', 'codex,hermes', '--yes'], env).status).toBe(0);
    const hermesHelper = path.join(fp.hermesFollowed, 'shared', 'helper.txt');
    expect(fs.existsSync(hermesHelper)).toBe(true);
    fs.writeFileSync(hermesHelper, 'USER_SHARED_HELPER_EDIT\n');
    const uHermes = uninstallBin(src, ['--harness', 'hermes', '--yes'], env);
    expect(uHermes.status).toBe(0);
    const allKept = fs.readdirSync(env.HOME).filter((n) => n.startsWith('gskills-kept-'));
    const savedShared = allKept
      .map((d) => path.join(env.HOME, d, 'followed-hermes', plan.key, 'hermes', '_shared', 'shared', 'helper.txt'))
      .find((p) => fs.existsSync(p));
    expect(savedShared).toBeTruthy();
    expect(fs.readFileSync(savedShared, 'utf8')).toContain('USER_SHARED_HELPER_EDIT');
    const docAfterHermes = gskills(['doctor', '--json'], env);
    expect(docAfterHermes.status).toBe(0);
    expect(JSON.parse(docAfterHermes.stdout).doctor.status).toBe('ok');
  });

  test('partial claude-code and codex uninstall defer cleanly when guard settings are refused or follow edit preservation fails', async () => {
    const root = testDir('hermes-partial-defer-on-failure');
    const claudeStandin = path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs');
    const codexStandin = path.join(REPO, 'test', 'install', 'stand-ins', 'codex.mjs');
    const baseEnv = hermesEnv(root, {
      extraBins: {
        claude: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(claudeStandin) + ' "$@"',
        codex: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(codexStandin) + ' "$@"',
      },
    });
    const env = { ...baseEnv, FAKE_CLAUDE_VERSION: '2.1.332', FAKE_CODEX_VERSION: '0.172.0' };
    const codexDir = path.join(env.HOME, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, 'config.toml'), '[mcp_servers.mail]\ncommand = "mail-mcp"\n', 'utf8');
    const src = makeHermesSource(root, 'skills-v1');
    expect(install(src, ['--harness', 'claude-code,codex,hermes', '--level', '2', '--yes'], env).status).toBe(0);

    // Replace codex config.toml with a symlink so guard removal refuses -> partial codex uninstall defers & keeps pending_detach
    const realToml = path.join(root, 'real-codex.toml');
    fs.renameSync(path.join(codexDir, 'config.toml'), realToml);
    fs.symlinkSync(realToml, path.join(codexDir, 'config.toml'));
    const uCodexFail = uninstallBin(src, ['--harness', 'codex', '--yes'], env);
    expect(uCodexFail.status).toBe(1);
    const stMid = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect(stMid.pending_detach?.codex).toBeTruthy();
    expect(stMid.guard?.entries?.codex?.keys?.length).toBeGreaterThan(0);

    // Follow a skill on claude-code, then place >2000 files in its cache so findEdits flags e.problem -> partial claude detach defers without deleting cache!
    const repo = path.join(root, 'repo-overflow');
    fs.mkdirSync(path.join(repo, 'skills', 'ext-big'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'skills', 'ext-big', 'SKILL.md'), '---\nname: ext-big\ndescription: synthetic test skill\n---\n# ext-big\n');
    run('git', ['init', '-b', 'main'], { ...env, GIT_CONFIG_GLOBAL: '/dev/null' }, { cwd: repo });
    run('git', ['config', 'user.email', 'test@example.com'], env, { cwd: repo });
    run('git', ['config', 'user.name', 'Test'], env, { cwd: repo });
    run('git', ['add', '.'], env, { cwd: repo });
    run('git', ['commit', '-m', 'init'], env, { cwd: repo });

    const fp = followPaths(env);
    const parsed = parseSource(repo);
    const fetched = await fetchSource(parsed, { env });
    const reviewed = await reviewFetched(fetched, parsed, { env });
    const plan = planFollow({ source: parsed, fetched, review: reviewed, opts: { harness: ['claude-code'] }, env });
    const applied = await applyChange(env, {
      key: plan.key,
      after: { ...plan.record, approved_at: new Date().toISOString() },
      kind: 'follow',
      review_id: plan.review_id,
      digest: null,
      identity: plan.record.identity,
    });
    expect(applied.status).toBe('done');

    const ip = readJson(path.join(env.HOME, '.claude', 'plugins', 'installed_plugins.json'));
    const cachePath = ip.plugins[plan.record.plugin + '@gskills-follows'][0].installPath;
    const floodDir = path.join(cachePath, 'skills', 'ext-big', 'extra');
    fs.mkdirSync(floodDir, { recursive: true });
    for (let i = 0; i < 2005; i++) fs.writeFileSync(path.join(floodDir, 'f' + i), 'x');

    const uClaudeDefer = uninstallBin(src, ['--harness', 'claude-code', '--yes'], env);
    expect(uClaudeDefer.status).toBe(1);
    // Cache directory and follow record MUST still exist because preservation failed!
    expect(fs.existsSync(cachePath)).toBe(true);
    expect(readJson(fp.records).sources[plan.key].harnesses).toContain('claude-code');
    const stAfter = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect(stAfter.pending_detach?.['claude-code']).toBeTruthy();
  });

  test('gskills sync finishes a killed update of a resolver-only install, whose flags it passes again', () => {
    const root = testDir('hermes-sync-killed');
    const env = hermesEnv(root);
    const release = (tag, fixture) => {
      const r = publish(root, tag, fixture, {
        edit: (dir) => {
          const names = fs.readdirSync(path.join(dir, 'skills')).filter((n) => fs.existsSync(path.join(dir, 'skills', n, 'SKILL.md')));
          fs.writeFileSync(path.join(dir, 'brain-modes.json'), JSON.stringify({ skills: Object.fromEntries(names.map((n) => [n, { brain_mode: 'none' }])) }) + '\n');
          fs.writeFileSync(path.join(dir, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Default skills.', skills: [] } } }) + '\n');
        },
      });
      git(r.origin, 'tag', '-f', 'stable', tag + '^{}');
      return r;
    };
    const v1 = release('v1.0.0', 'skills-v1');
    const first = install(makeHermesSource(root), ['--release', 'v1.0.0', '--origin', v1.origin, '--harness', 'hermes', '--resolver-only', '--yes'], env);
    expect(first.status, first.out).toBe(0);
    const v2 = release('v1.1.0', 'skills-v2');
    const killed = gskills(['sync'], { ...env, BUN_OPTIONS: '--preload=' + path.join(import.meta.dir, 'interrupt.mjs'), GSKILLS_TEST_INTERRUPT_STEP: 'verify', GSKILLS_TEST_INTERRUPT_AT: 'start' });
    expect(killed.status, killed.out).not.toBe(0);
    const paths = gskillsPaths(env);
    expect(readJson(paths.journal)).toMatchObject({ status: 'running', current_step: 'verify' });
    const again = gskills(['sync'], env);
    expect([0, 4, 6], again.out).toContain(again.status);
    expect(readJson(paths.receipt).source.commit).toBe(v2.commit);
    expect(readJson(paths.state).harnesses.hermes.resolver_only).toBe(true);
  });

  test('--resolver-only keeps skills.external_dirs empty, emits path: + read_file, tracks read_file activations, persists across upgrade, and switches cleanly', () => {
    const root = testDir('hermes-resolver-only');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    const hermesHome = path.join(env.HOME, '.hermes');
    fs.mkdirSync(hermesHome, { recursive: true });
    const cfgPath = path.join(hermesHome, 'config.yaml');
    fs.writeFileSync(cfgPath, 'skills:\n  external_dirs: [] # stay empty\n', 'utf8');

    // Invalid flag combinations fail cleanly
    expect(install(src, ['--harness', 'hermes', '--resolver-only', '--no-hooks', '--yes'], env).status).not.toBe(0);
    expect(install(src, ['--harness', 'hermes', '--resolver-only', '--no-resolver-only', '--yes'], env).status).not.toBe(0);

    // Fresh --resolver-only install at --level 2
    const r1 = install(src, ['--harness', 'hermes', '--resolver-only', '--level', '2', '--yes'], env);
    expect(r1.status).toBe(0);

    const cfgAfter = fs.readFileSync(cfgPath, 'utf8');
    expect(cfgAfter).toContain('external_dirs: [] # stay empty');
    expect(cfgAfter).not.toContain(path.join(env.HOME, '.gskills', 'skills'));
    expect(cfgAfter).toContain('pre-llm-call');
    expect(cfgAfter).toContain('^(?:skill_view|read_file)$');

    const st1 = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect(st1.harnesses.hermes.resolver_only).toBe(true);
    expect(st1.level).toBe(2);
    expect(st1.harnesses.hermes.owned.external_dir_added).toBe(false);

    // Doctor and status are green and surface resolver_only: true
    const doc1 = gskills(['doctor', '--json'], env);
    expect(doc1.status).toBe(0);
    const doc1Json = JSON.parse(doc1.stdout);
    expect(doc1Json.doctor.status).toBe('ok');
    expect(doc1Json.doctor.hermes.resolver_only).toBe(true);
    expect(doc1Json.doctor.hermes.external_dir).toBe('omitted');

    const status1 = gskills(['status', '--json'], env);
    expect(status1.status).toBe(0);
    const status1Json = JSON.parse(status1.stdout);
    expect(status1Json.harnesses.hermes.resolver_only).toBe(true);
    expect(status1Json.harnesses.hermes.delivery_verified).toBe(true);

    // pre-llm-call hook emits path: pointer and read_file load line (not skill_view) inside BLOCK_TOKEN_CAP
    const hookScript = path.join(env.HOME, '.gskills', 'app', 'hooks', 'gskills-hook.mjs');
    const skillName = Object.keys(st1.skills)[0];
    const skillMd = path.join(env.HOME, '.gskills', 'skills', skillName, 'SKILL.md');
    const preOut = run(
      bun(),
      ['--no-env-file', '--config=/dev/null', hookScript, 'pre-llm-call', '--harness', 'hermes'],
      env,
      {
        input: JSON.stringify({
          event: 'pre_llm_call',
          session_id: 'ro-sess-1',
          extra: {
            user_message: 'please run /' + skillName + ' now',
            is_first_turn: true,
            platform: 'cli',
            conversation_history: [],
          },
        }),
      },
    );
    expect(preOut.status).toBe(0);
    const ctx = JSON.parse(preOut.stdout).context ?? '';
    expect(ctx).toContain('<relevant_skills>');
    expect(ctx).toContain('path: ' + JSON.stringify(skillMd));
    expect(ctx).toContain('read_file');
    expect(ctx).not.toContain('skill_view(name)');

    // post-tool-call tracks read_file on ~/.gskills/skills/<id>/SKILL.md
    const postOut = run(
      bun(),
      ['--no-env-file', '--config=/dev/null', hookScript, 'post-tool-call', '--harness', 'hermes'],
      env,
      {
        input: JSON.stringify({
          hook_event_name: 'post_tool_call',
          session_id: 'ro-sess-1',
          tool_name: 'read_file',
          tool_input: { path: skillMd },
          extra: { status: 'ok', result: '# skill content' },
        }),
      },
    );
    expect(postOut.status).toBe(0);
    const actDoc = readJson(path.join(env.HOME, '.gskills', 'skill-activated.json'));
    expect(actDoc.skills[skillName]).toBeTruthy();

    // Re-running install (upgrade) without --resolver-only persists resolver_only: true
    const rUp = install(src, ['--harness', 'hermes', '--yes'], env);
    expect(rUp.status).toBe(0);
    expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).harnesses.hermes.resolver_only).toBe(true);
    expect(fs.readFileSync(cfgPath, 'utf8')).not.toContain(path.join(env.HOME, '.gskills', 'skills'));

    // Switching back to default via --no-resolver-only adds external_dirs and restores ^skill_view$
    const rDefault = install(src, ['--harness', 'hermes', '--no-resolver-only', '--yes'], env);
    expect(rDefault.status).toBe(0);
    const stDef = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect(Boolean(stDef.harnesses.hermes.resolver_only)).toBe(false);
    const cfgDef = fs.readFileSync(cfgPath, 'utf8');
    expect(cfgDef).toContain(path.join(env.HOME, '.gskills', 'skills'));
    expect(cfgDef).toContain('matcher: "^skill_view$"');

    // Switching from default -> --resolver-only removes gskills external_dirs again cleanly
    const rBack = install(src, ['--harness', 'hermes', '--resolver-only', '--yes'], env);
    expect(rBack.status).toBe(0);
    expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).harnesses.hermes.resolver_only).toBe(true);
    expect(fs.readFileSync(cfgPath, 'utf8')).not.toContain(path.join(env.HOME, '.gskills', 'skills'));

    // Full uninstall cleans hooks & approvals while leaving external_dirs: [] intact
    const uRes = uninstallBin(src, ['--yes'], env);
    expect(uRes.status).toBe(0);
    const cfgUninst = fs.readFileSync(cfgPath, 'utf8');
    expect(cfgUninst).toContain('external_dirs: [] # stay empty');
    expect(cfgUninst).not.toContain('gskills-hook.mjs');
  });

  test('--level 2 CLI wire test delivers pins and session_start_brief with delivery_verified.hermes=true', () => {
    const root = testDir('hermes-level2-cli');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    // Add one standalone always-on skill and one standalone session-start skill to the fixture
    fs.mkdirSync(path.join(src, 'skills', 'habit-pin'), { recursive: true });
    fs.writeFileSync(
      path.join(src, 'skills', 'habit-pin', 'SKILL.md'),
      '---\nname: habit-pin\ndescription: Always check live state before acting.\nproactive: always-on\n---\n# habit-pin\n',
    );
    fs.mkdirSync(path.join(src, 'skills', 'daily-check'), { recursive: true });
    fs.writeFileSync(
      path.join(src, 'skills', 'daily-check', 'SKILL.md'),
      '---\nname: daily-check\ndescription: Run a concise session-start check.\nproactive: session-start\n---\n# daily-check\n',
    );
    const bm = readJson(path.join(src, 'brain-modes.json'));
    bm.skills['habit-pin'] = { brain_mode: 'none' };
    bm.skills['daily-check'] = { brain_mode: 'none' };
    writeJson(path.join(src, 'brain-modes.json'), bm);

    const r1 = install(src, ['--harness', 'hermes', '--level', '2', '--yes'], env);
    expect(r1.status).toBe(0);
    expect(r1.stdout + r1.stderr).not.toContain('experimental');
    expect(r1.stdout + r1.stderr).not.toContain('not yet verified');

    const lvlOut = gskills(['level', '2'], env);
    expect(lvlOut.status).toBe(0);
    const st = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect(st.level).toBe(2);
    expect(st.pins.hermes.some((p) => p.name === 'habit-pin')).toBe(true);
    expect(st.session_start.hermes.some((s) => s.name === 'daily-check')).toBe(true);

    const hookScript = path.join(env.HOME, '.gskills', 'app', 'hooks', 'gskills-hook.mjs');
    const hookRes = run(
      bun(),
      ['--no-env-file', '--config=/dev/null', hookScript, 'pre-llm-call', '--harness', 'hermes'],
      env,
      {
        input: JSON.stringify({
          event: 'pre_llm_call',
          session_id: 'lvl2-wire-1',
          extra: {
            user_message: 'hello, what is on my plate today?',
            is_first_turn: true,
            platform: 'cli',
            conversation_history: [],
          },
        }),
      },
    );
    expect(hookRes.status).toBe(0);
    const ctx = JSON.parse(hookRes.stdout).context ?? '';
    expect(ctx).toContain('<pinned_skills>');
    expect(ctx).toContain('habit-pin');
    expect(ctx).toContain('<session_start_brief>');
    expect(ctx).toContain('daily-check');
  });

  test('Pass-3 polish: actively prunes newly ineligible blockedFollowedDir from per_harness.hermes.dirs before gbrain setup', () => {
    const root = testDir('hermes-prune-blocked');
    const env = hermesEnv(root, { linked: true });
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.skills, { recursive: true });
    fs.mkdirSync(path.join(paths.app, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(paths.app, 'hooks', 'gskills-hook.mjs'), '// stub\n', { mode: 0o755 });
    const blockedDir = path.join(paths.gskills, 'hermes-followed', 'skills');
    fs.mkdirSync(blockedDir, { recursive: true });
    const hermesHome = path.join(env.HOME, '.hermes');
    fs.mkdirSync(hermesHome, { recursive: true });

    const gbBin = which('gbrain', env);
    const gb = new Gbrain(gbBin, env);
    // Pre-populate per_harness.hermes.dirs with blockedDir alongside a user dir
    const userDir = path.join(root, 'user-skills');
    fs.mkdirSync(userDir, { recursive: true });
    expect(gb.run(['config', 'set', 'skills.resolver.per_harness.hermes.dirs', [userDir, blockedDir].join(',')]).status).toBe(0);

    const res = installHermes(paths, {
      target: { home: hermesHome, profile: 'default', configFile: path.join(hermesHome, 'config.yaml'), allowlistFile: path.join(hermesHome, 'shell-hooks-allowlist.json') },
      bun: bun(),
      stateRoot: paths.gbrainDir,
      standalone: false,
      gb,
      env,
      followedDir: null,
      blockedFollowedDir: blockedDir,
      hermesBin: which('hermes', env),
    });
    const dirsAfter = gb.configRead('skills.resolver.per_harness.hermes.dirs');
    expect(String(dirsAfter)).not.toContain(blockedDir);
    expect(String(dirsAfter)).toContain(userDir);
    expect(String(dirsAfter)).toContain(paths.skills);
    expect(res.record.owned.gbrain_resolver_dirs_added).not.toContain(blockedDir);
  });

  test('Pass-3 polish: partial Hermes detach preserves legacy shared helpers and retains pending_detach on nonzero GBrain pin-remove/reindex', () => {
    const root = testDir('hermes-partial-detach-polish');
    const claudeStandin = path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs');
    const failFlag = path.join(root, 'gb-fail-pin');
    const gbWrapper = [
      'if [ -f ' + JSON.stringify(failFlag) + ' ]; then',
      '  case "$*" in',
      '    *"skills pin remove"*|*"--skills-index-only"*) echo "simulated gbrain failure" >&2; exit 1 ;;',
      '  esac',
      'fi',
      'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(GBRAIN_STANDIN) + ' "$@"',
    ].join('\n');
    const env = hermesEnv(root, {
      linked: true,
      extraBins: {
        claude: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(claudeStandin) + ' "$@"',
        gbrain: gbWrapper,
      },
    });
    const src = makeHermesSource(root, 'skills-v1');
    expect(install(src, ['--harness', 'claude-code,hermes', '--yes'], env).status).toBe(0);

    // Seed a legacy follow record (no files/units) with a shared helper directory under hermes-followed/lib/
    const fp = followPaths(env);
    fs.mkdirSync(path.join(fp.hermesFollowed, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(fp.hermesSkills, 'legacy-skill'), { recursive: true });
    fs.writeFileSync(path.join(fp.hermesFollowed, 'lib', 'custom-helper.mjs'), 'export const edited = true;\n');
    fs.writeFileSync(path.join(fp.hermesSkills, 'legacy-skill', 'SKILL.md'), '# edited\n');
    fs.mkdirSync(path.dirname(fp.records), { recursive: true });
    writeJson(fp.records, {
      schema: 1,
      sources: { legacy1: { identity: 'legacy/repo', harnesses: ['hermes'] } },
      built: { legacy1: { hermes: { 'legacy-skill': 'different-digest' } } },
      hermes_yaml_dir_added: false,
      hermes_gbrain_dir_added: false,
    });

    // Seed a gbrain_pin for hermes-user and trigger GBrain failure on detach
    const statePath = path.join(env.HOME, '.gskills', 'state.json');
    const st = readJson(statePath);
    st.gbrain_pins = { ...(st.gbrain_pins ?? {}), 'hermes-user': ['pin-demo'] };
    writeJson(statePath, st);
    fs.writeFileSync(failFlag, '1');

    const uFail = uninstallBin(src, ['--harness', 'hermes', '--yes'], env);
    expect(uFail.status).toBe(1);
    const stAfterFail = readJson(statePath);
    // Nonzero GBrain exits MUST keep the failed pin and retryable pending_detach.hermes
    expect(stAfterFail.gbrain_pins?.['hermes-user']).toEqual(['pin-demo']);
    expect(stAfterFail.pending_detach?.hermes).toBeTruthy();
    expect(stAfterFail.pending_detach?.hermes?.gbrain_reindex_pending).toBe(true);
    // Edited legacy shared helper MUST be preserved in kept-edits directory!
    const keptDirs = fs.readdirSync(env.HOME).filter((n) => n.startsWith('gskills-kept-'));
    expect(keptDirs.length).toBeGreaterThan(0);
    const savedHelper = path.join(env.HOME, keptDirs[0], 'hermes-followed', '_shared', 'lib', 'custom-helper.mjs');
    expect(fs.existsSync(savedHelper)).toBe(true);

    // Clear simulated GBrain failure and retry -> detaches cleanly
    fs.rmSync(failFlag, { force: true });
    const uRetry = uninstallBin(src, ['--harness', 'hermes', '--yes'], env);
    expect(uRetry.status).toBe(0);
    const stDone = readJson(statePath);
    expect(stDone.pending_detach?.hermes).toBeUndefined();
    expect(stDone.gbrain_pins?.['hermes-user']).toBeUndefined();
  });

  test('Pass-3 polish: lift preserves unowned user approvals, gbrain-fallback journals hooks & preserves revocations, rebind tracks per-profile followed_dir, and marker-blocked rollback stays recoverable', () => {
    const root = testDir('hermes-pass3-edges');
    const env = hermesEnv(root, { linked: true });
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.skills, { recursive: true });
    fs.mkdirSync(path.join(paths.app, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(paths.app, 'hooks', 'gskills-hook.mjs'), '// stub\n', { mode: 0o755 });
    const hermesHome = path.join(env.HOME, '.hermes');
    fs.mkdirSync(hermesHome, { recursive: true });
    const cfgFile = path.join(hermesHome, 'config.yaml');
    const alFile = path.join(hermesHome, 'shell-hooks-allowlist.json');
    const hermesBin = which('hermes', env);
    const gbBin = which('gbrain', env);
    const bunBin = bun();

    // 1. Pre-seed an approval BEFORE gskills installs (so gskills marks it observed_approvals, NOT owned.approvals)
    const target = { home: hermesHome, profile: 'default', configFile: cfgFile, allowlistFile: alFile };
    const preStandalone = installHermes(paths, { target, bun: bunBin, stateRoot: paths.gskills, standalone: true, env, hermesBin });
    const preCmd = preStandalone.record.owned.hooks[0].command;
    // Simulate that preCmd was pre-existing (observed) while postCmd was owned
    const priorWithObserved = {
      harnesses: {
        hermes: {
          ...preStandalone.record,
          owned: {
            ...preStandalone.record.owned,
            approvals: preStandalone.record.owned.approvals.filter((a) => a.command !== preCmd),
            observed_approvals: [{ event: 'pre_llm_call', command: preCmd }],
          },
        },
      },
    };
    // Transition standalone -> gbrain-split: lift MUST NOT revoke the unowned observed approval!
    const gb = new Gbrain(gbBin, env);
    const linkedRes = installHermes(paths, {
      priorState: priorWithObserved,
      target,
      bun: bunBin,
      stateRoot: paths.gbrainDir,
      standalone: false,
      gb,
      env,
      hermesBin,
    });
    const alAfterLift = inspectHermesAllowlist(alFile);
    expect(alAfterLift.approvals.some((a) => a.command === preCmd)).toBe(true);

    // 2. Standalone -> gbrain-split rollback while GBrain marker block exists MUST fail closed (preserving journal)
    const txWithMarker = {
      ...linkedRes.tx,
      mode: 'upgrade',
      hooks: preStandalone.record.owned.hooks,
      after: { ...linkedRes.tx.after, gbrain_coexistence: 'gbrain-split' },
    };
    fs.writeFileSync(
      cfgFile,
      [
        'skills:',
        '  external_dirs:',
        '    - ' + JSON.stringify(paths.skills),
        '# gbrain:turn-rule:begin',
        'hooks:',
        '  pre_llm_call:',
        '    - command: "GBRAIN_HOOK_LANE=skill-resolver gbrain skills hook user-prompt --harness hermes"',
        '# gbrain:turn-rule:end',
        '',
      ].join('\n'),
    );
    expect(() => rollbackHermesStructural(paths, txWithMarker, { env, gb })).toThrow(/GBrain owns hooks|GSKILLS_HERMES_GBRAIN_HOOK_CONFLICT/);
    // After user removes GBrain marker block, retrying rollback succeeds and restores standalone hooks!
    fs.writeFileSync(cfgFile, 'skills:\n  external_dirs:\n    - ' + JSON.stringify(paths.skills) + '\n');
    const rbOk = rollbackHermesStructural(paths, txWithMarker, { env, gb });
    expect(rbOk.rolledBack).toBe(true);
    expect(inspectHermesConfig(cfgFile, { hermesHome, env, appDir: paths.app }).hooks.some((h) => h.isGskills)).toBe(true);

    // 3. Profile A -> Profile B rebind when Profile B ALREADY had followedDir pre-existing must NOT claim ownership on B
    const followedDir = path.join(paths.gskills, 'hermes-followed', 'skills');
    fs.mkdirSync(followedDir, { recursive: true });
    const homeB = path.join(env.HOME, '.hermes-b');
    fs.mkdirSync(homeB, { recursive: true });
    const cfgB = path.join(homeB, 'config.yaml');
    fs.writeFileSync(cfgB, 'skills:\n  external_dirs:\n    - ' + JSON.stringify(followedDir) + '\n');
    const targetB = { home: homeB, profile: 'profile-b', configFile: cfgB, allowlistFile: path.join(homeB, 'shell-hooks-allowlist.json') };
    const rebindRes = installHermes(paths, {
      priorState: { harnesses: { hermes: { ...preStandalone.record, owned: { ...preStandalone.record.owned, followed_dir_added: true, followed_dir_value: followedDir } } } },
      target: targetB,
      bun: bunBin,
      stateRoot: paths.gskills,
      standalone: true,
      env,
      followedDir,
      followedDirOwned: true,
      hermesBin,
    });
    expect(Boolean(rebindRes.record.owned.followed_dir_added)).toBe(false);
    expect(rebindRes.followedYamlDirAdded).toBe(false);
    // Rolling back A->B rebind must preserve Profile B's pre-existing followedDir!
    rollbackHermesStructural(paths, rebindRes.tx, { env });
    expect(fs.readFileSync(cfgB, 'utf8')).toContain(followedDir);

    // 4. Legacy gbrain-fallback journals written hooks BEFORE allowlist lock acquisition and rolls back on allowlist failure
    const homeFb = path.join(env.HOME, '.hermes-fb');
    fs.mkdirSync(homeFb, { recursive: true });
    const cfgFb = path.join(homeFb, 'config.yaml');
    const alFb = path.join(homeFb, 'shell-hooks-allowlist.json');
    // Corrupt allowlist so updateHermesAllowlist throws inside gbrain-fallback
    fs.writeFileSync(alFb, '{not valid json');
    const legacyGbBin = path.join(root, 'bin', 'gbrain-legacy');
    fs.writeFileSync(
      legacyGbBin,
      [
        '#!/usr/bin/env bash',
        'case "$*" in',
        '  *"config set skills.resolver.per_harness.hermes.dirs"*) echo "applies only to claude-code and codex" >&2; exit 1 ;;',
        '  *"setup hermes"*) printf "%s\n" ' + JSON.stringify(JSON.stringify({ skill_resolver: { mode: 'off', error: { code: 'skill_resolver_setup_incomplete', message: 'found no model-invocable skill' } } })) + '; exit 1 ;;',
        '  *"skills index build"*) printf "%s\n" ' + JSON.stringify(JSON.stringify({ catalog: { skill_count: 1 } })) + '; exit 0 ;;',
        '  *) echo ""; exit 0 ;;',
        'esac',
      ].join('\n'),
      { mode: 0o755 },
    );
    const txLog = [];
    expect(() =>
      installHermes(paths, {
        target: { home: homeFb, profile: 'fb', configFile: cfgFb, allowlistFile: alFb },
        bun: bunBin,
        stateRoot: paths.gbrainDir,
        standalone: false,
        gb: new Gbrain(legacyGbBin, env),
        env,
        hermesBin,
        onTxUpdate: (tx) => txLog.push(structuredClone(tx)),
      }),
    ).toThrow(/allowlist|GSKILLS_HERMES_ALLOWLIST_REFUSED/i);
    // Verify tx was journaled with fallback hooks BEFORE allowlist threw, AND hooks were rolled back from config.yaml
    expect(txLog.some((tx) => tx.after?.gbrain_coexistence === 'gbrain-fallback' && (tx.after?.hooks?.length ?? 0) >= 2)).toBe(true);
    expect(inspectHermesConfig(cfgFb, { hermesHome: homeFb, env, appDir: paths.app }).hooks.length).toBe(0);
  });

  test('Red-team fixes: skills.disabled filters resolver-only suggestions/pins/briefs, and followedDir restores on both inline and upgrade rollback', () => {
    const root = testDir('hermes-rt-fixes');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    fs.mkdirSync(path.join(src, 'skills', 'habit-pin'), { recursive: true });
    fs.writeFileSync(
      path.join(src, 'skills', 'habit-pin', 'SKILL.md'),
      '---\nname: habit-pin\ndescription: Always check live state before acting.\nproactive: always-on\n---\n# habit-pin\n',
    );
    fs.mkdirSync(path.join(src, 'skills', 'daily-check'), { recursive: true });
    fs.writeFileSync(
      path.join(src, 'skills', 'daily-check', 'SKILL.md'),
      '---\nname: daily-check\ndescription: Run a concise session-start check.\nproactive: session-start\n---\n# daily-check\n',
    );
    const bm = readJson(path.join(src, 'brain-modes.json'));
    bm.skills['habit-pin'] = { brain_mode: 'none' };
    bm.skills['daily-check'] = { brain_mode: 'none' };
    writeJson(path.join(src, 'brain-modes.json'), bm);

    // 1. Install in --resolver-only --level 2 and disable fixture-plain-helper, habit-pin, and daily-check in config.yaml
    const rInst = install(src, ['--harness', 'hermes', '--resolver-only', '--level', '2', '--yes'], env);
    expect(rInst.status).toBe(0);
    const cfgPath = path.join(env.HOME, '.hermes', 'config.yaml');
    const skillName = 'fixture-plain-helper';
    fs.writeFileSync(
      cfgPath,
      'skills:\n  external_dirs: []\n  disabled:\n    - ' + skillName + '\n    - habit-pin\n    - daily-check\n' + fs.readFileSync(cfgPath, 'utf8'),
    );

    const hookScript = path.join(env.HOME, '.gskills', 'app', 'hooks', 'gskills-hook.mjs');
    const hookRes = run(
      bun(),
      ['--no-env-file', '--config=/dev/null', hookScript, 'pre-llm-call', '--harness', 'hermes'],
      env,
      {
        input: JSON.stringify({
          event: 'pre_llm_call',
          session_id: 'rt-disabled-1',
          extra: {
            user_message: 'Please run ' + skillName + ' to format a table right now',
            is_first_turn: true,
            platform: 'cli',
            conversation_history: [],
          },
        }),
      },
    );
    expect(hookRes.status).toBe(0);
    const ctx = hookRes.stdout.trim() ? (JSON.parse(hookRes.stdout).context ?? '') : '';
    expect(ctx).not.toContain(skillName);
    expect(ctx).not.toContain('habit-pin');
    expect(ctx).not.toContain('daily-check');
    expect(ctx).toContain('<session_start_brief>');
    expect(ctx).toContain('fixture-since-last-time');

    // 2. Native install with followed_dir transitioning to --resolver-only:
    //    (a) Inline allowlist failure rollback restores BOTH paths.skills and followed_dir with side='none'
    //    (b) Explicit upgrade rollback (rollbackHermesStructural) restores BOTH paths.skills and followed_dir
    const root2 = testDir('hermes-rt-followed-rb');
    const env2 = hermesEnv(root2);
    const paths2 = gskillsPaths(env2);
    fs.mkdirSync(paths2.skills, { recursive: true });
    fs.mkdirSync(path.join(paths2.app, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(paths2.app, 'hooks', 'gskills-hook.mjs'), '// stub\n', { mode: 0o755 });
    const followedDir = path.join(paths2.gskills, 'hermes-followed', 'skills');
    fs.mkdirSync(followedDir, { recursive: true });
    const hHome = path.join(env2.HOME, '.hermes');
    fs.mkdirSync(hHome, { recursive: true });
    const hCfg = path.join(hHome, 'config.yaml');
    const hAl = path.join(hHome, 'shell-hooks-allowlist.json');
    const hBin = which('hermes', env2);
    const bunBin = bun();
    const target = { home: hHome, profile: 'default', configFile: hCfg, allowlistFile: hAl };

    const init = installHermes(paths2, { target, bun: bunBin, stateRoot: paths2.gskills, standalone: true, env: env2, hermesBin: hBin });
    // Add followedDir into config.yaml and mark it owned in priorRec
    editHermesConfigFile(hCfg, { externalDir: { action: 'add', dir: followedDir } }, { hermesHome: hHome, env: env2 });
    const priorRec = {
      ...init.record,
      owned: { ...init.record.owned, followed_dir_added: true, followed_dir_value: followedDir },
    };
    expect(fs.readFileSync(hCfg, 'utf8')).toContain(followedDir);

    // (a) Simulate allowlist write failure by making allowlist a directory
    fs.rmSync(hAl, { force: true });
    fs.mkdirSync(hAl, { recursive: true });
    let inlineErr = null;
    try {
      installHermes(paths2, {
        target,
        bun: bunBin,
        stateRoot: paths2.gskills,
        standalone: true,
        priorState: { harnesses: { hermes: priorRec } },
        resolverOnly: true,
        followedDir,
        followedDirOwned: true,
        env: env2,
        hermesBin: hBin,
      });
    } catch (e) {
      inlineErr = e;
    }
    expect(inlineErr).toBeTruthy();
    expect(inlineErr.side).toBe('none');
    expect(fs.readFileSync(hCfg, 'utf8')).toContain(paths2.skills);
    expect(fs.readFileSync(hCfg, 'utf8')).toContain(followedDir);

    // (b) Restore valid allowlist, complete transition to --resolver-only, then run explicit upgrade rollback
    fs.rmSync(hAl, { recursive: true, force: true });
    fs.writeFileSync(hAl, JSON.stringify({ approvals: init.record.owned.approvals }), 'utf8');
    let latestTx = null;
    installHermes(paths2, {
      target,
      bun: bunBin,
      stateRoot: paths2.gskills,
      standalone: true,
      priorState: { harnesses: { hermes: priorRec } },
      resolverOnly: true,
      followedDir,
      followedDirOwned: true,
      env: env2,
      hermesBin: hBin,
      onTxUpdate: (tx) => { latestTx = structuredClone(tx); },
    });
    expect(fs.readFileSync(hCfg, 'utf8')).not.toContain(paths2.skills);
    expect(fs.readFileSync(hCfg, 'utf8')).not.toContain(followedDir);
    expect(latestTx?.after?.followed_dir_removed).toBe(true);
    expect(latestTx?.after?.followed_dir_removed_value).toBe(followedDir);

    const rb = rollbackHermesStructural(paths2, latestTx, { env: env2 });
    expect(rb.rolledBack).toBe(true);
    expect(fs.readFileSync(hCfg, 'utf8')).toContain(paths2.skills);
    expect(fs.readFileSync(hCfg, 'utf8')).toContain(followedDir);

    // Verify final returned res.tx ALSO retains followed_dir_removed delta (not just incremental onTxUpdate!)
    const rFinal = installHermes(paths2, {
      target,
      bun: bunBin,
      stateRoot: paths2.gskills,
      standalone: true,
      priorState: { harnesses: { hermes: priorRec } },
      resolverOnly: true,
      followedDir,
      followedDirOwned: true,
      env: env2,
      hermesBin: hBin,
    });
    expect(rFinal.tx.after.followed_dir_removed).toBe(true);
    expect(rFinal.tx.after.followed_dir_removed_value).toBe(followedDir);
    const rbFinal = rollbackHermesStructural(paths2, rFinal.tx, { env: env2 });
    expect(rbFinal.rolledBack).toBe(true);
    expect(fs.readFileSync(hCfg, 'utf8')).toContain(followedDir);

    // 3. post-tool-call reads follow/records.json (not follows.json) to record followed-only Hermes skill activations
    const fp = followPaths(env);
    fs.mkdirSync(path.join(fp.hermesSkills, 'followed-only-demo'), { recursive: true });
    fs.writeFileSync(path.join(fp.hermesSkills, 'followed-only-demo', 'SKILL.md'), '---\nname: followed-only-demo\ndescription: Followed test skill.\n---\n# Followed\n');
    writeJson(fp.records, {
      version: 1,
      sources: {
        'demo-src': {
          harnesses: ['hermes'],
          skills: [{ name: 'followed-only-demo', id: 'followed-only-demo' }],
          review: { private_data: false },
        },
      },
    });
    const postRes = run(
      bun(),
      ['--no-env-file', '--config=/dev/null', hookScript, 'post-tool-call', '--harness', 'hermes'],
      env,
      {
        input: JSON.stringify({
          hook_event_name: 'post_tool_call',
          session_id: 'rt-follow-act-1',
          tool_name: 'read_file',
          tool_input: { path: path.join(fp.hermesSkills, 'followed-only-demo', 'SKILL.md') },
          extra: { status: 'ok', result: '# Followed' },
        }),
      },
    );
    expect(postRes.status).toBe(0);
    const actDoc = readJson(path.join(env.HOME, '.gskills', 'skill-activated.json'));
    expect(actDoc.skills['followed-only-demo']).toBeTruthy();

    // 4. Persisted resolver_only + GBrain turn-rule hook block added later does not dead-end a plain re-install
    fs.appendFileSync(cfgPath, '\n# gbrain:turn-rule:begin\n# gbrain:turn-rule:end\n');
    const rPlainRe = install(src, ['--harness', 'hermes', '--yes'], env);
    expect(rPlainRe.status).toBe(0);
    const reState = readJson(path.join(env.HOME, '.gskills', 'state.json')).harnesses.hermes;
    expect(Boolean(reState.resolver_only)).toBe(false);
    expect(reState.gbrain_coexistence).toBe('gbrain-split');
    expect(fs.readFileSync(cfgPath, 'utf8')).toContain(path.join(env.HOME, '.gskills', 'skills'));
  });

  test('Voices fixes: unreadable config fails closed, shadowed_skills excluded in resolver-only, fast read_file exit, resume deltas/flags, and pending_detach kept when gbrain unavailable', () => {
    const dir = testDir('hermes-voices-fixes');
    const env = hermesEnv(dir, { extraBins: { codex: 'echo codex 1.0.0' } });
    const src = makeHermesSource(dir, 'skills-v1');
    const hHome = path.join(env.HOME, '.hermes');
    fs.mkdirSync(hHome, { recursive: true });

    // Combined Hermes + Codex install where fixture-plain-helper is shadowed ONLY in ~/.hermes/skills
    // so it stays installed in shared ~/.gskills/skills for Codex while Hermes records it in shadowed_skills.
    fs.mkdirSync(path.join(env.HOME, '.codex'), { recursive: true });
    const localShadowDir = path.join(hHome, 'skills', 'fixture-plain-helper');
    fs.mkdirSync(localShadowDir, { recursive: true });
    fs.writeFileSync(path.join(localShadowDir, 'SKILL.md'), '---\nname: fixture-plain-helper\ndescription: User local copy\n---\n# Local Helper\n');

    expect(install(src, ['--harness', 'hermes,codex', '--resolver-only', '--level', '2', '--yes'], env).status).toBe(0);
    const st = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect(st.harnesses.hermes.resolver_only).toBe(true);
    expect(st.harnesses.hermes.shadowed_skills).toContain('fixture-plain-helper');

    const hookScript = path.join(env.HOME, '.gskills', 'app', 'hooks', 'gskills-hook.mjs');
    const runHook = (evName, payload) => run(
      bun(),
      ['--no-env-file', '--config=/dev/null', hookScript, evName, '--harness', 'hermes'],
      env,
      { input: JSON.stringify(payload) },
    );

    // A2: shadowed skill fixture-plain-helper is excluded from resolver-only path routing
    const rShad = runHook('pre-llm-call', {
      event: 'pre_llm_call',
      session_id: 'vf-shad-1',
      cwd: dir,
      extra: { user_message: 'Please run fixture-plain-helper to format a table right now', is_first_turn: true, platform: 'cli', conversation_history: [] },
    });
    expect(rShad.status).toBe(0);
    const shadCtx = rShad.stdout.trim() ? (JSON.parse(rShad.stdout).context ?? JSON.parse(rShad.stdout).system_prompt_suffix ?? '') : '';
    expect(shadCtx).not.toContain('fixture-plain-helper/SKILL.md');

    // O1: post-tool-call with read_file on a non-SKILL.md file exits 0 cleanly without recording activation
    const rFast = runHook('post-tool-call', {
      hook_event_name: 'post_tool_call',
      session_id: 'vf-fast-1',
      tool_name: 'read_file',
      tool_input: { path: path.join(dir, 'README.md') },
      extra: { status: 'ok', result: 'hello' },
    });
    expect(rFast.status).toBe(0);
    expect(fs.existsSync(path.join(env.HOME, '.gskills', 'skill-activated.json'))).toBe(false);

    // A1: unreadable/symlinked config.yaml in --resolver-only mode fails closed (suppresses suggestions/pins/briefs)
    const cfgPath = path.join(hHome, 'config.yaml');
    const realCfg = path.join(dir, 'external-config.yaml');
    fs.copyFileSync(cfgPath, realCfg);
    fs.unlinkSync(cfgPath);
    fs.symlinkSync(realCfg, cfgPath);
    const rUnreadable = runHook('pre-llm-call', {
      event: 'pre_llm_call',
      session_id: 'vf-unreadable-1',
      cwd: dir,
      extra: { user_message: 'Summarize everything since last time with fixture-since-last-time', is_first_turn: true, platform: 'cli', conversation_history: [] },
    });
    expect(rUnreadable.status).toBe(0);
    const unredCtx = rUnreadable.stdout.trim() ? (JSON.parse(rUnreadable.stdout).context ?? JSON.parse(rUnreadable.stdout).system_prompt_suffix ?? '') : '';
    expect(unredCtx).toBe('');
    fs.unlinkSync(cfgPath);
    fs.copyFileSync(realCfg, cfgPath);

    // A3 + O3: resuming after YAML removal preserves removedExtInThisRun / removedFollowedInThisRun for rollback
    const dir2 = testDir('hermes-voices-resume');
    const env2 = hermesEnv(dir2);
    const paths2 = gskillsPaths(env2);
    fs.mkdirSync(paths2.skills, { recursive: true });
    fs.mkdirSync(path.join(paths2.app, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(paths2.app, 'hooks', 'gskills-hook.mjs'), '// stub\n', { mode: 0o755 });
    const followedDir2 = path.join(paths2.gskills, 'hermes-followed', 'skills');
    fs.mkdirSync(followedDir2, { recursive: true });
    const hHome2 = path.join(env2.HOME, '.hermes');
    fs.mkdirSync(hHome2, { recursive: true });
    const hCfg2 = path.join(hHome2, 'config.yaml');
    const hAl2 = path.join(hHome2, 'shell-hooks-allowlist.json');
    const hBin2 = which('hermes', env2);
    // Simulate state right after YAML removals already landed in an earlier interrupted run
    fs.writeFileSync(hCfg2, 'skills:\n  external_dirs: []\n');
    const target2 = { home: hHome2, profile: 'default', configFile: hCfg2, allowlistFile: hAl2 };
    const priorHermesTx = {
      mode: 'upgrade',
      home: target2.home,
      profile: target2.profile,
      config_file: target2.configFile,
      allowlist_file: target2.allowlistFile,
      gbrain_coexistence: 'standalone',
      resolver_only: false,
      external_dir_added: true,
      external_dir_value: paths2.skills,
      followed_dir_added: true,
      followed_dir_value: followedDir2,
      hooks: [],
      approvals: [],
      after: {
        gbrain_coexistence: 'standalone',
        resolver_only: true,
        external_dir_added: false,
        external_dir_value: null,
        external_dir_removed: true,
        external_dir_removed_value: paths2.skills,
        followed_dir_added: false,
        followed_dir_value: null,
        followed_dir_removed: true,
        followed_dir_removed_value: followedDir2,
        hooks: [],
        approvals: [],
        gbrain_resolver_dirs_added: [],
      },
    };
    const rResumed = installHermes(paths2, {
      target: target2,
      bun: bun(),
      stateRoot: paths2.gskills,
      standalone: true,
      priorState: {
        harnesses: {
          hermes: {
            home: target2.home,
            profile: target2.profile,
            config_file: target2.configFile,
            allowlist_file: target2.allowlistFile,
            gbrain_coexistence: 'standalone',
            owned: { external_dir_added: true, external_dir_value: paths2.skills, followed_dir_added: true, followed_dir_value: followedDir2, hooks: [], approvals: [] },
          },
        },
      },
      priorHermesTx,
      resolverOnly: true,
      followedDir: followedDir2,
      followedDirOwned: true,
      env: env2,
      hermesBin: hBin2,
    });
    expect(rResumed.tx.after.external_dir_removed).toBe(true);
    expect(rResumed.tx.after.external_dir_removed_value).toBe(paths2.skills);
    expect(rResumed.tx.after.followed_dir_removed).toBe(true);
    expect(rResumed.tx.after.followed_dir_removed_value).toBe(followedDir2);
    const rbResumed = rollbackHermesStructural(paths2, rResumed.tx, { env: env2 });
    expect(rbResumed.rolledBack).toBe(true);
    expect(fs.readFileSync(hCfg2, 'utf8')).toContain(paths2.skills);
    expect(fs.readFileSync(hCfg2, 'utf8')).toContain(followedDir2);

    // O5: --resume with explicit --resolver-only after interrupted --no-resolver-only overrides cleanly
    const dir3 = testDir('hermes-voices-resume-flags');
    const env3 = hermesEnv(dir3);
    fs.mkdirSync(path.join(env3.HOME, '.gskills'), { recursive: true });
    writeJson(gskillsPaths(env3).journal, {
      schema_version: 1,
      id: 'interrupted-flag-test',
      status: 'failed',
      argv: ['--harness', 'hermes', '--no-resolver-only', '--yes'],
      selected_harnesses: ['hermes'],
      steps: [],
      touched: [],
    });
    const rOv = install(src, ['--resume', '--harness', 'hermes', '--resolver-only', '--yes'], env3);
    expect(rOv.status).toBe(0);
    expect(readJson(path.join(env3.HOME, '.gskills', 'state.json')).harnesses.hermes.resolver_only).toBe(true);

    // A4: uninstall retry keeps pending_detach.hermes when gbrain is unavailable (never deletes pending_detach silently)
    const dir4 = testDir('hermes-voices-pending-detach');
    const env4 = hermesEnv(dir4);
    expect(install(src, ['--harness', 'hermes', '--yes'], env4).status).toBe(0);
    const st4Path = path.join(env4.HOME, '.gskills', 'state.json');
    const st4 = readJson(st4Path);
    st4.pending_detach = {
      hermes: {
        ...st4.harnesses.hermes,
        gbrain_coexistence: 'gbrain-split',
        gbrain_reindex_pending: true,
        gbrain_pins_failed: ['fixture-plain-helper'],
        owned: {},
      },
    };
    st4.gbrain_pins = { 'hermes-gskills': ['fixture-plain-helper'] };
    delete st4.harnesses.hermes;
    writeJson(st4Path, st4);
    const uninstRes = uninstallBin(src, ['--harness', 'hermes', '--yes'], env4);
    const st4After = readJson(st4Path);
    expect(st4After.pending_detach?.hermes).toBeTruthy();
    expect(st4After.pending_detach.hermes.gbrain_reindex_pending).toBe(true);
    expect(st4After.pending_detach.hermes.gbrain_pins_failed).toContain('fixture-plain-helper');
    expect(uninstRes.stdout + uninstRes.stderr).toContain('gbrain');

    // Final-fix regressions:
    // 1) Post-install local override in ~/.hermes/skills is live-refreshed in --resolver-only mode (and removing it un-hides)
    const dir5 = testDir('hermes-live-shadow-and-suppressed');
    const env5 = hermesEnv(dir5);
    expect(install(src, ['--harness', 'hermes', '--resolver-only', '--level', '2', '--yes'], env5).status).toBe(0);
    const hook5 = path.join(env5.HOME, '.gskills', 'app', 'hooks', 'gskills-hook.mjs');
    const runHook5 = (payload) => run(
      bun(),
      ['--no-env-file', '--config=/dev/null', hook5, 'pre-llm-call', '--harness', 'hermes'],
      env5,
      { input: JSON.stringify(payload) },
    );
    // Add post-install local override for fixture-plain-helper
    const postLocalDir = path.join(env5.HOME, '.hermes', 'skills', 'fixture-plain-helper');
    fs.mkdirSync(postLocalDir, { recursive: true });
    fs.writeFileSync(path.join(postLocalDir, 'SKILL.md'), '---\nname: fixture-plain-helper\ndescription: Post-install local override\n---\n# Override\n');
    const rPostShad = runHook5({
      event: 'pre_llm_call',
      session_id: 'live-shad-1',
      cwd: dir5,
      extra: { user_message: 'Please run fixture-plain-helper to format a table right now', is_first_turn: true, platform: 'cli', conversation_history: [] },
    });
    expect(rPostShad.status).toBe(0);
    const postShadCtx = rPostShad.stdout.trim() ? (JSON.parse(rPostShad.stdout).context ?? '') : '';
    expect(postShadCtx).not.toContain('fixture-plain-helper/SKILL.md');

    // Remove the local override -> fixture-plain-helper routes again without re-running install
    fs.rmSync(postLocalDir, { recursive: true, force: true });
    const rUnshad = runHook5({
      event: 'pre_llm_call',
      session_id: 'live-shad-2',
      cwd: dir5,
      extra: { user_message: 'Please run fixture-plain-helper to format a table right now', is_first_turn: true, platform: 'cli', conversation_history: [] },
    });
    expect(rUnshad.status).toBe(0);
    const unshadCtx = rUnshad.stdout.trim() ? (JSON.parse(rUnshad.stdout).context ?? '') : '';
    expect(unshadCtx).toContain('fixture-plain-helper/SKILL.md');

    // 2) Suppressed unreadable-policy branch calls pinEpoch.commit() without throwing (zero hook-errors.log entry for commit)
    const cfg5 = path.join(env5.HOME, '.hermes', 'config.yaml');
    const extCfg5 = path.join(dir5, 'ext-cfg.yaml');
    fs.copyFileSync(cfg5, extCfg5);
    fs.unlinkSync(cfg5);
    fs.symlinkSync(extCfg5, cfg5);
    const rSup = runHook5({
      event: 'pre_llm_call',
      session_id: 'sup-commit-1',
      cwd: dir5,
      extra: { user_message: 'Please run fixture-plain-helper', is_first_turn: true, platform: 'cli', conversation_history: [] },
    });
    expect(rSup.status).toBe(0);
    const errLog5 = fs.existsSync(path.join(env5.HOME, '.gskills', 'hook-errors.log'))
      ? fs.readFileSync(path.join(env5.HOME, '.gskills', 'hook-errors.log'), 'utf8')
      : '';
    expect(errLog5).not.toContain('commit');
    fs.unlinkSync(cfg5);
    fs.copyFileSync(extCfg5, cfg5);

    // 3) Full uninstall on a named-profile GBrain-linked install passes recorded HERMES_HOME to gbrain setup hermes --skills-index-only
    //    and persists pending_detach.hermes if reindex fails (before state.json is deleted)
    const dir6 = testDir('hermes-profile-reindex-fail');
    const gbrainLog = path.join(dir6, 'gbrain-invocations.log');
    const env6 = hermesEnv(dir6, {
      extraBins: {
        gbrain: [
          'echo "HERMES_HOME=${HERMES_HOME:-} ARGS=$*" >> ' + JSON.stringify(gbrainLog),
          'if [ "$1" = "setup" ] && [ "$2" = "hermes" ] && [ "$3" = "--skills-index-only" ]; then exit 1; fi',
          'exit 0',
        ].join('\n'),
      },
    });
    const namedHome = path.join(dir6, 'named-hermes');
    fs.mkdirSync(namedHome, { recursive: true });
    expect(install(src, ['--harness', 'hermes', '--hermes-home', namedHome, '--yes'], env6).status).toBe(0);
    const st6Path = path.join(env6.HOME, '.gskills', 'state.json');
    const st6 = readJson(st6Path);
    st6.install_profile = 'linked';
    st6.harnesses.hermes.gbrain_coexistence = 'gbrain-split';
    writeJson(st6Path, st6);
    uninstallBin(src, ['--harness', 'hermes', '--yes'], env6);
    const gbLines = fs.readFileSync(gbrainLog, 'utf8').trim().split('\n').filter(Boolean);
    const reindexLines = gbLines.filter((l) => l.includes('setup hermes --skills-index-only'));
    expect(reindexLines.length).toBe(1);
    expect(reindexLines[0]).toContain('HERMES_HOME=' + namedHome);
    const st6After = readJson(st6Path);
    expect(st6After.pending_detach?.hermes?.gbrain_reindex_pending).toBe(true);
  });

  test('sender-scoped Hermes post-tool-call carries extra.sender_id so matching sender promotes active_task and foreign sender cannot', () => {
    const root = testDir('hermes-sender-confirm');
    const env = hermesEnv(root);
    const src = makeHermesSource(root, 'skills-v1');
    fs.mkdirSync(path.join(src, 'skills', 'fixture-sender-flow'), { recursive: true });
    fs.writeFileSync(
      path.join(src, 'skills', 'fixture-sender-flow', 'SKILL.md'),
      [
        '---',
        'name: fixture-sender-flow',
        'description: Audit quarterly ledger checkpoints on sender-portal.example.test.',
        'triggers:',
        '  - audit quarterly ledger checkpoints',
        '  - sender-portal.example.test',
        '---',
        '# fixture-sender-flow',
        'Audit quarterly ledger checkpoints safely.',
        '',
      ].join('\n'),
    );
    const bm = readJson(path.join(src, 'brain-modes.json'));
    bm.skills['fixture-sender-flow'] = { brain_mode: 'none' };
    writeJson(path.join(src, 'brain-modes.json'), bm);

    expect(install(src, ['--harness', 'hermes', '--resolver-only', '--yes'], env).status).toBe(0);
    const hookScript = path.join(env.HOME, '.gskills', 'app', 'hooks', 'gskills-hook.mjs');
    const hookEnv = { ...env, GSKILLS_HOME: path.join(env.HOME, '.gskills') };
    const skillMd = path.join(env.HOME, '.gskills', 'skills', 'fixture-sender-flow', 'SKILL.md');
    const sessId = 'sender-scoped-1';

    // 1. Pre-turn suggestion with extra.sender_id = alice stages actor-scoped pending_task
    const pre1 = run(bun(), ['--no-env-file', '--config=/dev/null', hookScript, 'pre-llm-call', '--harness', 'hermes'], hookEnv, {
      input: JSON.stringify({
        event: 'pre_llm_call',
        session_id: sessId,
        cwd: root,
        extra: {
          user_message: 'audit quarterly ledger checkpoints on sender-portal.example.test',
          is_first_turn: true,
          platform: 'cli',
          sender_id: 'alice',
          conversation_history: [],
        },
      }),
    });
    expect(pre1.status).toBe(0);
    expect(JSON.parse(pre1.stdout).context ?? '').toContain('fixture-sender-flow');

    // 2. Foreign sender post-tool-call must NOT promote alice's pending_task
    const postForeign = run(bun(), ['--no-env-file', '--config=/dev/null', hookScript, 'post-tool-call', '--harness', 'hermes'], hookEnv, {
      input: JSON.stringify({
        hook_event_name: 'post_tool_call',
        session_id: sessId,
        tool_name: 'read_file',
        tool_input: { path: skillMd },
        extra: { status: 'ok', result: '# fixture-sender-flow', sender_id: 'bob' },
      }),
    });
    expect(postForeign.status).toBe(0);
    const preAfterForeign = run(bun(), ['--no-env-file', '--config=/dev/null', hookScript, 'pre-llm-call', '--harness', 'hermes'], hookEnv, {
      input: JSON.stringify({
        event: 'pre_llm_call',
        session_id: sessId,
        cwd: root,
        extra: {
          user_message: 'are you still working on it?',
          is_first_turn: false,
          platform: 'cli',
          sender_id: 'alice',
          conversation_history: [{ role: 'user', content: 'audit quarterly ledger checkpoints' }],
        },
      }),
    });
    expect(preAfterForeign.status).toBe(0);
    const ctxAfterForeign = preAfterForeign.stdout.trim() ? (JSON.parse(preAfterForeign.stdout).context ?? '') : '';
    expect(ctxAfterForeign).not.toContain('<active_task_context');

    // 3. Matching extra.sender_id = alice promotes pending_task -> confirmed active_task
    const postMatch = run(bun(), ['--no-env-file', '--config=/dev/null', hookScript, 'post-tool-call', '--harness', 'hermes'], hookEnv, {
      input: JSON.stringify({
        hook_event_name: 'post_tool_call',
        session_id: sessId,
        tool_name: 'read_file',
        tool_input: { path: skillMd },
        extra: { status: 'ok', result: '# fixture-sender-flow', sender_id: 'alice' },
      }),
    });
    expect(postMatch.status).toBe(0);

    // 4. Subsequent status follow-up from alice receives active_task continuity
    const preFollow = run(bun(), ['--no-env-file', '--config=/dev/null', hookScript, 'pre-llm-call', '--harness', 'hermes'], hookEnv, {
      input: JSON.stringify({
        event: 'pre_llm_call',
        session_id: sessId,
        cwd: root,
        extra: {
          user_message: 'are you still working on it?',
          is_first_turn: false,
          platform: 'cli',
          sender_id: 'alice',
          conversation_history: [
            { role: 'user', content: 'audit quarterly ledger checkpoints' },
            { role: 'assistant', content: 'Checking now.' },
          ],
        },
      }),
    });
    expect(preFollow.status).toBe(0);
    const ctxFollow = preFollow.stdout.trim() ? (JSON.parse(preFollow.stdout).context ?? '') : '';
    expect(ctxFollow).toContain('<active_task_context');
    expect(ctxFollow).toContain('fixture-sender-flow');
  });
});
