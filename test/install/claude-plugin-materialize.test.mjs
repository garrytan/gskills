import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyClaudePluginDoctor,
  buildMarketplace,
  inspectClaudePluginHealth,
  installedInstallPath,
  installedVersion,
  parseClaudePluginList,
  PLUGIN_ID,
  pluginNeedsRefresh,
  pluginSkills,
  refreshInstalledPlugin,
} from '../../lib/install/claude.mjs';
import {
  computePopulatedPluginVersion,
  findEscapingPluginSymlinks,
  findSymlinksInTree,
  materializeSkillDir,
  populatePluginFolder,
} from '../../lib/install/plugin-bundle.mjs';
import { readPrivateSources } from '../../lib/install/mine-track.mjs';
import { gskillsPaths, shellQuote } from '../../lib/install/util.mjs';
import { bun, commitAll, git, gskills, install, jsonError, makeEnv, makeSource, publish, readJson, REPO, run, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(300_000);

const STANDIN_CLAUDE = path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs');
const STANDIN_CODEX = path.join(REPO, 'test', 'install', 'stand-ins', 'codex.mjs');

function writeSkill(dir, name, body = 'Use when testing.\n') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Test skill ' + name + '.\n---\n\n' + body);
  return dir;
}

function makeClaudeEnv(root, { withCodex = false, extra = {} } = {}) {
  const scripts = {
    claude: 'exec ' + shellQuote(bun()) + ' ' + shellQuote(STANDIN_CLAUDE) + ' "$@"',
    ...(withCodex ? { codex: 'exec ' + shellQuote(bun()) + ' ' + shellQuote(STANDIN_CODEX) + ' "$@"' } : {}),
  };
  const binDir = shimBin(root, scripts);
  return makeEnv(root, {
    PATH: binDir + ':' + process.env.PATH,
    FAKE_CLAUDE_VERSION: '2.1.337',
    ...extra,
  });
}

