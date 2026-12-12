import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { buildManifest, dirSource, INSTALLER_FORMAT, MANIFEST_NAME, manifestDigest, manifestText } from '../../lib/install/manifest.mjs';
import { prepareMerges, save as mineSave } from '../../lib/install/mine.mjs';
import { buildPluginBundle, computeBundleVersion, populatePluginFolder, validateSkillSymlinks } from '../../lib/install/plugin-bundle.mjs';
import { checkoutIdentity, doctor, installedDigest } from '../../lib/install/receipt.mjs';
import { DEFAULT_ORIGIN, fetchRelease, releaseInstallCommand } from '../../lib/install/release.mjs';
import { planSkills, sourceSkills, writeDiff } from '../../lib/install/skills.mjs';
import {
  EXCLUDED_REPO_SKILL_DIRS,
  gskillsPaths,
  hashTree,
  isNonDistributedSkillEntry,
  isNonDistributedSkillPath,
  repoSkillCopyFilter,
  repoSkillsTreeCopyFilter,
  sha256,
  treeDigest,
} from '../../lib/install/util.mjs';
import { inspectHermesHealth } from '../../lib/install/hermes.mjs';
import { commitAll, configSnapshot, git, gskills, install, jsonError, makeLinkedEnv, makeSource, publish, readJson, REPO, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(300_000);

const BOTH = 'claude-code,codex';
const home = (env) => path.join(env.HOME, '.gskills');
const STANDINS = path.join(REPO, 'test', 'install', 'stand-ins');

function makeEnv(root, extra = {}) {
  const base = makeLinkedEnv(root, extra);
  const binDir = shimBin(path.join(root, 'standin-bin'), {
    claude: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(STANDINS, 'claude.mjs')) + ' "$@"',
    codex: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(STANDINS, 'codex.mjs')) + ' "$@"',
    gbrain: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(STANDINS, 'gbrain.mjs')) + ' "$@"',
    hermes: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(STANDINS, 'hermes.mjs')) + ' "$@"',
  });
  return { ...base, PATH: binDir + ':' + base.PATH, GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR: '1' };
}

function writeBrainModes(srcDir) {
  const skillsDir = path.join(srcDir, 'skills');
  const skills = {};
  for (const e of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (e.isDirectory() && fs.existsSync(path.join(skillsDir, e.name, 'SKILL.md'))) {
      skills[e.name] = { brain_mode: 'none' };
    }
  }
  fs.writeFileSync(path.join(srcDir, 'brain-modes.json'), JSON.stringify({ skills }, null, 2) + '\n');
}

function addEvalAndResearchFixture(srcDir, skillName = 'fixture-plain-helper', precheckBody = '// v1 precheck\n') {
  const skillDir = path.join(srcDir, 'skills', skillName);
  fs.mkdirSync(path.join(skillDir, 'evals', 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'evals', 'precheck.mjs'), precheckBody);
  fs.writeFileSync(path.join(skillDir, 'evals', 'tasks', 't01-ec-1.json'), JSON.stringify({ id: 't01-ec-1', edges: ['EC-1'] }) + '\n');
  fs.writeFileSync(path.join(skillDir, 'RESEARCH.md'), '# Research notes\n\nDistributed on demand.\n');
}

