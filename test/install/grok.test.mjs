import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(60_000);
import fs from 'node:fs';
import path from 'node:path';
import { gskillsPaths, readJson } from '../../lib/install/util.mjs';
import { parseGrokConfig, pruneGrokPluginConfig } from '../../lib/install/grok.mjs';
import { buildPluginBundle, installedPackageDigest } from '../../lib/install/plugin-bundle.mjs';
import { pluginInputs, refreshPluginHosts } from '../../lib/install/plugin-host.mjs';
import {
  ALL_HARNESS_BINS,
  bun,
  commitAll,
  filteredPath,
  gskills,
  install,
  jsonError,
  makeEnv,
  makeSource,
  REPO,
  run,
  shimBin,
  testDir,
} from './helpers.mjs';

const GROK_STANDIN = path.join(REPO, 'test', 'install', 'stand-ins', 'grok.mjs');
const CLAUDE_STANDIN = path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs');

function makeStandaloneSource(root, fixture = 'skills-v1', opts = {}) {
  const src = makeSource(root, fixture, opts);
  const skills = {};
  for (const ent of fs.readdirSync(path.join(src, 'skills'), { withFileTypes: true })) {
    if (ent.isDirectory()) skills[ent.name] = { brain_mode: 'none' };
  }
  fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ skills }, null, 2) + '\n');
  return src;
}

function makeGrokShim(root, name = 'bin') {
  return shimBin(path.join(root, name), {
    grok: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(GROK_STANDIN) + ' "$@"',
  });
}

function makeClaudeAndGrokShim(root, name = 'bin-cg') {
  return shimBin(path.join(root, name), {
    claude: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(CLAUDE_STANDIN) + ' "$@"',
    grok: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(GROK_STANDIN) + ' "$@"',
  });
}

function grokEnv(root, binDir, extra = {}) {
  const basePath = filteredPath(process.env.PATH || '', ALL_HARNESS_BINS);
  return makeEnv(root, { PATH: (binDir ? binDir + ':' : '') + basePath, ...extra });
}

describe('Grok Build config parser', () => {
  test('inline, quoted and dotted tables select the same Grok settings', () => {
    const inline = 'skills = { paths = ["/a,b", "/c"] }\nplugins = { enabled = ["other"], disabled = ["gsk"] }\ncompat = { "claude" = { hooks = false, skills = true } }';
    expect(parseGrokConfig(inline)).toEqual(parseGrokConfig('[skills]\npaths=["/a,b", "/c"]\n[plugins]\nenabled=["other"]\ndisabled=["gsk"]\n[compat.claude]\nhooks=false\nskills=true'));
  });
  test('parses [skills] paths, [plugins] enabled/disabled, and [compat.claude] flags and fails on malformed TOML', () => {
    const ok = parseGrokConfig([
      '[skills]',
      'paths = ["~/my-skills", "/opt/shared/skills"]',
      '',
      '[plugins]',
      'enabled = ["gsk", "other"]',
      'disabled = ["old-one"]',
      '',
      '[compat.claude]',
      'hooks = false',
      'skills = true',
    ].join('\n'));
    expect(ok.ok).toBe(true);
    expect(ok.skillsPaths).toEqual(['~/my-skills', '/opt/shared/skills']);
    expect(ok.pluginsEnabled).toEqual(['gsk', 'other']);
    expect(ok.pluginsDisabled).toEqual(['old-one']);
    expect(ok.compatClaudeHooks).toBe(false);
    expect(ok.compatClaudeSkills).toBe(true);

    // Quoted table headers, quoted keys, and triple-quoted multiline strings.
    const complex = parseGrokConfig([
      '[meta."a.b"]',
      'note = """',
      '[plugins]',
      'disabled = ["gsk"]',
      '"""',
      "raw_note = '''",
      'enabled = ["fake"]',
      "'''",
      '',
      '[plugins]',
      '"enabled" = ["gsk"]',
      "'disabled' = []",
    ].join('\n'));
    expect(complex.ok).toBe(true);
    expect(complex.pluginsEnabled).toEqual(['gsk']);
    expect(complex.pluginsDisabled).toEqual([]);

    const bad = parseGrokConfig('[plugins\nenabled = ["gsk"');
    expect(bad.ok).toBe(false);
  });
});