function addStandaloneBrainModes(srcDir) {
  const skills = {};
  for (const e of fs.readdirSync(path.join(srcDir, 'skills'), { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    if (fs.existsSync(path.join(srcDir, 'skills', e.name, 'SKILL.md'))) {
      skills[e.name] = { brain_mode: 'none' };
    }
  }
  fs.writeFileSync(path.join(srcDir, 'brain-modes.json'), JSON.stringify({ skills }, null, 2) + '\n');
}

function setupStandaloneClaude(label, { withCodex = false, fixture = 'skills-v1' } = {}) {
  const root = testDir(label);
  const env = makeClaudeEnv(root, { withCodex });
  const src = makeSource(root, fixture);
  addStandaloneBrainModes(src);
  commitAll(src, 'initial release');
  const harnesses = withCodex ? 'claude-code,codex' : 'claude-code';
  const r = install(src, ['--standalone', '--harness', harnesses, '--yes'], env);
  expect(r.status, r.out).toBe(0);
  const paths = gskillsPaths(env);
  return { root, env, src, paths };
}

describe('Claude Code 2.1.337 plugin materialization, lifecycle, and doctor checks', () => {
  test('gskills mine link <external-repo>/skills --load materializes plain copies with zero escaping symlinks and keeps doctor, mine status, and mine lint clean', () => {
    const { root, env, paths } = setupStandaloneClaude('claude-mat-link');
    const extRepo = path.join(root, 'external-repo');
    const extSkills = path.join(extRepo, 'skills');
    const s1 = writeSkill(path.join(extSkills, 'alpha-linked'), 'alpha-linked', 'Alpha v1 body.\n');
    const s2 = writeSkill(path.join(extSkills, 'beta-linked'), 'beta-linked', 'Beta v1 body.\n');
    // Internal symlink staying inside s1 is allowed and dereferenced into a plain file.
    fs.writeFileSync(path.join(s1, 'notes.md'), 'Internal note.\n');
    fs.symlinkSync('notes.md', path.join(s1, 'notes-alias.md'));
    commitAll(extRepo, 'ext v1');

    const versionBefore = installedVersion(paths);
    const linked = gskills(['mine', 'link', extSkills, '--load', '--json'], env);
    expect(linked.status, linked.out).toBe(0);
    const parsed = JSON.parse(linked.stdout);
    expect(parsed.loaded_skills).toEqual(['alpha-linked', 'beta-linked']);
    expect(parsed.loaded_copies.length).toBe(2);

    const pluginRoot = path.dirname(pluginSkills(paths));
    const p1 = path.join(pluginSkills(paths), 'alpha-linked');
    const p2 = path.join(pluginSkills(paths), 'beta-linked');
    // Materialized plain directories, NEVER symlinks!
    expect(fs.lstatSync(p1).isDirectory()).toBe(true);
    expect(fs.lstatSync(p1).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(p2).isDirectory()).toBe(true);
    expect(fs.lstatSync(p2).isSymbolicLink()).toBe(false);
    // Internal symlink was dereferenced into a regular file; zero symlinks anywhere inside pluginRoot!
    expect(fs.lstatSync(path.join(p1, 'notes-alias.md')).isFile()).toBe(true);
    expect(fs.lstatSync(path.join(p1, 'notes-alias.md')).isSymbolicLink()).toBe(false);
    expect(findSymlinksInTree(pluginRoot)).toEqual([]);
    expect(findEscapingPluginSymlinks(pluginRoot)).toEqual([]);

    // Claude Code plugin version bumped and cache updated cleanly without escaping symlinks!
    const versionAfter = installedVersion(paths);
    expect(versionAfter).not.toBeNull();
    expect(versionAfter).not.toBe(versionBefore);
    const cacheDir = installedInstallPath(paths);
    expect(fs.existsSync(path.join(cacheDir, 'skills', 'alpha-linked', 'SKILL.md'))).toBe(true);
    expect(findEscapingPluginSymlinks(cacheDir)).toEqual([]);

    // gskills doctor reports ok with 0 spurious unknown folders and healthy claude_plugin!
    const docRes = gskills(['doctor', '--json'], env);
    expect(docRes.status, docRes.out).toBe(0);
    const doc = JSON.parse(docRes.stdout).doctor;
    expect(doc.status).toBe('ok');
    expect(doc.counts.unknown).toBe(0);
    expect(doc.claude_plugin).toMatchObject({
      plugin_id: PLUGIN_ID,
      status: 'ok',
      cli_checked: true,
      partly_loaded: false,
      path_escapes: false,
      escaping_symlinks: [],
      linked_skills: ['alpha-linked', 'beta-linked'],
    });

    // gskills mine status and mine lint do NOT misclassify materialized copies as user-authored own skills!
    const stRes = gskills(['mine', 'status', '--json'], env);
    expect(stRes.status, stRes.out).toBe(0);
    const stJson = JSON.parse(stRes.stdout);
    expect(stJson.skills.map((s) => s.name)).not.toContain('alpha-linked');
    expect(stJson.skills.map((s) => s.name)).not.toContain('beta-linked');

    const lintRes = gskills(['mine', 'lint', '--json'], env);
    expect(lintRes.status, lintRes.out).toBe(0);
    const lintJson = JSON.parse(lintRes.stdout);
    expect((lintJson.skills ?? []).map((s) => s.name)).not.toContain('alpha-linked');
    expect((lintJson.skills ?? []).map((s) => s.name)).not.toContain('beta-linked');

    // Source repo untouched.
    expect(fs.readFileSync(path.join(s2, 'SKILL.md'), 'utf8')).toContain('Beta v1 body.');
  });

  test('refuses escaping symlinks inside copied source dirs atomically across mine link --load, materializeSkillDir, and populatePluginFolder', () => {
    const { root, env, paths } = setupStandaloneClaude('claude-mat-refuse-escape');
    const outsideSecret = path.join(root, 'outside-secret.txt');
    fs.writeFileSync(outsideSecret, 'TOP SECRET OUTSIDE\n');

    const extSkills = path.join(root, 'bad-repo', 'skills');
    writeSkill(path.join(extSkills, 'good-sibling'), 'good-sibling', 'Clean skill.\n');
    const badSkill = writeSkill(path.join(extSkills, 'evil-linked'), 'evil-linked', 'Has escaping symlink.\n');
    fs.symlinkSync(outsideSecret, path.join(badSkill, 'leak.md'));

    // mine link --load fails atomically before creating ANY symlink or copy for good-sibling or evil-linked!
    const res = gskills(['mine', 'link', extSkills, '--load', '--json'], env);
    expect(res.status, res.out).toBe(1);
    const err = jsonError(res);
    expect(err.code).toBe('GSKILLS_PLUGIN_INSTALL_FAILED');
    expect(err.message).toContain('evil-linked');
    expect(fs.lstatSync(path.join(paths.skills, 'good-sibling'), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.lstatSync(path.join(pluginSkills(paths), 'good-sibling'), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.lstatSync(path.join(pluginSkills(paths), 'evil-linked'), { throwIfNoEntry: false })).toBeUndefined();

    // Direct materializeSkillDir refuses escaping symlinks and leaves destination absent.
    const directDest = path.join(pluginSkills(paths), 'direct-evil');
    expect(() => materializeSkillDir(badSkill, directDest, {
      skillName: 'direct-evil',
      harness: 'claude-code',
      pluginRoot: path.dirname(pluginSkills(paths)),
    })).toThrow(/points outside allowed gskills roots/);
    expect(fs.lstatSync(directDest, { throwIfNoEntry: false })).toBeUndefined();

    // populatePluginFolder / buildMarketplace also refuse escaping symlinks for claude-code by default.
    const badInstalled = path.join(paths.skills, 'fixture-plain-helper');
    fs.symlinkSync(outsideSecret, path.join(badInstalled, 'escape-link.md'));
    expect(() => buildMarketplace(paths, ['fixture-plain-helper'], '1.0.0')).toThrow(/points outside allowed gskills roots/);
    fs.rmSync(path.join(badInstalled, 'escape-link.md'), { force: true });

    // Shared conventions symlink inside paths.skills/conventions pointing inside gskills is dereferenced cleanly (zero symlinks in output!).
    const convDir = path.join(paths.skills, 'conventions');
    fs.mkdirSync(convDir, { recursive: true });
    fs.writeFileSync(path.join(convDir, 'base.md'), 'Shared base.\n');
    fs.symlinkSync('base.md', path.join(convDir, 'alias.md'));
    const stage = path.join(root, 'stage-shared');
    populatePluginFolder(stage, paths, ['fixture-plain-helper'], '1.0.0', { harness: 'claude-code' });
    expect(findSymlinksInTree(stage)).toEqual([]);
    expect(fs.readFileSync(path.join(stage, 'skills', 'conventions', 'alias.md'), 'utf8')).toBe('Shared base.\n');
  });

  test('gskills mine refresh, gskills sync, re-install, and gskills mine unlink update/clean materialized copies without touching the source repo', () => {
    const root = testDir('claude-mat-sync-lifecycle');
    const env = makeClaudeEnv(root);
    const { origin } = publish(root, 'v1.0.0', 'skills-v1', { edit: addStandaloneBrainModes });
    git(origin, 'tag', '-f', 'stable', 'v1.0.0^{}');
    const inst = install(origin, ['--standalone', '--release', 'v1.0.0', '--origin', origin, '--harness', 'claude-code', '--yes'], env);
    expect(inst.status, inst.out).toBe(0);
    const paths = gskillsPaths(env);

    const extSkills = path.join(root, 'team-pack', 'skills');
    const sKeep = writeSkill(path.join(extSkills, 'team-keep'), 'team-keep', 'Version 1 content.\n');
    const sDrop = writeSkill(path.join(extSkills, 'team-drop'), 'team-drop', 'Will be removed later.\n');

    const lnk = gskills(['mine', 'link', extSkills, '--load', '--json'], env);
    expect(lnk.status, lnk.out).toBe(0);
    const sourceId = JSON.parse(lnk.stdout).source_id;
    expect(fs.readFileSync(path.join(pluginSkills(paths), 'team-keep', 'SKILL.md'), 'utf8')).toContain('Version 1 content.');
    expect(fs.existsSync(path.join(pluginSkills(paths), 'team-drop', 'SKILL.md'))).toBe(true);

    // 1. Update linked source + run gskills mine refresh -> materialized copy & plugin cache update cleanly.
    fs.writeFileSync(path.join(sKeep, 'SKILL.md'), '---\nname: team-keep\ndescription: Test skill team-keep.\n---\n\nVersion 2 via refresh.\n');
    const verBeforeRefresh = installedVersion(paths);
    const refRes = gskills(['mine', 'refresh', '--json'], env);
    expect(refRes.status, refRes.out).toBe(0);
    expect(fs.readFileSync(path.join(pluginSkills(paths), 'team-keep', 'SKILL.md'), 'utf8')).toContain('Version 2 via refresh.');
    expect(installedVersion(paths)).not.toBe(verBeforeRefresh);
    expect(fs.readFileSync(path.join(installedInstallPath(paths), 'skills', 'team-keep', 'SKILL.md'), 'utf8')).toContain('Version 2 via refresh.');
    expect(findEscapingPluginSymlinks(path.dirname(pluginSkills(paths)))).toEqual([]);

    // 2. Edit linked source AND delete team-drop from linked repo + run gskills sync (idle same-commit path) -> updates team-keep, removes team-drop, keeps source repo!
    fs.writeFileSync(path.join(sKeep, 'SKILL.md'), '---\nname: team-keep\ndescription: Test skill team-keep.\n---\n\nVersion 3 via sync.\n');
    fs.rmSync(sDrop, { recursive: true, force: true });
    const syncIdle = gskills(['sync', '--json'], env);
    expect(syncIdle.status, syncIdle.out).toBe(0);
    expect(fs.readFileSync(path.join(pluginSkills(paths), 'team-keep', 'SKILL.md'), 'utf8')).toContain('Version 3 via sync.');
    expect(fs.lstatSync(path.join(pluginSkills(paths), 'team-drop'), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.lstatSync(path.join(paths.skills, 'team-drop'), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.existsSync(path.join(installedInstallPath(paths), 'skills', 'team-drop'))).toBe(false);
    expect(fs.readFileSync(path.join(sKeep, 'SKILL.md'), 'utf8')).toContain('Version 3 via sync.');

    // 3. Real upstream upgrade via gskills sync (v1.1.0) rebuilds claude-marketplace and re-materializes team-keep cleanly!
    fs.writeFileSync(path.join(sKeep, 'SKILL.md'), '---\nname: team-keep\ndescription: Test skill team-keep.\n---\n\nVersion 4 via sync upgrade.\n');
    publish(root, 'v1.1.0', 'skills-v2', { edit: addStandaloneBrainModes });
    git(origin, 'tag', '-f', 'stable', 'v1.1.0^{}');
    const syncUp = gskills(['sync', '--json'], env);
    expect(syncUp.status, syncUp.out).toBe(0);
    const matDir = path.join(pluginSkills(paths), 'team-keep');
    expect(fs.lstatSync(matDir).isDirectory()).toBe(true);
    expect(fs.lstatSync(matDir).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(matDir, 'SKILL.md'), 'utf8')).toContain('Version 4 via sync upgrade.');
    expect(findEscapingPluginSymlinks(path.dirname(pluginSkills(paths)))).toEqual([]);

    // 4. Direct re-install rebuilds claude-marketplace and re-materializes team-keep cleanly!
    fs.writeFileSync(path.join(sKeep, 'SKILL.md'), '---\nname: team-keep\ndescription: Test skill team-keep.\n---\n\nVersion 5 via reinstall.\n');
    const v2 = makeSource(root, 'skills-v2');
    addStandaloneBrainModes(v2);
    commitAll(v2, 'v2');
    const reInst = install(v2, ['--standalone', '--harness', 'claude-code', '--yes'], env);
    expect(reInst.status, reInst.out).toBe(0);
    expect(fs.lstatSync(matDir).isDirectory()).toBe(true);
    expect(fs.lstatSync(matDir).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(matDir, 'SKILL.md'), 'utf8')).toContain('Version 5 via reinstall.');
    expect(findEscapingPluginSymlinks(path.dirname(pluginSkills(paths)))).toEqual([]);

    // 4. gskills mine unlink removes BOTH symlink and materialized copy, updates Claude plugin, and leaves source repo untouched!
    const unlnk = gskills(['mine', 'unlink', sourceId, '--json'], env);
    expect(unlnk.status, unlnk.out).toBe(0);
    const unlnkJson = JSON.parse(unlnk.stdout);
    expect(unlnkJson.untracked).toBe(true);
    expect(unlnkJson.removed_links.length).toBe(2);
    expect(fs.lstatSync(path.join(paths.skills, 'team-keep'), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.lstatSync(path.join(pluginSkills(paths), 'team-keep'), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.existsSync(path.join(installedInstallPath(paths), 'skills', 'team-keep'))).toBe(false);
    // External source repo is 100% untouched!
    expect(fs.readFileSync(path.join(sKeep, 'SKILL.md'), 'utf8')).toContain('Version 5 via reinstall.');
  });

  test('gskills uninstall (partial --harness claude-code and full) cleans up materialized copies without touching the linked source repo', () => {
    // 1. Partial --harness claude-code uninstall (keeping codex)
    const { root, env, paths } = setupStandaloneClaude('claude-mat-partial-uninstall', { withCodex: true });
    const extSkills = path.join(root, 'ext-uninstall', 'skills');
    const sDir = writeSkill(path.join(extSkills, 'keep-source'), 'keep-source', 'Source survives uninstall.\n');
    expect(gskills(['mine', 'link', extSkills, '--load', '--json'], env).status).toBe(0);
    expect(fs.lstatSync(path.join(pluginSkills(paths), 'keep-source')).isDirectory()).toBe(true);

    const partial = gskills(['uninstall', '--harness', 'claude-code', '--yes'], env);
    expect(partial.status, partial.out).toBe(0);
    expect(fs.existsSync(paths.marketplace)).toBe(false);
    // Codex symlink in ~/.gskills/skills stays intact, and loaded_copies is cleared.
    expect(fs.lstatSync(path.join(paths.skills, 'keep-source')).isSymbolicLink()).toBe(true);
    const privAfterPartial = readPrivateSources(paths);
    const linkedEntry = Object.values(privAfterPartial.sources).find((s) => s.kind === 'linked');
    expect(linkedEntry.loaded_copies).toEqual({});
    // Source repo untouched!
    expect(fs.readFileSync(path.join(sDir, 'SKILL.md'), 'utf8')).toContain('Source survives uninstall.');

    // 2. Full uninstall on a claude-code install
    const fullCtx = setupStandaloneClaude('claude-mat-full-uninstall');
    const fullExt = path.join(fullCtx.root, 'ext-full', 'skills');
    const fullSkill = writeSkill(path.join(fullExt, 'full-linked'), 'full-linked', 'Full uninstall keeps source.\n');
    expect(gskills(['mine', 'link', fullExt, '--load', '--json'], fullCtx.env).status).toBe(0);
    const fullRes = gskills(['uninstall', '--yes'], fullCtx.env);
    expect(fullRes.status, fullRes.out).toBe(0);
    expect(fs.existsSync(fullCtx.paths.marketplace)).toBe(false);
    expect(fs.existsSync(fullCtx.paths.skills)).toBe(false);
    // Unchanged materialized linked copy was NOT dumped into ~/gskills-kept-*!
    const keptDirs = fs.readdirSync(fullCtx.env.HOME).filter((n) => n.startsWith('gskills-kept-'));
    expect(keptDirs).toEqual([]);
    // Source repo untouched!
    expect(fs.readFileSync(path.join(fullSkill, 'SKILL.md'), 'utf8')).toContain('Full uninstall keeps source.');
  });

  test('parseClaudePluginList and gskills doctor detect partly loaded / Path escapes plugin directory and repair cleanly via gskills mine refresh', () => {
    // Unit coverage of parseClaudePluginList across formats & scoping:
    const multiLine21337 = [
      'Installed plugins:',
      '',
      '  ❯ gsk@gsk-local',
      '    Version: 1.0.0-abc123456789',
      '    Scope: user',
      '    Status: ⚠ partly loaded',
      '    Error: Path escapes plugin directory: skills/ext-a/SKILL.md -> /external/ext-a/SKILL.md',
      '',
      'Built-in plugins:',
      '  ❯ other@builtin',
      '    Status: ✔ enabled',
    ].join('\n');
    expect(parseClaudePluginList(multiLine21337)).toMatchObject({
      found: true,
      partly_loaded: true,
      path_escapes: true,
    });

    const singleLine = '  ❯ gsk@gsk-local ⚠ partly loaded ("Path escapes plugin directory")\n';
    expect(parseClaudePluginList(singleLine)).toMatchObject({
      found: true,
      partly_loaded: true,
      path_escapes: true,
    });

    const jsonFmt = JSON.stringify([{
      id: 'gsk@gsk-local',
      status: 'partly loaded',
      errors: ['Path escapes plugin directory: skills/foo'],
    }]);
    expect(parseClaudePluginList(jsonFmt)).toMatchObject({
      found: true,
      partly_loaded: true,
      path_escapes: true,
    });

    // Unrelated broken plugin must NOT trigger a false positive for gsk@gsk-local!
    const unrelatedBroken = [
      'Installed plugins:',
      '  ❯ other@some-market ⚠ partly loaded',
      '    Error: Path escapes plugin directory: skills/bar',
      '  ❯ gsk@gsk-local',
      '    Status: ✔ enabled',
    ].join('\n');
    expect(parseClaudePluginList(unrelatedBroken)).toMatchObject({
      found: true,
      partly_loaded: false,
      path_escapes: false,
    });

    // CLI integration test with mocked FAKE_CLAUDE_PLUGIN_LIST output:
    const { root, env, paths } = setupStandaloneClaude('claude-mat-doctor');
    const mockEnv = { ...env, FAKE_CLAUDE_PLUGIN_LIST: multiLine21337 };
    const docMock = gskills(['doctor', '--json'], mockEnv);
    expect(docMock.status, docMock.out).toBe(1);
    const docMockJson = JSON.parse(docMock.stdout).doctor;
    expect(docMockJson.status).toBe('mismatch');
    expect(docMockJson.code).toBe('GSKILLS_DOCTOR_CLAUDE_PLUGIN');
    expect(docMockJson.claude_plugin).toMatchObject({
      status: 'mismatch',
      cli_checked: true,
      partly_loaded: true,
      path_escapes: true,
    });
    expect(docMockJson.fix).toContain('gskills mine refresh');

    const docMockHuman = gskills(['doctor'], mockEnv);
    expect(docMockHuman.status).toBe(1);
    expect(docMockHuman.stdout).toContain('partly loaded');
    expect(docMockHuman.stdout).toContain('Path escapes plugin directory');
    expect(docMockHuman.stdout).toContain('gskills mine refresh');

    // End-to-end legacy symlink detection & one-command repair:
    const extSkills = path.join(root, 'legacy-repo', 'skills');
    const extSkillDir = writeSkill(path.join(extSkills, 'legacy-skill'), 'legacy-skill', 'Legacy skill body.\n');
    expect(gskills(['mine', 'link', extSkills, '--load', '--json'], env).status).toBe(0);
    // Simulate a pre-fix symlink inside plugins/gsk/skills/ pointing outside the plugin dir!
    const pluginDest = path.join(pluginSkills(paths), 'legacy-skill');
    fs.rmSync(pluginDest, { recursive: true, force: true });
    fs.symlinkSync(extSkillDir, pluginDest);

    // Doctor detects BOTH the stand-in claude plugin list partly-loaded error AND the on-disk escaping symlink!
    const brokenDoc = gskills(['doctor', '--json'], env);
    expect(brokenDoc.status, brokenDoc.out).toBe(1);
    const brokenParsed = JSON.parse(brokenDoc.stdout).doctor;
    expect(brokenParsed.code).toBe('GSKILLS_DOCTOR_CLAUDE_PLUGIN');
    expect(brokenParsed.claude_plugin.partly_loaded).toBe(true);
    expect(brokenParsed.claude_plugin.path_escapes).toBe(true);
    expect(brokenParsed.claude_plugin.escaping_symlinks.map((e) => e.relative)).toContain('skills/legacy-skill');

    // Even WITHOUT claude CLI on PATH, doctor still catches the on-disk escaping symlink!
    const noClaudeEnv = { ...env, PATH: '/usr/bin:/bin:' + path.dirname(bun()) };
    const diskOnlyHealth = inspectClaudePluginHealth(paths, noClaudeEnv);
    expect(diskOnlyHealth).toMatchObject({
      status: 'mismatch',
      cli_checked: false,
      cli_reason: 'claude-not-found',
      path_escapes: true,
    });
    const fakeDoc = { status: 'ok', counts: { ok: 1, unknown: 0 }, skills: [], receipt: { harnesses: { 'claude-code': {} } } };
    applyClaudePluginDoctor(fakeDoc, paths, readJson(paths.state), noClaudeEnv);
    expect(fakeDoc.status).toBe('mismatch');
    expect(fakeDoc.code).toBe('GSKILLS_DOCTOR_CLAUDE_PLUGIN');

    // Running gskills mine refresh repairs the legacy symlink into a materialized copy and updates gsk@gsk-local!
    const repair = gskills(['mine', 'refresh', '--json'], env);
    expect(repair.status, repair.out).toBe(0);
    const repairJson = JSON.parse(repair.stdout);
    expect(repairJson.repaired_symlinks.map((x) => x.skill)).toEqual(['legacy-skill']);
    expect(fs.lstatSync(pluginDest).isDirectory()).toBe(true);
    expect(fs.lstatSync(pluginDest).isSymbolicLink()).toBe(false);

    // Doctor is now 100% ok and external source repo is untouched!
    const healedDoc = gskills(['doctor', '--json'], env);
    expect(healedDoc.status, healedDoc.out).toBe(0);
    expect(JSON.parse(healedDoc.stdout).doctor.claude_plugin).toMatchObject({
      status: 'ok',
      partly_loaded: false,
      path_escapes: false,
      escaping_symlinks: [],
    });
    expect(fs.readFileSync(path.join(extSkillDir, 'SKILL.md'), 'utf8')).toContain('Legacy skill body.');
  });

  test('regression: partial Claude uninstall preserves plugin-only edits, unavailable linked sources retain registration, and idle sync retries failed Claude refreshes', () => {
    // 1. Partial Claude uninstall preserves plugin-only user edits in ~/gskills-kept-*/
    const part = setupStandaloneClaude('claude-mat-reg-partial-edit', { withCodex: true });
    const pluginOnlySkill = path.join(pluginSkills(part.paths), 'fixture-plain-helper', 'SKILL.md');
    fs.appendFileSync(pluginOnlySkill, '\nPlugin-only user edit.\n');
    const partUn = gskills(['uninstall', '--harness', 'claude-code', '--yes'], part.env);
    expect(partUn.status, partUn.out).toBe(0);
    expect(fs.existsSync(part.paths.marketplace)).toBe(false);
    const keptDirs = fs.readdirSync(part.env.HOME).filter((n) => n.startsWith('gskills-kept-'));
    expect(keptDirs.length).toBeGreaterThan(0);
    const keptFile = path.join(part.env.HOME, keptDirs[0], 'claude-marketplace', 'plugins', 'gsk', 'skills', 'fixture-plain-helper', 'SKILL.md');
    expect(fs.existsSync(keptFile)).toBe(true);
    expect(fs.readFileSync(keptFile, 'utf8')).toContain('Plugin-only user edit.');

    // 2. Temporarily unavailable linked source retains copies + registration, and recovers on restore
    const root = testDir('claude-mat-reg-unavail-retry');
    const env = makeClaudeEnv(root);
    const { origin } = publish(root, 'v1.0.0', 'skills-v1', { edit: addStandaloneBrainModes });
    git(origin, 'tag', '-f', 'stable', 'v1.0.0^{}');
    expect(install(origin, ['--standalone', '--release', 'v1.0.0', '--origin', origin, '--harness', 'claude-code', '--yes'], env).status).toBe(0);
    const paths = gskillsPaths(env);

    const extSkills = path.join(root, 'removable-pack', 'skills');
    const extParked = path.join(root, 'removable-pack-parked');
    const sDir = writeSkill(path.join(extSkills, 'temp-unavail'), 'temp-unavail', 'Original body.\n');
    expect(gskills(['mine', 'link', extSkills, '--load', '--json'], env).status).toBe(0);

    // Temporarily move external source away
    fs.renameSync(path.dirname(extSkills), extParked);
    const refMissing = gskills(['mine', 'refresh', '--json'], env);
    expect(refMissing.status, refMissing.out).toBe(0);
    const refMissingJson = JSON.parse(refMissing.stdout);
    expect(refMissingJson.skipped.some((x) => x.reason === 'source-unavailable')).toBe(true);
    expect(refMissingJson.removed).toEqual([]);
    // Materialized copy, shared symlink, and loaded_skills registration remain intact!
    expect(fs.existsSync(path.join(pluginSkills(paths), 'temp-unavail', 'SKILL.md'))).toBe(true);
    const privMid = readPrivateSources(paths);
    const recMid = Object.values(privMid.sources).find((s) => s.kind === 'linked');
    expect(recMid.loaded_skills).toContain('temp-unavail');

    const syncMissing = gskills(['sync', '--json'], env);
    expect(syncMissing.status, syncMissing.out).toBe(0);
    expect(fs.existsSync(path.join(pluginSkills(paths), 'temp-unavail', 'SKILL.md'))).toBe(true);

    // Restore external source with an edit -> refresh recovers and updates cleanly!
    fs.renameSync(extParked, path.dirname(extSkills));
    fs.writeFileSync(path.join(sDir, 'SKILL.md'), '---\nname: temp-unavail\ndescription: Test skill temp-unavail.\n---\n\nRecovered after restore.\n');
    const refRestored = gskills(['mine', 'refresh', '--json'], env);
    expect(refRestored.status, refRestored.out).toBe(0);
    expect(fs.readFileSync(path.join(pluginSkills(paths), 'temp-unavail', 'SKILL.md'), 'utf8')).toContain('Recovered after restore.');

    // 3. Idle sync records pending refresh on failed claude plugin update and retries on next sync
    fs.writeFileSync(path.join(sDir, 'SKILL.md'), '---\nname: temp-unavail\ndescription: Test skill temp-unavail.\n---\n\nPending retry content.\n');
    const failedSync = gskills(['sync', '--json'], { ...env, FAKE_CLAUDE_FAIL: 'gsk' });
    expect(failedSync.status, failedSync.out).toBe(1);
    const failedJson = JSON.parse(failedSync.stdout);
    expect(failedJson.status).toBe('degraded');
    expect(failedJson.data.claude_plugin_refresh_pending).toBe(true);
    // Materialized copy updated, but cache is still stale from before the failure
    expect(fs.readFileSync(path.join(pluginSkills(paths), 'temp-unavail', 'SKILL.md'), 'utf8')).toContain('Pending retry content.');
    expect(fs.readFileSync(path.join(installedInstallPath(paths), 'skills', 'temp-unavail', 'SKILL.md'), 'utf8')).toContain('Recovered after restore.');

    // Next sync (with NO new edits to the linked skill!) retries the pending Claude refresh and heals cache!
    const retrySync = gskills(['sync', '--json'], env);
    expect(retrySync.status, retrySync.out).toBe(0);
    const retryJson = JSON.parse(retrySync.stdout);
    expect(retryJson.status).toBe('up_to_date');
    expect(retryJson.data.claude_plugin_refresh_pending).toBe(false);
    expect(retryJson.data.linked_claude_sync.retried_refresh).toBe(true);
    expect(fs.readFileSync(path.join(installedInstallPath(paths), 'skills', 'temp-unavail', 'SKILL.md'), 'utf8')).toContain('Pending retry content.');
  });

  test('red-team & specialist hardening: containment guards, CLI negative guards, read-only mine link, ANSI list parsing, collision safety, and cron claude-not-found retry', () => {
    // 1. materializeSkillDir containment guards (outside pluginRoot, symlinked intermediate dir, overlapping src/dest)
    const gRoot = testDir('claude-mat-guards');
    const gPlugin = path.join(gRoot, 'plugin');
    const gSrc = writeSkill(path.join(gRoot, 'src-skill'), 'src-skill');
    expect(() => materializeSkillDir(gSrc, path.join(gRoot, 'outside'), { pluginRoot: gPlugin })).toThrow(/outside plugin directory/);
    expect(() => materializeSkillDir(gSrc, gPlugin, { pluginRoot: gPlugin })).toThrow(/outside plugin directory/);
    fs.mkdirSync(gPlugin, { recursive: true });
    const symSkills = path.join(gPlugin, 'skills');
    fs.symlinkSync(path.join(gRoot, 'elsewhere'), symSkills);
    expect(() => materializeSkillDir(gSrc, path.join(symSkills, 'src-skill'), { pluginRoot: gPlugin })).toThrow(/symbolic link in plugin destination path/);
    expect(() => materializeSkillDir(gSrc, path.join(gSrc, 'nested'), {})).toThrow(/overlapping source and destination/);

    // 2. computePopulatedPluginVersion handles file symlinks in skillsDir without ENOTDIR
    const vPlugin = path.join(gRoot, 'ver-plugin');
    fs.mkdirSync(path.join(vPlugin, 'skills'), { recursive: true });
    fs.mkdirSync(path.join(vPlugin, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(vPlugin, 'config'), { recursive: true });
    const regFile = path.join(gRoot, 'plain.txt');
    fs.writeFileSync(regFile, 'hello\n');
    fs.symlinkSync(regFile, path.join(vPlugin, 'skills', 'stray-file-link'));
    const ver = computePopulatedPluginVersion(vPlugin, { app: gRoot, lib: path.join(vPlugin, 'lib'), config: path.join(vPlugin, 'config'), skills: path.join(vPlugin, 'skills') }, '1.0.0');
    expect(ver).toMatch(/^1\.0\.0-[0-9a-f]{12}$/);

    // 3. parseClaudePluginList strips ANSI, handles icon prefixes + colons, and scopes fallback strictly
    const ansiBroken = '\x1b[33m⚠ gsk@gsk-local:\x1b[0m\n  Status: \x1b[33mpartly loaded\x1b[0m\n  Error: Path escapes plugin directory: skills/x\n';
    expect(parseClaudePluginList(ansiBroken)).toMatchObject({ found: true, partly_loaded: true, path_escapes: true });
    const scopedOther = 'other@market: status=partly loaded\n  Error: Path escapes plugin directory\nPlugin: gsk@gsk-local\n  Status: enabled\n';
    expect(parseClaudePluginList(scopedOther)).toMatchObject({ found: true, partly_loaded: false, path_escapes: false });
    const midLineFallback = 'Plugin: gsk@gsk-local (partly loaded: Path escapes plugin directory)\n';
    expect(parseClaudePluginList(midLineFallback)).toMatchObject({ found: true, partly_loaded: true, path_escapes: true });

    // 4. Negative CLI guards + read-only mine link + collision safety + symlink inside owned copy + claude-not-found retry
    const root = testDir('claude-mat-cli-guards');
    const env = makeClaudeEnv(root);
    const { origin } = publish(root, 'v1.0.0', 'skills-v1', { edit: addStandaloneBrainModes });
    git(origin, 'tag', '-f', 'stable', 'v1.0.0^{}');
    expect(install(origin, ['--standalone', '--release', 'v1.0.0', '--origin', origin, '--harness', 'claude-code', '--yes'], env).status).toBe(0);
    const paths = gskillsPaths(env);

    // Read-only "gskills mine link" (no args) must NOT invoke claude plugin update (would fail under FAKE_CLAUDE_FAIL=gsk)
    const roList = gskills(['mine', 'link', '--json'], { ...env, FAKE_CLAUDE_FAIL: 'gsk' });
    expect(roList.status, roList.out).toBe(0);

    // Negative CLI guards: mine unlink refuses tracked harness skill; mine refresh refuses unknown source id and bad flag
    writeSkill(path.join(env.HOME, '.claude', 'skills', 'tracked-only'), 'tracked-only');
    const unlinkTracked = gskills(['mine', 'unlink', 'tracked-only', '--json'], env);
    expect(unlinkTracked.status).toBe(2);
    expect(jsonError(unlinkTracked).code).toBe('GSKILLS_USAGE');

    const badRefreshId = gskills(['mine', 'refresh', 'lnk-deadbeef0000', '--json'], env);
    expect(badRefreshId.status).toBe(2);
    expect(jsonError(badRefreshId).code).toBe('GSKILLS_USAGE');

    const badRefreshFlag = gskills(['mine', 'refresh', '--bogus', '--json'], env);
    expect(badRefreshFlag.status).toBe(2);
    expect(jsonError(badRefreshFlag).code).toBe('GSKILLS_USAGE');

    // Hand-created symlink inside an owned materialized copy (even with identical content!) is healed by gskills mine refresh
    const extSkills = path.join(root, 'heal-repo', 'skills');
    const sDir = writeSkill(path.join(extSkills, 'heal-me'), 'heal-me', 'Same text.\n');
    const lnk = gskills(['mine', 'link', extSkills, '--load', '--json'], env);
    expect(lnk.status, lnk.out).toBe(0);
    const srcId = JSON.parse(lnk.stdout).source_id;
    const matSkillMd = path.join(pluginSkills(paths), 'heal-me', 'SKILL.md');
    fs.rmSync(matSkillMd);
    fs.symlinkSync(path.join(sDir, 'SKILL.md'), matSkillMd);
    expect(gskills(['doctor', '--json'], env).status).toBe(1);
    const healed = gskills(['mine', 'refresh', '--json'], env);
    expect(healed.status, healed.out).toBe(0);
    expect(fs.lstatSync(matSkillMd).isSymbolicLink()).toBe(false);
    expect(gskills(['doctor', '--json'], env).status).toBe(0);

    // Stale loaded_copies entry naming a shipped skill must NEVER delete the shipped skill on mine unlink
    const privPath = path.join(paths.gskills, 'private', 'sources.json');
    const priv = readJson(privPath);
    const shippedPluginDir = path.join(pluginSkills(paths), 'fixture-plain-helper');
    priv.sources[srcId].loaded_copies[shippedPluginDir] = { skill: 'fixture-plain-helper', source_dir: extSkills, digest: 'fake' };
    fs.writeFileSync(privPath, JSON.stringify(priv, null, 2) + '\n');
    expect(gskills(['mine', 'unlink', srcId, '--json'], env).status).toBe(0);
    expect(fs.existsSync(path.join(shippedPluginDir, 'SKILL.md'))).toBe(true);

    // Cron sync with claude off PATH keeps claude_plugin_refresh_pending = true and heals once claude returns
    const ext2 = path.join(root, 'cron-repo', 'skills');
    const s2 = writeSkill(path.join(ext2, 'cron-skill'), 'cron-skill', 'Cron v1.\n');
    expect(gskills(['mine', 'link', ext2, '--load', '--json'], env).status).toBe(0);
    fs.writeFileSync(path.join(s2, 'SKILL.md'), '---\nname: cron-skill\ndescription: Test skill cron-skill.\n---\n\nCron v2.\n');
    const noClaudeEnv = { ...env, PATH: '/usr/bin:/bin:' + path.dirname(bun()) };
    const syncNoClaude = gskills(['sync', '--json'], noClaudeEnv);
    expect(syncNoClaude.status, syncNoClaude.out).toBe(1);
    const syncNoClaudeJson = JSON.parse(syncNoClaude.stdout);
    expect(syncNoClaudeJson.data.claude_plugin_refresh_pending).toBe(true);
    // Next sync with claude back on PATH retries and clears pending!
    const syncWithClaude = gskills(['sync', '--json'], env);
    expect(syncWithClaude.status, syncWithClaude.out).toBe(0);
    const syncWithClaudeJson = JSON.parse(syncWithClaude.stdout);
    expect(syncWithClaudeJson.data.claude_plugin_refresh_pending).toBe(false);
    expect(syncWithClaudeJson.data.linked_claude_sync.retried_refresh).toBe(true);
    expect(fs.readFileSync(path.join(installedInstallPath(paths), 'skills', 'cron-skill', 'SKILL.md'), 'utf8')).toContain('Cron v2.');

    // 5. refreshInstalledPlugin refuses to publish a plugin folder containing a hand-created escaping symlink
    const handLink = path.join(pluginSkills(paths), 'hand-escape');
    fs.symlinkSync(path.join(root, 'outside-target'), handLink);
    expect(() => refreshInstalledPlugin(paths, readJson(paths.state), env, { force: true })).toThrow(/escaping the plugin directory/);
    fs.rmSync(handLink, { force: true });

    // 6. Tracked-skill collision removes the orphaned linked copy in syncLinkedClaudeSkills so doctor stays clean
    const collRepo = path.join(root, 'coll-repo', 'skills');
    writeSkill(path.join(collRepo, 'colliding-skill'), 'colliding-skill', 'Linked version.\n');
    expect(gskills(['mine', 'link', collRepo, '--load', '--json'], env).status).toBe(0);
    expect(fs.existsSync(path.join(pluginSkills(paths), 'colliding-skill', 'SKILL.md'))).toBe(true);
    // User creates a tracked skill with the same name in ~/.claude/skills/
    writeSkill(path.join(env.HOME, '.claude', 'skills', 'colliding-skill'), 'colliding-skill', 'Tracked version.\n');
    const refColl = gskills(['mine', 'refresh', '--json'], env);
    expect(refColl.status, refColl.out).toBe(0);
    expect(fs.existsSync(path.join(pluginSkills(paths), 'colliding-skill'))).toBe(false);
    expect(gskills(['doctor', '--json'], env).status).toBe(0);

    // 7. Strict preflight in mine refresh leaves earlier valid skill untouched when later skill adds an escaping symlink
    const multiRepo = path.join(root, 'multi-repo', 'skills');
    const sA = writeSkill(path.join(multiRepo, 'a-valid'), 'a-valid', 'A v1.\n');
    const sB = writeSkill(path.join(multiRepo, 'b-later'), 'b-later', 'B v1.\n');
    expect(gskills(['mine', 'link', multiRepo, '--load', '--json'], env).status).toBe(0);
    fs.writeFileSync(path.join(sA, 'SKILL.md'), '---\nname: a-valid\ndescription: Test skill a-valid.\n---\n\nA v2.\n');
    const outsideFile = path.join(root, 'outside-secret.md');
    fs.writeFileSync(outsideFile, 'secret\n');
    fs.symlinkSync(outsideFile, path.join(sB, 'escape.md'));
    const failMulti = gskills(['mine', 'refresh', '--json'], env);
    expect(failMulti.status).toBe(1);
    expect(fs.readFileSync(path.join(pluginSkills(paths), 'a-valid', 'SKILL.md'), 'utf8')).toContain('A v1.');

    // 8. pluginNeedsRefresh respects custom market parameter
    expect(pluginNeedsRefresh(paths, { plugin: 'gsk', market: 'custom-unregistered' })).toBe(false);
  });

  test('single-skill git repo excludes .git, same-version cache repair heals, local edits preserved/backed up, and corrupt sources.json fails closed', () => {
    const root = testDir('claude-mat-r5-hardening');
    const env = makeClaudeEnv(root);
    const { origin } = publish(root, 'v1.0.0', 'skills-v1', { edit: addStandaloneBrainModes });
    git(origin, 'tag', '-f', 'stable', 'v1.0.0^{}');
    expect(install(origin, ['--standalone', '--release', 'v1.0.0', '--origin', origin, '--harness', 'claude-code', '--yes'], env).status).toBe(0);
    const paths = gskillsPaths(env);

    // 1. Single-skill git repo (root SKILL.md beside .git/ with config and external symlink inside .git/hooks)
    const singleGitRepo = path.join(root, 'solo-git-skill');
    writeSkill(singleGitRepo, 'solo-git-skill', 'Solo git skill v1.\n');
    fs.mkdirSync(path.join(singleGitRepo, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(singleGitRepo, '.git', 'config'), '[remote "origin"]\n\turl = https://example.invalid/private.git\n');
    const extHook = path.join(root, 'external-hook.sh');
    fs.writeFileSync(extHook, '#!/bin/sh\n');
    fs.symlinkSync(extHook, path.join(singleGitRepo, '.git', 'hooks', 'pre-commit'));
    const linkGit = gskills(['mine', 'link', singleGitRepo, '--load', '--json'], env);
    expect(linkGit.status, linkGit.out).toBe(0);
    const matSolo = path.join(pluginSkills(paths), 'solo-git-skill');
    expect(fs.existsSync(path.join(matSolo, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(matSolo, '.git'))).toBe(false);
    const cacheSolo = path.join(installedInstallPath(paths), 'skills', 'solo-git-skill');
    expect(fs.existsSync(path.join(cacheSolo, '.git'))).toBe(false);
    // Refreshing an unchanged single-skill git repo must be a clean no-op (digest ignores .git)
    const refSolo = gskills(['mine', 'refresh', '--json'], env);
    expect(refSolo.status, refSolo.out).toBe(0);
    expect(JSON.parse(refSolo.stdout).updated).toEqual([]);

    // 2. Local edits inside a materialized copy are NOT silently overwritten on mine refresh or sync
    const matSkillFile = path.join(matSolo, 'SKILL.md');
    fs.writeFileSync(matSkillFile, '---\nname: solo-git-skill\ndescription: Test skill solo-git-skill.\n---\n\nUser local edit in Claude plugin.\n');
    const refKeep = gskills(['mine', 'refresh', '--json'], env);
    expect(refKeep.status, refKeep.out).toBe(0);
    const refKeepJson = JSON.parse(refKeep.stdout);
    expect(refKeepJson.skipped.some((s) => s.skill === 'solo-git-skill' && s.reason === 'local-edit')).toBe(true);
    expect(fs.readFileSync(matSkillFile, 'utf8')).toContain('User local edit in Claude plugin.');
    // Idle sync also preserves local edits
    const syncKeep = gskills(['sync', '--json'], env);
    expect(syncKeep.status, syncKeep.out).toBe(0);
    expect(fs.readFileSync(matSkillFile, 'utf8')).toContain('User local edit in Claude plugin.');
    // Explicit mine refresh --force backs up local edits to set-aside/claude-linked-edits/ before refreshing
    const refForce = gskills(['mine', 'refresh', '--force', '--json'], env);
    expect(refForce.status, refForce.out).toBe(0);
    const refForceJson = JSON.parse(refForce.stdout);
    expect(refForceJson.backed_up_edits.length).toBe(1);
    expect(fs.readFileSync(path.join(refForceJson.backed_up_edits[0].backup, 'SKILL.md'), 'utf8')).toContain('User local edit in Claude plugin.');
    expect(fs.readFileSync(matSkillFile, 'utf8')).toContain('Solo git skill v1.');

    // 3. Same-version forced cache repair heals poisoned cache even when claude plugin update is a same-version no-op
    const cacheDirBefore = installedInstallPath(paths);
    const poisonedCacheSkill = path.join(cacheDirBefore, 'skills', 'solo-git-skill');
    fs.rmSync(poisonedCacheSkill, { recursive: true, force: true });
    fs.symlinkSync(singleGitRepo, poisonedCacheSkill);
    expect(findEscapingPluginSymlinks(cacheDirBefore).length).toBeGreaterThan(0);
    expect(pluginNeedsRefresh(paths, { state: readJson(paths.state) })).toBe(true);
    // Marketplace update failure must NOT be silently ignored
    expect(() => refreshInstalledPlugin(paths, readJson(paths.state), { ...env, FAKE_CLAUDE_FAIL_MARKETPLACE_UPDATE: '1' }, { force: true })).toThrow();
    // With FAKE_CLAUDE_SAME_VERSION_NOOP=1, plugin update exits 0 without recopying; fallback reinstall heals cache
    const healSameVer = gskills(['mine', 'refresh', '--json'], { ...env, FAKE_CLAUDE_SAME_VERSION_NOOP: '1' });
    expect(healSameVer.status, healSameVer.out).toBe(0);
    const cacheDirAfter = installedInstallPath(paths);
    expect(findEscapingPluginSymlinks(cacheDirAfter)).toEqual([]);
    expect(fs.lstatSync(path.join(cacheDirAfter, 'skills', 'solo-git-skill')).isSymbolicLink()).toBe(false);

    // 4. pluginNeedsRefresh checks escaping symlinks BEFORE plugin.json/digest and fails closed on broken link + corrupt plugin.json
    const pJsonPath = path.join(path.dirname(pluginSkills(paths)), '.claude-plugin', 'plugin.json');
    const origPluginJson = fs.readFileSync(pJsonPath, 'utf8');
    const brokenEscape = path.join(pluginSkills(paths), 'dangling-escape');
    fs.symlinkSync(path.join(root, 'does-not-exist-outside'), brokenEscape);
    fs.writeFileSync(pJsonPath, '{corrupt json');
    expect(pluginNeedsRefresh(paths, { state: readJson(paths.state) })).toBe(true);
    // Unlink must still work without crashing in claudePluginStamp even with a dangling escaping symlink in pluginSkills
    fs.writeFileSync(pJsonPath, origPluginJson);
    fs.rmSync(brokenEscape, { force: true });
    // Local edit before unlink is backed up to set-aside/claude-linked-edits/
    fs.writeFileSync(matSkillFile, '---\nname: solo-git-skill\ndescription: Test skill solo-git-skill.\n---\n\nUnsaved edit before unlink.\n');
    const unlinkRes = gskills(['mine', 'unlink', singleGitRepo, '--json'], env);
    expect(unlinkRes.status, unlinkRes.out).toBe(0);
    const unlinkJson = JSON.parse(unlinkRes.stdout);
    expect(unlinkJson.backed_up_edits?.length).toBe(1);
    expect(fs.readFileSync(path.join(unlinkJson.backed_up_edits[0].backup, 'SKILL.md'), 'utf8')).toContain('Unsaved edit before unlink.');

    // 5. Corrupt private/sources.json MUST NOT make gskills doctor fail open when escaping symlinks exist
    const privPath = path.join(paths.gskills, 'private', 'sources.json');
    const origPriv = fs.readFileSync(privPath, 'utf8');
    fs.writeFileSync(privPath, '{not valid json');
    const corruptEscape = path.join(pluginSkills(paths), 'corrupt-escape');
    fs.symlinkSync(singleGitRepo, corruptEscape);
    const docCorrupt = gskills(['doctor', '--json'], env);
    expect(docCorrupt.status, docCorrupt.out).toBe(1);
    const docCorruptJson = JSON.parse(docCorrupt.stdout);
    expect(docCorruptJson.doctor.code).toBe('GSKILLS_DOCTOR_CLAUDE_PLUGIN');
    expect(docCorruptJson.doctor.claude_plugin.status).toBe('mismatch');
    fs.rmSync(corruptEscape, { force: true });
    fs.writeFileSync(privPath, origPriv);

    // 6. parseClaudePluginList closes plugin blocks on blank lines/dedent so trailing errors never taint healthy gsk@gsk-local
    const trailingNoise = [
      'Installed plugins:',
      '',
      '  ❯ gsk@gsk-local',
      '    Version: 1.0.0',
      '    Status: ✔ enabled',
      '',
      'Warnings:',
      '  other-local-plugin: partly loaded (Error: Path escapes plugin directory)',
    ].join('\n');
    const parsedClean = parseClaudePluginList(trailingNoise);
    expect(parsedClean.found).toBe(true);
    expect(parsedClean.partly_loaded).toBe(false);
    expect(parsedClean.path_escapes).toBe(false);

    // 7. populatePluginFolder still rejects escaping symlinks under config/.git or lib/.git
    const outsideSecret = path.join(root, 'outside-config-secret.txt');
    fs.writeFileSync(outsideSecret, 'secret\n');
    const cfgGitDir = path.join(paths.config, '.git');
    fs.mkdirSync(cfgGitDir, { recursive: true });
    fs.symlinkSync(outsideSecret, path.join(cfgGitDir, 'leak.txt'));
    const stageTest = path.join(root, 'stage-cfg-git-test');
    expect(() => populatePluginFolder(stageTest, paths, [], '1.0.0', { harness: 'grok' })).toThrow(/points outside allowed gskills roots/);
    fs.rmSync(cfgGitDir, { recursive: true, force: true });

    // 8. doctor does not crash with an unhandled error if claude-marketplace is replaced by a regular file (ENOTDIR), and fails closed
    const mktBackup = path.join(root, 'marketplace-backup');
    const ipPath = path.join(paths.claudePlugins, 'installed_plugins.json');
    const ipBackup = fs.readFileSync(ipPath, 'utf8');
    fs.rmSync(ipPath, { force: true });
    fs.renameSync(paths.marketplace, mktBackup);
    fs.writeFileSync(paths.marketplace, 'not a directory\n');
    const docEnotdir = gskills(['doctor', '--json'], env);
    expect(docEnotdir.status, docEnotdir.out).toBe(1);
    const docEnotdirJson = JSON.parse(docEnotdir.stdout);
    expect(docEnotdirJson.doctor.claude_plugin.status).toBe('mismatch');
    expect(docEnotdirJson.doctor.claude_plugin.cli_reason).toBe('inspect-error');
    fs.rmSync(paths.marketplace, { force: true });
    fs.renameSync(mktBackup, paths.marketplace);
    fs.writeFileSync(ipPath, ipBackup);
  });
});


