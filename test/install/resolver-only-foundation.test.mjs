import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { editGeminiHooks, editMuseHooks } from '../../lib/core/hooks.js';
import { buildSkillIndex } from '../../lib/core/resolver.js';
import { standaloneDirs, followPaths } from '../../lib/follow/follows.mjs';
import { applyClaudePluginDoctor } from '../../lib/install/claude.mjs';
import {
  catalogFor,
  configPathFor,
  hooksWiredFor,
  parseResolverOnlyScope,
  resolveHarnessMode,
  resolverSourceFor,
} from '../../lib/install/harnesses.mjs';
import { Journal, rollback, rollbackOps } from '../../lib/install/journal.mjs';
import { parseArgs } from '../../lib/install/main.mjs';
import { doctorPluginHost, refreshPluginHosts, statusPluginHost } from '../../lib/install/plugin-host.mjs';
import { doctor, inspectResolverOnlyHealth, readResolverLogStats24h } from '../../lib/install/receipt.mjs';
import { ensureResolverBundle, pruneResolverBundles, resolverRuntime } from '../../lib/install/resolver.mjs';
import { pruneGenerations } from '../../lib/install/sync-state.mjs';
import { gskillsPaths, readJson, sha256, writeJson } from '../../lib/install/util.mjs';
import { renderPinned, renderSessionStart } from '../../hooks/render.mjs';
import { bun, gskills, install, makeEnv, makeSource, REPO, run, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(120_000);

const HOOK = path.join(REPO, 'hooks', 'gskills-hook.mjs');
const CLI = path.join(REPO, 'lib', 'install', 'cli.mjs');
const CLAUDE_STANDIN = path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs');

function runHook(args, stdinObj, env) {
  const input = typeof stdinObj === 'string' ? stdinObj : JSON.stringify(stdinObj);
  return run(bun(), ['--no-env-file', '--config=/dev/null', HOOK, ...args], env, { input });
}

function writeTestSkill(dir, slug, description, body = 'Synthetic body.') {
  const skDir = path.join(dir, slug);
  fs.mkdirSync(skDir, { recursive: true });
  const file = path.join(skDir, 'SKILL.md');
  fs.writeFileSync(file, ['---', 'name: ' + slug, 'description: ' + description, '---', '', '# ' + slug, body, ''].join('\n'));
  return file;
}

describe('PR 1 foundation: hooks/render.mjs & hooks/gskills-hook.mjs (T2, Guardrail #6, fast-path, kill switch)', () => {
  test('render.mjs emits path-routed load lines for Claude resolver_only, Gemini, and Muse with 0 Skill tool leaks', () => {
    const root = testDir('ro-render');
    const skillsDir = path.join(root, 'skills');
    const skFile = writeTestSkill(skillsDir, 'qr-code', 'Make QR codes.');
    const levels = { rule: 'Ask before sending.', levels: { '2': { name: 'Balanced' } } };

    for (const [harness, stateExtra, expectedSnippet] of [
      ['claude-code', { harnesses: { 'claude-code': { resolver_only: true } } }, 'Read tool'],
      ['gemini', { harnesses: { gemini: { resolver_only: true } } }, 'read_file'],
      ['muse', { harnesses: { muse: { resolver_only: true } } }, 'read_file'],
    ]) {
      const state = {
        level: 2,
        skills_dir: skillsDir,
        ...stateExtra,
        pins: { [harness]: [{ id: 'qr-code', name: 'qr-code', line: 'Make QR codes' }] },
        session_start: { [harness]: [{ id: 'qr-code', name: 'qr-code', line: 'Make QR codes' }] },
      };
      const pinned = renderPinned(state, harness, levels);
      const brief = renderSessionStart(state, harness, levels);
      expect(pinned).toContain(expectedSnippet);
      expect(pinned).toContain(skFile);
      expect(pinned).not.toContain('Skill tool');
      expect(brief).toContain(expectedSnippet);
      expect(brief).toContain(skFile);
      expect(brief).not.toContain('Skill tool');
    }
  });

  test('gskills-hook.mjs handles Gemini BeforeAgent/AfterTool, Muse UserPromptSubmit/PostToolUse, relative cwd activation, fast-path non-skill exit, and GSKILLS_RESOLVER=off', async () => {
    const root = testDir('ro-hook-dispatch');
    const env = makeEnv(root);
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.skills, { recursive: true });
    const qrFile = writeTestSkill(paths.skills, 'qr-code', 'Generate QR codes from text or links.');
    const state = {
      install_profile: 'standalone',
      level: 0,
      skills_dir: paths.skills,
      resolver_state_root: paths.gskills,
      harnesses: {
        gemini: { resolver_only: true, catalog: 'gemini-user' },
        muse: { resolver_only: true, catalog: 'muse-user' },
        'claude-code': { resolver_only: true, catalog: 'claude-code-user' },
      },
      skills: { 'qr-code': { digest: 'abc' } },
    };
    writeJson(paths.state, state);
    writeJson(path.join(paths.gskills, 'config.json'), {
      skills: { resolver: { enabled: true, harnesses: ['gemini', 'muse', 'claude-code'] } },
    });

    for (const [catalog, harness] of [['gemini-user', 'gemini'], ['muse-user', 'muse'], ['claude-code-user', 'claude-code']]) {
      const rt = resolverRuntime(paths, state, env, harness);
      await buildSkillIndex({ catalog, harness, dirs: [paths.skills] }, { runtime: rt });
    }

    // 1. Gemini BeforeAgent emits strict JSON with BeforeAgent hookEventName
    const gemPrompt = runHook(['before-agent', '--harness', 'gemini'], { prompt: '/qr-code make a QR code', session_id: 'g-1' }, env);
    expect(gemPrompt.status).toBe(0);
    const gemJson = JSON.parse(gemPrompt.stdout.trim());
    expect(gemJson.hookSpecificOutput.hookEventName).toBe('BeforeAgent');
    expect(gemJson.hookSpecificOutput.additionalContext).toContain('read_file');
    expect(gemJson.hookSpecificOutput.additionalContext).toContain(qrFile);

    // 2. Muse UserPromptSubmit emits UserPromptSubmit with read_file
    const musePrompt = runHook(['user-prompt', '--harness', 'muse'], { prompt: '/qr-code make a QR code', session_id: 'm-1' }, env);
    expect(musePrompt.status).toBe(0);
    const museJson = JSON.parse(musePrompt.stdout.trim());
    expect(museJson.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(museJson.hookSpecificOutput.additionalContext).toContain('read_file');

    // 3. Gemini AfterTool with RELATIVE path + cwd records dormancy (Guardrail #6)
    const gemAfter = runHook(['after-tool', '--harness', 'gemini'], {
      tool_name: 'read_file',
      tool_input: { path: 'qr-code/SKILL.md' },
      cwd: paths.skills,
      session_id: 'g-1',
    }, env);
    expect(gemAfter.status).toBe(0);
    expect(JSON.parse(gemAfter.stdout.trim())).toEqual({});
    const act1 = readJson(path.join(paths.gskills, 'skill-activated.json'));
    expect(act1.harnesses.gemini.observable).toBe(true);
    expect(act1.skills['qr-code'].days).toBe(1);

    // 4. Muse PostToolUse records dormancy on Read of indexed skill
    const museAfter = runHook(['post-tool-use', '--harness', 'muse'], {
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: { file_path: qrFile },
      session_id: 'm-1',
    }, env);
    expect(museAfter.status).toBe(0);
    const act2 = readJson(path.join(paths.gskills, 'skill-activated.json'));
    expect(act2.harnesses.muse.observable).toBe(true);

    // 5. Fast-path non-skill Read exits 0 cleanly without mutating activation file
    const nonSkillPath = path.join(root, 'src', 'app.ts');
    fs.mkdirSync(path.dirname(nonSkillPath), { recursive: true });
    fs.writeFileSync(nonSkillPath, 'export const x = 1;\n');
    const actBefore = fs.readFileSync(path.join(paths.gskills, 'skill-activated.json'), 'utf8');
    const fast = runHook(['post-tool-use', '--harness', 'claude-code'], {
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: { file_path: 'src/app.ts' },
      cwd: root,
      session_id: 'c-1',
    }, env);
    expect(fast.status).toBe(0);
    expect(fast.stdout).toBe('');
    expect(fs.readFileSync(path.join(paths.gskills, 'skill-activated.json'), 'utf8')).toBe(actBefore);

    // 6. GSKILLS_RESOLVER=off suppresses injection across all harnesses (Gemini still emits strict {})
    const gemOff = runHook(['before-agent', '--harness', 'gemini'], { prompt: '/qr-code make a QR code', session_id: 'g-off' }, { ...env, GSKILLS_RESOLVER: 'off' });
    expect(gemOff.status).toBe(0);
    expect(JSON.parse(gemOff.stdout.trim())).toEqual({});
    const museOff = runHook(['user-prompt', '--harness', 'muse'], { prompt: '/qr-code make a QR code', session_id: 'm-off' }, { ...env, GSKILLS_RESOLVER: 'off' });
    expect(museOff.status).toBe(0);
    expect(museOff.stdout).toBe('');
  });
});

describe('T10: gskills skills resolve --stdin and --text - with shell metacharacters', () => {
  test('reads query safely from stdin up to 8192 bytes with zero shell execution or mutation', () => {
    const root = testDir('ro-t10-stdin');
    const env = makeEnv(root);
    const skillsDir = path.join(root, 'skills');
    writeTestSkill(skillsDir, 'qr-code', 'Generate QR codes from text or URLs.');
    const sentinel = path.join(root, 'pwned-should-not-exist');
    const hostileQuery = '/qr-code $(touch ' + sentinel + ') `touch ' + sentinel + '` \'single\' "double"\nline2 ' + 'x'.repeat(9000);

    for (const flagArgs of [['--stdin'], ['--text', '-']]) {
      const res = run(
        bun(),
        [CLI, 'skills', 'resolve', ...flagArgs, '--dir', skillsDir, '--harness', 'openclaw', '--top-gate', '0', '--json'],
        env,
        { input: hostileQuery },
      );
      expect(res.status, res.out).toBe(0);
      expect(fs.existsSync(sentinel)).toBe(false);
      const parsed = JSON.parse(res.stdout.trim());
      expect(parsed.mode).toBe('prompt');
      expect(parsed.query.length).toBeLessThanOrEqual(8192);
      expect(parsed.suggestions[0]?.id).toBe('qr-code');
    }

    // Combining --stdin with inline --text fails with GSKILLS_USAGE
    const bad = run(bun(), [CLI, 'skills', 'resolve', '--stdin', '--text', 'hi', '--dir', skillsDir, '--json'], env, { input: 'hi' });
    expect(bad.status).toBe(2);
  });
});

describe('T11: scoped partial uninstall on last remaining harness retains GSKILLS_HOME', () => {
  test('explicit --harness detach on single-harness installs keeps GSKILLS_HOME and sets all_harnesses_detached', () => {
    const root = testDir('ro-t11-last-harness');
    const fakeBins = shimBin(root, {
      claude: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(CLAUDE_STANDIN) + ' "$@"',
    });
    const env = makeEnv(root, { PATH: fakeBins + ':' + (process.env.PATH || '') });
    const src = makeSource(root, 'skills-v1');
    const skillNames = fs.readdirSync(path.join(src, 'skills'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    writeJson(path.join(src, 'sets.json'), {
      schema_version: 1,
      sets: { default: { description: 'Synthetic test set.', skills: skillNames } },
    });
    writeJson(path.join(src, 'brain-modes.json'), {
      schema_version: 1,
      skills: Object.fromEntries(skillNames.map((n) => [n, { brain_mode: 'none' }])),
    });
    const ins = install(src, ['--harness', 'claude-code', '--standalone', '--yes'], env);
    expect(ins.status, ins.out).toBe(0);

    const paths = gskillsPaths(env);
    // Dry-run preview reports partial mode even though claude-code is the sole harness
    const dry = gskills(['uninstall', '--harness', 'claude-code', '--dry-run', '--json'], env);
    expect(dry.status, dry.out).toBe(0);
    const dryJson = JSON.parse(dry.stdout.trim());
    expect(dryJson.mode).toBe('partial');
    expect(dryJson.would_remove_gskills_home).toBe(false);

    // Real scoped detach keeps GSKILLS_HOME intact and sets all_harnesses_detached
    const un = gskills(['uninstall', '--harness', 'claude-code', '--yes'], env);
    expect(un.status, un.out).toBe(0);
    expect(fs.existsSync(paths.gskills)).toBe(true);
    expect(fs.existsSync(paths.skills)).toBe(true);
    const st = readJson(paths.state);
    expect(st.harnesses['claude-code']).toBeUndefined();
    expect(st.all_harnesses_detached).toBe(true);

    // Also test scoped detach for gemini and pi (with symlink safety guard on pi)
    const gemSettings = paths.geminiSettings;
    editGeminiHooks(gemSettings, { home: paths.gskills, app: paths.app, bun: bun() }, false);
    const piExt = path.join(paths.piExtensionsDir, 'gskills-resolver');
    fs.mkdirSync(piExt, { recursive: true });
    fs.writeFileSync(path.join(piExt, 'index.js'), 'export default {};\n');
    st.harnesses = {
      gemini: { resolver_only: true, settings_file: gemSettings, catalog: 'gemini-user' },
      pi: { resolver_only: true, extension_dir: piExt, catalog: 'gskills-pi-user' },
    };
    delete st.all_harnesses_detached;
    writeJson(paths.state, st);

    const unGem = gskills(['uninstall', '--harness', 'gemini', '--yes'], env);
    expect(unGem.status, unGem.out).toBe(0);
    expect(hooksWiredFor('gemini', paths, readJson(paths.state), env)).toBe(false);
    expect(readJson(paths.state).harnesses.gemini).toBeUndefined();

    // Replace pi extension dir with a symlink -> uninstall refuses symlinked dir and defers to pending_detach
    fs.rmSync(piExt, { recursive: true, force: true });
    const outsideDir = path.join(root, 'outside-target');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'keep.txt'), 'safe');
    fs.symlinkSync(outsideDir, piExt);
    const unPiSym = gskills(['uninstall', '--harness', 'pi', '--yes'], env);
    expect(unPiSym.status).toBe(1);
    expect(fs.existsSync(path.join(outsideDir, 'keep.txt'))).toBe(true);
    expect(readJson(paths.state).pending_detach?.pi).toBeTruthy();

    // Replace symlink with real dir and finish detach
    fs.unlinkSync(piExt);
    fs.mkdirSync(piExt, { recursive: true });
    const unPiOk = gskills(['uninstall', '--harness', 'pi', '--yes'], env);
    expect(unPiOk.status, unPiOk.out).toBe(0);
    expect(fs.existsSync(piExt)).toBe(false);
    expect(readJson(paths.state).pending_detach).toBeUndefined();
    expect(readJson(paths.state).all_harnesses_detached).toBe(true);
  });
});

describe('T12: harness-isolated standaloneDirs prevents cross-harness private follow leakage', () => {
  test('Codex-only followed skill never appears in standaloneDirs for gemini, pi, muse, openclaw, or hermes', () => {
    const root = testDir('ro-t12-follows');
    const env = makeEnv(root);
    const paths = gskillsPaths(env);
    const fp = followPaths(env);
    fs.mkdirSync(paths.skills, { recursive: true });
    fs.mkdirSync(fp.codexSkills, { recursive: true });
    fs.mkdirSync(fp.hermesSkills, { recursive: true });
    fs.mkdirSync(fp.followRoot, { recursive: true });
    writeJson(fp.records, {
      schema_version: 1,
      sources: {
        'private-codex-src': {
          identity: 'private-codex-src',
          auth: true,
          harnesses: ['codex'],
          destination: { router: null, embedding: null },
          skills: [{ name: 'secret-skill', id: 'secret-skill' }],
        },
      },
      built: {},
    });

    expect(standaloneDirs(paths, env, 'codex')).toEqual([paths.skills, fp.codexSkills]);
    for (const h of ['hermes', 'gemini', 'pi', 'muse', 'openclaw', 'claude-code']) {
      expect(standaloneDirs(paths, env, h)).toEqual([paths.skills]);
    }
  });
});

describe('Guardrail #4 & Journal CAS: content-addressed lib-bundles and compare-and-swap rollback', () => {
  test('ensureResolverBundle stages lib-bundles/<sha256>/, survives pruneGenerations, and pruneResolverBundles keeps staged + live gateway hashes across pending_restart', () => {
    const root = testDir('ro-g4-bundles');
    const env = makeEnv(root);
    const paths = gskillsPaths(env);
    const coreDir = path.join(REPO, 'lib', 'core');

    const b1 = ensureResolverBundle(paths, { coreDir });
    expect(b1.reused).toBe(false);
    expect(b1.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.existsSync(path.join(b1.dir, 'resolver.js'))).toBe(true);
    expect(fs.existsSync(path.join(b1.dir, 'inproc-worker.js'))).toBe(true);
    expect(fs.existsSync(path.join(b1.dir, 'inproc-entry.js'))).toBe(true);
    // Second call is an idempotent content-addressed hit
    expect(ensureResolverBundle(paths, { coreDir }).reused).toBe(true);

    // Create a second live-gateway bundle hash + one unreferenced stale hash
    const liveHash = 'a'.repeat(64);
    const staleHash = 'b'.repeat(64);
    fs.mkdirSync(path.join(paths.libBundles, liveHash), { recursive: true });
    fs.mkdirSync(path.join(paths.libBundles, staleHash), { recursive: true });

    writeJson(paths.state, {
      harnesses: {
        openclaw: {
          resolver_only: true,
          pending_restart: true,
          bundle_sha256: b1.sha256,
          live_bundle_sha256: liveHash,
        },
      },
    });

    // pruneGenerations does NOT touch lib-bundles/
    pruneGenerations(paths, { keep: 1 });
    expect(fs.existsSync(b1.dir)).toBe(true);

    // pruneResolverBundles retains BOTH newly staged b1.sha256 AND liveHash across pending_restart, dropping only staleHash
    const pruned = pruneResolverBundles(paths);
    expect(pruned.kept).toEqual([b1.sha256, liveHash].sort());
    expect(pruned.removed).toEqual([staleHash]);
    expect(fs.existsSync(path.join(paths.libBundles, b1.sha256))).toBe(true);
    expect(fs.existsSync(path.join(paths.libBundles, liveHash))).toBe(true);
    expect(fs.existsSync(path.join(paths.libBundles, staleHash))).toBe(false);
  });

  test('Journal compare-and-swap json_hooks rollback preserves concurrent foreign edits and pi_extension refuses overwriting user edits', () => {
    const root = testDir('ro-journal-cas');
    const env = makeEnv(root);
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.gskills, { recursive: true });
    const fakeBinDir = path.join(root, 'fake-bin');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeBun = path.join(fakeBinDir, 'bun');
    fs.writeFileSync(fakeBun, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const hookTarget = { home: paths.gskills, app: paths.app, bun: fakeBun };

    // Case 1: json_hooks with a concurrent foreign edit after install -> rollback strips ONLY gskills hooks!
    const gemFile = paths.geminiSettings;
    fs.mkdirSync(path.dirname(gemFile), { recursive: true });
    const beforeDoc = { theme: 'light' };
    fs.writeFileSync(gemFile, JSON.stringify(beforeDoc, null, 2) + '\n');

    const j = Journal.open(paths, { argv: ['--harness', 'gemini'] });
    const opId = j.recordOp({
      kind: 'json_hooks',
      harness: 'gemini',
      target: gemFile,
      before: JSON.stringify(beforeDoc, null, 2) + '\n',
      meta: { hook_target: hookTarget },
    });
    editGeminiHooks(gemFile, hookTarget, false);
    const appliedDigest = sha256(fs.readFileSync(gemFile));
    j.commitOp(opId, { applied: 'gemini-hooks', digest: appliedDigest });
    j.finish();

    // Concurrent user edit adds a custom setting AND a foreign hook
    const concurrent = readJson(gemFile);
    concurrent.user_added_key = 'keep-me';
    concurrent.hooks.BeforeAgent.push({ hooks: [{ type: 'command', command: 'echo user-hook', timeout: 5000 }] });
    writeJson(gemFile, concurrent);

    const rb = rollback(paths);
    expect(rb.ops[0].status).toBe('restored');
    expect(rb.ops[0].surgical).toBe(true);
    const afterRb = readJson(gemFile);
    expect(afterRb.user_added_key).toBe('keep-me');
    expect(afterRb.hooks.BeforeAgent[0].hooks[0].command).toBe('echo user-hook');
    expect(JSON.stringify(afterRb)).not.toContain('gskills-hook.mjs');

    // Case 2: pi_extension modified by user blocks rollback with GSKILLS_ROLLBACK_BLOCKED unless --force
    const extFile = path.join(paths.piExtensionsDir, 'gskills-resolver', 'index.js');
    fs.mkdirSync(path.dirname(extFile), { recursive: true });
    const j2 = Journal.open(paths, { argv: ['--harness', 'pi'] });
    const op2 = j2.recordOp({ kind: 'pi_extension', harness: 'pi', target: extFile, before: null });
    fs.writeFileSync(extFile, '// generated\n');
    j2.commitOp(op2, { applied: 'pi-ext', digest: sha256(fs.readFileSync(extFile)) });
    j2.finish();
    fs.writeFileSync(extFile, '// user edited\n');
    expect(() => rollback(paths)).toThrow(/GSKILLS_ROLLBACK_BLOCKED|changed after gskills wrote it/);
    expect(fs.readFileSync(extFile, 'utf8')).toBe('// user edited\n');
    rollback(paths, { force: true });
    expect(fs.existsSync(extFile)).toBe(false);
  });
});

describe('Upgrade precedence, scoped --resolver-only flags, mode-gated plugin-host/doctor, and 24h resolver health gate', () => {
  test('parseResolverOnlyScope, parseArgs, and resolveHarnessMode obey upgrade precedence and mixed-flag scoping', () => {
    expect(parseResolverOnlyScope(true, '--resolver-only')).toEqual({ all: true, harnesses: [] });
    expect(parseResolverOnlyScope('claude-code,muse', '--resolver-only')).toEqual({ all: false, harnesses: ['claude-code', 'muse'] });
    expect(() => parseResolverOnlyScope('gemini', '--no-resolver-only')).toThrow(/only supports resolver-only/);
    expect(() => parseResolverOnlyScope('codex', '--resolver-only')).toThrow(/not supported/);

    const parsed = parseArgs(['--harness', 'claude-code,hermes', '--resolver-only=hermes']);
    expect(parsed.resolverOnly).toBe(true);
    expect(parsed.resolverOnlyScope).toEqual({ all: false, harnesses: ['hermes'] });

    // Legacy record (resolver_only absent) preserves legacy carrier unattended and sets migrationOffer: true
    expect(resolveHarnessMode({ harness: 'claude-code', priorRecord: { hooks: 'wired' } })).toEqual({
      resolverOnly: false,
      source: 'legacy_preserved',
      migrationOffer: true,
      notice: null,
    });
    // Recorded mode stays sticky on bare upgrade
    expect(resolveHarnessMode({ harness: 'muse', priorRecord: { resolver_only: true } })).toEqual({
      resolverOnly: true,
      source: 'preserved',
      migrationOffer: false,
      notice: null,
    });
    // Mixed bare --no-resolver-only emits notice for gemini/pi without aborting
    const mixed = resolveHarnessMode({ harness: 'gemini', noResolverOnlyScope: { all: true, harnesses: [] } });
    expect(mixed.resolverOnly).toBe(true);
    expect(mixed.notice).toContain('ignoring bare --no-resolver-only');
  });

  test('mode-aware harness helpers, mode-gated plugin-host/Claude doctor, and nonzero resolver_health gate', () => {
    const root = testDir('ro-mode-gating');
    const env = makeEnv(root);
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.skills, { recursive: true });

    const roState = {
      install_profile: 'standalone',
      resolver_state_root: paths.gskills,
      harnesses: {
        'claude-code': { resolver_only: true },
        muse: { resolver_only: true, version: '1.4.28' },
        openclaw: { resolver_only: true, pending_restart: true },
        gemini: { resolver_only: true },
        pi: { resolver_only: true },
      },
    };
    writeJson(paths.state, roState);

    expect(catalogFor('claude-code', roState)).toBe('claude-code-user');
    expect(catalogFor('muse', roState)).toBe('muse-user');
    expect(catalogFor('openclaw', roState)).toBe('openclaw-user');
    expect(catalogFor('gemini', roState)).toBe('gemini-user');
    expect(catalogFor('pi', roState)).toBe('gskills-pi-user');
    expect(resolverSourceFor('claude-code', paths, [paths.skills], roState)).toEqual({ dirs: [paths.skills] });
    expect(configPathFor('muse', paths, roState)).toBe(paths.museSettings);

    // Mode-gated Claude plugin doctor & Muse plugin host skip plugin operations when resolver_only: true
    const doc = { status: 'ok', receipt: { harnesses: { 'claude-code': {} } }, skills: [] };
    applyClaudePluginDoctor(doc, paths, roState, env);
    expect(doc.status).toBe('ok');
    expect(doc.claude_plugin).toBeUndefined();
    expect(refreshPluginHosts(paths, roState, env)).toEqual({});
    expect(statusPluginHost('muse', paths, roState.harnesses.muse, env).status).toBe('resolver_only');
    expect(doctorPluginHost('muse', paths, roState, env).status).toBe('ok');

    // Catalog isolation: pi & openclaw ALWAYS use paths.gskills even on a linked-profile state!
    const linkedState = {
      install_profile: 'linked',
      resolver_state_root: paths.gbrainDir,
      harnesses: { pi: { resolver_only: true }, openclaw: { resolver_only: true } },
    };
    expect(resolverRuntime(paths, linkedState, env, 'pi').paths.stateRoot).toBe(paths.gskills);
    expect(resolverRuntime(paths, linkedState, env, 'openclaw').paths.stateRoot).toBe(paths.gskills);

    // 24h daily JSONL log aggregation + symlink skip + inspectResolverOnlyHealth mismatch detection
    const logsDir = path.join(paths.gskills, 'skill-index', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(path.join(logsDir, 'claude-code-' + today + '.jsonl'), [
      JSON.stringify({ ts: new Date().toISOString(), harness: 'claude-code', outcome: 'yielded_no_plugin' }),
      JSON.stringify({ ts: new Date().toISOString(), harness: 'claude-code', outcome: 'timeout' }),
    ].join('\n') + '\n');
    const symTarget = path.join(root, 'outside.jsonl');
    fs.writeFileSync(symTarget, JSON.stringify({ ts: new Date().toISOString(), harness: 'pi', outcome: 'error' }) + '\n');
    fs.symlinkSync(symTarget, path.join(logsDir, 'pi-' + today + '.jsonl'));

    const claudeStats = readResolverLogStats24h(paths.gskills, 'claude-code');
    expect(claudeStats.yielded_no_plugin).toBe(1);
    expect(claudeStats.timeouts).toBe(1);
    expect(readResolverLogStats24h(paths.gskills, 'pi').errors).toBe(0); // symlinked log skipped

    const piExtDir = path.join(paths.piExtensionsDir, 'gskills-resolver');
    fs.mkdirSync(piExtDir, { recursive: true });
    fs.writeFileSync(path.join(piExtDir, 'index.js'), '// managed by gskills\nexport default function () {}\n');
    const health = inspectResolverOnlyHealth(paths, roState, env, [
      { catalog: 'gemini-user', status: 'stale_ranker', code: 'GSKILLS_INDEX_STALE', message: 'advisory', fix: 'rebuild' },
      { catalog: 'gskills-pi-user', status: 'linked_compatible', code: 'GSKILLS_INDEX_LINKED', message: 'advisory', fix: 'none' },
    ]);
    expect(health.openclaw.status).toBe('mismatch');
    expect(health.openclaw.problems.some((p) => p.kind === 'pending_restart')).toBe(true);
    expect(health['claude-code'].status).toBe('mismatch');
    expect(health['claude-code'].problems.some((p) => p.code === 'GSKILLS_DOCTOR_CLAUDE_GBRAIN_CONFLICT')).toBe(true);
    expect(health['claude-code'].problems.some((p) => p.kind === 'persistent_runtime_errors')).toBe(false);
    expect(health.gemini.problems.some((p) => p.kind === 'index_stale_ranker')).toBe(false);
    expect(health.pi.status).toBe('ok');
  });

  test('Pass 1 regressions: linked-profile Gemini activation root, pending json_hooks noop, pending_detach bundle retention, legacy OpenClaw refusal, and Pi digest-checked detach', async () => {
    const root = testDir('ro-p1-reg');
    const env = makeEnv(root);
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.gskills, { recursive: true });

    // 1. Linked-profile Gemini Read activation MUST look up catalog at paths.gskills (not gbrainDir) AND reject is_error reads
    const skillsDir = path.join(paths.gskills, 'skills');
    const skillFile = writeTestSkill(skillsDir, 'qr-code', 'Generate QR codes.');
    const gbrainDir = path.join(root, 'fake-gbrain');
    fs.mkdirSync(gbrainDir, { recursive: true });
    const linkedState = {
      schema_version: 1,
      install_profile: 'linked',
      resolver_state_root: gbrainDir,
      skills_dir: skillsDir,
      harnesses: { gemini: { resolver_only: true, catalog: 'gemini-user', settings_file: paths.geminiSettings } },
    };
    writeJson(paths.state, linkedState);
    const rt = resolverRuntime(paths, linkedState, env, 'gemini');
    expect(rt.paths.stateRoot).toBe(paths.gskills);
    await buildSkillIndex({ catalog: 'gemini-user', harness: 'gemini', dirs: [skillsDir] }, { runtime: rt });

    const errRes = run(process.execPath, [HOOK, 'after-tool', '--harness', 'gemini'], env, {
      input: JSON.stringify({ tool_name: 'read_file', tool_input: { absolute_path: skillFile }, is_error: true }),
    });
    expect(errRes.status).toBe(0);
    expect(fs.existsSync(path.join(paths.gskills, 'skill-activated.json'))).toBe(false);

    const okRes = run(process.execPath, [HOOK, 'after-tool', '--harness', 'gemini'], env, {
      input: JSON.stringify({ tool_name: 'read_file', tool_input: { absolute_path: skillFile } }),
    });
    expect(okRes.status).toBe(0);
    expect(JSON.parse(okRes.stdout.trim())).toEqual({});
    const actDoc = readJson(path.join(paths.gskills, 'skill-activated.json'), null);
    expect(Object.keys(actDoc?.skills ?? {})).toContain('qr-code');

    // 2. Pending json_hooks op where file is still untouched at before_sha256 is a clean no-op
    const hookFile = path.join(root, 'pre-existing-claude.json');
    const initialDoc = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo existing', _gskills: 'gskills-hooks-v1' }] }] } };
    writeJson(hookFile, initialDoc);
    const beforeRaw = fs.readFileSync(hookFile, 'utf8');
    const j = Journal.open(paths, { argv: ['--harness', 'claude-code'] });
    j.recordOp({ kind: 'json_hooks', target: hookFile, harness: 'claude-code', before: beforeRaw });
    const rbRes = rollbackOps(j.data, paths);
    expect(rbRes[0].noop).toBe(true);
    expect(fs.readFileSync(hookFile, 'utf8')).toBe(beforeRaw);

    // 3. pruneResolverBundles retains hashes referenced in pending_detach
    const appDir = path.join(root, 'fake-app');
    const coreDir = path.join(appDir, 'lib', 'core');
    fs.mkdirSync(coreDir, { recursive: true });
    fs.writeFileSync(path.join(coreDir, 'resolver.js'), 'export const r = 1;\n');
    fs.writeFileSync(path.join(coreDir, 'inproc-worker.js'), 'export const w = 1;\n');
    fs.writeFileSync(path.join(coreDir, 'inproc-entry.js'), 'export const v = 1;\n');
    const b1 = ensureResolverBundle(paths, { coreDir });
    fs.writeFileSync(path.join(coreDir, 'inproc-entry.js'), 'export const v = 2;\n');
    const b2 = ensureResolverBundle(paths, { coreDir });
    const pruned = pruneResolverBundles(paths, {
      state: { harnesses: {}, pending_detach: { openclaw: { live_bundle_sha256: b1.sha256 } } },
    });
    expect(pruned.kept).toContain(b1.sha256);
    expect(pruned.removed).toContain(b2.sha256);

    // 4. Legacy OpenClaw scoped --harness openclaw uninstall is refused cleanly
    const ocRoot = testDir('ro-oc-legacy-refuse');
    const ocEnv = { ...makeEnv(ocRoot), OPENCLAW_STATE_DIR: path.join(ocRoot, 'oc-state') };
    const ocPaths = gskillsPaths(ocEnv);
    fs.mkdirSync(ocPaths.gskills, { recursive: true });
    writeJson(ocPaths.state, {
      schema_version: 1,
      level: 0,
      harnesses: { openclaw: { resolver_only: false, state_dir: path.join(ocRoot, 'oc-state'), standalone_workspace: path.join(ocRoot, 'oc-ws') } },
      openclaw_pins: { main: ['qr-code'] },
    });
    const ocUn = run(bun(), [CLI, 'uninstall', '--harness', 'openclaw', '--yes'], ocEnv);
    expect(ocUn.status).not.toBe(0);
    expect(ocUn.out).toContain('only supported for resolver-only OpenClaw');
    const ocAfter = readJson(ocPaths.state, null);
    expect(ocAfter.harnesses.openclaw).toBeDefined();
    expect(ocAfter.openclaw_pins).toEqual({ main: ['qr-code'] });

    // 5. Pi detach preserves user-edited extension files and removes only unedited managed files
    const piRoot = testDir('ro-pi-detach');
    const piEnv = makeEnv(piRoot);
    const piPaths = gskillsPaths(piEnv);
    const extDir = path.join(piPaths.piExtensionsDir, 'gskills-resolver');
    fs.mkdirSync(extDir, { recursive: true });
    const managedContent = 'export const managed = true;\n';
    fs.writeFileSync(path.join(extDir, 'index.mjs'), managedContent);
    fs.writeFileSync(path.join(extDir, 'user-note.txt'), 'keep me\n');
    const { sha256 } = await import('../../lib/install/util.mjs');
    fs.mkdirSync(piPaths.gskills, { recursive: true });
    writeJson(piPaths.state, {
      schema_version: 1,
      level: 0,
      harnesses: {
        pi: {
          resolver_only: true,
          extension_dir: extDir,
          managed_files: ['index.mjs'],
          extension_digests: { 'index.mjs': sha256(managedContent) },
        },
      },
    });
    const piUn = run(bun(), [CLI, 'uninstall', '--harness', 'pi', '--yes'], piEnv);
    expect(piUn.status, piUn.out).toBe(0);
    expect(fs.existsSync(path.join(extDir, 'index.mjs'))).toBe(false);
    expect(fs.existsSync(path.join(extDir, 'user-note.txt'))).toBe(true);
  });
});