describe('centralized non-distributed repo skill helpers', () => {
  test('classifies evals/ entries and repo paths while keeping RESEARCH.md and conventions/ distributed', () => {
    expect(EXCLUDED_REPO_SKILL_DIRS.has('evals')).toBe(true);
    expect(isNonDistributedSkillEntry('evals')).toBe(true);
    expect(isNonDistributedSkillEntry('evals/precheck.mjs')).toBe(true);
    expect(isNonDistributedSkillEntry('./evals/tasks/t01.json')).toBe(true);
    expect(isNonDistributedSkillEntry('RESEARCH.md')).toBe(false);
    expect(isNonDistributedSkillEntry('SKILL.md')).toBe(false);

    expect(isNonDistributedSkillPath('skills/qr-code/evals/precheck.mjs')).toBe(true);
    expect(isNonDistributedSkillPath('skills/qr-code/evals/tasks/t01.json')).toBe(true);
    expect(isNonDistributedSkillPath('skills/qr-code/RESEARCH.md')).toBe(false);
    expect(isNonDistributedSkillPath('skills/qr-code/SKILL.md')).toBe(false);
    expect(isNonDistributedSkillPath('skills/conventions/evals/guide.md')).toBe(false);
    expect(isNonDistributedSkillPath('skills/evals/SKILL.md')).toBe(false);
  });

  test('hashTree excludes top-level evals/ only when excludeTopDirs is passed and stays unfiltered by default', () => {
    const root = testDir('evals-hashtree');
    const skillDir = path.join(root, 'demo');
    fs.mkdirSync(path.join(skillDir, 'evals', 'tasks'), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo\n---\n');
    fs.writeFileSync(path.join(skillDir, 'RESEARCH.md'), '# Research\n');
    fs.writeFileSync(path.join(skillDir, 'evals', 'precheck.mjs'), '// eval\n');
    fs.writeFileSync(path.join(skillDir, 'evals', 'tasks', 't01.json'), '{}\n');

    const unfiltered = hashTree(skillDir);
    expect(Object.keys(unfiltered).sort()).toEqual(['RESEARCH.md', 'SKILL.md', 'evals/precheck.mjs', 'evals/tasks/t01.json']);

    const filtered = hashTree(skillDir, { excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS });
    expect(Object.keys(filtered).sort()).toEqual(['RESEARCH.md', 'SKILL.md']);

    const copiedOne = path.join(root, 'copied-one');
    fs.cpSync(skillDir, copiedOne, { recursive: true, filter: repoSkillCopyFilter(skillDir) });
    expect(fs.existsSync(path.join(copiedOne, 'RESEARCH.md'))).toBe(true);
    expect(fs.existsSync(path.join(copiedOne, 'evals'))).toBe(false);

    const skillsRoot = path.join(root, 'skills-tree');
    fs.cpSync(skillDir, path.join(skillsRoot, 'demo'), { recursive: true });
    const copiedTree = path.join(root, 'copied-tree');
    fs.cpSync(skillsRoot, copiedTree, { recursive: true, filter: repoSkillsTreeCopyFilter(skillsRoot) });
    expect(fs.existsSync(path.join(copiedTree, 'demo', 'RESEARCH.md'))).toBe(true);
    expect(fs.existsSync(path.join(copiedTree, 'demo', 'evals'))).toBe(false);
  });
});

describe('all 7 repo-side evals/ isolation sites preserve user-side edits', () => {
  test('install, copyRuntime, sourceSkills, plugin-bundle, writeDiff, receipt, mine, and Hermes isolate repo evals/ while keeping RESEARCH.md', () => {
    const root = testDir('evals-7-sites');
    const env = makeEnv(root);
    const paths = gskillsPaths(env);
    const cleanSrc = makeSource(root, 'skills-v1', { name: 'clean-src' });
    fs.writeFileSync(path.join(cleanSrc, 'skills', 'fixture-plain-helper', 'RESEARCH.md'), '# Research notes\n\nDistributed on demand.\n');

    const evalSrc = makeSource(root, 'skills-v1', { name: 'eval-src' });
    addEvalAndResearchFixture(evalSrc);
    commitAll(evalSrc);

    // 1. sourceSkills digest is invariant to repo evals/.
    const cleanDigest = sourceSkills(cleanSrc).find((s) => s.name === 'fixture-plain-helper').digest;
    const evalSkill = sourceSkills(evalSrc).find((s) => s.name === 'fixture-plain-helper');
    expect(evalSkill.digest).toBe(cleanDigest);

    // 2. checkoutIdentity ignores uncommitted edits solely inside skills/<slug>/evals/.
    fs.writeFileSync(path.join(evalSrc, 'skills', 'fixture-plain-helper', 'evals', 'precheck.mjs'), '// dirty eval only\n');
    expect(checkoutIdentity(evalSrc).dirty).toBe(false);
    fs.appendFileSync(path.join(evalSrc, 'skills', 'fixture-plain-helper', 'RESEARCH.md'), '\nUpdated.\n');
    expect(checkoutIdentity(evalSrc).dirty).toBe(true);
    // Restore clean research file for install checks.
    fs.writeFileSync(path.join(evalSrc, 'skills', 'fixture-plain-helper', 'RESEARCH.md'), '# Research notes\n\nDistributed on demand.\n');
    fs.writeFileSync(path.join(evalSrc, 'skills', 'fixture-plain-helper', 'evals', 'precheck.mjs'), '// v1 precheck\n');

    // 3. Full install across Claude Code, Codex, and Hermes copies RESEARCH.md and strips evals/ everywhere.
    writeBrainModes(evalSrc);
    const res = install(evalSrc, ['--yes', '--harness', BOTH + ',hermes'], env);
    expect(res.status, res.out).toBe(0);
    expect(fs.existsSync(path.join(paths.skills, 'fixture-plain-helper', 'RESEARCH.md'))).toBe(true);
    expect(fs.existsSync(path.join(paths.skills, 'fixture-plain-helper', 'evals'))).toBe(false);
    expect(fs.existsSync(path.join(paths.app, 'skills', 'fixture-plain-helper', 'RESEARCH.md'))).toBe(true);
    expect(fs.existsSync(path.join(paths.app, 'skills', 'fixture-plain-helper', 'evals'))).toBe(false);
    expect(fs.existsSync(path.join(paths.marketplace, 'plugins', 'gsk', 'skills', 'fixture-plain-helper', 'RESEARCH.md'))).toBe(true);
    expect(fs.existsSync(path.join(paths.marketplace, 'plugins', 'gsk', 'skills', 'fixture-plain-helper', 'evals'))).toBe(false);
    expect(doctor(paths, env)).toMatchObject({ status: 'ok' });
    const hermesHealth = inspectHermesHealth(paths, readJson(paths.state), env);
    expect(hermesHealth.status).toBe('ok');
    expect(hermesHealth.external_dirs_present).toBe(true);
    expect(hermesHealth.skill_drift ?? []).toEqual([]);

    // 4. plugin-bundle.mjs builds from user-side installed paths.skills (already stripped at the repo boundary)
    //    so repo evals/ never enters Grok/Muse/Claude bundles, while shared config/lib trees stay symlink-validated.
    const vInstalled = computeBundleVersion(paths, ['fixture-plain-helper'], '1.0.0');
    const cleanPathsRoot = testDir('evals-clean-bundle-compare');
    const cleanEnv = makeEnv(cleanPathsRoot);
    const cleanPaths = gskillsPaths(cleanEnv);
    expect(install(cleanSrc, ['--yes', '--harness', 'codex'], cleanEnv).status).toBe(0);
    const vClean = computeBundleVersion(cleanPaths, ['fixture-plain-helper'], '1.0.0');
    expect(vInstalled).toBe(vClean);
    for (const harness of ['grok', 'muse']) {
      const bundle = buildPluginBundle(paths, {
        harness,
        names: ['fixture-plain-helper'],
        sources: new Map([['fixture-plain-helper', path.join(paths.skills, 'fixture-plain-helper')]]),
        version: vInstalled,
        allowedRoots: [paths.gskills],
      });
      expect(fs.existsSync(path.join(bundle.dir, 'skills', 'fixture-plain-helper', 'RESEARCH.md'))).toBe(true);
      expect(fs.existsSync(path.join(bundle.dir, 'skills', 'fixture-plain-helper', 'evals'))).toBe(false);
    }
    // Symlink validation must NEVER skip evals/ under shared config/lib trees or user skills.
    const outsideSecret = path.join(root, 'outside-secret.txt');
    fs.writeFileSync(outsideSecret, 'outside\n');
    fs.mkdirSync(path.join(paths.config, 'evals'), { recursive: true });
    fs.symlinkSync(outsideSecret, path.join(paths.config, 'evals', 'escape.txt'));
    expect(() => validateSkillSymlinks(paths.config, [paths.gskills], 'config', 'grok')).toThrow(/points outside allowed gskills roots/);
    fs.rmSync(path.join(paths.config, 'evals'), { recursive: true, force: true });

    // 5. writeDiff excludes repo evals/ so upgrade diffs never show evals/ as upstream additions.
    fs.appendFileSync(path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md'), '\nlocal user edit\n');
    const patchFile = writeDiff(paths, evalSkill);
    const patchText = fs.readFileSync(patchFile, 'utf8');
    expect(patchText).toContain('local user edit');
    expect(patchText).not.toContain('precheck.mjs');
    expect(patchText).not.toContain('t01-ec-1.json');

    // writeDiff also supports plain file targets (such as config/models.json) without ENOTDIR.
    const cfgA = path.join(root, 'cfg-a.json');
    const cfgB = path.join(root, 'cfg-b.json');
    fs.writeFileSync(cfgA, '{"about":"mine"}\n');
    fs.writeFileSync(cfgB, '{"about":"upstream"}\n');
    const filePatch = writeDiff(paths, { name: 'config/models.json', dest: cfgA, dir: cfgB });
    expect(fs.readFileSync(filePatch, 'utf8')).toContain('upstream');

    // 6. mine.mjs save + prepareMerges never pulls repo evals/ into theirs/merged trees.
    const saved = mineSave(paths, env, { skill: 'fixture-plain-helper' });
    expect(saved.saved.some((s) => s.skill === 'fixture-plain-helper')).toBe(true);
    const nextUpstream = makeSource(root, 'skills-v1', { name: 'eval-src-v2' });
    addEvalAndResearchFixture(nextUpstream, 'fixture-plain-helper', '// v2 precheck\n');
    fs.writeFileSync(path.join(nextUpstream, 'skills', 'fixture-plain-helper', 'RESEARCH.md'), '# Research notes v2\n\nNew section.\n');
    const nextSkill = sourceSkills(nextUpstream).find((s) => s.name === 'fixture-plain-helper');
    const state = readJson(paths.state);
    const prepared = prepareMerges(paths, env, state, [nextSkill], { release: 'v2.0.0', dryRun: true });
    expect(prepared.length).toBe(1);
    expect(prepared[0].state).toBe('clean');
    expect(prepared[0].files.some((f) => f.path.startsWith('evals/'))).toBe(false);
    expect(prepared[0].files.some((f) => f.path === 'RESEARCH.md')).toBe(true);
  });

  test('user-created files inside ~/.gskills/skills/<slug>/evals/ stay hashed unfiltered and are preserved across upgrades', () => {
    const root = testDir('evals-user-preserved');
    const env = makeEnv(root);
    const paths = gskillsPaths(env);
    const v1 = makeSource(root, 'skills-v1', { name: 'src-v1' });
    addEvalAndResearchFixture(v1, 'fixture-plain-helper', '// repo v1\n');
    expect(install(v1, ['--yes', '--harness', 'codex'], env).status).toBe(0);
    const beforeDigest = installedDigest(path.join(paths.skills, 'fixture-plain-helper'));

    const beforeBundleVersion = computeBundleVersion(paths, ['fixture-plain-helper'], '1.0.0');

    // User creates their own evals/ directory inside ~/.gskills/skills/fixture-plain-helper/.
    const userEvalFile = path.join(paths.skills, 'fixture-plain-helper', 'evals', 'my-custom-notes.md');
    fs.mkdirSync(path.dirname(userEvalFile), { recursive: true });
    fs.writeFileSync(userEvalFile, '# My local notes\n');
    expect(installedDigest(path.join(paths.skills, 'fixture-plain-helper'))).not.toBe(beforeDigest);
    // Plugin bundles (Claude Code, Grok, Muse) preserve user-created evals/ and reflect edits in computeBundleVersion.
    const afterBundleVersion = computeBundleVersion(paths, ['fixture-plain-helper'], '1.0.0');
    expect(afterBundleVersion).not.toBe(beforeBundleVersion);
    const claudeStage = path.join(root, 'claude-stage');
    populatePluginFolder(claudeStage, paths, ['fixture-plain-helper'], afterBundleVersion, { harness: 'claude-code', validateLinks: false });
    expect(fs.existsSync(path.join(claudeStage, 'skills', 'fixture-plain-helper', 'evals', 'my-custom-notes.md'))).toBe(true);
    const grokBundle = buildPluginBundle(paths, {
      harness: 'grok',
      names: ['fixture-plain-helper'],
      sources: new Map([['fixture-plain-helper', path.join(paths.skills, 'fixture-plain-helper')]]),
      version: afterBundleVersion,
      allowedRoots: [paths.gskills],
    });
    expect(fs.existsSync(path.join(grokBundle.dir, 'skills', 'fixture-plain-helper', 'evals', 'my-custom-notes.md'))).toBe(true);

    // planSkills must detect the local edit (keep on same upstream, conflict on changed upstream) rather than silently overwriting.
    const state = readJson(paths.state);
    const samePlan = planSkills(paths, state, sourceSkills(v1), new Map(), new Map(), ['codex']);
    expect(samePlan.keep.map((s) => s.name)).toContain('fixture-plain-helper');
    expect(samePlan.same.map((s) => s.name)).not.toContain('fixture-plain-helper');

    const v2 = makeSource(root, 'skills-v2', { name: 'src-v2' });
    addEvalAndResearchFixture(v2, 'fixture-plain-helper', '// repo v2\n');
    const upg = install(v2, ['--yes', '--harness', 'codex'], env);
    expect(upg.status, upg.out).toBe(0);
    expect(fs.existsSync(userEvalFile)).toBe(true);
    expect(fs.readFileSync(userEvalFile, 'utf8')).toBe('# My local notes\n');
    expect(readJson(paths.receipt).skills['fixture-plain-helper'].status).toBe('kept');
    // Save-first saves the user's local evals/ file into ~/.gskills/mine, so doctor classifies it as 'mine' (never 'ok').
    expect(['edit_retained', 'mine']).toContain(doctor(paths, env).skills.find((s) => s.name === 'fixture-plain-helper').outcome);
  });
});

describe('release manifest v3/v4 compatibility and pin-preserving upgrade refusal', () => {
  test('legacy v3 manifests stay byte-for-byte compatible when no skills/*/evals/ exists, and v4 installer verifies them cleanly', () => {
    const root = testDir('manifest-v3-compat');
    const env = makeEnv(root);
    const runner = makeSource(root, 'skills-v1', { name: 'runner' });
    // Without brain-modes.json (guard.json only) stays format 2; with brain-modes.json stays format 3.
    const v2 = publish(root, 'v2.0.0', 'skills-v1');
    expect(JSON.parse(v2.text).installer_min).toBe(2);

    const v3 = publish(root, 'v3.0.0', 'skills-v1', { edit: (dir) => writeBrainModes(dir) });
    const parsed = JSON.parse(v3.text);
    expect(parsed.installer_min).toBe(3);
    expect(INSTALLER_FORMAT).toBe(5);

    // Verify exact legacy v3 evaluated_digest formula (no evals key when none exist).
    const helper = parsed.skills.find((k) => k.name === 'fixture-plain-helper');
    const expectedCases = treeDigest({});
    const expectedEval = sha256(JSON.stringify({
      distribution: helper.distribution_digest,
      runtime: parsed.runtime_digest,
      resolver: parsed.requires.gbrain.version,
      cases: expectedCases,
    }));
    expect(helper.evaluated_digest).toBe(expectedEval);

    // Patched v4 installer installs and verifies the legacy v3 release cleanly.
    const r = install(runner, ['--yes', '--harness', 'codex', '--release', 'v3.0.0', '--origin', v3.origin, '--expect-commit', v3.commit, '--expect-manifest', v3.sha], env);
    expect(r.status, r.out).toBe(0);
    expect(doctor(gskillsPaths(env), env)).toMatchObject({ status: 'ok' });
  });

  test('frozen shipped v3 refusal behavior is distinct from patched-client pin preservation', () => {
    const root = testDir('v3-vs-patched-pins');
    const v4 = publish(root, 'v4.0.0', 'skills-v1', { edit: (dir) => addEvalAndResearchFixture(dir) });
    const manifest = JSON.parse(v4.text);
    expect(manifest.installer_min).toBe(4);

    // (a) Frozen shipped v3 client check: format 3 cannot read installer_min 4 and refuses before mutating disk.
    const FROZEN_V3_FORMAT = 3;
    const frozenV3Accepts = manifest.schema_version <= 1 && manifest.installer_min <= FROZEN_V3_FORMAT;
    expect(frozenV3Accepts).toBe(false);

    // (b) Patched client pin-preserving helper preserves --origin, --expect-commit, and --expect-manifest.
    const withAllPins = releaseInstallCommand({
      tag: 'v4.0.0',
      origin: '/tmp/custom mirror/gskills.git',
      expectCommit: 'a'.repeat(40),
      expectManifest: 'b'.repeat(64),
    });
    expect(withAllPins).toBe(
      "install.mjs --release v4.0.0 --origin '/tmp/custom mirror/gskills.git' --expect-commit " + 'a'.repeat(40) + ' --expect-manifest ' + 'b'.repeat(64),
    );
    const defaultOriginPins = releaseInstallCommand({
      tag: 'v4.0.0',
      origin: DEFAULT_ORIGIN,
      expectCommit: 'c'.repeat(40),
      expectManifest: 'd'.repeat(64),
    });
    expect(defaultOriginPins).toContain('--origin ' + DEFAULT_ORIGIN);
    expect(defaultOriginPins).toContain('--expect-commit ' + 'c'.repeat(40));
    expect(defaultOriginPins).toContain('--expect-manifest ' + 'd'.repeat(64));
  });

  test('v4 manifest builds, verifies, installs, and supports follow-up set changes when skills/<slug>/evals/ exists', () => {
    const root = testDir('manifest-v4-build-verify');
    const env = makeEnv(root);
    const paths = gskillsPaths(env);
    const runner = makeSource(root, 'skills-v1', { name: 'runner' });

    const baseSrc = makeSource(root, 'skills-v1', { name: 'base-no-evals' });
    fs.writeFileSync(path.join(baseSrc, 'skills', 'fixture-plain-helper', 'RESEARCH.md'), '# Research notes\n\nDistributed on demand.\n');
    const baseManifest = buildManifest(dirSource(baseSrc), { commit: null, tag: null });

    const v4 = publish(root, 'v4.0.0', 'skills-v1', { edit: (dir) => addEvalAndResearchFixture(dir, 'fixture-plain-helper', '// v4 precheck\n') });
    const v4Manifest = JSON.parse(v4.text);
    expect(v4Manifest.installer_min).toBe(4);
    expect(v4Manifest.files.some((f) => f.path === 'skills/fixture-plain-helper/evals/precheck.mjs')).toBe(true);
    expect(v4Manifest.files.some((f) => f.path === 'skills/fixture-plain-helper/RESEARCH.md')).toBe(true);

    // distribution_digest and payload_digest are invariant to evals/, while evaluated_digest tracks evals/.
    const baseSkill = baseManifest.skills.find((k) => k.name === 'fixture-plain-helper');
    const v4Skill = v4Manifest.skills.find((k) => k.name === 'fixture-plain-helper');
    expect(v4Skill.distribution_digest).toBe(baseSkill.distribution_digest);
    expect(v4Manifest.payload_digest).toBe(baseManifest.payload_digest);
    expect(v4Skill.evaluated_digest).not.toBe(baseSkill.evaluated_digest);

    // Changing only evals/precheck.mjs changes evaluated_digest without changing distribution_digest or payload_digest.
    const v4b = publish(root, 'v4.0.1', 'skills-v1', { edit: (dir) => addEvalAndResearchFixture(dir, 'fixture-plain-helper', '// v4.0.1 precheck\n') });
    const v4bManifest = JSON.parse(v4b.text);
    const v4bSkill = v4bManifest.skills.find((k) => k.name === 'fixture-plain-helper');
    expect(v4bSkill.distribution_digest).toBe(v4Skill.distribution_digest);
    expect(v4bManifest.payload_digest).toBe(v4Manifest.payload_digest);
    expect(v4bSkill.evaluated_digest).not.toBe(v4Skill.evaluated_digest);

    // fetchRelease strips evals/ from its returned source directory before install runs.
    const fetched = fetchRelease({ tag: 'v4.0.0', origin: v4.origin, expectCommit: v4.commit, expectManifest: v4.sha, runtimeDir: runner, env });
    try {
      expect(fs.existsSync(path.join(fetched.srcDir, 'skills', 'fixture-plain-helper', 'RESEARCH.md'))).toBe(true);
      expect(fs.existsSync(path.join(fetched.srcDir, 'skills', 'fixture-plain-helper', 'evals'))).toBe(false);
    } finally {
      fetched.cleanup();
    }

    // Full release install succeeds and leaves zero evals/ on disk.
    const r = install(runner, ['--yes', '--harness', BOTH, '--release', 'v4.0.0', '--origin', v4.origin, '--expect-commit', v4.commit, '--expect-manifest', v4.sha], env);
    expect(r.status, r.out).toBe(0);
    expect(fs.existsSync(path.join(paths.skills, 'fixture-plain-helper', 'RESEARCH.md'))).toBe(true);
    expect(fs.existsSync(path.join(paths.skills, 'fixture-plain-helper', 'evals'))).toBe(false);
    expect(fs.existsSync(path.join(paths.app, 'skills', 'fixture-plain-helper', 'evals'))).toBe(false);
    expect(fs.existsSync(path.join(paths.marketplace, 'plugins', 'gsk', 'skills', 'fixture-plain-helper', 'evals'))).toBe(false);
    expect(doctor(paths, env)).toMatchObject({ status: 'ok' });

    // Follow-up set install from ~/.gskills/app validates the original v4 gskills-manifest.json against stripped app/skills/.
    const setsPath = path.join(paths.app, 'sets.json');
    if (fs.existsSync(setsPath)) {
      const setsDoc = readJson(setsPath);
      const optionalSet = Object.keys(setsDoc.sets).find((s) => s !== 'default');
      if (optionalSet) {
        const added = gskills(['add', optionalSet, '--yes'], env);
        expect(added.status, added.out).toBe(0);
        expect(doctor(paths, env)).toMatchObject({ status: 'ok' });
      }
    }
  });

  test('v5 provenance-stamped skills bump installer_min to 5, refuse frozen v4 clients, and install cleanly under v5', () => {
    const root = testDir('manifest-v5-provenance');
    const env = makeEnv(root);
    const runner = makeSource(root, 'skills-v1', { name: 'runner' });
    const v5 = publish(root, 'v5.0.0', 'skills-v1', {
      edit: (dir) => {
        const skillPath = path.join(dir, 'skills', 'fixture-plain-helper', 'SKILL.md');
        const raw = fs.readFileSync(skillPath, 'utf8');
        const stamped = raw.replace(
          '\n---\n',
          '\nauthored_by: human\nupdated_at: "2026-12-11"\ndo_not_use_when:\n  - "Not for unrelated edits."\n---\n',
        );
        fs.writeFileSync(skillPath, stamped);
      },
    });
    const manifest = JSON.parse(v5.text);
    expect(manifest.installer_min).toBe(5);
    const FROZEN_V4_FORMAT = 4;
    expect(manifest.installer_min <= FROZEN_V4_FORMAT).toBe(false);

    // use_when shorthand alone also requires v5 load-check support -> installer_min: 5
    const v5UseWhen = publish(root, 'v5.0.1', 'skills-v1', {
      edit: (dir) => {
        const skillPath = path.join(dir, 'skills', 'fixture-plain-helper', 'SKILL.md');
        const raw = fs.readFileSync(skillPath, 'utf8');
        fs.writeFileSync(skillPath, raw.replace('\n---\n', '\nuse_when:\n  - "When validating v5 shorthand"\n---\n'));
      },
    });
    expect(JSON.parse(v5UseWhen.text).installer_min).toBe(5);

    const r = install(runner, ['--yes', '--harness', 'codex', '--release', 'v5.0.0', '--origin', v5.origin, '--expect-commit', v5.commit, '--expect-manifest', v5.sha], env);
    expect(r.status, r.out).toBe(0);
    expect(doctor(gskillsPaths(env), env)).toMatchObject({ status: 'ok' });
  });

  test('forward v5-reads-v6 graceful refusal preserves --origin, --expect-commit, and --expect-manifest with zero side effects', () => {
    const root = testDir('manifest-v5-reads-v6');
    const env = makeEnv(root);
    const runner = makeSource(root, 'skills-v1', { name: 'runner' });
    const v4 = publish(root, 'v6.0.0', 'skills-v1', { edit: (dir) => addEvalAndResearchFixture(dir) });

    // Rewrite manifest/v6.0.0 blob to declare future installer_min: INSTALLER_FORMAT + 1.
    const futureFormat = INSTALLER_FORMAT + 1;
    const futureManifest = { ...JSON.parse(v4.text), installer_min: futureFormat };
    const futureFile = path.join(root, 'future-manifest.json');
    const futureRaw = manifestText(futureManifest);
    const futureSha = manifestDigest(futureManifest);
    fs.writeFileSync(futureFile, futureRaw);
    git(v4.origin, 'tag', '-f', 'manifest/v6.0.0', git(v4.origin, 'hash-object', '-w', futureFile));

    const before = configSnapshot(env);
    const r = install(
      runner,
      ['--yes', '--harness', 'codex', '--json', '--release', 'v6.0.0', '--origin', v4.origin, '--expect-commit', v4.commit, '--expect-manifest', futureSha],
      env,
    );
    expect(r.status).toBe(1);
    expect(configSnapshot(env)).toEqual(before);
    expect(fs.existsSync(home(env))).toBe(false);

    const err = jsonError(r);
    expect(err).toMatchObject({
      code: 'GSKILLS_RELEASE_INCOMPATIBLE',
      side_effects: 'none',
      context: { operation: 'manifest format', origin: v4.origin, tag: 'v6.0.0', expected: INSTALLER_FORMAT, actual: futureFormat },
    });
    expect(err.fix).toContain('--release v6.0.0');
    expect(err.fix).toContain('--origin ' + v4.origin);
    expect(err.fix).toContain('--expect-commit ' + v4.commit);
    expect(err.fix).toContain('--expect-manifest ' + futureSha);

    // Direct directory-shipped future manifest is also refused cleanly with GSKILLS_RELEASE_INCOMPATIBLE.
    const localFuture = makeSource(root, 'skills-v1', { name: 'local-future' });
    fs.writeFileSync(path.join(localFuture, MANIFEST_NAME), futureRaw);
    const localRes = install(localFuture, ['--yes', '--harness', 'codex', '--json'], env);
    expect(localRes.status).toBe(1);
    expect(jsonError(localRes)).toMatchObject({ code: 'GSKILLS_RELEASE_INCOMPATIBLE', context: { expected: INSTALLER_FORMAT, actual: futureFormat } });
    expect(fs.existsSync(home(env))).toBe(false);

    for (const missingField of ['schema_version', 'installer_min']) {
      const partial = { ...JSON.parse(v4.text) };
      delete partial[missingField];
      const partialDir = makeSource(root, 'skills-v1', { name: 'missing-' + missingField });
      fs.writeFileSync(path.join(partialDir, MANIFEST_NAME), manifestText(partial));
      const res = install(partialDir, ['--yes', '--harness', 'codex', '--json'], env);
      expect(res.status).toBe(1);
      expect(jsonError(res).code).toBe('GSKILLS_RELEASE_INCOMPATIBLE');
    }
  });

  test('symlinked repo skills/<slug>/evals is excluded consistently by copy filters (with or without dereference) and hashTree', () => {
    const root = testDir('evals-symlink-consistency');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope\n');
    const skillsRoot = path.join(root, 'skills');
    const skillDir = path.join(skillsRoot, 'demo');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo\n---\n# Demo\n');
    fs.symlinkSync(outside, path.join(skillDir, 'evals'));

    const destDeref = path.join(root, 'dest-deref');
    fs.cpSync(skillDir, destDeref, { recursive: true, dereference: true, filter: repoSkillCopyFilter(skillDir) });
    expect(fs.existsSync(path.join(destDeref, 'evals'))).toBe(false);
    expect(treeDigest(hashTree(skillDir, { excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS }))).toBe(treeDigest(hashTree(destDeref)));

    const destRuntime = path.join(root, 'dest-runtime');
    fs.cpSync(skillsRoot, destRuntime, { recursive: true, filter: repoSkillsTreeCopyFilter(skillsRoot) });
    expect(fs.lstatSync(path.join(destRuntime, 'demo', 'evals'), { throwIfNoEntry: false })).toBeUndefined();

    const fileSkill = path.join(skillsRoot, 'regular');
    fs.mkdirSync(fileSkill, { recursive: true });
    fs.writeFileSync(path.join(fileSkill, 'SKILL.md'), '---\nname: regular\n---\n');
    fs.writeFileSync(path.join(fileSkill, 'evals'), 'plain file\n');
    const destRegular = path.join(root, 'dest-regular');
    fs.cpSync(fileSkill, destRegular, { recursive: true, filter: repoSkillCopyFilter(fileSkill) });
    expect(fs.readFileSync(path.join(destRegular, 'evals'), 'utf8')).toBe('plain file\n');
  });
});
