import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { checkpointPath, writeBatch } from '../../lib/install/mine-batch.mjs';
import {
  checkHostOwnership,
  checkHostRootsStale,
  collectHostCandidateKeys,
  discoverSkillsInRoot,
  HOST_DOCS_LINK,
  HOST_REF,
  HOST_RECORDS,
  hostDiff,
  hostGuardFolders,
  hostLauncherIsUsers,
  hostLauncherKind,
  hostLauncherPath,
  hostOffFile,
  hostRootsFile,
  hostRootsView,
  hostSaveStateFile,
  hostStatus,
  previewHost,
  readHostRoots,
  readHostSaveState,
  refreshHostRoots,
  resolveHostNameFromLiveAndRecords,
  ROOTS_POLICY_GEN,
  updateHostLauncherAfterRollback,
  writeHostLauncher,
} from '../../lib/install/mine-host.mjs';
import { autoCaptureOpenclaw, saveHost } from '../../lib/install/mine.mjs';
import {
  classifyOverlappingPaths,
  enumerateHarnessEntries,
  overlapsHostRoot,
  verifyWriteBackTarget,
} from '../../lib/install/mine-track.mjs';
import { gskillsPaths } from '../../lib/install/util.mjs';
import { bun, git, gskills, install, jsonError, makeEnv, makeSource, manifestPath, readJson, REPO, run, shimBin, snapshot, testDir } from './helpers.mjs';

setDefaultTimeout(180_000);

const CLI = path.join(REPO, 'lib', 'install', 'cli.mjs');
const FLOOR = String(readJson(manifestPath()).requires.gbrain.version);

function writeSkill(dir, name, body = 'Clean skill body.\n', extra = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    '---\nname: ' + name + '\ndescription: Use when testing ' + name + '.\n---\n\n' + body,
  );
  for (const [rel, data] of Object.entries(extra)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  }
}

const CONFIG_SHIM = [
  "import fs from 'node:fs';",
  "const [root, , verb, , value, ...flags] = process.argv.slice(2);",
  "const file = root + '/extra-dirs.json';",
  "const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined);",
  "if (verb === 'get') {",
  "  const cur = read();",
  "  if (cur === undefined) { console.log(JSON.stringify({ ok: false, error: { type: 'cli_error', message: 'Config path is valid but unset: skills.load.extraDirs.' } })); process.exit(1); }",
  "  console.log(JSON.stringify(cur)); process.exit(0);",
  "}",
  "if (verb === 'unset') { fs.rmSync(file, { force: true }); process.exit(0); }",
  "const cur = read();",
  "const i = flags.indexOf('--expect-current-json');",
  "const ok = flags.includes('--expect-current-absent') ? cur === undefined : i < 0 || JSON.stringify(JSON.parse(flags[i + 1])) === JSON.stringify(cur);",
  "if (!ok) { console.error('Config change declined.'); process.exit(1); }",
  "fs.writeFileSync(file, JSON.stringify(JSON.parse(value)));",
  "console.log('Updated skills.load.extraDirs. No gateway restart needed.');",
].join('\n') + '\n';

const SKILLS_SHIM = [
  "import fs from 'node:fs';",
  "const [root, , verb, ...rest] = process.argv.slice(2);",
  "const data = JSON.parse(fs.readFileSync(root + '/oc-meta.json', 'utf8'));",
  "if (data.fail) { console.error('openclaw offline'); process.exit(1); }",
  "if (verb === 'list') {",
  "  const ai = rest.indexOf('--agent');",
  "  const id = ai >= 0 ? rest[ai + 1] : 'main';",
  "  const out = { skills: data.skillsByAgent?.[id] ?? [] };",
  "  if (data.workspaceDirByAgent?.[id]) out.workspaceDir = data.workspaceDirByAgent[id];",
  "  console.log(JSON.stringify(out));",
  "  process.exit(0);",
  "}",
  "if (verb === 'info') {",
  "  const name = rest[0];",
  "  const info = data.skillsInfo?.[name];",
  "  if (!info) { console.error('Skill not found'); process.exit(1); }",
  "  console.log(JSON.stringify(info));",
  "  process.exit(0);",
  "}",
  "console.error('unsupported'); process.exit(1);",
].join('\n') + '\n';

const AGENTS_SHIM = [
  "import fs from 'node:fs';",
  "const data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));",
  "if (data.fail) { console.error('openclaw offline'); process.exit(1); }",
  "console.log(JSON.stringify(process.argv[3] === 'cfg' ? data.agents : (data.roster ?? [{ id: 'main', isDefault: true }])));",
].join('\n') + '\n';

// Answers "gateway call skills.status" only when oc-meta.json holds
// gatewaySkills; with none, no gateway answers (the stand-in's default).
const GATEWAY_SHIM = [
  "import fs from 'node:fs';",
  "const data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));",
  "if (!Array.isArray(data.gatewaySkills)) process.exit(0);",
  "console.log(JSON.stringify({ skills: data.gatewaySkills }));",
].join('\n') + '\n';

// Builds a full installable OpenClaw stand-in supporting real install.mjs,
// gskills CLI, non-default profiles, extraDirs, and env -i cron launcher tests.
function makeInstallableHost(label, {
  profile = null,
  customConfigPath = null,
  extraDirs = undefined,
  skillsByAgent = {},
  gskillsHomeName = 'gskills-home',
  sharedRoot = null,
  homeDir = null,
} = {}) {
  const root = sharedRoot ?? testDir('oc-cli-' + label);
  const sub = sharedRoot ? path.join(root, label) : root;
  fs.mkdirSync(sub, { recursive: true });
  const userHome = homeDir ?? path.join(root, 'home');
  fs.mkdirSync(userHome, { recursive: true });

  const stateDir = profile
    ? path.join(userHome, '.openclaw-' + profile)
    : path.join(sub, 'oc-state');
  const wsMain = path.join(sub, 'ws-main');
  fs.mkdirSync(path.join(stateDir, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(wsMain, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(wsMain, '.agents', 'skills'), { recursive: true });

  const configPath = customConfigPath ?? path.join(stateDir, 'openclaw.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const agentsCfg = { entries: { main: { workspace: wsMain } } };
  fs.writeFileSync(configPath, JSON.stringify({
    agents: agentsCfg,
    ...(extraDirs !== undefined ? { skills: { load: { extraDirs } } } : {}),
  }, null, 2));

  const metaPath = path.join(sub, 'oc-meta.json');
  fs.writeFileSync(metaPath, JSON.stringify({
    fail: false,
    roster: [{ id: 'main', isDefault: true }],
    agents: agentsCfg,
    skillsByAgent,
  }, null, 2));

  fs.writeFileSync(path.join(sub, 'config-shim.mjs'), CONFIG_SHIM);
  fs.writeFileSync(path.join(sub, 'skills-shim.mjs'), SKILLS_SHIM);
  fs.writeFileSync(path.join(sub, 'agents-shim.mjs'), AGENTS_SHIM);
  fs.writeFileSync(path.join(sub, 'gateway-shim.mjs'), GATEWAY_SHIM);
  if (extraDirs !== undefined) fs.writeFileSync(path.join(sub, 'extra-dirs.json'), JSON.stringify(extraDirs));

  const ocLog = path.join(sub, 'openclaw.log');
  const scripts = {
    openclaw: [
      'echo "$*" >> ' + JSON.stringify(ocLog),
      '[ "$1" = --version ] && { echo "OpenClaw 2026.11.4 (test)"; exit 0; }',
      'case "$1 $3" in "config skills.load.extraDirs") exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(sub, 'config-shim.mjs')) + ' ' + JSON.stringify(sub) + ' "$@";; esac',
      '[ "$1" = skills ] && exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(sub, 'skills-shim.mjs')) + ' ' + JSON.stringify(sub) + ' "$@"',
      '[ "$1 $2 $3" = "config get agents" ] && exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(sub, 'agents-shim.mjs')) + ' ' + JSON.stringify(metaPath) + ' cfg',
      '[ "$1 $2" = "agents list" ] && exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(sub, 'agents-shim.mjs')) + ' ' + JSON.stringify(metaPath),
      '[ "$1 $2 $3" = "gateway call skills.status" ] && exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(sub, 'gateway-shim.mjs')) + ' ' + JSON.stringify(metaPath),
      'exit 0',
    ].join('\n'),
    gbrain: [
      '[ "$1" = --version ] && { echo "gbrain ' + FLOOR + '"; exit 0; }',
      '[ "$1" = config ] && [ "$2" = get ] && exit 1',
      'exit 0',
    ].join('\n'),
  };

  const bunOnly = path.join(sub, 'bun-only');
  fs.mkdirSync(bunOnly, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bunOnly, 'bun'));
  const gskillsHome = path.join(sub, gskillsHomeName);
  const env = makeEnv(sub, {
    HOME: userHome,
    PATH: shimBin(sub, scripts) + ':' + bunOnly + ':/usr/bin:/bin',
    GSKILLS_HOME: gskillsHome,
    ...(profile ? { OPENCLAW_PROFILE: profile } : { OPENCLAW_STATE_DIR: stateDir }),
    ...(customConfigPath ? { OPENCLAW_CONFIG_PATH: customConfigPath } : {}),
    GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR: '',
  });
  if (profile) delete env.OPENCLAW_STATE_DIR;
  const src = makeSource(sub, 'skills-v1');
  const setFail = (fail) => {
    const d = readJson(metaPath);
    d.fail = fail;
    fs.writeFileSync(metaPath, JSON.stringify(d, null, 2));
  };
  const setGatewaySkills = (gatewaySkills) => {
    const d = readJson(metaPath);
    if (gatewaySkills) d.gatewaySkills = gatewaySkills;
    else delete d.gatewaySkills;
    fs.writeFileSync(metaPath, JSON.stringify(d, null, 2));
  };
  const setExtraDirs = (dirs) => {
    const cfg = readJson(configPath);
    cfg.skills = { load: { extraDirs: dirs } };
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));
    fs.writeFileSync(path.join(sub, 'extra-dirs.json'), JSON.stringify(dirs));
  };
  return { root: sub, userHome, stateDir, configPath, wsMain, env, paths: gskillsPaths(env), src, setFail, setGatewaySkills, setExtraDirs, metaPath, ocLog };
}

const mineRun = (env, ...args) => run(bun(), [CLI, 'mine', ...args], env);
const mineJson = (env, ...args) => {
  const r = mineRun(env, ...args, '--json');
  const lines = r.stdout.trim().split('\n').filter(Boolean);
  let parsed = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    try { parsed = JSON.parse(lines[i]); break; } catch {}
  }
  return { ...r, json: parsed, error: jsonError(r) };
};

const parseLastJsonLine = (stdout, key) => {
  const lines = stdout.trim().split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(lines[i]);
      if (!key || key in obj) return obj;
    } catch {}
  }
  return null;
};

