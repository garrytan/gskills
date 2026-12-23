import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertSafePiExtensionTarget,
  CLI_TIMEOUT_MS,
  detectGbrainPiCoexistence,
  EXTENSION_ID,
  EXTENSION_OWNER_HEADER,
  FLAG_CLI,
  FLAG_NAME,
  inspectPiHealth,
  parseGbrainStatePathFromExtension,
  piExtensionDir,
  verifyPiFlagHelp,
} from '../../lib/install/pi.mjs';
import { installedRoots } from '../../lib/follow/review.mjs';
import { gskillsPaths, readJson, writeJson } from '../../lib/install/util.mjs';
import { gskills, install, makeEnv, makeSource, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(120_000);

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

function makePiBin(root, { version = '1.5.0', helpExtra = '  --gskills-resolver  gskills offline skill resolver', sleepSec = 0 } = {}) {
  const helpBody = sleepSec > 0
    ? 'sleep ' + sleepSec + '; echo "pi help"'
    : 'echo "Usage: pi [options]"; echo "' + helpExtra + '"';
  return shimBin(path.join(root, 'bin-pi'), {
    pi: 'if [ "$1" = "--version" ]; then echo "' + version + '"; exit 0; fi; if [ "$1" = "--help" ]; then ' + helpBody + '; exit 0; fi; exit 0',
  });
}

describe('T19: Native Pi (--resolver-only) installer', () => {
  test('autoDetect is false (requires explicit --harness pi), installs into PI_CODING_AGENT_DIR, verifies --gskills-resolver flag, runs in-process openCatalog().resolve(), handles custom skip, tool_result dormancy, session_compact reset, Guardrail #6 logging, and scoped uninstall/rollback', async () => {
    const root = testDir('t19-pi-e2e');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makePiBin(root);
    const piAgentDir = path.join(root, 'custom-pi-agent');
    fs.mkdirSync(piAgentDir, { recursive: true });
    const env = makeEnv(root, {
      PATH: bin + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
      PI_CODING_AGENT_DIR: piAgentDir,
    });
    const paths = gskillsPaths(env);

    // 1. Auto-detect MUST NOT pick Pi without explicit --harness pi
    const autoRes = install(src, ['--standalone', '--yes', '--json', '--no-schedule'], env);
    expect(autoRes.status).not.toBe(0);
    expect(autoRes.stderr).toContain('GSKILLS_HARNESS_NOT_FOUND');

    // 2. --config-plan writes nothing to PI_CODING_AGENT_DIR
    const planRes = install(src, ['--harness', 'pi', '--standalone', '--yes', '--config-plan', '--no-schedule'], env);
    expect(planRes.status).toBe(0);
    expect(planRes.stdout).toContain('Pi (--harness pi, resolver-only):');
    expect(fs.existsSync(path.join(piAgentDir, 'extensions', EXTENSION_ID))).toBe(false);
    expect(readJson(paths.state).harnesses?.pi).toBeUndefined();

    // 3. Explicit --harness pi install
    const ins = install(src, ['--harness', 'pi', '--standalone', '--yes', '--no-schedule'], env);
    expect(ins.status).toBe(0);
    expect(ins.stdout).toContain('Planned harness modes: pi (resolver-only: in-process extension gskills-resolver)');
    expect(ins.stdout).toContain('--no-extensions');
    expect(ins.stdout).toContain("gskills skills resolve --text 'make a QR code' --harness pi --catalog gskills-pi-user");

    const extDir = piExtensionDir(paths);
    const extFile = path.join(extDir, 'index.js');
    expect(fs.existsSync(extFile)).toBe(true);
    expect(fs.readFileSync(extFile, 'utf8')).toContain(EXTENSION_OWNER_HEADER);
    expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'gskills-pi-user', 'index.bin'))).toBe(true);

    // 4. status --json & doctor --json are healthy
    const stRes = gskills(['status', '--json'], env);
    expect(stRes.status).toBe(0);
    const stJson = JSON.parse(stRes.stdout);
    expect(stJson.harnesses.pi).toMatchObject({
      resolver_only: true,
      catalog: 'gskills-pi-user',
      extension_present: true,
      index_fresh: true,
      delivery_verified: true,
      gbrain_coexistence: 'none',
      runtime_errors_24h: 0,
    });
    const docRes = gskills(['doctor', '--json'], env);
    expect(docRes.status).toBe(0);
    expect(JSON.parse(docRes.stdout).doctor.status).toBe('ok');

    // 5. Load the REAL generated extension in-process with a mock Pi extension API & zero-fetch spy
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => { fetchCalls++; throw new Error('network forbidden'); };
    try {
      const mod = await import(pathToFileURL(extFile).href + '?v=1');
      const registeredFlags = {};
      const handlers = {};
      mod.default({
        registerFlag: (name, def) => { registeredFlags[name] = def; },
        on: (event, fn) => { handlers[event] = fn; },
      });
      expect(registeredFlags[FLAG_NAME]).toBeTruthy();
      expect(typeof handlers.before_agent_start).toBe('function');
      expect(typeof handlers.tool_result).toBe('function');
      expect(typeof handlers.session_compact).toBe('function');
      expect(typeof handlers.session_shutdown).toBe('function');

      const ctx = { cwd: root, sessionManager: { getSessionId: () => 'pi-sess-1' } };

      // 5a. event.messageType === 'custom' MUST be skipped
      const customOut = await handlers.before_agent_start({ prompt: 'make a QR code PNG', messageType: 'custom' }, ctx);
      expect(customOut).toBeUndefined();

      // 5b. Normal user prompt resolves via in-process openCatalog().resolve() with offline: true, router: false
      const installedSkill = fs.readdirSync(paths.skills).find((d) => fs.existsSync(path.join(paths.skills, d, 'SKILL.md')));
      const skillMd = path.join(paths.skills, installedSkill, 'SKILL.md');
      const skillText = fs.readFileSync(skillMd, 'utf8');
      const descLine = (skillText.match(/^description:s*(.+)$/m)?.[1] ?? installedSkill).replace(/['"]/g, '');

      const turn1 = await handlers.before_agent_start({ prompt: descLine, messageType: 'user' }, ctx);
      expect(turn1).toBeTruthy();
      expect(turn1.message.customType).toBe('gskills-suggestions');
      expect(turn1.message.display).toBe(false);
      expect(turn1.message.content).toContain('<relevant_skills>');
      expect(turn1.message.content).not.toContain('Skill tool');
      expect(fetchCalls).toBe(0);

      // 5c. GSKILLS_RESOLVER=off kill switch suppresses injection
      const prevOff = process.env.GSKILLS_RESOLVER;
      process.env.GSKILLS_RESOLVER = 'off';
      try {
        const offOut = await handlers.before_agent_start({ prompt: descLine, messageType: 'user' }, { cwd: root, sessionManager: { getSessionId: () => 'pi-sess-off' } });
        expect(offOut).toBeUndefined();
      } finally {
        if (prevOff === undefined) delete process.env.GSKILLS_RESOLVER;
        else process.env.GSKILLS_RESOLVER = prevOff;
      }

      // 5d. tool_result dormancy: ignores isError: true and non-skill path, records indexed SKILL.md read
      await handlers.tool_result({ toolName: 'read', input: { path: skillMd }, isError: true }, ctx);
      expect(fs.existsSync(path.join(paths.gskills, 'skill-activated.json'))).toBe(false);

      await handlers.tool_result({ toolName: 'read', input: { path: path.join(root, 'random.txt') }, isError: false }, ctx);
      expect(fs.existsSync(path.join(paths.gskills, 'skill-activated.json'))).toBe(false);

      await handlers.tool_result({ toolName: 'read', input: { path: skillMd }, isError: false }, ctx);
      const act = readJson(path.join(paths.gskills, 'skill-activated.json'));
      expect(act.harnesses.pi.observable).toBe(true);
      expect(act.skills[installedSkill]).toBeTruthy();

      // 5e. session_compact resets session dedupe so next before_agent_start re-emits the skill block
      const dupTurn = await handlers.before_agent_start({ prompt: descLine, messageType: 'user' }, ctx);
      expect(dupTurn).toBeUndefined();
      handlers.session_compact({}, ctx);
      const afterCompact = await handlers.before_agent_start({ prompt: descLine, messageType: 'user' }, ctx);
      expect(afterCompact?.message?.customType).toBe('gskills-suggestions');

      // 5f. Guardrail #6: daily JSONL log written to <GSKILLS_HOME>/skill-index/logs/pi-YYYY-MM-DD.jsonl
      const today = new Date().toISOString().slice(0, 10);
      const logFile = path.join(paths.gskills, 'skill-index', 'logs', 'pi-' + today + '.jsonl');
      expect(fs.existsSync(logFile)).toBe(true);
      const rows = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(rows.some((r) => r.harness === 'pi' && r.outcome === 'suggested')).toBe(true);

      // Persistent runtime errors logged to pi-*.jsonl make doctor exit nonzero (Guardrail #6)
      fs.appendFileSync(logFile, [
        JSON.stringify({ ts: new Date().toISOString(), harness: 'pi', outcome: 'error', error: 'e1' }),
        JSON.stringify({ ts: new Date().toISOString(), harness: 'pi', outcome: 'error', error: 'e2' }),
        JSON.stringify({ ts: new Date().toISOString(), harness: 'pi', outcome: 'error', error: 'e3' }),
      ].join('\n') + '\n');
      const docErr = gskills(['doctor', '--json'], env);
      expect(docErr.status).not.toBe(0);
      expect(JSON.parse(docErr.stdout).doctor.resolver_health.pi.problems.some((p) => p.kind === 'persistent_runtime_errors')).toBe(true);

      handlers.session_shutdown();
    } finally {
      globalThis.fetch = origFetch;
    }

    // 6. Scoped partial uninstall cleanly removes owned extension and retains GSKILLS_HOME
    const un = gskills(['uninstall', '--harness', 'pi', '--yes'], env);
    expect(un.status).toBe(0);
    expect(fs.existsSync(extDir)).toBe(false);
    expect(readJson(paths.state).all_harnesses_detached).toBe(true);
  });

  test('mixed-profile isolation: GBrain installed + Pi never touches ~/.gbrain/skill-index/pi-user and yields cleanly when GBrain Pi STATE_PATH is mode=live', async () => {
    const root = testDir('t19-pi-gbrain-coexist');
    const src = makeStandaloneSource(root, 'skills-v1');
    const piAgentDir = path.join(root, 'pi-agent');
    const gbrainHome = path.join(root, 'custom-gbrain-home');
    fs.mkdirSync(path.join(gbrainHome, '.gbrain'), { recursive: true });
    writeJson(path.join(gbrainHome, '.gbrain', 'config.json'), { engine: 'pglite' });

    // Create a GBrain Pi extension with baked custom STATE_PATH pointing at custom-gbrain-home
    const gbrainExtDir = path.join(piAgentDir, 'extensions', 'gbrain-skill-resolver');
    fs.mkdirSync(gbrainExtDir, { recursive: true });
    const gbrainStatePath = path.join(gbrainHome, '.gbrain', 'pi-skill-resolver.json');
    fs.writeFileSync(
      path.join(gbrainExtDir, 'index.js'),
      '// gbrain pi skill resolver\nconst STATE_PATH = ' + JSON.stringify(gbrainStatePath) + ';\nexport default function () {}\n',
    );
    writeJson(gbrainStatePath, { mode: 'live', catalog_ids: ['example'] });

    const bin = shimBin(path.join(root, 'bin-mixed'), {
      pi: 'if [ "$1" = "--version" ]; then echo "1.5.0"; exit 0; fi; if [ "$1" = "--help" ]; then echo "  --gskills-resolver"; exit 0; fi; exit 0',
      gbrain: 'if [ "$1" = "--version" ]; then echo "gbrain 0.60.900.0"; exit 0; fi; exit 0',
    });
    const env = makeEnv(root, {
      PATH: bin + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
      PI_CODING_AGENT_DIR: piAgentDir,
      GBRAIN_HOME: gbrainHome,
    });
    const paths = gskillsPaths(env);

    // Verify STATE_PATH parser handles custom GBRAIN_HOME
    expect(parseGbrainStatePathFromExtension(path.join(gbrainExtDir, 'index.js'))).toBe(gbrainStatePath);
    const coex = detectGbrainPiCoexistence(paths);
    expect(coex.status).toBe('gbrain-pi-present');
    expect(coex.mode).toBe('live');
    expect(coex.state_path).toBe(gbrainStatePath);

    // Install Pi in mixed profile (GBrain present!)
    const ins = install(src, ['--harness', 'pi', '--yes', '--no-schedule'], env);
    expect(ins.status).toBe(0);
    expect(ins.stdout).toContain('GBrain Pi resolver is live');
    // Strictly inside GSKILLS_HOME, NEVER ~/.gbrain/skill-index/pi-user!
    expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'gskills-pi-user', 'index.bin'))).toBe(true);
    expect(fs.existsSync(path.join(gbrainHome, '.gbrain', 'skill-index', 'pi-user'))).toBe(false);
    expect(fs.existsSync(path.join(gbrainHome, '.gbrain', 'skill-index', 'gskills-pi-user'))).toBe(false);

    // Mixed-profile gskills skills index build --catalog gskills-pi-user MUST succeed (doctor repair command)
    const rebuild = gskills(['skills', 'index', 'build', '--catalog', 'gskills-pi-user', '--json'], env);
    expect(rebuild.status).toBe(0);
    expect(JSON.parse(rebuild.stdout).fresh).toBe(true);

    // status --json reports gbrain_coexistence: 'gbrain-pi-present'
    const stJson = JSON.parse(gskills(['status', '--json'], env).stdout);
    expect(stJson.harnesses.pi.gbrain_coexistence).toBe('gbrain-pi-present');

    // Runtime extension yields cleanly while GBrain is live and logs skipped_gbrain_active
    const extFile = path.join(piExtensionDir(paths), 'index.js');
    const mod = await import(pathToFileURL(extFile).href + '?v=coex');
    const handlers = {};
    mod.default({ registerFlag: () => {}, on: (ev, fn) => { handlers[ev] = fn; } });
    const ctx = { cwd: root, sessionManager: { getSessionId: () => 'coex-s1' } };
    const yielded = await handlers.before_agent_start({ prompt: 'create a calendar brief', messageType: 'user' }, ctx);
    expect(yielded).toBeUndefined();
    const today = new Date().toISOString().slice(0, 10);
    const logRows = fs.readFileSync(path.join(paths.gskills, 'skill-index', 'logs', 'pi-' + today + '.jsonl'), 'utf8')
      .trim().split('\n').map((l) => JSON.parse(l));
    expect(logRows.some((r) => r.outcome === 'skipped_gbrain_active')).toBe(true);

    // Flipping GBrain mode off makes detectGbrainPiCoexistence report gbrain-pi-inactive
    writeJson(gbrainStatePath, { mode: 'off' });
    expect(detectGbrainPiCoexistence(paths).status).toBe('gbrain-pi-inactive');
    handlers.session_shutdown();
  });

  test('Note #10 fail-closed detach, foreign gskills-resolver conflict refusal, symlink refusal, and 10s --help verification', () => {
    const root = testDir('t19-pi-guards');
    const src = makeStandaloneSource(root, 'skills-v1');
    const piAgentDir = path.join(root, 'pi-agent');
    const foreignDir = path.join(piAgentDir, 'extensions', EXTENSION_ID);
    fs.mkdirSync(foreignDir, { recursive: true });
    fs.writeFileSync(path.join(foreignDir, 'index.js'), '// user-written pi extension\nexport default function () {}\n');

    const bin = makePiBin(root);
    const env = makeEnv(root, {
      PATH: bin + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
      PI_CODING_AGENT_DIR: piAgentDir,
    });
    const paths = gskillsPaths(env);

    // 1. Foreign non-gskills gskills-resolver dir refuses with GSKILLS_PLUGIN_CONFLICT + move-aside fix
    const conflict = install(src, ['--harness', 'pi', '--standalone', '--yes', '--json', '--no-schedule'], env);
    expect(conflict.status).not.toBe(0);
    expect(conflict.stderr).toContain('GSKILLS_PLUGIN_CONFLICT');
    expect(conflict.stderr).toContain('mv ');

    // Move foreign dir aside and install cleanly
    fs.rmSync(foreignDir, { recursive: true, force: true });
    const ins = install(src, ['--harness', 'pi', '--standalone', '--yes', '--no-schedule'], env);
    expect(ins.status).toBe(0);

    // 2. Note #10: missing extension_digests in state.json MUST refuse blind deletion (fail-closed)
    const st = readJson(paths.state);
    delete st.harnesses.pi.extension_digests;
    writeJson(paths.state, st);
    const missingRefused = gskills(['uninstall', '--harness', 'pi', '--yes', '--json'], env);
    expect(fs.existsSync(path.join(foreignDir, 'index.js'))).toBe(true);
    const missingJson = JSON.parse(missingRefused.stdout);
    expect(missingJson.unfinished.some((u) => u.includes('missing recorded digest'))).toBe(true);
    fs.rmSync(foreignDir, { recursive: true, force: true });

    // 3. Reinstall and verify user-edited extension is preserved (never deleted) on uninstall
    const ins2 = install(src, ['--harness', 'pi', '--standalone', '--yes', '--no-schedule'], env);
    expect(ins2.status).toBe(0);
    fs.appendFileSync(path.join(foreignDir, 'index.js'), '\n// user edit\n');
    const st2 = readJson(paths.state);
    const editedUn = gskills(['uninstall', '--harness', 'pi', '--yes'], env);
    expect(editedUn.status).toBe(0);
    expect(editedUn.stdout).toContain('Kept modified Pi extension file(s)');
    expect(fs.existsSync(path.join(foreignDir, 'index.js'))).toBe(true);
    fs.rmSync(foreignDir, { recursive: true, force: true });

    // 4. --help flag check: confirms 10_000 ms default timeout, fails when flag missing, and fails on timeout
    expect(CLI_TIMEOUT_MS).toBe(10_000);
    const badBin = makePiBin(path.join(root, 'bad'), { helpExtra: '  --other-flag  unrelated' });
    const badRes = verifyPiFlagHelp({ ...env, PATH: badBin + ':/usr/bin:/bin' }, { timeoutMs: 2000 });
    expect(badRes.ok).toBe(false);
    expect(badRes.output).not.toContain(FLAG_CLI);

    const slowBin = makePiBin(path.join(root, 'slow'), { sleepSec: 2 });
    const slowRes = verifyPiFlagHelp({ ...env, PATH: slowBin + ':/usr/bin:/bin' }, { timeoutMs: 150 });
    expect(slowRes.ok).toBe(false);

    // 5. inspectPiHealth reports extension_present=false after detach
    const health = inspectPiHealth(paths, st2.harnesses.pi);
    expect(health.extension_present).toBe(false);

    // 6. An edited extension file is copied aside before a reinstall replaces it
    expect(install(src, ['--harness', 'pi', '--standalone', '--yes', '--no-schedule'], env).status).toBe(0);
    const extension = path.join(foreignDir, 'index.js');
    const shipped = fs.readFileSync(extension, 'utf8');
    fs.appendFileSync(extension, '// my own change\n');
    const again = install(src, ['--harness', 'pi', '--standalone', '--yes', '--no-schedule'], env);
    expect(again.status, again.out).toBe(0);
    expect(fs.readFileSync(extension, 'utf8')).toBe(shipped);
    const copy = again.out.match(/so a copy is in (.+)\.$/m)[1];
    expect(fs.readFileSync(copy, 'utf8')).toBe(shipped + '// my own change\n');

    // 7. Explicit --pi-agent-dir works without PI_CODING_AGENT_DIR in env and persists across re-runs
    const flagPiDir = path.join(root, 'flag-pi-agent');
    fs.mkdirSync(flagPiDir, { recursive: true });
    const envNoPi = makeEnv(root + '-flagpi', {
      PATH: bin + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
    });
    const pathsNoPi = gskillsPaths(envNoPi);
    const insFlag = install(src, ['--harness', 'pi', '--pi-agent-dir', flagPiDir, '--standalone', '--yes', '--no-schedule'], envNoPi);
    expect(insFlag.status).toBe(0);
    expect(fs.existsSync(path.join(flagPiDir, 'extensions', EXTENSION_ID, 'index.js'))).toBe(true);
    expect(readJson(pathsNoPi.state).harnesses.pi.agent_dir).toBe(flagPiDir);
    const insRe = install(src, ['--harness', 'pi', '--standalone', '--yes', '--no-schedule'], envNoPi);
    expect(insRe.status).toBe(0);
    expect(readJson(pathsNoPi.state).harnesses.pi.agent_dir).toBe(flagPiDir);
    expect(fs.existsSync(path.join(envNoPi.HOME, '.pi', 'agent', 'extensions', EXTENSION_ID))).toBe(false);

    // 8. inspectPiHealth detects GBrain coexistence in rec.agent_dir even when PI_CODING_AGENT_DIR is unset
    const gbExt = path.join(flagPiDir, 'extensions', 'gbrain-skill-resolver');
    fs.mkdirSync(gbExt, { recursive: true });
    const gbState = path.join(root, 'gb-flag-state.json');
    writeJson(gbState, { mode: 'live' });
    fs.writeFileSync(path.join(gbExt, 'index.js'), 'const STATE_PATH = ' + JSON.stringify(gbState) + ';\n');
    const coexHealth = inspectPiHealth(pathsNoPi, readJson(pathsNoPi.state).harnesses.pi);
    expect(coexHealth.gbrain_coexistence).toBe('gbrain-pi-present');

    // 9. Relocating active Pi target refuses with GSKILLS_PLUGIN_CONFLICT until detached
    const otherPiDir = path.join(root, 'other-pi-agent');
    fs.mkdirSync(otherPiDir, { recursive: true });
    const relocPi = install(src, ['--harness', 'pi', '--pi-agent-dir', otherPiDir, '--standalone', '--yes', '--json', '--no-schedule'], envNoPi);
    expect(relocPi.status).not.toBe(0);
    expect(relocPi.stderr).toContain('GSKILLS_PLUGIN_CONFLICT');

    // 10. Symlink refusal: assertSafePiExtensionTarget refuses symlinked extension dir and index.js
    const symRoot = testDir('t19-pi-symlink');
    const outsideDir = path.join(symRoot, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    const symPi = path.join(symRoot, 'pi-agent');
    fs.mkdirSync(path.join(symPi, 'extensions'), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(symPi, 'extensions', EXTENSION_ID));
    const symPaths = gskillsPaths(makeEnv(symRoot, { PI_CODING_AGENT_DIR: symPi }));
    expect(() => assertSafePiExtensionTarget(symPaths)).toThrow(/symbolic link/);
  });

  test('regression: separate GSKILLS_STATE_ROOT works end-to-end, a failed install is finished by running it again, inspectPiHealth checks hooks.js & digest, --config-plan preserves active Pi target, and installedRoots includes Pi skills', async () => {
    const root = testDir('t19-pi-regressions');
    const src = makeStandaloneSource(root);
    const piA = path.join(root, 'pi-a');
    const piB = path.join(root, 'pi-b');
    const customStateRoot = path.join(root, 'custom-resolver-root');
    fs.mkdirSync(path.join(piA, 'skills'), { recursive: true });
    fs.mkdirSync(piB, { recursive: true });

    // 1. Separate GSKILLS_STATE_ROOT != GSKILLS_HOME works end-to-end
    const binOk = makePiBin(path.join(root, 'bin-ok'));
    const envSep = makeEnv(root, {
      PATH: binOk + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
      GSKILLS_STATE_ROOT: customStateRoot,
    });
    const pathsSep = gskillsPaths(envSep);
    const insSep = install(src, ['--harness', 'pi', '--pi-agent-dir', piA, '--standalone', '--yes', '--no-schedule'], envSep);
    expect(insSep.status, insSep.stderr + '\n' + insSep.stdout).toBe(0);
    const extPath = path.join(piA, 'extensions', EXTENSION_ID, 'index.js');
    expect(fs.readFileSync(extPath, 'utf8')).toContain('RESOLVER_STATE_ROOT = ' + JSON.stringify(path.resolve(customStateRoot)));
    expect(fs.existsSync(path.join(customStateRoot, 'skill-index', 'gskills-pi-user'))).toBe(true);
    const docSep = gskills(['doctor', '--json'], envSep);
    expect(docSep.status, docSep.stdout + '\n' + docSep.stderr).toBe(0);

    // Verify extension actually resolves against customStateRoot in-process
    const mod = await import(pathToFileURL(extPath).href + '?sep=' + Date.now());
    const handlers = {};
    mod.default({
      registerFlag() {},
      getFlag: () => true,
      on(ev, fn) { handlers[ev] = fn; },
    });
    const installedSkill = fs.readdirSync(pathsSep.skills).find((d) => fs.existsSync(path.join(pathsSep.skills, d, 'SKILL.md')));
    const skillText = fs.readFileSync(path.join(pathsSep.skills, installedSkill, 'SKILL.md'), 'utf8');
    const descLine = (skillText.match(/^description:\s*(.+)$/m)?.[1] ?? installedSkill).replace(/['"]/g, '');
    const out = await handlers.before_agent_start({ prompt: descLine, messageType: 'user' }, { cwd: root, sessionManager: { getSessionId: () => 'pi-sep-sess' } });
    expect(out?.message?.customType).toBe('gskills-suggestions');
    expect(out?.message?.content).toContain('<relevant_skills>');

    // Verify tool_result records activation under customStateRoot (NOT pathsSep.gskills)
    await handlers.tool_result(
      { toolName: 'read', isError: false, input: { path: path.join(pathsSep.skills, installedSkill, 'SKILL.md') } },
      { cwd: root, sessionManager: { getSessionId: () => 'pi-sep-sess' } },
    );
    const sepAct = readJson(path.join(customStateRoot, 'skill-activated.json'), null);
    expect(sepAct?.harnesses?.pi?.observable).toBe(true);
    expect(sepAct?.skills?.[installedSkill]).toBeTruthy();
    expect(fs.existsSync(path.join(pathsSep.gskills, 'skill-activated.json'))).toBe(false);

    // Truncated/corrupted index.js fails inspectPiHealth digest check
    const origExt = fs.readFileSync(extPath, 'utf8');
    fs.writeFileSync(extPath, '');
    expect(inspectPiHealth(pathsSep, readJson(pathsSep.state).harnesses.pi).extension_present).toBe(false);
    fs.writeFileSync(extPath, origExt);
    expect(inspectPiHealth(pathsSep, readJson(pathsSep.state).harnesses.pi).extension_present).toBe(true);

    // 2. --config-plan against piB preserves active piA state record untouched
    const planB = install(src, ['--harness', 'pi', '--pi-agent-dir', piB, '--config-plan', '--standalone', '--yes', '--no-schedule'], envSep);
    expect(planB.status).toBe(0);
    expect(readJson(pathsSep.state).harnesses.pi.agent_dir).toBe(piA);

    // 3. installedRoots includes recorded piA/skills even when PI_CODING_AGENT_DIR is unset
    const { roots } = installedRoots(envSep);
    expect(roots.some((r) => r.harness === 'pi' && path.resolve(r.dir) === path.resolve(path.join(piA, 'skills')))).toBe(true);

    // 4. inspectPiHealth verifies hooks.js and bundle digest (fails if hooks.js missing)
    const stSep = readJson(pathsSep.state);
    expect(inspectPiHealth(pathsSep, stSep.harnesses.pi).bundle_present).toBe(true);
    const hooksBundleFile = path.join(pathsSep.libBundles, stSep.harnesses.pi.bundle_sha256, 'hooks.js');
    const savedHooks = fs.readFileSync(hooksBundleFile);
    fs.rmSync(hooksBundleFile);
    expect(inspectPiHealth(pathsSep, stSep.harnesses.pi).bundle_present).toBe(false);
    fs.writeFileSync(hooksBundleFile, savedHooks);
    expect(inspectPiHealth(pathsSep, stSep.harnesses.pi).bundle_present).toBe(true);

    // 5. A Pi install that failed (pi --help fails after staging) is finished by running it again
    const rootRes = testDir('t19-pi-run-again');
    const srcRes = makeStandaloneSource(rootRes);
    const piResDir = path.join(rootRes, 'pi-agent');
    fs.mkdirSync(piResDir, { recursive: true });
    const binBad = makePiBin(path.join(rootRes, 'bin-bad'), { helpExtra: '' });
    const envFail = makeEnv(rootRes, {
      PATH: binBad + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
    });
    const failRun = install(srcRes, ['--harness', 'pi', '--pi-agent-dir', piResDir, '--standalone', '--yes', '--no-schedule'], envFail);
    expect(failRun.status).not.toBe(0);
    const stagedIdx = path.join(piResDir, 'extensions', EXTENSION_ID, 'index.js');
    expect(fs.existsSync(stagedIdx)).toBe(true);
    fs.cpSync(rootRes, rootRes + '-edited', { recursive: true });
    const again = install(srcRes, ['--harness', 'pi', '--pi-agent-dir', piResDir, '--standalone', '--yes', '--no-schedule'], { ...envFail, PATH: binOk + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin' });
    expect(again.status, again.out).toBe(0);
    expect(fs.existsSync(stagedIdx)).toBe(true);
    expect(again.out).not.toContain('It may hold an edit of yours');
    expect(fs.existsSync(gskillsPaths(envFail).unfinished)).toBe(false);
    fs.rmSync(rootRes, { recursive: true });
    fs.renameSync(rootRes + '-edited', rootRes);
    fs.appendFileSync(stagedIdx, '// my own line\n');
    const edited = install(srcRes, ['--harness', 'pi', '--pi-agent-dir', piResDir, '--standalone', '--yes', '--no-schedule'], { ...envFail, PATH: binOk + ':' + path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin' });
    expect(edited.status, edited.out).toBe(0);
    expect(fs.readFileSync(edited.out.match(/so a copy is in (\S+)\.$/m)[1], 'utf8')).toContain('// my own line');

    // 6. Uninstall with a CHANGED GSKILLS_STATE_ROOT env var deletes ONLY recorded customStateRoot catalog and leaves otherRoot untouched
    const otherStateRoot = path.join(root, 'unrelated-state-root');
    const keepMarker = path.join(otherStateRoot, 'skill-index', 'gskills-pi-user', 'keep.txt');
    fs.mkdirSync(path.dirname(keepMarker), { recursive: true });
    fs.writeFileSync(keepMarker, 'do-not-delete');
    const unSep = gskills(['uninstall', '--yes'], { ...envSep, GSKILLS_STATE_ROOT: otherStateRoot });
    expect(unSep.status, unSep.out).toBe(0);
    expect(fs.existsSync(path.join(customStateRoot, 'skill-index', 'gskills-pi-user'))).toBe(false);
    expect(fs.readFileSync(keepMarker, 'utf8')).toBe('do-not-delete');
  });
});
