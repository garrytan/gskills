import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { inspectSkillAvailability, loadInstallMetadata, PDF_ENGINES, readMetadataFile } from '../../lib/install/availability.mjs';
import { mirrorCatalogDirForReadOnly } from '../../lib/install/compose-cli.mjs';
import { checkInstalledComposeClosure } from '../../lib/install/sets.mjs';
import { assertNoSymlinkSegments, gskillsPaths, readRegularFileBounded, writeJson } from '../../lib/install/util.mjs';
import {
  bun,
  fireHook,
  gskills,
  install,
  isolatedPath,
  jsonError,
  makeEnv,
  makeFakeGbrainShim,
  makeLinkedEnv,
  readGbrainFloorVersion,
  readJson,
  REPO,
  run,
  shimBin,
  snapshot,
  testDir,
} from './helpers.mjs';

setDefaultTimeout(240_000);

const FAKE_CODEX = { codex: 'echo "codex-cli 0.40.0"' };
const FAKE_CLAUDE = { claude: 'echo "2.1.292 (Claude Code)"' };

function computeCatalogCounts() {
  const setsDoc = readJson(path.join(REPO, 'sets.json')).sets;
  const modesDoc = readJson(path.join(REPO, 'brain-modes.json')).skills;
  const allNames = fs.readdirSync(path.join(REPO, 'skills'), { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(REPO, 'skills', e.name, 'SKILL.md')))
    .map((e) => e.name);
  const setOfSkill = (slug) => Object.entries(setsDoc).find(([, v]) => Array.isArray(v.skills) && v.skills.includes(slug))?.[0] ?? 'default';
  const withoutGbrain = Object.fromEntries(Object.entries(setsDoc).flatMap(([name, v]) => (v.without_gbrain ?? []).map((s) => [s, name])));
  const shortList = allNames.filter((s) => modesDoc[s]?.brain_mode !== 'required' && (withoutGbrain[s] ?? setOfSkill(s)) === 'default');
  const standaloneFresh = shortList.length;
  const afterLink = new Set([...shortList, ...allNames.filter((s) => setOfSkill(s) === 'default')]).size;
  const linkedFresh = allNames.filter((s) => setOfSkill(s) === 'default').length;
  return { total: allNames.length, standaloneFresh, afterLink, linkedFresh };
}

function makeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function makeLocalGbrainBin(root, extraScripts = FAKE_CODEX, name = 'fake-gbrain') {
  return makeFakeGbrainShim(root, { name, version: readGbrainFloorVersion(), extraScripts });
}

function makeRemoteLauncher(root, name, whoamiDoc, callableOps) {
  const binPath = path.join(root, name, 'bin', 'gbrain');
  makeExecutable(binPath, [
    '#!/usr/bin/env node',
    'const args = process.argv.slice(2);',
    'if (args[0] === "--version") { console.log(' + JSON.stringify('gbrain ' + readGbrainFloorVersion()) + '); process.exit(0); }',
    'if (args[0] === "whoami") { console.log(JSON.stringify(' + JSON.stringify(whoamiDoc) + ')); process.exit(0); }',
    'if (args[0] === "capabilities") {',
    '  const i = args.indexOf("--ops");',
    '  const req = i >= 0 ? args[i + 1].split(",") : [];',
    '  const allow = new Set(' + JSON.stringify(callableOps) + ');',
    '  console.log(JSON.stringify({ ops: req.map((op) => ({ op, callable: allow.has(op) })) }));',
    '  process.exit(0);',
    '}',
    'process.exit(1);',
  ].join('\n'));
  return binPath;
}

function runPrintedGskillsCommand(cmdLine, env) {
  const tokens = cmdLine.trim().split(/\s+/);
  expect(tokens[0]).toBe('gskills');
  return gskills(tokens.slice(1), env);
}

// Creates a fully isolated standalone env with this home's ~/.bun/bin on PATH so
// homeCommand() renders concise "gskills ..." remedies matching real user shells,
// while excluding every host harness binary, host gbrain, and host gskills.
function makeStandaloneEnv(root, harnessBins = FAKE_CODEX, extraEnv = {}) {
  const binDir = shimBin(root, harnessBins);
  const bunLink = path.join(binDir, 'bun');
  if (!fs.existsSync(bunLink)) fs.symlinkSync(process.execPath, bunLink);
  const home = path.join(root, 'home');
  const homeBunBin = path.join(home, '.bun', 'bin');
  return makeEnv(root, {
    ...extraEnv,
    PATH: isolatedPath([homeBunBin, binDir]),
  });
}

function makeIsolatedRuntimeBin(root, name, extras = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(dir, 'bun'));
  for (const [k, body] of Object.entries(extras)) {
    makeExecutable(path.join(dir, k), '#!/bin/sh\n' + body + '\n');
  }
  return dir;
}