describe('Stage 2 PR 12a-2: Part 1 pre-enable hardening fixes', () => {
  test('Fix 1: checkpoint cleanup refuses non-staging refs and marks_file outside privateDir', () => {
    const h = makeInstallableHost('fix1-ckpt');
    writeSkill(path.join(h.wsMain, 'skills', 'alpha'), 'alpha', 'Initial alpha.\n');
    expect(install(h.src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);

    const repo = h.paths.mine;
    const privDir = path.join(h.paths.gskills, 'private');
    const innocent = path.join(h.root, 'do-not-delete.txt');
    fs.writeFileSync(innocent, 'keep me\n');
    const symMarks = path.join(privDir, 'evil.marks');
    fs.symlinkSync(innocent, symMarks);

    const blob = spawnSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: 'ok\n', encoding: 'utf8' }).stdout.trim();
    const tree = spawnSync('git', ['-C', repo, 'mktree'], { input: '100644 blob ' + blob + '\ta.txt\n', encoding: 'utf8' }).stdout.trim();
    const mainCommit = spawnSync('git', ['-C', repo, 'commit-tree', tree, '-m', 'keep main'], {
      encoding: 'utf8',
      env: { ...h.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
    }).stdout.trim();
    git(repo, 'update-ref', 'refs/heads/main', mainCommit);

    fs.writeFileSync(checkpointPath(privDir), JSON.stringify({
      schema: 1,
      phase: 'streaming',
      scratch_ref: 'refs/heads/main',
      scratch_records_ref: 'refs/gskills/host',
      marks_file: innocent,
      binding: { base_target: 'deadbeef' },
    }));

    writeSkill(path.join(h.wsMain, 'skills', 'alpha'), 'alpha', 'Updated alpha v2.\n');
    expect(saveHost(h.paths, h.env).exit_code).toBe(0);
    expect(git(repo, 'rev-parse', 'refs/heads/main').trim()).toBe(mainCommit);
    expect(fs.readFileSync(innocent, 'utf8')).toBe('keep me\n');

    fs.writeFileSync(checkpointPath(privDir), JSON.stringify({
      schema: 1,
      phase: 'streaming',
      scratch_ref: 'refs/gskills/host-staging/fake',
      scratch_records_ref: 'refs/gskills/host-staging/fake-recs',
      marks_file: symMarks,
      binding: { base_target: 'deadbeef' },
    }));
    writeSkill(path.join(h.wsMain, 'skills', 'alpha'), 'alpha', 'Updated alpha v3.\n');
    expect(saveHost(h.paths, h.env).exit_code).toBe(0);
    expect(fs.readFileSync(innocent, 'utf8')).toBe('keep me\n');
  });

  test('Fix 2a & 2b: refuseHostOverlap checks skills.load.extraDirs and mine save blocks setupMismatch before Stage 0 save()', () => {
    const h = makeInstallableHost('fix2-overlap');
    expect(install(h.src, ['--harness', 'openclaw', '--yes', '--no-host-history'], h.env).status).toBe(0);

    const badExtraCfg = JSON.parse(fs.readFileSync(h.configPath, 'utf8'));
    badExtraCfg.skills = { load: { extraDirs: [h.paths.gskills] } };
    fs.writeFileSync(h.configPath, JSON.stringify(badExtraCfg, null, 2));
    const ovErr = mineJson(h.env, 'host', 'on');
    expect(ovErr.status).toBe(2);
    expect(ovErr.error.code).toBe('GSKILLS_USAGE');

    badExtraCfg.skills = { load: { extraDirs: [h.paths.skills] } };
    fs.writeFileSync(h.configPath, JSON.stringify(badExtraCfg, null, 2));
    expect(mineRun(h.env, 'host', 'on').status).toBe(0);

    const editedInstalled = path.join(h.paths.skills, 'fixture-plain-helper', 'SKILL.md');
    fs.appendFileSync(editedInstalled, '\nLocal edit.\n');
    const otherState = path.join(h.root, 'other-oc-state');
    fs.mkdirSync(otherState, { recursive: true });
    const badEnv = { ...h.env, OPENCLAW_STATE_DIR: otherState };
    const mis = mineJson(badEnv, 'save');
    expect(mis.status).toBe(4);
    expect(mis.json.host.code).toBe('GSKILLS_MINE_HOST_NOTHING_SAVED');
    expect(fs.existsSync(h.paths.mine)).toBe(false);
  });

  test('Fix 3, 4, 6, 7, 8, 10: ancestor symlink, exit 4 with absent optionals, parent-skill protection, relative extraDirs, excluded extraDirs, extra-only _root', () => {
    const root = testDir('oc-fixes-3467810');
    const outsideReal = path.join(root, 'outside-agents');
    fs.mkdirSync(path.join(outsideReal, 'skills', 'sym-child'), { recursive: true });
    writeSkill(path.join(outsideReal, 'skills', 'sym-child'), 'sym-child', 'Behind ancestor symlink.\n');

    const wsShop = path.join(root, 'workshop-skills');
    writeSkill(path.join(wsShop, 'shop-sk'), 'shop-sk', 'Workshop extra dir.\n');
    const pluginExtra = path.join(root, 'my-plugin-extra');
    fs.mkdirSync(pluginExtra, { recursive: true });
    fs.writeFileSync(path.join(pluginExtra, 'openclaw.plugin.json'), '{}');
    writeSkill(path.join(pluginExtra, 'plug-sk'), 'plug-sk', 'Plugin extra dir.\n');
    const bundledExtra = path.join(root, 'openclaw-bundled');
    writeSkill(path.join(bundledExtra, 'bun-sk'), 'bun-sk', 'Bundled extra dir.\n');

    const h = makeInstallableHost('combo', { sharedRoot: root });
    fs.rmSync(path.join(h.wsMain, '.agents'), { recursive: true, force: true });
    fs.symlinkSync(outsideReal, path.join(h.wsMain, '.agents'));

    // A relative extra dir is placed where the running gateway loads it from,
    // never at a same-named folder beside the config.
    const relGood = path.join(root, 'gateway-cwd', 'rel-extra');
    writeSkill(path.join(relGood, 'rel-child-sk'), 'rel-child-sk', 'Skill in a relative extra root.\n');
    writeSkill(path.join(h.stateDir, 'rel-extra', 'rel-decoy-sk'), 'rel-decoy-sk', 'Same-named folder beside the config.\n');

    fs.writeFileSync(path.join(h.wsMain, 'skills', 'SKILL.md'), '---\nname: stray-root\ndescription: stray\n---\nStray.\n');
    writeSkill(path.join(h.wsMain, 'skills', 'normal-sk'), 'normal-sk', 'Normal workspace skill.\n');

    const realExtra = path.join(root, 'real-extra');
    writeSkill(realExtra, 'depth0-extra', 'Depth-0 SKILL.md in real extra.\n');
    expect(install(h.src, ['--harness', 'openclaw', '--yes', '--no-host-history'], h.env).status).toBe(0);

    const cfg = readJson(h.configPath);
    cfg.skills = { load: { extraDirs: [h.paths.skills, './rel-extra', './missing-rel-dir', wsShop, pluginExtra, bundledExtra, realExtra] } };
    fs.writeFileSync(h.configPath, JSON.stringify(cfg, null, 2));
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify(cfg.skills.load.extraDirs));
    h.setGatewaySkills([{ name: 'rel-child-sk', source: 'openclaw-extra', filePath: path.join(relGood, 'rel-child-sk', 'SKILL.md') }]);
    expect(mineRun(h.env, 'host', 'on').status).toBe(0);

    const r1 = saveHost(h.paths, h.env);
    expect(r1.exit_code).toBe(1);
    expect(r1.code).toBe('GSKILLS_MINE_HOST_PARTIAL');
    expect(r1.linked_roots.some((r) => r.label.startsWith('project-'))).toBe(true);
    expect(r1.saved.some((s) => s.name === 'sym-child')).toBe(false);
    expect(r1.saved.some((s) => s.name === 'rel-child-sk')).toBe(true);
    expect(r1.saved.some((s) => s.name === 'rel-decoy-sk')).toBe(false);
    expect(r1.saved.some((s) => s.name === 'depth0-extra' && s.key.endsWith('/_root'))).toBe(true);
    expect(r1.saved.some((s) => ['shop-sk', 'plug-sk', 'bun-sk'].includes(s.name))).toBe(false);
    expect(r1.saved.some((s) => s.key === 'host/workspace-1/_root')).toBe(false);
    expect(r1.saved.some((s) => s.key === 'host/workspace-1/normal-sk')).toBe(true);

    cfg.skills.load.extraDirs = [h.paths.skills];
    fs.writeFileSync(h.configPath, JSON.stringify(cfg, null, 2));
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify([h.paths.skills]));
    writeSkill(path.join(h.wsMain, 'skills', 'parent-pkg', 'child-sk'), 'child-sk', 'Saved child.\n');
    expect(mineRun(h.env, 'host', 'refresh').status).toBe(0);
    const rChild = saveHost(h.paths, h.env);
    expect(rChild.exit_code).toBe(0);
    expect(rChild.saved.some((s) => s.key === 'host/workspace-1/parent-pkg/child-sk')).toBe(true);

    const plantedEmail = ['ops', 'private-host.org'].join('@');
    writeSkill(path.join(h.wsMain, 'skills', 'parent-pkg'), 'parent-pkg', 'Email ' + plantedEmail + '.\n');
    for (let i = 0; i < 3; i++) {
      const rp = saveHost(h.paths, h.env);
      expect(rp.exit_code).toBe(0);
      expect(rp.held_privacy.some((p) => p.key === 'host/workspace-1/parent-pkg')).toBe(true);
      expect(rp.deleted).not.toContain('host/workspace-1/parent-pkg/child-sk');
    }

    fs.rmSync(path.join(h.stateDir, 'skills'), { recursive: true, force: true });
    expect(mineRun(h.env, 'host', 'refresh').status).toBe(0);
    const wsSkills = path.join(h.wsMain, 'skills');
    fs.chmodSync(wsSkills, 0o000);
    try {
      const r4 = saveHost(h.paths, h.env);
      expect(r4.exit_code).toBe(4);
      expect(r4.code).toBe('GSKILLS_MINE_HOST_NOTHING_SAVED');
      expect(r4.roots_walked).toBe(0);
    } finally {
      fs.chmodSync(wsSkills, 0o755);
    }
  });

  test('Fix 5: pre-walk CAS refuses to overwrite refs/gskills/host when advanced concurrently', () => {
    const h = makeInstallableHost('fix5-cas');
    writeSkill(path.join(h.wsMain, 'skills', 'alpha'), 'alpha', 'v1.\n');
    expect(install(h.src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);

    writeSkill(path.join(h.wsMain, 'skills', 'alpha'), 'alpha', 'v2.\n');
    const beforeHost = git(h.paths.mine, 'rev-parse', HOST_REF).trim();
    let moved = false;
    let concurrentCommit = null;
    expect(() => saveHost(h.paths, h.env, {
      hooks: {
        onDuringSkillRead: () => {
          if (moved) return;
          moved = true;
          const tree = git(h.paths.mine, 'rev-parse', beforeHost + '^{tree}').trim();
          concurrentCommit = spawnSync('git', ['-C', h.paths.mine, 'commit-tree', tree, '-p', beforeHost, '-m', 'concurrent'], {
            encoding: 'utf8',
            env: { ...h.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
          }).stdout.trim();
          git(h.paths.mine, 'update-ref', HOST_REF, concurrentCommit);
        },
      },
    })).toThrow(/changed while scanning/);
    expect(git(h.paths.mine, 'rev-parse', HOST_REF).trim()).toBe(concurrentCommit);
  });

  test('Fix 9: per-entry Stage 0 overlap filtering keeps sibling non-host entries and blocks write-back into host root', () => {
    const root = testDir('fix9-overlap');
    const env = makeEnv(root);
    const paths = gskillsPaths(env);
    const agentsSkills = path.join(paths.home, '.agents', 'skills');
    const hostSub = path.join(agentsSkills, 'host-only');
    const nonHostSib = path.join(agentsSkills, 'laptop-only');
    writeSkill(hostSub, 'host-only', 'Host owned.\n');
    writeSkill(nonHostSib, 'laptop-only', 'Laptop owned.\n');

    fs.mkdirSync(path.join(paths.gskills, 'private'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(hostRootsFile(paths), JSON.stringify({
      schema: 1,
      roots: [{ label: 'extra-1', kind: 'extra', path: hostSub, real: fs.realpathSync(hostSub), exists: true, is_symlink: false }],
    }));

    const cls = classifyOverlappingPaths(paths, [agentsSkills, hostSub]);
    expect(cls.nonHost).toEqual([agentsSkills]);
    expect(cls.hostOwned).toEqual([hostSub]);

    const entries = enumerateHarnessEntries(paths);
    expect(entries.some((e) => e.name === 'laptop-only')).toBe(true);
    expect(entries.some((e) => e.name === 'host-only')).toBe(false);

    expect(verifyWriteBackTarget(paths, 'agents', hostSub).ok).toBe(false);
    expect(verifyWriteBackTarget(paths, 'agents', nonHostSib).ok).toBe(true);
  });
});

describe('Stage 2 PR 12a-2: host commands, schedule, env -i launcher, log/diff, BUSY, and rollback stub', () => {
  test('printed crontab line under env -i on a non-default profile saves edits; two gskills homes stay isolated', () => {
    const shared = testDir('oc-two-homes');
    const userHome = path.join(shared, 'user-home');
    fs.mkdirSync(userHome, { recursive: true });

    const a = makeInstallableHost('home-a', { sharedRoot: shared, homeDir: userHome, profile: 'work', gskillsHomeName: 'gskills-a' });
    const b = makeInstallableHost('home-b', { sharedRoot: shared, homeDir: userHome, profile: 'personal', gskillsHomeName: 'gskills-b' });
    writeSkill(path.join(a.wsMain, 'skills', 'work-sk'), 'work-sk', 'Work v1.\n');
    writeSkill(path.join(b.wsMain, 'skills', 'pers-sk'), 'pers-sk', 'Personal v1.\n');

    const instA = install(a.src, ['--harness', 'openclaw', '--yes', '--json'], a.env);
    expect(instA.status, instA.out).toBe(0);
    expect(instA.stdout).toContain(HOST_DOCS_LINK);
    expect(parseLastJsonLine(instA.stdout, 'mine_save')?.mine_save?.ran).toBe(true);

    const instB = install(b.src, ['--harness', 'openclaw', '--yes'], b.env);
    expect(instB.status, instB.out).toBe(0);

    const schedA = mineJson(a.env, 'host', 'schedule', '--every', '15');
    const schedB = mineJson(b.env, 'host', 'schedule', '--every', '30');
    expect(schedA.status).toBe(0);
    expect(schedB.status).toBe(0);
    expect(schedA.json.marker).not.toBe(schedB.json.marker);
    for (const s of [schedA.json.cron_line, schedA.json.crontab_add, schedA.json.crontab_remove, schedA.json.systemd.service_unit, schedA.json.systemd.timer_unit]) {
      expect(s).not.toContain('%');
    }
    expect(mineRun(a.env, 'host', 'schedule', '--systemd').stdout).toContain('[Timer]');
    expect(mineRun(a.env, 'host', 'schedule', '--remove').stdout).toContain(schedA.json.marker);
    expect(mineRun(a.env, 'host', 'schedule', '--systemd', '--remove').stdout).toContain('systemctl --user disable');

    const beforeStateA = snapshot(a.stateDir);
    const beforeHostB = git(b.paths.mine, 'rev-parse', HOST_REF).trim();
    writeSkill(path.join(a.wsMain, 'skills', 'work-sk'), 'work-sk', 'Work v2 edited by operator.\n');
    const cronResA = spawnSync('/usr/bin/env', ['-i', '/bin/sh', '-c', schedA.json.cron_command], { encoding: 'utf8' });
    expect(cronResA.status, cronResA.stderr).toBe(0);
    expect(cronResA.stdout).toBe('');
    expect(cronResA.stderr).toBe('');

    expect(snapshot(a.stateDir)).toEqual(beforeStateA);
    expect(git(b.paths.mine, 'rev-parse', HOST_REF).trim()).toBe(beforeHostB);
    const logA = mineJson(a.env, 'log', 'host/workspace-1/work-sk');
    expect(logA.status).toBe(0);
    expect(logA.json.versions.length).toBe(2);
    expect(logA.json.versions[0].files).toEqual([{ status: 'M', path: 'SKILL.md' }]);

    const stA = mineJson(a.env, 'status');
    expect(stA.json.host.last_scheduled_success_at).toBeTruthy();
    const stHuman = mineRun(a.env, 'status').stdout;
    expect(stHuman).toContain('Last successful scheduled save:');
    expect(stHuman).not.toContain('cron job is installed');

    const afterHostA = git(a.paths.mine, 'rev-parse', HOST_REF).trim();
    writeSkill(path.join(b.wsMain, 'skills', 'pers-sk'), 'pers-sk', 'Personal v2.\n');
    const cronResB = spawnSync('/usr/bin/env', ['-i', '/bin/sh', '-c', schedB.json.cron_command], { encoding: 'utf8' });
    expect(cronResB.status, cronResB.stderr).toBe(0);
    expect(git(a.paths.mine, 'rev-parse', HOST_REF).trim()).toBe(afterHostA);
    expect(git(b.paths.mine, 'rev-parse', HOST_REF).trim()).not.toBe(beforeHostB);
  });

  test('mine off before first save, --no-host-history, GSKILLS_MINE_HOST=off, and host off/on/skip/unskip/roots/preview', () => {
    const h = makeInstallableHost('controls', {
      skillsByAgent: {
        main: [
          { name: 'ws-learned', source: 'openclaw-workshop' },
          { name: 'lib-shared', source: 'openclaw-personal-library' },
        ],
      },
    });
    writeSkill(path.join(h.wsMain, 'skills', 'clean-one'), 'clean-one', 'Clean one.\n');
    writeSkill(path.join(h.wsMain, 'skills', 'skip-me'), 'skip-me', 'Skip me.\n');
    const privEmail = ['secret', 'priv-corp.org'].join('@');
    writeSkill(path.join(h.wsMain, 'skills', 'priv-one'), 'priv-one', 'Contact ' + privEmail + '.\n');

    const inst = install(h.src, ['--harness', 'openclaw', '--yes', '--no-host-history'], h.env);
    expect(inst.status, inst.out).toBe(0);
    expect(fs.existsSync(hostOffFile(h.paths))).toBe(true);
    expect(fs.existsSync(hostRootsFile(h.paths))).toBe(false);
    expect(fs.existsSync(h.paths.mine)).toBe(false);

    expect(mineRun(h.env, 'host', 'on').status).toBe(0);
    expect(mineRun(h.env, 'off').status).toBe(0);

    expect(mineRun(h.env, 'status').stdout).toContain('Automatic saves: off');
    expect(gskills(['status'], h.env).stdout).toContain('automatic saves off');
    expect(gskills(['status'], h.env).stdout).not.toContain('Warning');

    expect(install(h.src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);
    expect(gskills(['level', '0'], h.env).status).toBe(0);
    const sched = mineJson(h.env, 'host', 'schedule').json;
    expect(spawnSync('/usr/bin/env', ['-i', '/bin/sh', '-c', sched.cron_command], { encoding: 'utf8' }).status).toBe(0);
    expect(fs.existsSync(hostRootsFile(h.paths))).toBe(false);
    expect(fs.existsSync(h.paths.mine)).toBe(false);

    const prev = mineJson(h.env, 'host', 'preview');
    expect(prev.status).toBe(0);
    expect(prev.json.read_only).toBe(true);
    expect(prev.json.keep.map((k) => k.name).sort()).toEqual(['clean-one', 'skip-me']);
    expect(prev.json.held_privacy.length).toBe(1);
    expect(prev.json.skipped_openclaw.map((s) => s.kind).sort()).toEqual(['personal-library', 'workshop']);
    expect(fs.existsSync(hostRootsFile(h.paths))).toBe(false);
    expect(fs.existsSync(h.paths.mine)).toBe(false);

    expect(mineRun(h.env, 'on').status).toBe(0);
    expect(mineRun(h.env, 'host', 'skip', 'host/workspace-1/skip-me').status).toBe(0);

    const envOffSave = mineJson({ ...h.env, GSKILLS_MINE_HOST: 'off' }, 'save');
    expect(envOffSave.status).toBe(0);
    expect(envOffSave.json.host.skipped).toBe('env_off');
    expect(fs.existsSync(h.paths.mine)).toBe(false);

    const saved = mineJson(h.env, 'save');
    expect(saved.status).toBe(0);
    expect(saved.json.host.saved.map((s) => s.key)).toEqual(['host/workspace-1/clean-one']);
    expect(saved.json.host.held_privacy.length).toBe(1);
    expect(fs.existsSync(h.paths.held)).toBe(false);

    const rootsOut = mineRun(h.env, 'host', 'roots').stdout;
    expect(rootsOut).toContain('workspace-1 -> ' + path.join(h.wsMain, 'skills'));
    const statusOut = mineRun(h.env, 'status').stdout;
    expect(statusOut).not.toContain(h.wsMain);
    expect(statusOut).toContain('ws-learned');
    expect(statusOut).toContain('openclaw skills workshop restore');
    expect(statusOut).toContain('lib-shared');
    expect(statusOut).toContain('personal-library');

    expect(mineRun(h.env, 'host', 'off').status).toBe(0);
    expect(mineRun(h.env, 'off').status).toBe(0);
    const bothOff = mineRun(h.env, 'status').stdout;
    expect(bothOff).toContain('Automatic saves: off');
    expect(bothOff).toContain('Host capture: off');
    expect(mineRun(h.env, 'host', 'on').status).toBe(0);
    expect(mineRun(h.env, 'on').status).toBe(0);

    expect(mineRun(h.env, 'host', 'unskip', 'host/workspace-1/skip-me').status).toBe(0);
    const saved2 = mineJson(h.env, 'save');
    expect(saved2.status).toBe(0);
    expect(saved2.json.host.saved.map((s) => s.key)).toEqual(['host/workspace-1/skip-me']);

    const refBefore = git(h.paths.mine, 'rev-parse', HOST_REF).trim();
    const recBefore = git(h.paths.mine, 'rev-parse', HOST_RECORDS).trim();
    for (const cmd of [
      ['status'],
      ['doctor'],
      ['mine', 'status'],
      ['mine', 'log'],
      ['mine', 'log', '--source', 'host'],
      ['mine', 'diff', 'host/workspace-1/clean-one'],
      ['mine', 'host', 'preview'],
      ['mine', 'host', 'roots'],
      ['mine', 'host', 'schedule'],
    ]) {
      expect(gskills(cmd, h.env).status, cmd.join(' ')).toBe(0);
    }
    expect(install(h.src, ['--harness', 'openclaw', '--dry-run'], h.env).status).toBe(0);
    expect(gskills(['rollback', '--dry-run'], h.env).status).toBe(0);
    expect(git(h.paths.mine, 'rev-parse', HOST_REF).trim()).toBe(refBefore);
    expect(git(h.paths.mine, 'rev-parse', HOST_RECORDS).trim()).toBe(recBefore);
  });

  test('mine log & diff: tree-based files, unambiguous frontmatter name, ambiguity refusal, and pre-copy privacy refusal on diff', () => {
    const h = makeInstallableHost('log-diff');
    writeSkill(path.join(h.wsMain, 'skills', 'unique-dir'), 'unique-frontmatter', 'Line one.\n', { 'helper.txt': 'h1\n' });
    writeSkill(path.join(h.wsMain, 'skills', 'dup-a'), 'shared-name', 'Copy A.\n');
    writeSkill(path.join(h.stateDir, 'skills', 'dup-b'), 'shared-name', 'Copy B.\n');
    expect(install(h.src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);

    writeSkill(path.join(h.wsMain, 'skills', 'unique-dir'), 'unique-frontmatter', 'Line one.\nLine two.\n', { 'helper.txt': 'h2\n' });
    writeSkill(path.join(h.wsMain, 'skills', 'dup-a'), 'shared-name', 'Copy A v2.\n');
    expect(mineRun(h.env, 'save').status).toBe(0);

    const logByName = mineJson(h.env, 'log', 'unique-frontmatter');
    expect(logByName.status).toBe(0);
    expect(logByName.json.versions.length).toBe(2);
    expect(logByName.json.versions[0].files).toEqual([
      { status: 'M', path: 'SKILL.md' },
      { status: 'M', path: 'helper.txt' },
    ]);
    const oldCommit = logByName.json.versions[1].commit;

    const logHostOnly = mineJson(h.env, 'log', '--source', 'host');
    expect(logHostOnly.status).toBe(0);
    expect(logHostOnly.json.versions.every((v) => v.source === 'host')).toBe(true);

    const ambLog = mineJson(h.env, 'log', 'shared-name');
    expect(ambLog.status).toBe(2);
    expect(ambLog.error.code).toBe('GSKILLS_MINE_TRACK_COLLISION');
    expect(ambLog.error.message).toContain('host/workspace-1/dup-a');
    expect(ambLog.error.message).toContain('host/managed/dup-b');

    const ambDiff = mineJson(h.env, 'diff', 'shared-name');
    expect(ambDiff.status).toBe(2);
    expect(ambDiff.error.code).toBe('GSKILLS_MINE_TRACK_COLLISION');

    const histDiff = mineJson(h.env, 'diff', 'unique-frontmatter', oldCommit);
    expect(histDiff.status).toBe(0);
    expect(histDiff.json.patch).toContain('+Line two.');

    writeSkill(path.join(h.wsMain, 'skills', 'unique-dir'), 'unique-frontmatter', 'Line one.\nLine two.\nLine three.\n', { 'helper.txt': 'h2\n' });
    const liveDiff = mineJson(h.env, 'diff', 'host/workspace-1/unique-dir');
    expect(liveDiff.status).toBe(0);
    expect(liveDiff.json.patch).toContain('+Line three.');

    const secretVal = ['leak-diff', 'private-org.org'].join('@');
    writeSkill(path.join(h.wsMain, 'skills', 'unique-dir'), 'unique-frontmatter', 'Line one.\nSecret: ' + secretVal + '\n');
    const badDiff = mineRun(h.env, 'diff', 'host/workspace-1/unique-dir');
    expect(badDiff.status).toBe(1);
    expect(badDiff.stdout).toBe('');
    expect(badDiff.stderr).toContain('GSKILLS_MINE_FLAGGED');
    expect(badDiff.stderr).not.toContain(secretVal);
    expect(badDiff.stdout).not.toContain(secretVal);
  });

  test('GSKILLS_MINE_BUSY quiet bound (silent within 2x interval, prints fix past bound) and exit 1/4 with and without --quiet', () => {
    const h = makeInstallableHost('busy-exit');
    writeSkill(path.join(h.wsMain, 'skills', 'sk-a'), 'sk-a', 'A.\n');
    writeSkill(path.join(h.stateDir, 'skills', 'sk-b'), 'sk-b', 'B.\n');
    expect(install(h.src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);

    const lockPath = path.join(h.paths.gskills, 'install.lock');
    fs.writeFileSync(lockPath, String(process.pid) + '\n');
    try {
      const qWithin = mineRun(h.env, 'save', '--quiet', '--scheduled', '--interval', '30');
      expect(qWithin.status).toBe(1);
      expect(qWithin.stdout).toBe('');
      expect(qWithin.stderr).toBe('');

      const saveState = readJson(hostSaveStateFile(h.paths));
      saveState.last_success_at = new Date(Date.now() - 90 * 60_000).toISOString();
      fs.writeFileSync(hostSaveStateFile(h.paths), JSON.stringify(saveState, null, 2));

      const qPastInterval = mineRun(h.env, 'save', '--quiet', '--scheduled', '--interval', '30');
      expect(qPastInterval.status).toBe(1);
      expect(qPastInterval.stderr).toContain('GSKILLS_MINE_BUSY');
      expect(qPastInterval.stderr).toContain('Fix:');

      saveState.last_schedule_interval_min = null;
      fs.writeFileSync(hostSaveStateFile(h.paths), JSON.stringify(saveState, null, 2));
      const qDefaultWithin = mineRun(h.env, 'save', '--quiet');
      expect(qDefaultWithin.status).toBe(1);
      expect(qDefaultWithin.stderr).toBe('');

      saveState.last_success_at = new Date(Date.now() - 150 * 60_000).toISOString();
      fs.writeFileSync(hostSaveStateFile(h.paths), JSON.stringify(saveState, null, 2));
      const qDefaultPast = mineRun(h.env, 'save', '--quiet');
      expect(qDefaultPast.status).toBe(1);
      expect(qDefaultPast.stderr).toContain('GSKILLS_MINE_BUSY');
    } finally {
      fs.rmSync(lockPath, { force: true });
    }

    const wsSkills = path.join(h.wsMain, 'skills');
    const mgSkills = path.join(h.stateDir, 'skills');
    const projSkills = path.join(h.wsMain, '.agents', 'skills');
    fs.chmodSync(wsSkills, 0o000);
    try {
      expect(mineRun(h.env, 'save').status).toBe(1);
      const q1 = mineRun(h.env, 'save', '--quiet');
      expect(q1.status).toBe(1);
      expect(q1.stdout).toBe('');

      fs.chmodSync(mgSkills, 0o000);
      fs.chmodSync(projSkills, 0o000);
      expect(mineRun(h.env, 'save').status).toBe(4);
      const q4 = mineRun(h.env, 'save', '--quiet');
      expect(q4.status).toBe(4);
      expect(q4.stdout).toBe('');
    } finally {
      fs.chmodSync(wsSkills, 0o755);
      fs.chmodSync(mgSkills, 0o755);
      fs.chmodSync(projSkills, 0o755);
    }
  });

  test('automatic save before upgrade, add, remove, level, rollback never changes exit status; rollback to unsupported release writes self-contained stub under env -i', () => {
    const h = makeInstallableHost('lifecycle-stub');
    const srcSets = makeSource(h.root, 'skills-v1', { name: 'sets-src', extraSkills: ['skills-sets/fixture-extra-one'] });
    const v1Skills = fs.readdirSync(path.join(h.src, 'skills'));
    fs.writeFileSync(path.join(srcSets, 'sets.json'), JSON.stringify({
      schema_version: 1,
      sets: {
        default: { description: 'Every install.', skills: v1Skills },
        extra: { description: 'Optional set extra.', skills: ['fixture-extra-one'] },
      },
    }, null, 2) + '\n');
    h.src = srcSets;
    writeSkill(path.join(h.wsMain, 'skills', 'live-sk'), 'live-sk', 'v1.\n');

    expect(install(h.src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);
    expect(hostLauncherKind(h.paths)).toBe('live');

    const docRes = gskills(['doctor', '--json'], h.env);
    expect(docRes.status, docRes.out).toBe(0);
    const doc = JSON.parse(docRes.stdout).doctor;
    expect(doc.mine.openclaw).toBe(true);
    expect(doc.mine.host.initialized).toBe(true);
    expect(doc.mine.host.launcher_kind).toBe('live');

    const wsSkills = path.join(h.wsMain, 'skills');
    const mgSkills = path.join(h.stateDir, 'skills');
    writeSkill(path.join(mgSkills, 'mg-sk'), 'mg-sk', 'Managed v1.\n');
    expect(mineRun(h.env, 'save').status).toBe(0);
    fs.chmodSync(wsSkills, 0o000);
    try {
      const upg = install(h.src, ['--harness', 'openclaw', '--yes', '--json'], h.env);
      expect(upg.status, upg.out).toBe(0);
      expect(parseLastJsonLine(upg.stdout, 'mine_save')?.mine_save?.exit_code).toBe(1);

      const addR = gskills(['add', 'extra', '--yes', '--json'], h.env);
      expect(addR.status, addR.out).toBe(0);
      expect(parseLastJsonLine(addR.stdout, 'mine_save')?.mine_save?.ran).toBe(true);

      const remR = gskills(['remove', 'extra', '--yes', '--json'], h.env);
      expect(remR.status, remR.out).toBe(0);
      expect(parseLastJsonLine(remR.stdout, 'mine_save')?.mine_save?.ran).toBe(true);

      const lvlR = gskills(['level', '0', '--json'], h.env);
      expect(lvlR.status, lvlR.out).toBe(0);
      expect(parseLastJsonLine(lvlR.stdout, 'mine_save')?.mine_save?.ran).toBe(true);

      const rbR = gskills(['rollback', '--json'], h.env);
      expect(rbR.status, rbR.out).toBe(0);
      expect(parseLastJsonLine(rbR.stdout, 'mine_save')?.mine_save?.ran).toBe(true);
      expect(hostLauncherKind(h.paths)).toBe('live');
    } finally {
      fs.chmodSync(wsSkills, 0o755);
    }

    // Upgrade from an older release (without mine-host.mjs) to current release, then roll back
    const hOld = makeInstallableHost('rollback-old');
    writeSkill(path.join(hOld.wsMain, 'skills', 'old-sk'), 'old-sk', 'v1.\n');
    expect(install(hOld.src, ['--harness', 'openclaw', '--yes', '--no-host-history'], hOld.env).status).toBe(0);
    fs.rmSync(path.join(hOld.paths.app, 'lib', 'install', 'mine-host.mjs'), { force: true });
    fs.rmSync(hostLauncherPath(hOld.paths), { force: true });
    expect(fs.existsSync(hostLauncherPath(hOld.paths))).toBe(false);

    expect(install(hOld.src, ['--harness', 'openclaw', '--yes'], hOld.env).status).toBe(0);
    expect(hostLauncherKind(hOld.paths)).toBe('live');
    const schedOld = mineJson(hOld.env, 'host', 'schedule').json;

    const rbOld = gskills(['rollback'], hOld.env);
    expect(rbOld.status, rbOld.out).toBe(0);
    expect(hostLauncherKind(hOld.paths)).toBe('rollback-stub');

    // Run saved cron command under bare env -i (zero PATH / zero gskills code needed)
    const stubRun = spawnSync('/usr/bin/env', ['-i', '/bin/sh', '-c', schedOld.cron_command], { encoding: 'utf8' });
    expect(stubRun.status).toBe(1);
    expect(stubRun.stdout).toBe('');
    expect(stubRun.stderr).toContain('GSKILLS_MINE_HOST_ROLLED_BACK');
    expect(stubRun.stderr).toContain(schedOld.crontab_remove);
    expect(stubRun.stderr).toContain(schedOld.systemd.remove_command);
    expect(stubRun.stderr).toContain('Upgrade');

    // Upgrade back to supported release -> launcher is rewritten live again
    expect(install(hOld.src, ['--harness', 'openclaw', '--yes'], hOld.env).status).toBe(0);
    expect(hostLauncherKind(hOld.paths)).toBe('live');
    expect(spawnSync('/usr/bin/env', ['-i', '/bin/sh', '-c', schedOld.cron_command], { encoding: 'utf8' }).status).toBe(0);

    // Uninstall captures final host edits (when enabled), removes launcher ($GSKILLS_HOME/bin), and prints both cron and systemd removal lines
    expect(mineRun(hOld.env, 'host', 'on').status).toBe(0);
    writeSkill(path.join(hOld.wsMain, 'skills', 'old-sk'), 'old-sk', 'v2 right before uninstall.\n');
    const un = gskills(['uninstall', '--yes'], hOld.env);
    expect(un.status, un.out).toBe(0);
    expect(fs.existsSync(hostLauncherPath(hOld.paths))).toBe(false);
    expect(un.stdout).toContain(schedOld.crontab_remove);
    expect(un.stdout).toContain(schedOld.systemd.remove_command);
    expect(git(hOld.paths.mine, 'show', HOST_REF + ':host/workspace-1/old-sk/SKILL.md')).toContain('v2 right before uninstall.');

    // Uninstall with host capture off never creates mine/
    const hUnOff = makeInstallableHost('uninstall-host-off');
    writeSkill(path.join(hUnOff.wsMain, 'skills', 'no-cap'), 'no-cap', 'Never captured.\n');
    expect(install(hUnOff.src, ['--harness', 'openclaw', '--yes', '--no-host-history'], hUnOff.env).status).toBe(0);
    expect(fs.existsSync(hUnOff.paths.mine)).toBe(false);
    expect(gskills(['uninstall', '--yes'], hUnOff.env).status).toBe(0);
    expect(fs.existsSync(hUnOff.paths.mine)).toBe(false);
  });

  test('edge cases: --no-host-history off OpenClaw refused, root-level skip/unskip, refresh failure preserves roots, bad --every refused, deleted-live diff, scheduled save honours host off', () => {
    // --no-host-history off OpenClaw is refused
    const clRoot = testDir('oc-no-host-claude');
    const clBin = shimBin(clRoot, {
      claude: '[ "$1" = --version ] && { echo "2.0.0 (Claude Code)"; exit 0; }\nexit 0',
      gbrain: '[ "$1" = --version ] && { echo "gbrain ' + FLOOR + '"; exit 0; }\nexit 0',
    });
    const bunOnly = path.join(clRoot, 'bun-only');
    fs.mkdirSync(bunOnly, { recursive: true });
    fs.symlinkSync(process.execPath, path.join(bunOnly, 'bun'));
    const clEnv = makeEnv(clRoot, { PATH: clBin + ':' + bunOnly + ':/usr/bin:/bin', GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR: '' });
    const clSrc = makeSource(clRoot, 'skills-v1');
    const badFlag = install(clSrc, ['--harness', 'claude', '--yes', '--no-host-history', '--json'], clEnv);
    expect(badFlag.status).toBe(2);
    expect(jsonError(badFlag)?.code).toBe('GSKILLS_USAGE');

    const h = makeInstallableHost('edge-cases');
    writeSkill(path.join(h.wsMain, 'skills', 'ws-one'), 'ws-one', 'Workspace one.\n');
    writeSkill(path.join(h.stateDir, 'skills', 'mg-one'), 'mg-one', 'Managed one.\n');
    expect(install(h.src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);

    // Invalid --every bounds refused with exit 2
    expect(mineRun(h.env, 'host', 'schedule', '--every', '0').status).toBe(2);
    expect(mineRun(h.env, 'host', 'schedule', '--every', '1441').status).toBe(2);
    expect(mineRun(h.env, 'host', 'schedule', '--every', 'abc').status).toBe(2);

    // Failed refresh leaves cached host-roots.json intact
    const rootsBefore = fs.readFileSync(hostRootsFile(h.paths), 'utf8');
    h.setFail(true);
    const badRefresh = mineRun(h.env, 'host', 'refresh');
    expect(badRefresh.status).not.toBe(0);
    expect(fs.readFileSync(hostRootsFile(h.paths), 'utf8')).toBe(rootsBefore);
    h.setFail(false);

    // Root-level skip skips all skills in workspace-1; unskip restores capture
    expect(mineRun(h.env, 'host', 'skip', 'workspace-1').status).toBe(0);
    writeSkill(path.join(h.wsMain, 'skills', 'ws-one'), 'ws-one', 'Workspace one v2 while skipped.\n');
    const sSkipped = mineJson(h.env, 'save');
    expect(sSkipped.status).toBe(0);
    expect(sSkipped.json.host.saved.some((s) => s.key === 'host/workspace-1/ws-one')).toBe(false);

    expect(mineRun(h.env, 'host', 'unskip', 'workspace-1').status).toBe(0);
    const sUnskipped = mineJson(h.env, 'save');
    expect(sUnskipped.status).toBe(0);
    expect(sUnskipped.json.host.saved.some((s) => s.key === 'host/workspace-1/ws-one')).toBe(true);

    // Diff when live skill is removed on disk shows clean diff/removed without crashing
    fs.rmSync(path.join(h.wsMain, 'skills', 'ws-one'), { recursive: true, force: true });
    const delDiff = mineJson(h.env, 'diff', 'host/workspace-1/ws-one');
    expect(delDiff.status).toBe(0);
    expect(delDiff.json.patch).toContain('-Workspace one v2 while skipped.');

    // Scheduled save honours mine host off cleanly (exit 0, silent under --quiet, no new commit)
    const refBeforeOff = git(h.paths.mine, 'rev-parse', HOST_REF).trim();
    expect(mineRun(h.env, 'host', 'off').status).toBe(0);
    writeSkill(path.join(h.stateDir, 'skills', 'mg-one'), 'mg-one', 'Managed one v2 while host off.\n');
    const sched = mineJson(h.env, 'host', 'schedule').json;
    const cronOff = spawnSync('/usr/bin/env', ['-i', '/bin/sh', '-c', sched.cron_command], { encoding: 'utf8' });
    expect(cronOff.status).toBe(0);
    expect(cronOff.stdout).toBe('');
    expect(cronOff.stderr).toBe('');
    expect(git(h.paths.mine, 'rev-parse', HOST_REF).trim()).toBe(refBeforeOff);

    // Even when host is off or partial, top-level gskills status never prints the word 'Warning'
    expect(gskills(['status'], h.env).stdout).not.toContain('Warning');
  });

  test('Pass 1 review fixes: skills/<name> collision diff/log, symlinked GSKILLS_HOME install/upgrade/rollback, and absolute/parent skip expansion', () => {
    // 1) Installed skill colliding with a host frontmatter name stays diffable and loggable via skills/<name>
    const hColl = makeInstallableHost('coll-skills-prefix');
    expect(install(hColl.src, ['--harness', 'openclaw', '--yes'], hColl.env).status).toBe(0);
    writeSkill(path.join(hColl.wsMain, 'skills', 'my-copy'), 'fixture-recall-first', 'Host copy.\n');
    expect(mineRun(hColl.env, 'save').status).toBe(0);
    const collErr = mineJson(hColl.env, 'diff', 'fixture-recall-first');
    expect(collErr.status).toBe(2);
    expect(collErr.error.code).toBe('GSKILLS_MINE_TRACK_COLLISION');
    expect(collErr.error.fix).toContain('skills/fixture-recall-first');
    expect(mineRun(hColl.env, 'diff', 'skills/fixture-recall-first').status).toBe(0);
    expect(mineRun(hColl.env, 'log', 'skills/fixture-recall-first').status).toBe(0);
    expect(mineRun(hColl.env, 'diff', 'host/workspace-1/my-copy').status).toBe(0);

    // 2) Symlinked GSKILLS_HOME installs, upgrades, runs scheduled launcher under env -i, and rolls back cleanly
    const hSym = makeInstallableHost('symlink-gskills-home');
    const realHomeDir = path.join(hSym.root, 'gskills-real-target');
    fs.mkdirSync(realHomeDir, { recursive: true });
    fs.symlinkSync(realHomeDir, hSym.paths.gskills);
    writeSkill(path.join(hSym.wsMain, 'skills', 'sym-sk'), 'sym-sk', 'v1.\n');

    const instSym = install(hSym.src, ['--harness', 'openclaw', '--yes'], hSym.env);
    expect(instSym.status, instSym.out).toBe(0);
    expect(hostLauncherKind(hSym.paths)).toBe('live');

    const schedSym = mineJson(hSym.env, 'host', 'schedule').json;
    writeSkill(path.join(hSym.wsMain, 'skills', 'sym-sk'), 'sym-sk', 'v2 via cron.\n');
    const cronSym = spawnSync('/usr/bin/env', ['-i', '/bin/sh', '-c', schedSym.cron_command], { encoding: 'utf8' });
    expect(cronSym.status, cronSym.stderr).toBe(0);
    expect(mineJson(hSym.env, 'log', 'host/workspace-1/sym-sk').json.versions.length).toBe(2);

    // Simulate rollback to unsupported release on symlinked GSKILLS_HOME
    fs.rmSync(path.join(hSym.paths.app, 'lib', 'install', 'mine-host.mjs'), { force: true });
    expect(install(hSym.src, ['--harness', 'openclaw', '--yes'], hSym.env).status).toBe(0);
    expect(gskills(['rollback'], hSym.env).status).toBe(0);
    expect(hostLauncherKind(hSym.paths)).toBe('rollback-stub');

    // 3) Skipping a workspace parent directory expands to all roots beneath it; mistyped path is refused with GSKILLS_USAGE
    const hSkip = makeInstallableHost('skip-parent-expand');
    writeSkill(path.join(hSkip.wsMain, 'skills', 'beta'), 'beta', 'v1.\n');
    writeSkill(path.join(hSkip.wsMain, '.agents', 'skills', 'gamma'), 'gamma', 'v1.\n');
    expect(install(hSkip.src, ['--harness', 'openclaw', '--yes'], hSkip.env).status).toBe(0);

    const typoSkip = mineJson(hSkip.env, 'host', 'skip', path.join(hSkip.wsMain, 'nonexistent-typo'));
    expect(typoSkip.status).toBe(2);
    expect(typoSkip.error.code).toBe('GSKILLS_USAGE');

    const parentSkip = mineJson(hSkip.env, 'host', 'skip', hSkip.wsMain);
    expect(parentSkip.status).toBe(0);
    expect(parentSkip.json.targets).toEqual(['project-1', 'workspace-1']);

    writeSkill(path.join(hSkip.wsMain, 'skills', 'beta'), 'beta', 'v2 must not be saved.\n');
    writeSkill(path.join(hSkip.wsMain, '.agents', 'skills', 'gamma'), 'gamma', 'v2 must not be saved.\n');
    const saveWhileSkipped = mineJson(hSkip.env, 'save');
    expect(saveWhileSkipped.status).toBe(0);
    expect(saveWhileSkipped.json.host.saved).toEqual([]);

    const parentUnskip = mineJson(hSkip.env, 'host', 'unskip', hSkip.wsMain);
    expect(parentUnskip.status).toBe(0);
    expect(parentUnskip.json.removed).toBe(true);
    const saveAfterUnskip = mineJson(hSkip.env, 'save');
    expect(saveAfterUnskip.status).toBe(0);
    expect(saveAfterUnskip.json.host.saved.map((s) => s.key).sort()).toEqual([
      'host/project-1/gamma',
      'host/workspace-1/beta',
    ]);
  });

  test('Pass 2 hardening: uninstall preserves user bin files, checkpoint marks pattern, skipped child under parent, safe crontab error check, cron divisors, relative launcher env, and first-install rollback', () => {
    // 1) Uninstall removes owned launcher but keeps unrelated user files in $GSKILLS_HOME/bin/
    const hUn = makeInstallableHost('uninstall-user-bin');
    expect(install(hUn.src, ['--harness', 'openclaw', '--yes'], hUn.env).status).toBe(0);
    const userTool = path.join(hUn.paths.gskills, 'bin', 'custom-user-tool');
    fs.writeFileSync(userTool, '#!/bin/sh\necho keep\n', { mode: 0o700 });
    expect(fs.existsSync(hostLauncherPath(hUn.paths))).toBe(true);
    const unRes = gskills(['uninstall', '--yes'], hUn.env);
    expect(unRes.status, unRes.out).toBe(0);
    expect(fs.existsSync(hostLauncherPath(hUn.paths))).toBe(false);
    expect(fs.existsSync(userTool)).toBe(true);

    // 2) Checkpoint cleanup refuses to delete arbitrary files inside privateDir (e.g. private/sources.json)
    const hMarks = makeInstallableHost('marks-allowlist');
    writeSkill(path.join(hMarks.wsMain, 'skills', 'alpha'), 'alpha', 'v1.\n');
    expect(install(hMarks.src, ['--harness', 'openclaw', '--yes'], hMarks.env).status).toBe(0);
    const privDir = path.join(hMarks.paths.gskills, 'private');
    const decoy = path.join(privDir, 'sources.json');
    fs.writeFileSync(decoy, '{"keep":true}\n');
    fs.writeFileSync(checkpointPath(privDir), JSON.stringify({
      run_id: 'bad',
      phase: 'streaming',
      scratch_ref: 'refs/gskills/host-staging/stale',
      scratch_records_ref: 'refs/gskills/host-staging/stale-records',
      marks_file: decoy,
      binding: { base_target: '0'.repeat(40) },
      completed_keys: [],
    }));
    writeSkill(path.join(hMarks.wsMain, 'skills', 'alpha'), 'alpha', 'v2.\n');
    expect(mineRun(hMarks.env, 'save').status).toBe(0);
    expect(fs.existsSync(decoy)).toBe(true);

    // 3) Skipped child skill is NEVER copied when its parent gains SKILL.md
    const hChild = makeInstallableHost('skip-child-parent');
    writeSkill(path.join(hChild.wsMain, 'skills', 'box', 'secret-child'), 'secret-child', 'Secret child.\n');
    expect(install(hChild.src, ['--harness', 'openclaw', '--yes', '--no-host-history'], hChild.env).status).toBe(0);
    expect(mineRun(hChild.env, 'host', 'refresh').status).toBe(0);
    expect(mineRun(hChild.env, 'host', 'on').status).toBe(0);
    expect(mineRun(hChild.env, 'host', 'skip', 'host/workspace-1/box/secret-child').status).toBe(0);
    writeSkill(path.join(hChild.wsMain, 'skills', 'box'), 'box', 'Parent skill.\n');
    const childSave = mineJson(hChild.env, 'save');
    expect(childSave.status, childSave.out).toBe(0);
    expect(childSave.json.host.saved.map((s) => s.key), JSON.stringify(childSave.json)).toContain('host/workspace-1/box');
    const treeFiles = git(hChild.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF);
    expect(treeFiles).toContain('host/workspace-1/box/SKILL.md');
    expect(treeFiles).not.toContain('secret-child');

    // 4) Failed crontab -l never pipes into crontab -; non-divisor --every 45 refused for cron, allowed with --systemd
    const sched = mineJson(hChild.env, 'host', 'schedule', '--every', '30').json;
    expect(sched.crontab_add).not.toContain('%');
    expect(sched.crontab_remove).not.toContain('%');
    const badEvery = mineJson(hChild.env, 'host', 'schedule', '--every', '45');
    expect(badEvery.status).toBe(2);
    expect(badEvery.error.code).toBe('GSKILLS_USAGE');
    const sys45 = mineJson(hChild.env, 'host', 'schedule', '--every', '45', '--systemd');
    expect(sys45.status).toBe(0);
    expect(sys45.json.cron_line).toBe(null);
    expect(sys45.json.systemd.timer_unit).toContain('OnUnitActiveSec=45min');

    const fakeBin = path.join(hChild.root, 'fake-crontab-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const wroteFlag = path.join(hChild.root, 'crontab-wrote');
    fs.writeFileSync(path.join(fakeBin, 'crontab'), [
      '#!/bin/sh',
      'if [ "$1" = "-l" ]; then echo "crontab: permission denied" >&2; exit 1; fi',
      'touch ' + JSON.stringify(wroteFlag),
      'exit 0',
    ].join('\n') + '\n', { mode: 0o755 });
    const cronFail = spawnSync('/bin/sh', ['-c', sched.crontab_add], {
      encoding: 'utf8',
      env: { PATH: fakeBin + ':/usr/bin:/bin' },
    });
    expect(cronFail.status).not.toBe(0);
    expect(fs.existsSync(wroteFlag)).toBe(false);

    // 5) Relative OPENCLAW_STATE_DIR is resolved to an absolute path inside the launcher
    const hRel = makeInstallableHost('relative-launcher-env');
    writeSkill(path.join(hRel.wsMain, 'skills', 'rel-sk'), 'rel-sk', 'v1.\n');
    const relState = path.relative(hRel.root, hRel.stateDir);
    const relEnv = { ...hRel.env, OPENCLAW_STATE_DIR: relState };
    const instRel = spawnSync(bun(), [path.join(hRel.src, 'install.mjs'), '--harness', 'openclaw', '--yes'], {
      cwd: hRel.root,
      env: relEnv,
      encoding: 'utf8',
    });
    expect(instRel.status, instRel.stdout + instRel.stderr).toBe(0);
    const launcherText = fs.readFileSync(hostLauncherPath(hRel.paths), 'utf8');
    expect(launcherText).toContain('OPENCLAW_STATE_DIR=' + hRel.stateDir);
    writeSkill(path.join(hRel.wsMain, 'skills', 'rel-sk'), 'rel-sk', 'v2 from slash.\n');
    const schedRel = mineJson(hRel.env, 'host', 'schedule').json;
    const runFromRoot = spawnSync('/usr/bin/env', ['-i', '/bin/sh', '-c', schedRel.cron_command], {
      cwd: '/',
      encoding: 'utf8',
    });
    expect(runFromRoot.status, runFromRoot.stderr).toBe(0);

    // 6) First-install rollback leaves no rollback stub behind when state.json is removed
    const hFirst = makeInstallableHost('first-install-rollback');
    expect(install(hFirst.src, ['--harness', 'openclaw', '--yes'], hFirst.env).status).toBe(0);
    expect(hostLauncherKind(hFirst.paths)).toBe('live');
    expect(gskills(['rollback'], hFirst.env).status).toBe(0);
    expect(fs.existsSync(hFirst.paths.state)).toBe(false);
    expect(fs.existsSync(hostLauncherPath(hFirst.paths))).toBe(false);
  });

  test('Pass 2 hardening: external symlinked workspace parent, host off keeps Stage 0 save, all-linked exit 4, mixed extraDir, failed inventory quarantine, 2 MiB diff, replaced root diff refusal, literal _root diff, and parent skip prefix', () => {
    // 1) External workspace under a symlinked parent is detected as linked, and when all roots are linked exit_code is 4
    const hExt = makeInstallableHost('ext-symlink-only');
    const realParent = path.join(hExt.root, 'real-external');
    const linkParent = path.join(hExt.root, 'link-external');
    fs.mkdirSync(path.join(realParent, 'ws', 'skills', 'secret'), { recursive: true });
    writeSkill(path.join(realParent, 'ws', 'skills', 'secret'), 'secret', 'Must not read through link.\n');
    fs.symlinkSync(realParent, linkParent);
    const linkedState = path.join(hExt.root, 'real-state-skills');
    fs.mkdirSync(linkedState, { recursive: true });
    const extWs = path.join(linkParent, 'ws');
    const extMeta = readJson(hExt.metaPath);
    extMeta.agents = { entries: { main: { workspace: extWs } } };
    fs.writeFileSync(hExt.metaPath, JSON.stringify(extMeta, null, 2));
    fs.writeFileSync(hExt.configPath, JSON.stringify({ agents: extMeta.agents }, null, 2));
    fs.rmSync(path.join(hExt.stateDir, 'skills'), { recursive: true, force: true });
    fs.symlinkSync(linkedState, path.join(hExt.stateDir, 'skills'));
    expect(install(hExt.src, ['--harness', 'openclaw', '--yes', '--no-host-history'], hExt.env).status).toBe(0);
    expect(mineRun(hExt.env, 'host', 'on').status).toBe(0);
    const linkedSave = mineJson(hExt.env, 'save');
    expect(linkedSave.status).toBe(4);
    expect(linkedSave.json.host.code).toBe('GSKILLS_MINE_HOST_NOTHING_SAVED');
    expect(linkedSave.json.host.linked_roots.length).toBeGreaterThanOrEqual(2);

    // 2) mine host off still saves Stage 0 edits on scheduled save and upgrade; malformed refreshed_cutoff_ns never fails upgrade
    const hOff = makeInstallableHost('host-off-stage0');
    writeSkill(path.join(hOff.wsMain, 'skills', 'ws-sk'), 'ws-sk', 'v1.\n');
    expect(install(hOff.src, ['--harness', 'openclaw', '--yes'], hOff.env).status).toBe(0);
    expect(mineRun(hOff.env, 'host', 'off').status).toBe(0);
    const instSkillMd = path.join(hOff.paths.skills, 'fixture-recall-first', 'SKILL.md');
    fs.appendFileSync(instSkillMd, '\nUser edit while host capture is off.\n');
    const schedOff = mineJson(hOff.env, 'save', '--scheduled');
    expect(schedOff.status).toBe(0);
    expect(schedOff.json.host.skipped).toBe('host_off');
    expect(schedOff.json.saved.map((s) => s.skill)).toContain('fixture-recall-first');

    const badRoots = readJson(hostRootsFile(hOff.paths));
    badRoots.refreshed_cutoff_ns = 'not-a-bigint';
    fs.writeFileSync(hostRootsFile(hOff.paths), JSON.stringify(badRoots));
    expect(mineRun(hOff.env, 'host', 'on').status).toBe(0);
    expect(install(hOff.src, ['--harness', 'openclaw', '--yes'], hOff.env).status).toBe(0);

    // 3) Mixed extraDir (parent with .claude-plugin + one managed skill + one user skill) keeps user skill, prunes managed skill
    const hMixRoot = testDir('gskills-oc-mixed-extra-');
    const repoWithPlugin = path.join(hMixRoot, 'plugin-parent');
    fs.mkdirSync(path.join(repoWithPlugin, '.claude-plugin'), { recursive: true });
    const mixedExtra = path.join(repoWithPlugin, 'skills');
    const managedInsideExtra = path.join(mixedExtra, 'managed-bundled');
    writeSkill(managedInsideExtra, 'managed-bundled', 'Bundled managed skill.\n');
    writeSkill(path.join(mixedExtra, 'user-custom'), 'user-custom', 'User custom skill.\n');
    const hMix = makeInstallableHost('mixed-extra', {
      extraDirs: [mixedExtra],
      skillsByAgent: {
        main: [{ name: 'managed-bundled', source: 'openclaw-bundled', baseDir: managedInsideExtra }],
      },
    });
    expect(install(hMix.src, ['--harness', 'openclaw', '--yes'], hMix.env).status).toBe(0);
    const mixTree = git(hMix.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF);
    expect(mixTree).toContain('user-custom/SKILL.md');
    expect(mixTree).not.toContain('managed-bundled');

    // 4) Failed agent inventory quarantines extra roots (never silently captures unverified extraDir)
    const extraUnverified = path.join(hMixRoot, 'unverified-extra');
    writeSkill(path.join(extraUnverified, 'maybe-plugin'), 'maybe-plugin', 'Should be quarantined.\n');
    const hFailInv = makeInstallableHost('failed-inv-extra', {
      extraDirs: [extraUnverified],
    });
    // Make skills list fail while agents list succeeds
    fs.writeFileSync(path.join(hFailInv.root, 'skills-shim.mjs'), 'console.error("inventory error"); process.exit(1);\n');
    const invSave = saveHost(hFailInv.paths, hFailInv.env);
    expect(invSave.quarantined_roots.some((r) => r.reason.includes('inventory failed'))).toBe(true);
    expect(invSave.saved.some((s) => s.key.includes('maybe-plugin'))).toBe(false);

    // 5) 2 MiB host skill diffs cleanly without ENOBUFS, literal workspace _root diffs cleanly, and replaced root refuses diff
    const hBig = makeInstallableHost('big-and-root-diff');
    const bigLine = 'A'.repeat(1000) + '\n';
    writeSkill(path.join(hBig.wsMain, 'skills', 'big-sk'), 'big-sk', 'v1\n', { 'data.txt': bigLine.repeat(1600) });
    writeSkill(path.join(hBig.wsMain, 'skills', '_root'), 'literal-root', 'Literal root v1.\n');
    expect(install(hBig.src, ['--harness', 'openclaw', '--yes'], hBig.env).status).toBe(0);

    writeSkill(path.join(hBig.wsMain, 'skills', 'big-sk'), 'big-sk', 'v2\n', { 'data.txt': bigLine.repeat(1600) + 'TAIL\n' });
    const bigDiff = mineJson(hBig.env, 'diff', 'host/workspace-1/big-sk');
    expect(bigDiff.status, bigDiff.out).toBe(0);
    expect(bigDiff.json.patch).toContain('+TAIL');

    writeSkill(path.join(hBig.wsMain, 'skills', '_root'), 'literal-root', 'Literal root v2.\n');
    const litRootDiff = mineJson(hBig.env, 'diff', 'host/workspace-1/_root');
    expect(litRootDiff.status, litRootDiff.out).toBe(0);
    expect(litRootDiff.json.patch).toContain('+Literal root v2.');

    // Replace workspace skills directory on disk (changes inode) -> diff refuses with GSKILLS_MINE_HOST_ROOTS_STALE
    const wsSkillsDir = path.join(hBig.wsMain, 'skills');
    const wsSkillsMoved = path.join(hBig.wsMain, 'skills-old');
    fs.renameSync(wsSkillsDir, wsSkillsMoved);
    fs.mkdirSync(wsSkillsDir, { recursive: true });
    writeSkill(path.join(wsSkillsDir, '_root'), 'literal-root', 'Replaced dir.\n');
    const replacedDiff = mineJson(hBig.env, 'diff', 'host/workspace-1/_root');
    expect(replacedDiff.status).not.toBe(0);
    expect(replacedDiff.error.code).toBe('GSKILLS_MINE_HOST_ROOTS_STALE');

    // 6) Parent folder skip persists path_prefixes so newly appearing child roots stay skipped after refresh
    const hPref = makeInstallableHost('parent-skip-prefix');
    writeSkill(path.join(hPref.wsMain, 'skills', 'one'), 'one', 'v1.\n');
    expect(install(hPref.src, ['--harness', 'openclaw', '--yes'], hPref.env).status).toBe(0);
    expect(mineRun(hPref.env, 'host', 'skip', hPref.wsMain).status).toBe(0);
    // Add a new extraDir underneath the skipped workspace parent
    const newChildExtra = path.join(hPref.wsMain, 'extra-sub');
    writeSkill(path.join(newChildExtra, 'two'), 'two', 'Must stay skipped.\n');
    const curExtra = readJson(path.join(hPref.root, 'extra-dirs.json'), []);
    fs.writeFileSync(path.join(hPref.root, 'extra-dirs.json'), JSON.stringify([...curExtra, newChildExtra]));
    fs.writeFileSync(path.join(hPref.stateDir, 'openclaw.json'), JSON.stringify({
      agents: readJson(hPref.metaPath).agents,
      skills: { load: { extraDirs: [...curExtra, newChildExtra] } },
    }));
    expect(mineRun(hPref.env, 'host', 'refresh').status).toBe(0);
    const saveAfterNewChild = mineJson(hPref.env, 'save');
    expect(saveAfterNewChild.status).toBe(0);
    expect(saveAfterNewChild.json.host.saved).toEqual([]);

    // 7) Unskipping one root by label after an ancestor skip
    // clears the covering path_prefix so that root actually resumes while sibling roots stay skipped
    const unskipOne = mineJson(hPref.env, 'host', 'unskip', 'workspace-1');
    expect(unskipOne.status).toBe(0);
    expect(unskipOne.json.removed).toBe(true);
    const rootsAfterOne = mineJson(hPref.env, 'host', 'roots').json.roots;
    expect(rootsAfterOne.find((r) => r.label === 'workspace-1').skipped).toBe(false);
    expect(rootsAfterOne.find((r) => r.label === 'project-1').skipped).toBe(true);
    expect(rootsAfterOne.find((r) => r.label === 'extra-1').skipped).toBe(true);
    writeSkill(path.join(hPref.wsMain, 'skills', 'one'), 'one', 'v2 after label unskip.\n');
    const saveAfterLabelUnskip = mineJson(hPref.env, 'save');
    expect(saveAfterLabelUnskip.status).toBe(0);
    expect(saveAfterLabelUnskip.json.host.saved.map((s) => s.key)).toEqual(['host/workspace-1/one']);

    // 8) crontab_add and crontab_remove preserve
    // existing entries containing \c, \n, \\, no trailing newline, and keep crontab -l stderr out
    const schedSafe = mineJson(hPref.env, 'host', 'schedule', '--every', '30').json;
    expect(schedSafe.cron_line).not.toContain('%');
    expect(schedSafe.crontab_add).not.toContain('%');
    expect(schedSafe.crontab_remove).not.toContain('%');
    const ctBin = path.join(hPref.root, 'mock-ct-bin');
    fs.mkdirSync(ctBin, { recursive: true });
    const ctTable = path.join(hPref.root, 'crontab.table');
    const ctMode = path.join(hPref.root, 'crontab.mode');
    fs.writeFileSync(path.join(ctBin, 'crontab'), [
      '#!/bin/sh',
      'mode=$(cat ' + JSON.stringify(ctMode) + ' 2>/dev/null || true)',
      'if [ "$1" = "-l" ]; then',
      '  if [ "$mode" = "fail" ]; then echo "crontab: permission denied" >&2; exit 1; fi',
      '  if [ "$mode" = "none" ]; then echo "no crontab for tester" >&2; exit 1; fi',
      '  if [ "$mode" = "warn" ]; then echo "crontab: harmless stderr notice" >&2; fi',
      '  cat ' + JSON.stringify(ctTable),
      '  exit 0',
      'fi',
      'if [ "$1" = "-" ]; then cat > ' + JSON.stringify(ctTable) + '; exit 0; fi',
      'exit 2',
    ].join('\n') + '\n', { mode: 0o755 });
    const ctEnv = { PATH: ctBin + ':/usr/bin:/bin' };
    const initialCron = '0 1 * * * printf "a\\nb"\n5 * * * * foo \\c\n6 * * * * keep\\\\me';
    for (const shBin of ['/bin/sh', '/usr/bin/dash', '/usr/bin/bash', '/usr/bin/zsh'].filter((p) => fs.existsSync(p))) {
      fs.writeFileSync(ctTable, initialCron);
      fs.writeFileSync(ctMode, 'warn');
      const addRes = spawnSync(shBin, ['-c', schedSafe.crontab_add], { encoding: 'utf8', env: ctEnv });
      expect(addRes.status, shBin + ' add: ' + addRes.stderr).toBe(0);
      const afterAdd = fs.readFileSync(ctTable, 'utf8');
      expect(afterAdd, shBin).toContain('0 1 * * * printf "a\\nb"');
      expect(afterAdd, shBin).toContain('5 * * * * foo \\c');
      expect(afterAdd, shBin).toContain('6 * * * * keep\\\\me');
      expect(afterAdd, shBin).toContain(schedSafe.cron_line);
      expect(afterAdd, shBin).not.toContain('harmless stderr notice');

      // Idempotent second add replaces only our marker line and preserves everything else
      const add2Res = spawnSync(shBin, ['-c', schedSafe.crontab_add], { encoding: 'utf8', env: ctEnv });
      expect(add2Res.status, shBin + ' add2: ' + add2Res.stderr).toBe(0);
      const afterAdd2 = fs.readFileSync(ctTable, 'utf8');
      expect(afterAdd2.split(schedSafe.marker).length - 1, shBin).toBe(1);
      expect(afterAdd2, shBin).toContain('6 * * * * keep\\\\me');

      // Remove drops only our line and keeps all backslash entries intact
      const remRes = spawnSync(shBin, ['-c', schedSafe.crontab_remove], { encoding: 'utf8', env: ctEnv });
      expect(remRes.status, shBin + ' rem: ' + remRes.stderr).toBe(0);
      const afterRem = fs.readFileSync(ctTable, 'utf8');
      expect(afterRem, shBin).toContain('0 1 * * * printf "a\\nb"');
      expect(afterRem, shBin).toContain('5 * * * * foo \\c');
      expect(afterRem, shBin).toContain('6 * * * * keep\\\\me');
      expect(afterRem, shBin).not.toContain(schedSafe.marker);

      // No crontab yet -> installs cleanly on add and no-ops cleanly on remove
      fs.writeFileSync(ctTable, '');
      fs.writeFileSync(ctMode, 'none');
      expect(spawnSync(shBin, ['-c', schedSafe.crontab_add], { encoding: 'utf8', env: ctEnv }).status).toBe(0);
      expect(fs.readFileSync(ctTable, 'utf8').trim()).toBe(schedSafe.cron_line);
      expect(spawnSync(shBin, ['-c', schedSafe.crontab_remove], { encoding: 'utf8', env: ctEnv }).status).toBe(0);

      // Failing crontab -l -> exits non-zero, preserves existing table untouched
      fs.writeFileSync(ctTable, initialCron);
      fs.writeFileSync(ctMode, 'fail');
      const failAdd = spawnSync(shBin, ['-c', schedSafe.crontab_add], { encoding: 'utf8', env: ctEnv });
      expect(failAdd.status, shBin + ' failAdd').not.toBe(0);
      expect(failAdd.stderr, shBin).toContain('permission denied');
      expect(fs.readFileSync(ctTable, 'utf8')).toBe(initialCron);
      const failRem = spawnSync(shBin, ['-c', schedSafe.crontab_remove], { encoding: 'utf8', env: ctEnv });
      expect(failRem.status, shBin + ' failRem').not.toBe(0);
      expect(fs.readFileSync(ctTable, 'utf8')).toBe(initialCron);
    }
  });

  test('Option A Pass 3 hardening: refresh preserves reordered labels, nested skipped extra root excluded from parent, stale env refresh & legacy snapshot migration, OPENCLAW_HOME tilde launcher, literal _root child skip, autoCapture pre-Stage0 overlap, ls-tree failure, rollback --no-host-history, literal pathspecs, combined success timestamp, and preview absent exit 4', () => {
    // 1) Manual mine host refresh after deleting host-roots.json preserves historical labels even when workspaces reorder
    const hReord = makeInstallableHost('reordered-refresh');
    const wsSecond = path.join(hReord.root, 'ws-second');
    writeSkill(path.join(hReord.wsMain, 'skills', 'first-sk'), 'first-sk', 'First workspace.\n');
    writeSkill(path.join(wsSecond, 'skills', 'second-sk'), 'second-sk', 'Second workspace.\n');
    const mReord = readJson(hReord.metaPath);
    mReord.roster = [{ id: 'main', isDefault: true }, { id: 'alpha', isDefault: false }];
    mReord.agents = { list: [{ id: 'main', workspace: hReord.wsMain }, { id: 'alpha', workspace: wsSecond }] };
    fs.writeFileSync(hReord.metaPath, JSON.stringify(mReord, null, 2));
    fs.writeFileSync(hReord.configPath, JSON.stringify({ agents: mReord.agents }, null, 2));
    expect(install(hReord.src, ['--harness', 'openclaw', '--yes'], hReord.env).status).toBe(0);
    const beforeRoots = mineJson(hReord.env, 'host', 'roots').json.roots;
    const origMainLabel = beforeRoots.find((r) => r.path === path.join(hReord.wsMain, 'skills')).label;
    const origSecondLabel = beforeRoots.find((r) => r.path === path.join(wsSecond, 'skills')).label;
    expect(origMainLabel).not.toBe(origSecondLabel);

    // Delete host-roots.json AND reverse agent order, then run manual mine host refresh
    fs.rmSync(hostRootsFile(hReord.paths), { force: true });
    mReord.roster = [{ id: 'alpha', isDefault: false }, { id: 'main', isDefault: true }];
    mReord.agents = { list: [{ id: 'alpha', workspace: wsSecond }, { id: 'main', workspace: hReord.wsMain }] };
    fs.writeFileSync(hReord.metaPath, JSON.stringify(mReord, null, 2));
    fs.writeFileSync(hReord.configPath, JSON.stringify({ agents: mReord.agents }, null, 2));
    expect(mineRun(hReord.env, 'host', 'refresh').status).toBe(0);
    const afterRoots = mineJson(hReord.env, 'host', 'roots').json.roots;
    expect(afterRoots.find((r) => r.path === path.join(hReord.wsMain, 'skills')).label).toBe(origMainLabel);
    expect(afterRoots.find((r) => r.path === path.join(wsSecond, 'skills')).label).toBe(origSecondLabel);

    // 2) Skipped extra root nested inside a workspace skill containing SKILL.md is NEVER copied under the parent skill
    const nestedExtra = path.join(hReord.wsMain, 'skills', 'umbrella', 'nested-private-root');
    writeSkill(path.join(hReord.wsMain, 'skills', 'umbrella'), 'umbrella', 'Parent umbrella skill.\n');
    writeSkill(path.join(nestedExtra, 'inner-sk'), 'inner-sk', 'Nested extra skill must stay excluded.\n');
    const curEx = readJson(path.join(hReord.root, 'extra-dirs.json'), []);
    fs.writeFileSync(path.join(hReord.root, 'extra-dirs.json'), JSON.stringify([...curEx, nestedExtra]));
    fs.writeFileSync(hReord.configPath, JSON.stringify({ agents: mReord.agents, skills: { load: { extraDirs: [...curEx, nestedExtra] } } }, null, 2));
    expect(mineRun(hReord.env, 'host', 'refresh').status).toBe(0);
    const extraLabel = mineJson(hReord.env, 'host', 'roots').json.roots.find((r) => r.path === nestedExtra).label;
    expect(mineRun(hReord.env, 'host', 'skip', extraLabel).status).toBe(0);
    expect(mineRun(hReord.env, 'save').status).toBe(0);
    const nestedTree = git(hReord.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF);
    expect(nestedTree).toContain('host/' + origMainLabel + '/umbrella/SKILL.md');
    expect(nestedTree).not.toContain('nested-private-root');
    expect(nestedTree).not.toContain('inner-sk');
    // Diff of umbrella also omits the nested root
    writeSkill(path.join(nestedExtra, 'inner-sk'), 'inner-sk', 'Nested edit must not show in parent diff.\n');
    const umbDiff = mineJson(hReord.env, 'diff', 'host/' + origMainLabel + '/umbrella');
    expect(umbDiff.status).toBe(0);
    expect(umbDiff.json.patch).toBe('');

    // 3) Legacy unexpanded setup.env migrates cleanly, and mine host refresh repairs a changed OPENCLAW_WORKSPACE_DIR
    const legacyDoc = readJson(hostRootsFile(hReord.paths));
    legacyDoc.setup.env.OPENCLAW_STATE_DIR = path.relative(process.cwd(), hReord.stateDir);
    fs.writeFileSync(hostRootsFile(hReord.paths), JSON.stringify(legacyDoc));
    expect(mineJson(hReord.env, 'save').status).toBe(0);

    const changedWsEnv = { ...hReord.env, OPENCLAW_WORKSPACE_DIR: path.join(hReord.root, 'new-default-ws') };
    expect(mineJson(changedWsEnv, 'save').status).toBe(4);
    const refChanged = mineJson(changedWsEnv, 'host', 'refresh');
    expect(refChanged.status, refChanged.out).toBe(0);
    expect(mineJson(changedWsEnv, 'save').status).toBe(0);

    // 4) writeHostLauncher expands ~/ in OPENCLAW_STATE_DIR against OPENCLAW_HOME (not HOME)
    const hOcHome = makeInstallableHost('oc-home-tilde');
    const distinctOcHome = path.join(hOcHome.root, 'distinct-oc-home');
    const tildeState = path.join(distinctOcHome, 'my-state');
    fs.mkdirSync(path.join(tildeState, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(tildeState, 'openclaw.json'), fs.readFileSync(hOcHome.configPath, 'utf8'));
    writeSkill(path.join(hOcHome.wsMain, 'skills', 'oc-tilde-sk'), 'oc-tilde-sk', 'v1.\n');
    const tildeEnv = { ...hOcHome.env, OPENCLAW_HOME: distinctOcHome, OPENCLAW_STATE_DIR: '~/my-state' };
    expect(install(hOcHome.src, ['--harness', 'openclaw', '--yes'], tildeEnv).status).toBe(0);
    const tildeLauncher = fs.readFileSync(hostLauncherPath(hOcHome.paths), 'utf8');
    expect(tildeLauncher).toContain('OPENCLAW_STATE_DIR=' + tildeState);
    writeSkill(path.join(hOcHome.wsMain, 'skills', 'oc-tilde-sk'), 'oc-tilde-sk', 'v2 via launcher.\n');
    const schedTilde = mineJson(tildeEnv, 'host', 'schedule').json;
    const runTilde = spawnSync('/usr/bin/env', ['-i', '/bin/sh', '-c', schedTilde.cron_command], { cwd: '/', encoding: 'utf8' });
    expect(runTilde.status, runTilde.stderr).toBe(0);
    expect(mineJson(tildeEnv, 'log', 'host/workspace-1/oc-tilde-sk').json.versions.length).toBe(2);

    // 5) Literal workspace skill named _root with a skipped child host/workspace-1/_root/child keeps child excluded
    const hLitRoot = makeInstallableHost('lit-root-child-skip');
    writeSkill(path.join(hLitRoot.wsMain, 'skills', '_root'), 'literal-root-parent', 'Parent _root.\n');
    writeSkill(path.join(hLitRoot.wsMain, 'skills', '_root', 'child'), 'literal-root-child', 'Skipped child.\n');
    expect(install(hLitRoot.src, ['--harness', 'openclaw', '--yes', '--no-host-history'], hLitRoot.env).status).toBe(0);
    expect(mineRun(hLitRoot.env, 'host', 'refresh').status).toBe(0);
    expect(mineRun(hLitRoot.env, 'host', 'on').status).toBe(0);
    expect(mineRun(hLitRoot.env, 'host', 'skip', 'host/workspace-1/_root/child').status).toBe(0);
    expect(mineRun(hLitRoot.env, 'save').status).toBe(0);
    const litTree = git(hLitRoot.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF);
    expect(litTree).toContain('host/workspace-1/_root/SKILL.md');
    expect(litTree).not.toContain('child');

    // 6) autoCaptureOpenclaw refuses overlap BEFORE Stage 0 save() creates mine/
    const hOverlap = makeInstallableHost('auto-overlap-pre-stage0');
    expect(install(hOverlap.src, ['--harness', 'openclaw', '--yes', '--no-host-history'], hOverlap.env).status).toBe(0);
    expect(fs.existsSync(hOverlap.paths.mine)).toBe(false);
    fs.appendFileSync(path.join(hOverlap.paths.skills, 'fixture-recall-first', 'SKILL.md'), '\nEdit before overlap.\n');
    // Point OpenClaw config extraDirs at GSKILLS_HOME itself (forbidden overlap)
    fs.writeFileSync(hOverlap.configPath, JSON.stringify({
      agents: readJson(hOverlap.metaPath).agents,
      skills: { load: { extraDirs: [hOverlap.paths.gskills] } },
    }, null, 2));
    const stOverlap = readJson(hOverlap.paths.state);
    const logsOverlap = [];
    const autoRes = autoCaptureOpenclaw(hOverlap.paths, hOverlap.env, stOverlap, { log: (l) => logsOverlap.push(l) });
    expect(autoRes.ran).toBe(false);
    expect(fs.existsSync(hOverlap.paths.mine)).toBe(false);

    // 7) readHostSnapshotFiles / hostDiff throws GSKILLS_MINE_COMMIT_FAILED when git ls-tree exits non-zero
    const fakeG = {
      repo: hLitRoot.paths.mine,
      rev: () => 'a'.repeat(40),
      git: (args) => {
        if (args.includes('ls-tree')) return { status: 128, stdout: '', stderr: 'fatal: corrupt tree object' };
        if (args.includes('merge-base')) return { status: 0, stdout: '', stderr: '' };
        return { status: 0, stdout: 'a'.repeat(40) + '\n', stderr: '' };
      },
    };
    expect(() => hostDiff(hLitRoot.paths, hLitRoot.env, fakeG, '/usr/bin/git', 'host/workspace-1/_root', 'a'.repeat(40))).toThrow(/Could not list saved files/);

    // 8) install.mjs --rollback --no-host-history never advances refs/gskills/host
    const hRbOpt = makeInstallableHost('rb-no-host-history');
    writeSkill(path.join(hRbOpt.wsMain, 'skills', 'rb-sk'), 'rb-sk', 'v1.\n');
    expect(install(hRbOpt.src, ['--harness', 'openclaw', '--yes'], hRbOpt.env).status).toBe(0);
    const hostBeforeRb = git(hRbOpt.paths.mine, 'rev-parse', HOST_REF).trim();
    writeSkill(path.join(hRbOpt.wsMain, 'skills', 'rb-sk'), 'rb-sk', 'v2 must not capture on rollback --no-host-history.\n');
    const rbRes = install(hRbOpt.src, ['--rollback', '--no-host-history'], hRbOpt.env);
    expect(rbRes.status, rbRes.out).toBe(0);
    expect(git(hRbOpt.paths.mine, 'rev-parse', HOST_REF).trim()).toBe(hostBeforeRb);

    // 9) Literal pathspecs: notes[1] and notes1 keep independent log and diff histories
    const hGlob = makeInstallableHost('literal-pathspecs');
    writeSkill(path.join(hGlob.wsMain, 'skills', 'notes1'), 'notes-plain', 'Plain v1.\n');
    writeSkill(path.join(hGlob.wsMain, 'skills', 'notes[1]'), 'notes-bracket', 'Bracket v1.\n');
    expect(install(hGlob.src, ['--harness', 'openclaw', '--yes'], hGlob.env).status).toBe(0);
    writeSkill(path.join(hGlob.wsMain, 'skills', 'notes1'), 'notes-plain', 'Plain v2.\n');
    expect(mineRun(hGlob.env, 'save').status).toBe(0);
    expect(mineJson(hGlob.env, 'log', 'host/workspace-1/notes1').json.versions.length).toBe(2);
    expect(mineJson(hGlob.env, 'log', 'host/workspace-1/notes[1]').json.versions.length).toBe(1);
    const globDiff = mineJson(hGlob.env, 'diff', 'host/workspace-1/notes[1]');
    expect(globDiff.status).toBe(0);
    expect(globDiff.json.patch).toBe('');

    // 10) Combined scheduled save does NOT advance last_scheduled_success_at when a Stage 0 skill is held for privacy
    const hComb = makeInstallableHost('combined-save-ts');
    writeSkill(path.join(hComb.wsMain, 'skills', 'clean-host'), 'clean-host', 'Clean v1.\n');
    expect(install(hComb.src, ['--harness', 'openclaw', '--yes'], hComb.env).status).toBe(0);
    fs.rmSync(hostSaveStateFile(hComb.paths), { force: true });
    // Put a synthetic home path in an installed skill so Stage 0 holds it and exits non-zero
    const synthHomePath = ['/', 'Users', '/person-one/private-notes'].join('');
    fs.appendFileSync(path.join(hComb.paths.skills, 'fixture-recall-first', 'SKILL.md'), '\nSee ' + synthHomePath + ' for details.\n');
    const failComb = mineJson(hComb.env, 'save', '--scheduled');
    expect(failComb.status).not.toBe(0);
    expect(fs.existsSync(hostSaveStateFile(hComb.paths))).toBe(false);

    // 11) previewHost exits 4 with GSKILLS_MINE_HOST_NOTHING_SAVED when every recorded root is absent (matches captureHost)
    const hAbs = makeInstallableHost('preview-all-absent');
    fs.rmSync(path.join(hAbs.wsMain, 'skills'), { recursive: true, force: true });
    fs.rmSync(path.join(hAbs.wsMain, '.agents', 'skills'), { recursive: true, force: true });
    fs.rmSync(path.join(hAbs.stateDir, 'skills'), { recursive: true, force: true });
    expect(install(hAbs.src, ['--harness', 'openclaw', '--yes', '--no-host-history'], hAbs.env).status).toBe(0);
    expect(mineRun(hAbs.env, 'host', 'on').status).toBe(0);
    const prevAbs = mineJson(hAbs.env, 'host', 'preview');
    expect(prevAbs.status).toBe(4);
    expect(prevAbs.json.code).toBe('GSKILLS_MINE_HOST_NOTHING_SAVED');
  });
});

describe('Stage 2 PR 12a-2: final review hardening', () => {
  test('preview prints only the public skip list, diff scans literal _root descendants, and a failed history read stops a diff', () => {
    const h = makeInstallableHost('fr-preview-diff');
    const privName = ['ops', 'private-host.org'].join('@');
    const privUserSeg = ['taylor', 'priv'].join('_');
    writeSkill(path.join(h.wsMain, 'skills', 'plain-sk'), 'plain-sk', 'Plain.\n');
    writeSkill(path.join(h.wsMain, 'skills', privName), 'named-private', 'Body.\n');
    // A literal _root folder holding a skill named Users: its folder plus a
    // file path spell a home path, which capture holds back.
    writeSkill(path.join(h.wsMain, 'skills', '_root', 'Users'), 'lit-users', 'Clean body.\n', { [privUserSeg + '/notes.md']: 'Private notes body.\n' });
    expect(install(h.src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);

    // #2: diff applies the same combined-path check as capture
    const litKey = 'host/workspace-1/_root/Users';
    expect(saveHost(h.paths, h.env).held_privacy.some((p) => p.key === litKey)).toBe(true);
    const litDiff = mineJson(h.env, 'diff', litKey);
    expect(litDiff.status).not.toBe(0);
    expect(litDiff.error.code).toBe('GSKILLS_MINE_FLAGGED');
    expect(litDiff.stdout).not.toContain('Private notes body');

    // #3: a failed git log is an error, never "no saved version"
    const failLogG = {
      repo: h.paths.mine,
      rev: () => 'a'.repeat(40),
      git: (args) => (args.includes('log') ? { status: 128, stdout: '', stderr: 'fatal: bad object' } : { status: 0, stdout: '', stderr: '' }),
    };
    expect(() => hostDiff(h.paths, h.env, failLogG, '/usr/bin/git', 'host/workspace-1/plain-sk')).toThrow(/Could not read the saved history/);
    expect(() => hostDiff(h.paths, h.env, failLogG, '/usr/bin/git', 'host/workspace-1/plain-sk', 'a'.repeat(40))).toThrow(/Could not read the saved history/);

    // #1: every preview answer carries the same redacted skip list
    expect(mineRun(h.env, 'host', 'skip', h.wsMain).status).toBe(0);
    expect(mineRun(h.env, 'host', 'skip', 'host/workspace-1/' + privName).status).toBe(0);
    expect(readJson(hostRootsFile(h.paths)).skips.path_prefixes.length).toBeGreaterThan(0);
    const okPrev = mineJson(h.env, 'host', 'preview');
    expect(Object.keys(okPrev.json.operator_skipped).sort()).toEqual(['roots', 'skills']);
    expect(okPrev.json.operator_skipped.skills.length).toBe(1);
    const checkSkips = (prev) => {
      expect(prev.json.operator_skipped).toEqual(okPrev.json.operator_skipped);
      expect(prev.stdout).not.toContain(privName);
      expect(prev.stdout).not.toContain('path_prefixes');
    };
    const otherState = path.join(h.root, 'other-oc-state');
    fs.mkdirSync(otherState, { recursive: true });
    const mismatchPrev = mineJson({ ...h.env, OPENCLAW_STATE_DIR: otherState }, 'host', 'preview');
    expect(mismatchPrev.status).toBe(4);
    checkSkips(mismatchPrev);
    const stalePrev = mineJson({ ...h.env, OPENCLAW_WORKSPACE_DIR: path.join(h.root, 'other-default-ws') }, 'host', 'preview');
    expect(stalePrev.status).toBe(4);
    expect(stalePrev.json.outcome).toBe('stale');
    checkSkips(stalePrev);
    fs.rmSync(hostRootsFile(h.paths), { force: true });
    h.setFail(true);
    const offlinePrev = mineJson(h.env, 'host', 'preview');
    expect(offlinePrev.status).not.toBe(0);
    expect(Object.keys(offlinePrev.json.operator_skipped).sort()).toEqual(['roots', 'skills']);
    expect(offlinePrev.stdout).not.toContain(privName);
    expect(offlinePrev.stdout).not.toContain('path_prefixes');
  });

  test('rollback --no-host-history persists, older host-roots.json is rediscovered, and nested plugin folders and children of a held depth-0 skill stay protected', () => {
    // #4: the opt-out outlives a rollback to a release that still captures
    const h4 = makeInstallableHost('fr-rollback-off');
    writeSkill(path.join(h4.wsMain, 'skills', 'rb-sk'), 'rb-sk', 'v1.\n');
    expect(install(h4.src, ['--harness', 'openclaw', '--yes'], h4.env).status).toBe(0);
    expect(install(h4.src, ['--harness', 'openclaw', '--yes'], h4.env).status).toBe(0);
    const sched4 = mineJson(h4.env, 'host', 'schedule').json;
    const hostBefore4 = git(h4.paths.mine, 'rev-parse', HOST_REF).trim();
    writeSkill(path.join(h4.wsMain, 'skills', 'rb-sk'), 'rb-sk', 'v2 after the opt-out.\n');
    const rb4 = install(h4.src, ['--rollback', '--no-host-history'], h4.env);
    expect(rb4.status, rb4.out).toBe(0);
    expect(fs.existsSync(hostOffFile(h4.paths))).toBe(true);
    expect(hostLauncherKind(h4.paths)).toBe('live');
    const offRun = spawnSync('/usr/bin/env', ['-i', '/bin/sh', '-c', sched4.cron_command], { cwd: '/', encoding: 'utf8' });
    expect(offRun.status, offRun.stderr).toBe(0);
    expect(git(h4.paths.mine, 'rev-parse', HOST_REF).trim()).toBe(hostBefore4);
    expect(mineRun(h4.env, 'host', 'on').status).toBe(0);
    expect(spawnSync('/usr/bin/env', ['-i', '/bin/sh', '-c', sched4.cron_command], { cwd: '/', encoding: 'utf8' }).status).toBe(0);
    expect(git(h4.paths.mine, 'rev-parse', HOST_REF).trim()).not.toBe(hostBefore4);

    // #5: a host-roots.json from before exclusions were recorded is discovered again before any capture
    const mixRoot = testDir('gskills-oc-fr-roots-');
    const mixedExtra = path.join(mixRoot, 'shared-extra');
    const managed = path.join(mixedExtra, 'managed-bundled');
    writeSkill(managed, 'managed-bundled', 'Bundled v1.\n');
    writeSkill(path.join(mixedExtra, 'user-custom'), 'user-custom', 'User v1.\n');
    const h5 = makeInstallableHost('fr-older-roots', {
      extraDirs: [mixedExtra],
      skillsByAgent: { main: [{ name: 'managed-bundled', source: 'openclaw-bundled', baseDir: managed }] },
    });
    expect(install(h5.src, ['--harness', 'openclaw', '--yes'], h5.env).status).toBe(0);
    expect(checkHostRootsStale(readJson(hostRootsFile(h5.paths)), h5.env).stale).toBe(false);
    const older = readJson(hostRootsFile(h5.paths));
    delete older.excluded_bases;
    delete older.roots_policy_gen;
    fs.writeFileSync(hostRootsFile(h5.paths), JSON.stringify(older));
    expect(checkHostRootsStale(older, h5.env).configChanged).toBe(true);
    writeSkill(managed, 'managed-bundled', 'Bundled v2, edited on the host.\n');
    writeSkill(path.join(mixedExtra, 'user-custom'), 'user-custom', 'User v2.\n');
    const r5 = saveHost(h5.paths, h5.env);
    expect(r5.exit_code).toBe(0);
    expect(r5.saved.some((s) => s.name === 'user-custom')).toBe(true);
    expect(r5.saved.some((s) => s.name === 'managed-bundled')).toBe(false);
    expect(git(h5.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF)).not.toContain('managed-bundled');
    const rediscovered = readJson(hostRootsFile(h5.paths));
    expect(rediscovered.roots_policy_gen).toBe(ROOTS_POLICY_GEN);
    expect(rediscovered.excluded_bases).toContain(fs.realpathSync(managed));
    // With openclaw down, an older file captures nothing until discovery works again
    fs.writeFileSync(hostRootsFile(h5.paths), JSON.stringify(older));
    writeSkill(managed, 'managed-bundled', 'Bundled v3.\n');
    h5.setFail(true);
    const r5Down = saveHost(h5.paths, h5.env);
    expect(r5Down.exit_code).not.toBe(0);
    expect(r5Down.saved.length).toBe(0);
    fs.writeFileSync(hostRootsFile(h5.paths), JSON.stringify(older));
    const prevDown = mineJson(h5.env, 'host', 'preview');
    expect(prevDown.status).not.toBe(0);
    expect(prevDown.json.keep.length).toBe(0);
    h5.setFail(false);

    // #6: a plugin folder listed beside its parent extraDir is never captured through the parent
    const parentExtra = path.join(mixRoot, 'parent-extra');
    const nestedPlugin = path.join(parentExtra, 'plug-nested');
    writeSkill(path.join(parentExtra, 'user-top'), 'user-top', 'User skill.\n');
    fs.mkdirSync(nestedPlugin, { recursive: true });
    fs.writeFileSync(path.join(nestedPlugin, 'openclaw.plugin.json'), '{}');
    writeSkill(path.join(nestedPlugin, 'plug-inner'), 'plug-inner', 'Plugin skill.\n');
    const h6 = makeInstallableHost('fr-nested-plugin', { extraDirs: [parentExtra, nestedPlugin] });
    expect(install(h6.src, ['--harness', 'openclaw', '--yes'], h6.env).status).toBe(0);
    const tree6 = git(h6.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF);
    expect(tree6).toContain('user-top/SKILL.md');
    expect(tree6).not.toContain('plug-inner');
    expect(readJson(hostRootsFile(h6.paths)).excluded_bases).toContain(fs.realpathSync(nestedPlugin));

    // #7: a held depth-0 SKILL.md in an extra root never deletes the children saved before it
    const flagRoot = path.join(mixRoot, 'flag-root-extra');
    writeSkill(path.join(flagRoot, 'kept-child'), 'kept-child', 'Child v1.\n');
    const h7 = makeInstallableHost('fr-held-root', { extraDirs: [flagRoot] });
    expect(install(h7.src, ['--harness', 'openclaw', '--yes'], h7.env).status).toBe(0);
    const label7 = mineJson(h7.env, 'host', 'roots').json.roots.find((r) => r.path === flagRoot).label;
    const childKey = 'host/' + label7 + '/kept-child';
    expect(git(h7.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF)).toContain(childKey + '/SKILL.md');
    writeSkill(flagRoot, 'flag-root', 'Email ' + ['ops', 'private-host.org'].join('@') + '.\n');
    for (let i = 0; i < 3; i++) {
      const r7 = saveHost(h7.paths, h7.env);
      expect(r7.held_privacy.some((p) => p.key === 'host/' + label7 + '/_root')).toBe(true);
      expect(r7.deleted).not.toContain(childKey);
    }
    expect(git(h7.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF)).toContain(childKey + '/SKILL.md');
  });

  test('a relative extraDirs entry is captured only where the running gateway loads it', () => {
    const h = makeInstallableHost('fr-relative-extra');
    expect(install(h.src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);
    const gwFolder = path.join(h.root, 'gateway-cwd', 'rel-x');
    writeSkill(path.join(gwFolder, 'gw-sk'), 'gw-sk', 'Loaded by the gateway.\n');
    writeSkill(path.join(h.stateDir, 'rel-x', 'decoy-sk'), 'decoy-sk', 'Same name beside the config.\n');
    h.setExtraDirs([h.paths.skills, 'rel-x', '../unloaded-parent']);

    // No gateway answers: the entry is unresolved and no folder is guessed
    const rNone = saveHost(h.paths, h.env);
    expect(rNone.exit_code).toBe(1);
    expect(rNone.code).toBe('GSKILLS_MINE_HOST_PARTIAL');
    expect(rNone.saved.some((s) => s.name === 'decoy-sk' || s.name === 'gw-sk')).toBe(false);
    const docNone = readJson(hostRootsFile(h.paths));
    expect(docNone.unresolved_extra_dirs.length).toBe(2);
    expect(docNone.roots.some((r) => r.path.endsWith(path.sep + 'rel-x'))).toBe(false);

    // The gateway says where it loads rel-x from: that folder and only that folder is captured
    h.setGatewaySkills([
      { name: 'gw-sk', source: 'openclaw-extra', filePath: path.join(gwFolder, 'gw-sk', 'SKILL.md') },
      { name: 'fixture-plain-helper', source: 'openclaw-extra', filePath: path.join(h.paths.skills, 'fixture-plain-helper', 'SKILL.md') },
    ]);
    const ref = mineJson(h.env, 'host', 'refresh');
    expect(ref.status, ref.out).toBe(0);
    expect(ref.json.unresolved_extra_dirs).toBe(1);
    const rGw = saveHost(h.paths, h.env);
    expect(rGw.exit_code).toBe(1);
    expect(rGw.saved.some((s) => s.name === 'gw-sk')).toBe(true);
    expect(rGw.saved.some((s) => s.name === 'decoy-sk')).toBe(false);
    const docGw = readJson(hostRootsFile(h.paths));
    expect(docGw.roots.some((r) => r.path === gwFolder)).toBe(true);
    expect(docGw.roots.some((r) => r.path === path.join(h.stateDir, 'rel-x'))).toBe(false);
    expect(fs.readFileSync(h.ocLog, 'utf8')).toContain('gateway call skills.status');
  });

  test('marks path traversal, uninstall beside a file named bin or a user wrapper, a linked home owned by someone else, on/off under the save locks, and refresh keeping the launcher in step', () => {
    // #9: a link plus a parent segment in a checkpoint's marks path deletes nothing outside private/
    const h9 = makeInstallableHost('fr-marks-traversal');
    writeSkill(path.join(h9.wsMain, 'skills', 'alpha'), 'alpha', 'v1.\n');
    expect(install(h9.src, ['--harness', 'openclaw', '--yes'], h9.env).status).toBe(0);
    const priv9 = path.join(h9.paths.gskills, 'private');
    const outside = path.join(h9.root, 'outside');
    fs.mkdirSync(path.join(outside, 'sub'), { recursive: true });
    const victim = path.join(outside, 'host-capture-evil.marks');
    fs.writeFileSync(victim, 'keep me\n');
    fs.symlinkSync(path.join(outside, 'sub'), path.join(priv9, 'lnk'));
    fs.writeFileSync(checkpointPath(priv9), JSON.stringify({
      run_id: 'evil',
      phase: 'streaming',
      scratch_ref: 'refs/gskills/host-staging/evil',
      scratch_records_ref: 'refs/gskills/host-staging/evil-records',
      marks_file: [priv9, 'lnk', '..', 'host-capture-evil.marks'].join(path.sep),
      binding: { base_target: 'deadbeef' },
    }));
    writeSkill(path.join(h9.wsMain, 'skills', 'alpha'), 'alpha', 'v2.\n');
    expect(saveHost(h9.paths, h9.env).exit_code).toBe(0);
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep me\n');

    // #10: uninstall finishes when $GSKILLS_HOME/bin is a file, and leaves it
    const h10 = makeInstallableHost('fr-uninstall-bin-file');
    expect(install(h10.src, ['--harness', 'openclaw', '--yes', '--no-host-history'], h10.env).status).toBe(0);
    const bin10 = path.dirname(hostLauncherPath(h10.paths));
    fs.rmSync(bin10, { recursive: true, force: true });
    fs.writeFileSync(bin10, 'not a folder\n');
    const un10 = gskills(['uninstall', '--yes'], h10.env);
    expect(un10.status, un10.out).toBe(0);
    expect(fs.readFileSync(bin10, 'utf8')).toBe('not a folder\n');

    // #11: a wrapper the user wrote at the launcher path is not gskills' to remove
    const h11 = makeInstallableHost('fr-uninstall-user-wrapper');
    expect(install(h11.src, ['--harness', 'openclaw', '--yes'], h11.env).status).toBe(0);
    expect(hostLauncherKind(h11.paths)).toBe('live');
    const wrapper = '#!/bin/sh\n# my own wrapper\nexec gskills mine save --quiet --scheduled "$@"\n';
    fs.writeFileSync(hostLauncherPath(h11.paths), wrapper, { mode: 0o700 });
    expect(hostLauncherKind(h11.paths)).toBe('custom');
    const un11 = gskills(['uninstall', '--yes'], h11.env);
    expect(un11.status, un11.out).toBe(0);
    expect(fs.readFileSync(hostLauncherPath(h11.paths), 'utf8')).toBe(wrapper);

    // #12: a link the user owns to a home someone else owns is refused; a link to their own folder passes
    const root12 = testDir('gskills-oc-fr-linked-home-');
    const ownTarget = path.join(root12, 'own-home');
    fs.mkdirSync(ownTarget);
    fs.symlinkSync(ownTarget, path.join(root12, 'own-link'));
    expect(() => checkHostOwnership(gskillsPaths({ ...h9.env, GSKILLS_HOME: path.join(root12, 'own-link') }))).not.toThrow();
    let foreignTarget = path.parse(root12).root;
    if (process.getuid() === 0) {
      foreignTarget = path.join(root12, 'foreign-home');
      fs.mkdirSync(foreignTarget);
      fs.chownSync(foreignTarget, 4242, 4242);
    }
    fs.symlinkSync(foreignTarget, path.join(root12, 'foreign-link'));
    let err12 = null;
    try { checkHostOwnership(gskillsPaths({ ...h9.env, GSKILLS_HOME: path.join(root12, 'foreign-link') })); } catch (e) { err12 = e; }
    expect(err12?.code).toBe('GSKILLS_MINE_HOST_WRONG_USER');
    expect(err12.message).toContain('is a link to a folder owned by uid');

    // #13: host off and mine off wait their turn behind a running save and change nothing while it runs
    const lock13 = path.join(h9.paths.gskills, 'install.lock');
    fs.writeFileSync(lock13, String(process.pid) + '\n');
    try {
      const busyHostOff = mineJson(h9.env, 'host', 'off');
      expect(busyHostOff.error.code).toBe('GSKILLS_MINE_BUSY');
      expect(fs.existsSync(hostOffFile(h9.paths))).toBe(false);
      const busyMineOff = mineJson(h9.env, 'off');
      expect(busyMineOff.error.code).toBe('GSKILLS_MINE_BUSY');
      expect(fs.existsSync(h9.paths.mine + '.off')).toBe(false);
    } finally {
      fs.rmSync(lock13, { force: true });
    }
    const mineLock13 = h9.paths.mine + '.lock';
    fs.writeFileSync(mineLock13, process.pid + ' held-by-test\n');
    try {
      expect(mineJson(h9.env, 'host', 'off').error.code).toBe('GSKILLS_MINE_BUSY');
      expect(fs.existsSync(hostOffFile(h9.paths))).toBe(false);
    } finally {
      fs.rmSync(mineLock13, { force: true });
    }
    expect(mineRun(h9.env, 'host', 'off').status).toBe(0);
    expect(fs.existsSync(hostOffFile(h9.paths))).toBe(true);
    expect(mineRun(h9.env, 'host', 'on').status).toBe(0);
    expect(mineRun(h9.env, 'off').status).toBe(0);
    expect(fs.existsSync(h9.paths.mine + '.off')).toBe(true);
    expect(mineRun(h9.env, 'on').status).toBe(0);

    // #14: refresh rewrites a live launcher, so scheduled runs follow a changed OPENCLAW_WORKSPACE_DIR
    const newWs = path.join(h9.root, 'new-default-ws');
    const wsEnv = { ...h9.env, OPENCLAW_WORKSPACE_DIR: newWs };
    expect(fs.readFileSync(hostLauncherPath(h9.paths), 'utf8')).toContain('unset OPENCLAW_WORKSPACE_DIR');
    const ref14 = mineJson(wsEnv, 'host', 'refresh');
    expect(ref14.status, ref14.out).toBe(0);
    expect(ref14.json.launcher_updated).toBe(true);
    expect(fs.readFileSync(hostLauncherPath(h9.paths), 'utf8')).toContain('OPENCLAW_WORKSPACE_DIR=' + newWs);
    const before14 = mineJson(wsEnv, 'log', 'host/workspace-1/alpha').json.versions.length;
    writeSkill(path.join(h9.wsMain, 'skills', 'alpha'), 'alpha', 'v3 saved by the launcher.\n');
    const sched14 = mineJson(wsEnv, 'host', 'schedule').json;
    const run14 = spawnSync('/usr/bin/env', ['-i', '/bin/sh', '-c', sched14.cron_command], { cwd: '/', encoding: 'utf8' });
    expect(run14.status, run14.stderr).toBe(0);
    expect(mineJson(wsEnv, 'log', 'host/workspace-1/alpha').json.versions.length).toBe(before14 + 1);
  });
});

describe('Stage 2 PR 12a-2: second final review hardening', () => {
  test('rollback after a launcher-rewriting refresh, and a user-written file at the launcher path across reinstall and rollback', () => {
    // refresh rewrote the launcher for a changed OPENCLAW_WORKSPACE_DIR; the rollback that follows still runs
    const h = makeInstallableHost('fr2-refresh-rollback');
    expect(install(h.src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);
    const installed = fs.readFileSync(hostLauncherPath(h.paths), 'utf8');
    const wsEnv = { ...h.env, OPENCLAW_WORKSPACE_DIR: path.join(h.root, 'new-default-ws') };
    const ref = mineJson(wsEnv, 'host', 'refresh');
    expect(ref.status, ref.out).toBe(0);
    expect(ref.json.launcher_updated).toBe(true);
    expect(fs.readFileSync(hostLauncherPath(h.paths), 'utf8')).not.toBe(installed);
    const rb = gskills(['rollback'], wsEnv);
    expect(rb.status, rb.out).toBe(0);

    // a hand edit made after that refresh still stops a rollback from replacing it
    const hEdit = makeInstallableHost('fr2-refresh-then-edit');
    expect(install(hEdit.src, ['--harness', 'openclaw', '--yes'], hEdit.env).status).toBe(0);
    expect(mineJson({ ...hEdit.env, OPENCLAW_WORKSPACE_DIR: path.join(hEdit.root, 'new-default-ws') }, 'host', 'refresh').status).toBe(0);
    fs.appendFileSync(hostLauncherPath(hEdit.paths), '# my own line\n');
    const rbEdit = gskills(['rollback', '--json'], hEdit.env);
    expect(rbEdit.status).toBe(1);
    expect(jsonError(rbEdit).code).toBe('GSKILLS_ROLLBACK_BLOCKED');

    // a file the user wrote at the launcher path is left as it is by a reinstall and by the rollback after it
    const hc = makeInstallableHost('fr2-user-launcher');
    expect(install(hc.src, ['--harness', 'openclaw', '--yes'], hc.env).status).toBe(0);
    const wrapper = '#!/bin/sh\n# my own wrapper\nexit 0\n';
    fs.writeFileSync(hostLauncherPath(hc.paths), wrapper, { mode: 0o700 });
    const again = install(hc.src, ['--harness', 'openclaw', '--yes'], hc.env);
    expect(again.status, again.out).toBe(0);
    expect(fs.readFileSync(hostLauncherPath(hc.paths), 'utf8')).toBe(wrapper);
    const rbc = gskills(['rollback'], hc.env);
    expect(rbc.status, rbc.out).toBe(0);
    expect(fs.readFileSync(hostLauncherPath(hc.paths), 'utf8')).toBe(wrapper);
    expect(hostLauncherKind(hc.paths)).toBe('custom');
  });

  test('a skill directly in a listed absolute folder places no relative entry, and an unplaced entry is asked about again on the next save', () => {
    // the gateway row of X/tools/alpha (listed by absolute path) does not make X/tools the folder of a relative entry named tools
    const h = makeInstallableHost('fr2-depth0-sibling');
    expect(install(h.src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);
    const tools = path.join(h.root, 'data', 'tools');
    writeSkill(path.join(tools, 'alpha'), 'alpha', 'Listed by absolute path.\n');
    writeSkill(path.join(tools, 'beta'), 'beta', 'Never listed.\n');
    h.setExtraDirs([h.paths.skills, path.join(tools, 'alpha'), 'tools']);
    h.setGatewaySkills([{ name: 'alpha', source: 'openclaw-extra', filePath: path.join(tools, 'alpha', 'SKILL.md') }]);
    const ref = mineJson(h.env, 'host', 'refresh');
    expect(ref.status, ref.out).toBe(0);
    expect(ref.json.unresolved_extra_dirs).toBe(1);
    const r = saveHost(h.paths, h.env);
    expect(r.code).toBe('GSKILLS_MINE_HOST_PARTIAL');
    expect(r.saved.map((s) => s.name)).toEqual(['alpha']);
    expect(readJson(hostRootsFile(h.paths)).roots.some((x) => x.path === tools)).toBe(false);
    expect(git(h.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF)).not.toContain('beta');

    // an entry left unplaced while no gateway answered is placed by the next save once one does, with no manual refresh
    const hu = makeInstallableHost('fr2-unresolved-retry');
    expect(install(hu.src, ['--harness', 'openclaw', '--yes'], hu.env).status).toBe(0);
    const gwFolder = path.join(hu.root, 'gateway-cwd', 'rel-x');
    writeSkill(path.join(gwFolder, 'gw-sk'), 'gw-sk', 'Loaded by the gateway.\n');
    writeSkill(path.join(hu.wsMain, 'skills', 'ws-sk'), 'ws-sk', 'v1.\n');
    hu.setExtraDirs([hu.paths.skills, 'rel-x']);
    const rDown = saveHost(hu.paths, hu.env);
    expect(rDown.code).toBe('GSKILLS_MINE_HOST_PARTIAL');
    expect(readJson(hostRootsFile(hu.paths)).unresolved_extra_dirs.length).toBe(1);

    // OpenClaw not answering at all leaves the recorded roots in use and quarantines none of them
    hu.setFail(true);
    writeSkill(path.join(hu.wsMain, 'skills', 'ws-sk'), 'ws-sk', 'v2.\n');
    const rOffline = saveHost(hu.paths, hu.env);
    expect(rOffline.code).toBe('GSKILLS_MINE_HOST_PARTIAL');
    expect(rOffline.saved.map((s) => s.name)).toEqual(['ws-sk']);
    expect(rOffline.quarantined_roots).toEqual([]);
    expect(readJson(hostRootsFile(hu.paths)).roots.some((x) => x.quarantined)).toBe(false);
    hu.setFail(false);

    hu.setGatewaySkills([{ name: 'gw-sk', source: 'openclaw-extra', filePath: path.join(gwFolder, 'gw-sk', 'SKILL.md') }]);
    const rUp = saveHost(hu.paths, hu.env);
    expect(rUp.exit_code, JSON.stringify(rUp.unreadable_roots)).toBe(0);
    expect(rUp.saved.map((s) => s.name)).toEqual(['gw-sk']);
    const docUp = readJson(hostRootsFile(hu.paths));
    expect(docUp.unresolved_extra_dirs).toEqual([]);
    expect(docUp.roots.some((x) => x.path === gwFolder)).toBe(true);
  });

  test('skip refuses a file inside a skill instead of acknowledging it and still saving the file', () => {
    const h = makeInstallableHost('fr2-skip-file');
    const skillDir = path.join(h.wsMain, 'skills', 'alpha');
    writeSkill(skillDir, 'alpha', 'v1.\n', { 'notes.txt': 'kept beside the skill\n' });
    expect(install(h.src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);
    expect(saveHost(h.paths, h.env).exit_code).toBe(0);
    for (const target of [path.join(skillDir, 'notes.txt'), 'host/workspace-1/alpha/notes.txt', path.join(skillDir, 'SKILL.md')]) {
      const res = mineJson(h.env, 'host', 'skip', target);
      expect(res.status).toBe(2);
      expect(res.error.code).toBe('GSKILLS_USAGE');
      expect(res.error.message).toContain('is a file');
    }
    expect(readJson(hostRootsFile(h.paths)).skips.skills).toEqual([]);
    const folder = mineJson(h.env, 'host', 'skip', skillDir);
    expect(folder.status, folder.out).toBe(0);
    expect(folder.json.targets).toEqual(['host/workspace-1/alpha']);
    expect(mineJson(h.env, 'host', 'unskip', 'host/workspace-1/alpha').status).toBe(0);
  });
});
describe('Stage 2 PR 12a-2.1: OpenClaw host hardening follow-ups', () => {
  test('N8/N1/N2/N9: launcher PATH includes node dir under env -i, preserves recorded env on install/rollback while refresh updates it, never journals user launcher, and handles symlinks/FIFOs', () => {
    // N8: OpenClaw shim invoking node from a separate directory still works under env -i
    const h8 = makeInstallableHost('f21-n8-node-path');
    writeSkill(path.join(h8.wsMain, 'skills', 'n8-sk'), 'n8-sk', 'v1.\n');
    const nodeOnly = path.join(h8.root, 'custom-node-dir');
    const staleNodeDir = path.join(h8.root, 'stale-node-dir');
    fs.mkdirSync(nodeOnly, { recursive: true });
    fs.mkdirSync(staleNodeDir, { recursive: true });
    const nodeMarker = path.join(h8.root, 'node-invoked.txt');
    fs.writeFileSync(
      path.join(nodeOnly, 'node'),
      '#!/bin/sh\necho good-node >> ' + JSON.stringify(nodeMarker) + '\nexit 0\n',
      { mode: 0o755 },
    );
    // Decoy older node placed in a later PATH dir (beside a decoy tool) to prove PATH order is preserved (P1-12)
    fs.writeFileSync(path.join(staleNodeDir, 'node'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
    const origOcPath = path.join(h8.env.PATH.split(':')[0], 'openclaw');
    const origOcBody = fs.readFileSync(origOcPath, 'utf8');
    fs.writeFileSync(
      origOcPath,
      origOcBody.replace('#!/bin/sh\n', '#!/bin/sh\nnode --version >/dev/null || exit 127\n'),
      { mode: 0o755 },
    );
    const envWithNode = { ...h8.env, PATH: nodeOnly + ':' + h8.env.PATH + ':' + staleNodeDir };
    expect(install(h8.src, ['--harness', 'openclaw', '--yes'], envWithNode).status).toBe(0);
    const launcherText = fs.readFileSync(hostLauncherPath(h8.paths), 'utf8');
    expect(launcherText).toContain(nodeOnly);
    // Relative PATH order: custom nodeOnly precedes /usr/bin in launcher PATH
    const pathLine8 = launcherText.split('\n').find((l) => l.startsWith('PATH=')) ?? '';
    expect(pathLine8.indexOf(nodeOnly)).toBeLessThan(pathLine8.indexOf('/usr/bin'));
    // Clear marker and touch configPath so the env -i cron run invokes openclaw and proves nodeOnly ran
    fs.rmSync(nodeMarker, { force: true });
    fs.appendFileSync(h8.configPath, '\n');
    writeSkill(path.join(h8.wsMain, 'skills', 'n8-sk'), 'n8-sk', 'v2 via env -i with node dir.\n');
    const sched8 = mineJson(envWithNode, 'host', 'schedule').json;
    const run8 = spawnSync('/usr/bin/env', ['-i', '/bin/sh', '-c', sched8.cron_command], { cwd: '/', encoding: 'utf8' });
    expect(run8.status, run8.stderr).toBe(0);
    expect(mineJson(envWithNode, 'log', 'host/workspace-1/n8-sk').json.versions.length).toBe(2);
    expect(fs.readFileSync(nodeMarker, 'utf8')).toContain('good-node');

    // N1: writeHostLauncher and updateHostLauncherAfterRollback preserve recorded profile env from a bare shell, while refresh rewrites it
    const h1 = makeInstallableHost('f21-n1-preserve-env', { profile: 'work' });
    writeSkill(path.join(h1.wsMain, 'skills', 'n1-sk'), 'n1-sk', 'v1.\n');
    expect(install(h1.src, ['--harness', 'openclaw', '--yes'], h1.env).status).toBe(0);
    expect(fs.readFileSync(hostLauncherPath(h1.paths), 'utf8')).toContain('OPENCLAW_PROFILE=work');
    const bareEnv = { ...h1.env };
    delete bareEnv.OPENCLAW_PROFILE;
    bareEnv.OPENCLAW_STATE_DIR = path.join(h1.root, 'unrelated-state');
    writeHostLauncher(h1.paths, bareEnv);
    expect(fs.readFileSync(hostLauncherPath(h1.paths), 'utf8')).toContain('OPENCLAW_PROFILE=work');
    updateHostLauncherAfterRollback(h1.paths, bareEnv, { launcherExistedBefore: true });
    expect(fs.readFileSync(hostLauncherPath(h1.paths), 'utf8')).toContain('OPENCLAW_PROFILE=work');
    const newWs1 = path.join(h1.root, 'refreshed-ws');
    const ref1 = mineJson({ ...h1.env, OPENCLAW_WORKSPACE_DIR: newWs1 }, 'host', 'refresh');
    expect(ref1.status, ref1.out).toBe(0);
    expect(fs.readFileSync(hostLauncherPath(h1.paths), 'utf8')).toContain('OPENCLAW_WORKSPACE_DIR=' + newWs1);

    // N2: pre-existing custom user launcher is never journal.touch()'d and survives install + rollback
    const h2 = makeInstallableHost('f21-n2-user-launcher-journal');
    const customLauncher = hostLauncherPath(h2.paths);
    fs.mkdirSync(path.dirname(customLauncher), { recursive: true, mode: 0o700 });
    const customBody = '#!/bin/sh\n# pre-existing user script\nexit 0\n';
    fs.writeFileSync(customLauncher, customBody, { mode: 0o700 });
    expect(install(h2.src, ['--harness', 'openclaw', '--yes'], h2.env).status).toBe(0);
    expect(fs.readFileSync(customLauncher, 'utf8')).toBe(customBody);
    const journal2 = readJson(h2.paths.journal);
    expect((journal2.touched ?? []).some((t) => (typeof t === 'string' ? t : t?.path) === customLauncher)).toBe(false);
    const editedBody = '#!/bin/sh\n# edited after install\nexit 0\n';
    fs.writeFileSync(customLauncher, editedBody, { mode: 0o700 });
    expect(gskills(['rollback'], h2.env).status).toBe(0);
    expect(fs.readFileSync(customLauncher, 'utf8')).toBe(editedBody);

    // N9 + P1-1: hostLauncherKind handles FIFOs (non-blocking), symlinked launcher, and symlinked bin/ as user-owned; install leaves symlinks alone
    const root9 = testDir('f21-n9-launcher-kind');
    const p9 = gskillsPaths({ HOME: root9, GSKILLS_HOME: path.join(root9, 'gskills-home') });
    const l9 = hostLauncherPath(p9);
    const bin9 = path.dirname(l9);
    fs.mkdirSync(bin9, { recursive: true, mode: 0o700 });
    const fifoRes = spawnSync('mkfifo', [l9], { encoding: 'utf8' });
    expect(fifoRes.status).toBe(0);
    expect(hostLauncherKind(p9)).toBe('unreadable');
    expect(hostLauncherIsUsers(p9)).toBe(true);
    fs.rmSync(l9, { force: true });
    const symTarget = path.join(root9, 'target-script');
    fs.writeFileSync(symTarget, '#!/bin/sh\nexit 0\n');
    fs.symlinkSync(symTarget, l9);
    expect(hostLauncherKind(p9)).toBe('symlink');
    expect(hostLauncherIsUsers(p9)).toBe(true);
    fs.rmSync(bin9, { recursive: true, force: true });
    const realBin = path.join(root9, 'real-bin');
    fs.mkdirSync(realBin, { recursive: true });
    fs.symlinkSync(realBin, bin9);
    expect(hostLauncherKind(p9)).toBe('symlink-dir');
    expect(hostLauncherIsUsers(p9)).toBe(false);
    expect(hostStatus(p9, { HOME: root9, GSKILLS_HOME: p9.gskills }).launcher).toEqual({
      path: l9,
      exists: false,
      kind: 'symlink-dir',
    });
    expect(() => writeHostLauncher(p9, { HOME: root9, GSKILLS_HOME: p9.gskills }, { bun: bun() })).toThrow(/symbolic link/);

    // End-to-end install leaves a symlinked launcher file alone without journaling, and refuses a symlinked bin/ directory before journaling
    const hSymL = makeInstallableHost('f21-sym-launcher-install');
    const lSym = hostLauncherPath(hSymL.paths);
    const extTarget = path.join(hSymL.root, 'user-launcher.sh');
    fs.writeFileSync(extTarget, '#!/bin/sh\n# symlinked user launcher\nexit 0\n', { mode: 0o755 });
    fs.mkdirSync(path.dirname(lSym), { recursive: true, mode: 0o700 });
    fs.symlinkSync(extTarget, lSym);
    const instSymL = install(hSymL.src, ['--harness', 'openclaw', '--yes'], hSymL.env);
    expect(instSymL.status, instSymL.out).toBe(0);
    expect(fs.lstatSync(lSym).isSymbolicLink()).toBe(true);
    expect(hostStatus(hSymL.paths, hSymL.env).launcher).toEqual({ path: lSym, exists: true, kind: 'symlink' });
    expect((readJson(hSymL.paths.journal).touched ?? []).some((t) => t?.path === lSym)).toBe(false);

    const hSymB = makeInstallableHost('f21-sym-bin-install');
    const bSym = path.dirname(hostLauncherPath(hSymB.paths));
    const extBin = path.join(hSymB.root, 'user-bin');
    fs.mkdirSync(extBin, { recursive: true });
    fs.mkdirSync(path.dirname(bSym), { recursive: true, mode: 0o700 });
    fs.symlinkSync(extBin, bSym);
    const instSymB = install(hSymB.src, ['--harness', 'openclaw', '--yes', '--json'], hSymB.env);
    expect(instSymB.status).not.toBe(0);
    expect(jsonError(instSymB).code).toBe('GSKILLS_MINE_ADMISSION');
    expect(fs.lstatSync(bSym).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(extBin, 'gskills-mine-save'))).toBe(false);
    expect((readJson(hSymB.paths.journal).touched ?? []).some((t) => t?.path === hostLauncherPath(hSymB.paths))).toBe(false);
  });

  test('N3/N6/N7/N11/#7/#8: _root file skip refusal, nested-root & path_prefixes skip propagation, host on symlink refusal, all-skipped exit 4, and protected 2-absent + parent update', () => {
    // N3: refuse file targets under _root (both literal workspace _root/notes.md and extra depth-0 _root/notes.md)
    const rootMix = testDir('f21-skip-mix');
    const depth0Extra = path.join(rootMix, 'depth0-extra');
    writeSkill(depth0Extra, 'depth0-sk', 'Depth-0 extra skill.\n', { 'notes.md': 'extra note\n' });
    const h3 = makeInstallableHost('f21-n3-root-file', { extraDirs: [depth0Extra] });
    writeSkill(path.join(h3.wsMain, 'skills', '_root'), 'lit-root', 'Literal _root skill.\n', { 'notes.md': 'ws note\n' });
    expect(install(h3.src, ['--harness', 'openclaw', '--yes'], h3.env).status).toBe(0);
    const extraLabel3 = mineJson(h3.env, 'host', 'roots').json.roots.find((r) => r.path === depth0Extra).label;
    for (const bad of ['host/workspace-1/_root/notes.md', 'host/' + extraLabel3 + '/_root/notes.md']) {
      const rBad = mineJson(h3.env, 'host', 'skip', bad);
      expect(rBad.status).toBe(2);
      expect(rBad.error.code).toBe('GSKILLS_USAGE');
      expect(rBad.error.message).toContain('is a file');
    }
    // P1-5: depth-0 extra root refuses synthetic _root/<subpath> when no literal _root dir exists
    fs.mkdirSync(path.join(depth0Extra, 'child-sub'), { recursive: true });
    const badSubRoot = mineJson(h3.env, 'host', 'skip', 'host/' + extraLabel3 + '/_root/child-sub');
    expect(badSubRoot.status).toBe(2);
    expect(badSubRoot.error.code).toBe('GSKILLS_USAGE');
    const okDepth0 = mineJson(h3.env, 'host', 'skip', 'host/' + extraLabel3 + '/_root');
    expect(okDepth0.status, okDepth0.out).toBe(0);

    // N6 + #7 + P1-4: skipping a subfolder skips nested roots via path_prefixes without touching independent skips
    const h6 = makeInstallableHost('f21-n6-nested-skip');
    const subDir = path.join(h6.wsMain, 'skills', 'sub');
    const nestedExtra = path.join(subDir, 'nested-extra');
    const laterExtra = path.join(subDir, 'later-extra');
    writeSkill(path.join(nestedExtra, 'inner-sk'), 'inner-sk', 'Nested extra skill.\n');
    writeSkill(path.join(laterExtra, 'later-sk'), 'later-sk', 'Later extra skill.\n');
    writeSkill(path.join(h6.wsMain, 'skills', 'outer-sk'), 'outer-sk', 'Outer skill.\n');
    h6.setExtraDirs([nestedExtra]);
    expect(install(h6.src, ['--harness', 'openclaw', '--yes', '--no-host-history'], h6.env).status).toBe(0);
    expect(mineRun(h6.env, 'host', 'refresh').status).toBe(0);
    expect(mineRun(h6.env, 'host', 'on').status).toBe(0);
    const nestedLabel = mineJson(h6.env, 'host', 'roots').json.roots.find((r) => r.path === nestedExtra).label;

    const skipRes = mineJson(h6.env, 'host', 'skip', 'host/workspace-1/sub');
    expect(skipRes.status, skipRes.out).toBe(0);
    expect(skipRes.json.nested_roots).toContain(nestedLabel);
    expect(readJson(hostRootsFile(h6.paths)).skips.path_prefixes).toContain(fs.realpathSync(subDir));
    expect(mineJson(h6.env, 'host', 'roots').json.roots.find((r) => r.label === nestedLabel).skipped).toBe(true);

    // Adding another extra root inside the skipped subfolder later stays skipped via path_prefixes (#7)
    h6.setExtraDirs([h6.paths.skills, nestedExtra, laterExtra]);
    expect(mineRun(h6.env, 'host', 'refresh').status).toBe(0);
    const rootsAfterAdd = mineJson(h6.env, 'host', 'roots').json.roots;
    expect(rootsAfterAdd.find((r) => r.path === laterExtra).skipped).toBe(true);
    expect(saveHost(h6.paths, h6.env).exit_code).toBe(0);
    const tree6 = git(h6.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF);
    expect(tree6).toContain('outer-sk/SKILL.md');
    expect(tree6).not.toContain('inner-sk');
    expect(tree6).not.toContain('later-sk');

    // Unskipping host/workspace-1/sub clears path_prefix so inherited nested roots resume
    const unskipRes = mineJson(h6.env, 'host', 'unskip', 'host/workspace-1/sub');
    expect(unskipRes.status, unskipRes.out).toBe(0);
    expect(saveHost(h6.paths, h6.env).exit_code).toBe(0);
    const tree6After = git(h6.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF);
    expect(tree6After).toContain('inner-sk/SKILL.md');
    expect(tree6After).toContain('later-sk/SKILL.md');

    // P1-4: an independently explicitly skipped nested root stays skipped when unskipping its parent (even if parent was never skipped)
    expect(mineRun(h6.env, 'host', 'skip', nestedLabel).status).toBe(0);
    expect(mineRun(h6.env, 'host', 'unskip', 'host/workspace-1/sub').status).toBe(0);
    expect(readJson(hostRootsFile(h6.paths)).skips.roots).toContain(nestedLabel);
    expect(mineJson(h6.env, 'host', 'roots').json.roots.find((r) => r.label === nestedLabel).skipped).toBe(true);
    expect(mineRun(h6.env, 'host', 'unskip', nestedLabel).status).toBe(0);

    // N11: when all recorded roots are operator-skipped, both preview and capture exit 4 (GSKILLS_MINE_HOST_NOTHING_SAVED) and last_success_at does not advance
    const tBeforeSkip = readHostSaveState(h6.paths).last_success_at;
    for (const r of mineJson(h6.env, 'host', 'roots').json.roots) {
      expect(mineRun(h6.env, 'host', 'skip', r.label).status).toBe(0);
    }
    const prevAllSkipped = mineJson(h6.env, 'host', 'preview');
    expect(prevAllSkipped.status).toBe(4);
    expect(prevAllSkipped.json.code).toBe('GSKILLS_MINE_HOST_NOTHING_SAVED');
    const saveAllSkipped = mineJson(h6.env, 'save');
    expect(saveAllSkipped.status).toBe(4);
    expect(saveAllSkipped.json.host.code).toBe('GSKILLS_MINE_HOST_NOTHING_SAVED');
    expect(readHostSaveState(h6.paths).last_success_at).toBe(tBeforeSkip);

    // N7: setHostCapture(..., true) refuses symlinked host.off or symlinked private/ without touching link targets
    const h7 = makeInstallableHost('f21-n7-host-on-symlink');
    expect(install(h7.src, ['--harness', 'openclaw', '--yes'], h7.env).status).toBe(0);
    const sentinel = path.join(h7.root, 'outside-sentinel.txt');
    fs.writeFileSync(sentinel, 'do not delete\n');
    fs.symlinkSync(sentinel, hostOffFile(h7.paths));
    const onSymFile = mineJson(h7.env, 'host', 'on');
    expect(onSymFile.status).not.toBe(0);
    expect(onSymFile.error.code).toBe('GSKILLS_MINE_ADMISSION');
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('do not delete\n');
    expect(fs.lstatSync(hostOffFile(h7.paths)).isSymbolicLink()).toBe(true);
    fs.rmSync(hostOffFile(h7.paths), { force: true });

    const priv7 = path.join(h7.paths.gskills, 'private');
    const backupPriv = path.join(h7.root, 'priv-backup');
    fs.renameSync(priv7, backupPriv);
    const extDir = path.join(h7.root, 'ext-priv');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, 'host.off'), 'external off\n');
    fs.symlinkSync(extDir, priv7);
    const onSymDir = mineJson(h7.env, 'host', 'on');
    expect(onSymDir.status).not.toBe(0);
    expect(onSymDir.error.code).toBe('GSKILLS_MINE_ADMISSION');
    expect(fs.existsSync(path.join(extDir, 'host.off'))).toBe(true);

    // #8: (a) skipped skill deleted from disk survives 3 saves; (b) updating parent preserves skipped child skill subtree
    const h8 = makeInstallableHost('f21-8-skip-preserve');
    const skipDelDir = path.join(h8.wsMain, 'skills', 'skip-del');
    const parDir = path.join(h8.wsMain, 'skills', 'par');
    const kidDir = path.join(parDir, 'kid');
    writeSkill(skipDelDir, 'skip-del', 'Kept even after disk removal.\n');
    writeSkill(kidDir, 'kid', 'Child v1.\n');
    expect(install(h8.src, ['--harness', 'openclaw', '--yes'], h8.env).status).toBe(0);
    expect(git(h8.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF)).toContain('host/workspace-1/par/kid/SKILL.md');
    expect(mineRun(h8.env, 'host', 'skip', 'host/workspace-1/skip-del').status).toBe(0);
    expect(mineRun(h8.env, 'host', 'skip', 'host/workspace-1/par/kid').status).toBe(0);
    fs.rmSync(skipDelDir, { recursive: true, force: true });
    writeSkill(parDir, 'par', 'Parent v2 updated.\n');
    for (let i = 0; i < 3; i++) {
      const r8 = saveHost(h8.paths, h8.env);
      expect(r8.exit_code).toBe(0);
      expect(r8.deleted).not.toContain('host/workspace-1/skip-del');
      expect(r8.deleted).not.toContain('host/workspace-1/par/kid');
    }
    const tree8 = git(h8.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF);
    expect(tree8).toContain('host/workspace-1/skip-del/SKILL.md');
    expect(tree8).toContain('host/workspace-1/par/SKILL.md');
    expect(tree8).toContain('host/workspace-1/par/kid/SKILL.md');
    expect(git(h8.paths.mine, 'show', HOST_REF + ':host/workspace-1/par/SKILL.md')).toContain('Parent v2 updated');
    expect(git(h8.paths.mine, 'show', HOST_REF + ':host/workspace-1/par/kid/SKILL.md')).toContain('Child v1');

    // P1-7: replacing the skipped child directory with a regular file never overwrites the saved child tree
    fs.rmSync(kidDir, { recursive: true, force: true });
    fs.writeFileSync(kidDir, 'regular file at skipped path\n');
    writeSkill(parDir, 'par', 'Parent v3 with file at skipped kid path.\n');
    expect(saveHost(h8.paths, h8.env).exit_code).toBe(0);
    expect(git(h8.paths.mine, 'show', HOST_REF + ':host/workspace-1/par/SKILL.md')).toContain('Parent v3');
    expect(git(h8.paths.mine, 'show', HOST_REF + ':host/workspace-1/par/kid/SKILL.md')).toContain('Child v1');

    // P1-6: promoting an UNSKIPPED child into a parent removes obsolete files deleted from that child instead of resurrecting them
    const promPar = path.join(h8.wsMain, 'skills', 'prom');
    const promKid = path.join(promPar, 'sub');
    writeSkill(promKid, 'prom-kid', 'Old child.\n', { 'obsolete.txt': 'gone after promote\n' });
    expect(saveHost(h8.paths, h8.env).exit_code).toBe(0);
    expect(git(h8.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF)).toContain('host/workspace-1/prom/sub/obsolete.txt');
    fs.rmSync(path.join(promKid, 'obsolete.txt'));
    writeSkill(promPar, 'prom', 'Promoted parent.\n');
    expect(saveHost(h8.paths, h8.env).exit_code).toBe(0);
    expect(saveHost(h8.paths, h8.env).exit_code).toBe(0);
    expect(git(h8.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF)).not.toContain('host/workspace-1/prom/sub/obsolete.txt');
  });

  test('#4/N4/#16/N10/#17: depth-0 relative extraDir, same-named parent ambiguity, offline relative quarantine + gateway-cwd re-verify, inventory-fail dedup quarantine, and previewHost quarantine parity', () => {
    // #4 + #16: unambiguous depth-0 relative extraDir is placed, quarantined alone when offline, and re-verified when gateway cwd changes
    expect(ROOTS_POLICY_GEN).toBe(5);
    const h = makeInstallableHost('f21-rel-depth0');
    writeSkill(path.join(h.wsMain, 'skills', 'ws-sk'), 'ws-sk', 'Workspace v1.\n');
    expect(install(h.src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);

    const cwdA = path.join(h.root, 'gw-cwd-a', 'solo-skill');
    const cwdB = path.join(h.root, 'gw-cwd-b', 'solo-skill');
    writeSkill(cwdA, 'solo-a', 'Solo from cwd A.\n');
    writeSkill(cwdB, 'solo-b', 'Solo from cwd B.\n');
    h.setExtraDirs([h.paths.skills, './solo-skill']);
    h.setGatewaySkills([{ name: 'solo-a', source: 'openclaw-extra', filePath: path.join(cwdA, 'SKILL.md') }]);
    const refA = mineJson(h.env, 'host', 'refresh');
    expect(refA.status, refA.out).toBe(0);
    const docA = readJson(hostRootsFile(h.paths));
    const relRootA = docA.roots.find((r) => r.path === cwdA);
    expect(relRootA?.from_relative_extra).toBe(true);
    expect(docA.placed_relative_extra_dirs.length).toBe(1);

    const rA = saveHost(h.paths, h.env);
    expect(rA.exit_code).toBe(0);
    expect(git(h.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF)).toContain('host/' + relRootA.label + '/_root/SKILL.md');

    // Offline gateway quarantines ONLY the relative extra root while workspace-1 still saves (#16)
    h.setFail(true);
    writeSkill(path.join(h.wsMain, 'skills', 'ws-sk'), 'ws-sk', 'Workspace v2 while offline.\n');
    writeSkill(cwdA, 'solo-a', 'Solo edited while offline must not capture.\n');
    const prevOff = mineJson(h.env, 'host', 'preview');
    expect(prevOff.status).toBe(1);
    expect(prevOff.json.quarantined_roots.map((q) => q.label)).toEqual([relRootA.label]);
    const rOff = saveHost(h.paths, h.env);
    expect(rOff.exit_code).toBe(1);
    expect(rOff.code).toBe('GSKILLS_MINE_HOST_PARTIAL');
    expect(rOff.quarantined_roots.map((q) => q.label)).toEqual([relRootA.label]);
    expect(rOff.saved.map((s) => s.name)).toEqual(['ws-sk']);
    expect(git(h.paths.mine, 'show', HOST_REF + ':host/' + relRootA.label + '/_root/SKILL.md')).toContain('Solo from cwd A');
    h.setFail(false);

    // Gateway restarts in cwd B: next save re-verifies and captures cwd B instead of stale cwd A (#16)
    h.setGatewaySkills([{ name: 'solo-b', source: 'openclaw-extra', filePath: path.join(cwdB, 'SKILL.md') }]);
    const rB = saveHost(h.paths, h.env);
    expect(rB.exit_code).toBe(0);
    const docB = readJson(hostRootsFile(h.paths));
    expect(docB.roots.some((r) => r.path === cwdB && r.from_relative_extra)).toBe(true);
    expect(docB.roots.some((r) => r.path === cwdA)).toBe(false);
    expect(rB.saved.some((s) => s.name === 'solo-b')).toBe(true);

    // P1-3: removing an unrelated extra root while gateway cwd moves still re-verifies placed relative extraDirs (capture + preview)
    const unrecExtra = path.join(h.root, 'unrelated-extra');
    writeSkill(path.join(unrecExtra, 'u-sk'), 'u-sk', 'Unrelated.\n');
    const cwdC = path.join(h.root, 'gw-cwd-c', 'solo-skill');
    writeSkill(cwdC, 'solo-c', 'Solo from cwd C.\n');
    h.setExtraDirs([h.paths.skills, unrecExtra, './solo-skill']);
    h.setGatewaySkills([
      { name: 'u-sk', source: 'openclaw-extra', filePath: path.join(unrecExtra, 'u-sk', 'SKILL.md') },
      { name: 'solo-b', source: 'openclaw-extra', filePath: path.join(cwdB, 'SKILL.md') },
    ]);
    expect(mineJson(h.env, 'host', 'refresh').status).toBe(0);
    fs.rmSync(unrecExtra, { recursive: true, force: true });
    h.setGatewaySkills([{ name: 'solo-c', source: 'openclaw-extra', filePath: path.join(cwdC, 'SKILL.md') }]);
    const prevStaleRel = previewHost(h.paths, h.env);
    expect(prevStaleRel.keep.some((k) => k.name === 'solo-c')).toBe(true);
    const rStaleRel = saveHost(h.paths, h.env);
    expect(rStaleRel.saved.some((s) => s.name === 'solo-c')).toBe(true);
    expect(readJson(hostRootsFile(h.paths)).roots.some((r) => r.path === cwdC)).toBe(true);
    expect(readJson(hostRootsFile(h.paths)).roots.some((r) => r.path === cwdB)).toBe(false);

    // N4 + P1-2: gateway-cwd-consistent relative extraDir placement across all 4 collision shapes
    const ambDir = path.join(h.root, 'gw-amb', 'tools', 'tools');
    writeSkill(ambDir, 'amb-tools', 'Ambiguous nested tools.\n');
    h.setExtraDirs([h.paths.skills, './tools']);
    h.setGatewaySkills([{ name: 'amb-tools', source: 'openclaw-extra', filePath: path.join(ambDir, 'SKILL.md') }]);
    const refAmb = mineJson(h.env, 'host', 'refresh');
    expect(refAmb.status, refAmb.out).toBe(0);
    expect(refAmb.json.unresolved_extra_dirs).toBe(1);
    const docAmb = readJson(hostRootsFile(h.paths));
    expect(docAmb.unresolved_extra_dirs[0].reason).toContain('several folders');
    expect(docAmb.roots.some((r) => r.path.endsWith(path.sep + 'tools'))).toBe(false);

    // Repro A: ["bar", "foo"] with gw/bar/foo and gw/bar/baz places ONLY bar, leaves foo unresolved
    const gwBar = path.join(h.root, 'gw-ra', 'bar');
    writeSkill(path.join(gwBar, 'foo'), 'ra-foo', 'Inside bar.\n');
    writeSkill(path.join(gwBar, 'baz'), 'ra-baz', 'Inside bar.\n');
    h.setExtraDirs([h.paths.skills, 'bar', 'foo']);
    h.setGatewaySkills([
      { name: 'ra-foo', source: 'openclaw-extra', filePath: path.join(gwBar, 'foo', 'SKILL.md') },
      { name: 'ra-baz', source: 'openclaw-extra', filePath: path.join(gwBar, 'baz', 'SKILL.md') },
    ]);
    const refRa = mineJson(h.env, 'host', 'refresh');
    expect(refRa.status, refRa.out).toBe(0);
    expect(refRa.json.unresolved_extra_dirs).toBe(1);
    const docRa = readJson(hostRootsFile(h.paths));
    expect(docRa.roots.some((r) => r.path === gwBar)).toBe(true);
    expect(docRa.roots.some((r) => r.path === path.join(gwBar, 'foo'))).toBe(false);

    // Repro B: ["./solo", "./archive"] with /.../archive/solo/SKILL.md leaves both unresolved (ambiguous cwd)
    const gwArchSolo = path.join(h.root, 'gw-rb', 'archive', 'solo');
    writeSkill(gwArchSolo, 'rb-solo', 'Ambiguous cwd.\n');
    h.setExtraDirs([h.paths.skills, './solo', './archive']);
    h.setGatewaySkills([{ name: 'rb-solo', source: 'openclaw-extra', filePath: path.join(gwArchSolo, 'SKILL.md') }]);
    const refRb = mineJson(h.env, 'host', 'refresh');
    expect(refRb.status, refRb.out).toBe(0);
    expect(refRb.json.unresolved_extra_dirs).toBe(2);
    expect(readJson(hostRootsFile(h.paths)).roots.some((r) => r.path.includes('gw-rb'))).toBe(false);

    // Repro C: ["team", "tools"] with gw/team/x and gw/tools/team places BOTH containers cleanly
    const gwRcTeam = path.join(h.root, 'gw-rc', 'team');
    const gwRcTools = path.join(h.root, 'gw-rc', 'tools');
    writeSkill(path.join(gwRcTeam, 'x'), 'rc-x', 'Team skill.\n');
    writeSkill(path.join(gwRcTools, 'team'), 'rc-team', 'Tools skill named team.\n');
    h.setExtraDirs([h.paths.skills, 'team', 'tools']);
    h.setGatewaySkills([
      { name: 'rc-x', source: 'openclaw-extra', filePath: path.join(gwRcTeam, 'x', 'SKILL.md') },
      { name: 'rc-team', source: 'openclaw-extra', filePath: path.join(gwRcTools, 'team', 'SKILL.md') },
    ]);
    const refRc = mineJson(h.env, 'host', 'refresh');
    expect(refRc.status, refRc.out).toBe(0);
    expect(refRc.json.unresolved_extra_dirs).toBe(0);
    const docRc = readJson(hostRootsFile(h.paths));
    expect(docRc.roots.some((r) => r.path === gwRcTeam)).toBe(true);
    expect(docRc.roots.some((r) => r.path === gwRcTools)).toBe(true);

    // N10: inventory failure quarantines a deduplicated root when extraDir shares the same real path as workspace skills
    const h10 = makeInstallableHost('f21-n10-inv-dedup');
    h10.setExtraDirs([path.join(h10.wsMain, 'skills')]);
    fs.writeFileSync(path.join(h10.root, 'skills-shim.mjs'), "console.error('inventory broken'); process.exit(1);\n");
    const ref10 = refreshHostRoots(h10.paths, h10.env);
    expect(ref10.ok).toBe(true);
    expect(ref10.doc.inventory_failed).toBe(true);
    const dedupRoot = ref10.doc.roots.find((r) => r.path === path.join(h10.wsMain, 'skills'));
    expect(dedupRoot?.quarantined).toBe(true);
    expect(dedupRoot?.quarantine_reason).toContain('inventory failed');

    // #17: previewHost shares applyPreserveQuarantine with refreshHostRoots (read-only parity on replace + config edit)
    const h17 = makeInstallableHost('f21-17-preview-parity');
    const extra17 = path.join(h17.root, 'extra-17');
    writeSkill(path.join(extra17, 'e-sk'), 'e-sk', 'Extra v1.\n');
    writeSkill(path.join(h17.wsMain, 'skills', 'w-sk'), 'w-sk', 'Ws v1.\n');
    h17.setExtraDirs([extra17]);
    expect(install(h17.src, ['--harness', 'openclaw', '--yes'], h17.env).status).toBe(0);
    const lbl17 = readJson(hostRootsFile(h17.paths)).roots.find((r) => r.path === extra17).label;
    // Replace extra17 with a new directory (different inode) AND edit config so refresh branch runs
    const moved17 = path.join(h17.root, 'extra-17-old');
    fs.renameSync(extra17, moved17);
    writeSkill(path.join(extra17, 'e-sk'), 'e-sk', 'Replaced inode v2.\n');
    const secondExtra = path.join(h17.root, 'extra-17b');
    fs.mkdirSync(secondExtra, { recursive: true });
    h17.setExtraDirs([h17.paths.skills, extra17, secondExtra]);
    const beforePreviewBytes = fs.readFileSync(hostRootsFile(h17.paths), 'utf8');
    const prev17 = previewHost(h17.paths, h17.env);
    expect(prev17.quarantined_roots.some((q) => q.label === lbl17)).toBe(true);
    expect(fs.readFileSync(hostRootsFile(h17.paths), 'utf8')).toBe(beforePreviewBytes);
    const ref17 = refreshHostRoots(h17.paths, h17.env, { preserveQuarantine: true });
    expect(ref17.ok).toBe(true);
    expect(ref17.doc.roots.find((r) => r.label === lbl17)?.quarantined).toBe(true);
    // Restoring original directory (same inode) clears quarantine in previewHost as well
    fs.rmSync(extra17, { recursive: true, force: true });
    fs.renameSync(moved17, extra17);
    const prev17Restored = previewHost(h17.paths, h17.env);
    expect(prev17Restored.quarantined_roots.some((q) => q.label === lbl17)).toBe(false);
  });

  test('#10/#11/#12/#13/#14: hostDiff missing/symlink SKILL.md, hostile GIT_* env stripping, depDirs/JUNK handling, corrupt ref errors, and fail-closed mine-track', () => {
    const h = makeInstallableHost('f21-diff-and-track');
    const skDir = path.join(h.wsMain, 'skills', 'diff-sk');
    writeSkill(skDir, 'diff-sk', 'Saved version 1.\n', { 'extra.txt': 'side file\n' });
    expect(install(h.src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);

    // #11: hostile ambient GIT_* variables do not break host diff
    writeSkill(skDir, 'diff-sk', 'Live version 2.\n', { 'extra.txt': 'side file\n' });
    const hostileEnv = {
      ...h.env,
      GIT_DIR: '/nonexistent/git-dir',
      GIT_WORK_TREE: '/nonexistent/work-tree',
      GIT_INDEX_FILE: '/nonexistent/index',
      GIT_EXTERNAL_DIFF: '/bin/false',
      GIT_CONFIG_PARAMETERS: "'diff.external=/bin/false'",
    };
    const diffHostile = mineJson(hostileEnv, 'diff', 'host/workspace-1/diff-sk');
    expect(diffHostile.status, diffHostile.out).toBe(0);
    expect(diffHostile.json.patch).toContain('Live version 2');

    // #13: (a) depDirs privacy finding blocks diff; (b) target inside DEPENDENCY_DIRS/JUNK is treated as absent
    const privSeg = 'alex' + 'smith';
    const depSub = path.join(skDir, 'Users', privSeg, 'node_modules');
    fs.mkdirSync(depSub, { recursive: true });
    fs.writeFileSync(path.join(depSub, 'pkg.js'), 'module.exports = 1;\n');
    const diffDepFlag = mineJson(h.env, 'diff', 'host/workspace-1/diff-sk');
    expect(diffDepFlag.status).not.toBe(0);
    expect(diffDepFlag.error.code).toBe('GSKILLS_MINE_FLAGGED');
    fs.rmSync(path.join(skDir, 'Users'), { recursive: true, force: true });

    writeSkill(path.join(h.wsMain, 'skills', 'node_modules', 'dep-sk'), 'dep-sk', 'Inside node_modules.\n');
    const diffJunk = mineJson(h.env, 'diff', 'host/workspace-1/node_modules/dep-sk');
    expect(diffJunk.status).not.toBe(0);
    expect(diffJunk.error.code).toBe('GSKILLS_USAGE');

    // #10: deleted SKILL.md (with sibling file still on disk) diffs as absent; symlinked SKILL.md throws GSKILLS_MINE_HOST_LINKED
    fs.rmSync(path.join(skDir, 'SKILL.md'));
    const diffNoMd = mineJson(h.env, 'diff', 'host/workspace-1/diff-sk');
    expect(diffNoMd.status, diffNoMd.out).toBe(0);
    expect(diffNoMd.json.patch).toContain('-Saved version 1.');
    expect(diffNoMd.json.patch).not.toContain('+side file');

    const linkTarget = path.join(h.root, 'linked-skill.md');
    fs.writeFileSync(linkTarget, '---\nname: diff-sk\ndescription: test\n---\nLinked.\n');
    fs.symlinkSync(linkTarget, path.join(skDir, 'SKILL.md'));
    const diffLinkMd = mineJson(h.env, 'diff', 'host/workspace-1/diff-sk');
    expect(diffLinkMd.status).not.toBe(0);
    expect(diffLinkMd.error.code).toBe('GSKILLS_MINE_HOST_LINKED');
    fs.rmSync(path.join(skDir, 'SKILL.md'));
    writeSkill(skDir, 'diff-sk', 'Restored v3.\n');

    // #14: corrupt loose HOST_REF fails closed with GSKILLS_MINE_COMMIT_FAILED instead of treating saved history as absent
    const hostRefPath = path.join(h.paths.mine, '.git', 'refs', 'gskills', 'host');
    const savedSha = fs.readFileSync(hostRefPath, 'utf8');
    fs.writeFileSync(hostRefPath, 'not-a-valid-sha\n');
    const diffCorruptRef = mineJson(h.env, 'diff', 'host/workspace-1/diff-sk');
    expect(diffCorruptRef.status).not.toBe(0);
    expect(diffCorruptRef.error.code).toBe('GSKILLS_MINE_COMMIT_FAILED');
    fs.writeFileSync(hostRefPath, savedSha);

    // P1-13: diffing an explicitly skipped skill with subdirectories shows full tree (does not report assets/ as deleted)
    const assetSk = path.join(h.wsMain, 'skills', 'asset-sk');
    writeSkill(assetSk, 'asset-sk', 'Skill with assets.\n', { 'assets/guide.txt': 'kept asset\n' });
    expect(saveHost(h.paths, h.env).exit_code).toBe(0);
    expect(mineRun(h.env, 'host', 'skip', 'host/workspace-1/asset-sk').status).toBe(0);
    const diffSkipped = mineJson(h.env, 'diff', 'host/workspace-1/asset-sk');
    expect(diffSkipped.status, diffSkipped.out).toBe(0);
    expect(diffSkipped.json.files).toEqual([]);
    expect(diffSkipped.json.patch).toBe('');

    // #12 + P1-8 + P1-9: corrupt, partial-schema, or symlinked host-roots.json fails closed everywhere and throws on enumerateHarnessEntries
    const tRoot = testDir('f21-12-track-failclosed');
    const tEnv = makeEnv(tRoot);
    const tPaths = gskillsPaths(tEnv);
    const candidate = path.join(tPaths.home, '.agents', 'skills', 'laptop-sk');
    writeSkill(candidate, 'laptop-sk', 'Laptop skill.\n');
    fs.mkdirSync(path.join(tPaths.gskills, 'private'), { recursive: true, mode: 0o700 });

    for (const badDoc of ['{broken json', JSON.stringify({ roots: [] }), JSON.stringify({ schema: 1, roots: [] }), JSON.stringify({ schema: 1, roots: [{}] })]) {
      fs.writeFileSync(hostRootsFile(tPaths), badDoc);
      expect(overlapsHostRoot(tPaths, candidate)).toBe(true);
      expect(classifyOverlappingPaths(tPaths, [candidate]).hostOwned).toEqual([candidate]);
      expect(verifyWriteBackTarget(tPaths, 'agents', candidate).ok).toBe(false);
      let enumErr = null;
      try { enumerateHarnessEntries(tPaths); } catch (e) { enumErr = e; }
      expect(enumErr?.code).toBe('GSKILLS_MINE_HOST_ROOTS_UNREADABLE');
    }

    fs.rmSync(hostRootsFile(tPaths), { force: true });
    const fakeRoots = path.join(tRoot, 'ext-roots.json');
    fs.writeFileSync(fakeRoots, JSON.stringify({ schema: 1, setup: { state_dir: tRoot }, roots: [] }));
    fs.symlinkSync(fakeRoots, hostRootsFile(tPaths));
    expect(overlapsHostRoot(tPaths, candidate)).toBe(true);
    expect(verifyWriteBackTarget(tPaths, 'agents', candidate).ok).toBe(false);
  });

  test('#9/N5/#15: OpenClaw mine save isolates Stage 0 journal/throw failures so host capture still runs, and OpenClaw uninstall detaches Stage 0 records and emits --json mine_save', () => {
    // #9a: failed install-journal.json skips Stage 0 save (GSKILLS_PARTIAL_INSTALL) while host capture still runs and last_success_at does not advance
    const h = makeInstallableHost('f21-9-stage0-isolation');
    writeSkill(path.join(h.wsMain, 'skills', 'host-sk'), 'host-sk', 'Host v1.\n');
    expect(install(h.src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);
    const beforeTs = readHostSaveState(h.paths).last_success_at;
    const origJournal = fs.readFileSync(h.paths.journal, 'utf8');
    fs.writeFileSync(h.paths.journal, JSON.stringify({ id: 'partial-test', status: 'failed', failed_step: 'openclaw-register' }));
    writeSkill(path.join(h.wsMain, 'skills', 'host-sk'), 'host-sk', 'Host v2 captured despite failed journal.\n');
    const rJournal = mineJson(h.env, 'save');
    expect(rJournal.status).not.toBe(0);
    expect(rJournal.error?.code).toBe('GSKILLS_PARTIAL_INSTALL');
    const saveLine = parseLastJsonLine(rJournal.stdout, 'stage0_error');
    expect(saveLine?.stage0_error?.code).toBe('GSKILLS_PARTIAL_INSTALL');
    expect(saveLine?.host?.saved?.some((s) => s.name === 'host-sk')).toBe(true);
    expect(git(h.paths.mine, 'show', HOST_REF + ':host/workspace-1/host-sk/SKILL.md')).toContain('Host v2 captured despite failed journal');
    expect(readHostSaveState(h.paths).last_success_at).toBe(beforeTs);
    // P1-11: named OpenClaw mine save <skill> also refuses a failed install journal
    const rNamedJournal = mineJson(h.env, 'save', 'fixture-recall-first');
    expect(rNamedJournal.status).not.toBe(0);
    expect(rNamedJournal.error?.code).toBe('GSKILLS_PARTIAL_INSTALL');
    fs.writeFileSync(h.paths.journal, origJournal);

    // P1-10: Stage 0 discovery failure (corrupt private/sources.json before first Stage 0 branch) still runs saveHost
    const hDisc = makeInstallableHost('f21-10-stage0-disc-throw');
    writeSkill(path.join(hDisc.wsMain, 'skills', 'disc-sk'), 'disc-sk', 'v1.\n');
    expect(install(hDisc.src, ['--harness', 'openclaw', '--yes'], hDisc.env).status).toBe(0);
    fs.writeFileSync(path.join(hDisc.paths.gskills, 'private', 'sources.json'), '{broken');
    writeSkill(path.join(hDisc.wsMain, 'skills', 'disc-sk'), 'disc-sk', 'v2 saved despite Stage 0 discovery error.\n');
    const rDisc = mineJson(hDisc.env, 'save');
    expect(rDisc.status).not.toBe(0);
    const discLine = parseLastJsonLine(rDisc.stdout, 'stage0_error');
    expect(discLine?.host?.saved?.some((s) => s.name === 'disc-sk')).toBe(true);
    expect(git(hDisc.paths.mine, 'show', HOST_REF + ':host/workspace-1/disc-sk/SKILL.md')).toContain('v2 saved despite Stage 0 discovery error');

    // #9b: Stage 0 save() throw (detached HEAD in mine/) still runs host capture instead of aborting it
    fs.appendFileSync(path.join(h.paths.skills, 'fixture-recall-first', 'SKILL.md'), '\nUser edit in installed skill.\n');
    expect(mineRun(h.env, 'save').status).toBe(0);
    git(h.paths.mine, 'checkout', '--detach', 'HEAD');
    writeSkill(path.join(h.wsMain, 'skills', 'host-sk'), 'host-sk', 'Host v3 captured despite Stage 0 throw.\n');
    const rThrow = mineJson(h.env, 'save');
    expect(rThrow.status).not.toBe(0);
    expect(rThrow.error?.code).toBe('GSKILLS_MINE_DETACHED');
    const saveLineThrow = parseLastJsonLine(rThrow.stdout, 'stage0_error');
    expect(saveLineThrow?.stage0_error?.code).toBe('GSKILLS_MINE_DETACHED');
    expect(saveLineThrow?.host?.saved?.some((s) => s.name === 'host-sk')).toBe(true);
    expect(git(h.paths.mine, 'show', HOST_REF + ':host/workspace-1/host-sk/SKILL.md')).toContain('Host v3 captured despite Stage 0 throw');
    git(h.paths.mine, 'switch', 'main');

    // N5 + #15: OpenClaw gskills uninstall --yes --json emits mine_save JSON and detaches Stage 0 records
    const un = gskills(['uninstall', '--yes', '--json'], h.env);
    expect(un.status, un.out).toBe(0);
    const mineSaveJson = parseLastJsonLine(un.stdout, 'mine_save');
    expect(mineSaveJson?.mine_save?.ran).toBe(true);
    const recsAfter = JSON.parse(git(h.paths.mine, 'show', 'refs/gskills/records:records.json'));
    expect(recsAfter.skills['fixture-recall-first']?.uninstalled).toBe(true);
    expect(recsAfter.skills['fixture-recall-first']?.copies).toBeUndefined();
  });

  test('Pass 2 review hardening: Pareto relative extraDirs, child cache eviction, file/tree skip collision, replace_policy checkpoint, structural roots validation, skipped-child diff, trailing-slash PATH, literal _root & legacy skips, and journal/ref fail-closed', () => {
    // 1a) Disjoint gateway skills with unequal counts (2 vs 1) stay ambiguous under Pareto-maximal CWD selection
    const p2Root = testDir('f21-p2-rel-pareto');
    const appDir = path.join(p2Root, 'app', 'skills');
    const plugDir = path.join(p2Root, 'devplug', 'dist', 'skills');
    writeSkill(path.join(appDir, 'one'), 'one', 'One.\n');
    writeSkill(path.join(appDir, 'two'), 'two', 'Two.\n');
    writeSkill(path.join(plugDir, 'helper'), 'helper', 'Helper.\n');
    const hPar = makeInstallableHost('f21-p2-pareto', { extraDirs: ['skills'] });
    hPar.setGatewaySkills([
      { name: 'one', source: 'openclaw-extra', filePath: path.join(appDir, 'one', 'SKILL.md') },
      { name: 'two', source: 'openclaw-extra', filePath: path.join(appDir, 'two', 'SKILL.md') },
      { name: 'helper', source: 'openclaw-extra', filePath: path.join(plugDir, 'helper', 'SKILL.md') },
    ]);
    const rPar = saveHost(hPar.paths, hPar.env);
    expect(rPar.exit_code).toBe(1);
    const rootsPar = readHostRoots(hPar.paths).doc;
    expect(rootsPar.roots.some((r) => r.path === appDir || r.path === plugDir)).toBe(false);
    expect((rootsPar.unresolved_extra_dirs ?? []).length).toBe(1);

    // 1b) Excluded plugin skills (openclaw.plugin.json on parent) are filtered out of gatewaySkills so the real relative extraDir resolves
    const realPlug = path.join(p2Root, 'real-plugin');
    fs.mkdirSync(path.join(realPlug, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(realPlug, 'openclaw.plugin.json'), '{}');
    writeSkill(path.join(realPlug, 'skills', 'pl-sk'), 'pl-sk', 'Plugin.\n');
    hPar.setGatewaySkills([
      { name: 'one', source: 'openclaw-extra', filePath: path.join(appDir, 'one', 'SKILL.md') },
      { name: 'pl-sk', source: 'openclaw-extra', filePath: path.join(realPlug, 'skills', 'pl-sk', 'SKILL.md') },
    ]);
    expect(saveHost(hPar.paths, hPar.env).exit_code).toBe(0);
    expect(readHostRoots(hPar.paths).doc.roots.some((r) => r.path === appDir)).toBe(true);

    // 1c) A relative extraDir nested under an already-listed absolute extraDir is NOT dropped by overly broad withinPath filtering
    const absParent = path.join(p2Root, 'abs-parent');
    const nestedRel = path.join(absParent, 'sub', 'skills');
    writeSkill(path.join(absParent, 'top-sk'), 'top-sk', 'Top.\n');
    writeSkill(path.join(nestedRel, 'sub-sk'), 'sub-sk', 'Sub.\n');
    const hNestAbs = makeInstallableHost('f21-p2-nested-rel', { extraDirs: [absParent, 'sub/skills'] });
    hNestAbs.setGatewaySkills([
      { name: 'top-sk', source: 'openclaw-extra', filePath: path.join(absParent, 'top-sk', 'SKILL.md') },
      { name: 'sub-sk', source: 'openclaw-extra', filePath: path.join(nestedRel, 'sub-sk', 'SKILL.md') },
    ]);
    expect(saveHost(hNestAbs.paths, hNestAbs.env).exit_code).toBe(0);
    expect(readHostRoots(hNestAbs.paths).doc.roots.some((r) => r.path === nestedRel)).toBe(true);

    // 3) Parent replacement evicts unprotected child cache so reverting layout before miss #2 re-captures child
    const hEvict = makeInstallableHost('f21-p2-cache-evict');
    const pDir = path.join(hEvict.wsMain, 'skills', 'family');
    const cDir = path.join(pDir, 'child');
    const parkedDir = path.join(hEvict.root, 'parked-child');
    writeSkill(cDir, 'child', 'Original child body.\n');
    expect(saveHost(hEvict.paths, hEvict.env).exit_code).toBe(0);
    expect(git(hEvict.paths.mine, 'show', HOST_REF + ':host/workspace-1/family/child/SKILL.md')).toContain('Original child body');
    // Move child aside (preserving its inode/mtime) and turn family into a parent skill (miss #1 for child)
    fs.renameSync(cDir, parkedDir);
    writeSkill(pDir, 'family', 'Parent temporarily replaces family.\n');
    expect(saveHost(hEvict.paths, hEvict.env).exit_code).toBe(0);
    // Revert layout before miss #2 (child returns with exact same stat metadata)
    fs.rmSync(path.join(pDir, 'SKILL.md'), { force: true });
    fs.renameSync(parkedDir, cDir);
    const rReverted = saveHost(hEvict.paths, hEvict.env);
    expect(rReverted.exit_code).toBe(0);
    expect(rReverted.saved.some((s) => s.key === 'host/workspace-1/family/child')).toBe(true);
    expect(git(hEvict.paths.mine, 'show', HOST_REF + ':host/workspace-1/family/child/SKILL.md')).toContain('Original child body');

    // 4 + 8) Skipped child preserved across parent file/tree collision AND omitted from parent's live hostDiff
    const hCol = makeInstallableHost('f21-p2-skip-collision');
    const colParent = path.join(hCol.wsMain, 'skills', 'col-parent');
    const colChild = path.join(colParent, 'a', 'b');
    writeSkill(colChild, 'b-child', 'Protected deep child.\n');
    expect(install(hCol.src, ['--harness', 'openclaw', '--yes'], hCol.env).status).toBe(0);
    expect(mineRun(hCol.env, 'host', 'skip', 'host/workspace-1/col-parent/a/b').status).toBe(0);
    writeSkill(colParent, 'col-parent', 'Parent v1.\n');
    expect(saveHost(hCol.paths, hCol.env).exit_code).toBe(0);
    // 8) Unchanged parent with preserved skipped child must report clean diff (no spurious deletions)
    const diffClean = mineJson(hCol.env, 'diff', 'host/workspace-1/col-parent');
    expect(diffClean.status, diffClean.out).toBe(0);
    expect(diffClean.json.files).toEqual([]);
    expect(diffClean.json.patch).toBe('');
    // 4) Replace parent/a directory with a regular file parent/a and edit parent/SKILL.md: capture succeeds and keeps a/b in git
    fs.rmSync(path.join(colParent, 'a'), { recursive: true, force: true });
    fs.writeFileSync(path.join(colParent, 'a'), 'regular file replacing directory a\n');
    writeSkill(colParent, 'col-parent', 'Parent v2 after file collision.\n');
    expect(saveHost(hCol.paths, hCol.env).exit_code).toBe(0);
    expect(git(hCol.paths.mine, 'show', HOST_REF + ':host/workspace-1/col-parent/SKILL.md')).toContain('Parent v2 after file collision');
    expect(git(hCol.paths.mine, 'show', HOST_REF + ':host/workspace-1/col-parent/a/b/SKILL.md')).toContain('Protected deep child');

    // 4b) Direct writeBatch defense-in-depth drops incoming files colliding with protectedReplaceKeys
    const gCol = {
      repo: hCol.paths.mine,
      git: (args, opts = {}) => spawnSync('git', args, {
        cwd: hCol.paths.mine,
        env: { ...process.env, ...(opts.extraEnv ?? {}) },
        input: opts.input,
        encoding: opts.encoding === null ? undefined : 'utf8',
      }),
      rev: (ref) => {
        const r = spawnSync('git', ['rev-parse', '-q', '--verify', ref], { cwd: hCol.paths.mine, encoding: 'utf8' });
        return r.status === 0 ? r.stdout.trim() || null : null;
      },
    };
    const bHost = gCol.rev(HOST_REF);
    const bRecs = gCol.rev(HOST_RECORDS);
    const curRecsJson = git(hCol.paths.mine, 'show', HOST_RECORDS + ':records.json');
    const k = 'host/workspace-1/col-parent';
    const wbRes = writeBatch(gCol, {
      targetRef: HOST_REF,
      recordsRef: HOST_RECORDS,
      baseTargetCommit: bHost,
      baseRecordsCommit: bRecs,
      entries: [{
        key: k,
        files: [
          { path: 'SKILL.md', mode: '100644', data: Buffer.from('---\nname: col-parent\ndescription: Direct batch.\n---\nDirect batch body.\n') },
          { path: 'a', mode: '100644', data: Buffer.from('conflicting blob at a\n') },
          { path: 'a/b/SKILL.md', mode: '100644', data: Buffer.from('should not overwrite protected child\n') },
        ],
      }],
      deletions: [],
      survivingKeys: new Set(['host/workspace-1/col-parent', 'host/workspace-1/col-parent/a/b']),
      protectedReplaceKeys: new Set(['host/workspace-1/col-parent/a/b']),
      recordsJson: curRecsJson,
      binding: { base_target: bHost, base_records: bRecs, roots_digest: 'd1', content_digest: 'd2', policy_gen: 1, scanner_gen: 1, replace_policy: 2 },
      privateDir: path.join(hCol.paths.gskills, 'private'),
      skipGc: true,
    });
    expect(wbRes.commit).toBeTruthy();
    expect(git(hCol.paths.mine, 'show', HOST_REF + ':host/workspace-1/col-parent/SKILL.md')).toContain('Direct batch body');
    expect(git(hCol.paths.mine, 'show', HOST_REF + ':host/workspace-1/col-parent/a/b/SKILL.md')).toContain('Protected deep child');

    // 5) Pre-existing ready checkpoint missing replace_policy: 2 is not resumed (restarts cleanly under new policy)
    const cpFile = checkpointPath(path.join(hCol.paths.gskills, 'private'));
    const curHostSha = git(hCol.paths.mine, 'rev-parse', HOST_REF).trim();
    const curRecsSha = git(hCol.paths.mine, 'rev-parse', HOST_RECORDS).trim();
    git(hCol.paths.mine, 'update-ref', 'refs/gskills/host-staging/old-policy', curHostSha);
    git(hCol.paths.mine, 'update-ref', 'refs/gskills/host-staging/old-policy-rec', curRecsSha);
    const oldMarks = path.join(hCol.paths.gskills, 'private', 'host-capture-old.marks');
    fs.writeFileSync(oldMarks, '');
    fs.writeFileSync(cpFile, JSON.stringify({
      phase: 'ready',
      scratch_ref: 'refs/gskills/host-staging/old-policy',
      scratch_records_ref: 'refs/gskills/host-staging/old-policy-rec',
      marks_file: oldMarks,
      final_commit: curHostSha,
      records_commit: curRecsSha,
      binding: {
        base_target: curHostSha,
        base_records: curRecsSha,
        roots_digest: 'x',
        content_digest: 'y',
        policy_gen: 1,
        scanner_gen: 1,
      },
    }));
    writeSkill(colParent, 'col-parent', 'Parent v3 after legacy checkpoint.\n');
    const rLegacyCp = saveHost(hCol.paths, hCol.env);
    expect(rLegacyCp.exit_code).toBe(0);
    expect(rLegacyCp.batch.resumed).toBe(false);
    expect(rLegacyCp.batch.restarted).toBe(true);
    expect(git(hCol.paths.mine, 'show', HOST_REF + ':host/workspace-1/col-parent/SKILL.md')).toContain('Parent v3 after legacy checkpoint');

    // 6 + 7) Malformed host-roots.json shapes (array setup, empty setup, relative path/real, null root) fail closed in both mine-host and mine-track
    const hBad = testDir('f21-p2-bad-roots');
    const badPaths = gskillsPaths(makeEnv(hBad));
    const candBad = path.join(badPaths.home, '.agents', 'skills', 's1');
    writeSkill(candBad, 's1', 'Skill.\n');
    fs.mkdirSync(path.join(badPaths.gskills, 'private'), { recursive: true, mode: 0o700 });
    const badShapes = [
      { schema: 1, setup: [], roots: [] },
      { schema: 1, setup: {}, roots: [] },
      { schema: 1, setup: { state_dir: 'rel/state' }, roots: [] },
      { schema: 1, setup: { state_dir: hBad }, roots: [null] },
      { schema: 1, setup: { state_dir: hBad }, roots: [{ path: 'relative/root' }] },
      { schema: 1, setup: { state_dir: hBad }, roots: [{ path: path.join(hBad, 'r'), real: 'relative/real' }] },
    ];
    for (const shape of badShapes) {
      fs.writeFileSync(hostRootsFile(badPaths), JSON.stringify(shape));
      expect(overlapsHostRoot(badPaths, candBad)).toBe(true);
      let err = null;
      try { enumerateHarnessEntries(badPaths); } catch (e) { err = e; }
      expect(err?.code).toBe('GSKILLS_MINE_HOST_ROOTS_UNREADABLE');
      if (shape.setup && !Array.isArray(shape.setup) && shape.roots.length === 0) continue;
      expect(readHostRoots(badPaths).status).toBe('corrupt');
      expect(hostGuardFolders(readHostRoots(badPaths).doc)).toEqual([]);
    }

    // 9) buildExplicitLauncherPath preserves earlier trailing-slash PATH directory ahead of later canonical duplicate
    const p9Trail = testDir('f21-p2-trail-path');
    const firstBin = path.join(p9Trail, 'first-bin');
    const secondBin = path.join(p9Trail, 'second-bin');
    fs.mkdirSync(firstBin, { recursive: true });
    fs.mkdirSync(secondBin, { recursive: true });
    for (const [dir, name] of [[firstBin, 'openclaw'], [secondBin, 'gbrain']]) {
      const f = path.join(dir, name);
      fs.writeFileSync(f, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    const envTrail = {
      ...makeEnv(p9Trail),
      PATH: firstBin + '/:' + secondBin + ':' + firstBin + ':' + process.env.PATH,
    };
    const pathsTrail = gskillsPaths(envTrail);
    writeHostLauncher(pathsTrail, envTrail, { bun: bun() });
    const trailText = fs.readFileSync(hostLauncherPath(pathsTrail), 'utf8');
    const trailPathMatch = /^PATH=(?:'([^']+)'|(\S+))$/m.exec(trailText);
    expect(trailPathMatch).toBeTruthy();
    const trailParts = (trailPathMatch[1] ?? trailPathMatch[2]).split(path.delimiter);
    expect(trailParts.indexOf(firstBin)).toBeGreaterThanOrEqual(0);
    expect(trailParts.indexOf(secondBin)).toBeGreaterThanOrEqual(0);
    expect(trailParts.indexOf(firstBin)).toBeLessThan(trailParts.indexOf(secondBin));

    // 10a) Literal workspace skill named _root records path_prefixes & nestedRoots when skipped
    const hLit = makeInstallableHost('f21-p2-lit-root-skip');
    const wsLitRoot = path.join(hLit.wsMain, 'skills', '_root');
    writeSkill(wsLitRoot, 'lit-root-sk', 'Literal _root workspace skill.\n');
    hLit.setExtraDirs([wsLitRoot]);
    expect(install(hLit.src, ['--harness', 'openclaw', '--yes'], hLit.env).status).toBe(0);
    const skipLit = mineJson(hLit.env, 'host', 'skip', 'host/workspace-1/_root');
    expect(skipLit.status, skipLit.out).toBe(0);
    const litRootsAfter = readHostRoots(hLit.paths).doc;
    expect(litRootsAfter.skips.path_prefixes.some((p) => p === fs.realpathSync(wsLitRoot))).toBe(true);
    const extraLitLabel = litRootsAfter.roots.find((r) => r.kind === 'extra' && r.path === wsLitRoot)?.label;
    expect(extraLitLabel).toBeTruthy();
    expect(skipLit.json.nested_roots).toContain(extraLitLabel);
    expect(hostRootsView(hLit.paths).roots.find((r) => r.label === extraLitLabel)?.skipped).toBe(true);

    // 10b) Upgraded label-only skip (no stored path_prefixes) still protects a newly added overlapping extraDir
    const hUp = makeInstallableHost('f21-p2-upgraded-skip');
    const teamDir = path.join(hUp.wsMain, 'skills', 'team-a');
    writeSkill(teamDir, 'team-a', 'Team A.\n');
    writeSkill(path.join(hUp.wsMain, 'skills', 'other-sk'), 'other-sk', 'Other.\n');
    expect(install(hUp.src, ['--harness', 'openclaw', '--yes'], hUp.env).status).toBe(0);
    // Simulate a legacy label-only skip (no path_prefixes in host-roots.json or host-skips.json)
    const upDoc = readHostRoots(hUp.paths).doc;
    upDoc.skips = { roots: [], skills: ['host/workspace-1/team-a'] };
    fs.writeFileSync(hostRootsFile(hUp.paths), JSON.stringify(upDoc, null, 2));
    fs.rmSync(path.join(hUp.paths.gskills, 'private', 'host-skips.json'), { force: true });
    // Now add an overlapping extraDir pointing directly at team-a and refresh
    hUp.setExtraDirs([teamDir]);
    expect(mineRun(hUp.env, 'host', 'refresh').status).toBe(0);
    const rootsViewUp = hostRootsView(hUp.paths);
    const teamExtraRoot = rootsViewUp.roots.find((r) => r.kind === 'extra' && r.path === teamDir);
    expect(teamExtraRoot?.skipped).toBe(true);
    const statusUp = hostStatus(hUp.paths, hUp.env);
    expect(statusUp.roots.find((r) => r.label === teamExtraRoot.label)?.skipped).toBe(true);
    writeSkill(teamDir, 'team-a', 'Team A edited — must stay skipped through extraDir too.\n');
    const rUpSave = saveHost(hUp.paths, hUp.env);
    expect(rUpSave.exit_code).toBe(0);
    expect(rUpSave.saved.some((s) => s.key.includes(teamExtraRoot.label))).toBe(false);

    // 11a) OpenClaw mine save fails closed on existing journal with {}, null, or unknown status (blocks Stage 0 while running host capture)
    const hJrn = makeInstallableHost('f21-p2-journal-unknown');
    writeSkill(path.join(hJrn.wsMain, 'skills', 'j-sk'), 'j-sk', 'v1.\n');
    expect(install(hJrn.src, ['--harness', 'openclaw', '--yes'], hJrn.env).status).toBe(0);
    const origJrn = fs.readFileSync(hJrn.paths.journal, 'utf8');
    for (const [idx, badJ] of ['{}', 'null', JSON.stringify({ id: 'x', status: 'mystery' })].entries()) {
      fs.writeFileSync(hJrn.paths.journal, badJ);
      writeSkill(path.join(hJrn.wsMain, 'skills', 'j-sk'), 'j-sk', 'v' + (idx + 2) + '.\n');
      const rJ = mineJson(hJrn.env, 'save');
      expect(rJ.status).not.toBe(0);
      expect(rJ.error?.code).toBe('GSKILLS_PARTIAL_INSTALL');
      const lineJ = parseLastJsonLine(rJ.stdout, 'stage0_error');
      expect(lineJ?.host?.saved?.some((s) => s.name === 'j-sk')).toBe(true);
    }
    fs.writeFileSync(hJrn.paths.journal, origJrn);

    // 11b) Bare-name mine diff & mine log fail closed with GSKILLS_MINE_COMMIT_FAILED when refs/gskills/host is corrupt
    const hostRefP = path.join(hJrn.paths.mine, '.git', 'refs', 'gskills', 'host');
    const goodHostSha = fs.readFileSync(hostRefP, 'utf8');
    fs.writeFileSync(hostRefP, 'corrupt-oid-value\n');
    const bareDiff = mineJson(hJrn.env, 'diff', 'fixture-recall-first');
    expect(bareDiff.status).not.toBe(0);
    expect(bareDiff.error?.code).toBe('GSKILLS_MINE_COMMIT_FAILED');
    const bareLog = mineJson(hJrn.env, 'log', 'fixture-recall-first');
    expect(bareLog.status).not.toBe(0);
    expect(bareLog.error?.code).toBe('GSKILLS_MINE_COMMIT_FAILED');
    fs.writeFileSync(hostRefP, goodHostSha);
  });

  test('Pass 3 carry-over hardening: unplaceable .. relative extraDirs, symlink skip guard, FIFO journal, EACCES depth-0 skip, nested root under parent skip, explicit Stage 0 log/diff, and literal _root dir order', () => {
    // 1) Gateway skills attributable to unplaceable .. relative extraDirs do not pollute cwd inference
    const p3Root = testDir('f21-p3-rel-dotdot');
    const gwCwd = path.join(p3Root, 'gw', 'app');
    const goodRel = path.join(gwCwd, 'team-skills');
    const siblingParent = path.join(p3Root, 'gw', 'other-pack');
    writeSkill(path.join(goodRel, 'good-sk'), 'good-sk', 'Real relative skill.\n');
    writeSkill(path.join(siblingParent, 'team-skills'), 'team-skills', 'Skill inside ../other-pack sharing folder name.\n');
    const hDot = makeInstallableHost('f21-p3-dotdot', { extraDirs: ['team-skills', '../other-pack'] });
    hDot.setGatewaySkills([
      { name: 'good-sk', source: 'openclaw-extra', filePath: path.join(goodRel, 'good-sk', 'SKILL.md') },
      { name: 'team-skills', source: 'openclaw-extra', filePath: path.join(siblingParent, 'team-skills', 'SKILL.md') },
    ]);
    const rDot = saveHost(hDot.paths, hDot.env);
    expect(rDot.exit_code).toBe(1); // ../other-pack remains unresolved
    const docDot = readHostRoots(hDot.paths).doc;
    expect(docDot.roots.some((r) => r.path === goodRel)).toBe(true);
    expect(docDot.roots.some((r) => r.path === path.join(siblingParent, 'team-skills'))).toBe(false);
    expect(rDot.saved.some((s) => s.name === 'good-sk')).toBe(true);

    // Also when goodRel has no skills, a skill under ../other-pack named team-skills must not falsely place team-skills
    const hDotEmpty = makeInstallableHost('f21-p3-dotdot-empty', { extraDirs: ['team-skills', '../other-pack'] });
    hDotEmpty.setGatewaySkills([
      { name: 'team-skills', source: 'openclaw-extra', filePath: path.join(siblingParent, 'team-skills', 'SKILL.md') },
    ]);
    saveHost(hDotEmpty.paths, hDotEmpty.env);
    const docDotEmpty = readHostRoots(hDotEmpty.paths).doc;
    expect(docDotEmpty.roots.some((r) => r.path === path.join(siblingParent, 'team-skills'))).toBe(false);
    expect((docDotEmpty.unresolved_extra_dirs ?? []).length).toBe(2);

    // 2) Replacing a skipped skill dir with a symlink to another workspace never excludes the target workspace
    const hSym = makeInstallableHost('f21-p3-sym-skip');
    const otherExtra = path.join(hSym.root, 'other-ws-skills');
    writeSkill(path.join(otherExtra, 'victim'), 'victim', 'Victim skill v1.\n');
    const skippedDir = path.join(hSym.wsMain, 'skills', 'skip-link');
    writeSkill(skippedDir, 'skip-link', 'Original skipped skill.\n');
    hSym.setExtraDirs([otherExtra]);
    expect(install(hSym.src, ['--harness', 'openclaw', '--yes'], hSym.env).status).toBe(0);
    // Simulate a legacy label-only skip without path_prefixes, then replace skippedDir with a symlink to otherExtra
    const symDoc = readHostRoots(hSym.paths).doc;
    symDoc.skips = { roots: [], skills: ['host/workspace-1/skip-link'] };
    fs.writeFileSync(hostRootsFile(hSym.paths), JSON.stringify(symDoc, null, 2));
    fs.rmSync(path.join(hSym.paths.gskills, 'private', 'host-skips.json'), { force: true });
    fs.rmSync(skippedDir, { recursive: true, force: true });
    fs.symlinkSync(otherExtra, skippedDir);
    writeSkill(path.join(otherExtra, 'victim'), 'victim', 'Victim skill v2 must still be captured.\n');
    const rSym = saveHost(hSym.paths, hSym.env);
    expect(rSym.exit_code).toBe(0);
    expect(rSym.saved.some((s) => s.name === 'victim')).toBe(true);

    // 3) Non-regular file (FIFO) at install-journal.json fails closed without hanging readJson
    const hFifo = makeInstallableHost('f21-p3-fifo-journal');
    writeSkill(path.join(hFifo.wsMain, 'skills', 'fifo-sk'), 'fifo-sk', 'v1.\n');
    expect(install(hFifo.src, ['--harness', 'openclaw', '--yes'], hFifo.env).status).toBe(0);
    const savedJrn = fs.readFileSync(hFifo.paths.journal, 'utf8');
    fs.rmSync(hFifo.paths.journal, { force: true });
    const mk = spawnSync('mkfifo', [hFifo.paths.journal], { encoding: 'utf8' });
    if (mk.status === 0) {
      writeSkill(path.join(hFifo.wsMain, 'skills', 'fifo-sk'), 'fifo-sk', 'v2 captured despite FIFO journal.\n');
      const rFifo = mineJson(hFifo.env, 'save');
      expect(rFifo.status).not.toBe(0);
      expect(rFifo.error?.code).toBe('GSKILLS_PARTIAL_INSTALL');
      const lineF = parseLastJsonLine(rFifo.stdout, 'stage0_error');
      expect(lineF?.host?.saved?.some((s) => s.name === 'fifo-sk')).toBe(true);
      fs.rmSync(hFifo.paths.journal, { force: true });
      fs.writeFileSync(hFifo.paths.journal, savedJrn);
    }

    // 4) EACCES on a skipped extra root never aborts capture of other readable roots
    const hEac = makeInstallableHost('f21-p3-eacces-depth0');
    const lockedExtra = path.join(hEac.root, 'locked-extra');
    writeSkill(lockedExtra, 'locked-root-sk', 'Locked depth-0 extra.\n');
    writeSkill(path.join(hEac.wsMain, 'skills', 'readable-sk'), 'readable-sk', 'Readable v1.\n');
    hEac.setExtraDirs([lockedExtra]);
    expect(install(hEac.src, ['--harness', 'openclaw', '--yes'], hEac.env).status).toBe(0);
    const lockedLabel = readHostRoots(hEac.paths).doc.roots.find((r) => r.path === lockedExtra)?.label;
    expect(lockedLabel).toBeTruthy();
    expect(mineJson(hEac.env, 'host', 'skip', 'host/' + lockedLabel + '/_root').status).toBe(0);
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      fs.chmodSync(lockedExtra, 0o000);
      try {
        writeSkill(path.join(hEac.wsMain, 'skills', 'readable-sk'), 'readable-sk', 'Readable v2 captured despite EACCES extra.\n');
        const rEac = saveHost(hEac.paths, hEac.env);
        expect(rEac.saved.some((s) => s.name === 'readable-sk')).toBe(true);
      } finally {
        fs.chmodSync(lockedExtra, 0o755);
      }
    }

    // 5) Unskipping a separately registered nested root beneath a parent skill skip reports still_covered_by honestly
    const hNest = makeInstallableHost('f21-p3-nested-unskip');
    const groupDir = path.join(hNest.wsMain, 'skills', 'group');
    const nestedExtra = path.join(groupDir, 'nested');
    writeSkill(path.join(groupDir, 'sib'), 'sib', 'Sibling.\n');
    writeSkill(path.join(nestedExtra, 'inner'), 'inner', 'Inner v1.\n');
    hNest.setExtraDirs([nestedExtra]);
    expect(install(hNest.src, ['--harness', 'openclaw', '--yes'], hNest.env).status).toBe(0);
    const nestedLabel = readHostRoots(hNest.paths).doc.roots.find((r) => r.kind === 'extra' && r.path === nestedExtra)?.label;
    expect(nestedLabel).toBeTruthy();
    expect(mineJson(hNest.env, 'host', 'skip', 'host/workspace-1/group').status).toBe(0);
    const unskipNested = mineJson(hNest.env, 'host', 'unskip', nestedLabel);
    expect(unskipNested.status, unskipNested.out).toBe(0);
    expect(unskipNested.json.still_covered_by).toEqual(['host/workspace-1/group']);
    expect(hostRootsView(hNest.paths).roots.find((r) => r.label === nestedLabel)?.skipped).toBe(true);
    // Unskipping the parent skill skip actually resumes both
    const unskipParent = mineJson(hNest.env, 'host', 'unskip', 'host/workspace-1/group');
    expect(unskipParent.status, unskipParent.out).toBe(0);
    expect(unskipParent.json.removed).toBe(true);
    expect(unskipParent.json.still_covered_by).toBeUndefined();
    expect(hostRootsView(hNest.paths).roots.find((r) => r.label === nestedLabel)?.skipped).toBe(false);

    // 6) Explicit Stage 0 skills/<name> in mine log and mine diff bypasses resolveHostRefStrict even when refs/gskills/host is corrupt
    const hS0 = makeInstallableHost('f21-p3-explicit-s0');
    writeSkill(path.join(hS0.wsMain, 'skills', 'h-sk'), 'h-sk', 'Host skill.\n');
    expect(install(hS0.src, ['--harness', 'openclaw', '--yes'], hS0.env).status).toBe(0);
    fs.appendFileSync(path.join(hS0.paths.skills, 'fixture-recall-first', 'SKILL.md'), '\nStage0 edit.\n');
    expect(mineJson(hS0.env, 'save').status).toBe(0);
    fs.appendFileSync(path.join(hS0.paths.skills, 'fixture-recall-first', 'SKILL.md'), '\nStage0 edit 2.\n');
    const hostRefPath = path.join(hS0.paths.mine, '.git', 'refs', 'gskills', 'host');
    const origHostRef = fs.readFileSync(hostRefPath, 'utf8');
    fs.writeFileSync(hostRefPath, 'corrupt-oid-value\n');
    try {
      const s0Log = mineJson(hS0.env, 'log', 'skills/fixture-recall-first');
      expect(s0Log.status, s0Log.out).toBe(0);
      expect(s0Log.json.versions.length).toBeGreaterThanOrEqual(1);
      const s0Diff = mineJson(hS0.env, 'diff', 'skills/fixture-recall-first');
      expect(s0Diff.status, s0Diff.out).toBe(0);
      expect(s0Diff.json.patch).toContain('Stage0 edit 2.');
    } finally {
      fs.writeFileSync(hostRefPath, origHostRef);
    }

    // 7) Literal _root directory on an extra root is checked before refuseFile(extra/<subpath>)
    const hLitOrder = makeInstallableHost('f21-p3-literal-root-order');
    const extraLit = path.join(hLitOrder.root, 'extra-literal-root');
    writeSkill(path.join(extraLit, '_root', 'notes'), 'notes', 'Skill inside literal _root dir.\n');
    fs.writeFileSync(path.join(extraLit, 'notes'), 'Plain sibling file with same subpath name.\n');
    hLitOrder.setExtraDirs([extraLit]);
    expect(install(hLitOrder.src, ['--harness', 'openclaw', '--yes'], hLitOrder.env).status).toBe(0);
    const extraLitLabel = readHostRoots(hLitOrder.paths).doc.roots.find((r) => r.kind === 'extra' && r.path === extraLit)?.label;
    expect(extraLitLabel).toBeTruthy();
    const skipLitDir = mineJson(hLitOrder.env, 'host', 'skip', 'host/' + extraLitLabel + '/_root/notes');
    expect(skipLitDir.status, skipLitDir.out).toBe(0);
    expect(skipLitDir.json.added).toBe(true);
    expect(skipLitDir.json.target).toBe('host/' + extraLitLabel + '/_root/notes');
  });

  test('Stage 2 PR 12b-1.1 host CLI hardening: skip frontmatter-before-CWD & symlink refusal, . and .. relative extraDirs collisions, 2-absent depDirs cleanup, and kept_local_privacy refresh persistence', () => {
    // 1) N1: bare frontmatter name resolves to host skill even when a same-named file/folder exists in cwd, and symlinks inside roots fail closed with GSKILLS_MINE_HOST_LINKED
    const hN1 = makeInstallableHost('f12b11-n1-skip');
    const skN1 = path.join(hN1.wsMain, 'skills', 'folder-n1');
    writeSkill(skN1, 'unique-frontmatter-n1', 'N1 skill body.\n');
    expect(install(hN1.src, ['--harness', 'openclaw', '--yes'], hN1.env).status).toBe(0);
    const cwdBox = testDir('f12b11-n1-cwd');
    fs.writeFileSync(path.join(cwdBox, 'unique-frontmatter-n1'), 'unrelated local cwd file\n');
    const skipByName = spawnSync(process.execPath, [CLI, 'mine', 'host', 'skip', 'unique-frontmatter-n1', '--json'], {
      cwd: cwdBox,
      env: hN1.env,
      encoding: 'utf8',
    });
    expect(skipByName.status, skipByName.stdout + skipByName.stderr).toBe(0);
    const skipByNameJson = JSON.parse(skipByName.stdout);
    expect(skipByNameJson.target).toBe('host/workspace-1/folder-n1');
    const unskipByName = spawnSync(process.execPath, [CLI, 'mine', 'host', 'unskip', 'unique-frontmatter-n1', '--json'], {
      cwd: cwdBox,
      env: hN1.env,
      encoding: 'utf8',
    });
    expect(unskipByName.status, unskipByName.stdout + unskipByName.stderr).toBe(0);
    expect(JSON.parse(unskipByName.stdout).removed).toBe(true);

    // Symlink inside a recorded root pointing outside any root fails closed with GSKILLS_MINE_HOST_LINKED
    const outsideTarget = testDir('f12b11-n1-outside');
    const symInRoot = path.join(hN1.wsMain, 'skills', 'link-outside');
    fs.symlinkSync(outsideTarget, symInRoot);
    const skipSymOut = mineJson(hN1.env, 'host', 'skip', symInRoot);
    expect(skipSymOut.status).not.toBe(0);
    expect(skipSymOut.error?.code).toBe('GSKILLS_MINE_HOST_LINKED');
    // Symlink inside a recorded root pointing to another real skill also fails closed
    const symToReal = path.join(hN1.wsMain, 'skills', 'link-to-real');
    fs.symlinkSync(skN1, symToReal);
    const skipSymReal = mineJson(hN1.env, 'host', 'skip', symToReal);
    expect(skipSymReal.status).not.toBe(0);
    expect(skipSymReal.error?.code).toBe('GSKILLS_MINE_HOST_LINKED');

    // 2) N9: bare "." and ".." compete in candidate-CWD Pareto placement so ["..", "dot-skills"] and [".", "dot-skills"] never falsely place "dot-skills", while ["my-skills", "../tools"] still places "my-skills" when it holds a skill named "tools" alongside another skill
    const n9Root = testDir('f12b11-n9-rel');
    const dotSkillsDir = path.join(n9Root, 'srv', 'dot-skills');
    writeSkill(path.join(dotSkillsDir, 'alpha'), 'alpha', 'Dot skills alpha.\n');
    for (const unp of ['..', '.']) {
      const tag = unp === '..' ? 'dotdot' : 'dot';
      const hAmb = makeInstallableHost('f12b11-n9-' + tag, { extraDirs: [unp, 'dot-skills'] });
      const sepHome = path.join(testDir('f12b11-n9-gh-' + tag), 'gskills-home');
      const sepEnv = { ...hAmb.env, GSKILLS_HOME: sepHome };
      const sepPaths = gskillsPaths(sepEnv);
      hAmb.setGatewaySkills([
        { name: 'alpha', source: 'openclaw-extra', filePath: path.join(dotSkillsDir, 'alpha', 'SKILL.md') },
      ]);
      const rAmb = saveHost(sepPaths, sepEnv);
      expect(rAmb.exit_code).toBe(1);
      const docAmb = readHostRoots(sepPaths).doc;
      expect(docAmb.roots.some((r) => r.path === dotSkillsDir)).toBe(false);
      expect((docAmb.unresolved_extra_dirs ?? []).length).toBe(2);
    }
    const mySkillsDir = path.join(n9Root, 'srv2', 'my-skills');
    writeSkill(path.join(mySkillsDir, 'tools'), 'tools', 'Skill named tools.\n');
    writeSkill(path.join(mySkillsDir, 'beta'), 'beta', 'Sibling skill beta.\n');
    const hGood = makeInstallableHost('f12b11-n9-good', { extraDirs: ['my-skills', '../tools'] });
    hGood.setGatewaySkills([
      { name: 'tools', source: 'openclaw-extra', filePath: path.join(mySkillsDir, 'tools', 'SKILL.md') },
      { name: 'beta', source: 'openclaw-extra', filePath: path.join(mySkillsDir, 'beta', 'SKILL.md') },
    ]);
    const rGood = saveHost(hGood.paths, hGood.env);
    expect(rGood.exit_code).toBe(1); // ../tools stays unresolved, my-skills is placed
    const docGood = readHostRoots(hGood.paths).doc;
    expect(docGood.roots.some((r) => r.path === mySkillsDir)).toBe(true);
    expect((docGood.unresolved_extra_dirs ?? []).length).toBe(1);
    expect(rGood.saved.some((s) => s.name === 'tools')).toBe(true);
    expect(rGood.saved.some((s) => s.name === 'beta')).toBe(true);

    // 3) Info 2: 2-absent deletion removes stale dependency_dirs entry from host-roots.json
    const hDep = makeInstallableHost('f12b11-info2-dep');
    const skDep = path.join(hDep.wsMain, 'skills', 'dep-sk');
    writeSkill(skDep, 'dep-sk', 'Dep skill.\n');
    fs.mkdirSync(path.join(skDep, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(skDep, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    expect(install(hDep.src, ['--harness', 'openclaw', '--yes'], hDep.env).status).toBe(0);
    expect(readHostRoots(hDep.paths).doc.dependency_dirs['host/workspace-1/dep-sk']).toEqual(['node_modules']);
    fs.rmSync(skDep, { recursive: true, force: true });
    expect(mineJson(hDep.env, 'save').status).toBe(0);
    expect(mineJson(hDep.env, 'save').status).toBe(0);
    expect(readHostRoots(hDep.paths).doc.dependency_dirs['host/workspace-1/dep-sk']).toBeUndefined();

    // 4) Info 5a: kept_local_privacy survives gskills mine host refresh and is shown in mine status
    const hKp = makeInstallableHost('f12b11-info5a-klp');
    const skKp = path.join(hKp.wsMain, 'skills', 'priv-klp');
    const privMail = ['owner', 'corp-example.org'].join('@');
    writeSkill(skKp, 'priv-klp', 'Contact ' + privMail + ' for access.\n');
    expect(install(hKp.src, ['--harness', 'openclaw', '--yes'], hKp.env).status).toBe(0);
    expect(mineJson(hKp.env, 'keep-local', 'host/workspace-1/priv-klp').status).toBe(0);
    expect(Object.keys(mineJson(hKp.env, 'status').json.host.kept_local_privacy)).toContain('host/workspace-1/priv-klp');
    expect(mineJson(hKp.env, 'host', 'refresh').status).toBe(0);
    const stAfterRefresh = mineJson(hKp.env, 'status');
    expect(Object.keys(stAfterRefresh.json.host.kept_local_privacy)).toContain('host/workspace-1/priv-klp');
    expect(mineRun(hKp.env, 'status').stdout).toContain('Kept local with a personal detail');
  });

  test('Stage 2 PR 12b-1.2: explicit/default workspace capture, Custodian & plugin-skills accounting, legacy _root keep-local symmetry, grouped relative extraDirs, and multi-root unskip hints', () => {
    // 1) Item 1: agents.defaults.workspace + rosterEntry.workspace + skills list workspaceDir capture (without falling back to nonexistent <stateDir>/workspace)
    const hWs = makeInstallableHost('f12b12-ws');
    const extDefaultWs = path.join(hWs.root, 'ext-default-ws');
    const extRosterWs = path.join(hWs.root, 'ext-roster-ws');
    const extListWs = path.join(hWs.root, 'ext-list-ws');
    writeSkill(path.join(extDefaultWs, 'skills', 'def-ws-sk'), 'def-ws-sk', 'Default workspace skill.\n');
    writeSkill(path.join(extRosterWs, 'skills', 'roster-ws-sk'), 'roster-ws-sk', 'Roster workspace skill.\n');
    writeSkill(path.join(extListWs, 'skills', 'list-ws-sk'), 'list-ws-sk', 'List workspaceDir skill.\n');
    const agentsCfgWs = { defaults: { workspace: extDefaultWs }, list: [{ id: 'main' }, { id: 'agent-b' }, { id: 'agent-c' }] };
    fs.writeFileSync(hWs.configPath, JSON.stringify({ agents: agentsCfgWs }, null, 2));
    const metaWs = readJson(hWs.metaPath);
    metaWs.agents = agentsCfgWs;
    metaWs.roster = [
      { id: 'main', isDefault: true, workspace: extDefaultWs },
      { id: 'agent-b', workspace: extRosterWs },
      { id: 'agent-c' },
    ];
    metaWs.workspaceDirByAgent = { 'agent-c': extListWs };
    fs.writeFileSync(hWs.metaPath, JSON.stringify(metaWs, null, 2));

    const rWs = saveHost(hWs.paths, hWs.env);
    expect(rWs.exit_code).toBe(0);
    const wsSavedNames = rWs.saved.map((s) => s.name);
    expect(wsSavedNames).toContain('def-ws-sk');
    expect(wsSavedNames).toContain('roster-ws-sk');
    expect(wsSavedNames).toContain('list-ws-sk');
    const wsDoc = readHostRoots(hWs.paths).doc;
    expect(wsDoc.roots_policy_gen).toBe(5);
    expect(wsDoc.roots.some((r) => r.path === path.join(hWs.stateDir, 'workspace', 'skills'))).toBe(false);
    // Verify ROOTS_POLICY_GEN bump triggers stale detection on gen-4 host-roots.json
    wsDoc.roots_policy_gen = 4;
    fs.writeFileSync(hostRootsFile(hWs.paths), JSON.stringify(wsDoc, null, 2));
    expect(checkHostRootsStale(hWs.paths, hWs.env).stale).toBe(true);

    // 2) Item 4: Custodian & Workshop classified before bundled; unowned openclaw-extra under <stateDir>/plugin-skills accounted via selective skills info
    const hAcc = makeInstallableHost('f12b12-acct');
    const ownExtra = path.join(hAcc.root, 'own-extra');
    writeSkill(path.join(ownExtra, 'real-extra'), 'real-extra', 'Real extra skill.\n');
    const pluginSkillsDir = path.join(hAcc.stateDir, 'plugin-skills', 'bundled-plug');
    writeSkill(pluginSkillsDir, 'bundled-plug', 'Plugin skill.\n');
    hAcc.setExtraDirs([ownExtra]);
    const metaAcc = readJson(hAcc.metaPath);
    metaAcc.skillsByAgent = {
      main: [
        { name: 'cust-sk', source: 'openclaw-custodian', bundled: true },
        { name: 'ws-sk', source: 'openclaw-workshop', bundled: true },
        { name: 'plain-bundled', source: 'openclaw-bundled', bundled: true },
        { name: 'real-extra', source: 'openclaw-extra' },
        { name: 'bundled-plug', source: 'openclaw-extra' },
      ],
    };
    metaAcc.skillsInfo = {
      'bundled-plug': { name: 'bundled-plug', source: 'openclaw-extra', baseDir: pluginSkillsDir },
    };
    fs.writeFileSync(hAcc.metaPath, JSON.stringify(metaAcc, null, 2));
    const rAcc = saveHost(hAcc.paths, hAcc.env);
    expect(rAcc.exit_code).toBe(0);
    expect(rAcc.saved.map((s) => s.name)).toEqual(['real-extra']);
    const skippedByName = Object.fromEntries((readHostRoots(hAcc.paths).doc.skipped_openclaw ?? []).map((s) => [s.name, s.kind]));
    expect(skippedByName['cust-sk']).toBe('custodian');
    expect(skippedByName['ws-sk']).toBe('workshop');
    expect(skippedByName['plain-bundled']).toBe('bundled');
    expect(skippedByName['bundled-plug']).toBe('plugin');
    // Verify selective probe: real-extra (owned by ownExtra) was NOT probed via openclaw skills info
    const ocLogAcc = fs.readFileSync(hAcc.ocLog, 'utf8');
    expect(ocLogAcc).toContain('skills info bundled-plug');
    expect(ocLogAcc).not.toContain('skills info real-extra');

    // 3) Item 11: Legacy unbound host/extra-1/_root kept_local_privacy entry matches depth-0 _root and NOT literal _root/ child
    const hSym = makeInstallableHost('f12b12-sym');
    const extraLit = path.join(hSym.root, 'extra-lit');
    const privMail = ['alerts', 'internal-example.org'].join('@');
    writeSkill(path.join(extraLit, '_root'), 'literal-root-child', 'Contact ' + privMail + ' for literal child.\n');
    hSym.setExtraDirs([extraLit]);
    expect(saveHost(hSym.paths, hSym.env).exit_code).toBe(0);
    const extraLabel = readHostRoots(hSym.paths).doc.roots.find((r) => r.path === extraLit).label;
    // Inject a legacy unbound kept_local_privacy record (no is_root_skill / rel_path)
    const klPath = path.join(hSym.paths.gskills, 'private', 'host-keep-local.json');
    fs.writeFileSync(klPath, JSON.stringify({
      schema: 1,
      skills: { ['host/' + extraLabel + '/_root']: { kept_at: new Date().toISOString() } },
    }, null, 2));
    // Literal _root/ child must NOT inherit the legacy unbound depth-0 keep-local flag; it stays privacy-held
    const rSymLit = saveHost(hSym.paths, hSym.env);
    expect(rSymLit.held_privacy.some((x) => x.key === 'host/' + extraLabel + '/_root' && x.code === 'GSKILLS_MINE_FLAGGED')).toBe(true);
    expect(rSymLit.saved.some((s) => s.key === 'host/' + extraLabel + '/_root')).toBe(false);
    // Switch extraLit to a real depth-0 skill at extraLit/SKILL.md: legacy unbound entry MUST ALSO stay held symmetrically until rebound
    fs.rmSync(path.join(extraLit, '_root'), { recursive: true, force: true });
    writeSkill(extraLit, 'depth0-skill', 'Contact ' + privMail + ' for depth-0.\n');
    const rSymDepth0Unbound = saveHost(hSym.paths, hSym.env);
    expect(rSymDepth0Unbound.held_privacy.some((x) => x.key === 'host/' + extraLabel + '/_root' && x.code === 'GSKILLS_MINE_FLAGGED')).toBe(true);
    // Once explicitly bound with is_root_skill: true, depth-0 IS kept local
    fs.writeFileSync(klPath, JSON.stringify({
      schema: 1,
      skills: { ['host/' + extraLabel + '/_root']: { added_at: new Date().toISOString(), is_root_skill: true } },
    }, null, 2));
    const rSymDepth0Bound = saveHost(hSym.paths, hSym.env);
    expect(rSymDepth0Bound.held_privacy).toEqual([]);
    expect(rSymDepth0Bound.saved.some((s) => s.key === 'host/' + extraLabel + '/_root')).toBe(true);

    // 4) Item 16 note 3: grouped depth-2 relative extraDir is placed unambiguously, and ./.. conflict gives a distinct reason
    const grpRoot = testDir('f12b12-grp-rel');
    const grpExtra = path.join(grpRoot, 'gw', 'shared-pack');
    writeSkill(path.join(grpExtra, 'team', 'deep-sk'), 'deep-sk', 'Grouped depth-2 skill.\n');
    const hGrp = makeInstallableHost('f12b12-grp', { extraDirs: ['shared-pack'] });
    hGrp.setGatewaySkills([
      { name: 'deep-sk', source: 'openclaw-extra', filePath: path.join(grpExtra, 'team', 'deep-sk', 'SKILL.md') },
    ]);
    const rGrp = saveHost(hGrp.paths, hGrp.env);
    expect(rGrp.exit_code).toBe(0);
    expect(readHostRoots(hGrp.paths).doc.roots.some((r) => r.path === grpExtra)).toBe(true);
    expect(rGrp.saved.some((s) => s.name === 'deep-sk')).toBe(true);

    const hDotReason = makeInstallableHost('f12b12-dot-reason', { extraDirs: ['shared-pack', '.'] });
    hDotReason.setGatewaySkills([
      { name: 'deep-sk', source: 'openclaw-extra', filePath: path.join(grpExtra, 'team', 'deep-sk', 'SKILL.md') },
    ]);
    const rDotReason = saveHost(hDotReason.paths, hDotReason.env);
    expect(rDotReason.exit_code).toBe(1);
    const unresList = readHostRoots(hDotReason.paths).doc.unresolved_extra_dirs ?? [];
    expect(unresList.some((u) => u.reason.includes('unplaceable relative skills.load.extraDirs entry (. or ..)'))).toBe(true);

    // 5) Item 16 note 2: ancestor-skip with a redacted prefix (e.g. under $HOME or control/email-redacted) matching multiple roots prints unskip commands for ALL targets
    const hUnskip = makeInstallableHost('f12b12-unskip');
    const multiBase = path.join(hUnskip.userHome, 'pack-group');
    const rA = path.join(multiBase, 'pack-a');
    const rB = path.join(multiBase, 'pack-b');
    writeSkill(path.join(rA, 'sk-a'), 'sk-a', 'A.\n');
    writeSkill(path.join(rB, 'sk-b'), 'sk-b', 'B.\n');
    hUnskip.setExtraDirs([rA, rB]);
    expect(install(hUnskip.src, ['--harness', 'openclaw', '--yes'], hUnskip.env).status).toBe(0);
    const skipOut = mineRun(hUnskip.env, 'host', 'skip', multiBase);
    expect(skipOut.status, skipOut.stderr).toBe(0);
    const labelsMulti = readHostRoots(hUnskip.paths).doc.roots.filter((r) => r.path === rA || r.path === rB).map((r) => r.label);
    expect(labelsMulti.length).toBe(2);
    for (const lbl of labelsMulti) {
      expect(skipOut.stdout).toContain('gskills mine host unskip ' + lbl);
    }
    expect(skipOut.stdout).not.toContain(multiBase);

    // 6) Pass 1 hardening: grouped skill in listed absolute extraDir does not make genuine relative extraDir ambiguous
    const absGrpRoot = testDir('f12b12-abs-vs-rel');
    const absSharedDir = path.join(absGrpRoot, 'shared-abs');
    const grpInAbsDir = path.join(absSharedDir, 'group', 'team', 'sk-a');
    const realRelTeamDir = path.join(absGrpRoot, 'gw', 'team');
    writeSkill(grpInAbsDir, 'sk-a', 'Grouped in abs.\n');
    writeSkill(path.join(realRelTeamDir, 'sk-b'), 'sk-b', 'Genuine rel.\n');
    const hAbsVsRel = makeInstallableHost('f12b12-abs-rel', { extraDirs: [absSharedDir, 'team'] });
    hAbsVsRel.setGatewaySkills([
      { name: 'sk-a', source: 'openclaw-extra', filePath: path.join(grpInAbsDir, 'SKILL.md') },
      { name: 'sk-b', source: 'openclaw-extra', filePath: path.join(realRelTeamDir, 'sk-b', 'SKILL.md') },
    ]);
    const rAbsVsRel = saveHost(hAbsVsRel.paths, hAbsVsRel.env);
    expect(rAbsVsRel.exit_code).toBe(0);
    expect(readHostRoots(hAbsVsRel.paths).doc.roots.some((r) => r.path === realRelTeamDir)).toBe(true);
    expect(rAbsVsRel.saved.some((s) => s.name === 'sk-b')).toBe(true);

    // 7) Pass 2 hardening: nested relative extraDir alongside external relative extraDir (even when abs root has depth-0 SKILL.md), operator path named plugin-skills outside stateDir, FIFO SKILL.md non-blocking, and >64 unowned openclaw-extra rows mark inventory_failed
    const nestedMultiRoot = testDir('f12b12-p2-multi-rel');
    const workCwd = path.join(nestedMultiRoot, 'work');
    const absGroup = path.join(workCwd, 'group');
    const relTeam = path.join(absGroup, 'team');
    const relOther = path.join(workCwd, 'other');
    writeSkill(absGroup, 'group-root', 'Depth-0 group root.\n');
    writeSkill(path.join(relTeam, 'team-sk'), 'team-sk', 'Nested relative skill.\n');
    writeSkill(path.join(relOther, 'other-sk'), 'other-sk', 'External relative skill.\n');
    const hMultiRel = makeInstallableHost('f12b12-p2-mrel', { extraDirs: [absGroup, 'group/team', 'other'] });
    hMultiRel.setGatewaySkills([
      { name: 'group-root', source: 'openclaw-extra', filePath: path.join(absGroup, 'SKILL.md') },
      { name: 'team-sk', source: 'openclaw-extra', filePath: path.join(relTeam, 'team-sk', 'SKILL.md') },
      { name: 'other-sk', source: 'openclaw-extra', filePath: path.join(relOther, 'other-sk', 'SKILL.md') },
    ]);
    const rMultiRel = saveHost(hMultiRel.paths, hMultiRel.env);
    expect(rMultiRel.exit_code).toBe(0);
    const multiRoots = readHostRoots(hMultiRel.paths).doc.roots.map((r) => r.path);
    expect(multiRoots).toContain(relTeam);
    expect(multiRoots).toContain(relOther);

    const userPlugRoot = testDir('f12b12-p2-user-plugdir');
    const userPlugExtra = path.join(userPlugRoot, 'plugin-skills', 'custom');
    writeSkill(path.join(userPlugExtra, 'mine-sk'), 'mine-sk', 'Operator owned.\n');
    const hUserPlug = makeInstallableHost('f12b12-p2-userplug', { extraDirs: [userPlugExtra] });
    const rUserPlug = saveHost(hUserPlug.paths, hUserPlug.env);
    expect(rUserPlug.exit_code).toBe(0);
    expect(readHostRoots(hUserPlug.paths).doc.roots.some((r) => r.path === userPlugExtra)).toBe(true);
    expect(rUserPlug.saved.some((s) => s.name === 'mine-sk')).toBe(true);

    const fifoExtraRoot = testDir('f12b12-p2-fifo');
    const fifoSkillDir = path.join(fifoExtraRoot, 'pipe-sk');
    fs.mkdirSync(fifoSkillDir, { recursive: true });
    expect(spawnSync('mkfifo', [path.join(fifoSkillDir, 'SKILL.md')]).status).toBe(0);
    const hFifo = makeInstallableHost('f12b12-p2-fifo-host', { extraDirs: [fifoExtraRoot] });
    const metaFifo = readJson(hFifo.metaPath);
    metaFifo.skillsByAgent = { main: [{ name: 'unowned-fifo-check', source: 'openclaw-extra' }] };
    fs.writeFileSync(hFifo.metaPath, JSON.stringify(metaFifo, null, 2));
    const rFifo = refreshHostRoots(hFifo.paths, hFifo.env);
    expect(rFifo.ok).toBe(true);

    const hCap64 = makeInstallableHost('f12b12-p2-cap64');
    const manyExtra = [];
    const manyInfo = {};
    for (let i = 0; i < 66; i++) {
      const nm = 'extra-plug-' + String(i).padStart(2, '0');
      manyExtra.push({ name: nm, source: 'openclaw-extra' });
      manyInfo[nm] = { name: nm, source: 'openclaw-extra', baseDir: path.join(hCap64.stateDir, 'plugin-skills', nm) };
    }
    const metaCap64 = readJson(hCap64.metaPath);
    metaCap64.skillsByAgent = { main: manyExtra };
    metaCap64.skillsInfo = manyInfo;
    fs.writeFileSync(hCap64.metaPath, JSON.stringify(metaCap64, null, 2));
    const rCap64 = refreshHostRoots(hCap64.paths, hCap64.env);
    expect(rCap64.ok).toBe(true);
    expect(rCap64.doc.inventory_failed).toBe(true);
  });

  test('Stage 2 PR 12b-1.3: symlinked OpenClaw plugin-skills aliases classify as plugin (not bundled), escaped symlinks are untrusted, owned extra names exclude nested plugins/custodians, and late skills info failures quarantine extra roots', () => {
    // 1) Plugin-alias regression: real symlinks under <stateDir>/plugin-skills/<name>
    //    and <stateDir>/extensions/<plugin> targeting an npm openclaw package's
    //    dist/extensions/<plugin>/skills/<name> classify as plugin with plugin recovery advice.
    const hSymPkg = makeInstallableHost('f12b13-sym-pkg');
    const pkgDir = path.join(hSymPkg.root, 'node_modules', 'openclaw');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'openclaw', version: '2026.12.1' }, null, 2));
    // Re-point the host's openclaw binary through a symlink inside the package dir
    // so openclawPackageRoot(env) resolves to pkgDir, matching real npm installs.
    const realOcShim = path.join(hSymPkg.root, 'openclaw-real-shim.sh');
    const ocBinPath = path.join(hSymPkg.env.PATH.split(':')[0], 'openclaw');
    fs.renameSync(ocBinPath, realOcShim);
    const pkgEntry = path.join(pkgDir, 'openclaw.mjs');
    fs.writeFileSync(pkgEntry, '#!/bin/sh\nexec ' + JSON.stringify(realOcShim) + ' "$@"\n', { mode: 0o755 });
    fs.symlinkSync(pkgEntry, ocBinPath);

    // Bundled skill inside package (must stay bundled)
    const pkgBundled = path.join(pkgDir, 'skills', 'weather');
    writeSkill(pkgBundled, 'weather', 'Bundled weather skill.\n');
    // Plugin skills inside package dist/extensions/<plugin>/skills/<name>
    const pkgBrowserSkill = path.join(pkgDir, 'dist', 'extensions', 'browser', 'skills', 'browser-automation');
    writeSkill(pkgBrowserSkill, 'browser-automation', 'Plugin browser skill.\n');
    const pkgCanvasSkill = path.join(pkgDir, 'dist', 'extensions', 'canvas', 'skills', 'canvas');
    writeSkill(pkgCanvasSkill, 'canvas', 'Plugin canvas skill.\n');
    fs.writeFileSync(path.join(pkgDir, 'dist', 'extensions', 'canvas', 'openclaw.plugin.json'), JSON.stringify({ name: 'canvas' }));
    const pkgVoiceExt = path.join(pkgDir, 'dist', 'extensions', 'audio');
    const pkgVoiceSkill = path.join(pkgVoiceExt, 'skills', 'voice');
    writeSkill(pkgVoiceSkill, 'voice', 'Plugin audio skill.\n');

    // Real symlinks in <stateDir>/plugin-skills and <stateDir>/extensions
    const plugAliasesDir = path.join(hSymPkg.stateDir, 'plugin-skills');
    const extAliasesDir = path.join(hSymPkg.stateDir, 'extensions');
    fs.mkdirSync(plugAliasesDir, { recursive: true });
    fs.mkdirSync(extAliasesDir, { recursive: true });
    const browserAlias = path.join(plugAliasesDir, 'browser-automation');
    const canvasAlias = path.join(plugAliasesDir, 'canvas');
    const audioExtAlias = path.join(extAliasesDir, 'audio');
    fs.symlinkSync(pkgBrowserSkill, browserAlias);
    fs.symlinkSync(pkgCanvasSkill, canvasAlias);
    fs.symlinkSync(pkgVoiceExt, audioExtAlias);

    // Operator's own extraDir + an UNTRUSTED/escaped symlink inside <stateDir>/plugin-skills pointing to it
    const opExtra = path.join(hSymPkg.root, 'op-extra');
    const opSkillDir = path.join(opExtra, 'user-owned');
    writeSkill(opSkillDir, 'user-owned', 'Operator skill.\n');
    const escapedAlias = path.join(plugAliasesDir, 'escaped-user');
    fs.symlinkSync(opSkillDir, escapedAlias);

    // Also include browserAlias directly in extraDirs to prove traversal never captures symlinks or package files
    hSymPkg.setExtraDirs([opExtra, browserAlias, escapedAlias]);
    const metaPkg = readJson(hSymPkg.metaPath);
    metaPkg.skillsByAgent = {
      main: [
        { name: 'weather', source: 'openclaw-bundled', bundled: true, baseDir: pkgBundled },
        { name: 'browser-automation', source: 'openclaw-extra', bundled: false },
        { name: 'canvas', source: 'openclaw-extra', bundled: false },
        { name: 'voice', source: 'openclaw-extra', bundled: false },
        { name: 'user-owned', source: 'openclaw-extra', bundled: false },
        { name: 'escaped-user', source: 'openclaw-extra', bundled: false },
      ],
    };
    metaPkg.skillsInfo = {
      'browser-automation': { name: 'browser-automation', source: 'openclaw-extra', bundled: false, baseDir: browserAlias },
      canvas: { name: 'canvas', source: 'openclaw-extra', bundled: false, baseDir: canvasAlias },
      voice: { name: 'voice', source: 'openclaw-extra', bundled: false, baseDir: path.join(audioExtAlias, 'skills', 'voice') },
      'user-owned': { name: 'user-owned', source: 'openclaw-extra', bundled: false, baseDir: opSkillDir },
      'escaped-user': { name: 'escaped-user', source: 'openclaw-extra', bundled: false, baseDir: escapedAlias },
    };
    fs.writeFileSync(hSymPkg.metaPath, JSON.stringify(metaPkg, null, 2));

    const rPkg = saveHost(hSymPkg.paths, hSymPkg.env);
    expect(rPkg.exit_code).toBe(0);
    // Only the operator's real skill is captured; never package files or symlinks
    expect(rPkg.saved.map((s) => s.name)).toEqual(['user-owned']);
    // escapedAlias listed in extraDirs was rejected as a linked root (not trusted as plugin)
    expect(rPkg.linked_roots.length).toBe(1);
    const pkgRootsDoc = readHostRoots(hSymPkg.paths).doc;
    const pkgSkipped = Object.fromEntries((pkgRootsDoc.skipped_openclaw ?? []).map((s) => [s.name, s]));
    expect(pkgSkipped.weather?.kind).toBe('bundled');
    expect(pkgSkipped['browser-automation']?.kind).toBe('plugin');
    expect(pkgSkipped['browser-automation']?.recovery).toBe('Provided by an OpenClaw plugin; manage versions through that plugin.');
    expect(pkgSkipped.canvas?.kind).toBe('plugin');
    expect(pkgSkipped.canvas?.recovery).toBe('Provided by an OpenClaw plugin; manage versions through that plugin.');
    expect(pkgSkipped.voice?.kind).toBe('plugin');
    expect(pkgSkipped.voice?.recovery).toBe('Provided by an OpenClaw plugin; manage versions through that plugin.');
    // Untrusted escaped symlink is NOT classified as plugin and does NOT poison excluded_bases
    expect(pkgSkipped['escaped-user']).toBeUndefined();
    expect(pkgRootsDoc.excluded_bases).not.toContain(fs.realpathSync(opSkillDir));
    // User-visible preview and status carry the plugin recovery advice and accurate counts
    const prevPkg = previewHost(hSymPkg.paths, hSymPkg.env);
    expect(prevPkg.skipped_openclaw.filter((s) => s.kind === 'bundled').length).toBe(1);
    expect(prevPkg.skipped_openclaw.filter((s) => s.kind === 'plugin').length).toBe(3);
    const stPkg = hostStatus(hSymPkg.paths, hSymPkg.env);
    expect(stPkg.skipped_openclaw.find((s) => s.name === 'browser-automation')?.recovery).toContain('Provided by an OpenClaw plugin');

    // 1b) Wrapper-script openclaw binary (openclawPackageRoot === null) still classifies
    //     <stateDir>/plugin-skills/<name> -> <openclaw-pkg>/dist/extensions/<plugin>/skills/<name> as plugin.
    const hWrap = makeInstallableHost('f12b13-sym-wrapper');
    const wrapPkg = path.join(hWrap.root, 'ext-pkg', 'openclaw');
    fs.mkdirSync(wrapPkg, { recursive: true });
    fs.writeFileSync(path.join(wrapPkg, 'package.json'), JSON.stringify({ name: 'openclaw', version: '2026.12.1' }));
    const wrapBrowser = path.join(wrapPkg, 'dist', 'extensions', 'browser', 'skills', 'browser-automation');
    writeSkill(wrapBrowser, 'browser-automation', 'Wrapper browser skill.\n');
    const wrapAliasDir = path.join(hWrap.stateDir, 'plugin-skills');
    fs.mkdirSync(wrapAliasDir, { recursive: true });
    const wrapAlias = path.join(wrapAliasDir, 'browser-automation');
    fs.symlinkSync(wrapBrowser, wrapAlias);
    const metaWrap = readJson(hWrap.metaPath);
    metaWrap.skillsByAgent = { main: [{ name: 'browser-automation', source: 'openclaw-extra', bundled: false }] };
    metaWrap.skillsInfo = { 'browser-automation': { name: 'browser-automation', source: 'openclaw-extra', bundled: false, baseDir: wrapAlias } };
    fs.writeFileSync(hWrap.metaPath, JSON.stringify(metaWrap, null, 2));
    const rWrap = refreshHostRoots(hWrap.paths, hWrap.env);
    expect(rWrap.ok).toBe(true);
    expect(rWrap.doc.skipped_openclaw.find((s) => s.name === 'browser-automation')?.kind).toBe('plugin');

    // 2) Plugin/custodian directory nested inside operator extraDir
    //    is excluded from ownedExtraNames so openclaw skills info runs, and never captured.
    const hNested = makeInstallableHost('f12b13-nested-excl');
    const packDir = path.join(hNested.root, 'packs');
    writeSkill(path.join(packDir, 'real-extra'), 'real-extra', 'Operator real skill.\n');
    const nestedPlugRoot = path.join(packDir, 'my-plugin');
    fs.mkdirSync(nestedPlugRoot, { recursive: true });
    fs.writeFileSync(path.join(nestedPlugRoot, 'openclaw.plugin.json'), JSON.stringify({ name: 'my-plugin' }));
    const nestedPlugSkill = path.join(nestedPlugRoot, 'skills', 'nested-plug');
    writeSkill(nestedPlugSkill, 'nested-plug', 'Nested plugin skill.\n');
    const nestedCustSkill = path.join(packDir, 'openclaw-custodian', 'nested-cust');
    writeSkill(nestedCustSkill, 'nested-cust', 'Nested custodian skill.\n');
    hNested.setExtraDirs([packDir]);
    const metaNested = readJson(hNested.metaPath);
    metaNested.skillsByAgent = {
      main: [
        { name: 'real-extra', source: 'openclaw-extra' },
        { name: 'nested-plug', source: 'openclaw-extra' },
        { name: 'nested-cust', source: 'openclaw-extra' },
      ],
    };
    metaNested.skillsInfo = {
      'nested-plug': { name: 'nested-plug', source: 'openclaw-extra', baseDir: nestedPlugSkill },
      'nested-cust': { name: 'nested-cust', source: 'openclaw-custodian', baseDir: nestedCustSkill },
    };
    fs.writeFileSync(hNested.metaPath, JSON.stringify(metaNested, null, 2));
    const rNested = saveHost(hNested.paths, hNested.env);
    expect(rNested.exit_code).toBe(0);
    expect(rNested.saved.map((s) => s.name)).toEqual(['real-extra']);
    const nestedLog = fs.readFileSync(hNested.ocLog, 'utf8');
    expect(nestedLog).toContain('skills info nested-plug');
    expect(nestedLog).toContain('skills info nested-cust');
    expect(nestedLog).not.toContain('skills info real-extra');
    const nestedSkipped = Object.fromEntries((readHostRoots(hNested.paths).doc.skipped_openclaw ?? []).map((s) => [s.name, s.kind]));
    expect(nestedSkipped['nested-plug']).toBe('plugin');
    expect(nestedSkipped['nested-cust']).toBe('custodian');

    // 3) Late skills info failure or 64-probe cap
    //    reconciles extra candidates' quarantined flags consistently with inventory_failed: true.
    const hLateFail = makeInstallableHost('f12b13-late-inv-fail');
    const extraLate = path.join(hLateFail.root, 'extra-late');
    writeSkill(path.join(extraLate, 'late-sk'), 'late-sk', 'Should be quarantined on probe fail.\n');
    hLateFail.setExtraDirs([extraLate, path.join(hLateFail.wsMain, 'skills')]);
    const metaLate = readJson(hLateFail.metaPath);
    metaLate.skillsByAgent = { main: [{ name: 'missing-info-skill', source: 'openclaw-extra' }] };
    metaLate.skillsInfo = {};
    fs.writeFileSync(hLateFail.metaPath, JSON.stringify(metaLate, null, 2));
    const refLate = refreshHostRoots(hLateFail.paths, hLateFail.env);
    expect(refLate.ok).toBe(true);
    expect(refLate.doc.inventory_failed).toBe(true);
    const lateExtraRoot = refLate.doc.roots.find((r) => r.path === extraLate);
    const lateDedupRoot = refLate.doc.roots.find((r) => r.path === path.join(hLateFail.wsMain, 'skills'));
    expect(lateExtraRoot?.quarantined).toBe(true);
    expect(lateExtraRoot?.quarantine_reason).toContain('inventory failed');
    expect(lateDedupRoot?.quarantined).toBe(true);
    const saveLate = saveHost(hLateFail.paths, hLateFail.env);
    expect(saveLate.quarantined_roots.some((q) => q.label === lateExtraRoot.label)).toBe(true);
    expect(saveLate.saved.some((s) => s.name === 'late-sk')).toBe(false);

    // 64-probe cap also quarantines extra roots
    const hCapExtra = makeInstallableHost('f12b13-cap64-quar');
    const extraCapDir = path.join(hCapExtra.root, 'extra-cap');
    writeSkill(path.join(extraCapDir, 'cap-sk'), 'cap-sk', 'Quarantined on 64-probe cap.\n');
    hCapExtra.setExtraDirs([extraCapDir]);
    const capSkills = [];
    const capInfo = {};
    for (let i = 0; i < 66; i++) {
      const nm = 'cap-plug-' + String(i).padStart(2, '0');
      capSkills.push({ name: nm, source: 'openclaw-extra' });
      capInfo[nm] = { name: nm, source: 'openclaw-extra', baseDir: path.join(hCapExtra.stateDir, 'plugin-skills', nm) };
    }
    const metaCap = readJson(hCapExtra.metaPath);
    metaCap.skillsByAgent = { main: capSkills };
    metaCap.skillsInfo = capInfo;
    fs.writeFileSync(hCapExtra.metaPath, JSON.stringify(metaCap, null, 2));
    const refCap = refreshHostRoots(hCapExtra.paths, hCapExtra.env);
    expect(refCap.ok).toBe(true);
    expect(refCap.doc.inventory_failed).toBe(true);
    expect(refCap.doc.roots.find((r) => r.path === extraCapDir)?.quarantined).toBe(true);

    // 4) Depth-0 extra skill excludes nested custodian-skills and plugin subdirs in capture, preview, and diff
    const hDepth0Nested = makeInstallableHost('f12b13-depth0-nested-excl');
    const depth0Root = path.join(hDepth0Nested.root, 'depth0-extra');
    writeSkill(depth0Root, 'solo-root', 'Depth-0 extra skill.\n', {
      'scripts/helper.sh': '#!/bin/sh\necho ok\n',
      'custodian-skills/private.txt': 'custodian-only content\n',
      'sub-plugin/openclaw.plugin.json': JSON.stringify({ name: 'sub-plugin' }),
      'sub-plugin/skills/inner/SKILL.md': '---\nname: inner\n---\nInner plugin.\n',
    });
    hDepth0Nested.setExtraDirs([depth0Root]);
    expect(install(hDepth0Nested.src, ['--harness', 'openclaw', '--yes'], hDepth0Nested.env).status).toBe(0);
    const d0Tree = git(hDepth0Nested.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF, 'host/extra-1/_root').trim().split('\n');
    expect(d0Tree).toEqual(['host/extra-1/_root/SKILL.md', 'host/extra-1/_root/scripts/helper.sh']);
    const prevD0 = previewHost(hDepth0Nested.paths, hDepth0Nested.env);
    expect(prevD0.exit_code).toBe(0);
    expect(prevD0.unchanged).toEqual(['host/extra-1/_root']);
    const diffD0 = mineJson(hDepth0Nested.env, 'diff', 'host/extra-1/_root');
    expect(diffD0.status, diffD0.stderr).toBe(0);
    expect(diffD0.json.patch).toBe('');

    // If the recorded depth-0 extra root itself later acquires openclaw.plugin.json (same inode),
    // live diff and keep-local discovery both treat the root as excluded rather than reading its live files.
    fs.writeFileSync(path.join(depth0Root, 'openclaw.plugin.json'), JSON.stringify({ name: 'now-a-plugin' }));
    fs.writeFileSync(path.join(depth0Root, 'SKILL.md'), '---\nname: solo-root\ndescription: Plugin secret.\n---\n\nPLUGIN_ONLY_LIVE_TEXT\n');
    const diffNowPlugin = mineJson(hDepth0Nested.env, 'diff', 'host/extra-1/_root');
    expect(diffNowPlugin.status, diffNowPlugin.stderr).toBe(0);
    expect(diffNowPlugin.json.patch).not.toContain('PLUGIN_ONLY_LIVE_TEXT');
    const keepNowPlugin = mineJson(hDepth0Nested.env, 'keep-local', 'host/extra-1/_root');
    expect(keepNowPlugin.status).not.toBe(0);

    // 5) collectHostCandidateKeys and resolveHostNameFromLiveAndRecords thread caller env for OpenClaw package exclusion
    const hEnvMatch = makeInstallableHost('f12b13-env-thread');
    const envPkgRoot = path.join(hEnvMatch.root, 'custom-extra-pkg');
    fs.mkdirSync(envPkgRoot, { recursive: true });
    fs.writeFileSync(path.join(envPkgRoot, 'package.json'), JSON.stringify({ name: 'openclaw', version: '2026.12.1' }));
    const envShimReal = path.join(hEnvMatch.root, 'env-oc-real.sh');
    const envOcBin = path.join(hEnvMatch.env.PATH.split(':')[0], 'openclaw');
    fs.renameSync(envOcBin, envShimReal);
    const envPkgBin = path.join(envPkgRoot, 'openclaw.mjs');
    fs.writeFileSync(envPkgBin, '#!/bin/sh\nexec ' + JSON.stringify(envShimReal) + ' "$@"\n', { mode: 0o755 });
    fs.symlinkSync(envPkgBin, envOcBin);
    const envExtraParent = path.join(hEnvMatch.root, 'env-extra-holder');
    const envPlugDir = path.join(envPkgRoot, 'dist', 'extensions', 'ext-env', 'skills', 'env-plug-skill');
    writeSkill(envPlugDir, 'env-plug-skill', 'Inside package dist/extensions.\n');
    writeSkill(path.join(envExtraParent, 'keep-me'), 'keep-me', 'Regular skill.\n');
    const envRootsDoc = {
      schema: 1,
      roots_policy_gen: ROOTS_POLICY_GEN,
      setup: { state_dir: hEnvMatch.stateDir },
      excluded_bases: [],
      roots: [
        {
          label: 'extra-1',
          kind: 'extra',
          path: envPkgRoot,
          real: fs.realpathSync(envPkgRoot),
          exists: true,
          is_symlink: false,
          quarantined: false,
          unreadable: false,
          dev: String(fs.lstatSync(envPkgRoot, { bigint: true }).dev),
          ino: String(fs.lstatSync(envPkgRoot, { bigint: true }).ino),
        },
        {
          label: 'extra-2',
          kind: 'extra',
          path: envExtraParent,
          real: fs.realpathSync(envExtraParent),
          exists: true,
          is_symlink: false,
          quarantined: false,
          unreadable: false,
          dev: String(fs.lstatSync(envExtraParent, { bigint: true }).dev),
          ino: String(fs.lstatSync(envExtraParent, { bigint: true }).ino),
        },
      ],
    };
    // With caller env (where openclaw resolves inside envPkgRoot), dist/extensions skill is excluded;
    // with process.env (where openclaw does NOT point to envPkgRoot), it would not be excluded by pkgRoot.
    const candsWithEnv = collectHostCandidateKeys(hEnvMatch.paths, { rootsDoc: envRootsDoc, env: hEnvMatch.env });
    expect(candsWithEnv).toContain('host/extra-2/keep-me');
    expect(candsWithEnv.some((k) => k.includes('env-plug-skill'))).toBe(false);
    const resolvedWithEnv = resolveHostNameFromLiveAndRecords(envRootsDoc, 'env-plug-skill', { env: hEnvMatch.env });
    expect(resolvedWithEnv).toEqual([]);
    const resolvedKeep = resolveHostNameFromLiveAndRecords(envRootsDoc, 'keep-me', { env: hEnvMatch.env });
    expect(resolvedKeep).toEqual(['host/extra-2/keep-me']);


    // 6) gskills mine link --load symlinks in gskills' own skills folder count as owned names, and a stray
    //    file under <stateDir>/plugin-skills is not a plugin alias, so neither costs a skills info call
    //    (a linked skill holding its own .git folder included)
    //    and a missing skills info answer cannot quarantine the extra roots.
    const hLink = makeInstallableHost('f12b13-link-load-owned');
    const linkSrc = path.join(hLink.root, 'linked-src');
    fs.mkdirSync(hLink.paths.skills, { recursive: true });
    for (const nm of ['linked-a', 'linked-b', 'linked-repo']) {
      writeSkill(path.join(linkSrc, nm), nm, 'Linked ' + nm + '.\n');
      fs.symlinkSync(path.join(linkSrc, nm), path.join(hLink.paths.skills, nm));
    }
    // A linked skill that is its own git repository is still an owned name.
    fs.mkdirSync(path.join(linkSrc, 'linked-repo', '.git'));
    fs.mkdirSync(path.join(hLink.stateDir, 'plugin-skills'), { recursive: true });
    fs.writeFileSync(path.join(hLink.stateDir, 'plugin-skills', 'linked-b'), 'a stray file, not a plugin alias\n');
    const linkExtra = path.join(hLink.root, 'link-extra');
    writeSkill(path.join(linkExtra, 'extra-sk'), 'extra-sk', 'Extra skill.\n');
    hLink.setExtraDirs([linkExtra]);
    const metaLink = readJson(hLink.metaPath);
    metaLink.skillsByAgent = {
      main: [
        { name: 'linked-a', source: 'openclaw-extra' },
        { name: 'linked-b', source: 'openclaw-extra' },
        { name: 'linked-repo', source: 'openclaw-extra' },
        { name: 'extra-sk', source: 'openclaw-extra' },
      ],
    };
    metaLink.skillsInfo = {};
    fs.writeFileSync(hLink.metaPath, JSON.stringify(metaLink, null, 2));
    const refLink = refreshHostRoots(hLink.paths, hLink.env);
    expect(refLink.ok).toBe(true);
    expect(refLink.doc.inventory_failed).toBe(false);
    expect(Boolean(refLink.doc.roots.find((r) => r.path === linkExtra)?.quarantined)).toBe(false);
    const linkLog = fs.existsSync(hLink.ocLog) ? fs.readFileSync(hLink.ocLog, 'utf8') : '';
    expect(linkLog).not.toContain('skills info linked-a');
    expect(linkLog).not.toContain('skills info linked-b');
    expect(linkLog).not.toContain('skills info linked-repo');

    // 7) A symbolic link alias whose path holds custodian-skills is skipped, but the real folder behind
    //    it is never recorded as an excluded base, so the operator's own skill is still captured.
    const hCustAlias = makeInstallableHost('f12b13-cust-alias');
    const custExtra = path.join(hCustAlias.root, 'cust-extra');
    const custRealSkill = path.join(custExtra, 'real-sk');
    writeSkill(custRealSkill, 'real-sk', 'Operator skill behind an alias.\n');
    const custElsewhere = path.join(hCustAlias.root, 'elsewhere', 'probe-sk');
    writeSkill(custElsewhere, 'probe-sk', 'Reached only through an alias.\n');
    const custAliasDir = path.join(hCustAlias.root, 'custodian-skills');
    fs.mkdirSync(custAliasDir, { recursive: true });
    fs.symlinkSync(custRealSkill, path.join(custAliasDir, 'real-sk'));
    fs.symlinkSync(custElsewhere, path.join(custAliasDir, 'probe-sk'));
    hCustAlias.setExtraDirs([custExtra]);
    const metaCust = readJson(hCustAlias.metaPath);
    metaCust.skillsByAgent = {
      main: [
        { name: 'real-sk', source: 'openclaw-extra', baseDir: path.join(custAliasDir, 'real-sk') },
        { name: 'probe-sk', source: 'openclaw-extra' },
      ],
    };
    metaCust.skillsInfo = {
      'probe-sk': { name: 'probe-sk', source: 'openclaw-extra', baseDir: path.join(custAliasDir, 'probe-sk') },
    };
    fs.writeFileSync(hCustAlias.metaPath, JSON.stringify(metaCust, null, 2));
    const rCust = saveHost(hCustAlias.paths, hCustAlias.env);
    expect(rCust.exit_code).toBe(0);
    expect(rCust.saved.map((s) => s.name)).toEqual(['real-sk']);
    const custDoc = readHostRoots(hCustAlias.paths).doc;
    expect(custDoc.excluded_bases).not.toContain(fs.realpathSync(custRealSkill));
    expect(custDoc.excluded_bases).not.toContain(fs.realpathSync(custElsewhere));
    expect(custDoc.skipped_openclaw.find((s) => s.name === 'probe-sk')?.kind).toBe('custodian');

    // 8) A live folder inside a recorded excluded base is absent for diff, the same as for capture.
    const hDiffExcl = makeInstallableHost('f12b13-diff-excl-base');
    const diffExtra = path.join(hDiffExcl.root, 'diff-extra');
    const diffLater = path.join(diffExtra, 'later-sk');
    writeSkill(diffLater, 'later-sk', 'Captured before the folder became excluded.\n');
    hDiffExcl.setExtraDirs([diffExtra]);
    expect(install(hDiffExcl.src, ['--harness', 'openclaw', '--yes'], hDiffExcl.env).status).toBe(0);
    expect(git(hDiffExcl.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF, 'host/extra-1/later-sk').trim()).toBe('host/extra-1/later-sk/SKILL.md');
    const metaDiffExcl = readJson(hDiffExcl.metaPath);
    metaDiffExcl.skillsByAgent = { main: [{ name: 'later-sk', source: 'openclaw-bundled', bundled: true, baseDir: diffLater }] };
    fs.writeFileSync(hDiffExcl.metaPath, JSON.stringify(metaDiffExcl, null, 2));
    const refDiffExcl = refreshHostRoots(hDiffExcl.paths, hDiffExcl.env);
    expect(refDiffExcl.ok).toBe(true);
    expect(refDiffExcl.doc.excluded_bases).toContain(fs.realpathSync(diffLater));
    fs.writeFileSync(path.join(diffLater, 'SKILL.md'), '---\nname: later-sk\n---\n\nEXCLUDED_BASE_LIVE_TEXT\n');
    const diffExcl = mineJson(hDiffExcl.env, 'diff', 'host/extra-1/later-sk');
    expect(diffExcl.status, diffExcl.stderr).toBe(0);
    expect(diffExcl.json.patch).not.toContain('EXCLUDED_BASE_LIVE_TEXT');

    // 9) A plugin skill reached through <stateDir>/extensions/<plugin>/skills/<name>, or grouped under
    //    <stateDir>/plugin-skills/<plugin>/<name>, still gets its skills info call when an owned skill
    //    has the same name, so it is reported as a plugin and its folder is excluded.
    const hExtAlias = makeInstallableHost('f12b13-ext-alias-names');
    const extOwned = path.join(hExtAlias.root, 'own-extra');
    writeSkill(path.join(extOwned, 'post-msg'), 'post-msg', 'Operator skill named like a plugin skill.\n');
    writeSkill(path.join(extOwned, 'group-sk'), 'group-sk', 'Operator skill named like a grouped plugin skill.\n');
    writeSkill(path.join(extOwned, 'plain-sk'), 'plain-sk', 'Operator skill with no plugin twin.\n');
    const extPluginSkill = path.join(hExtAlias.stateDir, 'extensions', 'slack', 'skills', 'post-msg');
    writeSkill(extPluginSkill, 'post-msg', 'Plugin skill.\n');
    const groupedPluginSkill = path.join(hExtAlias.stateDir, 'plugin-skills', 'grouped', 'group-sk');
    writeSkill(groupedPluginSkill, 'group-sk', 'Grouped plugin skill.\n');
    hExtAlias.setExtraDirs([extOwned]);
    const metaExtAlias = readJson(hExtAlias.metaPath);
    metaExtAlias.skillsByAgent = {
      main: [
        { name: 'post-msg', source: 'openclaw-extra' },
        { name: 'group-sk', source: 'openclaw-extra' },
        { name: 'plain-sk', source: 'openclaw-extra' },
      ],
    };
    metaExtAlias.skillsInfo = {
      'post-msg': { name: 'post-msg', source: 'openclaw-extra', baseDir: extPluginSkill },
      'group-sk': { name: 'group-sk', source: 'openclaw-extra', baseDir: groupedPluginSkill },
    };
    fs.writeFileSync(hExtAlias.metaPath, JSON.stringify(metaExtAlias, null, 2));
    const refExtAlias = refreshHostRoots(hExtAlias.paths, hExtAlias.env);
    expect(refExtAlias.ok).toBe(true);
    const extAliasLog = fs.readFileSync(hExtAlias.ocLog, 'utf8');
    expect(extAliasLog).toContain('skills info post-msg');
    expect(extAliasLog).toContain('skills info group-sk');
    expect(extAliasLog).not.toContain('skills info plain-sk');
    const extAliasSkipped = Object.fromEntries((refExtAlias.doc.skipped_openclaw ?? []).map((s) => [s.name, s.kind]));
    expect(extAliasSkipped['post-msg']).toBe('plugin');
    expect(extAliasSkipped['group-sk']).toBe('plugin');
    expect(refExtAlias.doc.excluded_bases).toContain(fs.realpathSync(extPluginSkill));
    expect(refExtAlias.doc.excluded_bases).toContain(fs.realpathSync(groupedPluginSkill));

    // 10) A plugin-skills alias that points into another OpenClaw package than the one openclaw on PATH
    //     belongs to is still classified as a plugin.
    const hTwoPkg = makeInstallableHost('f12b13-two-pkg-roots');
    const cliPkg = path.join(hTwoPkg.root, 'node_modules', '@openclaw', 'cli');
    fs.mkdirSync(cliPkg, { recursive: true });
    fs.writeFileSync(path.join(cliPkg, 'package.json'), JSON.stringify({ name: '@openclaw/cli', version: '2026.12.1' }));
    const twoPkgShim = path.join(hTwoPkg.root, 'openclaw-real-shim.sh');
    const twoPkgBin = path.join(hTwoPkg.env.PATH.split(':')[0], 'openclaw');
    fs.renameSync(twoPkgBin, twoPkgShim);
    const cliEntry = path.join(cliPkg, 'openclaw.mjs');
    fs.writeFileSync(cliEntry, '#!/bin/sh\nexec ' + JSON.stringify(twoPkgShim) + ' "$@"\n', { mode: 0o755 });
    fs.symlinkSync(cliEntry, twoPkgBin);
    const otherPkg = path.join(hTwoPkg.root, 'other-pkg', 'openclaw');
    fs.mkdirSync(otherPkg, { recursive: true });
    fs.writeFileSync(path.join(otherPkg, 'package.json'), JSON.stringify({ name: 'openclaw', version: '2026.12.1' }));
    const otherPkgSkill = path.join(otherPkg, 'dist', 'extensions', 'browser', 'skills', 'browser-automation');
    writeSkill(otherPkgSkill, 'browser-automation', 'Plugin skill in another package.\n');
    fs.mkdirSync(path.join(hTwoPkg.stateDir, 'plugin-skills'), { recursive: true });
    const twoPkgAlias = path.join(hTwoPkg.stateDir, 'plugin-skills', 'browser-automation');
    fs.symlinkSync(otherPkgSkill, twoPkgAlias);
    const metaTwoPkg = readJson(hTwoPkg.metaPath);
    metaTwoPkg.skillsByAgent = { main: [{ name: 'browser-automation', source: 'openclaw-extra', bundled: false }] };
    metaTwoPkg.skillsInfo = { 'browser-automation': { name: 'browser-automation', source: 'openclaw-extra', bundled: false, baseDir: twoPkgAlias } };
    fs.writeFileSync(hTwoPkg.metaPath, JSON.stringify(metaTwoPkg, null, 2));
    const refTwoPkg = refreshHostRoots(hTwoPkg.paths, hTwoPkg.env);
    expect(refTwoPkg.ok).toBe(true);
    expect(refTwoPkg.doc.skipped_openclaw.find((s) => s.name === 'browser-automation')?.kind).toBe('plugin');

    // 11) An extra root that sits inside an excluded base is not captured, even as a top-level skill.
    const hD0Excl = makeInstallableHost('f12b13-depth0-excl-base');
    const d0ExclRoot = path.join(hD0Excl.root, 'holder', 'd0-excl');
    writeSkill(d0ExclRoot, 'solo-excl', 'Top-level skill inside an excluded base.\n');
    const d0ExclSt = fs.lstatSync(d0ExclRoot, { bigint: true });
    const d0ExclRec = { label: 'extra-1', kind: 'extra', path: d0ExclRoot, real: fs.realpathSync(d0ExclRoot), dev: String(d0ExclSt.dev), ino: String(d0ExclSt.ino) };
    const d0ExclOpts = { stateDir: hD0Excl.stateDir, env: hD0Excl.env };
    const d0Keys = (bases) => discoverSkillsInRoot(d0ExclRec, new Set(), new Set(), new Set(bases), null, null, d0ExclOpts).discovered.map((s) => s.key);
    expect(d0Keys([])).toEqual(['host/extra-1/_root']);
    expect(d0Keys([fs.realpathSync(d0ExclRoot)])).toEqual([]);
    expect(d0Keys([fs.realpathSync(path.join(hD0Excl.root, 'holder'))])).toEqual([]);

    // 12) Skills in an extra root that are each their own git repository are owned names, so 65 of
    //     them cost no skills info call and stay under the limit of 64 calls.
    const hRepos = makeInstallableHost('f12b13-repo-skills');
    const reposRoot = path.join(hRepos.root, 'repo-skills');
    const repoRows = [];
    for (let i = 0; i < 65; i++) {
      const nm = 'repo-sk-' + String(i).padStart(2, '0');
      writeSkill(path.join(reposRoot, nm), nm, 'Repo skill ' + nm + '.\n');
      fs.mkdirSync(path.join(reposRoot, nm, '.git'));
      repoRows.push({ name: nm, source: 'openclaw-extra' });
    }
    hRepos.setExtraDirs([reposRoot]);
    const metaRepos = readJson(hRepos.metaPath);
    metaRepos.skillsByAgent = { main: repoRows };
    fs.writeFileSync(hRepos.metaPath, JSON.stringify(metaRepos, null, 2));
    const refRepos = refreshHostRoots(hRepos.paths, hRepos.env);
    expect(refRepos.ok).toBe(true);
    expect(refRepos.doc.inventory_failed).toBe(false);
    expect(fs.readFileSync(hRepos.ocLog, 'utf8')).not.toContain('skills info');

    // 13) A symbolic link under extensions/, plugins/ or below a plugin's folder in plugin-skills/ that
    //     points at an operator's own skill is not followed, so the skill stays an owned name and costs
    //     no skills info call. A link placed directly inside plugin-skills/ still gets the call.
    for (const [mode, expectProbe] of [['extensions', false], ['plugins', false], ['nested', false], ['direct', true]]) {
      const hOwnLink = makeInstallableHost('f12b13-own-link-' + mode);
      const ownLinkRoot = path.join(hOwnLink.root, 'own-extra');
      writeSkill(path.join(ownLinkRoot, 'my-sk'), 'my-sk', 'Operator skill.\n');
      const ownLinkAt = {
        extensions: path.join(hOwnLink.stateDir, 'extensions', 'my-sk'),
        plugins: path.join(hOwnLink.stateDir, 'plugins', 'grp', 'my-sk'),
        nested: path.join(hOwnLink.stateDir, 'plugin-skills', 'grp', 'my-sk'),
        direct: path.join(hOwnLink.stateDir, 'plugin-skills', 'my-sk'),
      }[mode];
      fs.mkdirSync(path.dirname(ownLinkAt), { recursive: true });
      fs.symlinkSync(path.join(ownLinkRoot, 'my-sk'), ownLinkAt);
      hOwnLink.setExtraDirs([ownLinkRoot]);
      const metaOwnLink = readJson(hOwnLink.metaPath);
      metaOwnLink.skillsByAgent = { main: [{ name: 'my-sk', source: 'openclaw-extra' }] };
      fs.writeFileSync(hOwnLink.metaPath, JSON.stringify(metaOwnLink, null, 2));
      const refOwnLink = refreshHostRoots(hOwnLink.paths, hOwnLink.env);
      expect(refOwnLink.ok).toBe(true);
      expect(fs.readFileSync(hOwnLink.ocLog, 'utf8').includes('skills info my-sk'), mode).toBe(expectProbe);
      expect(refOwnLink.doc.inventory_failed, mode).toBe(expectProbe);
    }
  });
});

