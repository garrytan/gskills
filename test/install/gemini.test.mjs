import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  editGeminiIncludeDir,
  inspectGeminiHealth,
  inspectGeminiIncludeDir,
  installGemini,
} from '../../lib/install/gemini.mjs';
import { editGeminiHooks } from '../../lib/core/hooks.js';
import { installedRoots } from '../../lib/follow/review.mjs';
import { inspectResolverOnlyHealth } from '../../lib/install/receipt.mjs';
import { gskillsPaths, readJson, writeJson } from '../../lib/install/util.mjs';
import { gskills, install, makeEnv, makeSource, REPO, run, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(120_000);

const HOOK = path.join(REPO, 'hooks', 'gskills-hook.mjs');

function makeStandaloneSource(root, fixture = 'skills-v1') {
  const src = makeSource(root, fixture);
  const skillsDir = path.join(src, 'skills');
  const skills = {};
  for (const d of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    if (fs.existsSync(path.join(skillsDir, d.name, 'SKILL.md'))) skills[d.name] = { brain_mode: 'none' };
  }
  writeJson(path.join(src, 'brain-modes.json'), { schema_version: 1, skills });
  return src;
}

function makeGeminiBin(root, version = '0.68.0') {
  return shimBin(path.join(root, 'bin'), {
    gemini: 'if [ "$1" = "--version" ]; then echo "' + version + '"; exit 0; fi; exit 0',
  });
}

function makeGeminiAndClaudeBin(root) {
  return shimBin(path.join(root, 'bin-multi'), {
    gemini: 'if [ "$1" = "--version" ]; then echo "0.68.0"; exit 0; fi; exit 0',
    claude: 'echo "2.1.292 (Claude Code)"',
  });
}

describe('T18: Native Gemini CLI (--resolver-only) installer', () => {
  test('installs into GEMINI_CLI_HOME with ms timeouts, context.includeDirectories, strict JSON hooks, AfterTool dormancy, check collision scan, and scoped rollback/uninstall', () => {
    const root = testDir('t18-gemini-e2e');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGeminiBin(root, '0.68.0');
    const gemHome = path.join(root, 'custom-gem-home');
    fs.mkdirSync(path.join(gemHome, '.gemini'), { recursive: true });
    const userInclude = path.join(root, 'user-extra-docs');
    fs.mkdirSync(userInclude, { recursive: true });
    // Pre-seed user settings with foreign hooks and an existing includeDirectory
    writeJson(path.join(gemHome, '.gemini', 'settings.json'), {
      security: { auth: { selectedType: 'gemini-api-key' } },
      context: { includeDirectories: [userInclude] },
      hooks: {
        BeforeAgent: [{ matcher: '.*', hooks: [{ type: 'command', command: 'echo user-hook', timeout: 3000 }] }],
      },
    });

    const env = makeEnv(root, {
      PATH: bin + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
      GEMINI_CLI_HOME: gemHome,
    });
    const paths = gskillsPaths(env);

    // 1. --config-plan writes nothing to settings.json
    const planRes = install(src, ['--harness', 'gemini', '--standalone', '--yes', '--config-plan', '--no-schedule'], env);
    expect(planRes.status).toBe(0);
    expect(planRes.stdout).toContain('Gemini CLI (--harness gemini, resolver-only):');
    const afterPlan = readJson(path.join(gemHome, '.gemini', 'settings.json'));
    expect(afterPlan.hooks.BeforeAgent.length).toBe(1);
    expect(afterPlan.context.includeDirectories).toEqual([userInclude]);
    expect(readJson(paths.state).harnesses?.gemini).toBeUndefined();

    // 2. Real standalone install
    const ins = install(src, ['--harness', 'gemini', '--standalone', '--yes', '--no-schedule'], env);
    expect(ins.status).toBe(0);
    expect(ins.stdout).toContain('Planned harness modes: gemini (resolver-only');
    expect(ins.stdout).toContain("gskills skills resolve --text 'make a QR code' --harness gemini --catalog gemini-user");

    const settings = readJson(path.join(gemHome, '.gemini', 'settings.json'));
    expect(settings.context.includeDirectories).toContain(userInclude);
    expect(settings.context.includeDirectories).toContain(path.resolve(paths.skills));
    // User hook preserved alongside gskills hook
    expect(settings.hooks.BeforeAgent.length).toBe(2);
    const gsBefore = settings.hooks.BeforeAgent.find((g) => g.hooks.some((h) => String(h.command).includes('gskills-hook.mjs')));
    const gsSession = settings.hooks.SessionStart.find((g) => g.hooks.some((h) => String(h.command).includes('gskills-hook.mjs')));
    const gsAfter = settings.hooks.AfterTool.find((g) => g.hooks.some((h) => String(h.command).includes('gskills-hook.mjs')));
    expect(gsBefore.hooks[0].timeout).toBe(10000);
    expect(gsSession.hooks[0].timeout).toBe(10000);
    expect(gsAfter.matcher).toBe('read_file');
    expect(gsAfter.hooks[0].timeout).toBe(5000);

    // 3. status --json & doctor --json are clean and report all 9 harness keys
    const stRes = gskills(['status', '--json'], env);
    expect(stRes.status).toBe(0);
    const stJson = JSON.parse(stRes.stdout);
    expect(stJson.harnesses.gemini).toMatchObject({
      resolver_only: true,
      catalog: 'gemini-user',
      hooks_wired: true,
      hooks_disabled: false,
      include_dir_present: true,
      index_fresh: true,
      delivery_verified: true,
      runtime_errors_24h: 0,
    });
    const docRes = gskills(['doctor', '--json'], env);
    expect(docRes.status).toBe(0);
    expect(JSON.parse(docRes.stdout).doctor.status).toBe('ok');

    // 4. Strict JSON-only stdout on BeforeAgent, SessionStart, AfterTool + GSKILLS_RESOLVER=off
    const beforeOut = run(process.execPath, [HOOK, 'before-agent', '--harness', 'gemini'], env, {
      input: JSON.stringify({ prompt: 'create a calendar brief', session_id: 'gem-s1' }),
    });
    expect(beforeOut.status).toBe(0);
    expect(() => JSON.parse(beforeOut.stdout)).not.toThrow();
    const beforeJson = JSON.parse(beforeOut.stdout);
    expect(typeof beforeJson).toBe('object');

    const offOut = run(process.execPath, [HOOK, 'before-agent', '--harness', 'gemini'], { ...env, GSKILLS_RESOLVER: 'off' }, {
      input: JSON.stringify({ prompt: 'create a calendar brief', session_id: 'gem-s2' }),
    });
    expect(offOut.status).toBe(0);
    expect(JSON.parse(offOut.stdout)).toEqual({});

    // 5. AfterTool read_file dormancy activation (ignores non-skill and is_error, records indexed skill)
    const installedSkillName = fs.readdirSync(paths.skills).find((d) => fs.existsSync(path.join(paths.skills, d, 'SKILL.md')));
    expect(installedSkillName).toBeTruthy();
    const skillMd = path.join(paths.skills, installedSkillName, 'SKILL.md');

    const errAfter = run(process.execPath, [HOOK, 'after-tool', '--harness', 'gemini'], env, {
      input: JSON.stringify({ tool_name: 'read_file', tool_input: { file_path: skillMd }, is_error: true, session_id: 'gem-s1' }),
    });
    expect(errAfter.status).toBe(0);
    expect(JSON.parse(errAfter.stdout)).toEqual({});
    expect(fs.existsSync(path.join(paths.gskills, 'skill-activated.json'))).toBe(false);

    const okAfter = run(process.execPath, [HOOK, 'after-tool', '--harness', 'gemini'], env, {
      input: JSON.stringify({ tool_name: 'read_file', tool_input: { file_path: skillMd }, is_error: false, session_id: 'gem-s1' }),
    });
    expect(okAfter.status).toBe(0);
    expect(JSON.parse(okAfter.stdout)).toEqual({});
    const act = readJson(path.join(paths.gskills, 'skill-activated.json'));
    expect(act.harnesses.gemini.observable).toBe(true);
    expect(act.skills[installedSkillName]).toBeTruthy();

    // 6. gskills check --installed detects ~/.gemini/skills/<slug> collision
    const gemSkillDir = path.join(gemHome, '.gemini', 'skills', installedSkillName);
    fs.mkdirSync(gemSkillDir, { recursive: true });
    fs.writeFileSync(path.join(gemSkillDir, 'SKILL.md'), '---\nname: ' + installedSkillName + '\ndescription: collision\n---\n');
    const chk = gskills(['check', '--installed', '--json'], env);
    expect(chk.stdout).toContain(installedSkillName);

    // 7. Scoped partial uninstall preserves user hooks, user includeDirectories, and retains GSKILLS_HOME on last harness
    const un = gskills(['uninstall', '--harness', 'gemini', '--yes'], env);
    expect(un.status).toBe(0);
    const afterUn = readJson(path.join(gemHome, '.gemini', 'settings.json'));
    expect(afterUn.hooks.BeforeAgent.length).toBe(1);
    expect(afterUn.hooks.BeforeAgent[0].hooks[0].command).toBe('echo user-hook');
    expect(afterUn.hooks.SessionStart).toBeUndefined();
    expect(afterUn.hooks.AfterTool).toBeUndefined();
    expect(afterUn.context.includeDirectories).toEqual([userInclude]);
    expect(fs.existsSync(paths.state)).toBe(true);
    expect(readJson(paths.state).all_harnesses_detached).toBe(true);
  });

  test('Note #11 & Guardrail #1: hooksConfig.enabled=false warns GEMINI_HOOKS_DISABLED at install and makes doctor exit nonzero with GSKILLS_GEMINI_HOOKS_DISABLED even when hooks and shadow probe pass', () => {
    const root = testDir('t18-gemini-hooks-disabled');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGeminiBin(root, '0.68.0');
    const gemHome = path.join(root, 'gem-disabled');
    fs.mkdirSync(path.join(gemHome, '.gemini'), { recursive: true });
    writeJson(path.join(gemHome, '.gemini', 'settings.json'), {
      hooksConfig: { enabled: false },
    });

    const env = makeEnv(root, {
      PATH: bin + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
      GEMINI_CLI_HOME: gemHome,
    });
    const paths = gskillsPaths(env);

    const ins = install(src, ['--harness', 'gemini', '--standalone', '--yes', '--no-schedule'], env);
    expect(ins.status).toBe(0);
    expect(ins.stdout).toContain('GEMINI_HOOKS_DISABLED');
    expect(ins.stdout).toContain('"hooksConfig": { "enabled": true }');

    // Doctor MUST exit nonzero with GSKILLS_GEMINI_HOOKS_DISABLED even though hooks are registered and shadow probe succeeds
    const doc = gskills(['doctor', '--json'], env);
    expect(doc.status).not.toBe(0);
    const parsed = JSON.parse(doc.stdout);
    expect(parsed.doctor.status).toBe('mismatch');
    expect(parsed.doctor.resolver_health.gemini.status).toBe('mismatch');
    const disabledProblem = parsed.doctor.resolver_health.gemini.problems.find((p) => p.code === 'GSKILLS_GEMINI_HOOKS_DISABLED');
    expect(disabledProblem).toBeTruthy();
    expect(disabledProblem.fix).toContain('"hooksConfig": { "enabled": true }');

    // Enabling hooksConfig.enabled clears doctor back to exit 0
    const s = readJson(path.join(gemHome, '.gemini', 'settings.json'));
    s.hooksConfig.enabled = true;
    writeJson(path.join(gemHome, '.gemini', 'settings.json'), s);
    const docOk = gskills(['doctor', '--json'], env);
    expect(docOk.status).toBe(0);
    expect(JSON.parse(docOk.stdout).doctor.status).toBe('ok');
  });

  test('uninstall preserves user edits to settings.json while removing gskills hooks and include_dir_added', () => {
    const root = testDir('t18-gemini-cas-uninstall');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGeminiBin(root, '0.68.0');
    const gemHome = path.join(root, 'gem-cas');
    fs.mkdirSync(path.join(gemHome, '.gemini'), { recursive: true });
    writeJson(path.join(gemHome, '.gemini', 'settings.json'), { theme: 'dark' });

    const env = makeEnv(root, {
      PATH: bin + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
      GEMINI_CLI_HOME: gemHome,
    });

    const ins = install(src, ['--harness', 'gemini', '--standalone', '--yes', '--no-schedule'], env);
    expect(ins.status).toBe(0);

    // Simulate a concurrent user edit to settings.json after install
    const s = readJson(path.join(gemHome, '.gemini', 'settings.json'));
    s.userConcurrentSetting = 'keep-me';
    writeJson(path.join(gemHome, '.gemini', 'settings.json'), s);

    const rb = gskills(['uninstall', '--harness', 'gemini', '--yes'], env);
    expect(rb.status, rb.out).toBe(0);
    const afterRb = readJson(path.join(gemHome, '.gemini', 'settings.json'));
    expect(afterRb.theme).toBe('dark');
    expect(afterRb.userConcurrentSetting).toBe('keep-me');
    expect(afterRb.hooks).toBeUndefined();
    expect(afterRb.context?.includeDirectories).toBeUndefined();
  });

  test('flag scoping: --no-resolver-only=gemini refuses with GSKILLS_USAGE; mixed bare --no-resolver-only notifies without aborting; symlink settings.json refuses cleanly', () => {
    const root = testDir('t18-gemini-flags-symlink');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGeminiAndClaudeBin(root);
    const env = makeEnv(root, {
      PATH: bin + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
    });

    // Explicit --no-resolver-only=gemini -> GSKILLS_USAGE
    const bad = install(src, ['--harness', 'gemini', '--no-resolver-only=gemini', '--standalone', '--yes', '--json'], env);
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain('GSKILLS_USAGE');

    // Mixed bare --no-resolver-only on claude-code,gemini -> notifies about gemini instead of aborting
    const mixedPlan = install(src, ['--harness', 'claude-code,gemini', '--no-resolver-only', '--standalone', '--dry-run', '--yes'], env);
    expect(mixedPlan.status).toBe(0);
    expect(mixedPlan.stdout).toContain('gemini only supports resolver-only mode');

    // Symlink settings.json refuses cleanly
    const symGemHome = path.join(root, 'gem-sym');
    fs.mkdirSync(path.join(symGemHome, '.gemini'), { recursive: true });
    const outside = path.join(root, 'outside.json');
    fs.writeFileSync(outside, '{}');
    fs.symlinkSync(outside, path.join(symGemHome, '.gemini', 'settings.json'));
    const symPaths = gskillsPaths(makeEnv(root, { GEMINI_CLI_HOME: symGemHome }));
    expect(() => installGemini(symPaths, { version: '0.68.0', bun: process.execPath })).toThrow(/symbolic link/);
    const symChk = inspectGeminiIncludeDir(symPaths.geminiSettings, symPaths.skills);
    expect(symChk.valid).toBe(false);
    expect(symChk.error).toContain('symbolic link');
  });

  test('mixed-profile (linked GBrain + Gemini) keeps Gemini catalog strictly inside GSKILLS_HOME', () => {
    const root = testDir('t18-gemini-mixed');
    const src = makeStandaloneSource(root, 'skills-v1');
    const gemHome = path.join(root, 'gem-mixed');
    fs.mkdirSync(path.join(gemHome, '.gemini'), { recursive: true });
    const gbrainHome = path.join(root, 'gbrain-home');
    fs.mkdirSync(path.join(gbrainHome, '.gbrain'), { recursive: true });
    writeJson(path.join(gbrainHome, '.gbrain', 'config.json'), { engine: 'pglite' });
    const bin = shimBin(path.join(root, 'bin-mixed'), {
      gemini: 'if [ "$1" = "--version" ]; then echo "0.68.0"; exit 0; fi; exit 0',
      gbrain: 'if [ "$1" = "--version" ]; then echo "gbrain 0.60.900.0"; exit 0; fi; exit 0',
    });
    const env = makeEnv(root, {
      PATH: bin + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
      GEMINI_CLI_HOME: gemHome,
      GBRAIN_HOME: gbrainHome,
    });
    const paths = gskillsPaths(env);

    const ins = install(src, ['--harness', 'gemini', '--yes', '--no-schedule'], env);
    expect(ins.status).toBe(0);
    expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'gemini-user', 'index.bin'))).toBe(true);
    expect(fs.existsSync(path.join(gbrainHome, '.gbrain', 'skill-index', 'gemini-user'))).toBe(false);

    // Mixed-profile gskills skills index build --catalog gemini-user MUST succeed (doctor repair command)
    const rebuild = gskills(['skills', 'index', 'build', '--catalog', 'gemini-user', '--json'], env);
    expect(rebuild.status).toBe(0);
    expect(JSON.parse(rebuild.stdout).fresh).toBe(true);

    // Direct inspectGeminiHealth reports healthy with hooks wired and include dir present
    const health = inspectGeminiHealth(paths, readJson(paths.state).harnesses.gemini);
    expect(health.wired).toBe(true);
    expect(health.hooks_disabled).toBe(false);
    expect(health.include_dir_present).toBe(true);
    editGeminiHooks(paths.geminiSettings, { home: paths.gskills, app: paths.app, bun: process.execPath }, true);
    editGeminiIncludeDir(paths.geminiSettings, paths.skills, true);
    expect(inspectResolverOnlyHealth(paths, readJson(paths.state), env, []).gemini.status).toBe('mismatch');

    // Full uninstall on mixed-profile (GBrain + Gemini) cleans local gemini-user catalog & config.json
    const unMix = gskills(['uninstall', '--yes'], env);
    expect(unMix.status, unMix.out).toBe(0);
    expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'gemini-user'))).toBe(false);
    expect(fs.existsSync(path.join(paths.gskills, 'config.json'))).toBe(false);
  });

  test('explicit --gemini-home works, preserves recorded gemini_home across env-free re-runs, and coexists with Hermes fallback in config.json', () => {
    const root = testDir('t18-gemini-flag-and-hermes-union');
    const src = makeStandaloneSource(root, 'skills-v1');
    const customGemHome = path.join(root, 'flag-gem-home');
    fs.mkdirSync(path.join(customGemHome, '.gemini'), { recursive: true });
    const bin = makeGeminiBin(root, '0.68.0');
    const env = makeEnv(root, {
      PATH: bin + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
    });
    const paths = gskillsPaths(env);

    // Install using --gemini-home (NO GEMINI_CLI_HOME in env!)
    const ins1 = install(src, ['--harness', 'gemini', '--gemini-home', customGemHome, '--standalone', '--yes', '--no-schedule'], env);
    expect(ins1.status).toBe(0);
    expect(fs.existsSync(path.join(customGemHome, '.gemini', 'settings.json'))).toBe(true);
    expect(fs.existsSync(path.join(env.HOME, '.gemini', 'settings.json'))).toBe(false);
    expect(readJson(paths.state).harnesses.gemini.gemini_home).toBe(customGemHome);

    // Upgrade without --gemini-home and without GEMINI_CLI_HOME MUST keep targeting customGemHome
    const ins2 = install(src, ['--harness', 'gemini', '--standalone', '--yes', '--no-schedule'], env);
    expect(ins2.status).toBe(0);
    expect(readJson(paths.state).harnesses.gemini.gemini_home).toBe(customGemHome);
    expect(fs.existsSync(path.join(env.HOME, '.gemini', 'settings.json'))).toBe(false);

    // Mixed-profile GBrain + Gemini + Hermes fallback preserves BOTH gemini and hermes in <GSKILLS_HOME>/config.json
    const root2 = testDir('t18-gemini-hermes-union');
    const src2 = makeStandaloneSource(root2, 'skills-v1');
    const gem2 = path.join(root2, 'gem2');
    const herm2 = path.join(root2, 'herm2');
    const gb2 = path.join(root2, 'gb2');
    fs.mkdirSync(path.join(gem2, '.gemini'), { recursive: true });
    fs.mkdirSync(herm2, { recursive: true });
    fs.mkdirSync(path.join(gb2, '.gbrain'), { recursive: true });
    writeJson(path.join(gb2, '.gbrain', 'config.json'), { engine: 'pglite' });
    const hermesStandin = path.join(REPO, 'test', 'install', 'stand-ins', 'hermes.mjs');
    const gbrainStandin = path.join(REPO, 'test', 'install', 'stand-ins', 'gbrain.mjs');
    const bin2 = shimBin(path.join(root2, 'bin2'), {
      gemini: 'if [ "$1" = "--version" ]; then echo "0.68.0"; exit 0; fi; exit 0',
      hermes: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(hermesStandin) + ' "$@"',
      gbrain: [
        'if [ "$1" = "--version" ]; then echo "gbrain 0.60.900.0"; exit 0; fi',
        'if [ "$1" = "config" ] && [ "$2" = "set" ] && [ "$3" = "skills.resolver.per_harness.hermes.dirs" ]; then echo "unknown key skills.resolver.per_harness.hermes.dirs" >&2; exit 1; fi',
        'if [ "$1" = "setup" ] && [ "$2" = "hermes" ]; then cat <<EOF',
        '{"skill_resolver":{"mode":"off","error":{"code":"skill_resolver_setup_incomplete","message":"no user-level skill directory exists"}}}',
        'EOF',
        'exit 1; fi',
        'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(gbrainStandin) + ' "$@"',
      ].join('\n'),
    });
    const env2 = makeEnv(root2, {
      PATH: bin2 + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
      GEMINI_CLI_HOME: gem2,
      HERMES_HOME: herm2,
      GBRAIN_HOME: gb2,
    });
    const paths2 = gskillsPaths(env2);
    const insMix = install(src2, ['--harness', 'gemini,hermes', '--yes', '--no-schedule'], env2);
    expect(insMix.status, insMix.stderr + '\n' + insMix.stdout).toBe(0);
    const localCfg = readJson(path.join(paths2.gskills, 'config.json'));
    expect(localCfg.skills.resolver.harnesses).toContain('gemini');
    expect(localCfg.skills.resolver.harnesses).toContain('hermes');

    // Relative GEMINI_CLI_HOME normalizes to absolute path
    const relPaths = gskillsPaths({ ...env, GEMINI_CLI_HOME: 'rel/gem-home' });
    expect(path.isAbsolute(relPaths.geminiHome)).toBe(true);
    expect(path.isAbsolute(relPaths.geminiSettings)).toBe(true);

    // Relocating active Gemini target refuses with GSKILLS_PLUGIN_CONFLICT until detached
    const otherGemHome = path.join(root, 'other-gem-home');
    fs.mkdirSync(path.join(otherGemHome, '.gemini'), { recursive: true });
    const reloc = install(src, ['--harness', 'gemini', '--gemini-home', otherGemHome, '--standalone', '--yes', '--json', '--no-schedule'], env);
    expect(reloc.status).not.toBe(0);
    expect(reloc.stderr).toContain('GSKILLS_PLUGIN_CONFLICT');

    // Malformed context / context.includeDirectories fails atomically without mutating settings.json
    const badRoot = testDir('t18-gemini-bad-context');
    const badGem = path.join(badRoot, 'gem');
    fs.mkdirSync(path.join(badGem, '.gemini'), { recursive: true });
    const badSf = path.join(badGem, '.gemini', 'settings.json');
    writeJson(badSf, { context: 'not-an-object' });
    const badPaths = gskillsPaths(makeEnv(badRoot, { GEMINI_CLI_HOME: badGem }));
    expect(() => installGemini(badPaths, { version: '0.68.0', bun: process.execPath })).toThrow(/not a JSON object/);
    expect(readJson(badSf)).toEqual({ context: 'not-an-object' });

    writeJson(badSf, { context: { includeDirectories: 'not-an-array' } });
    expect(() => installGemini(badPaths, { version: '0.68.0', bun: process.execPath })).toThrow(/not an array/);
    expect(readJson(badSf)).toEqual({ context: { includeDirectories: 'not-an-array' } });

    // Corrupting gemini-user index triggers shadow_probe_failed and nonzero exit in gskills doctor --json
    fs.writeFileSync(path.join(paths.gskills, 'skill-index', 'gemini-user', 'index.bin'), 'corrupted-bytes');
    const docBad = gskills(['doctor', '--json'], env);
    expect(docBad.status).not.toBe(0);
    expect(JSON.parse(docBad.stdout).doctor.resolver_health.gemini.problems.some((p) => p.kind === 'shadow_probe_failed')).toBe(true);

  });

  test('regression: --config-plan preserves active record, literal includeDir removal keeps user symlink alias, a reinstall keeps settings edits, and installedRoots uses recorded gemini_home', () => {
    const root = testDir('t18-gemini-regressions');
    const src = makeStandaloneSource(root);
    const gemA = path.join(root, 'gem-a');
    const gemB = path.join(root, 'gem-b');
    fs.mkdirSync(path.join(gemA, '.gemini', 'skills'), { recursive: true });
    fs.mkdirSync(path.join(gemB, '.gemini'), { recursive: true });
    const bin = shimBin(path.join(root, 'bin'), {
      gemini: 'if [ "$1" = "--version" ]; then echo "0.68.0"; exit 0; fi; exit 0',
    });
    const env = makeEnv(root, {
      PATH: bin + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
    });
    const paths = gskillsPaths(env);

    // 1. Install into gemA via --gemini-home (no GEMINI_CLI_HOME in env)
    const insA = install(src, ['--harness', 'gemini', '--gemini-home', gemA, '--standalone', '--yes', '--no-schedule'], env);
    expect(insA.status, insA.stderr + '\n' + insA.stdout).toBe(0);
    expect(readJson(paths.state).harnesses.gemini.gemini_home).toBe(gemA);

    // 2. --config-plan against gemB MUST preserve active gemA record untouched
    const planB = install(src, ['--harness', 'gemini', '--gemini-home', gemB, '--config-plan', '--standalone', '--yes', '--no-schedule'], env);
    expect(planB.status, planB.stderr + '\n' + planB.stdout).toBe(0);
    expect(readJson(paths.state).harnesses.gemini.gemini_home).toBe(gemA);
    expect(readJson(paths.state).harnesses.gemini.settings_file).toBe(path.join(gemA, '.gemini', 'settings.json'));

    // 3. installedRoots includes recorded gemA/.gemini/skills even when GEMINI_CLI_HOME is unset
    const { roots } = installedRoots(env);
    expect(roots.some((r) => r.harness === 'gemini' && path.resolve(r.dir) === path.resolve(path.join(gemA, '.gemini', 'skills')))).toBe(true);

    // 4. A reinstall over an edited settings file keeps the edit, and the hooks and includeDir
    const reIns = install(src, ['--harness', 'gemini', '--gemini-home', gemA, '--standalone', '--yes', '--no-schedule'], env);
    expect(reIns.status).toBe(0);
    const sfA = path.join(gemA, '.gemini', 'settings.json');
    const docAfterRe = readJson(sfA);
    docAfterRe.userPref = 'keep-me';
    writeJson(sfA, docAfterRe);
    const rbRe = install(src, ['--harness', 'gemini', '--gemini-home', gemA, '--standalone', '--yes', '--no-schedule'], env);
    expect(rbRe.status, rbRe.out).toBe(0);
    const docAfterRb = readJson(sfA);
    expect(docAfterRb.userPref).toBe('keep-me');
    expect(inspectGeminiHealth(gskillsPaths({ ...env, GEMINI_CLI_HOME: gemA }), readJson(paths.state).harnesses.gemini).wired).toBe(true);
    expect(inspectGeminiIncludeDir(sfA, paths.skills, gemA).present).toBe(true);

    // 5. Literal-only includeDirectories removal preserves user-authored symlink alias to paths.skills
    const aliasLink = path.join(root, 'my-skills-alias');
    fs.symlinkSync(paths.skills, aliasLink);
    const docAlias = readJson(sfA);
    docAlias.context.includeDirectories.push(aliasLink);
    writeJson(sfA, docAlias);
    const un = gskills(['uninstall', '--harness', 'gemini', '--yes'], env);
    expect(un.status, un.out).toBe(0);
    const docAfterUn = readJson(sfA);
    expect(docAfterUn.context?.includeDirectories).toEqual([aliasLink]);
  });

  test('regression: GSKILLS_SETTINGS_CORRUPT preflight, auto-detected Gemini graceful skip, narrowing guard, and Hermes fallback under separate GSKILLS_STATE_ROOT', () => {
    // 1. Explicit --harness gemini against malformed settings.json fails with registered GSKILLS_SETTINGS_CORRUPT (side none, --skip-harness gemini hint)
    const rootBad = testDir('t18-gemini-corrupt-preflight');
    const srcBad = makeStandaloneSource(rootBad);
    const gemBad = path.join(rootBad, 'gem');
    fs.mkdirSync(path.join(gemBad, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(gemBad, '.gemini', 'settings.json'), '// comment breaks strict JSON\n{"theme":"dark"}\n');
    const binBoth = shimBin(path.join(rootBad, 'bin'), {
      gemini: 'if [ "$1" = "--version" ]; then echo "0.68.0"; exit 0; fi; exit 0',
      codex: 'if [ "$1" = "--version" ]; then echo "codex-cli 0.121.0"; exit 0; fi; exit 0',
    });
    const envBad = makeEnv(rootBad, {
      PATH: binBoth + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
      GEMINI_CLI_HOME: gemBad,
    });
    const expFail = install(srcBad, ['--harness', 'gemini', '--standalone', '--yes', '--json', '--no-schedule'], envBad);
    expect(expFail.status).not.toBe(0);
    expect(expFail.stderr).not.toContain('unknown error code');
    const parsedErr = JSON.parse(expFail.stderr.trim().split('\n').pop());
    const errObj = parsedErr.error ?? parsedErr;
    expect(errObj.code).toBe('GSKILLS_SETTINGS_CORRUPT');
    expect(errObj.side_effects).toBe('none');
    expect(errObj.fix).toContain('--skip-harness gemini');

    // 2. Auto-detect (no --harness) with codex + broken gemini skips Gemini gracefully and installs codex
    const autoOk = install(srcBad, ['--standalone', '--yes', '--no-schedule'], envBad);
    expect(autoOk.status, autoOk.stderr + '\n' + autoOk.stdout).toBe(0);
    expect(autoOk.stdout).toContain('--skip-harness gemini');
    const stAuto = readJson(gskillsPaths(envBad).state);
    expect(stAuto.harnesses.codex).toBeDefined();
    expect(stAuto.harnesses.gemini).toBeUndefined();

    // 3. Narrowing an active gemini+codex install to --harness codex refuses with GSKILLS_PLUGIN_CONFLICT until detached
    fs.writeFileSync(path.join(gemBad, '.gemini', 'settings.json'), '{}\n');
    const insBoth = install(srcBad, ['--harness', 'codex,gemini', '--standalone', '--yes', '--no-schedule'], envBad);
    expect(insBoth.status, insBoth.stderr + '\n' + insBoth.stdout).toBe(0);
    const narrow = install(srcBad, ['--harness', 'codex', '--standalone', '--yes', '--json', '--no-schedule'], envBad);
    expect(narrow.status).not.toBe(0);
    expect(narrow.stderr).toContain('GSKILLS_PLUGIN_CONFLICT');
    expect(narrow.stderr).toContain('gskills uninstall --harness gemini --yes');

    // 4. Separate GSKILLS_STATE_ROOT with GBrain + Gemini + Hermes fallback preserves BOTH gemini and hermes in GSKILLS_STATE_ROOT/config.json
    const rootMix = testDir('t18-gemini-hermes-sep-root');
    const srcMix = makeSource(rootMix, 'skills-v1');
    const gemMix = path.join(rootMix, 'gem');
    const hermMix = path.join(rootMix, 'hermes');
    const gbMix = path.join(rootMix, 'gb');
    const sepRoot = path.join(rootMix, 'sep-state-root');
    fs.mkdirSync(path.join(gemMix, '.gemini'), { recursive: true });
    fs.mkdirSync(hermMix, { recursive: true });
    fs.mkdirSync(path.join(gbMix, '.gbrain'), { recursive: true });
    writeJson(path.join(gbMix, '.gbrain', 'config.json'), { engine: 'pglite' });
    fs.writeFileSync(path.join(hermMix, 'config.yaml'), 'model: gpt-5\n');
    const hermesStandin = path.join(REPO, 'test', 'install', 'stand-ins', 'hermes.mjs');
    const gbrainStandin = path.join(REPO, 'test', 'install', 'stand-ins', 'gbrain.mjs');
    const binMix = shimBin(path.join(rootMix, 'bin'), {
      gemini: 'if [ "$1" = "--version" ]; then echo "0.68.0"; exit 0; fi; exit 0',
      hermes: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(hermesStandin) + ' "$@"',
      gbrain: [
        'if [ "$1" = "--version" ]; then echo "gbrain 0.60.900.0"; exit 0; fi',
        'if [ "$1" = "config" ] && [ "$2" = "set" ] && [ "$3" = "skills.resolver.per_harness.hermes.dirs" ]; then echo "unknown key skills.resolver.per_harness.hermes.dirs" >&2; exit 1; fi',
        'if [ "$1" = "setup" ] && [ "$2" = "hermes" ]; then echo \'{"skill_resolver":{"mode":"off","error":{"code":"skill_resolver_setup_incomplete","message":"no user-level skill directory exists"}}}\'; exit 1; fi',
        'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(gbrainStandin) + ' "$@"',
      ].join('\n'),
    });
    const envMix = makeEnv(rootMix, {
      PATH: binMix + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
      GEMINI_CLI_HOME: gemMix,
      HERMES_HOME: hermMix,
      GBRAIN_HOME: gbMix,
      GSKILLS_STATE_ROOT: sepRoot,
    });
    const insMixSep = install(srcMix, ['--harness', 'gemini,hermes', '--yes', '--no-schedule'], envMix);
    expect(insMixSep.status, insMixSep.stderr + '\n' + insMixSep.stdout).toBe(0);
    const sepCfg = readJson(path.join(sepRoot, 'config.json'));
    expect(sepCfg.skills.resolver.harnesses).toContain('gemini');
    expect(sepCfg.skills.resolver.harnesses).toContain('hermes');
    expect(readJson(gskillsPaths(envMix).state).local_resolver_state_root).toBe(sepRoot);

    // 5. Symlinked ~/.gemini config folder reports a folder-replacement fix hint (not a settings.json JSON fix)
    const rootSym = testDir('t18-gemini-symlink-dir-hint');
    const srcSym = makeStandaloneSource(rootSym);
    const gemSymHome = path.join(rootSym, 'gem-sym');
    const realDotfilesGem = path.join(rootSym, 'dotfiles-gemini');
    fs.mkdirSync(gemSymHome, { recursive: true });
    fs.mkdirSync(realDotfilesGem, { recursive: true });
    fs.writeFileSync(path.join(realDotfilesGem, 'settings.json'), '{}\n');
    const gemDotDir = path.join(gemSymHome, '.gemini');
    fs.symlinkSync(realDotfilesGem, gemDotDir);
    const envSym = makeEnv(rootSym, {
      PATH: binBoth + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
      GEMINI_CLI_HOME: gemSymHome,
    });
    const expSymFail = install(srcSym, ['--harness', 'gemini', '--standalone', '--yes', '--json', '--no-schedule'], envSym);
    expect(expSymFail.status).not.toBe(0);
    const symParsed = JSON.parse(expSymFail.stderr.trim().split('\n').pop());
    const symErr = symParsed.error ?? symParsed;
    expect(symErr.code).toBe('GSKILLS_SETTINGS_CORRUPT');
    expect(symErr.message).toContain(gemDotDir);
    expect(symErr.fix).toContain('Replace ' + gemDotDir + ' with a plain directory');
    expect(symErr.fix).not.toContain('with a regular JSON file');
    // Auto-detect skip message also directs the user to replace the symlinked folder
    const autoSymOk = install(srcSym, ['--standalone', '--yes', '--no-schedule'], envSym);
    expect(autoSymOk.status, autoSymOk.stderr + '\n' + autoSymOk.stdout).toBe(0);
    expect(autoSymOk.stdout).toContain('Replace ' + gemDotDir + ' with a plain directory');
  });
});