describe('Grok Build plugin-host lifecycle', () => {
  test.each(['install', 'gskills'])('%s rollback restores both mine history and a detached, edited Grok package', (entry) => {
    const root = testDir('grok-rollback-with-history'), env = grokEnv(root, makeClaudeAndGrokShim(root));
    const paths = gskillsPaths(env), v1 = makeStandaloneSource(root), v2 = makeStandaloneSource(root, 'skills-v2');
    expect(install(v1, ['--harness', 'claude-code,grok', '--yes'], env).status).toBe(0);
    const name = 'fixture-plain-helper', mine = path.join(paths.skills, name, 'SKILL.md');
    fs.writeFileSync(mine, fs.readFileSync(mine, 'utf8').replace('Format a table when asked.', 'Format a table when asked, in my own words.'));
    expect(gskills(['mine', 'save', name], env).status).toBe(0);
    const live = () => path.join(readJson(paths.state).harnesses.grok.installed_path, 'skills/fixture-recall-first/SKILL.md');
    fs.appendFileSync(live(), '\nOnly in the loaded Grok copy.\n');
    const narrow = install(v2, ['--harness', 'claude-code', '--keep-mine', '--yes'], env);
    expect(narrow.status, narrow.out).toBe(0);
    const j = readJson(paths.journal);
    expect(j.plugin_hosts.grok.detached).toBe(true);
    expect(j.mine.pending.map((p) => p.skill)).toContain(name);
    const rb = entry === 'install' ? install(v2, ['--rollback'], env) : gskills(['rollback'], env);
    expect(rb.status, rb.out).toBe(0);
    expect(fs.readFileSync(live(), 'utf8')).toContain('Only in the loaded Grok copy.');
  });

  test('install repairs an owned Grok registration whose cached package was deleted', () => {
    const root = testDir('grok-repair-cache'), env = grokEnv(root, makeGrokShim(root));
    const paths = gskillsPaths(env), src = makeStandaloneSource(root), args = ['--harness', 'grok', '--yes'];
    expect(install(src, args, env).status).toBe(0);
    fs.rmSync(readJson(paths.state).harnesses.grok.installed_path, { recursive: true });
    const repair = install(src, args, env);
    expect(repair.status, repair.out).toBe(0);
    expect(gskills(['doctor'], env).status).toBe(0);
  });

  test('uninstall uses the original root, saves live-only changes and keeps sibling files', () => {
    const root = testDir('grok-remove-edits'), src = makeStandaloneSource(root);
    const env = grokEnv(root, makeGrokShim(root)), paths = gskillsPaths(env);
    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);
    const rec = readJson(paths.state).harnesses.grok;
    const edit = 'skills/fixture-plain-helper/SKILL.md';
    fs.appendFileSync(path.join(rec.installed_path, edit), '\nOnly in host\n');
    const sibling = path.join(path.dirname(rec.source_path), 'my-note');
    fs.writeFileSync(sibling, 'not a plugin');
    const remove = gskills(['uninstall', '--yes'], { ...env, GROK_HOME: path.join(root, 'other') });
    expect(remove.status, remove.out).toBe(0);
    const kept = fs.readdirSync(paths.home).find((d) => d.startsWith('gskills-kept-'));
    expect(fs.readFileSync(path.join(paths.home, kept, 'installed-grok', edit), 'utf8')).toContain('Only in host');
    expect(fs.existsSync(rec.installed_path)).toBe(false);
    expect(fs.readFileSync(sibling, 'utf8')).toBe('not a plugin');
  });

  test('narrow and roll back keep live bytes rather than the unedited staged copy', () => {
    const root = testDir('grok-narrow-edit'), src = makeStandaloneSource(root);
    const env = grokEnv(root, makeClaudeAndGrokShim(root)), paths = gskillsPaths(env);
    expect(install(src, ['--harness', 'claude-code,grok', '--yes'], env).status).toBe(0);
    const edit = 'skills/fixture-plain-helper/SKILL.md';
    fs.appendFileSync(path.join(readJson(paths.state).harnesses.grok.installed_path, edit), '\nOnly in host\n');
    const narrow = install(src, ['--harness', 'claude-code', '--keep-mine', '--yes'], env);
    expect(narrow.status, narrow.out).toBe(0);
    expect(fs.readFileSync(path.join(paths.gskills, edit), 'utf8')).toContain('Only in host');
    const rb = install(src, ['--rollback'], env);
    expect(rb.status, rb.out).toBe(0);
    expect(fs.readFileSync(path.join(readJson(paths.state).harnesses.grok.installed_path, edit), 'utf8')).toContain('Only in host');
  });

  test('mine preview and no-op leave the live package untouched; untrack unloads a linked skill', () => {
    const root = testDir('grok-mine-noop'), src = makeStandaloneSource(root);
    const env = grokEnv(root, makeGrokShim(root)), paths = gskillsPaths(env);
    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);
    const name = 'fixture-plain-helper', md = path.join(paths.skills, name, 'SKILL.md');
    fs.appendFileSync(md, '\nsaved edit\n');
    expect(gskills(['mine', 'save', name], env).status).toBe(0);
    const before = readJson(paths.state).harnesses.grok;
    fs.appendFileSync(md, '\nnot saved yet\n');
    expect(gskills(['mine', 'forget', name, '--dry-run'], env).status).toBe(0);
    expect(gskills(['mine', 'status'], env).status).toBe(0);
    expect(installedPackageDigest(before.installed_path)).toBe(before.package_digest);
    const personal = path.join(root, 'external');
    fs.mkdirSync(path.join(personal, 'local-skill'), { recursive: true });
    fs.writeFileSync(path.join(personal, 'local-skill', 'SKILL.md'), '---\nname: local-skill\ndescription: A linked skill.\n---\nHi\n');
    const link = gskills(['mine', 'link', personal, '--load', '--json'], env);
    expect(link.status, link.out).toBe(0);
    const id = JSON.parse(link.stdout).source_id;
    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);
    expect(readJson(paths.state).harnesses.grok.skill_digests['local-skill']).toBeTruthy();
    const untrack = gskills(['mine', 'untrack', id], env);
    expect(untrack.status, untrack.out).toBe(0);
    expect(readJson(paths.state).harnesses.grok.skill_digests['local-skill']).toBeUndefined();
  });

  test('saved personal edits survive keep-mine and personal collisions stay excluded after refresh', () => {
    const root = testDir('grok-personal-edits'), src = makeStandaloneSource(root);
    const env = grokEnv(root, makeGrokShim(root)), paths = gskillsPaths(env);
    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);
    const name = 'personal-note', rel = path.join('skills', name, 'SKILL.md');
    const copy = path.join(paths.gskills, rel);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, '---\nname: personal-note\ndescription: A personal note.\n---\nHello\n');
    expect(gskills(['mine', 'save', name], env).status).toBe(0);
    fs.appendFileSync(path.join(readJson(paths.state).harnesses.grok.installed_path, rel), '\nEdited in host\n');
    const keep = install(src, ['--harness', 'grok', '--keep-mine', '--yes'], env);
    expect(keep.status, keep.out).toBe(0);
    expect(fs.readFileSync(copy, 'utf8')).toContain('Edited in host');
    fs.mkdirSync(path.join(paths.grokSkills, name), { recursive: true });
    fs.copyFileSync(copy, path.join(paths.grokSkills, name, 'SKILL.md'));
    const save = gskills(['mine', 'save', name], env);
    expect(save.status, save.out).toBe(0);
    expect(readJson(paths.state).harnesses.grok.skill_digests[name]).toBeUndefined();
    const check = gskills(['doctor', '--json'], env);
    expect(check.status, check.out).toBe(0);
  });

  test.each(['claude-code', 'grok'])('take-upstream never replaces a personal skill edited in %s', (harness) => {
    const root = testDir('personal-without-upstream'), src = makeStandaloneSource(root);
    const env = grokEnv(root, makeClaudeAndGrokShim(root)), paths = gskillsPaths(env);
    const flags = ['--harness', harness, '--yes'];
    expect(install(src, flags, env).status).toBe(0);
    const name = 'my-notes', rel = path.join('skills', name, 'SKILL.md');
    const canonical = path.join(paths.gskills, rel);
    fs.mkdirSync(path.dirname(canonical), { recursive: true });
    fs.writeFileSync(canonical, '---\nname: my-notes\ndescription: Take notes.\n---\nFirst draft\n');
    expect(gskills(['mine', 'save', name], env).status).toBe(0);
    expect(install(src, flags, env).status).toBe(0);
    expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);
    const loaded = () => path.join(harness === 'grok' ? readJson(paths.state).harnesses.grok.installed_path : path.join(paths.marketplace, 'plugins', 'gsk'), rel);
    fs.appendFileSync(loaded(), 'Only in my loaded copy\n');
    const again = install(src, [...flags, '--take-upstream'], env);
    expect(again.status, again.out).toBe(0);
    expect(fs.readFileSync(canonical, 'utf8')).toContain('Only in my loaded copy');
    if (harness === 'claude-code') {
      expect(gskills(['mine', 'save', name], env).status).toBe(0);
      expect(install(src, flags, env).status).toBe(0);
    }
    expect(fs.readFileSync(loaded(), 'utf8')).toContain('Only in my loaded copy');
  });

  test('Codex replacement uses the set-aside release bytes for each other plugin host', () => {
    const root = testDir('grok-source-resolution'), env = grokEnv(root, null), paths = gskillsPaths(env);
    const name = 'note', src = path.join(paths.gskills, 'follow', 'replaced', name);
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'SKILL.md'), 'release copy');
    const state = { skills: { note: {} }, follow_overrides: { note: { source: 'test' } }, gskills_version: '1.0.0' };
    for (const harness of ['grok', 'muse']) {
      const inputs = pluginInputs(paths, state, harness, env);
      const bundle = buildPluginBundle(paths, { harness, ...inputs });
      expect(fs.readFileSync(path.join(bundle.dir, 'skills', name, 'SKILL.md'), 'utf8')).toBe('release copy');
    }
  });

  test('stage refuses linked parents and cycles; digest includes files outside skills/', () => {
    const root = testDir('grok-stage-boundaries'), paths = gskillsPaths(grokEnv(root, null));
    const skills = path.join(paths.skills, 'example'), outside = path.join(root, 'other');
    fs.mkdirSync(skills, { recursive: true });
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, paths.plugins);
    const build = () => buildPluginBundle(paths, { harness: 'grok', names: ['example'], version: '1' });
    expect(build).toThrow(/symbolic link/);
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.unlinkSync(paths.plugins);
    fs.symlinkSync('.', path.join(skills, 'loop'));
    expect(build).toThrow(/loop/);
    fs.unlinkSync(path.join(skills, 'loop'));
    const { dir, packageDigest } = build();
    fs.writeFileSync(path.join(dir, '.mcp.json'), '{}');
    expect(installedPackageDigest(dir)).not.toBe(packageDigest);
    fs.rmSync(path.join(dir, '.mcp.json'));
    fs.mkdirSync(path.join(dir, 'hooks'));
    expect(installedPackageDigest(dir)).not.toBe(packageDigest);
  });

  test('preview refuses a foreign plugin before journal writes, and skipping the last host never auto-enrolls another', () => {
    const root = testDir('grok-ownership-preview'), src = makeStandaloneSource(root);
    const bin = makeClaudeAndGrokShim(root), env = grokEnv(root, bin), paths = gskillsPaths(env);
    const foreign = path.join(root, 'foreign');
    fs.mkdirSync(path.join(foreign, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(foreign, '.claude-plugin', 'plugin.json'), '{"name":"gsk","version":"1"}');
    expect(run(path.join(bin, 'grok'), ['plugin', 'install', foreign, '--trust'], env).status).toBe(0);
    for (const flags of [['--dry-run'], []]) {
      expect(jsonError(install(src, ['--harness', 'grok', '--yes', '--json', ...flags], env)).code).toBe('GSKILLS_PLUGIN_CONFLICT');
      expect(fs.existsSync(paths.journal)).toBe(false);
    }
    expect(install(src, ['--harness', 'claude-code', '--yes'], env).status).toBe(0);
    expect(jsonError(install(src, ['--skip-harness', 'claude-code', '--yes', '--json'], env)).code).toBe('GSKILLS_USAGE');
    expect(Object.keys(readJson(paths.state).harnesses)).toEqual(['claude-code']);
  });
  test('fresh --harness grok installs isolated local bundle with --trust, zero ~/.agents/skills writes, intact lib/ imports, and zero-subprocess status', () => {
    const root = testDir('grok-fresh');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGrokShim(root);
    const logFile = path.join(root, 'grok-calls.log');
    const env = grokEnv(root, bin, { FAKE_GROK_LOG: logFile });
    const paths = gskillsPaths(env);

    const dry = install(src, ['--harness', 'grok', '--dry-run', '--yes'], env);
    expect(dry.status).toBe(0);
    expect(dry.out).toContain('--trust');
    expect(dry.out).toContain('Level 0');
    expect(fs.existsSync(paths.grokPluginRegistry)).toBe(false);

    const r = install(src, ['--harness', 'grok', '--yes'], env);
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(paths.home, '.agents', 'skills'))).toBe(false);
    expect(fs.existsSync(path.join(paths.gskills, 'plugins', 'grok', 'gsk', '.claude-plugin', 'plugin.json'))).toBe(true);

    const state = readJson(paths.state);
    expect(state.harnesses.grok.status).toBe('active');
    expect(state.harnesses.grok.version).toBe('1.0.104');
    expect(fs.existsSync(path.join(state.harnesses.grok.installed_path, 'lib'))).toBe(true);
    expect(fs.existsSync(path.join(state.harnesses.grok.installed_path, 'config'))).toBe(true);
    expect(fs.existsSync(path.join(state.harnesses.grok.installed_path, 'skills', 'fixture-plain-helper', 'SKILL.md'))).toBe(true);

    // Clear invocation log and prove gskills status makes ZERO subprocess calls to grok.
    fs.writeFileSync(logFile, '');
    const st = gskills(['status', '--json'], env);
    expect(st.status).toBe(0);
    const stDoc = JSON.parse(st.stdout);
    expect(fs.readFileSync(logFile, 'utf8')).toBe('');
    expect(stDoc.harnesses.grok.effective_level).toBe(0);
    expect(stDoc.harnesses.grok.status).toBe('active');
    expect(stDoc.harnesses.grok.stale).toBe(false);
    expect(stDoc.harnesses.grok.guard.state).toBe('not_applied');

    // Doctor invokes grok inspect --json and verifies package digest.
    const doc = gskills(['doctor', '--json'], env);
    expect(doc.status).toBe(0);
    const docJson = JSON.parse(doc.stdout).doctor;
    expect(docJson.status).toBe('ok');
    expect(docJson.plugin_hosts.grok.status).toBe('ok');
    expect(fs.readFileSync(logFile, 'utf8')).toContain('"inspect"');
  });

  test('fresh auto-detect installs grok (respecting --skip-harness); rerun without --harness preserves prior harnesses and offers union', () => {
    const root = testDir('grok-autodetect');
    const src = makeStandaloneSource(root, 'skills-v1');
    const binBoth = makeClaudeAndGrokShim(root, 'bin-both');
    const binClaudeOnly = shimBin(path.join(root, 'bin-c'), {
      claude: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(CLAUDE_STANDIN) + ' "$@"',
    });

    // 1. Fresh install with --skip-harness grok skips grok cleanly.
    const envSkip = grokEnv(path.join(root, 'skip'), binBoth);
    const rSkip = install(src, ['--skip-harness', 'grok', '--yes'], envSkip);
    expect(rSkip.status).toBe(0);
    const stSkip = readJson(gskillsPaths(envSkip).state);
    expect(Object.keys(stSkip.harnesses)).toEqual(['claude-code']);

    // 2. Fresh install with Claude only, then grok appears on PATH before upgrade without --harness:
    //    priorState.harnesses is preserved (grok NOT silently added) and union command is printed.
    const envRerun = grokEnv(path.join(root, 'rerun'), binClaudeOnly);
    expect(install(src, ['--yes'], envRerun).status).toBe(0);
    const envRerunWithGrok = { ...envRerun, PATH: binBoth + ':' + filteredPath(process.env.PATH || '', ALL_HARNESS_BINS) };
    const rUp = install(src, ['--yes'], envRerunWithGrok);
    expect(rUp.status).toBe(0);
    expect(rUp.out).toContain('--harness claude-code,grok');
    const stUp = readJson(gskillsPaths(envRerun).state);
    expect(Object.keys(stUp.harnesses)).toEqual(['claude-code']);
  });

  test('soft-fails auto-detected grok alongside claude-code, hard-fails explicit --harness grok, and exits non-zero when 0 harnesses end usable', () => {
    const root = testDir('grok-softfail');
    const src = makeStandaloneSource(root, 'skills-v1');
    const binBoth = makeClaudeAndGrokShim(root, 'bin-both');
    const binGrokOnly = makeGrokShim(root, 'bin-g');

    // Auto-detected alongside Claude: Claude succeeds, Grok recorded as failed (no GSKILLS_PARTIAL_INSTALL).
    const envSoft = grokEnv(path.join(root, 'soft'), binBoth, { FAKE_GROK_FAIL: 'install' });
    const rSoft = install(src, ['--yes'], envSoft);
    expect(rSoft.status).toBe(0);
    const stSoft = readJson(gskillsPaths(envSoft).state);
    expect(stSoft.harnesses['claude-code']).toBeTruthy();
    expect(stSoft.harnesses.grok.status).toBe('failed');
    expect(stSoft.harnesses.grok.code).toBe('GSKILLS_PLUGIN_INSTALL_FAILED');
    expect(fs.existsSync(gskillsPaths(envSoft).journal)).toBe(true);
    expect(readJson(gskillsPaths(envSoft).journal).status).toBe('complete');

    // Explicit --harness grok hard-fails with GSKILLS_PLUGIN_INSTALL_FAILED.
    const envHard = grokEnv(path.join(root, 'hard'), binGrokOnly, { FAKE_GROK_FAIL: 'install' });
    const rHard = install(src, ['--harness', 'grok', '--yes', '--json'], envHard);
    expect(rHard.status).toBe(1);
    expect(jsonError(rHard).code).toBe('GSKILLS_PLUGIN_INSTALL_FAILED');

    // Auto-detect when ONLY grok is present and fails -> 0 usable harnesses -> non-zero exit!
    const envZero = grokEnv(path.join(root, 'zero'), binGrokOnly, { FAKE_GROK_FAIL: 'install' });
    const rZero = install(src, ['--yes', '--json'], envZero);
    expect(rZero.status).not.toBe(0);
    expect(jsonError(rZero).code).toBe('GSKILLS_PLUGIN_INSTALL_FAILED');
  });

  test('refuses foreign gsk plugin (GSKILLS_PLUGIN_CONFLICT) including across different GSKILLS_HOME roots', () => {
    const root = testDir('grok-foreign');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    // Pre-install a foreign gsk plugin from /tmp/someone-else/gsk.
    const foreignDir = path.join(root, 'foreign-gsk');
    fs.mkdirSync(path.join(foreignDir, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(foreignDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'gsk', version: '9.9.9' }));
    const pre = run(path.join(bin, 'grok'), ['plugin', 'install', foreignDir, '--trust'], env);
    expect(pre.status).toBe(0);

    const r = install(src, ['--harness', 'grok', '--yes', '--json'], env);
    expect(r.status).toBe(1);
    const err = jsonError(r);
    expect(err.code).toBe('GSKILLS_PLUGIN_CONFLICT');
    expect(err.message).toContain(foreignDir);

    // Foreign registry entry must remain untouched.
    const reg = readJson(paths.grokPluginRegistry);
    const entry = Object.values(reg.repos)[0];
    expect(entry.kind.source_path).toBe(foreignDir);
  });

  test('works around Grok 1.0.104 stale plugin update bug via owned reinstall while preserving user plugin disablement', () => {
    const root = testDir('grok-stale-update');
    const src1 = makeStandaloneSource(root, 'skills-v1', { name: 'v1' });
    const src2 = makeStandaloneSource(root, 'skills-v2', { name: 'v2' });
    const bin = makeGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(src1, ['--harness', 'grok', '--yes'], env).status).toBe(0);
    // User intentionally disables gsk in Grok.
    expect(run(path.join(bin, 'grok'), ['plugin', 'disable', 'gsk'], env).status).toBe(0);

    // Upgrade to v2: stand-in reproduces Grok 1.0.104 "local symlink, already live" bug on update.
    // gskills must detect stale digest, run uninstall + install --trust, refresh files, AND re-apply disable!
    const up = install(src2, ['--harness', 'grok', '--yes'], env);
    expect(up.status).toBe(0);

    const st = readJson(paths.state);
    const installedSkills = fs.readdirSync(path.join(st.harnesses.grok.installed_path, 'skills')).sort();
    expect(installedSkills).toContain('fixture-new-in-v2');
    const cfg = parseGrokConfig(fs.readFileSync(paths.grokConfig, 'utf8'));
    expect(cfg.pluginsDisabled).toContain('gsk');

    // Doctor recognizes matching digest with disabled status (not mismatch).
    const doc = gskills(['doctor', '--json'], env);
    expect(doc.status).toBe(0);
    const dj = JSON.parse(doc.stdout).doctor;
    expect(dj.plugin_hosts.grok.status).toBe('disabled');
  });

  test('detects user edits inside Grok installed plugin copy (GSKILLS_PLUGIN_EDIT_CONFLICT)', () => {
    const root = testDir('grok-edit-conflict');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);
    const st = readJson(paths.state);

    // Edit fixture-plain-helper differently in ~/.gskills/skills and Grok's installed plugin copy.
    fs.appendFileSync(path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md'), '\n<!-- home edit -->\n');
    fs.appendFileSync(path.join(st.harnesses.grok.installed_path, 'skills', 'fixture-plain-helper', 'SKILL.md'), '\n<!-- grok edit -->\n');

    const r = install(src, ['--harness', 'grok', '--yes', '--json'], env);
    expect(r.status).toBe(3);
    expect(jsonError(r).code).toBe('GSKILLS_PLUGIN_EDIT_CONFLICT');
  });

  test('delta-only rollback removes gsk cleanly while preserving a concurrently installed second plugin', () => {
    const root = testDir('grok-rollback');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);

    // User installs an unrelated second plugin after gskills installed.
    const otherDir = path.join(root, 'other-plugin');
    fs.mkdirSync(path.join(otherDir, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(otherDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'other-plugin', version: '1.0.0' }));
    expect(run(path.join(bin, 'grok'), ['plugin', 'install', otherDir, '--trust'], env).status).toBe(0);

    const rb = gskills(['rollback'], env);
    expect(rb.status).toBe(0);

    const reg = readJson(paths.grokPluginRegistry);
    const allPlugins = Object.values(reg.repos).flatMap((r) => Object.keys(r.plugins ?? {}));
    expect(allPlugins).not.toContain('gsk');
    expect(allPlugins).toContain('other-plugin');
  });

  test('asymmetric per-host left_out collisions isolate Grok personal skill without dropping it from Claude Code', () => {
    const root = testDir('grok-asymmetric');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeClaudeAndGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    // User has a personal fixture-plain-helper skill ONLY in ~/.grok/skills/.
    fs.mkdirSync(path.join(paths.grokSkills, 'fixture-plain-helper'), { recursive: true });
    fs.writeFileSync(path.join(paths.grokSkills, 'fixture-plain-helper', 'SKILL.md'), '---\nname: fixture-plain-helper\ndescription: user grok skill\n---\n');

    const r = install(src, ['--harness', 'claude-code,grok', '--yes'], env);
    expect(r.status).toBe(0);

    const st = readJson(paths.state);
    const grokSkillDirs = fs.readdirSync(path.join(st.harnesses.grok.installed_path, 'skills'));
    const claudeSkillDirs = fs.readdirSync(path.join(paths.marketplace, 'plugins', 'gsk', 'skills'));
    expect(grokSkillDirs).not.toContain('fixture-plain-helper');
    expect(grokSkillDirs).toContain('fixture-recall-first');
    expect(claudeSkillDirs).toContain('fixture-plain-helper');
    expect(claudeSkillDirs).toContain('fixture-recall-first');

    // Status notes Claude hooks inherited on co-install at level 2.
    const lvl = gskills(['level', '2'], env);
    expect(lvl.status).toBe(0);
    const stDoc = JSON.parse(gskills(['status', '--json'], env).stdout);
    expect(stDoc.harnesses.grok.claude_hooks_inherited).toBe(true);
    expect(stDoc.harnesses.grok.effective_level).toBe(0);
  });

  test('dereferences allowed mine-linked skills, refuses escaping symlinks, and refreshes Grok plugin on Day-2 mine save', () => {
    const root = testDir('grok-mine-refresh');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);

    // 1. Day-2 refresh via mine save: edit a skill in ~/.gskills/skills and run gskills mine save -> Grok installed copy updates!
    fs.appendFileSync(path.join(paths.skills, 'fixture-recall-first', 'SKILL.md'), '\nhello day2 save\n');
    const saved = gskills(['mine', 'save', 'fixture-recall-first'], env);
    expect(saved.status).toBe(0);
    const stAfterSave = readJson(paths.state);
    expect(fs.readFileSync(path.join(stAfterSave.harnesses.grok.installed_path, 'skills', 'fixture-recall-first', 'SKILL.md'), 'utf8')).toContain('hello day2 save');

    // 2. Allowed mine-linked skill via "gskills mine link <folder> --load" dereferences into regular files in Grok's bundle!
    const linkedRoot = path.join(paths.home, 'my-linked-repo');
    fs.mkdirSync(path.join(linkedRoot, 'my-custom-skill'), { recursive: true });
    fs.writeFileSync(path.join(linkedRoot, 'my-custom-skill', 'SKILL.md'), '---\nname: my-custom-skill\ndescription: custom linked skill\n---\nhello linked\n');
    const linkedRes = gskills(['mine', 'link', linkedRoot, '--load'], env);
    expect(linkedRes.status).toBe(0);
    expect(fs.lstatSync(path.join(paths.skills, 'my-custom-skill')).isSymbolicLink()).toBe(true);
    const st = readJson(paths.state);
    const grokSkillDir = path.join(st.harnesses.grok.installed_path, 'skills', 'my-custom-skill');
    expect(fs.existsSync(grokSkillDir)).toBe(true);
    expect(fs.lstatSync(grokSkillDir).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(grokSkillDir, 'SKILL.md'), 'utf8')).toContain('hello linked');

    // Escaping symlink outside allowed roots must fail bundle build cleanly.
    const escapeTarget = path.join(path.dirname(root), 'outside-' + path.basename(root));
    fs.mkdirSync(escapeTarget, { recursive: true });
    fs.writeFileSync(path.join(escapeTarget, 'SKILL.md'), '---\nname: fixture-plain-helper\ndescription: outside\n---\n');
    fs.rmSync(path.join(paths.skills, 'fixture-plain-helper'), { recursive: true, force: true });
    fs.symlinkSync(escapeTarget, path.join(paths.skills, 'fixture-plain-helper'));
    try {
      const bad = install(src, ['--harness', 'grok', '--keep-mine', '--yes', '--json'], env);
      expect(bad.status).not.toBe(0);
      expect(jsonError(bad).code).toBe('GSKILLS_PLUGIN_INSTALL_FAILED');
    } finally {
      fs.rmSync(escapeTarget, { recursive: true, force: true });
    }
  });

  test('check --installed scans ~/.grok/skills, custom [skills] paths, owned plugins (bundled: true), and flags unreadable config.toml', () => {
    const root = testDir('grok-check-installed');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);

    // Add a custom skill directory in [skills] paths in config.toml.
    const extraDir = path.join(paths.home, 'custom-grok-skills');
    fs.mkdirSync(path.join(extraDir, 'custom-one'), { recursive: true });
    fs.writeFileSync(path.join(extraDir, 'custom-one', 'SKILL.md'), '---\nname: custom-one\ndescription: custom grok skill\n---\nSafe text.\n');
    fs.appendFileSync(paths.grokConfig, '\n[skills]\npaths = [' + JSON.stringify(extraDir) + ']\n');

    const chk = gskills(['check', '--installed', '--json'], env);
    expect(chk.status).toBe(0);
    const doc = JSON.parse(chk.stdout);
    expect(doc.complete).toBe(true);
    expect(doc.skills.some((s) => s.harness === 'grok' && s.scope === 'config' && s.name === 'custom-one')).toBe(true);
    expect(doc.skills.some((s) => s.harness === 'grok' && s.scope.startsWith('plugin gsk') && s.name === 'fixture-plain-helper' && s.bundled === true)).toBe(true);

    // Corrupt config.toml -> scan must report complete: false and exit 8!
    fs.writeFileSync(paths.grokConfig, '[skills\npaths = ["broken');
    const chkBad = gskills(['check', '--installed', '--json'], env);
    expect(chkBad.status).toBe(8);
    const badDoc = JSON.parse(chkBad.stdout);
    expect(badDoc.complete).toBe(false);
    expect(badDoc.roots.unreadable.some((u) => u.dir === paths.grokConfig)).toBe(true);
  });

  test('doctor warns on untested Grok version and detects tampered installed copy', () => {
    const root = testDir('grok-doctor');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);

    const envFuture = { ...env, FAKE_GROK_VERSION: '2.0.0' };
    const docFuture = gskills(['doctor', '--json'], envFuture);
    expect(docFuture.status).toBe(0);
    const df = JSON.parse(docFuture.stdout).doctor;
    expect(df.plugin_hosts.grok.warnings.some((w) => w.code === 'untested_version')).toBe(true);

    // Tamper with installed plugin copy -> doctor returns mismatch (exit 1).
    const st = readJson(paths.state);
    fs.appendFileSync(path.join(st.harnesses.grok.installed_path, 'skills', 'fixture-plain-helper', 'SKILL.md'), '\ntampered\n');
    const docBad = gskills(['doctor', '--json'], env);
    expect(docBad.status).toBe(1);
    const db = JSON.parse(docBad.stdout).doctor;
    expect(db.status).toBe('mismatch');
    expect(db.plugin_hosts.grok.status).toBe('mismatch');
  });

  test('missing grok CLI routes uninstall into deferredHarnesses and completes cleanly once CLI returns', () => {
    const root = testDir('grok-deferred-uninstall');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);
    const st = readJson(paths.state);
    const installedPath = st.harnesses.grok.installed_path;

    // Remove grok from PATH and run gskills uninstall --yes -> must exit 1, keep ownership in state.json, and print leftover path.
    const envNoGrok = grokEnv(root, '');
    const u1 = gskills(['uninstall', '--yes'], envNoGrok);
    expect(u1.status).toBe(1);
    expect(u1.out).toContain(installedPath);
    expect(u1.out).toContain('grok');
    expect(fs.existsSync(paths.state)).toBe(true);
    expect(readJson(paths.state).harnesses.grok).toBeTruthy();

    // Put grok back on PATH -> gskills uninstall --yes cleans up completely and exits 0.
    const u2 = gskills(['uninstall', '--yes'], env);
    expect(u2.status).toBe(0);
    expect(fs.existsSync(installedPath)).toBe(false);
    expect(fs.existsSync(paths.state)).toBe(false);
  });

  test('narrowing --harness drops grok (or records pending_detach if CLI is missing) and removing claude-code keeps grok bundle intact', () => {
    const root = testDir('grok-drop');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeClaudeAndGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(src, ['--harness', 'claude-code,grok', '--yes'], env).status).toBe(0);

    // Narrow to grok only -> grok bundle stays intact even if claude-marketplace is removed.
    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);
    fs.rmSync(paths.marketplace, { recursive: true, force: true });
    const doc = gskills(['doctor', '--json'], env);
    expect(doc.status).toBe(0);
    expect(JSON.parse(doc.stdout).doctor.plugin_hosts.grok.status).toBe('ok');

    // Re-add claude-code, then narrow to claude-code while grok CLI is absent -> pending_detach.grok recorded!
    expect(install(src, ['--harness', 'claude-code,grok', '--yes'], env).status).toBe(0);
    const binClaudeOnly = shimBin(path.join(root, 'bin-only-c'), {
      claude: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(CLAUDE_STANDIN) + ' "$@"',
    });
    const envNoGrok = grokEnv(root, binClaudeOnly);
    const rNarrow = install(src, ['--harness', 'claude-code', '--yes'], envNoGrok);
    expect(rNarrow.status).toBe(0);
    const stAfter = readJson(paths.state);
    expect(stAfter.harnesses.grok).toBeUndefined();
    expect(stAfter.pending_detach?.grok).toBeTruthy();
  });

  test('doctor flags a Grok bundle that is stale, unrecorded, or behind the installed skills', () => {
    const root = testDir('grok-doctor-drift');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);
    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);
    expect(gskills(['doctor', '--json'], env).status).toBe(0);
    const st = readJson(paths.state);
    const host = (doc) => JSON.parse(doc.stdout).doctor.plugin_hosts.grok;

    fs.writeFileSync(paths.state, JSON.stringify({ ...st, harnesses: { ...st.harnesses, grok: { ...st.harnesses.grok, stale: true, stale_reason: 'refresh failed' } } }));
    const stale = gskills(['doctor', '--json'], env);
    expect(stale.status).toBe(1);
    expect(host(stale).status).toBe('mismatch');

    fs.writeFileSync(paths.state, JSON.stringify({ ...st, harnesses: { ...st.harnesses, grok: { ...st.harnesses.grok, package_digest: null } } }));
    expect(host(gskills(['doctor', '--json'], env)).status).toBe('mismatch');

    fs.writeFileSync(paths.state, JSON.stringify(st));
    fs.appendFileSync(path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md'), '\nchanged without a refresh\n');
    const behind = gskills(['doctor', '--json'], env);
    expect(host(behind).status).toBe('mismatch');
    expect(host(behind).message).toContain('changed after the plugin was built');
  });

  test('a soft-failed auto-detected grok does not turn a Claude Code personal skill into an install-twice abort', () => {
    const root = testDir('grok-softfail-clash');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeClaudeAndGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);
    const personal = path.join(paths.claude, 'skills', 'fixture-plain-helper');
    fs.mkdirSync(personal, { recursive: true });
    fs.writeFileSync(path.join(personal, 'SKILL.md'), '---\nname: fixture-plain-helper\ndescription: user claude skill\n---\n');
    const r = install(src, ['--yes'], { ...env, FAKE_GROK_FAIL: 'install' });
    expect(r.status, r.out).toBe(0);
    expect(readJson(paths.state).harnesses.grok.status).toBe('failed');
  });

  test('doctor fails closed when grok inspect fails', () => {
    const root = testDir('grok-doctor-unverified');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGrokShim(root);
    const env = grokEnv(root, bin);

    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);
    const d = gskills(['doctor', '--json'], { ...env, FAKE_GROK_FAIL: 'inspect' });
    expect(d.status).toBe(3);
    const doc = JSON.parse(d.stdout);
    expect(doc.doctor.status).toBe('error');
    expect(doc.doctor.plugin_hosts.grok.status).toBe('unverified');
  });

  test('--resume after failed Grok upgrade preserves v1 rollback backup and rolls back to v1', () => {
    const root = testDir('grok-resume-rollback');
    const v1 = makeStandaloneSource(root, 'skills-v1', { name: 'v1' });
    const v2 = makeStandaloneSource(root, 'skills-v2', { name: 'v2' });
    const bin = makeGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(v1, ['--harness', 'grok', '--yes'], env).status).toBe(0);
    const v1Digest = readJson(paths.state).harnesses.grok.package_digest;

    // Upgrade to v2 fails during grok plugin install; journal records v1 before-image.
    const failed = install(v2, ['--harness', 'grok', '--yes', '--json'], { ...env, FAKE_GROK_FAIL: 'install' });
    expect(failed.status).not.toBe(0);

    // Resume succeeds on retry and must keep the FIRST v1 before-image for rollback.
    const resumed = install(v2, ['--resume', '--yes'], env);
    expect(resumed.status).toBe(0);
    const v2Digest = readJson(paths.state).harnesses.grok.package_digest;
    expect(v2Digest).not.toBe(v1Digest);

    // Rollback restores v1 cleanly.
    const rb = gskills(['rollback'], env);
    expect(rb.status).toBe(0);
    expect(readJson(paths.state).harnesses.grok.package_digest).toBe(v1Digest);
    expect(gskills(['doctor', '--json'], env).status).toBe(0);
  });

  test('mine save and mine undo refresh Grok bundle, preserve digest for immediate rollback, and skip conflicting plugin edits', () => {
    const root = testDir('grok-mine-refresh');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);
    const beforeDigest = readJson(paths.state).harnesses.grok.package_digest;

    // User edits a skill twice under ~/.gskills/skills and saves each via gskills mine save.
    const skillMd = path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md');
    fs.appendFileSync(skillMd, '\nFirst user edit.\n');
    expect(gskills(['mine', 'save', 'fixture-plain-helper'], env).status).toBe(0);
    fs.appendFileSync(skillMd, '\nSecond user edit.\n');
    const sv = gskills(['mine', 'save', 'fixture-plain-helper'], env);
    expect(sv.status).toBe(0);

    const afterSave = readJson(paths.state).harnesses.grok;
    expect(afterSave.package_digest).not.toBe(beforeDigest);
    expect(fs.readFileSync(path.join(afterSave.installed_path, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).toContain('Second user edit.');

    // Doctor is green after Day-2 save refresh.
    expect(gskills(['doctor', '--json'], env).status).toBe(0);

    // User edits a skill directly inside Grok's installed_path; mine undo must NOT clobber it.
    const hostSkillMd = path.join(afterSave.installed_path, 'skills', 'fixture-plain-helper', 'SKILL.md');
    const beforeHostEdit = fs.readFileSync(hostSkillMd, 'utf8');
    fs.appendFileSync(hostSkillMd, '\nHost-side custom note.\n');
    const undoBlocked = gskills(['mine', 'undo', 'fixture-plain-helper'], env);
    expect(undoBlocked.status).toBe(0);
    expect(fs.readFileSync(hostSkillMd, 'utf8')).toContain('Host-side custom note.');
    expect(readJson(paths.state).harnesses.grok.stale).toBe(true);

    // Revert the host-side edit, save a new version, run mine undo cleanly (writes mine journal),
    // and verify immediate rollback of mine undo succeeds without spurious state.json digest mismatch.
    fs.writeFileSync(hostSkillMd, beforeHostEdit);
    fs.appendFileSync(skillMd, '\nThird user edit.\n');
    expect(gskills(['mine', 'save', 'fixture-plain-helper'], env).status).toBe(0);
    expect(gskills(['mine', 'undo', 'fixture-plain-helper'], env).status).toBe(0);
    expect(fs.readFileSync(path.join(readJson(paths.state).harnesses.grok.installed_path, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).not.toContain('Third user edit.');
    const rbMine = gskills(['rollback'], env);
    expect(rbMine.status, rbMine.out).toBe(0);
    expect(fs.readFileSync(path.join(readJson(paths.state).harnesses.grok.installed_path, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).toContain('Third user edit.');
  });

  test('narrowing --harness or --skip-harness journals Grok detach so rollback restores Grok', () => {
    const root = testDir('grok-detach-rollback');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeClaudeAndGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(src, ['--harness', 'claude-code,grok', '--yes'], env).status).toBe(0);
    expect(readJson(paths.state).harnesses.grok).toBeTruthy();

    // Narrow to claude-code only -> detaches grok and journals detach rollback metadata.
    expect(install(src, ['--harness', 'claude-code', '--yes'], env).status).toBe(0);
    expect(readJson(paths.state).harnesses.grok).toBeUndefined();

    // Rollback re-installs grok cleanly!
    expect(gskills(['rollback'], env).status).toBe(0);
    expect(readJson(paths.state).harnesses.grok).toBeTruthy();
    expect(gskills(['doctor', '--json'], env).status).toBe(0);
  });

  test('rollback preflight blocks cleanly when Grok CLI is missing or user edited installed plugin files', () => {
    const root = testDir('grok-rollback-preflight');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);
    const installedPath = readJson(paths.state).harnesses.grok.installed_path;

    // 1. Missing CLI blocks rollback before touching state.
    const envNoGrok = grokEnv(root, '');
    const rbNoCli = gskills(['rollback', '--json'], envNoGrok);
    expect(rbNoCli.status).not.toBe(0);
    expect(readJson(paths.state).harnesses.grok).toBeTruthy();

    // 2. User edit inside installed_path/skills/ blocks rollback without --force.
    const editedSkill = path.join(installedPath, 'skills', 'fixture-plain-helper', 'SKILL.md');
    fs.appendFileSync(editedSkill, '\nimportant host edit\n');
    const rbEdit = gskills(['rollback', '--json'], env);
    expect(rbEdit.status).not.toBe(0);
    expect(jsonError(rbEdit).code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(fs.readFileSync(editedSkill, 'utf8')).toContain('important host edit');
    expect(readJson(paths.state).harnesses.grok).toBeTruthy();

    // --force proceeds cleanly.
    expect(gskills(['rollback', '--force'], env).status).toBe(0);
  });

  test('uninstall preserves unrelated files under $GSKILLS_HOME/plugins/ and bundle builder rejects escaping symlinks in config/', () => {
    const root = testDir('grok-uninstall-symlink');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);
    const userNote = path.join(paths.plugins, 'user-note.txt');
    fs.writeFileSync(userNote, 'do not delete\n');

    // Bundle builder refuses symlink escaping $GSKILLS_HOME inside config/.
    const outside = path.join(root, 'secret.txt');
    fs.writeFileSync(outside, 'outside\n');
    const badLink = path.join(paths.config, 'escape-link.txt');
    fs.symlinkSync(outside, badLink);
    expect(() => buildPluginBundle(paths, {
      harness: 'grok',
      names: ['fixture-plain-helper'],
      version: '0.1.0',
    })).toThrow(/outside/);
    fs.rmSync(badLink);

    // Uninstall removes owned grok plugin staging dir without deleting user-note.txt.
    expect(gskills(['uninstall', '--yes'], env).status).toBe(0);
    expect(fs.readFileSync(userNote, 'utf8')).toBe('do not delete\n');
  });

  test('install.mjs --rollback refreshes Grok plugin on a mine journal, and rollback refuses when GROK_HOME moved', () => {
    const root = testDir('grok-install-rb-and-roots');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    expect(install(src, ['--harness', 'grok', '--yes'], env).status).toBe(0);

    // 1. Frozen-roots guard refuses rollback when GROK_HOME moved.
    const movedGrok = path.join(root, 'moved-grok');
    const rbMoved = gskills(['rollback', '--json'], { ...env, GROK_HOME: movedGrok });
    expect(rbMoved.status).not.toBe(0);
    expect(jsonError(rbMoved).code).toBe('GSKILLS_ROLLBACK_BLOCKED');

    // 2. install.mjs --rollback on a mine undo journal refreshes Grok back to pre-undo content.
    const skillMd = path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md');
    fs.appendFileSync(skillMd, '\nEdit A.\n');
    expect(gskills(['mine', 'save', 'fixture-plain-helper'], env).status).toBe(0);
    fs.appendFileSync(skillMd, '\nEdit B.\n');
    expect(gskills(['mine', 'save', 'fixture-plain-helper'], env).status).toBe(0);
    expect(gskills(['mine', 'undo', 'fixture-plain-helper'], env).status).toBe(0);
    expect(fs.readFileSync(path.join(readJson(paths.state).harnesses.grok.installed_path, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).not.toContain('Edit B.');

    const rbInstall = install(src, ['--rollback'], env);
    expect(rbInstall.status, rbInstall.out).toBe(0);
    expect(fs.readFileSync(path.join(readJson(paths.state).harnesses.grok.installed_path, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).toContain('Edit B.');
  });

  test('refreshPluginHosts skips on live install.lock, reclaims stale lock, refuses foreign plugin inside GSKILLS_HOME, and uninstall detaches failed owned host', () => {
    const root = testDir('grok-lock-foreign-failed');
    const src = makeStandaloneSource(root, 'skills-v1');
    const bin = makeClaudeAndGrokShim(root);
    const env = grokEnv(root, bin);
    const paths = gskillsPaths(env);

    // 1. Foreign gsk plugin placed INSIDE $GSKILLS_HOME outside Grok's stageDir must still be refused.
    const foreignInside = path.join(paths.gskills, 'custom-foreign', 'gsk');
    fs.mkdirSync(path.join(foreignInside, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(foreignInside, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'gsk', version: '9.9.9' }));
    expect(run(path.join(bin, 'grok'), ['plugin', 'install', foreignInside, '--trust'], env).status).toBe(0);
    const rForeign = install(src, ['--harness', 'grok', '--yes', '--json'], env);
    expect(rForeign.status).not.toBe(0);
    expect(jsonError(rForeign).code).toBe('GSKILLS_PLUGIN_CONFLICT');
    expect(run(path.join(bin, 'grok'), ['plugin', 'uninstall', 'gsk'], env).status).toBe(0);
    // Clean up failed install journal from the refused conflict run before clean install.
    if (fs.existsSync(paths.journal)) expect(install(src, ['--rollback'], env).status).toBe(0);

    // 2. Clean install of claude-code + grok; live install.lock skips refresh cleanly, stale PID lock is reclaimed.
    expect(install(src, ['--harness', 'claude-code,grok', '--yes'], env).status).toBe(0);
    const lockFile = path.join(paths.gskills, 'install.lock');
    const skillMd = path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md');
    fs.writeFileSync(lockFile, String(process.pid) + '\n');
    fs.appendFileSync(skillMd, '\nWhile locked.\n');
    const lockedLogs = [];
    const resLocked = refreshPluginHosts(paths, readJson(paths.state), env, (m) => lockedLogs.push(m));
    expect(Object.keys(resLocked)).toHaveLength(0);
    expect(lockedLogs.join('\n')).toContain('skipped');
    expect(fs.readFileSync(path.join(readJson(paths.state).harnesses.grok.installed_path, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).not.toContain('While locked.');

    // Stale dead PID lock is reclaimed and Grok refreshes cleanly.
    fs.writeFileSync(lockFile, '999999999\n');
    const resStale = refreshPluginHosts(paths, readJson(paths.state), env, () => {});
    expect(resStale.grok?.status).toBe('refreshed');
    expect(fs.existsSync(lockFile)).toBe(false);
    expect(fs.readFileSync(path.join(readJson(paths.state).harnesses.grok.installed_path, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).toContain('While locked.');

    // 3. Uninstall detaches owned Grok plugin even if state.harnesses.grok.status is 'failed' with preserved ownership.
    const st = readJson(paths.state);
    st.harnesses.grok = { ...st.harnesses.grok, status: 'failed', error: 'simulated post-install failure' };
    fs.writeFileSync(paths.state, JSON.stringify(st, null, 2) + '\n');
    expect(gskills(['uninstall', '--yes'], env).status).toBe(0);
    const reg = readJson(paths.grokPluginRegistry);
    const allPlugins = Object.values(reg.repos ?? {}).flatMap((r) => Object.keys(r.plugins ?? {}));
    expect(allPlugins).not.toContain('gsk');
    // P4: uninstall prunes dangling enabled = ["gsk"] from pre-existing ~/.grok/config.toml without deleting the user's pre-existing file
    expect(fs.existsSync(paths.grokConfig)).toBe(true);
    expect(fs.readFileSync(paths.grokConfig, 'utf8')).not.toContain('gsk');
  });

  test('pruneGrokPluginConfig removes only gsk while preserving other plugins, sections, and comments', () => {
    const root = testDir('grok-prune-config');
    const env = makeEnv(root);
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.grok, { recursive: true });
    fs.writeFileSync(
      paths.grokConfig,
      [
        '# User Grok settings',
        '[skills]',
        'paths = ["/custom/skills"]',
        '',
        '[plugins]',
        '# Keep my other plugins',
        'enabled = ["other-plugin", "gsk"]',
        'disabled = ["gsk"]',
        '',
      ].join('\n'),
    );
    const res = pruneGrokPluginConfig(paths, 'gsk');
    expect(res).toEqual({ changed: true, removed: false });
    const after = fs.readFileSync(paths.grokConfig, 'utf8');
    expect(after).toContain('# User Grok settings');
    expect(after).toContain('paths = ["/custom/skills"]');
    expect(after).toContain('# Keep my other plugins');
    expect(after).toContain('enabled = ["other-plugin"]');
    expect(after).not.toContain('"gsk"');
    const parsed = parseGrokConfig(after);
    expect(parsed.ok).toBe(true);
    expect(parsed.pluginsEnabled).toEqual(['other-plugin']);
    expect(parsed.pluginsDisabled).toEqual([]);

    // Multiline """ string containing apostrophe and fake [plugins]/enabled = ["gsk"] is preserved verbatim + CRLF preserved
    fs.writeFileSync(
      paths.grokConfig,
      [
        '[notes]',
        'example = """',
        "don't touch this example",
        '[plugins]',
        'enabled = ["gsk"]',
        '"""',
        '',
        '[plugins]',
        'enabled = ["gsk"]',
        '',
      ].join('\r\n'),
    );
    const multiRes = pruneGrokPluginConfig(paths, 'gsk');
    expect(multiRes).toEqual({ changed: true, removed: false });
    const afterMulti = fs.readFileSync(paths.grokConfig, 'utf8');
    expect(afterMulti).toContain('\r\n');
    expect(afterMulti).toContain(["don't touch this example", '[plugins]', 'enabled = ["gsk"]', '"""'].join('\r\n'));
    const parsedMulti = parseGrokConfig(afterMulti);
    expect(parsedMulti.ok).toBe(true);
    expect(parsedMulti.pluginsEnabled).toEqual([]);

    // Pre-existing user config containing only [plugins] enabled = ["gsk"] with removeIfEmpty: false is preserved empty instead of deleted
    fs.writeFileSync(paths.grokConfig, '[plugins]\nenabled = ["gsk"]\n');
    const keepEmptyRes = pruneGrokPluginConfig(paths, 'gsk', { removeIfEmpty: false });
    expect(keepEmptyRes).toEqual({ changed: true, removed: false });
    expect(fs.existsSync(paths.grokConfig)).toBe(true);
    expect(fs.readFileSync(paths.grokConfig, 'utf8')).toBe('');

    // Fresh HOME Grok install -> uninstall removes the gskills-created empty ~/.grok/config.toml completely
    const freshRoot = testDir('grok-fresh-prune');
    const freshSrc = makeStandaloneSource(freshRoot, 'skills-v1');
    const freshBin = makeGrokShim(freshRoot);
    const freshEnv = grokEnv(freshRoot, freshBin);
    const freshPaths = gskillsPaths(freshEnv);
    expect(fs.existsSync(freshPaths.grokConfig)).toBe(false);
    expect(install(freshSrc, ['--harness', 'grok', '--yes'], freshEnv).status).toBe(0);
    expect(fs.existsSync(freshPaths.grokConfig)).toBe(true);
    expect(gskills(['uninstall', '--yes'], freshEnv).status).toBe(0);
    expect(fs.existsSync(freshPaths.grokConfig)).toBe(false);

    // Grok-only install with pre-existing empty ~/.grok/config.toml creates no created_host_files map ->
    // full uninstall, selective --harness grok uninstall, and narrowing reinstall must all preserve the pre-existing file!
    for (const mode of ['full', 'selective', 'narrow']) {
      const preRoot = testDir('grok-preempty-' + mode);
      const preSrc = makeStandaloneSource(preRoot, 'skills-v1');
      const preBin = mode === 'narrow' ? makeClaudeAndGrokShim(preRoot) : makeGrokShim(preRoot);
      const preEnv = grokEnv(preRoot, preBin);
      const prePaths = gskillsPaths(preEnv);
      fs.mkdirSync(path.dirname(prePaths.grokConfig), { recursive: true });
      fs.writeFileSync(prePaths.grokConfig, '');
      expect(install(preSrc, ['--harness', 'grok', '--yes'], preEnv).status).toBe(0);
      expect(readJson(prePaths.state).created_host_files).toBeUndefined();
      if (mode === 'full') {
        expect(gskills(['uninstall', '--yes'], preEnv).status).toBe(0);
      } else if (mode === 'selective') {
        expect(gskills(['uninstall', '--harness', 'grok', '--yes'], preEnv).status).toBe(0);
      } else {
        fs.mkdirSync(prePaths.claude, { recursive: true });
        expect(install(preSrc, ['--harness', 'claude-code', '--yes'], preEnv).status).toBe(0);
      }
      expect(fs.existsSync(prePaths.grokConfig)).toBe(true);
      expect(fs.readFileSync(prePaths.grokConfig, 'utf8')).not.toContain('gsk');
    }
  });
});