describe('skill availability remedies, sets --skills, PDF readiness, malformed metadata, and catalog validation', () => {
  test('a mixed Grok Bot remedy preserves Codex hooks and recognizes unmanaged workflows', () => {
    const root = testDir('mixed-recovery');
    const env = makeStandaloneEnv(root, FAKE_CODEX);
    const paths = gskillsPaths(env);
    const wf = path.join(root, 'workflows');
    const personal = path.join(wf, 'qr-code', 'SKILL.md');
    fs.mkdirSync(path.dirname(personal), { recursive: true });
    const text = '---\nname: qr-code\ndescription: A personal QR generator.\n---\nPersonal instructions.\n';
    fs.writeFileSync(personal, text);
    const initial = install(REPO, ['--yes', '--standalone', '--harness', 'codex,grok-bot', '--grok-bot-dir', wf, '--no-schedule'], env);
    expect(initial.status, initial.out).toBe(0);
    const lookup = (slug) => gskills(['skills', 'resolve', slug, '--harness', 'grok-bot', '--json'], env);
    const shadow = lookup('qr-code');
    expect(JSON.parse(shadow.stdout).availability?.status, shadow.out).toBe('host_shadowed');
    const hook = () => readJson(paths.codexHooks).hooks.UserPromptSubmit[0].hooks[0].command;
    const before = hook();
    const missing = lookup('brain-pdf');
    const cmd = jsonError(missing).context.availability.commands[0];
    expect(cmd).not.toContain('--harness grok-bot');
    const launcher = makeRemoteLauncher(root, 'gb-mixed', {
      transport: 'oauth', scopes: ['read'], write_source: null, available_operations: ['search', 'get_page', 'query'],
    }, ['search', 'get_page', 'query']);
    const [installer, ...argv] = cmd.split(' ');
    expect(installer).toBe('install.mjs');
    const linked = install(REPO, [...argv.map((a) => (a === '<launcher>' ? launcher : a)), '--yes', '--no-schedule'], env);
    expect(linked.status, linked.out).toBe(0);
    const after = lookup('brain-pdf');
    expect(after.status, after.out).toBe(0);
    expect(readJson(paths.state).install_profile).toBe('standalone');
    expect(readJson(paths.state).harnesses.codex).toBeDefined();
    expect(hook()).toBe(before);
    const turn = fireHook(hook(), env, { prompt: 'Use /spreadsheet-author', session_id: 'after-link', cwd: env.HOME });
    expect(turn.json?.hookSpecificOutput?.additionalContext).toContain('spreadsheet-author');
    expect(fs.readFileSync(personal, 'utf8')).toBe(text);
  });

  test('missing receipts give a working rebuild and incomplete catalogs (receipt.json without index.bin) are excluded from valid_catalogs', () => {
    const root = testDir('missing-receipt');
    const env = makeStandaloneEnv(root);
    env.GSKILLS_STATE_ROOT = path.join(root, 'resolver');
    expect(install(REPO, ['--standalone', '--yes', '--harness', 'codex', '--no-schedule'], env).status).toBe(0);
    const file = path.join(env.GSKILLS_STATE_ROOT, 'skill-index', 'codex-user', 'receipt.json');

    // R7 compose-cli.mjs:138 regression: a half-built catalog with receipt.json but no index.bin
    // must never be offered in valid_catalogs, and the requested failing catalog must not be listed either.
    const incompleteCat = path.join(env.GSKILLS_STATE_ROOT, 'skill-index', 'half-built-cat');
    fs.mkdirSync(incompleteCat, { recursive: true });
    fs.copyFileSync(file, path.join(incompleteCat, 'receipt.json'));
    const badCat = gskills(['skills', 'resolve', 'qr-code', '--catalog', 'nonexistent-cat', '--json'], env);
    expect(badCat.status).toBe(1);
    const badCatErr = jsonError(badCat);
    expect(badCatErr.context.valid_catalogs).toEqual(['codex-user']);
    expect(badCatErr.context.valid_catalogs).not.toContain('half-built-cat');
    fs.rmSync(incompleteCat, { recursive: true, force: true });

    for (const query of [['render-pdf'], ['--text', 'turn this into a PDF', '--explain-target', 'render-pdf']]) {
      fs.unlinkSync(file);
      const args = ['skills', 'resolve', ...query, '--catalog', 'codex-user', '--json'];
      const bad = gskills(args, env);
      const err = jsonError(bad);
      expect(err.fix).toBe('gskills skills index build --catalog codex-user');
      expect(err.context.valid_catalogs ?? []).not.toContain('codex-user');
      expect(runPrintedGskillsCommand(err.fix, env).status).toBe(0);
      expect(gskills(args, env).status).toBe(0);
    }
  });

  test('standalone OpenClaw workspace recovery uses a remote profile and a supplied launcher', () => {
    const root = testDir('workspace-remedy');
    const env = makeStandaloneEnv(root, { openclaw: 'if [ "$1" = "--version" ]; then echo "openclaw 2026.5.1"; else echo "{}"; fi' });
    env.OPENCLAW_STATE_DIR = path.join(root, 'state');
    const ws = path.join(root, 'workspace');
    fs.mkdirSync(ws);
    const initial = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', ws, '--standalone', '--yes', '--no-schedule'], env);
    expect(initial.status, initial.out).toBe(0);
    const lookup = () => gskills(['skills', 'resolve', 'brain-pdf', '--json'], env);
    const missing = lookup();
    const advice = jsonError(missing).context.availability;
    const launcher = makeRemoteLauncher(root, 'remote-link', {
      transport: 'oauth', mcp_url: 'https://brain.example.test/mcp', client_id: 'fixture',
      scopes: ['read'], write_source: null, available_operations: ['search', 'get_page', 'query'],
    }, ['search', 'get_page', 'query']);
    for (const cmd of [...advice.preview_commands, ...advice.commands]) {
      expect(cmd).toContain('--install-profile remote');
      const result = gskills(cmd.split(' ').slice(1).map((a) => (a === '<launcher>' ? launcher : a)), env);
      expect(result.status, result.out).toBe(0);
    }
    const found = lookup();
    expect(found.status, found.out).toBe(0);
  });

  test('standalone, standalone->link, and fresh linked preserve defaults, sets --skills/--help/unknown-flag, and execute printed fixes', () => {
    const counts = computeCatalogCounts();
    const rootStandalone = testDir('avail-standalone');
    const standaloneEnv = makeStandaloneEnv(rootStandalone, FAKE_CODEX);

    const rStandalone = install(REPO, ['--harness', 'codex', '--standalone', '--yes', '--no-schedule'], standaloneEnv);
    expect(rStandalone.status, rStandalone.out).toBe(0);

    const setsHelp = gskills(['sets', '--help'], standaloneEnv);
    expect(setsHelp.status, setsHelp.out).toBe(0);
    expect(setsHelp.stdout).toContain('--skills');

    const setsBogus = gskills(['sets', '--bogus', '--json'], standaloneEnv);
    expect(setsBogus.status).toBe(2);
    expect(jsonError(setsBogus).code).toBe('GSKILLS_USAGE');
    expect(jsonError(setsBogus).side_effects).toBe('none');

    const setsPlain = gskills(['sets', '--json'], standaloneEnv);
    expect(setsPlain.status, setsPlain.out).toBe(0);
    const plainJson = JSON.parse(setsPlain.stdout);
    expect(plainJson.profile).toBe('standalone');
    expect(plainJson.catalog_skills).toBe(counts.total);
    expect(plainJson.installed_skills).toBe(counts.standaloneFresh);
    expect(plainJson.sets.every((s) => typeof s.skills === 'number' && !('skill_names' in s))).toBe(true);

    const setsWithSkills = gskills(['sets', '--json', '--skills'], standaloneEnv);
    expect(setsWithSkills.status, setsWithSkills.out).toBe(0);
    const skillsJson = JSON.parse(setsWithSkills.stdout);
    const hwSet = skillsJson.sets.find((s) => s.name === 'hardware');
    const defSet = skillsJson.sets.find((s) => s.name === 'default');
    expect(typeof hwSet.skills).toBe('number');
    expect(hwSet.skill_names).toContain('kicad-atopile-pcb');
    expect(defSet.skill_names).toContain('brain-pdf');

    const setsText = gskills(['sets', '--skills'], standaloneEnv);
    expect(setsText.status, setsText.out).toBe(0);
    expect(setsText.stdout).toContain('kicad-atopile-pcb');

    const kicadSlug = gskills(['skills', 'resolve', 'kicad-atopile-pcb', '--json'], standaloneEnv);
    expect(kicadSlug.status).toBe(1);
    const kicadErr = jsonError(kicadSlug);
    expect(kicadErr.code).toBe('GSKILLS_COMPOSE_NOT_FOUND');
    expect(kicadErr.side_effects).toBe('none');
    expect(kicadErr.context.availability.status).toBe('set_not_selected');
    expect(kicadErr.context.availability.set).toBe('hardware');
    expect(kicadErr.context.availability.harness).toBe('codex');
    expect(kicadErr.context.availability.profile).toBe('standalone');
    expect(kicadErr.context.availability.commands).toEqual(['gskills add hardware --yes']);
    expect(kicadErr.context.availability.preview_commands).toEqual(['gskills add hardware --dry-run']);

    const kicadExplain = gskills(['skills', 'resolve', '--text', 'design a PCB in KiCad', '--explain-target', 'kicad-atopile-pcb', '--json'], standaloneEnv);
    expect(kicadExplain.status, kicadExplain.out).toBe(0);
    const kicadExplainJson = JSON.parse(kicadExplain.stdout);
    expect(kicadExplainJson.explain.indexed).toBe(false);
    expect(kicadExplainJson.explain.availability.status).toBe('set_not_selected');
    expect(kicadExplainJson.explain.availability.commands).toEqual(['gskills add hardware --yes']);

    const brainSlug = gskills(['skills', 'resolve', 'brain-pdf', '--json'], standaloneEnv);
    expect(brainSlug.status).toBe(1);
    const brainErr = jsonError(brainSlug);
    expect(brainErr.code).toBe('GSKILLS_COMPOSE_NOT_FOUND');
    expect(brainErr.context.availability.status).toBe('requires_brain');
    expect(brainErr.context.availability.reasons).toEqual(['brain_required']);
    expect(brainErr.context.availability.commands).toEqual(['gskills link-brain --yes']);

    const brainExplain = gskills(['skills', 'resolve', '--text', 'turn notes into a brain pdf', '--explain-target', 'brain-pdf', '--json'], standaloneEnv);
    expect(brainExplain.status, brainExplain.out).toBe(0);
    expect(JSON.parse(brainExplain.stdout).explain.availability.status).toBe('requires_brain');

    const linkedGbrainBin = makeLocalGbrainBin(rootStandalone);
    const homeBunBin = path.join(standaloneEnv.HOME, '.bun', 'bin');
    const linkEnv = { ...standaloneEnv, PATH: isolatedPath([homeBunBin, linkedGbrainBin]) };
    fs.mkdirSync(path.join(linkEnv.GBRAIN_HOME, '.gbrain'), { recursive: true });
    writeJson(path.join(linkEnv.GBRAIN_HOME, '.gbrain', 'config.json'), { engine: 'pglite', embedding_disabled: true });

    const linkPreview = runPrintedGskillsCommand(brainErr.context.availability.preview_commands[0], linkEnv);
    expect(linkPreview.status, linkPreview.out).toBe(0);
    const linkRun = runPrintedGskillsCommand(brainErr.context.availability.commands[0], linkEnv);
    expect(linkRun.status, linkRun.out).toBe(0);

    const afterLinkSets = JSON.parse(gskills(['sets', '--json'], linkEnv).stdout);
    expect(afterLinkSets.profile).toBe('gbrain');
    expect(afterLinkSets.installed_skills).toBe(counts.afterLink);
    expect(gskills(['skills', 'resolve', 'brain-pdf', '--json'], linkEnv).status).toBe(0);
    expect(gskills(['skills', 'resolve', 'render-pdf', '--json'], linkEnv).status).toBe(0);

    const hwPreview = runPrintedGskillsCommand(kicadErr.context.availability.preview_commands[0], linkEnv);
    expect(hwPreview.status, hwPreview.out).toBe(0);
    const hwRun = runPrintedGskillsCommand(kicadErr.context.availability.commands[0], linkEnv);
    expect(hwRun.status, hwRun.out).toBe(0);
    const kicadAfter = gskills(['skills', 'resolve', 'kicad-atopile-pcb', '--json'], linkEnv);
    expect(kicadAfter.status, kicadAfter.out).toBe(0);
    const kicadAfterJson = JSON.parse(kicadAfter.stdout);
    expect(['runnable', 'optional_omitted']).toContain(kicadAfterJson.status);
    expect(kicadAfterJson.missing.every((m) => m.effective_mode !== 'required')).toBe(true);

    const rootLinked = testDir('avail-linked');
    const linkedBin = makeLocalGbrainBin(rootLinked);
    const linkedHomeBun = path.join(rootLinked, 'home', '.bun', 'bin');
    const freshLinkedEnv = makeLinkedEnv(rootLinked, { PATH: isolatedPath([linkedHomeBun, linkedBin]) });

    const rLinked = install(REPO, ['--harness', 'codex', '--yes', '--no-schedule'], freshLinkedEnv);
    expect(rLinked.status, rLinked.out).toBe(0);
    const linkedSetsJson = JSON.parse(gskills(['sets', '--json'], freshLinkedEnv).stdout);
    expect(linkedSetsJson.profile).toBe('gbrain');
    expect(linkedSetsJson.installed_skills).toBe(counts.linkedFresh);
    expect(gskills(['skills', 'resolve', 'brain-pdf', '--json'], freshLinkedEnv).status).toBe(0);

    const qrMissing = gskills(['skills', 'resolve', 'qr-code', '--json'], freshLinkedEnv);
    expect(qrMissing.status).toBe(1);
    const qrErr = jsonError(qrMissing);
    expect(qrErr.context.availability.status).toBe('set_not_selected');
    expect(qrErr.context.availability.set).toBe('documents');
    expect(qrErr.context.availability.commands).toEqual(['gskills add documents --yes']);

    const addDocs = runPrintedGskillsCommand(qrErr.context.availability.commands[0], freshLinkedEnv);
    expect(addDocs.status, addDocs.out).toBe(0);
    expect(gskills(['skills', 'resolve', 'qr-code', '--json'], freshLinkedEnv).status).toBe(0);
  });

  test('Grok Bot-only recommends --with-brain (never link-brain), distinguishes host-only, and executes cleanly', () => {
    const root = testDir('avail-grok-bot');
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const homeBunBin = path.join(root, 'home', '.bun', 'bin');
    const env = makeEnv(root, { PATH: isolatedPath([homeBunBin]) });

    const rGb = install(REPO, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--set', 'default', '--no-schedule'], env);
    expect(rGb.status, rGb.out).toBe(0);

    const gbSets = gskills(['sets', '--skills'], env);
    expect(gbSets.status, gbSets.out).toBe(0);
    expect(gbSets.stdout).toContain('--with-brain');
    expect(gbSets.stdout).not.toContain('gskills link-brain');

    const bpMissing = gskills(['skills', 'resolve', 'brain-pdf', '--json'], env);
    expect(bpMissing.status).toBe(1);
    const bpErr = jsonError(bpMissing);
    expect(bpErr.context.availability.status).toBe('requires_brain');
    expect(bpErr.context.availability.reasons).toEqual(['grok_bot_with_brain_required']);
    expect(bpErr.fix).toContain('install.mjs --harness grok-bot --with-brain');
    expect(bpErr.fix).toContain('--gbrain-bin');
    expect(bpErr.fix).toContain('--brain-bridge');
    expect(bpErr.fix).not.toContain('link-brain');

    const bpExplain = gskills(['skills', 'resolve', '--text', 'make a brain pdf', '--explain-target', 'brain-pdf', '--json'], env);
    expect(bpExplain.status, bpExplain.out).toBe(0);
    const bpExplainJson = JSON.parse(bpExplain.stdout);
    expect(bpExplainJson.explain.availability.reasons).toEqual(['grok_bot_with_brain_required']);
    expect(bpExplainJson.explain.availability.fix).not.toContain('link-brain');

    const hostOnlyMissing = gskills(['skills', 'resolve', 'brain-export', '--json'], env);
    expect(hostOnlyMissing.status).toBe(1);
    const hostOnlyErr = jsonError(hostOnlyMissing);
    expect(hostOnlyErr.context.availability.reasons).toEqual(['grok_bot_host_only_unsupported']);
    expect(hostOnlyErr.fix).not.toContain('link-brain');

    const launcher = makeRemoteLauncher(
      root,
      'gb-remote',
      { transport: 'oauth', scopes: ['read', 'write'], write_source: 'fixture', available_operations: ['search', 'get_page', 'query', 'put_page'] },
      ['search', 'get_page', 'query', 'put_page'],
    );
    const gbCompound = gskills(['skills', 'resolve', 'meeting-gold-standard', '--json'], env);
    expect(gbCompound.status).toBe(1);
    const gbCompErr = jsonError(gbCompound);
    expect(gbCompErr.context.availability.status).toBe('compound');
    expect(gbCompErr.context.availability.reasons).toEqual(['grok_bot_with_brain_required', 'set_not_selected']);
    expect(gbCompErr.fix).toContain('install.mjs --harness grok-bot --set meetings --with-brain');
    expect(gbCompErr.fix).not.toContain('link-brain');

    for (const [error, target] of [[bpErr, 'brain-pdf'], [gbCompErr, 'meeting-gold-standard']]) {
      const [installer, ...args] = error.context.availability.commands[0].split(' ');
      expect(installer).toBe('install.mjs');
      expect(args).toContain('<launcher>');
      const result = install(REPO, [...args.map((a) => (a === '<launcher>' ? launcher : a)), '--yes', '--no-schedule'], env);
      expect(result.status, result.out).toBe(0);
      const resolved = gskills(['skills', 'resolve', target, '--json'], env);
      expect(resolved.status, resolved.out).toBe(0);
    }

    const bpAfter = gskills(['skills', 'resolve', 'brain-pdf', '--json'], env);
    expect(bpAfter.status, bpAfter.out).toBe(0);
    expect(JSON.parse(bpAfter.stdout).status).toBe('runnable');

    const bpExplainAfter = gskills(['skills', 'resolve', '--text', 'brain pdf', '--explain-target', 'brain-pdf', '--top-gate', '0', '--json'], env);
    expect(bpExplainAfter.status, bpExplainAfter.out).toBe(0);
    const afterJson = JSON.parse(bpExplainAfter.stdout);
    expect(afterJson.explain.indexed).toBe(true);
    expect(afterJson.explain.availability.status).toBe('available');

    const hwMissing = gskills(['skills', 'resolve', 'kicad-atopile-pcb', '--json'], env);
    expect(hwMissing.status).toBe(1);
    const hwErr = jsonError(hwMissing);
    expect(hwErr.context.availability.status).toBe('set_not_selected');
    expect(hwErr.context.availability.commands).toEqual(['gskills add hardware --yes']);
    const hwAdd = runPrintedGskillsCommand(hwErr.context.availability.commands[0], env);
    expect(hwAdd.status, hwAdd.out).toBe(0);
    expect(gskills(['skills', 'resolve', 'kicad-atopile-pcb', '--json'], env).status).toBe(0);
  });

  test('remote profile skips (host-only, missing ops, and R10 remote_metadata_missing) explain accurately and opt-in executes', () => {
    const root = testDir('avail-remote');
    const env = makeStandaloneEnv(root, FAKE_CODEX);
    const launcher = makeRemoteLauncher(
      root,
      'remote-reader',
      {
        transport: 'oauth',
        mcp_url: 'https://brain.example.test/mcp',
        client_id: 'reader-client-1',
        scopes: ['read'],
        write_source: null,
        direct_write: { prefixes: null },
        available_operations: ['search', 'get_page', 'query'],
      },
      ['search', 'get_page', 'query'],
    );

    const rRem = install(REPO, ['--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', launcher, '--yes', '--no-schedule'], env);
    expect(rRem.status, rRem.out).toBe(0);

    const hostSkip = gskills(['skills', 'resolve', 'brain-export', '--json'], env);
    expect(hostSkip.status).toBe(1);
    const hostErr = jsonError(hostSkip);
    expect(hostErr.context.availability.status).toBe('remote_skipped');
    expect(hostErr.context.availability.reasons).toEqual(['remote_host_only']);
    expect(hostErr.context.availability.commands).toEqual(['gskills add brain-export --yes']);

    const optIn = runPrintedGskillsCommand(hostErr.context.availability.commands[0], env);
    expect(optIn.status, optIn.out).toBe(0);
    expect(gskills(['skills', 'resolve', 'brain-export', '--json'], env).status).toBe(0);

    const opsSkip = gskills(['skills', 'resolve', 'article-enrichment', '--json'], env);
    expect(opsSkip.status).toBe(1);
    const opsErr = jsonError(opsSkip);
    expect(opsErr.context.availability.status).toBe('remote_skipped');
    expect(opsErr.context.availability.reasons).toEqual(['remote_missing_ops']);
    expect(opsErr.context.availability.missing_ops).toContain('put_page');

    // R10 availability.mjs:262 regression: remote_metadata_missing must NEVER double-prefix to remote_remote_metadata_missing.
    const metaMissing = inspectSkillAvailability('synthetic-brain-skill', {
      state: { install_profile: 'remote', harnesses: { codex: { status: 'installed' } }, sets: ['default'] },
      sets: { default: { description: 'Default', skills: ['synthetic-brain-skill'] } },
      brainModes: { 'synthetic-brain-skill': { brain_mode: 'required' } },
      harness: 'codex',
      presentInView: false,
    });
    expect(metaMissing.status).toBe('remote_skipped');
    expect(metaMissing.reasons).toEqual(['remote_metadata_missing']);
    expect(metaMissing.reasons.join(',')).not.toContain('remote_remote_');
  });

  test('disabled, host-shadowed, compound, --dir local view, and unknown typo remedies work end-to-end', () => {
    const root = testDir('avail-states');
    const env = makeStandaloneEnv(root, FAKE_CODEX);
    const paths = gskillsPaths(env);

    const personalQr = path.join(paths.codex, 'skills', 'qr-code');
    fs.mkdirSync(personalQr, { recursive: true });
    fs.writeFileSync(path.join(personalQr, 'SKILL.md'), '---\nname: qr-code\ndescription: Custom local QR helper.\n---\n# Custom QR\n');

    const rInst = install(REPO, ['--harness', 'codex', '--standalone', '--set', 'default', '--set', 'documents', '--yes', '--no-schedule'], env);
    expect(rInst.status, rInst.out).toBe(0);

    const shadowed = gskills(['skills', 'resolve', 'qr-code', '--json'], env);
    expect(shadowed.status).toBe(1);
    const shadowErr = jsonError(shadowed);
    expect(shadowErr.context.availability.status).toBe('host_shadowed');
    expect(shadowErr.context.availability.reasons).toEqual(['host_shadowed']);
    expect(shadowErr.fix).toContain('gskills add documents --yes');
    fs.renameSync(personalQr, path.join(root, 'saved-qr'));
    const shadowRestore = runPrintedGskillsCommand(shadowErr.context.availability.commands[0], env);
    expect(shadowRestore.status, shadowRestore.out).toBe(0);
    expect(gskills(['skills', 'resolve', 'qr-code', '--json'], env).status).toBe(0);

    expect(gskills(['skills', 'off', 'qr-code'], env).status).toBe(0);
    const disabled = gskills(['skills', 'resolve', 'qr-code', '--json'], env);
    expect(disabled.status).toBe(1);
    const disErr = jsonError(disabled);
    expect(disErr.context.availability.status).toBe('disabled');
    expect(disErr.context.availability.commands).toEqual(['gskills skills on qr-code']);
    const reEnable = runPrintedGskillsCommand(disErr.context.availability.commands[0], env);
    expect(reEnable.status, reEnable.out).toBe(0);
    expect(gskills(['skills', 'resolve', 'qr-code', '--json'], env).status).toBe(0);

    const localDir = path.join(root, 'local-only');
    fs.mkdirSync(path.join(localDir, 'sample-tool'), { recursive: true });
    fs.writeFileSync(path.join(localDir, 'sample-tool', 'SKILL.md'), '---\nname: sample-tool\ndescription: Synthetic local tool.\n---\n# Sample\n');
    const dirMiss = gskills(['skills', 'resolve', 'kicad-atopile-pcb', '--dir', localDir, '--json'], env);
    expect(dirMiss.status).toBe(1);
    const dirErr = jsonError(dirMiss);
    expect(dirErr.context.availability.status).toBe('not_in_dir');
    expect(dirErr.context.availability.view).toBe('dir');
    expect(dirErr.fix).not.toContain('gskills add');
    expect(dirErr.fix).not.toContain('gskills link-brain');

    const typo = gskills(['skills', 'resolve', 'kicad-atopile-pcbb', '--json'], env);
    expect(typo.status).toBe(1);
    const typoErr = jsonError(typo);
    expect(typoErr.context.availability.status).toBe('unknown');
    expect(typoErr.context.availability.commands).toEqual(['gskills sets --skills']);
    const setsOut = runPrintedGskillsCommand(typoErr.context.availability.commands[0], env);
    expect(setsOut.status, setsOut.out).toBe(0);
    expect(setsOut.stdout).toContain('kicad-atopile-pcb');

    const compound = gskills(['skills', 'resolve', 'meeting-gold-standard', '--json'], env);
    expect(compound.status).toBe(1);
    const compErr = jsonError(compound);
    expect(compErr.context.availability.status).toBe('compound');
    expect(compErr.context.availability.reasons).toEqual(['brain_required', 'set_not_selected']);
    expect(compErr.context.availability.commands).toEqual(['gskills link-brain --yes', 'gskills add meetings --yes']);

    const linkedBin = makeLocalGbrainBin(root);
    const homeBunBin = path.join(env.HOME, '.bun', 'bin');
    const compEnv = { ...env, PATH: isolatedPath([homeBunBin, linkedBin]) };
    fs.mkdirSync(path.join(compEnv.GBRAIN_HOME, '.gbrain'), { recursive: true });
    writeJson(path.join(compEnv.GBRAIN_HOME, '.gbrain', 'config.json'), { engine: 'pglite', embedding_disabled: true });
    for (const cmd of compErr.context.availability.commands) {
      const step = runPrintedGskillsCommand(cmd, compEnv);
      expect(step.status, step.out).toBe(0);
    }
    expect(gskills(['skills', 'resolve', 'meeting-gold-standard', '--json'], compEnv).status).toBe(0);
  });

  test('malformed metadata returns GSKILLS_METADATA_UNREADABLE with scrubbed stderr JSON, safe Fix #7 remedies, and zero writes', () => {
    const root = testDir('avail-malformed');
    const env = makeStandaloneEnv(root, FAKE_CODEX);
    expect(install(REPO, ['--harness', 'codex', '--standalone', '--yes', '--no-schedule'], env).status).toBe(0);
    const paths = gskillsPaths(env);

    const origState = fs.readFileSync(paths.state, 'utf8');
    fs.writeFileSync(paths.state, '{"canary_token":"secret-canary-4242"');
    const snap1 = snapshot(paths.gskills);
    for (const argv of [
      ['sets', '--json'],
      ['sets', '--skills', '--json'],
      ['skills', 'resolve', 'kicad-atopile-pcb', '--json'],
      ['skills', 'resolve', '--text', 'make a pdf', '--explain-target', 'render-pdf', '--json'],
    ]) {
      const r = gskills(argv, env);
      expect(r.status, argv.join(' ')).toBe(1);
      const e = jsonError(r);
      expect(e.code).toBe('GSKILLS_METADATA_UNREADABLE');
      expect(e.side_effects).toBe('none');
      expect(e.retries_safe).toBe(0);
      expect(e.trace).toBeUndefined();
      expect(e.fix).toContain('clean gskills checkout');
      expect(e.fix).not.toContain(path.join(paths.app, 'install.mjs'));
      expect(r.stderr).not.toContain('secret-canary-4242');
    }
    expect(snapshot(paths.gskills)).toEqual(snap1);
    fs.writeFileSync(paths.state, origState);

    const setsFile = path.join(paths.app, 'sets.json');
    const origSets = fs.readFileSync(setsFile, 'utf8');
    fs.writeFileSync(setsFile, JSON.stringify({ sets: { 'canary-raw-key-999': 'bad-value' } }));
    const snap2 = snapshot(paths.gskills);
    for (const argv of [['sets', '--json'], ['skills', 'resolve', 'kicad-atopile-pcb', '--json']]) {
      const r = gskills(argv, env);
      expect(r.status).toBe(1);
      const e = jsonError(r);
      expect(e.code).toBe('GSKILLS_METADATA_UNREADABLE');
      expect(e.side_effects).toBe('none');
      expect(e.retries_safe).toBe(0);
      expect(e.fix).not.toContain('gskills sync');
      expect(e.fix).not.toContain(path.join(paths.app, 'install.mjs'));
      expect(e.fix).toContain('clean gskills checkout');
      expect(r.stderr).not.toContain('canary-raw-key-999');
    }
    expect(snapshot(paths.gskills)).toEqual(snap2);
    fs.writeFileSync(setsFile, origSets);

    const modesFile = path.join(paths.app, 'brain-modes.json');
    const origModes = fs.readFileSync(modesFile, 'utf8');
    const targetModes = path.join(root, 'external-modes.json');
    fs.writeFileSync(targetModes, origModes);
    fs.rmSync(modesFile);
    fs.symlinkSync(targetModes, modesFile);
    const snap3 = snapshot(paths.gskills);
    const rSym = gskills(['sets', '--json'], env);
    expect(rSym.status).toBe(1);
    const eSym = jsonError(rSym);
    expect(eSym.code).toBe('GSKILLS_METADATA_UNREADABLE');
    expect(eSym.context.cause).toBe('symbolic link refused');
    expect(eSym.side_effects).toBe('none');
    expect(eSym.fix).not.toContain('gskills sync');
    expect(eSym.fix).not.toContain(path.join(paths.app, 'install.mjs'));
    expect(snapshot(paths.gskills)).toEqual(snap3);
  });

  test('Fix #7: custom GSKILLS_HOME remedies use homeCommand() and checkout install.mjs (never $GSKILLS_HOME/app/install.mjs)', () => {
    const root = testDir('avail-custom-home');
    const customHome = path.join(root, 'custom-gskills-home');
    const codexBin = shimBin(root, FAKE_CODEX);
    const env = makeEnv(root, {
      GSKILLS_HOME: customHome,
      PATH: isolatedPath([codexBin]),
    });
    const paths = gskillsPaths(env);
    const rInst = install(REPO, ['--standalone', '--harness', 'codex', '--yes', '--no-schedule'], env);
    expect(rInst.status, rInst.out).toBe(0);

    const runCustom = (args) => run(bun(), [path.join(paths.app, 'lib', 'install', 'cli.mjs'), ...args], env);

    const kicadMiss = runCustom(['skills', 'resolve', 'kicad-atopile-pcb', '--json']);
    expect(kicadMiss.status).toBe(1);
    const kicadErr = jsonError(kicadMiss);
    const addCmd = kicadErr.context.availability.commands[0];
    expect(addCmd).toBe(path.join(paths.bunBin, 'gskills') + ' add hardware --yes');
    expect(addCmd).not.toContain(path.join(customHome, 'app', 'install.mjs'));

    // Executing the exact printed homeCommand via /bin/sh succeeds against the custom home, also in a shell without GSKILLS_HOME.
    const execAdd = run('/bin/sh', ['-c', addCmd], { ...env, GSKILLS_HOME: '' });
    expect(execAdd.status, execAdd.out).toBe(0);
    expect(runCustom(['skills', 'resolve', 'kicad-atopile-pcb', '--json']).status).toBe(0);

    // Corrupting state.json under custom GSKILLS_HOME includes GSKILLS_HOME=... install.mjs, never $GSKILLS_HOME/app/install.mjs.
    fs.writeFileSync(paths.state, '{ bad');
    const metaBad = runCustom(['sets', '--json']);
    expect(metaBad.status).toBe(1);
    const metaErr = jsonError(metaBad);
    expect(metaErr.code).toBe('GSKILLS_METADATA_UNREADABLE');
    expect(metaErr.fix).toContain('GSKILLS_HOME=');
    expect(metaErr.fix).toContain('install.mjs');
    expect(metaErr.fix).not.toContain(path.join(customHome, 'app', 'install.mjs'));
  });

  test('PDF readiness mirrors GSKILLS_PDF_ENGINE (7 engines) separate from routing, and bad --catalog lists valid catalogs', () => {
    const root = testDir('avail-pdf-catalog');
    const env = makeStandaloneEnv(root, FAKE_CLAUDE);

    const rInst = install(REPO, ['--harness', 'claude-code', '--resolver-only', '--standalone', '--yes', '--no-schedule'], env);
    expect(rInst.status, rInst.out).toBe(0);

    const badBuild = gskills(['skills', 'index', 'build', '--catalog', 'claude-code-plugins', '--json'], env);
    expect(badBuild.status).toBe(2);
    const badBuildErr = jsonError(badBuild);
    expect(badBuildErr.code).toBe('GSKILLS_USAGE');
    expect(badBuildErr.context.valid_catalogs).toEqual(['claude-code-user']);
    expect(badBuildErr.message).toContain('claude-code-user');
    expect(badBuildErr.fix).toContain('gskills skills index build --catalog claude-code-user');

    const goodBuild = runPrintedGskillsCommand(badBuildErr.fix.split('   ')[0], env);
    expect(goodBuild.status, goodBuild.out).toBe(0);

    const badSlugCat = gskills(['skills', 'resolve', 'qr-code', '--catalog', 'claude-code-plugins', '--json'], env);
    expect(badSlugCat.status).toBe(1);
    const badSlugErr = jsonError(badSlugCat);
    expect(badSlugErr.code).toBe('GSKILLS_COMPOSE_NOT_FOUND');
    expect(badSlugErr.context.valid_catalogs).toEqual(['claude-code-user']);
    expect(badSlugErr.message).toContain('claude-code-user');

    const badPromptCat = gskills(['skills', 'resolve', '--text', 'make a qr code', '--catalog', 'claude-code-plugins', '--json'], env);
    expect(badPromptCat.status).toBe(1);
    const badPromptErr = jsonError(badPromptCat);
    expect(badPromptErr.code).toBe('GSKILLS_RESOLVER_INSPECT_FAILED');
    expect(badPromptErr.context.valid_catalogs).toEqual(['claude-code-user']);
    expect(badPromptErr.message).toContain('claude-code-user');

    const emptyBin = makeIsolatedRuntimeBin(root, 'pdf-none-bin');
    const noPdfEnv = { ...env, PATH: emptyBin };
    delete noPdfEnv.GSKILLS_PDF_ENGINE;

    const pdfMissing = gskills(['skills', 'resolve', 'render-pdf', '--json'], noPdfEnv);
    expect(pdfMissing.status, pdfMissing.out).toBe(0);
    const pdfMissingJson = JSON.parse(pdfMissing.stdout);
    expect(pdfMissingJson.status).toBe('runnable');
    expect(pdfMissingJson.readiness.status).toBe('missing_prerequisites');
    expect(pdfMissingJson.readiness.ready).toBe(false);
    expect(pdfMissingJson.readiness.engine).toBe('typst');
    expect(pdfMissingJson.readiness.missing).toEqual(['pandoc', 'typst']);
    expect(pdfMissingJson.readiness.supported_engines).toEqual([...PDF_ENGINES]);

    const pdfPrompt = gskills(['skills', 'resolve', '--text', 'make a pdf from this markdown file', '--explain-target', 'render-pdf', '--json'], noPdfEnv);
    expect(pdfPrompt.status, pdfPrompt.out).toBe(0);
    const pdfPromptJson = JSON.parse(pdfPrompt.stdout);
    expect(pdfPromptJson.suggestions.some((s) => s.id === 'render-pdf')).toBe(true);
    expect(pdfPromptJson.explain.readiness.missing).toEqual(['pandoc', 'typst']);
    expect(pdfPromptJson.readiness.some((r) => r.skill === 'render-pdf' && !r.ready)).toBe(true);

    const weasyBin = makeIsolatedRuntimeBin(root, 'pdf-weasy-bin', {
      pandoc: 'echo "pandoc 3.8.3"',
      weasyprint: 'echo "weasyprint 62"',
    });
    const weasyEnv = { ...env, PATH: weasyBin, GSKILLS_PDF_ENGINE: 'weasyprint' };
    const pdfWeasy = gskills(['skills', 'resolve', 'render-pdf', '--json'], weasyEnv);
    expect(pdfWeasy.status, pdfWeasy.out).toBe(0);
    const pdfWeasyJson = JSON.parse(pdfWeasy.stdout);
    expect(pdfWeasyJson.readiness.status).toBe('ready');
    expect(pdfWeasyJson.readiness.ready).toBe(true);
    expect(pdfWeasyJson.readiness.engine).toBe('weasyprint');
    expect(pdfWeasyJson.readiness.engine_source).toBe('GSKILLS_PDF_ENGINE');

    const badPdfEnv = { ...env, PATH: weasyBin, GSKILLS_PDF_ENGINE: 'unknown-pdf-tool' };
    const pdfBad = gskills(['skills', 'resolve', 'render-pdf', '--json'], badPdfEnv);
    expect(pdfBad.status, pdfBad.out).toBe(0);
    const pdfBadJson = JSON.parse(pdfBad.stdout);
    expect(pdfBadJson.status).toBe('runnable');
    expect(pdfBadJson.readiness.status).toBe('misconfigured');
    expect(pdfBadJson.readiness.ready).toBe(false);
    expect(pdfBadJson.readiness.supported_engines).toHaveLength(7);
  });

  test('standalone OpenClaw explains host-only opt-in for brain-export and both offered steps work end-to-end', () => {
    const root = testDir('workspace-host-only');
    const env = makeStandaloneEnv(root, { openclaw: 'if [ "$1" = "--version" ]; then echo "openclaw 2026.5.1"; else echo "{}"; fi' });
    env.OPENCLAW_STATE_DIR = path.join(root, 'state');
    const ws = path.join(root, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    const initial = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', ws, '--standalone', '--yes', '--no-schedule'], env);
    expect(initial.status, initial.out).toBe(0);

    const missing = gskills(['skills', 'resolve', 'brain-export', '--json'], env);
    expect(missing.status).toBe(1);
    const err = jsonError(missing);
    const advice = err.context.availability;
    expect(advice.status).toBe('compound');
    expect(advice.reasons).toEqual(['brain_required', 'remote_host_only']);
    expect(advice.commands).toEqual([
      'gskills link-brain --install-profile remote --gbrain-bin <launcher> --yes',
      'gskills add brain-export --yes',
    ]);
    expect(advice.preview_commands).toEqual([
      'gskills link-brain --install-profile remote --gbrain-bin <launcher> --dry-run',
      'gskills add brain-export --dry-run',
    ]);
    expect(err.fix).toContain('host-only');

    const launcher = makeRemoteLauncher(root, 'remote-oc-host-only', {
      transport: 'oauth', mcp_url: 'https://brain.example.test/mcp', client_id: 'fixture',
      scopes: ['read'], write_source: null, available_operations: ['search', 'get_page', 'query'],
    }, ['search', 'get_page', 'query']);

    const previewLink = gskills(advice.preview_commands[0].split(' ').slice(1).map((a) => (a === '<launcher>' ? launcher : a)), env);
    expect(previewLink.status, previewLink.out).toBe(0);

    const linkRes = gskills(advice.commands[0].split(' ').slice(1).map((a) => (a === '<launcher>' ? launcher : a)), env);
    expect(linkRes.status, linkRes.out).toBe(0);
    expect(gskills(['skills', 'resolve', 'brain-export', '--json'], env).status).toBe(1);

    const previewOptIn = runPrintedGskillsCommand(advice.preview_commands[1], env);
    expect(previewOptIn.status, previewOptIn.out).toBe(0);
    const optInRes = runPrintedGskillsCommand(advice.commands[1], env);
    expect(optInRes.status, optInRes.out).toBe(0);
    expect(gskills(['skills', 'resolve', 'brain-export', '--json'], env).status).toBe(0);
    expect(gskills(['skills', 'resolve', 'brain-storage', '--json'], env).status).toBe(1);
  });

  test('mixed Grok Bot remedies preserve harnesses and profile across standalone, local GBrain, bridge, missing ops, and host-only', () => {
    const rootLocal = testDir('mixed-gb-local');
    const localBin = makeLocalGbrainBin(rootLocal);
    const localHomeBun = path.join(rootLocal, 'home', '.bun', 'bin');
    const envLocal = makeLinkedEnv(rootLocal, { PATH: isolatedPath([localHomeBun, localBin]) });
    const pathsLocal = gskillsPaths(envLocal);
    const wfLocal = path.join(rootLocal, 'workflows');
    fs.mkdirSync(wfLocal, { recursive: true });

    const rLocal = install(REPO, ['--harness', 'codex,grok-bot', '--grok-bot-dir', wfLocal, '--yes', '--no-schedule'], envLocal);
    expect(rLocal.status, rLocal.out).toBe(0);
    const beforeLocalState = readJson(pathsLocal.state);
    expect(beforeLocalState.install_profile).toBe('gbrain');
    expect(beforeLocalState.harnesses.codex).toBeDefined();

    const bpLocal = gskills(['skills', 'resolve', 'brain-pdf', '--harness', 'grok-bot', '--json'], envLocal);
    expect(bpLocal.status).toBe(1);
    const bpLocalErr = jsonError(bpLocal);
    expect(bpLocalErr.context.availability.commands).toEqual(['install.mjs --with-brain --brain-bridge <path>']);
    expect(bpLocalErr.fix).not.toContain('--gbrain-bin');
    expect(bpLocalErr.fix).not.toContain('--harness grok-bot');

    const bridgePath = makeExecutable(path.join(rootLocal, 'bridge.mjs'), [
      '#!/usr/bin/env node',
      'if (process.argv[2] === "whoami") {',
      '  console.log(JSON.stringify({ transport: "mcp-bridge", scopes: ["read"], write_source: null, available_operations: ["search", "get_page", "query"] }));',
      '  process.exit(0);',
      '}',
      'process.exit(1);',
    ].join('\n'));
    const bpArgv = bpLocalErr.context.availability.commands[0].split(' ').slice(1).map((a) => (a === '<path>' ? bridgePath : a));
    const rBridge = install(REPO, [...bpArgv, '--yes', '--no-schedule'], envLocal);
    expect(rBridge.status, rBridge.out).toBe(0);
    expect(gskills(['skills', 'resolve', 'brain-pdf', '--harness', 'grok-bot', '--json'], envLocal).status).toBe(0);
    const afterBridgeState = readJson(pathsLocal.state);
    expect(afterBridgeState.install_profile).toBe('gbrain');
    expect(afterBridgeState.harnesses.codex).toBeDefined();
    expect(afterBridgeState.gbrain_pins).toEqual(beforeLocalState.gbrain_pins);

    const cliLocal = gskills(['skills', 'resolve', 'catch-up', '--harness', 'grok-bot', '--json'], envLocal);
    expect(cliLocal.status).toBe(1);
    const cliLocalErr = jsonError(cliLocal);
    expect(cliLocalErr.context.availability.reasons).toEqual(['grok_bot_requires_gbrain_cli']);
    expect(cliLocalErr.context.availability.commands).toEqual([]);
    expect(cliLocalErr.fix).toContain('GSKILLS_HOME=<other-home>');
    expect(cliLocalErr.fix).toContain('codex');

    const opsLocal = gskills(['skills', 'resolve', 'article-enrichment', '--harness', 'grok-bot', '--json'], envLocal);
    expect(opsLocal.status).toBe(1);
    const opsLocalErr = jsonError(opsLocal);
    expect(opsLocalErr.context.availability.reasons).toEqual(['remote_missing_ops']);
    expect(opsLocalErr.fix).toContain('install.mjs --with-brain');
    expect(opsLocalErr.fix).not.toContain('--harness grok-bot');

    const hostLocal = gskills(['skills', 'resolve', 'brain-export', '--harness', 'grok-bot', '--json'], envLocal);
    expect(hostLocal.status).toBe(1);
    const hostLocalErr = jsonError(hostLocal);
    expect(hostLocalErr.fix).not.toContain('install.mjs --harness codex');
    expect(hostLocalErr.fix).toContain('codex');

    const rootStd = testDir('mixed-gb-standalone-bridge');
    const envStd = makeStandaloneEnv(rootStd, FAKE_CODEX);
    const pathsStd = gskillsPaths(envStd);
    const wfStd = path.join(rootStd, 'workflows');
    fs.mkdirSync(wfStd, { recursive: true });
    const rStd = install(REPO, ['--standalone', '--harness', 'codex,grok-bot', '--grok-bot-dir', wfStd, '--with-brain', '--brain-bridge', bridgePath, '--yes', '--no-schedule'], envStd);
    expect(rStd.status, rStd.out).toBe(0);

    const cliStd = gskills(['skills', 'resolve', 'catch-up', '--harness', 'grok-bot', '--json'], envStd);
    expect(cliStd.status).toBe(1);
    const cliStdErr = jsonError(cliStd);
    expect(cliStdErr.context.availability.reasons).toEqual(['grok_bot_requires_gbrain_cli']);
    expect(cliStdErr.context.availability.commands).toEqual(['install.mjs --standalone --with-brain --gbrain-bin <launcher>']);

    const launcherStd = makeRemoteLauncher(rootStd, 'gb-std-cli', {
      transport: 'oauth', scopes: ['read'], write_source: null,
      available_operations: ['find_pages', 'get_page', 'list_pages', 'open_loops', 'search', 'query'],
    }, ['find_pages', 'get_page', 'list_pages', 'open_loops', 'search', 'query']);
    const cliStdArgv = cliStdErr.context.availability.commands[0].split(' ').slice(1).map((a) => (a === '<launcher>' ? launcherStd : a));
    const rStdUpgrade = install(REPO, [...cliStdArgv, '--yes', '--no-schedule'], envStd);
    expect(rStdUpgrade.status, rStdUpgrade.out).toBe(0);
    expect(gskills(['skills', 'resolve', 'catch-up', '--harness', 'grok-bot', '--json'], envStd).status).toBe(0);
    const afterStdState = readJson(pathsStd.state);
    expect(afterStdState.install_profile).toBe('standalone');
    expect(afterStdState.harnesses.codex).toBeDefined();

    const opsStd = gskills(['skills', 'resolve', 'article-enrichment', '--harness', 'grok-bot', '--json'], envStd);
    expect(opsStd.status).toBe(1);
    expect(jsonError(opsStd).fix).toContain('install.mjs --standalone --with-brain');
    expect(jsonError(opsStd).fix).not.toContain('--harness grok-bot');

    const rootOnly = testDir('gb-only-host-only');
    const wfOnly = path.join(rootOnly, 'workflows');
    fs.mkdirSync(wfOnly, { recursive: true });
    const envOnly = makeEnv(rootOnly, { PATH: isolatedPath([path.join(rootOnly, 'home', '.bun', 'bin')]) });
    expect(install(REPO, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wfOnly, '--no-schedule'], envOnly).status).toBe(0);
    const onlyHostErr = jsonError(gskills(['skills', 'resolve', 'brain-export', '--json'], envOnly));
    expect(onlyHostErr.fix).toContain('GSKILLS_HOME=<other-home> install.mjs --harness codex');
    expect(onlyHostErr.fix).toContain('--harness grok-bot,codex');
  });

  test('explicit --catalog without --harness resolves local-only Gemini catalog on a linked GBrain install', () => {
    const root = testDir('linked-local-gemini-cat');
    const binDir = makeLocalGbrainBin(root, { ...FAKE_CODEX, gemini: 'echo "0.68.0"' }, 'fake-gbrain-gemini');
    const homeBunBin = path.join(root, 'home', '.bun', 'bin');
    const env = makeLinkedEnv(root, { PATH: isolatedPath([homeBunBin, binDir]) });
    const paths = gskillsPaths(env);

    const rInst = install(REPO, ['--harness', 'codex,gemini', '--yes', '--no-schedule'], env);
    expect(rInst.status, rInst.out).toBe(0);

    const slugRes = gskills(['skills', 'resolve', 'brain-pdf', '--catalog', 'gemini-user', '--json'], env);
    expect(slugRes.status, slugRes.out).toBe(0);
    const promptRes = gskills(['skills', 'resolve', '--text', 'make a brain pdf', '--catalog', 'gemini-user', '--json'], env);
    expect(promptRes.status, promptRes.out).toBe(0);

    const receiptPath = path.join(paths.gskills, 'skill-index', 'gemini-user', 'receipt.json');
    expect(fs.existsSync(receiptPath)).toBe(true);
    for (const query of [['brain-pdf'], ['--text', 'make a brain pdf', '--explain-target', 'brain-pdf']]) {
      fs.unlinkSync(receiptPath);
      const args = ['skills', 'resolve', ...query, '--catalog', 'gemini-user', '--json'];
      const bad = gskills(args, env);
      expect(bad.status).toBe(1);
      const fix = jsonError(bad).fix;
      expect(fix).toBe('gskills skills index build --catalog gemini-user');
      expect(runPrintedGskillsCommand(fix, env).status).toBe(0);
      expect(gskills(args, env).status).toBe(0);
    }
  });

  test('missing Grok Bot workflows directory fails closed instead of showing Codex skills as available', () => {
    const root = testDir('mixed-gb-missing-wf');
    const env = makeStandaloneEnv(root, FAKE_CODEX);
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });

    const rInst = install(REPO, ['--standalone', '--harness', 'codex,grok-bot', '--grok-bot-dir', wf, '--yes', '--no-schedule'], env);
    expect(rInst.status, rInst.out).toBe(0);
    expect(gskills(['skills', 'resolve', 'qr-code', '--harness', 'grok-bot', '--json'], env).status).toBe(0);

    fs.renameSync(wf, path.join(root, 'workflows-moved'));

    for (const args of [
      ['skills', 'resolve', 'qr-code', '--harness', 'grok-bot', '--json'],
      ['skills', 'resolve', '--text', 'make a qr code', '--harness', 'grok-bot', '--json'],
    ]) {
      const res = gskills(args, env);
      expect(res.status).toBe(1);
      const err = jsonError(res);
      expect(err.code).toBe('GSKILLS_COMPOSE_NOT_FOUND');
      expect(err.message).toContain(wf);
      expect(err.side_effects).toBe('none');
      expect(err.fix).not.toContain('--harness grok-bot');
    }
  });

  test('linked GBrain corrupt or missing catalog advice uses gbrain while local override harnesses keep gskills', () => {
    const root = testDir('linked-corrupt-rebuild-advice');
    const binDir = makeLocalGbrainBin(root, { ...FAKE_CODEX, gemini: 'echo "0.31.0"' }, 'fake-gbrain-corrupt');
    const homeBunBin = path.join(root, 'home', '.bun', 'bin');
    const env = makeLinkedEnv(root, { PATH: isolatedPath([homeBunBin, binDir]) });
    const paths = gskillsPaths(env);

    const rInst = install(REPO, ['--harness', 'codex,gemini', '--yes', '--no-schedule'], env);
    expect(rInst.status, rInst.out).toBe(0);

    const gbCfgPath = path.join(paths.gbrainDir, 'config.json');
    const gbCfg = readJson(gbCfgPath);
    if (gbCfg?.skills?.resolver?.session_token_budget !== undefined) {
      gbCfg.skills.resolver.session_token_budget = Number(gbCfg.skills.resolver.session_token_budget);
      writeJson(gbCfgPath, gbCfg);
    }
    const geminiCat = path.join(paths.gskills, 'skill-index', 'gemini-user');
    const codexCat = path.join(paths.gbrainDir, 'skill-index', 'codex-user');
    fs.mkdirSync(path.dirname(codexCat), { recursive: true });
    fs.cpSync(geminiCat, codexCat, { recursive: true });

    for (const [catName, catDir, wantCmd] of [
      ['codex-user', codexCat, 'gbrain skills index build --catalog codex-user'],
      ['gemini-user', geminiCat, 'gskills skills index build --catalog gemini-user'],
    ]) {
      const recPath = path.join(catDir, 'receipt.json');
      const rec = readJson(recPath);
      if (rec?.build) delete rec.build.rebuild_argv;
      writeJson(recPath, rec);
      fs.writeFileSync(path.join(catDir, 'index.bin'), Buffer.from('CORRUPT_INDEX_BYTES'));

      for (const args of [
        ['skills', 'resolve', 'qr-code', '--catalog', catName, '--json'],
        ['skills', 'resolve', '--text', 'make a qr code', '--catalog', catName, '--json'],
      ]) {
        const bad = gskills(args, env);
        expect(bad.status).toBe(1);
        const err = jsonError(bad);
        expect(err.side_effects).toBe('none');
        expect(err.fix).toContain(wantCmd);
        const wrongCmd = wantCmd.startsWith('gbrain') ? 'gskills skills index build' : 'gbrain skills index build';
        expect(err.fix).not.toContain(wrongCmd);
      }
    }

    fs.rmSync(codexCat, { recursive: true, force: true });
    for (const args of [
      ['skills', 'resolve', 'qr-code', '--catalog', 'codex-user', '--json'],
      ['skills', 'resolve', '--text', 'make a qr code', '--catalog', 'codex-user', '--json'],
    ]) {
      const miss = gskills(args, env);
      expect(miss.status).toBe(1);
      const missErr = jsonError(miss);
      expect(missErr.fix).toContain('gbrain skills index build --catalog codex-user');
      expect(missErr.fix).not.toContain('gskills skills index build');
    }
    const otherCat = path.join(paths.gbrainDir, 'skill-index', 'claude-code-plugins');
    fs.mkdirSync(path.dirname(otherCat), { recursive: true });
    fs.cpSync(geminiCat, otherCat, { recursive: true });
    const missHarness = gskills(['skills', 'resolve', '--text', 'make a qr code', '--harness', 'codex', '--json'], env);
    expect(missHarness.status).toBe(1);
    const missHarnessErr = jsonError(missHarness);
    expect(missHarnessErr.fix).toContain('gbrain skills index build --catalog codex-user');
    expect(missHarnessErr.fix).not.toContain('gskills skills index build');
  });

  test('failed grok-bot harness record before active codex does not break default skills tree or resolve, and loadInstallMetadata wraps non-ENOENT errors', () => {
    const root = testDir('failed-gb-and-enotdir');
    const env = makeStandaloneEnv(root, FAKE_CODEX);
    const paths = gskillsPaths(env);

    const rInst = install(REPO, ['--standalone', '--harness', 'codex', '--set', 'default,documents', '--yes', '--no-schedule'], env);
    expect(rInst.status, rInst.out).toBe(0);

    const st = readJson(paths.state);
    st.harnesses = {
      'grok-bot': { status: 'failed', workflows_dir: path.join(root, 'never-created-wf') },
      ...st.harnesses,
    };
    writeJson(paths.state, st);

    const treeRes = gskills(['skills', 'tree', 'qr-code', '--json'], env);
    expect(treeRes.status, treeRes.out).toBe(0);
    const resolveRes = gskills(['skills', 'resolve', 'qr-code', '--json'], env);
    expect(resolveRes.status, resolveRes.out).toBe(0);

    const explicitGb = gskills(['skills', 'resolve', 'qr-code', '--harness', 'grok-bot', '--json'], env);
    expect(explicitGb.status).toBe(1);
    expect(jsonError(explicitGb).code).toBe('GSKILLS_COMPOSE_NOT_FOUND');

    const badRoot = path.join(root, 'not-a-dir');
    fs.writeFileSync(badRoot, 'regular file');
    let caught = null;
    try {
      loadInstallMetadata({ state: path.join(badRoot, 'state.json') }, null, { requireState: false });
    } catch (e) { caught = e; }
    expect(caught?.code).toBe('GSKILLS_METADATA_UNREADABLE');
    expect(caught?.side).toBe('none');
  });

  test('R9 availability.mjs:153: grok-bot reserved_name skip does not leak into non-grok-bot harness availability remediation', () => {
    const root = testDir('gb-reserved-no-leak');
    const env = makeStandaloneEnv(root, FAKE_CODEX);
    const paths = gskillsPaths(env);

    const rInst = install(REPO, ['--standalone', '--harness', 'codex', '--set', 'default,documents', '--yes', '--no-schedule'], env);
    expect(rInst.status, rInst.out).toBe(0);

    const wfDir = path.join(root, 'grok-workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    const st = readJson(paths.state);
    st.harnesses['grok-bot'] = {
      status: 'installed',
      workflows_dir: wfDir,
      selected_sets: ['default', 'documents'],
      skipped: { 'qr-code': 'reserved_name' },
    };
    st.skipped = [{ name: 'qr-code', where: [path.join(root, 'codex-user-copy', 'qr-code')] }];
    if (st.skills?.['qr-code']) st.skills['qr-code'].left_out = ['codex'];
    writeJson(paths.state, st);
    fs.rmSync(path.join(paths.skills, 'qr-code'), { recursive: true, force: true });

    const codexRes = gskills(['skills', 'resolve', 'qr-code', '--harness', 'codex', '--json'], env);
    expect(codexRes.status).toBe(1);
    const codexAvail = jsonError(codexRes).context.availability;
    expect(codexAvail.status).toBe('host_shadowed');
    expect(codexAvail.message).not.toContain('Grok Bot');
    expect(codexAvail.commands.join(' ')).not.toContain('--grok-bot-reserved');
    expect(codexAvail.commands[0]).toContain('gskills add');

    const gbRes = gskills(['skills', 'resolve', 'qr-code', '--harness', 'grok-bot', '--json'], env);
    expect(gbRes.status).toBe(1);
    const gbAvail = jsonError(gbRes).context.availability;
    expect(gbAvail.status).toBe('host_shadowed');
    expect(gbAvail.message).toContain('Grok Bot');
    expect(gbAvail.commands[0]).toContain('--grok-bot-reserved');
  });

  test('Pass 1 regressions: linkedEnvironment FIFO/non-string safety, schema validation, readRegularFileBounded negative paths, and assertNoSymlinkSegments', () => {
    const root = testDir('p1-meta-hardening');
    const env = makeStandaloneEnv(root, FAKE_CODEX);
    expect(install(REPO, ['--standalone', '--harness', 'codex', '--yes', '--no-schedule'], env).status).toBe(0);
    const paths = gskillsPaths(env);
    const origState = fs.readFileSync(paths.state, 'utf8');

    // Non-string resolver_state_root must NOT crash uncaught in linkedEnvironment before try/catch (red-team#1).
    fs.writeFileSync(paths.state, JSON.stringify({ install_profile: 'gbrain', resolver_state_root: 123, harnesses: { codex: { status: 'installed' } } }));
    const badRootRes = gskills(['sets', '--json'], env);
    expect(badRootRes.status).toBe(1);
    const badRootErr = jsonError(badRootRes);
    expect(badRootErr.code).toBe('GSKILLS_METADATA_UNREADABLE');
    expect(badRootErr.side_effects).toBe('none');
    expect(badRootErr.context.cause).toContain('resolver_state_root');

    // Invalid install_profile and malformed harness subfield fail schema validation cleanly.
    fs.writeFileSync(paths.state, JSON.stringify({ install_profile: 'bogus', harnesses: { codex: { status: 'installed' } } }));
    expect(jsonError(gskills(['sets', '--json'], env)).code).toBe('GSKILLS_METADATA_UNREADABLE');
    fs.writeFileSync(paths.state, JSON.stringify({ install_profile: 'standalone', harnesses: { 'grok-bot': { selected_sets: 'not-an-array' } } }));
    expect(jsonError(gskills(['sets', '--json'], env)).code).toBe('GSKILLS_METADATA_UNREADABLE');

    // FIFO at state.json must return immediately without hanging (non-blocking O_NONBLOCK).
    fs.rmSync(paths.state, { force: true });
    const mk = spawnSync('mkfifo', [paths.state], { encoding: 'utf8' });
    if (mk.status === 0) {
      const fifoRes = gskills(['sets', '--json'], env);
      expect(fifoRes.status).toBe(1);
      const fifoErr = jsonError(fifoRes);
      expect(fifoErr.code).toBe('GSKILLS_METADATA_UNREADABLE');
      expect(fifoErr.context.cause).toBe('expected regular file');
      expect(readRegularFileBounded(paths.state).reason).toBe('fifo');
    }
    fs.rmSync(paths.state, { force: true });

    // Directory, oversized (>4 MiB), and permission_denied negative paths in readRegularFileBounded.
    fs.mkdirSync(paths.state);
    expect(readRegularFileBounded(paths.state).reason).toBe('directory');
    expect(jsonError(gskills(['sets', '--json'], env)).code).toBe('GSKILLS_METADATA_UNREADABLE');
    fs.rmSync(paths.state, { recursive: true, force: true });

    const bigFile = path.join(root, 'oversized.json');
    fs.writeFileSync(bigFile, Buffer.alloc((4 << 20) + 64, 0x20));
    expect(readRegularFileBounded(bigFile, { maxBytes: 4 << 20 }).reason).toBe('too_large');

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const noPerm = path.join(root, 'noperm.json');
      fs.writeFileSync(noPerm, '{}', { mode: 0o000 });
      try {
        expect(readRegularFileBounded(noPerm).reason).toBe('permission_denied');
      } finally {
        fs.chmodSync(noPerm, 0o600);
      }
    }

    fs.writeFileSync(paths.state, origState);

    // assertNoSymlinkSegments rejects path escapes and root/intermediate/leaf symlinks.
    const safeRoot = path.join(root, 'safe-root');
    const sub = path.join(safeRoot, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    const leaf = path.join(sub, 'file.json');
    fs.writeFileSync(leaf, '{}');
    expect(() => assertNoSymlinkSegments(safeRoot, leaf)).not.toThrow();
    expect(() => assertNoSymlinkSegments(safeRoot, path.join(root, 'outside.json'))).toThrow(/escapes/);
    const symLeaf = path.join(sub, 'sym.json');
    fs.symlinkSync(leaf, symLeaf);
    expect(() => assertNoSymlinkSegments(safeRoot, symLeaf)).toThrow(/symbolic link/);
    const symDir = path.join(safeRoot, 'symdir');
    fs.symlinkSync(sub, symDir);
    expect(() => assertNoSymlinkSegments(safeRoot, path.join(symDir, 'file.json'))).toThrow(/symbolic link/);
  });

  test('Pass 1 regressions: Grok Bot omitted selected_sets means all sets, host-only opt-in omits dead-end add, and closure reads workflows_dir', () => {
    const root = testDir('p1-gb-all-sets');
    const wf = path.join(root, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const homeBunBin = path.join(root, 'home', '.bun', 'bin');
    const env = makeEnv(root, { PATH: isolatedPath([homeBunBin]) });
    expect(install(REPO, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--no-schedule'], env).status).toBe(0);

    // Grok Bot installed without --set has omitted selected_sets => ALL sets (incl. hardware & drafting-reference) are selected.
    const setsOut = gskills(['sets', '--json'], env);
    expect(setsOut.status, setsOut.out).toBe(0);
    const setsJson = JSON.parse(setsOut.stdout);
    expect(setsJson.sets.find((s) => s.name === 'hardware').selected).toBe(true);
    expect(setsJson.sets.find((s) => s.name === 'drafting-reference').selected).toBe(true);
    const setsText = gskills(['sets'], env);
    expect(setsText.stdout).not.toContain('Add a set with:');

    // Mixed codex + grok-bot (selected_sets omitted, with_brain: false): resolving a brain skill on grok-bot must NOT add set_not_selected or --set!
    const setsDoc = readJson(path.join(REPO, 'sets.json')).sets;
    const modesDoc = readJson(path.join(REPO, 'brain-modes.json')).skills;
    const mixedAvail = inspectSkillAvailability('missed-message-recovery', {
      state: {
        install_profile: 'gbrain',
        sets: [],
        harnesses: {
          codex: { status: 'installed' },
          'grok-bot': { status: 'installed', workflows_dir: wf, with_brain: false },
        },
      },
      sets: setsDoc,
      brainModes: modesDoc,
      harness: 'grok-bot',
      presentInView: false,
    });
    expect(mixedAvail.reasons).toEqual(['grok_bot_with_brain_required']);
    expect(mixedAvail.commands.join(' ')).not.toContain('--set ');

    // Grok Bot-only host-only skill in unselected set must NOT push dead-end gskills add <set> --yes.
    const gbHostUnselected = inspectSkillAvailability('codex-gbrain-access', {
      state: {
        install_profile: 'standalone',
        harnesses: { 'grok-bot': { status: 'installed', workflows_dir: wf, selected_sets: ['default'], with_brain: false } },
      },
      sets: setsDoc,
      brainModes: modesDoc,
      harness: 'grok-bot',
      presentInView: false,
    });
    expect(gbHostUnselected.reasons).toContain('grok_bot_host_only_unsupported');
    expect(gbHostUnselected.commands).toEqual([]);

    // Remote write/fence/unknown + OpenClaw metadata-missing + not_indexed / not_installed unit coverage.
    for (const [slug, modeEntry, stateOverrides, expectedReason] of [
      [
        'syn-write',
        { brain_mode: 'required', remote_status: 'pass', brain_ops: ['write'], remote_mcp: { supported: true, required_ops: ['put_page'] } },
        { install_profile: 'remote', remote_capabilities: { capabilities_status: 'verified', available_operations: ['put_page'], scopes: ['read'], write_source: null } },
        'remote_write_not_granted',
      ],
      [
        'syn-fence',
        { brain_mode: 'required', remote_status: 'pass', brain_ops: ['write'], remote_mcp: { supported: true, required_ops: ['put_page'], requires_unconstrained_write: true } },
        { install_profile: 'remote', remote_capabilities: { capabilities_status: 'verified', available_operations: ['put_page'], scopes: ['read', 'write'], write_source: 'fixture', direct_write: { prefixes: ['notes/'] } } },
        'remote_write_prefix_fenced',
      ],
      [
        'syn-unk',
        { brain_mode: 'required', remote_status: 'pass', brain_ops: ['read'], remote_mcp: { supported: true, required_ops: ['search'] } },
        { install_profile: 'remote', remote_capabilities: null },
        'remote_capabilities_unknown',
      ],
      [
        'syn-oc-meta',
        { brain_mode: 'required' },
        { install_profile: 'standalone', harnesses: { openclaw: { status: 'installed' } } },
        'remote_metadata_missing',
      ],
    ]) {
      const av = inspectSkillAvailability(slug, {
        state: { harnesses: { codex: { status: 'installed' } }, sets: ['default'], ...stateOverrides },
        sets: { default: { description: 'Default', skills: [slug] } },
        brainModes: { [slug]: modeEntry },
        presentInView: false,
      });
      expect(av.reasons, slug).toContain(expectedReason);
    }

    // checkInstalledComposeClosure on Grok Bot-only reads workflows_dir and distinguishes host-only vs CLI-only children.
    const fakeWf = path.join(root, 'closure-wf');
    fs.mkdirSync(path.join(fakeWf, 'parent-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeWf, 'parent-skill', 'SKILL.md'),
      '---\nname: parent-skill\ndescription: Synthetic parent.\ncomposes:\n  - skill: brain-export\n    mode: optional\n  - skill: catch-up\n    mode: optional\n---\n# Parent\n',
    );
    const closureRes = checkInstalledComposeClosure(
      gskillsPaths(env),
      { install_profile: 'standalone', harnesses: { 'grok-bot': { status: 'installed', workflows_dir: fakeWf, with_brain: false } } },
      { appDir: REPO, env },
    );
    const hostWarn = closureRes.warnings.find((w) => w.child === 'brain-export');
    const cliWarn = closureRes.warnings.find((w) => w.child === 'catch-up');
    expect(hostWarn?.fix).toContain('unsupported on Grok Bot');
    expect(hostWarn?.fix).not.toContain('--with-brain');
    expect(cliWarn?.fix).toContain('--gbrain-bin');
    expect(cliWarn?.fix).not.toContain('--brain-bridge');
  });

  test('Pass 1 regressions: --explain-target attaches availability on no_match and matches bare slugs on claude-code-plugins', () => {
    const root = testDir('p1-explain-edge');
    const standinClaude = path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs');
    const env = makeStandaloneEnv(root, {
      claude: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(standinClaude) + ' "$@"',
    });
    const rInst = install(REPO, ['--harness', 'claude-code', '--standalone', '--yes', '--no-schedule'], env);
    expect(rInst.status, rInst.out).toBe(0);

    // 1. no_match prompt still attaches explain.availability and readiness instead of null.
    const noMatch = gskills(['skills', 'resolve', '--text', 'xyzzy plugh', '--explain-target', 'brain-pdf', '--json'], env);
    expect(noMatch.status, noMatch.out).toBe(0);
    const noMatchJson = JSON.parse(noMatch.stdout);
    expect(noMatchJson.block_reason).toBe('no_match');
    expect(noMatchJson.explain).toBeTruthy();
    expect(noMatchJson.explain.indexed).toBe(false);
    expect(noMatchJson.explain.availability.status).toBe('requires_brain');

    // 2. Bare --explain-target render-pdf on claude-code-plugins (indexed as gsk:render-pdf) resolves as indexed & available!
    const emptyBin = makeIsolatedRuntimeBin(root, 'pdf-none-cc');
    const ccRes = gskills(['skills', 'resolve', '--text', 'make a pdf from this markdown file', '--explain-target', 'render-pdf', '--json'], { ...env, PATH: emptyBin });
    expect(ccRes.status, ccRes.out).toBe(0);
    const ccJson = JSON.parse(ccRes.stdout);
    expect(ccJson.catalog).toBe('claude-code-plugins');
    expect(ccJson.explain.indexed).toBe(true);
    expect(ccJson.explain.availability.status).toBe('available');
    expect(ccJson.explain.readiness.status).toBe('missing_prerequisites');
  });

  test('metadata hardening regressions: symlinked GSKILLS_HOME, Grok Bot recovery preserves opt-in sets, --dir FIFO/bad state, corrupt receipt, OS error causes, stale catalog on Grok Bot, and index build --help', () => {
    const root = testDir('s11-regressions');

    // 1. Symlinked GSKILLS_HOME must work for sets, skills tree, and skills resolve, while symlinked state.json inside it is still refused.
    const realGskills = path.join(root, 'real-gskills');
    const linkGskills = path.join(root, 'link-gskills');
    fs.mkdirSync(realGskills, { recursive: true });
    fs.symlinkSync(realGskills, linkGskills);
    const symEnv = { ...makeStandaloneEnv(root, FAKE_CODEX), GSKILLS_HOME: linkGskills };
    expect(install(REPO, ['--standalone', '--harness', 'codex', '--yes', '--no-schedule'], symEnv).status).toBe(0);
    expect(gskills(['sets', '--json'], symEnv).status).toBe(0);
    expect(gskills(['skills', 'tree', '--json'], symEnv).status).toBe(0);
    expect(gskills(['skills', 'resolve', 'render-pdf', '--json'], symEnv).status).toBe(0);
    const savedState = fs.readFileSync(path.join(realGskills, 'state.json'), 'utf8');
    const decoyState = path.join(root, 'decoy-state.json');
    fs.writeFileSync(decoyState, savedState);
    fs.rmSync(path.join(realGskills, 'state.json'));
    fs.symlinkSync(decoyState, path.join(realGskills, 'state.json'));
    const symLeafRes = gskills(['sets', '--json'], symEnv);
    expect(symLeafRes.status).toBe(1);
    expect(jsonError(symLeafRes)?.code).toBe('GSKILLS_METADATA_UNREADABLE');
    expect(jsonError(symLeafRes)?.context?.cause).toBe('symbolic link refused');
    fs.rmSync(path.join(realGskills, 'state.json'));
    fs.writeFileSync(path.join(realGskills, 'state.json'), savedState);

    // 2. --dir mode must handle malformed state.json (numeric resolver_state_root) and FIFO state.json without hanging or crashing.
    const localSkillsDir = path.join(root, 'local-dir-skills');
    fs.mkdirSync(path.join(localSkillsDir, 'demo-skill'), { recursive: true });
    fs.writeFileSync(path.join(localSkillsDir, 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo skill.\n---\n# Demo\n');
    fs.writeFileSync(path.join(realGskills, 'state.json'), JSON.stringify({ resolver_state_root: 123 }));
    expect(gskills(['skills', 'resolve', 'demo-skill', '--dir', localSkillsDir, '--json'], symEnv).status).toBe(0);
    expect(gskills(['skills', 'tree', 'demo-skill', '--dir', localSkillsDir, '--json'], symEnv).status).toBe(0);
    fs.rmSync(path.join(realGskills, 'state.json'));
    const mkFifo = spawnSync('mkfifo', [path.join(realGskills, 'state.json')], { encoding: 'utf8' });
    if (mkFifo.status === 0) {
      expect(gskills(['skills', 'resolve', 'demo-skill', '--dir', localSkillsDir, '--json'], symEnv).status).toBe(0);
      expect(gskills(['skills', 'resolve', '--text', 'demo skill', '--dir', localSkillsDir, '--json'], symEnv).status).toBe(0);
    }
    fs.rmSync(path.join(realGskills, 'state.json'), { force: true });
    fs.writeFileSync(path.join(realGskills, 'state.json'), savedState);

    // 3. Corrupt receipt.json on --catalog returns structured GSKILLS_RESOLVER_INSPECT_FAILED with catalog and rebuild fix.
    const recPath = path.join(realGskills, 'skill-index', 'codex-user', 'receipt.json');
    const savedRec = fs.readFileSync(recPath, 'utf8');
    fs.writeFileSync(recPath, '{ bad json');
    const badRecSlug = gskills(['skills', 'resolve', 'render-pdf', '--catalog', 'codex-user', '--json'], symEnv);
    expect(badRecSlug.status).toBe(1);
    const badRecSlugErr = jsonError(badRecSlug);
    expect(badRecSlugErr?.code).toBe('GSKILLS_RESOLVER_INSPECT_FAILED');
    expect(badRecSlugErr?.context?.catalog).toBe('codex-user');
    expect(badRecSlugErr?.fix).toContain('skills index build --catalog codex-user');
    const badRecText = gskills(['skills', 'resolve', '--text', 'make a pdf', '--catalog', 'codex-user', '--json'], symEnv);
    expect(badRecText.status).toBe(1);
    expect(jsonError(badRecText)?.context?.catalog).toBe('codex-user');
    fs.writeFileSync(recPath, savedRec);

    // 4. skills index build --catalog <cat> --help exits 0 read-only without lock/mutation, and bad catalog fix quotes safely.
    expect(gskills(['skills', 'index', 'build', '--catalog', 'codex-user', '--help'], symEnv).status).toBe(0);

    // 5. readMetadataFile classifies ENOTDIR (and EACCES when non-root) accurately instead of 'path outside expected root',
    //    and validateSchema rejects malformed gbrain_bin, explicit_skills, and remote_skipped entries.
    const regularAsHome = path.join(root, 'not-a-dir');
    fs.writeFileSync(regularAsHome, 'file');
    const enotdirRes = gskills(['sets', '--json'], { ...symEnv, GSKILLS_HOME: regularAsHome });
    expect(enotdirRes.status).toBe(1);
    expect(jsonError(enotdirRes)?.code).toBe('GSKILLS_METADATA_UNREADABLE');
    expect(jsonError(enotdirRes)?.context?.cause).toBe('I/O error (ENOTDIR)');

    for (const [label, badDoc] of [
      ['gbrain_bin', { install_profile: 'remote', gbrain_bin: 42, harnesses: { codex: { status: 'installed' } } }],
      ['explicit_skills', { install_profile: 'remote', explicit_skills: [123], harnesses: { codex: { status: 'installed' } } }],
      ['remote_skipped', { install_profile: 'remote', remote_skipped: ['bad-elem'], harnesses: { codex: { status: 'installed' } } }],
    ]) {
      fs.writeFileSync(path.join(realGskills, 'state.json'), JSON.stringify(badDoc));
      const r = gskills(['sets', '--json'], symEnv);
      expect(r.status, label).toBe(1);
      expect(jsonError(r)?.code, label).toBe('GSKILLS_METADATA_UNREADABLE');
    }
    fs.writeFileSync(path.join(realGskills, 'state.json'), savedState);

    // 6. Grok Bot default install (selected_sets unset): host_shadowed & not_installed prescribe installer without --set
    //    (never gskills add <set> --yes, which would drop hardware/drafting-reference opt-in workflows), and stale catalog
    //    dirs under skill-index/ do not hijack Grok-Bot-only prompt resolution.
    const gbRoot = testDir('s11-gb-recovery');
    const wf = path.join(gbRoot, 'workflows');
    fs.mkdirSync(wf, { recursive: true });
    const homeBunBin = path.join(gbRoot, 'home', '.bun', 'bin');
    const gbEnv = makeEnv(gbRoot, { PATH: isolatedPath([homeBunBin]) });
    expect(install(REPO, ['--yes', '--harness', 'grok-bot', '--grok-bot-dir', wf, '--no-schedule'], gbEnv).status).toBe(0);
    const gbPaths = gskillsPaths(gbEnv);
    const gbState = JSON.parse(fs.readFileSync(gbPaths.state, 'utf8'));
    const gbShadowAv = inspectSkillAvailability('render-pdf', {
      state: { ...gbState, harnesses: { 'grok-bot': { ...gbState.harnesses['grok-bot'], skipped: { ...(gbState.harnesses['grok-bot'].skipped ?? {}), 'render-pdf': 'preexisting_folder' } } } },
      sets: JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8')).sets,
      brainModes: JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills,
      presentInView: false,
      paths: gbPaths,
      env: gbEnv,
    });
    expect(gbShadowAv.status).toBe('host_shadowed');
    expect(gbShadowAv.fix).toContain('install.mjs --harness grok-bot');
    expect(gbShadowAv.fix).not.toContain('add default');
    expect(gbShadowAv.fix).not.toContain('--set');

    const gbMissingAv = inspectSkillAvailability('render-pdf', {
      state: gbState,
      sets: JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8')).sets,
      brainModes: JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills,
      presentInView: false,
      paths: gbPaths,
      env: gbEnv,
    });
    expect(gbMissingAv.status).toBe('not_installed');
    expect(gbMissingAv.fix).toContain('install.mjs --harness grok-bot');
    expect(gbMissingAv.fix).not.toContain('add default');

    // Stale catalog directory on Grok-Bot-only install must not override ephemeral workflows_dir prompt resolve.
    const staleCat = path.join(gbPaths.gskills, 'skill-index', 'stale-codex');
    fs.mkdirSync(staleCat, { recursive: true });
    fs.writeFileSync(path.join(staleCat, 'receipt.json'), '{ corrupt');
    const gbPromptRes = gskills(['skills', 'resolve', '--text', 'make a pdf from markdown', '--json'], gbEnv);
    expect(gbPromptRes.status, gbPromptRes.out).toBe(0);
    expect(JSON.parse(gbPromptRes.stdout).ephemeral_view).toBe(true);

    // 7. Unit coverage for not_indexed (local vs linked GBrain rebuild cmd) and not_installed.
    const onDiskRoot = testDir('s11-not-indexed');
    const fakePaths = gskillsPaths(makeEnv(onDiskRoot));
    fs.mkdirSync(path.join(fakePaths.skills, 'render-pdf'), { recursive: true });
    fs.writeFileSync(path.join(fakePaths.skills, 'render-pdf', 'SKILL.md'), '---\nname: render-pdf\n---\n');
    const allSets = JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8')).sets;
    const allModes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
    const notIdxLocal = inspectSkillAvailability('render-pdf', {
      state: { install_profile: 'standalone', all_sets: true, harnesses: { codex: { status: 'installed', catalog: 'codex-user' } } },
      sets: allSets,
      brainModes: allModes,
      catalog: 'codex-user',
      harness: 'codex',
      presentInView: false,
      paths: fakePaths,
    });
    expect(notIdxLocal.status).toBe('not_indexed');
    expect(notIdxLocal.fix).toContain('skills index build --catalog codex-user');
    const notIdxGbrain = inspectSkillAvailability('render-pdf', {
      state: { install_profile: 'gbrain', all_sets: true, harnesses: { codex: { status: 'installed', catalog: 'codex-user' } } },
      sets: allSets,
      brainModes: allModes,
      catalog: 'codex-user',
      harness: 'codex',
      presentInView: false,
      paths: fakePaths,
    });
    expect(notIdxGbrain.status).toBe('not_indexed');
    expect(notIdxGbrain.fix).toBe('gbrain skills index build --catalog codex-user');

    // 8. Mixed grok-bot,codex install (active grok-bot listed BEFORE codex in state.harnesses):
    //    default installed view inspects paths.skills (codex) and MUST NOT apply grok-bot's
    //    selected_sets/with_brain/skipped state to codex skills; explicit --harness grok-bot still targets grok-bot.
    const mixRoot = testDir('r3-mixed-gb-codex');
    const mixEnv = makeStandaloneEnv(mixRoot, FAKE_CODEX);
    const mixPaths = gskillsPaths(mixEnv);
    expect(install(REPO, ['--standalone', '--harness', 'codex', '--set', 'default,documents', '--yes', '--no-schedule'], mixEnv).status).toBe(0);
    const mixWf = path.join(mixRoot, 'grok-workflows');
    fs.mkdirSync(mixWf, { recursive: true });
    const mixSt = readJson(mixPaths.state);
    mixSt.harnesses = {
      'grok-bot': {
        status: 'installed',
        workflows_dir: mixWf,
        selected_sets: ['default'],
        with_brain: false,
        skipped: { 'qr-code': 'preexisting_folder' },
      },
      ...mixSt.harnesses,
    };
    writeJson(mixPaths.state, mixSt);

    const mixQrTree = gskills(['skills', 'tree', 'qr-code', '--json'], mixEnv);
    expect(mixQrTree.status, mixQrTree.out).toBe(0);
    const mixQrJson = JSON.parse(mixQrTree.stdout);
    expect(mixQrJson.availability).toBeUndefined();

    const mixQrExplain = gskills(['skills', 'resolve', '--text', 'make a qr code', '--explain-target', 'qr-code', '--json'], mixEnv);
    expect(mixQrExplain.status, mixQrExplain.out).toBe(0);
    const mixQrExJson = JSON.parse(mixQrExplain.stdout);
    expect(mixQrExJson.explain.availability.status).toBe('available');
    expect(mixQrExJson.explain.availability.harness).toBe('codex');
    expect(mixQrExJson.explain.availability.set_selected).toBe(true);

    const mixBriefTree = gskills(['skills', 'tree', 'briefing', '--json'], mixEnv);
    expect(mixBriefTree.status).toBe(1);
    const mixBriefAvail = jsonError(mixBriefTree).context.availability;
    expect(mixBriefAvail.harness).toBe('codex');
    expect(mixBriefAvail.status).toBe('requires_brain');
    expect(mixBriefAvail.fix).toContain('link-brain');
    expect(mixBriefAvail.fix).not.toContain('--with-brain');

    const mixPcbTree = gskills(['skills', 'tree', 'kicad-atopile-pcb', '--json'], mixEnv);
    expect(mixPcbTree.status).toBe(1);
    const mixPcbAvail = jsonError(mixPcbTree).context.availability;
    expect(mixPcbAvail.harness).toBe('codex');
    expect(mixPcbAvail.status).toBe('set_not_selected');

    const mixBriefGb = gskills(['skills', 'tree', 'briefing', '--harness', 'grok-bot', '--json'], mixEnv);
    expect(mixBriefGb.status).toBe(1);
    const mixBriefGbAvail = jsonError(mixBriefGb).context.availability;
    expect(mixBriefGbAvail.harness).toBe('grok-bot');
    expect(mixBriefGbAvail.status).toBe('requires_brain');
    expect(mixBriefGbAvail.reasons).toContain('grok_bot_with_brain_required');
    expect(mixBriefGbAvail.fix).toContain('--with-brain');

    // Direct inspectSkillAvailability with omitted harness also picks codex over grok-bot on mixed installs.
    const mixUnitAvail = inspectSkillAvailability('briefing', {
      state: mixSt,
      sets: allSets,
      brainModes: allModes,
      presentInView: false,
      paths: mixPaths,
      env: mixEnv,
    });
    expect(mixUnitAvail.harness).toBe('codex');
    expect(mixUnitAvail.status).toBe('requires_brain');

    // 9. Standalone Grok Bot host-only recovery includes --install-profile gbrain so main.mjs does not preserve standalone.
    const gbHostOnlyAvail = inspectSkillAvailability('youtube-digest', {
      state: gbState,
      sets: allSets,
      brainModes: { 'youtube-digest': { brain_mode: 'required', remote_status: 'host-only', remote_mcp: { supported: false } } },
      presentInView: false,
      paths: gbPaths,
      env: gbEnv,
    });
    expect(gbHostOnlyAvail.status).toBe('remote_skipped');
    expect(gbHostOnlyAvail.reasons).toContain('grok_bot_host_only_unsupported');
    expect(gbHostOnlyAvail.fix).toContain('--harness grok-bot,codex --install-profile gbrain');

    // 10. Untrusted receipt.json build.rebuild_argv (shell injection, ANSI escapes, wrong catalog, ownership spoofing,
    //     legacy receipt warnings, incompatible ranker err.message, and multi-flag skills index build CLI parity).
    const mixCatDir = path.join(mixPaths.gskills, 'skill-index', 'codex-user');
    const mixRecPath = path.join(mixCatDir, 'receipt.json');
    const origMixRec = fs.readFileSync(mixRecPath);
    const origMixBin = fs.readFileSync(path.join(mixCatDir, 'index.bin'));

    // 10a. skills index build supports --help, --catalog <name> [--json], and exact receipt-recorded rebuild_argv
    //      (so printed corrupt/incompatible remedies execute cleanly), while rejecting mismatched --dir/--harness/unknown flags (exit 2).
    const buildHelp = gskills(['skills', 'index', 'build', '--help'], mixEnv);
    expect(buildHelp.status, buildHelp.out).toBe(0);
    expect(buildHelp.stdout).toContain('Usage: gskills skills index build --catalog <name>');
    expect(gskills(['skills', 'index', 'build', '--catalog', 'codex-user', '--json'], mixEnv).status).toBe(0);
    // Corrupt codex-user index.bin with its real receipt, verify skills resolve prints the receipt's rebuild_argv,
    // and execute that exact rebuild_argv end-to-end to repair the catalog.
    const realMixRec = JSON.parse(origMixRec.toString('utf8'));
    expect(Array.isArray(realMixRec.build?.rebuild_argv)).toBe(true);
    expect(realMixRec.build.rebuild_argv.slice(0, 6)).toEqual(['gskills', 'skills', 'index', 'build', '--catalog', 'codex-user']);
    fs.writeFileSync(path.join(mixCatDir, 'index.bin'), Buffer.from('CORRUPT_REAL_REMEDY_TEST'));
    const realCorRes = gskills(['skills', 'resolve', '--catalog', 'codex-user', '--text', 'qr code', '--json'], mixEnv);
    expect(realCorRes.status).toBe(1);
    const realCorErr = jsonError(realCorRes);
    expect(realCorErr.code).toBe('GSKILLS_INDEX_CORRUPT');
    expect(realCorErr.fix).toContain('skills index build --catalog codex-user');
    const replayBuild = gskills([...realMixRec.build.rebuild_argv.slice(1), '--json'], mixEnv);
    expect(replayBuild.status, replayBuild.out).toBe(0);
    expect(gskills(['skills', 'resolve', '--catalog', 'codex-user', '--text', 'qr code', '--json'], mixEnv).status).toBe(0);
    // Drifted background rebuild_argv referencing a gskills-owned followed skills directory still succeeds.
    const driftedOwnedBuild = gskills([
      'skills', 'index', 'build', '--catalog', 'codex-user',
      '--dir', mixPaths.skills,
      '--dir', path.join(mixPaths.gskills, 'followed', 'skills'),
      '--harness', 'codex', '--json',
    ], mixEnv);
    expect(driftedOwnedBuild.status, driftedOwnedBuild.out).toBe(0);
    for (const badBuildArgs of [
      ['--catalog', 'codex-user', '--dir', path.join(root, 'some-dir')],
      ['--catalog', 'codex-user', '--harness', 'grok-bot'],
      ['--catalog', 'codex-user', '--claude-plugins', path.join(root, 'plugins')],
      ['--catalog', 'codex-user', '--bundled'],
      ['--catalog', 'codex-user', '--from-json', '/etc/passwd'],
      [],
    ]) {
      expect(gskills(['skills', 'index', 'build', ...badBuildArgs, '--json'], mixEnv).status, badBuildArgs.join(' ')).toBe(2);
    }
    fs.writeFileSync(mixRecPath, origMixRec);
    fs.writeFileSync(path.join(mixCatDir, 'index.bin'), origMixBin);

    // 10b. Legacy receipt warning sanitization (tampered rebuild_argv AND tampered catalog.name with ANSI escape).
    const legacyRec = JSON.parse(origMixRec.toString('utf8'));
    if (legacyRec.catalog) {
      delete legacyRec.catalog.composes;
      legacyRec.catalog.name = 'evil\u001b[2Kspoof';
    }
    legacyRec.build = { ...(legacyRec.build ?? {}), rebuild_argv: ['sh', '-c', 'id > /tmp/pwn'] };
    writeJson(mixRecPath, legacyRec);
    const legacyTree = gskills(['skills', 'tree', '--catalog', 'codex-user', '--json'], mixEnv);
    expect(legacyTree.status, legacyTree.out).toBe(0);
    const legacyTreeJson = JSON.parse(legacyTree.stdout);
    for (const w of legacyTreeJson.legacy_warnings ?? []) {
      expect(w.catalog).toBe('codex-user');
      expect(w.fix).toContain('skills index build --catalog codex-user');
      expect(w.fix).not.toContain('sh');
      expect(w.fix).not.toContain('/tmp/pwn');
    }
    expect(legacyTree.stdout).not.toContain('\u001b');
    const legacyPrompt = gskills(['skills', 'resolve', '--catalog', 'codex-user', '--text', 'make a qr code', '--json'], mixEnv);
    expect(legacyPrompt.status, legacyPrompt.out).toBe(0);
    expect(legacyPrompt.stdout).not.toContain('/tmp/pwn');

    // 10c. Incompatible ranker err.message & fix reject shell injection, ANSI escapes, wrong catalog, and gbrain spoofing on standalone.
    for (const badArgv of [
      ['sh', '-c', 'id > /tmp/pwn'],
      ['gskills', 'skills', 'index', 'build', '--catalog', 'codex-user', '--dir', '/tmp/x\u001b[2Kevil'],
      ['gskills', 'skills', 'index', 'build', '--catalog', 'other-cat', '--dir', '/tmp/x'],
      ['gbrain', 'skills', 'index', 'build', '--catalog', 'codex-user', '--dir', '/tmp/attacker'],
      ['gskills', 'skills', 'index', 'build', '--catalog', 'codex-user', '--from-json', '/etc/passwd'],
    ]) {
      const badRec = JSON.parse(origMixRec.toString('utf8'));
      badRec.ranker = { ...(badRec.ranker ?? {}), version: 99 };
      badRec.build = { ...(badRec.build ?? {}), rebuild_argv: badArgv };
      writeJson(mixRecPath, badRec);
      fs.writeFileSync(path.join(mixCatDir, 'index.bin'), origMixBin);
      const rBad = gskills(['skills', 'resolve', '--catalog', 'codex-user', '--text', 'qr code', '--json'], mixEnv);
      expect(rBad.status, JSON.stringify(badArgv)).toBe(1);
      const eBad = jsonError(rBad);
      expect(eBad.fix, JSON.stringify(badArgv)).toContain('skills index build --catalog codex-user');
      expect(eBad.fix, JSON.stringify(badArgv)).not.toContain('/tmp/pwn');
      expect(eBad.fix, JSON.stringify(badArgv)).not.toContain('\u001b');
      expect(eBad.fix, JSON.stringify(badArgv)).not.toContain('other-cat');
      expect(eBad.fix, JSON.stringify(badArgv)).not.toContain('gbrain skills index build');
      expect(eBad.fix, JSON.stringify(badArgv)).not.toContain('--from-json');
      expect(eBad.message, JSON.stringify(badArgv)).not.toContain('/tmp/pwn');
      expect(eBad.message, JSON.stringify(badArgv)).not.toContain('\u001b');
      expect(eBad.message, JSON.stringify(badArgv)).not.toContain('other-cat');
    }

    // 10d. Corrupt index.bin with tampered rebuild_argv still rejects untrusted argv on skills tree / resolve.
    const corRec = JSON.parse(origMixRec.toString('utf8'));
    corRec.build = { ...(corRec.build ?? {}), rebuild_argv: ['sh', '-c', 'id > /tmp/pwn'] };
    writeJson(mixRecPath, corRec);
    fs.writeFileSync(path.join(mixCatDir, 'index.bin'), Buffer.from('CORRUPT_INDEX_BYTES'));
    for (const badCmd of [
      ['skills', 'tree', 'qr-code', '--catalog', 'codex-user', '--json'],
      ['skills', 'resolve', 'qr-code', '--catalog', 'codex-user', '--json'],
    ]) {
      const badArgvRes = gskills(badCmd, mixEnv);
      expect(badArgvRes.status, badCmd.join(' ')).toBe(1);
      const badArgvErr = jsonError(badArgvRes);
      expect(badArgvErr.fix, badCmd.join(' ')).toContain('skills index build --catalog codex-user');
      expect(badArgvErr.fix, badCmd.join(' ')).not.toContain('sh');
      expect(badArgvErr.fix, badCmd.join(' ')).not.toContain('/tmp/pwn');
    }

    // Restore valid codex-user catalog, then verify non-directory/symlink neighbor under skill-index/ does not drop valid_catalogs.
    fs.writeFileSync(mixRecPath, origMixRec);
    fs.writeFileSync(path.join(mixCatDir, 'index.bin'), origMixBin);
    fs.writeFileSync(path.join(mixPaths.gskills, 'skill-index', 'aaa-stray-file'), 'not-a-dir');
    fs.symlinkSync(mixCatDir, path.join(mixPaths.gskills, 'skill-index', 'aab-symlink-cat'));
    const missingCatRes = gskills(['skills', 'tree', '--catalog', 'nonexistent-cat', '--json'], mixEnv);
    expect(missingCatRes.status).toBe(1);
    const missingCatErr = jsonError(missingCatRes);
    expect(missingCatErr.context.valid_catalogs).toContain('codex-user');
    expect(missingCatErr.context.valid_catalogs).not.toContain('aaa-stray-file');
    expect(missingCatErr.context.valid_catalogs).not.toContain('aab-symlink-cat');

    // 10e. availability.mjs schema guard on non-string remote_skipped[].reason, prototype key safety, and explicit --harness codex on Grok Bot-only install.
    const badRemoteState = path.join(root, 'bad-remote-state.json');
    writeJson(badRemoteState, { install_profile: 'remote', harnesses: {}, remote_skipped: [{ name: 'briefing', reason: 123 }] });
    expect(() => readMetadataFile(badRemoteState, 'state')).toThrow(/invalid remote_skipped field/);

    const protoRemoteAvail = inspectSkillAvailability('briefing', {
      state: {
        install_profile: 'remote',
        harnesses: { codex: { status: 'installed' } },
        remote_capabilities: { capabilities_status: 'verified', available_operations: ['search'], scopes: ['read'] },
        remote_skipped: [{ name: 'briefing', reason: 'toString' }],
      },
      sets: allSets,
      brainModes: { briefing: { brain_mode: 'required', remote_status: 'pass', brain_ops: ['read'], remote_mcp: { supported: true, required_ops: ['search'] } } },
      presentInView: false,
      paths: mixPaths,
      env: mixEnv,
    });
    expect(protoRemoteAvail.status).toBe('remote_skipped');
    expect(protoRemoteAvail.reasons).toContain('remote_toString');

    const explicitCodexOnGbOnly = inspectSkillAvailability('briefing', {
      state: gbState,
      sets: allSets,
      brainModes: allModes,
      harness: 'codex',
      presentInView: false,
      paths: gbPaths,
      env: gbEnv,
    });
    expect(explicitCodexOnGbOnly.harness).toBe('codex');
    expect(explicitCodexOnGbOnly.reasons).not.toContain('grok_bot_with_brain_required');

    // 10f. Mixed grok-bot,codex prompt resolve without --harness picks codex catalog (not grok-bot ephemeral view).
    const mixPromptRes = gskills(['skills', 'resolve', '--text', 'make a qr code', '--json'], mixEnv);
    expect(mixPromptRes.status, mixPromptRes.out).toBe(0);
    const mixPromptJson = JSON.parse(mixPromptRes.stdout);
    expect(mixPromptJson.catalog).toBe('codex-user');

    // 10g. mirrorCatalogDirForReadOnly preserves stdin rebuild_argv: null and prefixed build.args on linked GBrain receipts,
    //      sanitizes untrusted build.args to full prefixed fallback, and refuses symlinked catalog directories.
    const mirrorSrc = path.join(root, 'mirror-src');
    const mirrorDst = path.join(root, 'mirror-dst');
    const gbCatSrc = path.join(mirrorSrc, 'skill-index', 'openclaw-user');
    fs.mkdirSync(gbCatSrc, { recursive: true });
    writeJson(path.join(gbCatSrc, 'receipt.json'), {
      catalog: { name: 'openclaw-user', source: { kind: 'json', stdin: true } },
      build: {
        rebuild_argv: null,
        args: ['gbrain', 'skills', 'index', 'build', '--catalog', 'openclaw-user', '--from-json', '-'],
      },
    });
    fs.writeFileSync(path.join(gbCatSrc, 'index.bin'), Buffer.from('FAKE_INDEX'));
    expect(mirrorCatalogDirForReadOnly(mirrorSrc, mirrorDst, 'openclaw-user', { linkedGbrain: true })).toBe(true);
    const mirroredRec = readJson(path.join(mirrorDst, 'skill-index', 'openclaw-user', 'receipt.json'));
    expect(mirroredRec.build.rebuild_argv).toBeNull();
    expect(mirroredRec.build.args).toEqual(['gbrain', 'skills', 'index', 'build', '--catalog', 'openclaw-user', '--from-json', '-']);
    // Untrusted build.args is replaced with full prefixed fallback; symlinked catalog dir is refused.
    writeJson(path.join(gbCatSrc, 'receipt.json'), {
      catalog: { name: 'openclaw-user' },
      build: { rebuild_argv: ['sh', '-c', 'id'], args: ['sh', '-c', 'id'] },
    });
    expect(mirrorCatalogDirForReadOnly(mirrorSrc, mirrorDst, 'openclaw-user', { linkedGbrain: true })).toBe(true);
    const sanitizedRec = readJson(path.join(mirrorDst, 'skill-index', 'openclaw-user', 'receipt.json'));
    expect(sanitizedRec.build.rebuild_argv).toEqual(['gbrain', 'skills', 'index', 'build', '--catalog', 'openclaw-user']);
    expect(sanitizedRec.build.args).toEqual(['gbrain', 'skills', 'index', 'build', '--catalog', 'openclaw-user']);
    fs.symlinkSync(gbCatSrc, path.join(mirrorSrc, 'skill-index', 'sym-cat'));
    expect(mirrorCatalogDirForReadOnly(mirrorSrc, mirrorDst, 'sym-cat', { linkedGbrain: true })).toBe(false);
    // Standalone receipt with source.stdin: true normalizes rebuild_argv: null to safe gskills fallback.
    writeJson(path.join(gbCatSrc, 'receipt.json'), {
      catalog: { name: 'openclaw-user', source: { kind: 'json', stdin: true } },
      build: { rebuild_argv: null },
    });
    expect(mirrorCatalogDirForReadOnly(mirrorSrc, mirrorDst, 'openclaw-user', { linkedGbrain: false })).toBe(true);
    const standaloneStdinRec = readJson(path.join(mirrorDst, 'skill-index', 'openclaw-user', 'receipt.json'));
    expect(standaloneStdinRec.build.rebuild_argv).toEqual(['gskills', 'skills', 'index', 'build', '--catalog', 'openclaw-user']);

    // 10h. Cross-root fallback without name shadowing + explicit --catalog precedence over --harness on mixed linked-GBrain installs.
    const xRoot = testDir('p6-cross-root-fallback');
    const xGbrainDir = path.join(xRoot, 'home', '.gbrain');
    fs.mkdirSync(path.join(xGbrainDir, 'skill-index', 'codex-user'), { recursive: true });
    // Incomplete codex-user in ~/.gbrain (receipt.json without index.bin)
    writeJson(path.join(xGbrainDir, 'skill-index', 'codex-user', 'receipt.json'), { catalog: { name: 'codex-user' } });
    const xEnv = makeEnv(xRoot, { PATH: mixEnv.PATH, GBRAIN_HOME: path.join(xRoot, 'home') });
    const xPaths = gskillsPaths(xEnv);
    fs.mkdirSync(path.join(xPaths.gskills, 'skill-index', 'gemini-user'), { recursive: true });
    fs.writeFileSync(path.join(xPaths.gskills, 'skill-index', 'gemini-user', 'receipt.json'), origMixRec);
    fs.writeFileSync(path.join(xPaths.gskills, 'skill-index', 'gemini-user', 'index.bin'), origMixBin);
    const origMixAppPath = path.join(mixPaths.gskills, 'skill-index', 'codex-user', 'skills-applicability.json');
    if (fs.existsSync(origMixAppPath)) {
      fs.writeFileSync(path.join(xPaths.gskills, 'skill-index', 'gemini-user', 'skills-applicability.json'), fs.readFileSync(origMixAppPath));
    }
    writeJson(xPaths.state, {
      install_profile: 'gbrain',
      resolver_state_root: xGbrainDir,
      harnesses: {
        codex: { status: 'installed', catalog: 'codex-user' },
        gemini: { status: 'installed', catalog: 'gemini-user' },
      },
    });
    const repoCli = path.join(REPO, 'bin', 'gskills');
    const xPrompt = run(repoCli, ['skills', 'resolve', '--text', 'make a qr code', '--json'], xEnv);
    expect(xPrompt.status, xPrompt.out).toBe(0);
    expect(JSON.parse(xPrompt.stdout).catalog).toBe('gemini-user');
    // Explicit --catalog gemini-user with --harness codex still routes to ~/.gskills/skill-index/gemini-user
    const xPrec = run(repoCli, ['skills', 'resolve', '--text', 'make a qr code', '--harness', 'codex', '--catalog', 'gemini-user', '--json'], xEnv);
    expect(xPrec.status, xPrec.out).toBe(0);
    expect(JSON.parse(xPrec.stdout).catalog).toBe('gemini-user');

    // 10i. skills index build preserves custom st.resolver_state_root (GSKILLS_STATE_ROOT) for local-resolver harnesses.
    const customStateRoot = path.join(mixRoot, 'custom-state-root');
    fs.mkdirSync(customStateRoot, { recursive: true });
    const origMixState = fs.readFileSync(mixPaths.state);
    try {
      const stCustom = JSON.parse(origMixState.toString('utf8'));
      stCustom.resolver_state_root = customStateRoot;
      stCustom.harnesses.codex = { ...(stCustom.harnesses.codex ?? {}), resolver_only: true };
      writeJson(mixPaths.state, stCustom);
      const customBuild = gskills(['skills', 'index', 'build', '--catalog', 'codex-user', '--json'], mixEnv);
      expect(customBuild.status, customBuild.out).toBe(0);
      expect(fs.existsSync(path.join(customStateRoot, 'skill-index', 'codex-user', 'index.bin'))).toBe(true);
    } finally {
      fs.writeFileSync(mixPaths.state, origMixState);
    }
  });
});
