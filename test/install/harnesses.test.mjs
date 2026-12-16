import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import * as claude from '../../lib/install/claude.mjs';
import * as codex from '../../lib/install/codex.mjs';
import {
  catalogFor,
  configPathFor,
  filterRequestedHarnesses,
  formatHarnessUnion,
  getHarness,
  HARNESS_CAPABILITY_KEYS,
  HARNESS_IDS,
  HARNESSES,
  harnessLabel,
  harnessUnion,
  hooksWiredFor,
  installHelpFor,
  isKnownHarness,
  listHarnesses,
  resolverSourceFor,
} from '../../lib/install/harnesses.mjs';
import { detectHarnesses } from '../../lib/install/main.mjs';
import { gskillsPaths } from '../../lib/install/util.mjs';
import { check } from '../../tools/check/run.mjs';
import { id as RULE_ID, run as runRule, scanSource } from '../../tools/check/rules/harness-ternary.mjs';
import { makeEnv, REPO, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(120_000);

describe('harness capability registry', () => {
  test('active recognized harnesses include claude-code, codex, hermes, grok, muse, openclaw, grok-bot, gemini, and pi', () => {
    expect(HARNESS_IDS).toEqual(['claude-code', 'codex', 'hermes', 'grok', 'muse', 'openclaw', 'grok-bot', 'gemini', 'pi']);
    expect(isKnownHarness('claude-code')).toBe(true);
    expect(isKnownHarness('codex')).toBe(true);
    expect(isKnownHarness('hermes')).toBe(true);
    expect(isKnownHarness('grok')).toBe(true);
    expect(isKnownHarness('muse')).toBe(true);
    expect(isKnownHarness('grok-bot')).toBe(true);
    expect(isKnownHarness('openclaw')).toBe(true);
    expect(isKnownHarness('gemini')).toBe(true);
    expect(isKnownHarness('pi')).toBe(true);
    expect(isKnownHarness('unknown-harness')).toBe(false);
    expect(isKnownHarness('toString')).toBe(false);
    expect(isKnownHarness('__proto__')).toBe(false);
    expect(isKnownHarness(null)).toBe(false);
    expect(getHarness('unknown-harness')).toBeNull();
    expect(getHarness('constructor')).toBeNull();
  });

  test('every descriptor is frozen and satisfies the full capability schema', () => {
    expect(Object.isFrozen(HARNESSES)).toBe(true);
    expect(Object.isFrozen(HARNESS_IDS)).toBe(true);
    for (const id of HARNESS_IDS) {
      const desc = getHarness(id);
      expect(desc).not.toBeNull();
      expect(Object.isFrozen(desc)).toBe(true);
      expect(Object.keys(desc).sort()).toEqual([...HARNESS_CAPABILITY_KEYS].sort());
      expect(desc.id).toBe(id);
      expect(typeof desc.label).toBe('string');
      expect(typeof desc.autoDetect).toBe('boolean');
      expect(typeof desc.hooks).toBe('boolean');
      expect(typeof desc.levels).toBe('boolean');
      expect(typeof desc.guard).toBe('boolean');
      expect(typeof desc.follow).toBe('boolean');
      expect(typeof desc.gbrainSetup).toBe('boolean');
      expect(typeof desc.collisionScan).toBe('boolean');
      expect(typeof desc.installHelp).toBe('string');
      expect(desc.catalog === null || typeof desc.catalog === 'string').toBe(true);
      expect(desc.pluginHost === null || typeof desc.pluginHost === 'string').toBe(true);
      expect(desc.testedRange === null || typeof desc.testedRange === 'string').toBe(true);
    }

    expect(getHarness('claude-code')).toMatchObject({
      label: 'Claude Code',
      autoDetect: true,
      catalog: 'claude-code-plugins',
      hooks: true,
      levels: true,
      guard: true,
      follow: true,
      gbrainSetup: true,
      pluginHost: 'claude',
      collisionScan: true,
    });
    expect(getHarness('codex')).toMatchObject({
      label: 'Codex',
      autoDetect: true,
      catalog: 'codex-user',
      hooks: true,
      levels: true,
      guard: true,
      follow: true,
      gbrainSetup: true,
      pluginHost: null,
      collisionScan: true,
    });
    expect(getHarness('hermes')).toMatchObject({
      label: 'Hermes Agent',
      autoDetect: true,
      catalog: 'hermes-user',
      hooks: true,
      levels: true,
      guard: false,
      follow: true,
      gbrainSetup: true,
      pluginHost: null,
      collisionScan: true,
      testedRange: '>=2026.8.3',
    });
    expect(getHarness('grok')).toMatchObject({
      label: 'Grok Build',
      autoDetect: true,
      catalog: null,
      hooks: false,
      levels: false,
      guard: false,
      follow: false,
      gbrainSetup: false,
      pluginHost: 'grok',
      collisionScan: true,
      testedRange: '>=1.0.104 <2.0.0',
    });
    expect(getHarness('muse')).toMatchObject({
      label: 'Muse Code',
      autoDetect: true,
      catalog: null,
      hooks: false,
      levels: false,
      guard: false,
      follow: false,
      gbrainSetup: false,
      pluginHost: 'muse',
      collisionScan: true,
      testedRange: '>=1.4.25 <2.0.0',
    });
    expect(getHarness('grok-bot')).toMatchObject({
      label: 'Grok Bot',
      autoDetect: false,
      catalog: null,
      hooks: false,
      levels: false,
      guard: false,
      follow: false,
      gbrainSetup: false,
      pluginHost: null,
      collisionScan: true,
      testedRange: null,
    });
    expect(getHarness('openclaw')).toMatchObject({
      label: 'OpenClaw',
      autoDetect: false,
      catalog: null,
      hooks: false,
      levels: true,
      guard: false,
      follow: false,
      gbrainSetup: false,
      pluginHost: null,
      collisionScan: false,
    });
    expect(getHarness('gemini')).toMatchObject({
      label: 'Gemini CLI',
      autoDetect: true,
      catalog: 'gemini-user',
      hooks: true,
      levels: false,
      guard: false,
      follow: false,
      gbrainSetup: false,
      pluginHost: null,
      collisionScan: true,
      resolverOnlySupported: true,
      testedRange: '>=0.68.0 <2.0.0',
    });
    expect(getHarness('pi')).toMatchObject({
      label: 'Pi',
      autoDetect: false,
      catalog: 'gskills-pi-user',
      hooks: false,
      levels: false,
      guard: false,
      follow: false,
      gbrainSetup: false,
      pluginHost: null,
      collisionScan: true,
      resolverOnlySupported: true,
      testedRange: '>=1.5.0 <2.0.0',
    });
  });

  test('listHarnesses filters by capability object or predicate function', () => {
    expect(listHarnesses().map((h) => h.id)).toEqual(['claude-code', 'codex', 'hermes', 'grok', 'muse', 'openclaw', 'grok-bot', 'gemini', 'pi']);
    expect(listHarnesses({ autoDetect: true }).map((h) => h.id)).toEqual(['claude-code', 'codex', 'hermes', 'grok', 'muse', 'gemini']);
    expect(listHarnesses({ follow: true }).map((h) => h.id)).toEqual(['claude-code', 'codex', 'hermes']);
    expect(listHarnesses({ guard: true }).map((h) => h.id)).toEqual(['claude-code', 'codex']);
    expect(listHarnesses({ hooks: false }).map((h) => h.id)).toEqual(['grok', 'muse', 'openclaw', 'grok-bot', 'pi']);
    expect(listHarnesses({ pluginHost: 'claude' }).map((h) => h.id)).toEqual(['claude-code']);
    expect(listHarnesses({ pluginHost: 'grok' }).map((h) => h.id)).toEqual(['grok']);
    expect(listHarnesses({ pluginHost: 'muse' }).map((h) => h.id)).toEqual(['muse']);
    expect(listHarnesses((h) => h.catalog !== null).map((h) => h.id)).toEqual(['claude-code', 'codex', 'hermes', 'gemini', 'pi']);
  });
});

describe('harness helper predicates', () => {
  test('harnessLabel, catalogFor, installHelpFor, configPathFor, and resolverSourceFor never misroute unknown harnesses to Claude Code', () => {
    const root = testDir('harness-helpers');
    const paths = gskillsPaths(makeEnv(root));
    const dirs = [paths.skills];

    expect(harnessLabel('claude-code')).toBe('Claude Code');
    expect(harnessLabel('codex')).toBe('Codex');
    expect(harnessLabel('hermes')).toBe('Hermes Agent');
    expect(harnessLabel('grok')).toBe('Grok Build');
    expect(harnessLabel('muse')).toBe('Muse Code');
    expect(harnessLabel('grok-bot')).toBe('Grok Bot');
    expect(harnessLabel('openclaw')).toBe('OpenClaw');
    expect(harnessLabel('unknown')).toBe('unknown');

    expect(catalogFor('claude-code')).toBe('claude-code-plugins');
    expect(catalogFor('codex')).toBe('codex-user');
    expect(catalogFor('hermes')).toBe('hermes-user');
    expect(catalogFor('grok')).toBeNull();
    expect(catalogFor('muse')).toBeNull();
    expect(catalogFor('openclaw')).toBeNull();
    expect(catalogFor('unknown')).toBeNull();

    expect(installHelpFor('claude-code')).toContain('npm install -g @anthropic-ai/claude-code');
    expect(installHelpFor('codex')).toBe('npm install -g @openai/codex');
    expect(installHelpFor('hermes')).toContain('hermes');
    expect(installHelpFor('grok')).toContain('https://x.ai/cli/install.sh');
    expect(installHelpFor('muse')).toContain('https://dev.meta.ai/install.sh');
    expect(installHelpFor('openclaw')).toContain('openclaw');
    expect(installHelpFor('unknown')).toBeNull();

    expect(configPathFor('claude-code', paths)).toBe(paths.claudeSettings);
    expect(configPathFor('codex', paths)).toBe(paths.codexConfig);
    expect(configPathFor('hermes', paths)).toBe(paths.hermesConfig);
    expect(configPathFor('grok', paths)).toBe(paths.grokConfig);
    expect(configPathFor('muse', paths)).toBe(paths.museInstalled);
    expect(configPathFor('openclaw', paths)).toBeNull();
    expect(configPathFor('unknown', paths)).toBeNull();
    expect(configPathFor('claude-code', null)).toBeNull();

    expect(resolverSourceFor('claude-code', paths, dirs)).toEqual({ claudePlugins: paths.claude });
    expect(resolverSourceFor('codex', paths, dirs)).toEqual({ dirs });
    expect(resolverSourceFor('hermes', paths, dirs)).toEqual({ dirs });
    expect(resolverSourceFor('grok', paths, dirs)).toBeNull();
    expect(resolverSourceFor('muse', paths, dirs)).toBeNull();
    expect(resolverSourceFor('openclaw', paths, dirs)).toBeNull();
    expect(resolverSourceFor('unknown', paths, dirs)).toBeNull();
  });

  test('hooksWiredFor delegates per harness and returns false for hookless or unknown harnesses', () => {
    const root = testDir('hooks-wired');
    const env = makeEnv(root);
    const paths = gskillsPaths(env);

    expect(hooksWiredFor('claude-code', paths)).toBe(false);
    expect(hooksWiredFor('codex', paths)).toBe(false);
    expect(hooksWiredFor('openclaw', paths)).toBe(false);
    expect(hooksWiredFor('grok', paths)).toBe(false);

    claude.writeHooks(paths, process.execPath, paths.gskills);
    expect(hooksWiredFor('claude-code', paths)).toBe(true);
    expect(hooksWiredFor('codex', paths)).toBe(false);
    expect(hooksWiredFor('openclaw', paths)).toBe(false);
    expect(hooksWiredFor('grok', paths)).toBe(false);

    codex.writeHooks(paths, process.execPath, paths.gskills);
    expect(hooksWiredFor('codex', paths)).toBe(true);
  });
});

describe('explicit --harness pre-filtering and formatHarnessUnion', () => {
  test('filterRequestedHarnesses partitions requested and unknown ids and defaults to autoDetect harnesses', () => {
    expect(filterRequestedHarnesses(null)).toEqual({
      requested: ['claude-code', 'codex', 'hermes', 'grok', 'muse', 'gemini'],
      unknown: [],
      explicit: false,
    });
    expect(filterRequestedHarnesses(['claude-code'])).toEqual({
      requested: ['claude-code'],
      unknown: [],
      explicit: true,
    });
    expect(filterRequestedHarnesses(['claude-code', 'claude-code', 'codex'])).toEqual({
      requested: ['claude-code', 'codex'],
      unknown: [],
      explicit: true,
    });
    expect(filterRequestedHarnesses(['claude-code', 'grok', 'muse', 'bogus'])).toEqual({
      requested: ['claude-code', 'grok', 'muse'],
      unknown: ['bogus'],
      explicit: true,
    });
    expect(filterRequestedHarnesses(['grok', 'muse'])).toEqual({
      requested: ['grok', 'muse'],
      unknown: [],
      explicit: true,
    });
  });

  test('detectHarnesses filters explicit --harness before invoking any unrequested CLI detector', () => {
    const root = testDir('detect-prefilter');
    const codexMarker = path.join(root, 'codex-invoked');
    const claudeMarker = path.join(root, 'claude-invoked');
    const grokMarker = path.join(root, 'grok-invoked');
    const museMarker = path.join(root, 'muse-invoked');
    const openclawMarker = path.join(root, 'openclaw-invoked');

    const binClaudeOnly = shimBin(path.join(root, 'a'), {
      claude: 'echo "2.1.337 (Claude Code)"',
      codex: 'touch ' + JSON.stringify(codexMarker) + '; echo "codex-cli 0.174.0"',
      grok: 'touch ' + JSON.stringify(grokMarker) + '; echo "1.0.104 (c886b8920efa)"',
      muse: 'touch ' + JSON.stringify(museMarker) + '; echo "muse 1.4.25"',
      openclaw: 'touch ' + JSON.stringify(openclawMarker) + '; echo "openclaw 1.0.0"',
    });
    const envClaudeOnly = makeEnv(path.join(root, 'env-a'), { PATH: binClaudeOnly + ':/usr/bin:/bin' });
    expect(detectHarnesses(['claude-code'], envClaudeOnly)).toEqual({ 'claude-code': '2.1.337' });
    expect(fs.existsSync(codexMarker)).toBe(false);
    expect(fs.existsSync(grokMarker)).toBe(false);
    expect(fs.existsSync(museMarker)).toBe(false);
    expect(fs.existsSync(openclawMarker)).toBe(false);

    const binCodexOnly = shimBin(path.join(root, 'b'), {
      claude: 'touch ' + JSON.stringify(claudeMarker) + '; echo "2.1.337 (Claude Code)"',
      codex: 'echo "codex-cli 0.174.0"',
    });
    const envCodexOnly = makeEnv(path.join(root, 'env-b'), { PATH: binCodexOnly + ':/usr/bin:/bin' });
    expect(detectHarnesses(['codex'], envCodexOnly)).toEqual({ codex: '0.174.0' });
    expect(fs.existsSync(claudeMarker)).toBe(false);

    const unknownMarker = path.join(root, 'any-invoked');
    const binUnknown = shimBin(path.join(root, 'c'), {
      claude: 'touch ' + JSON.stringify(unknownMarker) + '; echo "2.1.337"',
      codex: 'touch ' + JSON.stringify(unknownMarker) + '; echo "0.174.0"',
    });
    const envUnknown = makeEnv(path.join(root, 'env-c'), { PATH: binUnknown + ':/usr/bin:/bin' });
    expect(() => detectHarnesses(['bogus'], envUnknown)).toThrow('Unknown harness bogus.');
    expect(fs.existsSync(unknownMarker)).toBe(false);

    const binOpenclaw = shimBin(path.join(root, 'd'), {
      openclaw: 'echo "openclaw 1.2.3"',
      claude: 'touch ' + JSON.stringify(unknownMarker) + '; echo "2.1.337"',
    });
    const envOpenclaw = makeEnv(path.join(root, 'env-d'), { PATH: binOpenclaw + ':/usr/bin:/bin' });
    expect(detectHarnesses('openclaw', envOpenclaw)).toEqual({ openclaw: '1.2.3' });
    expect(() => detectHarnesses('openclaw,claude-code', envOpenclaw)).toThrow('OpenClaw installs on its own');
    expect(() => detectHarnesses(['openclaw', 'claude-code'], envUnknown)).toThrow('OpenClaw installs on its own');
    expect(fs.existsSync(unknownMarker)).toBe(false);

    const emptyEnv = makeEnv(path.join(root, 'env-empty'), { PATH: '/nonexistent' });
    expect(() => detectHarnesses(null, emptyEnv)).toThrow('No supported harness (Claude Code, Codex, Hermes Agent, Grok Build, Muse Code, or Gemini CLI) was found on PATH.');
  });

  test('formatHarnessUnion and harnessUnion preserve prior harnesses and deduplicate cleanly', () => {
    expect(harnessUnion(['claude-code'], ['grok'])).toEqual(['claude-code', 'grok']);
    expect(formatHarnessUnion(['claude-code'], ['grok'])).toBe('--harness claude-code,grok');
    expect(formatHarnessUnion(['claude-code', 'codex'], 'muse')).toBe('--harness claude-code,codex,muse');
    expect(formatHarnessUnion(['claude-code', 'grok'], ['grok', 'muse'])).toBe('--harness claude-code,grok,muse');
    expect(formatHarnessUnion({ 'claude-code': { version: '2.1.337' }, codex: { version: '0.174.0' } }, 'grok')).toBe('--harness claude-code,codex,grok');
    expect(formatHarnessUnion('claude-code,codex', 'muse')).toBe('--harness claude-code,codex,muse');
    expect(formatHarnessUnion(null, 'muse')).toBe('--harness muse');
    expect(formatHarnessUnion([], [])).toBe('');
  });
});

describe('anti-ternary check rule (harness-ternary)', () => {
  test('flags binary codex ternaries in lib/install/ and lib/follow/', () => {
    const cases = [
      "const c = h === 'codex' ? codex.CATALOG : claude.CATALOG;",
      "const l = h !== 'codex' ? 'Claude Code' : 'Codex';",
      'const p = "codex" === h ? paths.codexConfig : paths.claudeSettings;',
      "const m = (h === 'codex')\n  ? 'Codex'\n  : 'Claude Code';",
      "const s = `Guard in ${h === 'codex' ? 'Codex' : 'Claude Code'}`;",
      "const src = harness === 'codex' ? { dirs } : { claudePlugins: paths.claude };",
      "const idx = args[0] === 'codex' ? 'Codex' : 'Claude Code';",
      "const call = getHarnessId(req) === 'codex' ? codex.CATALOG : claude.CATALOG;",
      "const revIdx = 'codex' === list[i] ? 'Codex' : 'Claude Code';",
      "const revCall = 'codex' === getId() ? paths.codexConfig : paths.claudeSettings;",
      "const opt = arr[0]?.harness === 'codex' ? 'Codex' : 'Claude Code';",
      "const diffKey = 'codex' === ids['active'] ? 'Codex' : ids['claude'];",
      "const mutIdx = 'codex' === ids[i++] ? 'Codex' : ids[i++];",
    ];
    for (const code of cases) {
      const hits = scanSource(code, 'lib/install/example.mjs');
      expect(hits.length, code).toBe(1);
      expect(hits[0].rule).toBe(RULE_ID);
      expect(hits[0].message).toContain('GSKILLS_CHECK_HARNESS_TERNARY');
    }

    const nestedHits = scanSource("const a = 'codex' === normalize(h === 'codex' ? codex.ID : claude.ID) ? 'Codex' : 'Claude';", 'lib/install/example.mjs');
    expect(nestedHits.length).toBe(2);
  });

  test('allows codex-only additive predicates, identity passthrough, comments, strings, and lib/install/harnesses.mjs', () => {
    const allowed = [
      "const e = { name, ...(h === 'codex' ? { path: p } : {}) };",
      "const e2 = { ...(h === 'codex' && ok ? { path: p } : {}) };",
      "const e3 = { ...(h !== 'codex' ? {} : { gaps: [] }) };",
      "const noSemi = h === 'codex' ? { a: 1 } : {}\nconst y = 2",
      "const withComment = h === 'codex' ? { a: 1 } : {} // no-op",
      "const copyLabel = (state, k) => (k === 'codex' && state?.harnesses?.openclaw ? 'openclaw' : k);",
      "const idxPass = list[0] === 'codex' && ok ? 'openclaw' : list[0];",
      "const idxAdd = { ...(args[0] === 'codex' ? { path: p } : {}) };",
      "if (getId() === 'codex') { const x = ok ? 'a' : 'b'; }",
      "const parenPass = (ids[0]) === 'codex' ? 'Codex' : (ids[0]);",
      "const kwProp = profiles.new.harness === 'codex' ? 'Codex' : profiles.new.harness;",
      "// h === 'codex' ? 'Codex' : 'Claude Code'",
      "/* h !== 'codex' ? 'Claude Code' : 'Codex' */",
      'const msg = "h === \'codex\' ? \'Codex\' : \'Claude Code\'";',
      "const tpl = `h === 'codex' ? 'Codex' : 'Claude Code'`;",
      "if (h === 'codex') { const x = ok ? 'a' : 'b'; }",
      "const a = h === 'codex'\nconst b = other ? 'x' : 'y'",
    ];
    for (const code of allowed) {
      expect(scanSource(code, 'lib/install/example.mjs'), code).toEqual([]);
    }

    const fakeCtx = {
      files: ['lib/install/harnesses.mjs', 'lib/install/bad.mjs', 'lib/follow/bad.mjs', 'test/install/sets.test.mjs'],
      text: () => "const x = h === 'codex' ? 'Codex' : 'Claude Code';",
    };
    const hits = runRule(fakeCtx);
    expect(hits.map((h) => h.path)).toEqual(['lib/install/bad.mjs', 'lib/follow/bad.mjs']);
  });

  test('repository passes the registered harness-ternary check with zero findings', () => {
    const res = check(REPO, { only: [RULE_ID] });
    expect(res.findings).toEqual([]);
  });
});
