import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  HOST_REF,
  HOST_RECORDS,
  hostKeepLocalFile,
  hostRootsFile,
  redactHostFilePath,
} from '../../lib/install/mine-host.mjs';
import {
  dirDigest,
  hostRestoreOpsDir,
  inspectPendingHostRestoreOps,
  PARKED_SKILL_MD,
  STAGED_SKILL_MD,
} from '../../lib/install/mine-host-restore.mjs';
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
  "  console.log(JSON.stringify({ skills: data.skillsByAgent?.[id] ?? [] }));",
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

const GATEWAY_SHIM = [
  "import fs from 'node:fs';",
  "const data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));",
  "if (!Array.isArray(data.gatewaySkills)) process.exit(0);",
  "console.log(JSON.stringify({ skills: data.gatewaySkills }));",
].join('\n') + '\n';

function makeHost(label, { extraDirs = undefined, secondWorkspace = false, homeSubdir = null, gskillsUnderHome = false, gskillsCustomPath = null } = {}) {
  const root = testDir('oc-restore-' + label);
  const userHome = homeSubdir ? path.join(root, 'home', homeSubdir) : path.join(root, 'home');
  fs.mkdirSync(userHome, { recursive: true });

  const stateDir = path.join(root, 'oc-state');
  const wsMain = path.join(root, 'ws-main');
  fs.mkdirSync(path.join(stateDir, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(wsMain, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(wsMain, '.agents', 'skills'), { recursive: true });

  const wsSecond = secondWorkspace ? path.join(root, 'ws-second') : null;
  if (wsSecond) {
    fs.mkdirSync(path.join(wsSecond, 'skills'), { recursive: true });
  }

  const configPath = path.join(stateDir, 'openclaw.json');
  const agentsCfg = {
    entries: {
      main: { workspace: wsMain },
      ...(wsSecond ? { second: { workspace: wsSecond } } : {}),
    },
  };
  const roster = [{ id: 'main', isDefault: true }, ...(wsSecond ? [{ id: 'second' }] : [])];
  fs.writeFileSync(configPath, JSON.stringify({
    agents: agentsCfg,
    ...(extraDirs !== undefined ? { skills: { load: { extraDirs } } } : {}),
  }, null, 2));

  const metaPath = path.join(root, 'oc-meta.json');
  fs.writeFileSync(metaPath, JSON.stringify({ fail: false, roster, agents: agentsCfg, skillsByAgent: {} }, null, 2));
  fs.writeFileSync(path.join(root, 'config-shim.mjs'), CONFIG_SHIM);
  fs.writeFileSync(path.join(root, 'skills-shim.mjs'), SKILLS_SHIM);
  fs.writeFileSync(path.join(root, 'agents-shim.mjs'), AGENTS_SHIM);
  fs.writeFileSync(path.join(root, 'gateway-shim.mjs'), GATEWAY_SHIM);
  if (extraDirs !== undefined) fs.writeFileSync(path.join(root, 'extra-dirs.json'), JSON.stringify(extraDirs));

  const scripts = {
    openclaw: [
      '[ "$1" = --version ] && { echo "OpenClaw 2026.11.4 (test)"; exit 0; }',
      'case "$1 $3" in "config skills.load.extraDirs") exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(root, 'config-shim.mjs')) + ' ' + JSON.stringify(root) + ' "$@";; esac',
      '[ "$1" = skills ] && exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(root, 'skills-shim.mjs')) + ' ' + JSON.stringify(root) + ' "$@"',
      '[ "$1 $2 $3" = "config get agents" ] && exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(root, 'agents-shim.mjs')) + ' ' + JSON.stringify(metaPath) + ' cfg',
      '[ "$1 $2" = "agents list" ] && exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(root, 'agents-shim.mjs')) + ' ' + JSON.stringify(metaPath),
      '[ "$1 $2 $3" = "gateway call skills.status" ] && exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(root, 'gateway-shim.mjs')) + ' ' + JSON.stringify(metaPath),
      'exit 0',
    ].join('\n'),
    gbrain: [
      '[ "$1" = --version ] && { echo "gbrain ' + FLOOR + '"; exit 0; }',
      '[ "$1" = config ] && [ "$2" = get ] && exit 1',
      'exit 0',
    ].join('\n'),
  };

  const bunOnly = path.join(root, 'bun-only');
  fs.mkdirSync(bunOnly, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bunOnly, 'bun'));
  const gskillsHome = gskillsCustomPath ?? (typeof gskillsUnderHome === 'string' ? path.join(userHome, gskillsUnderHome) : (gskillsUnderHome ? path.join(userHome, '.gskills') : path.join(root, 'gskills-home')));
  const env = makeEnv(root, {
    HOME: userHome,
    PATH: shimBin(root, scripts) + ':' + bunOnly + ':/usr/bin:/bin',
    GSKILLS_HOME: gskillsHome,
    OPENCLAW_STATE_DIR: stateDir,
    GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR: '',
  });
  const src = makeSource(root, 'skills-v1');
  const inst = install(src, ['--harness', 'openclaw', '--yes'], env);
  expect(inst.status, inst.out).toBe(0);
  return { root, userHome, stateDir, configPath, wsMain, wsSecond, env, paths: gskillsPaths(env), src };
}

const mineRun = (env, ...args) => run(bun(), [CLI, 'mine', ...args], env);
const mineJson = (env, ...args) => {
  const r = mineRun(env, ...args, '--json');
  return { ...r, json: r.status === 0 ? JSON.parse(r.stdout) : null, error: r.status !== 0 ? jsonError(r) : null };
};
const runSh = (scriptPath, args = [], env = process.env) =>
  spawnSync('/bin/sh', [scriptPath, ...args], { encoding: 'utf8', env });

function countSkillMdUnder(dir) {
  let count = 0;
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name === 'SKILL.md') count++;
    }
  };
  walk(dir);
  return count;
}

function snapshotHost(h) {
  const out = {
    state: snapshot(h.stateDir),
    wsMain: snapshot(h.wsMain),
  };
  if (h.wsSecond) out.wsSecond = snapshot(h.wsSecond);
  return JSON.stringify(out);
}

function setPastTimes(dir, msAgo = 10_000) {
  const t = new Date(Date.now() - msAgo);
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else fs.utimesSync(full, t, t);
    }
  };
  walk(dir);
}

describe('OpenClaw host restore, checked put-back, recovery, and keep-local (Stage 2 PR 12b-1)', () => {
  test('restore writes to restored/ leaving host folders byte-identical; put-back carries over deps, removes extra files, checks live/root changes, and checked undo refuses after edit & is idempotent', () => {
    const h = makeHost('restore-main');
    const skillDir = path.join(h.wsMain, 'skills', 'alpha');
    writeSkill(skillDir, 'alpha', 'Version 1 body.\n', {
      'helper.sh': '#!/bin/sh\necho v1\n',
      'notes.txt': 'v1 notes\n',
    });
    fs.chmodSync(path.join(skillDir, 'helper.sh'), 0o755);
    setPastTimes(skillDir);

    const s1 = mineJson(h.env, 'save');
    expect(s1.status).toBe(0);
    const v1 = s1.json.host.commit;
    expect(v1).toBeTruthy();

    // Edit to v2, add extra file + dependency folders (with symlink inside node_modules/.bin)
    writeSkill(skillDir, 'alpha', 'Version 2 body.\n', {
      'helper.sh': '#!/bin/sh\necho v2\n',
      'extra-only-in-v2.txt': 'should vanish on put-back\n',
      'node_modules/tiny/index.js': 'module.exports = 42;\n',
      '.venv/bin/python': '#!/bin/sh\n',
    });
    fs.mkdirSync(path.join(skillDir, 'node_modules', '.bin'), { recursive: true });
    fs.symlinkSync('../tiny/index.js', path.join(skillDir, 'node_modules', '.bin', 'tiny'));
    setPastTimes(skillDir);
    expect(mineJson(h.env, 'save').status).toBe(0);

    const hostSnapBefore = snapshotHost(h);

    // Run restore in human mode by frontmatter name -> must echo full host/<label>/<path> first!
    const rHuman = mineRun(h.env, 'restore', 'alpha', v1.slice(0, 12));
    expect(rHuman.status, rHuman.out).toBe(0);
    const humanLines = rHuman.stdout.trim().split('\n');
    expect(humanLines[0]).toBe('Target: host/workspace-1/alpha');
    expect(rHuman.stdout).toContain('status: archive-only');
    expect(rHuman.stdout).toContain('node_modules');
    expect(rHuman.stdout).toContain('.venv');
    // gskills itself wrote NOTHING inside OpenClaw folders!
    expect(snapshotHost(h)).toBe(hostSnapBefore);

    // Run restore in JSON mode for structured inspection
    const rJson = mineJson(h.env, 'restore', 'host/workspace-1/alpha', v1);
    expect(rJson.status, rJson.out).toBe(0);
    expect(rJson.json.resolved_path).toBe('host/workspace-1/alpha');
    expect(rJson.json.status).toBe('archive-only');
    expect(rJson.json.ready).toBe(false);
    expect(rJson.json.post_putback_status).toBe('ready');
    expect(rJson.json.live_untouched).toBe(true);
    expect(rJson.json.live_dependency_dirs).toEqual(['.venv', 'node_modules']);
    expect(rJson.json.carried_dependency_dirs).toEqual(['.venv', 'node_modules']);
    expect(fs.existsSync(path.join(rJson.json.archive_dir, 'SKILL.md'))).toBe(true);
    expect(snapshotHost(h)).toBe(hostSnapBefore);

    // 1) Mutate live folder after restore -> put-back MUST refuse with GSKILLS_MINE_HOST_LIVE_CHANGED
    fs.writeFileSync(path.join(skillDir, 'unplanned.txt'), 'intervening edit\n');
    const refusedLive = runSh(rJson.json.putback_script);
    expect(refusedLive.status).not.toBe(0);
    expect(refusedLive.stderr).toContain('GSKILLS_MINE_HOST_LIVE_CHANGED');
    expect(fs.existsSync(path.join(skillDir, 'unplanned.txt'))).toBe(true);
    expect(fs.existsSync(rJson.json.backup_dir)).toBe(false);
    fs.rmSync(path.join(skillDir, 'unplanned.txt'));

    // 2) Replace root directory (different inode, same path & files) -> put-back MUST refuse with GSKILLS_MINE_HOST_LIVE_CHANGED
    const rootSkillsDir = path.join(h.wsMain, 'skills');
    const tmpSwap = path.join(h.wsMain, 'skills-inode-copy');
    fs.cpSync(rootSkillsDir, tmpSwap, { recursive: true, verbatimSymlinks: true });
    const origBackup = path.join(h.wsMain, 'skills-orig-inode');
    fs.renameSync(rootSkillsDir, origBackup);
    fs.renameSync(tmpSwap, rootSkillsDir);
    const refusedRoot = runSh(rJson.json.putback_script);
    expect(refusedRoot.status).not.toBe(0);
    expect(refusedRoot.stderr).toContain('GSKILLS_MINE_HOST_LIVE_CHANGED');
    // Restore original root inode so recorded identity matches again
    fs.rmSync(rootSkillsDir, { recursive: true, force: true });
    fs.renameSync(origBackup, rootSkillsDir);

    // 3) Run put-back cleanly -> live matches v1 byte-for-byte + carried deps, extra file removed!
    const beforeLiveDigest = dirDigest(skillDir);
    const pb = runSh(rJson.json.putback_script);
    expect(pb.status, pb.stderr).toBe(0);
    expect(pb.stdout).toContain('status: ready');
    expect(pb.stdout).toContain(rJson.json.undo_script);
    expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toContain('Version 1 body.');
    expect(fs.readFileSync(path.join(skillDir, 'notes.txt'), 'utf8')).toBe('v1 notes\n');
    expect((fs.statSync(path.join(skillDir, 'helper.sh')).mode & 0o111) !== 0).toBe(true);
    expect(fs.existsSync(path.join(skillDir, 'extra-only-in-v2.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(skillDir, 'node_modules', 'tiny', 'index.js'), 'utf8')).toBe('module.exports = 42;\n');
    expect(fs.lstatSync(path.join(skillDir, 'node_modules', '.bin', 'tiny')).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(path.join(skillDir, 'node_modules', '.bin', 'tiny'))).toBe('../tiny/index.js');
    expect(fs.existsSync(path.join(skillDir, '.venv', 'bin', 'python'))).toBe(true);
    expect(countSkillMdUnder(rootSkillsDir)).toBe(1);
    expect(dirDigest(rJson.json.backup_dir)).toBe(beforeLiveDigest);
    expect(inspectPendingHostRestoreOps(h.paths)).toEqual([]);

    // 4) Edit live folder after put-back -> checked undo MUST refuse with GSKILLS_MINE_HOST_LIVE_CHANGED and move nothing
    fs.writeFileSync(path.join(skillDir, 'post-restore-edit.txt'), 'keep me\n');
    const undoRefused = runSh(rJson.json.undo_script);
    expect(undoRefused.status).not.toBe(0);
    expect(undoRefused.stderr).toContain('GSKILLS_MINE_HOST_LIVE_CHANGED');
    expect(fs.existsSync(path.join(skillDir, 'post-restore-edit.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toContain('Version 1 body.');

    // 5) Revert edit -> checked undo restores exact prior live folder and keeps displaced copy at non-colliding path
    fs.rmSync(path.join(skillDir, 'post-restore-edit.txt'));
    const undoOk = runSh(rJson.json.undo_script);
    expect(undoOk.status, undoOk.stderr).toBe(0);
    expect(dirDigest(skillDir)).toBe(beforeLiveDigest);
    expect(fs.existsSync(path.join(skillDir, 'extra-only-in-v2.txt'))).toBe(true);
    const opAfterUndo = readJson(rJson.json.op_file);
    expect(opAfterUndo.status).toBe('undone');
    expect(fs.existsSync(opAfterUndo.displaced_dir)).toBe(true);
    expect(fs.readFileSync(path.join(opAfterUndo.displaced_dir, 'SKILL.md'), 'utf8')).toContain('Version 1 body.');
    expect(countSkillMdUnder(rootSkillsDir)).toBe(1);

    // 6) Second undo is idempotent and does nothing
    const snapAfterUndo = snapshot(skillDir);
    const undo2 = runSh(rJson.json.undo_script);
    expect(undo2.status, undo2.stderr).toBe(0);
    expect(undo2.stdout).toContain('already undone');
    expect(snapshot(skillDir)).toEqual(snapAfterUndo);
  });

  test('never-saved flagged live version is kept on put-back and checked undo puts it back byte-for-byte', () => {
    const h = makeHost('never-saved-flagged');
    const skillDir = path.join(h.wsMain, 'skills', 'beta');
    writeSkill(skillDir, 'beta', 'Clean version 1.\n');
    setPastTimes(skillDir);
    const s1 = mineJson(h.env, 'save');
    expect(s1.status).toBe(0);
    const v1 = s1.json.host.commit;

    // Edit live to hold a private email (never saved, zero copy in held/)
    const privEmail = ['founder', 'priv-corp.org'].join('@');
    writeSkill(skillDir, 'beta', 'Never saved personal note for ' + privEmail + '.\n', { 'scratch.txt': 'local only\n' });
    setPastTimes(skillDir);
    const s2 = mineJson(h.env, 'save');
    expect(s2.status).toBe(0);
    expect(s2.json.host.held_privacy.length).toBe(1);
    expect(fs.existsSync(h.paths.held)).toBe(false);
    const flaggedLiveDigest = dirDigest(skillDir);

    const r = mineJson(h.env, 'restore', 'host/workspace-1/beta', v1);
    expect(r.status).toBe(0);
    const pb = runSh(r.json.putback_script);
    expect(pb.status, pb.stderr).toBe(0);
    expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toContain('Clean version 1.');
    // Never-saved flagged live version was kept in restored/...-replaced-.../
    expect(dirDigest(r.json.backup_dir)).toBe(flaggedLiveDigest);
    expect(fs.readFileSync(path.join(r.json.backup_dir, 'SKILL.md'), 'utf8')).toContain(privEmail);

    // Checked undo puts the never-saved flagged live version right back!
    const u = runSh(r.json.undo_script);
    expect(u.status, u.stderr).toBe(0);
    expect(dirDigest(skillDir)).toBe(flaggedLiveDigest);
    expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toContain(privEmail);
    expect(fs.readFileSync(path.join(skillDir, 'scratch.txt'), 'utf8')).toBe('local only\n');
  });

  test('deleted skill restore installs only while absent, checked undo removes only unchanged install, and missing needed deps report archive-only', () => {
    const h = makeHost('deleted-and-deps');
    const nestedDir = path.join(h.wsMain, 'skills', 'grp', 'gone-skill');
    writeSkill(nestedDir, 'gone-skill', 'Depends on package.\n', {
      'package.json': JSON.stringify({ name: 'gone-skill', dependencies: { 'left-pad': '^1.0.0' } }, null, 2),
      'index.mjs': "import pad from 'left-pad';\nconsole.log(pad('x', 2));\n",
    });
    setPastTimes(nestedDir);
    const s1 = mineJson(h.env, 'save');
    expect(s1.status).toBe(0);
    const v1 = s1.json.host.commit;

    // Delete nested skill and its empty parent group, save twice to record deletion
    fs.rmSync(path.join(h.wsMain, 'skills', 'grp'), { recursive: true, force: true });
    expect(mineJson(h.env, 'save').status).toBe(0);
    const sDel = mineJson(h.env, 'save');
    expect(sDel.status).toBe(0);
    expect(sDel.json.host.deleted).toContain('host/workspace-1/grp/gone-skill');

    // Restore deleted skill -> live_absent=true AND post_putback_status=archive-only naming node_modules!
    const r = mineJson(h.env, 'restore', 'host/workspace-1/grp/gone-skill', v1);
    expect(r.status, r.out).toBe(0);
    expect(r.json.live_absent).toBe(true);
    expect(r.json.status).toBe('archive-only');
    expect(r.json.post_putback_status).toBe('archive-only');
    expect(r.json.missing_dependency_dirs.map((m) => m.dir)).toContain('node_modules');

    // If target stops being absent before put-back runs -> refuse with GSKILLS_MINE_HOST_LIVE_CHANGED
    writeSkill(nestedDir, 'gone-skill', 'Someone recreated it.\n');
    const refused = runSh(r.json.putback_script);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('GSKILLS_MINE_HOST_LIVE_CHANGED');
    expect(fs.readFileSync(path.join(nestedDir, 'SKILL.md'), 'utf8')).toContain('Someone recreated it.');

    // Remove recreated dir -> put-back succeeds, creates parent, and reports archive-only (never ready!)
    fs.rmSync(path.join(h.wsMain, 'skills', 'grp'), { recursive: true, force: true });
    const pb = runSh(r.json.putback_script);
    expect(pb.status, pb.stderr).toBe(0);
    expect(pb.stdout).toContain('status: archive-only');
    expect(pb.stdout).toContain('node_modules');
    expect(pb.stdout).not.toContain('status: ready');
    expect(fs.readFileSync(path.join(nestedDir, 'SKILL.md'), 'utf8')).toContain('Depends on package.');

    // Editing the installed deleted skill makes checked undo refuse without deleting it
    fs.writeFileSync(path.join(nestedDir, 'added.txt'), 'keep\n');
    const undoBlocked = runSh(r.json.undo_script);
    expect(undoBlocked.status).not.toBe(0);
    expect(undoBlocked.stderr).toContain('GSKILLS_MINE_HOST_LIVE_CHANGED');
    expect(fs.existsSync(nestedDir)).toBe(true);

    // Undoing an unchanged deleted-skill restore removes the folder and empty created parent; 2nd undo is a no-op
    fs.rmSync(path.join(nestedDir, 'added.txt'));
    const undoOk = runSh(r.json.undo_script);
    expect(undoOk.status, undoOk.stderr).toBe(0);
    expect(fs.existsSync(nestedDir)).toBe(false);
    expect(fs.existsSync(path.join(h.wsMain, 'skills', 'grp'))).toBe(false);
    const undo2 = runSh(r.json.undo_script);
    expect(undo2.status).toBe(0);
    expect(undo2.stdout).toContain('already undone');
  });

  test('failed cross-filesystem copy puts original back with GSKILLS_MINE_HOST_PUTBACK_FAILED and no leftover stage/park dirs', () => {
    const h = makeHost('cross-fs-fail');
    const skillDir = path.join(h.wsMain, 'skills', 'gamma');
    writeSkill(skillDir, 'gamma', 'Version 1.\n');
    setPastTimes(skillDir);
    const v1 = mineJson(h.env, 'save').json.host.commit;
    writeSkill(skillDir, 'gamma', 'Version 2 current.\n', { 'keep.txt': 'important\n' });
    setPastTimes(skillDir);
    expect(mineJson(h.env, 'save').status).toBe(0);
    const origDigest = dirDigest(skillDir);

    // Case 1: cross-fs backup copy fails partway (cp shim fails when copying into backup_dir)
    const r1 = mineJson(h.env, 'restore', 'host/workspace-1/gamma', v1);
    expect(r1.status).toBe(0);
    const failBin1 = testDir('cp-fail-bin');
    const realCp = spawnSync('/bin/sh', ['-c', 'command -v cp'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(
      path.join(failBin1, 'cp'),
      '#!/bin/sh\n' +
      'for a in "$@"; do\n' +
      '  case "$a" in *"-replaced-"*) mkdir -p "$a"; echo partial > "$a/corrupt"; exit 1 ;; esac\n' +
      'done\n' +
      'exec ' + JSON.stringify(realCp) + ' "$@"\n',
      { mode: 0o755 },
    );
    const failRes1 = runSh(r1.json.putback_script, [], { ...h.env, PATH: failBin1 + ':' + h.env.PATH });
    expect(failRes1.status).not.toBe(0);
    expect(failRes1.stderr).toContain('GSKILLS_MINE_HOST_PUTBACK_FAILED');
    expect(dirDigest(skillDir)).toBe(origDigest);
    expect(fs.existsSync(r1.json.backup_dir)).toBe(false);
    expect(readJson(r1.json.op_file).status).toBe('rolled_back');
    expect(inspectPendingHostRestoreOps(h.paths)).toEqual([]);

    // Case 2: failure mid-swap AFTER live folder was moved to park (mv shim fails on stage -> live)
    const r2 = mineJson(h.env, 'restore', 'host/workspace-1/gamma', v1);
    expect(r2.status).toBe(0);
    const op2 = readJson(r2.json.op_file);
    const failBin2 = testDir('mv-fail-bin');
    const realMv = spawnSync('/bin/sh', ['-c', 'command -v mv'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(
      path.join(failBin2, 'mv'),
      '#!/bin/sh\n' +
      'if [ "$1" = ' + JSON.stringify(op2.stage_dir) + ' ] && [ "$2" = ' + JSON.stringify(op2.live_path) + ' ]; then\n' +
      '  echo "EXDEV simulated" >&2; exit 1\n' +
      'fi\n' +
      'exec ' + JSON.stringify(realMv) + ' "$@"\n',
      { mode: 0o755 },
    );
    const failRes2 = runSh(r2.json.putback_script, [], { ...h.env, PATH: failBin2 + ':' + h.env.PATH });
    expect(failRes2.status).not.toBe(0);
    expect(failRes2.stderr).toContain('GSKILLS_MINE_HOST_PUTBACK_FAILED');
    expect(failRes2.stderr).toContain('rolled back');
    expect(dirDigest(skillDir)).toBe(origDigest);
    expect(fs.existsSync(op2.stage_dir)).toBe(false);
    expect(fs.existsSync(op2.old_park_dir)).toBe(false);
    expect(readJson(r2.json.op_file).status).toBe('rolled_back');
    expect(inspectPendingHostRestoreOps(h.paths)).toEqual([]);
  });

  test('hard-stopped put-back (every step, both outside-root and inside-root staging, plus real SIGKILL) keeps single-SKILL.md invariant, protects against 2-absent deletion, and offers bounded --resume / --put-back or unknown', async () => {
    // Test both STAGE_INSIDE_ROOT=0 (normal) and STAGE_INSIDE_ROOT=1 (extra root inside wsMain)
    for (const insideRoot of [false, true]) {
      const h = makeHost(insideRoot ? 'hardstop-inside' : 'hardstop-outside');
      const rootSkills = path.join(h.wsMain, 'skills');
      const skillDir = path.join(rootSkills, 'delta');
      writeSkill(skillDir, 'delta', 'Delta v1.\n');
      setPastTimes(skillDir);
      const v1 = mineJson(h.env, 'save').json.host.commit;
      writeSkill(skillDir, 'delta', 'Delta v2.\n', { 'live.txt': 'v2\n' });
      setPastTimes(skillDir);
      expect(mineJson(h.env, 'save').status).toBe(0);
      const oldDigest = dirDigest(skillDir);

      // Force STAGE_INSIDE_ROOT=1 by making rootParent (wsMain) read-only during restore
      if (insideRoot) fs.chmodSync(h.wsMain, 0o555);
      let r;
      try {
        r = mineJson(h.env, 'restore', 'host/workspace-1/delta', v1);
      } finally {
        if (insideRoot) fs.chmodSync(h.wsMain, 0o755);
      }
      expect(r.status).toBe(0);
      const op = readJson(r.json.op_file);
      expect(op.stage_inside_root).toBe(insideRoot);

      // Helper to simulate a hard stop at each exact phase boundary and verify invariant + recovery
      const checkPhaseRecovery = (phaseName, setupFn, recoveryMode) => {
        // Reset liveDir to clean old state and remove temp dirs before each simulation
        fs.rmSync(op.stage_dir, { recursive: true, force: true });
        fs.rmSync(op.old_park_dir, { recursive: true, force: true });
        fs.rmSync(op.backup_dir, { recursive: true, force: true });
        fs.rmSync(skillDir, { recursive: true, force: true });
        writeSkill(skillDir, 'delta', 'Delta v2.\n', { 'live.txt': 'v2\n' });
        expect(dirDigest(skillDir)).toBe(oldDigest);
        setupFn();

        // Single-SKILL.md invariant at EVERY hard-stop point!
        expect(countSkillMdUnder(rootSkills), phaseName).toBeLessThanOrEqual(1);

        // Next gskills commands inspect real folders and report partial + bounded commands
        const rec = mineJson(h.env, 'host', 'recover');
        expect(rec.status, phaseName).toBe(0);
        expect(rec.json.count, phaseName).toBe(1);
        expect(rec.json.pending[0].state, phaseName).toBe('partial');
        expect(rec.json.pending[0].resume_command, phaseName).toContain('--resume');
        expect(rec.json.pending[0].putback_command, phaseName).toContain('--put-back');

        // Starting another restore while unresolved refuses with GSKILLS_MINE_HOST_PUTBACK_FAILED
        const blockedRestore = mineJson(h.env, 'restore', 'host/workspace-1/delta', v1);
        expect(blockedRestore.status, phaseName).not.toBe(0);
        expect(blockedRestore.error.code, phaseName).toBe('GSKILLS_MINE_HOST_PUTBACK_FAILED');

        // Run bounded recovery
        const recRun = runSh(op.putback_script, [recoveryMode]);
        expect(recRun.status, phaseName + ' ' + recoveryMode + ': ' + recRun.stderr).toBe(0);
        expect(countSkillMdUnder(rootSkills), phaseName).toBe(1);
        if (recoveryMode === '--resume') {
          expect(dirDigest(skillDir), phaseName).toBe(op.expected_installed_digest);
          expect(readJson(op.op_file).status, phaseName).toBe('completed');
        } else {
          expect(dirDigest(skillDir), phaseName).toBe(oldDigest);
          expect(readJson(op.op_file).status, phaseName).toBe('rolled_back');
        }
        expect(inspectPendingHostRestoreOps(h.paths), phaseName).toEqual([]);
      };

      const writeOpInProgress = (phase) => {
        fs.writeFileSync(op.op_file, JSON.stringify({ ...op, status: 'in_progress', phase }, null, 2) + '\n');
      };
      const makeStageDir = () => {
        fs.cpSync(op.archive_dir, op.stage_dir, { recursive: true, verbatimSymlinks: true });
        if (insideRoot) fs.renameSync(path.join(op.stage_dir, 'SKILL.md'), path.join(op.stage_dir, STAGED_SKILL_MD));
      };

      // Step 1: killed after staging (before backup)
      checkPhaseRecovery('after-staging-putback', () => {
        makeStageDir();
        writeOpInProgress('staged');
      }, '--put-back');
      checkPhaseRecovery('after-staging-resume', () => {
        makeStageDir();
        writeOpInProgress('staged');
      }, '--resume');

      // Step 2: killed after backing up (before swap)
      checkPhaseRecovery('after-backup-resume', () => {
        makeStageDir();
        fs.cpSync(skillDir, op.backup_dir, { recursive: true, verbatimSymlinks: true });
        writeOpInProgress('backed_up');
      }, '--resume');

      // Step 3: killed mid-swap while live was moved to old_park_dir (live is absent!)
      checkPhaseRecovery('mid-swap-live-absent-putback', () => {
        makeStageDir();
        fs.cpSync(skillDir, op.backup_dir, { recursive: true, verbatimSymlinks: true });
        if (insideRoot) fs.renameSync(path.join(skillDir, 'SKILL.md'), path.join(skillDir, PARKED_SKILL_MD));
        fs.renameSync(skillDir, op.old_park_dir);
        writeOpInProgress('swapping');
        // Also verify 2 consecutive mine saves NEVER mark delta deleted while in_progress!
        expect(mineJson(h.env, 'save').json.host.deleted).not.toContain('host/workspace-1/delta');
        expect(mineJson(h.env, 'save').json.host.deleted).not.toContain('host/workspace-1/delta');
        // Also verify status, doctor, and mine log surface the interrupted put-back!
        const stOut = gskills(['status'], h.env).stdout;
        expect(stOut).toContain('interrupted put-back');
        const msOut = mineRun(h.env, 'status').stdout;
        expect(msOut).toContain('Interrupted host put-back (partial)');
        const doc = JSON.parse(gskills(['doctor', '--json'], h.env).stdout);
        expect(doc.doctor.mine.host.pending_restores_count).toBe(1);
        const logRes = mineRun(h.env, 'log', '--source', 'host');
        expect(logRes.stderr).toContain('Interrupted host put-back (partial)');
      }, '--put-back');

      checkPhaseRecovery('mid-swap-live-absent-resume', () => {
        makeStageDir();
        fs.cpSync(skillDir, op.backup_dir, { recursive: true, verbatimSymlinks: true });
        if (insideRoot) fs.renameSync(path.join(skillDir, 'SKILL.md'), path.join(skillDir, PARKED_SKILL_MD));
        fs.renameSync(skillDir, op.old_park_dir);
        writeOpInProgress('swapping');
      }, '--resume');

      // Step 4: killed right after moving stage -> live (before unhiding SKILL.md or deleting park)
      checkPhaseRecovery('after-swap-before-cleanup-resume', () => {
        makeStageDir();
        fs.cpSync(skillDir, op.backup_dir, { recursive: true, verbatimSymlinks: true });
        if (insideRoot) fs.renameSync(path.join(skillDir, 'SKILL.md'), path.join(skillDir, PARKED_SKILL_MD));
        fs.renameSync(skillDir, op.old_park_dir);
        fs.renameSync(op.stage_dir, skillDir);
        writeOpInProgress('swapped');
      }, '--resume');

      // Unknown state: live folder tampered with while in_progress -> reports unknown, refuses BOTH --resume and --put-back!
      fs.rmSync(op.stage_dir, { recursive: true, force: true });
      fs.rmSync(op.old_park_dir, { recursive: true, force: true });
      fs.rmSync(op.backup_dir, { recursive: true, force: true });
      writeSkill(skillDir, 'delta', 'Tampered unknown state.\n');
      writeOpInProgress('swapping');
      const unk = mineJson(h.env, 'host', 'recover');
      expect(unk.json.pending[0].state).toBe('unknown');
      expect(unk.json.pending[0].resume_command).toBeNull();
      expect(unk.json.pending[0].putback_command).toBeNull();
      expect(runSh(op.putback_script, ['--resume']).status).not.toBe(0);
      expect(runSh(op.putback_script, ['--put-back']).status).not.toBe(0);
      expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toContain('Tampered unknown state.');
      // Clean up unknown op file before real SIGKILL test
      fs.rmSync(op.op_file, { force: true });
    }

    // Real SIGKILL against live running putback.sh paused via a slow cp shim
    const hKill = makeHost('real-sigkill');
    const skKill = path.join(hKill.wsMain, 'skills', 'eps');
    writeSkill(skKill, 'eps', 'Eps v1.\n');
    setPastTimes(skKill);
    const v1 = mineJson(hKill.env, 'save').json.host.commit;
    writeSkill(skKill, 'eps', 'Eps v2.\n');
    setPastTimes(skKill);
    expect(mineJson(hKill.env, 'save').status).toBe(0);
    const rKill = mineJson(hKill.env, 'restore', 'host/workspace-1/eps', v1);
    expect(rKill.status).toBe(0);
    const marker = path.join(hKill.root, 'cp-paused');
    const slowBin = testDir('cp-slow-bin');
    const realCp = spawnSync('/bin/sh', ['-c', 'command -v cp'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(
      path.join(slowBin, 'cp'),
      '#!/bin/sh\n' +
      'for a in "$@"; do\n' +
      '  case "$a" in *"-replaced-"*) : > ' + JSON.stringify(marker) + '; sleep 30 ;; esac\n' +
      'done\n' +
      'exec ' + JSON.stringify(realCp) + ' "$@"\n',
      { mode: 0o755 },
    );
    const child = spawn('/bin/sh', [rKill.json.putback_script], {
      env: { ...hKill.env, PATH: slowBin + ':' + hKill.env.PATH },
      stdio: 'pipe',
    });
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(marker) && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 25));
    }
    expect(fs.existsSync(marker)).toBe(true);
    child.kill('SIGKILL');
    await new Promise((res) => child.on('exit', res));
    // Next gskills command detects the hard-stopped op and bounded --resume finishes cleanly!
    const recKill = mineJson(hKill.env, 'host', 'recover');
    expect(recKill.status).toBe(0);
    expect(recKill.json.count).toBe(1);
    expect(recKill.json.pending[0].state).toBe('partial');
    const resKill = runSh(rKill.json.putback_script, ['--resume']);
    expect(resKill.status, resKill.stderr).toBe(0);
    expect(fs.readFileSync(path.join(skKill, 'SKILL.md'), 'utf8')).toContain('Eps v1.');
    expect(inspectPendingHostRestoreOps(hKill.paths)).toEqual([]);
  });

  test('keep-local, unkeep, mine undo refusal on host paths, ambiguity handling, and full-path echo across all 5 write commands', () => {
    const h = makeHost('keep-local-and-echo', { secondWorkspace: true });
    const privEmail = ['owner', 'priv-corp.org'].join('@');
    const privDir = path.join(h.wsMain, 'skills', 'priv-folder');
    writeSkill(privDir, 'priv-skill', 'Personal contact ' + privEmail + '.\n');
    const cleanDir = path.join(h.wsMain, 'skills', 'clean-folder');
    writeSkill(cleanDir, 'clean-skill', 'Clean body v1.\n');
    // Ambiguous frontmatter name across two workspaces
    writeSkill(path.join(h.wsMain, 'skills', 'dup-a'), 'shared-name', 'First copy.\n');
    writeSkill(path.join(h.wsSecond, 'skills', 'dup-b'), 'shared-name', 'Second copy.\n');
    setPastTimes(h.wsMain);
    setPastTimes(h.wsSecond);

    // Initial save holds priv-skill back with ZERO copy in mine/.git or held/
    const s1 = mineJson(h.env, 'save');
    expect(s1.status).toBe(0);
    expect(s1.json.host.held_privacy.map((p) => p.key)).toEqual(['host/workspace-1/priv-folder']);
    expect(fs.existsSync(h.paths.held)).toBe(false);
    const snapBeforeWrites = snapshotHost(h);

    // 1) keep-local via frontmatter name echoes full host/<label>/<path> BEFORE acting, saves on local-only HOST_REF (not main, not held/)
    const kl = mineRun(h.env, 'keep-local', 'priv-skill');
    expect(kl.status, kl.out).toBe(0);
    expect(kl.stdout.trim().split('\n')[0]).toBe('Target: host/workspace-1/priv-folder');
    expect(fs.existsSync(hostKeepLocalFile(h.paths))).toBe(true);
    expect(fs.existsSync(h.paths.held)).toBe(false);
    expect(git(h.paths.mine, 'show', HOST_REF + ':host/workspace-1/priv-folder/SKILL.md')).toContain(privEmail);
    expect(spawnSync('git', ['-C', h.paths.mine, 'rev-parse', '-q', '--verify', 'refs/heads/main'], { encoding: 'utf8' }).status).not.toBe(0);
    expect(snapshotHost(h)).toBe(snapBeforeWrites);

    // Subsequent edits to a keep-local skill continue saving automatically on HOST_REF until unkeep!
    writeSkill(privDir, 'priv-skill', 'Updated personal contact ' + privEmail + ' v2.\n');
    setPastTimes(privDir);
    const s2 = mineJson(h.env, 'save');
    expect(s2.status).toBe(0);
    expect(s2.json.host.saved.some((s) => s.key === 'host/workspace-1/priv-folder' && s.keep_local)).toBe(true);
    expect(s2.json.host.held_privacy).toEqual([]);
    expect(git(h.paths.mine, 'show', HOST_REF + ':host/workspace-1/priv-folder/SKILL.md')).toContain('v2.');

    // status and preview both reflect keep-local
    const ms = mineJson(h.env, 'status');
    expect(ms.json.host.keep_local).toContain('host/workspace-1/priv-folder');
    expect(mineRun(h.env, 'status').stdout).toContain('Kept local on this host');
    const prev = mineJson(h.env, 'host', 'preview');
    expect(prev.json.keep.some((k) => k.key === 'host/workspace-1/priv-folder' && k.keep_local)).toBe(true);

    // 2) unkeep via frontmatter name echoes full host/<label>/<path>; earlier history stays, future private edits held back again!
    const uk = mineRun(h.env, 'unkeep', 'priv-skill');
    expect(uk.status, uk.out).toBe(0);
    expect(uk.stdout.trim().split('\n')[0]).toBe('Target: host/workspace-1/priv-folder');
    writeSkill(privDir, 'priv-skill', 'Private v3 after unkeep ' + privEmail + '.\n');
    setPastTimes(privDir);
    const s3 = mineJson(h.env, 'save');
    expect(s3.status).toBe(0);
    expect(s3.json.host.held_privacy.map((p) => p.key)).toEqual(['host/workspace-1/priv-folder']);
    // Earlier v2 stays on HOST_REF; v3 did NOT enter git
    expect(git(h.paths.mine, 'show', HOST_REF + ':host/workspace-1/priv-folder/SKILL.md')).toContain('v2.');
    expect(git(h.paths.mine, 'show', HOST_REF + ':host/workspace-1/priv-folder/SKILL.md')).not.toContain('v3 after unkeep');

    // 3) skip & unskip via frontmatter name echo full host/<label>/<path> before changing anything
    const sk = mineRun(h.env, 'host', 'skip', 'clean-skill');
    expect(sk.status, sk.out).toBe(0);
    expect(sk.stdout.trim().split('\n')[0]).toBe('Target: host/workspace-1/clean-folder');
    // keep-local on a skipped skill refuses
    expect(mineJson(h.env, 'keep-local', 'host/workspace-1/clean-folder').status).not.toBe(0);
    const usk = mineRun(h.env, 'host', 'unskip', 'clean-skill');
    expect(usk.status, usk.out).toBe(0);
    expect(usk.stdout.trim().split('\n')[0]).toBe('Target: host/workspace-1/clean-folder');

    // 4) restore via frontmatter name echoes full host/<label>/<path> before changing anything
    const v1 = s1.json.host.commit;
    const rst = mineRun(h.env, 'restore', 'clean-skill', v1.slice(0, 12));
    expect(rst.status, rst.out).toBe(0);
    expect(rst.stdout.trim().split('\n')[0]).toBe('Target: host/workspace-1/clean-folder');

    // 5) Ambiguous frontmatter name refuses on keep-local, unkeep, skip, unskip, restore, and undo, naming all matches
    for (const cmdArgs of [
      ['keep-local', 'shared-name'],
      ['unkeep', 'shared-name'],
      ['host', 'skip', 'shared-name'],
      ['restore', 'shared-name', v1.slice(0, 12)],
      ['undo', 'shared-name'],
    ]) {
      const amb = mineJson(h.env, ...cmdArgs);
      expect(amb.status, cmdArgs.join(' ')).toBe(2);
      expect(amb.error.code, cmdArgs.join(' ')).toBe('GSKILLS_USAGE');
      expect(amb.error.message, cmdArgs.join(' ')).toContain('host/workspace-1/dup-a');
      expect(amb.error.message, cmdArgs.join(' ')).toContain('host/workspace-2/dup-b');
    }

    // 6) mine undo refuses host paths (both explicit and frontmatter name) pointing to restore,
    //    while non-host names still return GSKILLS_MINE_OPENCLAW_UNSUPPORTED
    for (const target of ['host/workspace-1/clean-folder', 'clean-skill']) {
      const u = mineJson(h.env, 'undo', target);
      expect(u.status, target).toBe(2);
      expect(u.error.code, target).toBe('GSKILLS_USAGE');
      expect(u.error.fix, target).toContain('gskills mine restore host/workspace-1/clean-folder');
    }
    const uStage0 = mineJson(h.env, 'undo', 'some-non-host-skill');
    expect(uStage0.status).toBe(2);
    expect(uStage0.error.code).toBe('GSKILLS_MINE_OPENCLAW_UNSUPPORTED');
    const rTrack = mineJson(h.env, 'restore', 'trk-0123456789ab', 'deadbeef', '--write-back');
    expect(rTrack.status).toBe(2);
    expect(rTrack.error.code).toBe('GSKILLS_MINE_OPENCLAW_UNSUPPORTED');

    // Every gskills command wrote ZERO bytes inside OpenClaw's folders!
    // (Only our test's own writeSkill calls touched privDir; verify cleanDir and wsSecond stayed untouched)
    expect(fs.readFileSync(path.join(cleanDir, 'SKILL.md'), 'utf8')).toContain('Clean body v1.');
    expect(fs.readFileSync(path.join(h.wsSecond, 'skills', 'dup-b', 'SKILL.md'), 'utf8')).toContain('Second copy.');

    // 7) Unchanged save with an active keep-local skill reads 0 file bytes and starts 0 git processes (2K)
    const klClean = mineJson(h.env, 'keep-local', 'host/workspace-1/priv-folder');
    expect(klClean.status).toBe(0);
    setPastTimes(privDir);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
    expect(mineJson(h.env, 'save').status).toBe(0);
    const sUnchanged = mineJson(h.env, 'save');
    expect(sUnchanged.status).toBe(0);
    expect(sUnchanged.json.host.stats.bytesRead).toBe(0);
    expect(sUnchanged.json.host.stats.gitProcesses).toBe(0);
  });

  test('depth-0 extra dir (host/extra-1/_root) restore, checked put-back, and checked undo work end-to-end', () => {
    const extraDir = testDir('oc-depth0-restore');
    writeSkill(extraDir, 'solo-extra', 'Extra v1.\n', { 'extra.txt': 'v1\n' });
    setPastTimes(extraDir);
    const h = makeHost('depth0-extra', { extraDirs: [extraDir] });
    const s1 = mineJson(h.env, 'save');
    expect(s1.status).toBe(0);
    const v1 = s1.json.host.commit;
    writeSkill(extraDir, 'solo-extra', 'Extra v2.\n', { 'v2-only.txt': 'remove on restore\n' });
    setPastTimes(extraDir);
    expect(mineJson(h.env, 'save').status).toBe(0);
    const v2Digest = dirDigest(extraDir);

    const r = mineJson(h.env, 'restore', 'host/extra-1/_root', v1);
    expect(r.status, r.out).toBe(0);
    expect(r.json.resolved_path).toBe('host/extra-1/_root');
    const inoBefore = fs.lstatSync(extraDir, { bigint: true }).ino;
    const pb = runSh(r.json.putback_script);
    expect(pb.status, pb.stderr).toBe(0);
    expect(fs.lstatSync(extraDir, { bigint: true }).ino).toBe(inoBefore);
    expect(fs.readFileSync(path.join(extraDir, 'SKILL.md'), 'utf8')).toContain('Extra v1.');
    expect(fs.existsSync(path.join(extraDir, 'v2-only.txt'))).toBe(false);

    // Red-team #3: next scheduled save succeeds without quarantining extra-1!
    const sAfterPb = mineJson(h.env, 'save');
    expect(sAfterPb.status, sAfterPb.out).toBe(0);
    const rootsAfterPb = mineJson(h.env, 'host', 'roots');
    expect(rootsAfterPb.json.roots.find((rt) => rt.label === 'extra-1').quarantined).toBeFalsy();

    const u = runSh(r.json.undo_script);
    expect(u.status, u.stderr).toBe(0);
    expect(fs.lstatSync(extraDir, { bigint: true }).ino).toBe(inoBefore);
    expect(dirDigest(extraDir)).toBe(v2Digest);
  });

  test('Pass 1 red-team hardening: pre-swap rollback safety, literal _root delete-restore, archive preservation, distinct undo scripts, and unreadable recover fail-closed', () => {
    // 1) Red-team #1: live edited during staging + staging failure must NEVER delete or overwrite live dir
    const h1 = makeHost('rt1-preswap');
    const skillDir = path.join(h1.wsMain, 'skills', 'alpha');
    writeSkill(skillDir, 'alpha', 'Body v1.\n');
    setPastTimes(skillDir);
    const s1 = mineJson(h1.env, 'save');
    expect(s1.status).toBe(0);
    const v1 = s1.json.host.commit;
    writeSkill(skillDir, 'alpha', 'Body v2.\n');
    setPastTimes(skillDir);
    expect(mineJson(h1.env, 'save').status).toBe(0);
    const r1 = mineJson(h1.env, 'restore', 'host/workspace-1/alpha', v1);
    expect(r1.status).toBe(0);

    // Shim cp so that during staging it mutates liveDir concurrently AND then fails!
    const shimBin = testDir('rt1-cp-shim');
    const realCp = spawnSync('which', ['cp'], { encoding: 'utf8' }).stdout.trim() || '/bin/cp';
    const markerFile = path.join(skillDir, 'concurrent-edit.txt');
    fs.writeFileSync(path.join(shimBin, 'cp'), [
      '#!/bin/sh',
      'case "$*" in',
      '  *.gskills-putback-stage-*)',
      '    printf "fresh user edit\\n" > ' + JSON.stringify(markerFile),
      '    echo "simulated staging ENOSPC" >&2',
      '    exit 1',
      '    ;;',
      'esac',
      'exec ' + realCp + ' "$@"',
    ].join('\n'), { mode: 0o755 });
    const pb1 = runSh(r1.json.putback_script, [], { ...h1.env, PATH: shimBin + ':' + h1.env.PATH });
    expect(pb1.status).toBe(1);
    expect(pb1.stderr).toContain('GSKILLS_MINE_HOST_PUTBACK_FAILED');
    // Concurrent live edit MUST still exist untouched!
    expect(fs.existsSync(markerFile)).toBe(true);
    expect(fs.readFileSync(markerFile, 'utf8')).toBe('fresh user edit\n');
    expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toContain('Body v2.');

    // 2) Red-team #2: deleted literal _root child in extraDir restores to <extraDir>/_root (NOT <extraDir>)
    const extraDir = testDir('rt2-extra-literal-root');
    const literalChild = path.join(extraDir, '_root');
    const sibling = path.join(extraDir, 'keep-me');
    writeSkill(literalChild, 'lit-root', 'Literal _root child v1.\n');
    writeSkill(sibling, 'keep-me', 'Sibling skill.\n');
    setPastTimes(literalChild);
    setPastTimes(sibling);
    const h2 = makeHost('rt2-literal', { extraDirs: [extraDir] });
    const s2a = mineJson(h2.env, 'save');
    expect(s2a.status).toBe(0);
    const litV1 = s2a.json.host.commit;
    // Delete the literal _root child across 2 saves
    fs.rmSync(literalChild, { recursive: true, force: true });
    expect(mineJson(h2.env, 'save').status).toBe(0);
    expect(mineJson(h2.env, 'save').status).toBe(0);
    const r2 = mineJson(h2.env, 'restore', 'host/extra-1/_root', litV1);
    expect(r2.status, r2.out).toBe(0);
    expect(r2.json.live_absent).toBe(true);
    expect(r2.json.live_path).toBe(literalChild);
    const pb2 = runSh(r2.json.putback_script);
    expect(pb2.status, pb2.stderr).toBe(0);
    expect(fs.readFileSync(path.join(literalChild, 'SKILL.md'), 'utf8')).toContain('Literal _root child v1.');
    expect(fs.existsSync(path.join(extraDir, 'SKILL.md'))).toBe(false);
    expect(fs.readFileSync(path.join(sibling, 'SKILL.md'), 'utf8')).toContain('Sibling skill.');

    // 3) Red-team #4 & #5: repeat restore preserves operator-edited archive AND never overwrites earlier undo.sh
    const h3 = makeHost('rt45-repeat');
    const s3Dir = path.join(h3.wsMain, 'skills', 'beta');
    writeSkill(s3Dir, 'beta', 'Beta v1.\n');
    setPastTimes(s3Dir);
    const s3a = mineJson(h3.env, 'save');
    expect(s3a.status).toBe(0);
    const betaV1 = s3a.json.host.commit;
    writeSkill(s3Dir, 'beta', 'Beta v2.\n');
    setPastTimes(s3Dir);
    expect(mineJson(h3.env, 'save').status).toBe(0);
    const v2Dig = dirDigest(s3Dir);

    const firstRestore = mineJson(h3.env, 'restore', 'host/workspace-1/beta', betaV1);
    expect(firstRestore.status).toBe(0);
    expect(runSh(firstRestore.json.putback_script).status).toBe(0);
    // Operator adds a note inside the first archive folder
    const notePath = path.join(firstRestore.json.archive_dir, 'operator-notes.txt');
    fs.writeFileSync(notePath, 'do not clobber me\n');
    // Operator runs restore again for the same commit
    const secondRestore = mineJson(h3.env, 'restore', 'host/workspace-1/beta', betaV1);
    expect(secondRestore.status, secondRestore.out).toBe(0);
    // Existing modified archive is untouched; new archive lands beside it
    expect(fs.readFileSync(notePath, 'utf8')).toBe('do not clobber me\n');
    expect(secondRestore.json.archive_dir).not.toBe(firstRestore.json.archive_dir);
    // Earlier completed undo script has its own path and still works!
    expect(secondRestore.json.undo_script).not.toBe(firstRestore.json.undo_script);
    expect(secondRestore.json.putback_script).not.toBe(firstRestore.json.putback_script);
    const uFirst = runSh(firstRestore.json.undo_script);
    expect(uFirst.status, uFirst.stderr).toBe(0);
    expect(dirDigest(s3Dir)).toBe(v2Dig);

    // 4) Red-team #6: unreadable file during inspectPendingHostRestoreOps fails closed as unknown (never dropped)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const h6 = makeHost('rt6-unreadable');
      const s6Dir = path.join(h6.wsMain, 'skills', 'gamma');
      writeSkill(s6Dir, 'gamma', 'Gamma v1.\n');
      setPastTimes(s6Dir);
      const s6a = mineJson(h6.env, 'save');
      expect(s6a.status).toBe(0);
      const gammaV1 = s6a.json.host.commit;
      writeSkill(s6Dir, 'gamma', 'Gamma v2.\n', { 'secret.txt': 'locked\n' });
      setPastTimes(s6Dir);
      expect(mineJson(h6.env, 'save').status).toBe(0);
      const r6 = mineJson(h6.env, 'restore', 'host/workspace-1/gamma', gammaV1);
      expect(r6.status).toBe(0);
      // Mark op in_progress and make a file in live dir unreadable
      const opRec = JSON.parse(fs.readFileSync(r6.json.op_file, 'utf8'));
      opRec.status = 'in_progress';
      opRec.phase = 'swapping';
      fs.writeFileSync(r6.json.op_file, JSON.stringify(opRec, null, 2) + '\n');
      const lockedFile = path.join(s6Dir, 'secret.txt');
      fs.chmodSync(lockedFile, 0o000);
      try {
        const rec6 = mineJson(h6.env, 'host', 'recover');
        expect(rec6.status).toBe(0);
        expect(rec6.json.pending.length).toBe(1);
        expect(rec6.json.pending[0].state).toBe('unknown');
        expect(rec6.json.pending[0].can_resume).toBe(false);
        expect(rec6.json.pending[0].can_putback).toBe(false);
        // Blocking new restore for the same skill MUST still fire!
        const blocked = mineJson(h6.env, 'restore', 'host/workspace-1/gamma', gammaV1);
        expect(blocked.status).toBe(1);
        expect(blocked.error.code).toBe('GSKILLS_MINE_HOST_PUTBACK_FAILED');
      } finally {
        fs.chmodSync(lockedFile, 0o644);
      }
    }
  });

  test('Pass 2 red-team hardening: snapshot-bound _root trailer, nested root refusal, depth-0 inside-root staging & recovery, depth-0 undo displaced rollback, and corrupt journal fail-closed', () => {
    // 1) Red-team #2.1: snapshot-bound Host-Root-Skills trailer distinguishes historical child _root vs depth-0 root
    const extraDir = testDir('rt21-extra');
    const litChild = path.join(extraDir, '_root');
    const sibDir = path.join(extraDir, 'keep-sibling');
    writeSkill(litChild, 'lit-child', 'Child _root v1.\n');
    writeSkill(sibDir, 'keep-sibling', 'Keep me.\n');
    setPastTimes(litChild);
    setPastTimes(sibDir);
    const h1 = makeHost('rt21-trailer', { extraDirs: [extraDir] });
    const sChild = mineJson(h1.env, 'save');
    expect(sChild.status).toBe(0);
    const childCommit = sChild.json.host.commit;
    // Now replace literal _root child with a depth-0 root skill and save again
    fs.rmSync(litChild, { recursive: true, force: true });
    writeSkill(extraDir, 'root-solo', 'Depth-0 root v2.\n');
    setPastTimes(extraDir);
    const sRoot = mineJson(h1.env, 'save');
    expect(sRoot.status).toBe(0);
    const rootCommit = sRoot.json.host.commit;
    // Restoring rootCommit MUST target extraDir (depth-0)!
    const rRoot = mineJson(h1.env, 'restore', 'host/extra-1/_root', rootCommit);
    expect(rRoot.status, rRoot.out).toBe(0);
    expect(rRoot.json.live_path).toBe(extraDir);
    // While extraDir/SKILL.md is live, restoring childCommit into extraDir/_root is refused because the ancestor extra root holds SKILL.md!
    const rChildShadowed = mineJson(h1.env, 'restore', 'host/extra-1/_root', childCommit);
    expect(rChildShadowed.status).toBe(2);
    expect(rChildShadowed.error.code).toBe('GSKILLS_USAGE');
    expect(rChildShadowed.error.message).toContain('top-level SKILL.md');
    // Once extraDir/SKILL.md is removed (without saving, so latest host-records still says is_root_skill: true), restoring childCommit MUST target extraDir/_root (NOT extraDir)!
    fs.rmSync(path.join(extraDir, 'SKILL.md'));
    const rChild = mineJson(h1.env, 'restore', 'host/extra-1/_root', childCommit);
    expect(rChild.status, rChild.out).toBe(0);
    expect(rChild.json.live_path).toBe(litChild);
    expect(rChild.json.live_absent).toBe(true);
    // Legacy commit lacking Host-Root-Skills trailer MUST be refused with GSKILLS_USAGE
    const legacyTree = spawnSync('git', ['-C', h1.paths.mine, 'rev-parse', childCommit + '^{tree}'], { encoding: 'utf8' }).stdout.trim();
    const legacyCommit = spawnSync('git', ['-C', h1.paths.mine, 'commit-tree', legacyTree, '-p', rootCommit, '-m', 'legacy host capture without trailer'], {
      encoding: 'utf8',
      env: { ...h1.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 't@e' },
    }).stdout.trim();
    spawnSync('git', ['-C', h1.paths.mine, 'update-ref', 'refs/gskills/host', legacyCommit], { encoding: 'utf8' });
    const rLegacy = mineJson(h1.env, 'restore', 'host/extra-1/_root', legacyCommit);
    expect(rLegacy.status).toBe(2);
    expect(rLegacy.error.code).toBe('GSKILLS_USAGE');

    // 2) Red-team #2.2: depth-0 outer root containing a nested configured extra root refuses put-back
    const outerDir = testDir('rt22-outer');
    const innerDir = path.join(outerDir, 'nested-extra');
    writeSkill(outerDir, 'outer-skill', 'Outer v1.\n');
    writeSkill(innerDir, 'inner-skill', 'Inner v1.\n');
    setPastTimes(outerDir);
    setPastTimes(innerDir);
    const h2 = makeHost('rt22-nested', { extraDirs: [outerDir, innerDir] });
    const s2a = mineJson(h2.env, 'save');
    expect(s2a.status).toBe(0);
    const outerV1 = s2a.json.host.commit;
    writeSkill(outerDir, 'outer-skill', 'Outer v2.\n');
    setPastTimes(outerDir);
    expect(mineJson(h2.env, 'save').status).toBe(0);
    const rNested = mineJson(h2.env, 'restore', 'host/extra-1/_root', outerV1);
    expect(rNested.status).toBe(2);
    expect(rNested.error.code).toBe('GSKILLS_USAGE');
    expect(rNested.error.message).toContain('extra-2');
    expect(fs.readFileSync(path.join(innerDir, 'SKILL.md'), 'utf8')).toContain('Inner v1.');

    // 3) Red-team #2.3 & specialist-batched #2.1: depth-0 with read-only parent stages INSIDE root, preserves inode, and handles empty mid-swap recovery
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const parentBox = testDir('rt23-ro-parent');
      const mountExtra = path.join(parentBox, 'mount-extra');
      writeSkill(mountExtra, 'mount-skill', 'Mount v1.\n', { 'data.txt': 'v1\n' });
      setPastTimes(mountExtra);
      const h3 = makeHost('rt23-mount', { extraDirs: [mountExtra] });
      const s3a = mineJson(h3.env, 'save');
      expect(s3a.status).toBe(0);
      const mV1 = s3a.json.host.commit;
      writeSkill(mountExtra, 'mount-skill', 'Mount v2.\n', { 'data.txt': 'v2\n', 'extra.txt': 'v2\n' });
      setPastTimes(mountExtra);
      expect(mineJson(h3.env, 'save').status).toBe(0);
      const mV2Dig = dirDigest(mountExtra);
      const mIno = fs.lstatSync(mountExtra, { bigint: true }).ino;

      fs.chmodSync(parentBox, 0o555);
      try {
        const r3 = mineJson(h3.env, 'restore', 'host/extra-1/_root', mV1);
        expect(r3.status, r3.out).toBe(0);
        const op3 = readJson(r3.json.op_file);
        expect(op3.stage_inside_root).toBe(true);
        expect(op3.stage_dir.startsWith(mountExtra + path.sep)).toBe(true);
        expect(op3.old_park_dir.startsWith(mountExtra + path.sep)).toBe(true);

        const pb3 = runSh(r3.json.putback_script);
        expect(pb3.status, pb3.stderr).toBe(0);
        expect(fs.lstatSync(mountExtra, { bigint: true }).ino).toBe(mIno);
        expect(fs.readFileSync(path.join(mountExtra, 'SKILL.md'), 'utf8')).toContain('Mount v1.');
        expect(fs.existsSync(op3.stage_dir)).toBe(false);
        expect(fs.existsSync(op3.old_park_dir)).toBe(false);
        expect(countSkillMdUnder(mountExtra)).toBe(1);

        // Undo under read-only parent also stages inside root and preserves inode
        const u3 = runSh(r3.json.undo_script);
        expect(u3.status, u3.stderr).toBe(0);
        expect(fs.lstatSync(mountExtra, { bigint: true }).ino).toBe(mIno);
        expect(dirDigest(mountExtra)).toBe(mV2Dig);

        // Hard-stop recovery for depth-0 when live root is emptied mid-swap (--put-back and --resume both preserve inode)
        const r3b = mineJson(h3.env, 'restore', 'host/extra-1/_root', mV1);
        expect(r3b.status).toBe(0);
        const op3b = readJson(r3b.json.op_file);
        fs.mkdirSync(op3b.old_park_dir, { recursive: true, mode: 0o700 });
        fs.renameSync(path.join(mountExtra, 'SKILL.md'), path.join(op3b.old_park_dir, '.gskills-parked-SKILL.md'));
        for (const n of fs.readdirSync(mountExtra)) {
          if (n.startsWith('.gskills-')) continue;
          fs.renameSync(path.join(mountExtra, n), path.join(op3b.old_park_dir, n));
        }
        fs.chmodSync(op3b.old_park_dir, fs.lstatSync(mountExtra).mode & 0o777);
        op3b.status = 'in_progress';
        op3b.phase = 'swapping';
        fs.writeFileSync(r3b.json.op_file, JSON.stringify(op3b, null, 2) + '\n');
        const recEmpty = mineJson(h3.env, 'host', 'recover');
        expect(recEmpty.json.pending.length).toBe(1);
        expect(recEmpty.json.pending[0].state).toBe('partial');
        expect(recEmpty.json.pending[0].live_state).toBe('empty');
        expect(recEmpty.json.pending[0].can_putback).toBe(true);
        expect(recEmpty.json.pending[0].can_resume).toBe(true);
        const pbRecover = runSh(r3b.json.putback_script, ['--put-back']);
        expect(pbRecover.status, pbRecover.stderr).toBe(0);
        expect(fs.lstatSync(mountExtra, { bigint: true }).ino).toBe(mIno);
        expect(dirDigest(mountExtra)).toBe(mV2Dig);
      } finally {
        fs.chmodSync(parentBox, 0o755);
      }
    }

    // 4) Red-team #2.4: depth-0 undo failing mid swap-in-place rolls back via DISPLACED_DIR and preserves installed copy + inode
    const extra4 = testDir('rt24-undo-rb');
    writeSkill(extra4, 'undo-d0', 'V1.\n', { 'z-last.txt': 'v1\n' });
    setPastTimes(extra4);
    const h4 = makeHost('rt24-undo', { extraDirs: [extra4] });
    const s4a = mineJson(h4.env, 'save');
    expect(s4a.status).toBe(0);
    const d0V1 = s4a.json.host.commit;
    writeSkill(extra4, 'undo-d0', 'V2.\n', { 'z-last.txt': 'v2\n' });
    setPastTimes(extra4);
    expect(mineJson(h4.env, 'save').status).toBe(0);
    const r4 = mineJson(h4.env, 'restore', 'host/extra-1/_root', d0V1);
    expect(r4.status).toBe(0);
    expect(runSh(r4.json.putback_script).status).toBe(0);
    const instDig4 = dirDigest(extra4);
    const ino4 = fs.lstatSync(extra4, { bigint: true }).ino;
    // Wrap undo.sh by replacing only the swap-in-place call with one that moves SKILL.md out to UNDO_PARK and then exits 1!
    const brokenUndo = path.join(path.dirname(r4.json.undo_script), 'broken-undo-test.sh');
    const origUndoTxt = fs.readFileSync(r4.json.undo_script, 'utf8');
    const patchedUndoTxt = origUndoTxt.replace(
      'run_helper swap-in-place "$LIVE_DIR" "$UNDO_PARK" "$UNDO_STAGE" "$PARK_SK" "$SRC_SK"',
      'mkdir -p "$UNDO_PARK" && mv "$LIVE_DIR/SKILL.md" "$UNDO_PARK/$PARK_SK" && exit 1',
    );
    expect(patchedUndoTxt).not.toBe(origUndoTxt);
    fs.writeFileSync(brokenUndo, patchedUndoTxt, { mode: 0o700 });
    const u4Fail = runSh(brokenUndo);
    expect(u4Fail.status).toBe(1);
    expect(u4Fail.stderr).toContain('rolled back live folder');
    expect(fs.lstatSync(extra4, { bigint: true }).ino).toBe(ino4);
    expect(dirDigest(extra4)).toBe(instDig4);
    expect(fs.existsSync(path.join(extra4, 'SKILL.md'))).toBe(true);
    expect(readJson(r4.json.op_file).status).toBe('completed');

    // 5) Red-team #2.5: truncated/corrupt op record in host-restore-ops/ suspends BOTH new restores AND 2-absent deletions
    const h5 = makeHost('rt25-corrupt-journal');
    const skA = path.join(h5.wsMain, 'skills', 'alpha');
    const skB = path.join(h5.wsMain, 'skills', 'beta');
    writeSkill(skA, 'alpha', 'Alpha v1.\n');
    writeSkill(skB, 'beta', 'Beta v1.\n');
    setPastTimes(skA);
    setPastTimes(skB);
    const s5a = mineJson(h5.env, 'save');
    expect(s5a.status).toBe(0);
    const alphaV1 = s5a.json.host.commit;
    const opsDir5 = path.join(h5.paths.gskills, 'private', 'host-restore-ops');
    fs.mkdirSync(opsDir5, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(opsDir5, 'deadbeef0001.json'), '{truncated', { mode: 0o600 });

    // Recover sees host/unknown
    const rec5 = mineJson(h5.env, 'host', 'recover');
    expect(rec5.status).toBe(0);
    expect(rec5.json.pending.length).toBe(1);
    expect(rec5.json.pending[0].host_key).toBe('host/unknown');
    expect(rec5.json.pending[0].state).toBe('unknown');
    // Restore for ANY skill is suspended
    const blocked5 = mineJson(h5.env, 'restore', 'host/workspace-1/alpha', alphaV1);
    expect(blocked5.status).toBe(1);
    expect(blocked5.error.code).toBe('GSKILLS_MINE_HOST_PUTBACK_FAILED');
    // 2-absent deletion is ALSO suspended across 3 consecutive saves
    fs.rmSync(skB, { recursive: true, force: true });
    expect(mineJson(h5.env, 'save').status).toBe(0);
    expect(mineJson(h5.env, 'save').status).toBe(0);
    expect(mineJson(h5.env, 'save').status).toBe(0);
    const recAfter3 = JSON.parse(spawnSync('git', ['-C', h5.paths.mine, 'show', 'refs/gskills/host-records:records.json'], { encoding: 'utf8' }).stdout);
    expect(recAfter3.skills['host/workspace-1/beta'].deleted_at).toBeNull();
  });

  test('Pass 3 Option A hardening (all 14 blockers): 0700 op temp dir, parked-copy digest verification, resume backup enforcement, crash-safe deleted-skill undo, legacy _root backfill/unknown trailer, privacy sanitization, per-target lock, Poetry regex, equal-root guard, configChanged refusal, keep-local descendant protection, exact temp exclusion, missing-SKILL.md inside-root put-back, and quoted undo command', () => {
    // 1) Fix #1 + #14: 0700 per-op wrapper dir protects 0755 skill under 0700 root AND shell-quoted undo command works with spaces in GSKILLS_HOME
    const base1 = testDir('optA-1-14');
    const extra1 = path.join(base1, 'priv-extra');
    fs.mkdirSync(extra1, { mode: 0o700 });
    const sk1 = path.join(extra1, 'alpha');
    writeSkill(sk1, 'alpha', 'Body v1.\n');
    fs.chmodSync(sk1, 0o755);
    setPastTimes(sk1);
    const h1 = makeHost('optA-1', { extraDirs: [extra1] });
    const spacedHome = path.join(base1, 'my gskills home');
    fs.cpSync(h1.paths.gskills, spacedHome, { recursive: true });
    const env1 = { ...h1.env, GSKILLS_HOME: spacedHome };
    const s1 = mineJson(env1, 'save');
    expect(s1.status).toBe(0);
    const v1 = s1.json.host.commit;
    writeSkill(sk1, 'alpha', 'Body v2.\n');
    setPastTimes(sk1);
    expect(mineJson(env1, 'save').status).toBe(0);
    const r1 = mineJson(env1, 'restore', 'host/extra-1/alpha', v1);
    expect(r1.status).toBe(0);
    const op1 = readJson(r1.json.op_file);
    expect(op1.op_temp_dir).toBeTruthy();
    expect(path.dirname(op1.stage_dir)).toBe(op1.op_temp_dir);
    expect(path.dirname(op1.old_park_dir)).toBe(op1.op_temp_dir);
    // Intercept stage step to check mode 0700 on op_temp_dir while active
    const modeProbeFile = path.join(base1, 'op-temp-mode.txt');
    const probePb = path.join(path.dirname(r1.json.putback_script), 'probe-mode.sh');
    const pb1Src = fs.readFileSync(r1.json.putback_script, 'utf8').replace(
      'STEP="swapped"',
      '"$RUNTIME" -e \'const fs=require("node:fs");fs.writeFileSync(process.argv[1], String(fs.lstatSync(process.argv[2]).mode & 0o777))\' ' + JSON.stringify(modeProbeFile) + ' "$OP_TEMP_DIR"\nSTEP="swapped"',
    );
    fs.writeFileSync(probePb, pb1Src, { mode: 0o700 });
    const pb1 = runSh(probePb, [], env1);
    expect(pb1.status).toBe(0);
    expect(fs.readFileSync(modeProbeFile, 'utf8')).toBe(String(0o700));
    expect(fs.existsSync(op1.op_temp_dir)).toBe(false);
    // Quoted undo command in stdout must execute cleanly via sh -c even with spaces in GSKILLS_HOME
    const undoLine = pb1.stdout.split(/\r?\n/).find((l) => l.startsWith('Checked undo command: '));
    expect(undoLine).toBeTruthy();
    const undoCmd = undoLine.slice('Checked undo command: '.length);
    expect(undoCmd).toContain("'" + r1.json.undo_script + "'");
    const undoExec = spawnSync('sh', ['-c', undoCmd], { env: env1, encoding: 'utf8' });
    expect(undoExec.status).toBe(0);
    expect(fs.readFileSync(path.join(sk1, 'SKILL.md'), 'utf8')).toContain('Body v2.');

    // 2) Fix #2: verify OLD_PARK_DIR and UNDO_PARK digests before deletion (retain on conflict)
    const h2 = makeHost('optA-2');
    const sk2 = path.join(h2.wsMain, 'skills', 'park-guard');
    writeSkill(sk2, 'park-guard', 'Orig v1.\n');
    setPastTimes(sk2);
    const v2a = mineJson(h2.env, 'save').json.host.commit;
    writeSkill(sk2, 'park-guard', 'Cur v2.\n');
    setPastTimes(sk2);
    expect(mineJson(h2.env, 'save').status).toBe(0);
    const r2 = mineJson(h2.env, 'restore', 'host/workspace-1/park-guard', v2a);
    expect(r2.status).toBe(0);
    const op2 = readJson(r2.json.op_file);
    const mutatePb = path.join(path.dirname(r2.json.putback_script), 'mutate-park.sh');
    const mutatePbSrc = fs.readFileSync(r2.json.putback_script, 'utf8').replace(
      'STEP="finalizing"',
      'printf "unbacked user note\\n" > "$OLD_PARK_DIR/unbacked.txt"\nSTEP="finalizing"',
    );
    fs.writeFileSync(mutatePb, mutatePbSrc, { mode: 0o700 });
    const pb2 = runSh(mutatePb);
    expect(pb2.status).toBe(1);
    expect(pb2.stderr).toContain('kept it intact instead of deleting it');
    expect(fs.existsSync(path.join(op2.old_park_dir, 'unbacked.txt'))).toBe(true);
    expect(readJson(r2.json.op_file).phase).toBe('park_conflict');
    const rec2 = mineJson(h2.env, 'host', 'recover');
    expect(rec2.json.pending[0].state).toBe('unknown');
    // Removing the unbacked file allows --resume to verify and finish cleanly
    fs.rmSync(path.join(op2.old_park_dir, 'unbacked.txt'));
    expect(runSh(r2.json.putback_script, ['--resume']).status).toBe(0);
    expect(readJson(r2.json.op_file).status).toBe('completed');
    // Undo park conflict also retains mutated UNDO_PARK
    const mutateUndo = path.join(path.dirname(r2.json.undo_script), 'mutate-undo-park.sh');
    const mutateUndoSrc = fs.readFileSync(r2.json.undo_script, 'utf8').replace(
      'if ! verify_and_remove_undo_park; then',
      'printf "extra\\n" > "$UNDO_PARK/extra.txt"\nif ! verify_and_remove_undo_park; then',
    );
    fs.writeFileSync(mutateUndo, mutateUndoSrc, { mode: 0o700 });
    const u2 = runSh(mutateUndo);
    expect(u2.status).toBe(1);
    expect(u2.stderr).toContain('kept it intact instead of deleting it');
    expect(readJson(r2.json.op_file).phase).toBe('undo_park_conflict');
    expect(fs.existsSync(path.join(readJson(r2.json.op_file).undo_park, 'extra.txt'))).toBe(true);

    // 3) Fix #3: --resume enforces verified original backup (missing backup refused; identical-version creates backup; hidden_old copies without exposing SKILL.md)
    const h3 = makeHost('optA-3');
    const sk3 = path.join(h3.wsMain, 'skills', 'res-bk');
    writeSkill(sk3, 'res-bk', 'V1.\n');
    setPastTimes(sk3);
    const v3a = mineJson(h3.env, 'save').json.host.commit;
    writeSkill(sk3, 'res-bk', 'V2.\n');
    setPastTimes(sk3);
    expect(mineJson(h3.env, 'save').status).toBe(0);
    // 3a) Different-version live already matches new, backup & park both missing -> unknown & refused
    const r3a = mineJson(h3.env, 'restore', 'host/workspace-1/res-bk', v3a);
    expect(r3a.status).toBe(0);
    const op3a = readJson(r3a.json.op_file);
    writeSkill(sk3, 'res-bk', 'V1.\n');
    fs.writeFileSync(r3a.json.op_file, JSON.stringify({ ...op3a, status: 'in_progress', phase: 'swapped' }, null, 2) + '\n', { mode: 0o600 });
    const rec3a = mineJson(h3.env, 'host', 'recover');
    expect(rec3a.json.pending[0].state).toBe('unknown');
    expect(rec3a.json.pending[0].can_resume).toBe(false);
    expect(runSh(r3a.json.putback_script, ['--resume']).status).toBe(1);
    // Clear op3a to test 3b: identical-version restore interrupted before backup MUST create verified backup on --resume
    fs.rmSync(r3a.json.op_file);
    const r3b = mineJson(h3.env, 'restore', 'host/workspace-1/res-bk', v3a);
    expect(r3b.status).toBe(0);
    const op3b = readJson(r3b.json.op_file);
    fs.writeFileSync(r3b.json.op_file, JSON.stringify({ ...op3b, status: 'in_progress', phase: 'preflight' }, null, 2) + '\n', { mode: 0o600 });
    expect(fs.existsSync(op3b.backup_dir)).toBe(false);
    expect(runSh(r3b.json.putback_script, ['--resume']).status).toBe(0);
    expect(fs.existsSync(op3b.backup_dir)).toBe(true);
    expect(dirDigest(op3b.backup_dir)).toBe(op3b.expected_live_digest);

    // 4) Fix #4: deleted-skill undo journals undo_in_progress, atomically parks live dir, and completes idempotently on retry
    const h4 = makeHost('optA-4');
    const sk4 = path.join(h4.wsMain, 'skills', 'del-undo');
    writeSkill(sk4, 'del-undo', 'Gone v1.\n');
    setPastTimes(sk4);
    const v4 = mineJson(h4.env, 'save').json.host.commit;
    fs.rmSync(sk4, { recursive: true, force: true });
    const r4 = mineJson(h4.env, 'restore', 'host/workspace-1/del-undo', v4);
    expect(r4.status).toBe(0);
    expect(runSh(r4.json.putback_script).status).toBe(0);
    expect(fs.existsSync(sk4)).toBe(true);
    const op4 = readJson(r4.json.op_file);
    // Simulate crash right after atomic park (live absent, UNDO_PARK holds installed copy, status=undo_in_progress)
    const undoPark4 = path.join(op4.op_temp_dir, '.gskills-undo-old-' + op4.op_id);
    fs.mkdirSync(op4.op_temp_dir, { mode: 0o700 });
    fs.renameSync(sk4, undoPark4);
    fs.writeFileSync(r4.json.op_file, JSON.stringify({ ...op4, status: 'undo_in_progress', phase: 'undo_parking', undo_park: undoPark4 }, null, 2) + '\n', { mode: 0o600 });
    const rec4 = mineJson(h4.env, 'host', 'recover');
    expect(rec4.json.pending[0].state).toBe('partial');
    // Re-running undo script completes cleanly and cleans up UNDO_PARK + OP_TEMP_DIR
    expect(runSh(r4.json.undo_script).status).toBe(0);
    expect(fs.existsSync(sk4)).toBe(false);
    expect(fs.existsSync(undoPark4)).toBe(false);
    expect(fs.existsSync(op4.op_temp_dir)).toBe(false);
    expect(readJson(r4.json.op_file).status).toBe('undone');
    // 2nd run is idempotent
    const u4Again = runSh(r4.json.undo_script);
    expect(u4Again.status).toBe(0);
    expect(u4Again.stdout).toContain('already undone');

    // 5) Fix #5: pre-upgrade is_root_skill backfill for walked roots + Host-Root-Skills-Unknown trailer for unwalked legacy roots
    const extra5a = testDir('optA-5-walked');
    const extra5b = testDir('optA-5-unwalked');
    writeSkill(extra5a, 'walked-root', 'Walked root v1.\n');
    writeSkill(extra5b, 'unwalked-root', 'Unwalked root v1.\n');
    setPastTimes(extra5a);
    setPastTimes(extra5b);
    const h5 = makeHost('optA-5', { extraDirs: [extra5a, extra5b] });
    writeSkill(path.join(h5.wsMain, 'skills', 'trigger'), 'trigger', 'T1.\n');
    setPastTimes(path.join(h5.wsMain, 'skills', 'trigger'));
    expect(mineJson(h5.env, 'save').status).toBe(0);
    // Strip is_root_skill from both extra _root records to simulate pre-upgrade host-records
    const rec5Raw = JSON.parse(spawnSync('git', ['-C', h5.paths.mine, 'show', 'refs/gskills/host-records:records.json'], { encoding: 'utf8' }).stdout);
    delete rec5Raw.skills['host/extra-1/_root'].is_root_skill;
    delete rec5Raw.skills['host/extra-2/_root'].is_root_skill;
    const blob5 = spawnSync('git', ['-C', h5.paths.mine, 'hash-object', '-w', '--stdin'], { input: JSON.stringify(rec5Raw, null, 2) + '\n', encoding: 'utf8' }).stdout.trim();
    const tree5 = spawnSync('git', ['-C', h5.paths.mine, 'mktree'], { input: '100644 blob ' + blob5 + '\trecords.json\n', encoding: 'utf8' }).stdout.trim();
    const oldRec5 = spawnSync('git', ['-C', h5.paths.mine, 'rev-parse', 'refs/gskills/host-records'], { encoding: 'utf8' }).stdout.trim();
    const newRec5 = spawnSync('git', ['-C', h5.paths.mine, 'commit-tree', tree5, '-p', oldRec5, '-m', 'legacy records'], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' }, encoding: 'utf8' }).stdout.trim();
    spawnSync('git', ['-C', h5.paths.mine, 'update-ref', 'refs/gskills/host-records', newRec5]);
    // Make extra5b unreadable so only extra5a is walked while trigger changes
    fs.chmodSync(extra5b, 0o000);
    let s5Next;
    try {
      writeSkill(path.join(h5.wsMain, 'skills', 'trigger'), 'trigger', 'T2.\n');
      setPastTimes(path.join(h5.wsMain, 'skills', 'trigger'));
      s5Next = mineJson(h5.env, 'save');
    } finally {
      fs.chmodSync(extra5b, 0o755);
    }
    expect(s5Next.status).toBe(1);
    const c5 = JSON.parse(s5Next.stdout).host.commit;
    const msg5 = spawnSync('git', ['-C', h5.paths.mine, 'show', '-s', '--format=%B', c5], { encoding: 'utf8' }).stdout;
    expect(msg5).toContain('Host-Root-Skills: host/extra-1/_root');
    expect(msg5).toContain('Host-Root-Skills-Unknown: host/extra-2/_root');
    // Walked extra-1/_root restores cleanly to depth-0; unwalked extra-2/_root refuses safely!
    const r5a = mineJson(h5.env, 'restore', 'host/extra-1/_root', c5);
    expect(r5a.status).toBe(0);
    expect(r5a.json.live_path).toBe(extra5a);
    const r5b = mineJson(h5.env, 'restore', 'host/extra-2/_root', c5);
    expect(r5b.status).toBe(2);
    expect(r5b.error.code).toBe('GSKILLS_USAGE');
    expect(r5b.error.message).toContain('does not confirm whether it came from the extra root directory');

    // 6) Fix #6: previewHost and captureHost redact private-looking keys and names in keep/unchanged/saved/deleted
    const h6 = makeHost('optA-6');
    const privLabel6 = ['alice', 'acme.org'].join('@');
    const sk6 = path.join(h6.wsMain, 'skills', privLabel6);
    writeSkill(sk6, privLabel6, 'Safe body.\n');
    setPastTimes(sk6);
    expect(mineJson(h6.env, 'host', 'refresh').status).toBe(0);
    const pv6 = mineJson(h6.env, 'host', 'preview');
    expect(pv6.status).toBe(0);
    expect(JSON.stringify(pv6.json)).not.toContain(privLabel6);
    expect(mineJson(h6.env, 'keep-local', 'host/workspace-1/' + privLabel6).status).toBe(0);
    const s6 = mineJson(h6.env, 'save');
    expect(s6.status).toBe(0);
    expect(JSON.stringify(s6.json.host)).not.toContain(privLabel6);
    const pv6b = mineJson(h6.env, 'host', 'preview');
    expect(pv6b.status).toBe(0);
    expect(JSON.stringify(pv6b.json)).not.toContain(privLabel6);

    // 7) Fix #7: per-target lock blocks concurrent put-back/undo/restore and reclaims stale dead-PID locks
    const h7 = makeHost('optA-7');
    const sk7 = path.join(h7.wsMain, 'skills', 'locked');
    writeSkill(sk7, 'locked', 'V1.\n');
    setPastTimes(sk7);
    const v7 = mineJson(h7.env, 'save').json.host.commit;
    writeSkill(sk7, 'locked', 'V2.\n');
    setPastTimes(sk7);
    expect(mineJson(h7.env, 'save').status).toBe(0);
    const r7 = mineJson(h7.env, 'restore', 'host/workspace-1/locked', v7);
    expect(r7.status).toBe(0);
    const op7 = readJson(r7.json.op_file);
    expect(op7.lock_path).toBeTruthy();
    // Live PID lock blocks put-back, undo, and new restore without touching live
    fs.writeFileSync(op7.lock_path, JSON.stringify({ pid: process.pid, op_id: 'other' }) + '\n', { mode: 0o600 });
    const pb7Busy = runSh(r7.json.putback_script);
    expect(pb7Busy.status).toBe(1);
    expect(pb7Busy.stderr).toContain('already running');
    const u7Busy = runSh(r7.json.undo_script);
    expect(u7Busy.status).toBe(1);
    expect(u7Busy.stderr).toContain('already running');
    const r7Busy = mineJson(h7.env, 'restore', 'host/workspace-1/locked', v7);
    expect(r7Busy.status).toBe(1);
    expect(r7Busy.error.code).toBe('GSKILLS_MINE_HOST_PUTBACK_FAILED');
    // Stale dead PID lock is reclaimed automatically
    fs.writeFileSync(op7.lock_path, JSON.stringify({ pid: 99999999, op_id: 'dead' }) + '\n', { mode: 0o600 });
    expect(runSh(r7.json.putback_script).status).toBe(0);
    expect(fs.existsSync(op7.lock_path)).toBe(false);

    // 8) Fix #8: Poetry [tool.poetry.dependencies] and [project] regex stop at next TOML table without /m bug
    const h8 = makeHost('optA-8');
    const sk8a = path.join(h8.wsMain, 'skills', 'poetry-deps');
    const sk8b = path.join(h8.wsMain, 'skills', 'poetry-python-only');
    const sk8c = path.join(h8.wsMain, 'skills', 'pep621-other-table');
    writeSkill(sk8a, 'poetry-deps', 'A.\n', { 'pyproject.toml': '[tool.poetry.dependencies]\npython = "^3.11"\nrequests = "^2.31"\n[tool.poetry.group.dev.dependencies]\npytest = "^8"\n' });
    writeSkill(sk8b, 'poetry-python-only', 'B.\n', { 'pyproject.toml': '[tool.poetry.dependencies]\npython = "^3.11"\n[tool.poetry.group.dev.dependencies]\npytest = "^8"\n' });
    writeSkill(sk8c, 'pep621-other-table', 'C.\n', { 'pyproject.toml': '[project]\nname = "demo"\n[tool.other]\ndependencies = ["httpx"]\n' });
    setPastTimes(sk8a); setPastTimes(sk8b); setPastTimes(sk8c);
    const v8 = mineJson(h8.env, 'save').json.host.commit;
    const r8a = mineJson(h8.env, 'restore', 'host/workspace-1/poetry-deps', v8);
    const r8b = mineJson(h8.env, 'restore', 'host/workspace-1/poetry-python-only', v8);
    const r8c = mineJson(h8.env, 'restore', 'host/workspace-1/pep621-other-table', v8);
    expect(r8a.json.missing_dependency_dirs.some((d) => d.dir === '.venv')).toBe(true);
    expect(r8b.json.missing_dependency_dirs.length).toBe(0);
    expect(r8c.json.missing_dependency_dirs.length).toBe(0);

    // 9) Fix #9: reject live targets EQUAL to another recorded root (not only strictly containing one)
    const outer9 = testDir('optA-9-outer');
    const inner9 = path.join(outer9, 'exact-child');
    writeSkill(inner9, 'exact-child', 'V1.\n');
    setPastTimes(inner9);
    const h9 = makeHost('optA-9', { extraDirs: [outer9] });
    const v9 = mineJson(h9.env, 'save').json.host.commit;
    // Now add inner9 as a second extra root and refresh
    const cfg9 = JSON.parse(fs.readFileSync(path.join(h9.stateDir, 'openclaw.json'), 'utf8'));
    cfg9.skills.load.extraDirs = [outer9, inner9];
    fs.writeFileSync(path.join(h9.stateDir, 'openclaw.json'), JSON.stringify(cfg9, null, 2));
    fs.writeFileSync(path.join(h9.root, 'extra-dirs.json'), JSON.stringify([outer9, inner9]));
    expect(mineJson(h9.env, 'host', 'refresh').status).toBe(0);
    const r9 = mineJson(h9.env, 'restore', 'host/extra-1/exact-child', v9);
    expect(r9.status).toBe(2);
    expect(r9.error.code).toBe('GSKILLS_USAGE');
    expect(r9.error.message).toContain('matches or contains another configured OpenClaw root');

    // 10) Fix #10: stale configChanged refused in both restore and keep-local
    const h10 = makeHost('optA-10');
    const sk10 = path.join(h10.wsMain, 'skills', 'stale-cfg');
    writeSkill(sk10, 'stale-cfg', 'V1.\n');
    setPastTimes(sk10);
    const v10 = mineJson(h10.env, 'save').json.host.commit;
    const cfg10 = JSON.parse(fs.readFileSync(path.join(h10.stateDir, 'openclaw.json'), 'utf8'));
    cfg10.skills = { load: { extraDirs: [testDir('optA-10-new-extra')] } };
    fs.writeFileSync(path.join(h10.stateDir, 'openclaw.json'), JSON.stringify(cfg10, null, 2));
    const r10 = mineJson(h10.env, 'restore', 'host/workspace-1/stale-cfg', v10);
    expect(r10.status).toBe(1);
    expect(r10.error.code).toBe('GSKILLS_MINE_HOST_ROOTS_STALE');
    const kl10 = mineJson(h10.env, 'keep-local', 'host/workspace-1/stale-cfg');
    expect(kl10.status).toBe(1);
    expect(kl10.error.code).toBe('GSKILLS_MINE_HOST_ROOTS_STALE');

    // 11) Fix #11: keep-local passes active descendant protectedReplaceKeys so nested saved skill survives
    const extra11 = testDir('optA-11');
    const par11 = path.join(extra11, 'parent');
    const ch11 = path.join(par11, 'child');
    writeSkill(par11, 'parent', 'Parent v1.\n');
    writeSkill(ch11, 'child', 'Child v1.\n');
    setPastTimes(par11); setPastTimes(ch11);
    const h11 = makeHost('optA-11', { extraDirs: [extra11] });
    expect(mineJson(h11.env, 'save').status).toBe(0);
    writeSkill(par11, 'parent', 'Parent v2 updated.\n');
    setPastTimes(par11);
    const kl11 = mineJson(h11.env, 'keep-local', 'host/extra-1/parent');
    expect(kl11.status).toBe(0);
    const childStillThere = spawnSync('git', ['-C', h11.paths.mine, 'cat-file', '-e', 'refs/gskills/host:host/extra-1/parent/child/SKILL.md']);
    expect(childStillThere.status).toBe(0);

    // 12) Fix #12: exact op-owned temp exclusion — legitimate folder starting with .gskills-putback-stage- is included, not silently ignored
    const h12 = makeHost('optA-12');
    const sk12 = path.join(h12.wsMain, 'skills', 'dot-user');
    writeSkill(sk12, 'dot-user', 'Dot user v1.\n', { '.gskills-putback-stage-notes/readme.txt': 'important\n' });
    setPastTimes(sk12);
    const s12 = mineJson(h12.env, 'save');
    expect(s12.status).toBe(0);
    const dotSaved = spawnSync('git', ['-C', h12.paths.mine, 'show', s12.json.host.commit + ':host/workspace-1/dot-user/.gskills-putback-stage-notes/readme.txt'], { encoding: 'utf8' });
    expect(dotSaved.status).toBe(0);
    expect(dotSaved.stdout).toBe('important\n');
    const d12Before = dirDigest(sk12);
    fs.writeFileSync(path.join(sk12, '.gskills-putback-stage-notes', 'readme.txt'), 'changed\n');
    expect(dirDigest(sk12)).not.toBe(d12Before);

    // 13) Fix #13: inside-root put-back + undo succeed when live folder exists without SKILL.md
    const base13 = testDir('optA-13-parent');
    const extra13 = path.join(base13, 'extra');
    const sk13 = path.join(extra13, 'no-skillmd');
    writeSkill(sk13, 'no-skillmd', 'Good v1.\n', { 'notes.txt': 'v1\n' });
    setPastTimes(sk13);
    const h13 = makeHost('optA-13', { extraDirs: [extra13] });
    const v13 = mineJson(h13.env, 'save').json.host.commit;
    fs.rmSync(path.join(sk13, 'SKILL.md'));
    fs.writeFileSync(path.join(sk13, 'notes.txt'), 'wip\n');
    // Make root parent read-only so restore forces stageInsideRoot = true
    fs.chmodSync(base13, 0o555);
    try {
      const r13 = mineJson(h13.env, 'restore', 'host/extra-1/no-skillmd', v13);
      expect(r13.status).toBe(0);
      expect(readJson(r13.json.op_file).stage_inside_root).toBe(true);
      const pb13 = runSh(r13.json.putback_script);
      expect(pb13.status).toBe(0);
      expect(fs.readFileSync(path.join(sk13, 'SKILL.md'), 'utf8')).toContain('Good v1.');
      const u13 = runSh(r13.json.undo_script);
      expect(u13.status).toBe(0);
      expect(fs.existsSync(path.join(sk13, 'SKILL.md'))).toBe(false);
      expect(fs.readFileSync(path.join(sk13, 'notes.txt'), 'utf8')).toBe('wip\n');
    } finally {
      fs.chmodSync(base13, 0o755);
    }
  });

  test('Option B script hardening: rollback keeps concurrent edits, signals end the script, an interrupted replacement undo can be retried, one stale-lock reclaimer wins, deleted-skill undo retry checks the park, and large files hash in chunks', async () => {
    const inject = (src, marker, text) => {
      expect(src.includes(marker), marker).toBe(true);
      return src.replace(marker, () => text);
    };
    const sha = (data) => createHash('sha256').update(data).digest('hex');
    const runShAsync = (scriptPath) => new Promise((resolve) => {
      const child = spawn('/bin/sh', [scriptPath]);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
    });

    // 1) Large files are hashed in 64 KiB reads and still give the same digest as whole-buffer hashing.
    const bigBytes = Buffer.from(Array.from({ length: 200_003 }, (_, i) => (i * 31 + 7) % 251));
    const digestDir = testDir('optB-chunked-digest');
    fs.writeFileSync(path.join(digestDir, 'SKILL.md'), 'chunked\n');
    fs.writeFileSync(path.join(digestDir, 'big.bin'), bigBytes);
    const rootModeTag = (fs.lstatSync(digestDir).mode & 0o7777).toString(8).padStart(3, '0');
    const skillModeTag = (fs.lstatSync(path.join(digestDir, 'SKILL.md')).mode & 0o7777).toString(8).padStart(3, '0');
    const bigModeTag = (fs.lstatSync(path.join(digestDir, 'big.bin')).mode & 0o7777).toString(8).padStart(3, '0');
    expect(dirDigest(digestDir, { digestVersion: 1 })).toBe(sha(JSON.stringify([
      ['file', 'SKILL.md', '644', sha('chunked\n')],
      ['file', 'big.bin', '644', sha(bigBytes)],
    ])));
    expect(dirDigest(digestDir)).toBe(sha(JSON.stringify([
      ['dir', '.', rootModeTag],
      ['file', 'SKILL.md', skillModeTag, sha('chunked\n')],
      ['file', 'big.bin', bigModeTag, sha(bigBytes)],
    ])));

    // 2) Put-back rollback after the swap keeps a file written in between instead of deleting it.
    const h1 = makeHost('optB-1');
    const sk1 = path.join(h1.wsMain, 'skills', 'edited');
    writeSkill(sk1, 'edited', 'V1.\n', { 'big.bin': bigBytes });
    setPastTimes(sk1);
    const v1 = mineJson(h1.env, 'save').json.host.commit;
    writeSkill(sk1, 'edited', 'V2.\n');
    setPastTimes(sk1);
    expect(mineJson(h1.env, 'save').status).toBe(0);
    const v2Digest1 = dirDigest(sk1);
    const r1 = mineJson(h1.env, 'restore', 'host/workspace-1/edited', v1);
    expect(r1.status).toBe(0);
    const pbSrc1 = fs.readFileSync(r1.json.putback_script, 'utf8');
    expect(pbSrc1).not.toContain('readFileSync(full)');
    expect(pbSrc1).toContain('fs.readSync(fd, buf, 0, 65536, null)');
    const editAfterSwap = path.join(path.dirname(r1.json.putback_script), 'edit-after-swap.sh');
    fs.writeFileSync(editAfterSwap, inject(pbSrc1, 'STEP="swapped"', 'STEP="swapped"\nprintf "typed after the swap\\n" > "$LIVE_DIR/concurrent-note.txt"'), { mode: 0o700 });
    const pb1 = runSh(editAfterSwap);
    expect(pb1.status).toBe(1);
    expect(dirDigest(sk1)).toBe(v2Digest1);
    const op1 = readJson(r1.json.op_file);
    expect(op1.status).toBe('rolled_back');
    expect(op1.conflict_dir.startsWith(path.join(h1.paths.gskills, 'restored') + path.sep)).toBe(true);
    expect(fs.readFileSync(path.join(op1.conflict_dir, 'concurrent-note.txt'), 'utf8')).toBe('typed after the swap\n');
    expect(pb1.stderr).toContain('unrecognized live contents were kept at ' + op1.conflict_dir);
    expect(fs.existsSync(op1.op_temp_dir)).toBe(false);

    // A clean put-back with the multi-chunk file passes every digest check in the script.
    const r1b = mineJson(h1.env, 'restore', 'host/workspace-1/edited', v1);
    expect(r1b.status).toBe(0);
    const pb1b = runSh(r1b.json.putback_script);
    expect(pb1b.status, pb1b.stderr).toBe(0);
    const op1b = readJson(r1b.json.op_file);
    const installedDigest1 = op1b.installed_digest;
    expect(dirDigest(sk1)).toBe(installedDigest1);

    // 3) INT / TERM / HUP release the lock and end the script with the signal's exit code; nothing runs unlocked.
    const signalMarker = 'CUR_STATUS=$(run_helper read-op-field "$OP_FILE" status)';
    for (const scriptPath of [r1b.json.putback_script, r1b.json.undo_script]) {
      for (const [sig, code] of [['TERM', 143], ['INT', 130], ['HUP', 129]]) {
        const continued = path.join(h1.root, 'continued-after-' + sig);
        const probe = path.join(path.dirname(scriptPath), 'signal-' + sig + '-' + path.basename(scriptPath));
        fs.writeFileSync(probe, inject(fs.readFileSync(scriptPath, 'utf8'), signalMarker, 'kill -' + sig + ' $$\nprintf continued > ' + JSON.stringify(continued) + '\n' + signalMarker), { mode: 0o700 });
        const res = runSh(probe, scriptPath === r1b.json.putback_script ? ['--resume'] : []);
        expect(res.status, sig + ' ' + path.basename(scriptPath)).toBe(code);
        expect(fs.existsSync(continued), sig).toBe(false);
        expect(fs.existsSync(op1b.lock_path), sig).toBe(false);
      }
    }
    expect(dirDigest(sk1)).toBe(installedDigest1);
    expect(readJson(r1b.json.op_file).status).toBe('completed');

    // 4) Exactly one of several simultaneous stale-lock reclaimers gets the lock.
    const lockHeader = pbSrc1.slice(0, pbSrc1.indexOf('if [ ! -f "$OP_FILE" ] || [ -L "$OP_FILE" ]; then'));
    expect(lockHeader).toContain('LOCK_HELD=1');
    const holdLock = path.join(path.dirname(r1.json.putback_script), 'hold-lock.sh');
    fs.writeFileSync(holdLock, lockHeader + 'printf "ACQUIRED\\n"\nsleep 2\nexit 0\n', { mode: 0o700 });
    const opsDir1 = path.dirname(op1.lock_path);
    for (let round = 0; round < 2; round++) {
      fs.writeFileSync(op1.lock_path, JSON.stringify({ pid: 99999999, op_id: 'dead' }) + '\n', { mode: 0o600 });
      const results = await Promise.all(Array.from({ length: 8 }, () => runShAsync(holdLock)));
      const winners = results.filter((x) => x.status === 0 && x.stdout.includes('ACQUIRED'));
      const losers = results.filter((x) => x.status === 1 && !x.stdout.includes('ACQUIRED'));
      expect(winners.length, JSON.stringify(results)).toBe(1);
      expect(losers.length, JSON.stringify(results)).toBe(7);
      for (const l of losers) expect(l.stderr).toMatch(/already running|could not acquire/);
      expect(fs.readdirSync(opsDir1).filter((n) => n.includes('.reclaim') || n.includes('.stale-') || n.endsWith('.lock'))).toEqual([]);
    }
    // A reclaim marker left by a stopped run fails closed: the stale lock is left alone until the marker is removed.
    const staleLockText = JSON.stringify({ pid: 99999999, op_id: 'dead' }) + '\n';
    fs.writeFileSync(op1.lock_path, staleLockText, { mode: 0o600 });
    fs.writeFileSync(op1.lock_path + '.reclaim', JSON.stringify({ pid: 99999998 }) + '\n', { mode: 0o600 });
    const guarded = runSh(holdLock);
    expect(guarded.status).toBe(1);
    expect(guarded.stderr).toContain('lock-reclaim marker');
    expect(fs.readFileSync(op1.lock_path, 'utf8')).toBe(staleLockText);
    fs.rmSync(op1.lock_path + '.reclaim');
    fs.rmSync(op1.lock_path);

    // 5) Undo rollback after its swap also keeps a file written in between.
    const undoEdit = path.join(path.dirname(r1b.json.undo_script), 'undo-edit-after-swap.sh');
    fs.writeFileSync(undoEdit, inject(fs.readFileSync(r1b.json.undo_script, 'utf8'), 'UNDO_STEP="verifying"', 'UNDO_STEP="verifying"\nprintf "typed during undo\\n" > "$LIVE_DIR/undo-note.txt"'), { mode: 0o700 });
    const u1 = runSh(undoEdit);
    expect(u1.status).toBe(1);
    expect(u1.stderr).toContain('rolled back live folder');
    expect(dirDigest(sk1)).toBe(installedDigest1);
    const op1c = readJson(r1b.json.op_file);
    expect(op1c.status).toBe('completed');
    expect(fs.readFileSync(path.join(op1c.conflict_dir, 'undo-note.txt'), 'utf8')).toBe('typed during undo\n');
    expect(u1.stderr).toContain(op1c.conflict_dir);

    // 6) Depth-0 root: rollback moves unrecognized entries out of the root instead of clearing them.
    const extraD = testDir('optB-depth0');
    writeSkill(extraD, 'solo', 'Root v1.\n', { 'extra.txt': 'v1\n' });
    setPastTimes(extraD);
    const hd = makeHost('optB-depth0', { extraDirs: [extraD] });
    const vd1 = mineJson(hd.env, 'save').json.host.commit;
    writeSkill(extraD, 'solo', 'Root v2.\n', { 'v2-only.txt': 'only in v2\n' });
    setPastTimes(extraD);
    expect(mineJson(hd.env, 'save').status).toBe(0);
    const vd2Digest = dirDigest(extraD);
    const rootIno = fs.lstatSync(extraD, { bigint: true }).ino;
    const rd = mineJson(hd.env, 'restore', 'host/extra-1/_root', vd1);
    expect(rd.status).toBe(0);
    const depth0Edit = path.join(path.dirname(rd.json.putback_script), 'depth0-edit-after-swap.sh');
    fs.writeFileSync(depth0Edit, inject(fs.readFileSync(rd.json.putback_script, 'utf8'), 'STEP="swapped"', 'STEP="swapped"\nprintf "root edit\\n" > "$LIVE_DIR/root-note.txt"'), { mode: 0o700 });
    const pbd = runSh(depth0Edit);
    expect(pbd.status).toBe(1);
    expect(fs.lstatSync(extraD, { bigint: true }).ino).toBe(rootIno);
    expect(dirDigest(extraD)).toBe(vd2Digest);
    const opd = readJson(rd.json.op_file);
    expect(opd.status).toBe('rolled_back');
    expect(fs.readFileSync(path.join(opd.conflict_dir, 'root-note.txt'), 'utf8')).toBe('root edit\n');

    // 7) Depth-0 undo stopped in the middle of the in-place swap is finished from the verified backup.
    const rd2 = mineJson(hd.env, 'restore', 'host/extra-1/_root', vd1);
    expect(rd2.status).toBe(0);
    expect(runSh(rd2.json.putback_script).status).toBe(0);
    const opd2 = readJson(rd2.json.op_file);
    const displacedD = path.join(path.dirname(opd2.archive_dir), 'manual-displaced-copy');
    fs.cpSync(extraD, displacedD, { recursive: true });
    expect(dirDigest(displacedD)).toBe(opd2.installed_digest);
    fs.mkdirSync(opd2.op_temp_dir, { mode: 0o700 });
    const parkD = path.join(opd2.op_temp_dir, '.gskills-undo-old-' + opd2.op_id);
    const stageD = path.join(opd2.op_temp_dir, '.gskills-undo-stage-' + opd2.op_id);
    fs.mkdirSync(parkD, { mode: 0o700 });
    fs.mkdirSync(stageD, { mode: 0o700 });
    fs.renameSync(path.join(extraD, 'SKILL.md'), path.join(parkD, opd2.stage_inside_root ? PARKED_SKILL_MD : 'SKILL.md'));
    fs.copyFileSync(path.join(opd2.backup_dir, 'v2-only.txt'), path.join(extraD, 'v2-only.txt'));
    fs.copyFileSync(path.join(opd2.backup_dir, 'extra.txt'), path.join(stageD, 'extra.txt'));
    fs.writeFileSync(rd2.json.op_file, JSON.stringify({ ...opd2, status: 'undo_in_progress', phase: 'undo_swapping', undo_stage: stageD, undo_park: parkD, displaced_dir: displacedD }, null, 2) + '\n', { mode: 0o600 });
    const recD = mineJson(hd.env, 'host', 'recover');
    expect(recD.json.pending[0].state).toBe('partial');
    expect(recD.json.pending[0].resume_command).toContain(path.basename(rd2.json.undo_script));
    const ud = runSh(rd2.json.undo_script);
    expect(ud.status, ud.stderr).toBe(0);
    expect(fs.lstatSync(extraD, { bigint: true }).ino).toBe(rootIno);
    expect(dirDigest(extraD)).toBe(vd2Digest);
    expect(readJson(rd2.json.op_file).status).toBe('undone');
    expect(fs.existsSync(opd2.op_temp_dir)).toBe(false);
    expect(dirDigest(displacedD)).toBe(opd2.installed_digest);

    // 8) Replacement undo hard-stopped right after parking the live folder can be retried to completion.
    const h3 = makeHost('optB-3');
    const sk3 = path.join(h3.wsMain, 'skills', 'retry');
    writeSkill(sk3, 'retry', 'V1.\n', { 'notes.txt': 'one\n' });
    setPastTimes(sk3);
    const v3 = mineJson(h3.env, 'save').json.host.commit;
    writeSkill(sk3, 'retry', 'V2.\n', { 'notes.txt': 'two\n' });
    setPastTimes(sk3);
    expect(mineJson(h3.env, 'save').status).toBe(0);
    const v2Digest3 = dirDigest(sk3);
    const restoreAndPutBack = () => {
      const r = mineJson(h3.env, 'restore', 'host/workspace-1/retry', v3);
      expect(r.status, r.out).toBe(0);
      const pb = runSh(r.json.putback_script);
      expect(pb.status, pb.stderr).toBe(0);
      return r;
    };
    const parkThenPlace = '  mv "$LIVE_DIR" "$UNDO_PARK"\n  mv "$UNDO_STAGE" "$LIVE_DIR"';
    const killedAfterPark = (r, name) => {
      const probe = path.join(path.dirname(r.json.undo_script), name);
      fs.writeFileSync(probe, inject(fs.readFileSync(r.json.undo_script, 'utf8'), parkThenPlace, '  mv "$LIVE_DIR" "$UNDO_PARK"\n  kill -9 $$\n  mv "$UNDO_STAGE" "$LIVE_DIR"'), { mode: 0o700 });
      const res = runSh(probe);
      expect(res.signal).toBe('SIGKILL');
      expect(fs.existsSync(sk3)).toBe(false);
      expect(readJson(r.json.op_file).status).toBe('undo_in_progress');
    };
    const r3a = restoreAndPutBack();
    killedAfterPark(r3a, 'kill-after-park.sh');
    const rec3a = mineJson(h3.env, 'host', 'recover');
    expect(rec3a.json.pending.length).toBe(1);
    expect(rec3a.json.pending[0].state).toBe('partial');
    expect(rec3a.json.pending[0].can_resume).toBe(true);
    expect(rec3a.json.pending[0].resume_command).toContain(path.basename(r3a.json.undo_script));
    expect(rec3a.json.pending[0].resume_command).not.toContain('--resume');
    const blocked3a = mineJson(h3.env, 'restore', 'host/workspace-1/retry', v3);
    expect(blocked3a.status).toBe(1);
    expect(blocked3a.error.code).toBe('GSKILLS_MINE_HOST_PUTBACK_FAILED');
    const resume3a = runSh(r3a.json.putback_script, ['--resume']);
    expect(resume3a.status).toBe(1);
    expect(resume3a.stderr).toContain('checked undo');
    expect(fs.existsSync(sk3)).toBe(false);
    const u3a = runSh(r3a.json.undo_script);
    expect(u3a.status, u3a.stderr).toBe(0);
    expect(dirDigest(sk3)).toBe(v2Digest3);
    const op3a = readJson(r3a.json.op_file);
    expect(op3a.status).toBe('undone');
    expect(fs.existsSync(op3a.op_temp_dir)).toBe(false);
    expect(fs.existsSync(op3a.lock_path)).toBe(false);
    expect(dirDigest(op3a.displaced_dir)).toBe(op3a.installed_digest);
    expect(runSh(r3a.json.undo_script).stdout).toContain('already undone');
    expect(mineJson(h3.env, 'host', 'recover').json.pending.length).toBe(0);

    // 9) Stopped after the journal says "undoing" but before anything moved: the retry starts the undo over and reuses the displaced copy.
    const r3b = restoreAndPutBack();
    const killBeforeMove = path.join(path.dirname(r3b.json.undo_script), 'kill-before-move.sh');
    fs.writeFileSync(killBeforeMove, inject(fs.readFileSync(r3b.json.undo_script, 'utf8'), 'UNDO_LIVE_TOUCHED=1', 'kill -9 $$'), { mode: 0o700 });
    expect(runSh(killBeforeMove).signal).toBe('SIGKILL');
    const op3bMid = readJson(r3b.json.op_file);
    expect(op3bMid.status).toBe('undo_in_progress');
    expect(dirDigest(sk3)).toBe(op3bMid.installed_digest);
    const u3b = runSh(r3b.json.undo_script);
    expect(u3b.status, u3b.stderr).toBe(0);
    expect(dirDigest(sk3)).toBe(v2Digest3);
    const op3b = readJson(r3b.json.op_file);
    expect(op3b.status).toBe('undone');
    expect(op3b.displaced_dir).toBe(op3bMid.displaced_dir);
    expect(fs.existsSync(op3b.op_temp_dir)).toBe(false);

    // 10) A parked copy that gained a file keeps the undo open until the operator moves it; then the retry finishes.
    const r3e = restoreAndPutBack();
    const growPark = path.join(path.dirname(r3e.json.undo_script), 'grow-park.sh');
    fs.writeFileSync(growPark, inject(fs.readFileSync(r3e.json.undo_script, 'utf8'), 'if ! verify_and_remove_undo_park; then', 'printf "extra\\n" > "$UNDO_PARK/extra.txt"\nif ! verify_and_remove_undo_park; then'), { mode: 0o700 });
    expect(runSh(growPark).status).toBe(1);
    const op3eMid = readJson(r3e.json.op_file);
    expect(op3eMid.phase).toBe('undo_park_conflict');
    const u3eHeld = runSh(r3e.json.undo_script);
    expect(u3eHeld.status).toBe(1);
    expect(u3eHeld.stderr).toContain('Move it elsewhere');
    expect(fs.readFileSync(path.join(op3eMid.undo_park, 'extra.txt'), 'utf8')).toBe('extra\n');
    expect(dirDigest(sk3)).toBe(v2Digest3);
    fs.renameSync(op3eMid.undo_park, path.join(h3.root, 'park-moved-by-operator'));
    const u3e = runSh(r3e.json.undo_script);
    expect(u3e.status, u3e.stderr).toBe(0);
    expect(readJson(r3e.json.op_file).status).toBe('undone');
    expect(fs.existsSync(op3eMid.op_temp_dir)).toBe(false);

    // 11) Hard stop after parking, with the staged original gone too: the retry rebuilds it from the verified backup.
    const r3r = restoreAndPutBack();
    killedAfterPark(r3r, 'kill-after-park-restage.sh');
    fs.rmSync(readJson(r3r.json.op_file).undo_stage, { recursive: true, force: true });
    const u3r = runSh(r3r.json.undo_script);
    expect(u3r.status, u3r.stderr).toBe(0);
    expect(dirDigest(sk3)).toBe(v2Digest3);
    expect(readJson(r3r.json.op_file).status).toBe('undone');

    // 12) Staging inside the root: a hard stop while the original still has its SKILL.md hidden is finished without ever showing two.
    const base9 = testDir('optB-inside-parent');
    const extra9 = path.join(base9, 'extra');
    const sk9 = path.join(extra9, 'inside');
    writeSkill(sk9, 'inside', 'In v1.\n');
    setPastTimes(sk9);
    const h9 = makeHost('optB-inside', { extraDirs: [extra9] });
    const v9 = mineJson(h9.env, 'save').json.host.commit;
    writeSkill(sk9, 'inside', 'In v2.\n');
    setPastTimes(sk9);
    expect(mineJson(h9.env, 'save').status).toBe(0);
    const v2Digest9 = dirDigest(sk9);
    fs.chmodSync(base9, 0o555);
    try {
      const r9 = mineJson(h9.env, 'restore', 'host/extra-1/inside', v9);
      expect(r9.status).toBe(0);
      expect(readJson(r9.json.op_file).stage_inside_root).toBe(true);
      expect(runSh(r9.json.putback_script).status).toBe(0);
      const placeThenUnhide = '\n  mv "$UNDO_STAGE" "$LIVE_DIR"\n  if [ "$STAGE_INSIDE_ROOT" = "1" ]';
      const killHidden = path.join(path.dirname(r9.json.undo_script), 'kill-while-hidden.sh');
      fs.writeFileSync(killHidden, inject(fs.readFileSync(r9.json.undo_script, 'utf8'), placeThenUnhide, '\n  mv "$UNDO_STAGE" "$LIVE_DIR"\n  kill -9 $$\n  if [ "$STAGE_INSIDE_ROOT" = "1" ]'), { mode: 0o700 });
      expect(runSh(killHidden).signal).toBe('SIGKILL');
      expect(fs.existsSync(path.join(sk9, 'SKILL.md'))).toBe(false);
      expect(fs.existsSync(path.join(sk9, STAGED_SKILL_MD))).toBe(true);
      expect(countSkillMdUnder(extra9)).toBe(0);
      const rec9 = mineJson(h9.env, 'host', 'recover');
      expect(rec9.json.pending[0].state).toBe('partial');
      expect(rec9.json.pending[0].can_resume).toBe(true);
      const u9 = runSh(r9.json.undo_script);
      expect(u9.status, u9.stderr).toBe(0);
      expect(dirDigest(sk9)).toBe(v2Digest9);
      expect(countSkillMdUnder(extra9)).toBe(1);
      const op9 = readJson(r9.json.op_file);
      expect(op9.status).toBe('undone');
      expect(fs.existsSync(op9.op_temp_dir)).toBe(false);
    } finally {
      fs.chmodSync(base9, 0o755);
    }

    // 13) If someone filled the live path after the hard stop, the retry refuses and moves nothing.
    const r3c = restoreAndPutBack();
    killedAfterPark(r3c, 'kill-after-park-2.sh');
    writeSkill(sk3, 'retry', 'Written by someone else.\n');
    const foreignDigest = dirDigest(sk3);
    const u3c = runSh(r3c.json.undo_script);
    expect(u3c.status).toBe(1);
    expect(u3c.stderr).toContain('cannot be finished automatically');
    expect(dirDigest(sk3)).toBe(foreignDigest);
    const rec3c = mineJson(h3.env, 'host', 'recover');
    expect(rec3c.json.pending[0].state).toBe('unknown');
    expect(rec3c.json.pending[0].can_resume).toBe(false);
    expect(rec3c.json.pending[0].resume_command).toBeNull();

    // 14) Deleted-skill undo retried in its cleanup phase deletes only leftovers of the verified copy.
    const h7 = makeHost('optB-7');
    const sk7 = path.join(h7.wsMain, 'skills', 'gone');
    writeSkill(sk7, 'gone', 'Gone v1.\n', { 'notes.txt': 'n\n' });
    setPastTimes(sk7);
    const v7 = mineJson(h7.env, 'save').json.host.commit;
    fs.rmSync(sk7, { recursive: true, force: true });
    const r7 = mineJson(h7.env, 'restore', 'host/workspace-1/gone', v7);
    expect(r7.status).toBe(0);
    expect(runSh(r7.json.putback_script).status).toBe(0);
    const cleanupLines = '\n  run_helper mark-park-verified "$OP_FILE" "$UNDO_PARK"\n  rm -rf "$UNDO_PARK"';
    const killMidCleanup = path.join(path.dirname(r7.json.undo_script), 'kill-mid-cleanup.sh');
    fs.writeFileSync(killMidCleanup, inject(fs.readFileSync(r7.json.undo_script, 'utf8'), cleanupLines, '\n  run_helper mark-park-verified "$OP_FILE" "$UNDO_PARK"\n  rm -f "$UNDO_PARK/notes.txt"\n  kill -9 $$'), { mode: 0o700 });
    expect(runSh(killMidCleanup).signal).toBe('SIGKILL');
    const op7 = readJson(r7.json.op_file);
    expect(op7.status).toBe('undo_in_progress');
    expect(op7.phase).toBe('undo_removing_park');
    expect(op7.undo_park_manifest.length).toBe(2);
    expect(fs.existsSync(sk7)).toBe(false);
    expect(fs.existsSync(path.join(op7.undo_park, 'notes.txt'))).toBe(false);
    const addedLater = path.join(op7.undo_park, 'added-later.txt');
    fs.writeFileSync(addedLater, 'not part of the install\n');
    const rec7 = mineJson(h7.env, 'host', 'recover');
    expect(rec7.json.pending[0].state).toBe('unknown');
    expect(rec7.json.pending[0].reason).toContain('unexpected contents');
    const u7Held = runSh(r7.json.undo_script);
    expect(u7Held.status).toBe(1);
    expect(u7Held.stderr).toContain('not part of the installed copy');
    expect(fs.readFileSync(addedLater, 'utf8')).toBe('not part of the install\n');
    fs.rmSync(addedLater);
    expect(mineJson(h7.env, 'host', 'recover').json.pending[0].state).toBe('partial');
    const u7 = runSh(r7.json.undo_script);
    expect(u7.status, u7.stderr).toBe(0);
    expect(fs.existsSync(op7.undo_park)).toBe(false);
    expect(fs.existsSync(op7.op_temp_dir)).toBe(false);
    const op7Done = readJson(r7.json.op_file);
    expect(op7Done.status).toBe('undone');
    expect(op7Done.undo_park_manifest).toBeNull();
  });

  test('Option B capture hardening: a rejected depth-0 replacement never relabels a legacy literal _root child, and an unrecognized restore-journal status fails closed', () => {
    const hostRecords = (h) => JSON.parse(spawnSync('git', ['-C', h.paths.mine, 'show', 'refs/gskills/host-records:records.json'], { encoding: 'utf8' }).stdout);

    // 1) Legacy record of a literal "_root" child folder, later replaced by a privacy-held depth-0 skill.
    const extra4 = testDir('optB-4-extra');
    writeSkill(path.join(extra4, '_root'), 'literal-child', 'Literal child v1.\n');
    setPastTimes(extra4);
    const h4 = makeHost('optB-4', { extraDirs: [extra4] });
    const trigger4 = path.join(h4.wsMain, 'skills', 'trigger');
    writeSkill(trigger4, 'trigger', 'T1.\n');
    setPastTimes(trigger4);
    expect(mineJson(h4.env, 'save').status).toBe(0);
    const rec4 = hostRecords(h4);
    expect(rec4.skills['host/extra-1/_root'].is_root_skill).toBe(false);
    delete rec4.skills['host/extra-1/_root'].is_root_skill;
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' };
    const blob4 = spawnSync('git', ['-C', h4.paths.mine, 'hash-object', '-w', '--stdin'], { input: JSON.stringify(rec4, null, 2) + '\n', encoding: 'utf8' }).stdout.trim();
    const tree4 = spawnSync('git', ['-C', h4.paths.mine, 'mktree'], { input: '100644 blob ' + blob4 + '\trecords.json\n', encoding: 'utf8' }).stdout.trim();
    const oldRec4 = spawnSync('git', ['-C', h4.paths.mine, 'rev-parse', 'refs/gskills/host-records'], { encoding: 'utf8' }).stdout.trim();
    const newRec4 = spawnSync('git', ['-C', h4.paths.mine, 'commit-tree', tree4, '-p', oldRec4, '-m', 'legacy records'], { env: gitEnv, encoding: 'utf8' }).stdout.trim();
    spawnSync('git', ['-C', h4.paths.mine, 'update-ref', 'refs/gskills/host-records', newRec4]);
    fs.rmSync(path.join(extra4, '_root'), { recursive: true, force: true });
    const heldAddress = ['founder', 'priv-corp.org'].join('@');
    writeSkill(extra4, 'root-now', 'Personal note for ' + heldAddress + '.\n');
    setPastTimes(extra4);
    writeSkill(trigger4, 'trigger', 'T2.\n');
    setPastTimes(trigger4);
    const s4 = mineJson(h4.env, 'save');
    expect(s4.status, s4.out).toBe(0);
    expect(s4.json.host.held_privacy.length).toBe(1);
    const c4 = s4.json.host.commit;
    const msg4 = spawnSync('git', ['-C', h4.paths.mine, 'show', '-s', '--format=%B', c4], { encoding: 'utf8' }).stdout;
    expect(msg4).toContain('Host-Root-Skills-Unknown: host/extra-1/_root');
    expect(msg4).not.toContain('Host-Root-Skills: host/extra-1/_root');
    expect(typeof hostRecords(h4).skills['host/extra-1/_root'].is_root_skill).toBe('undefined');
    const r4 = mineJson(h4.env, 'restore', 'host/extra-1/_root', c4);
    expect(r4.status).toBe(2);
    expect(r4.error.code).toBe('GSKILLS_USAGE');
    expect(fs.readFileSync(path.join(extra4, 'SKILL.md'), 'utf8')).toContain(heldAddress);

    // 2) A journal record whose status is not one this version writes is unknown, never "finished".
    const h5 = makeHost('optB-5');
    const skA = path.join(h5.wsMain, 'skills', 'alpha');
    const skB = path.join(h5.wsMain, 'skills', 'beta');
    writeSkill(skA, 'alpha', 'Alpha v1.\n');
    writeSkill(skB, 'beta', 'Beta v1.\n');
    setPastTimes(skA);
    setPastTimes(skB);
    const alphaV1 = mineJson(h5.env, 'save').json.host.commit;
    const opsDir5 = hostRestoreOpsDir(h5.paths);
    fs.mkdirSync(opsDir5, { recursive: true, mode: 0o700 });
    const strangeOp = path.join(opsDir5, 'feedface0001.json');
    fs.writeFileSync(strangeOp, JSON.stringify({ op_id: 'feedface0001', status: 'finishing', host_key: 'host/workspace-1/beta' }) + '\n', { mode: 0o600 });
    const rec5 = mineJson(h5.env, 'host', 'recover');
    expect(rec5.status).toBe(0);
    expect(rec5.json.pending.length).toBe(1);
    expect(rec5.json.pending[0].state).toBe('unknown');
    const blocked5 = mineJson(h5.env, 'restore', 'host/workspace-1/alpha', alphaV1);
    expect(blocked5.status).toBe(1);
    expect(blocked5.error.code).toBe('GSKILLS_MINE_HOST_PUTBACK_FAILED');
    fs.rmSync(skB, { recursive: true, force: true });
    for (let i = 0; i < 3; i++) expect(mineJson(h5.env, 'save').status).toBe(0);
    expect(hostRecords(h5).skills['host/workspace-1/beta'].deleted_at).toBeNull();
    // Every status this version does write still counts as settled.
    for (const settled of ['pending', 'completed', 'undone', 'rolled_back']) {
      fs.writeFileSync(strangeOp, JSON.stringify({ op_id: 'feedface0001', status: settled, host_key: 'host/workspace-1/beta' }) + '\n', { mode: 0o600 });
      expect(mineJson(h5.env, 'host', 'recover').json.pending.length, settled).toBe(0);
    }
    for (let i = 0; i < 2; i++) expect(mineJson(h5.env, 'save').status).toBe(0);
    expect(hostRecords(h5).skills['host/workspace-1/beta'].deleted_at).toBeTruthy();
  });

  test('Stage 2 PR 12b-1.1 restore & keep-local hardening: #8 root-bound keep-local, #9/#10/N7 redacted key round-trip & zero path leaks, N3/N6/N11/N13/N15/N17, Info 5b, and Info 7 collisions', () => {
    const hostRecords = (h) => JSON.parse(spawnSync('git', ['-C', h.paths.mine, 'show', 'refs/gskills/host-records:records.json'], { encoding: 'utf8' }).stdout);

    // 1) #8: keep-local on literal _root child binds is_root_skill=false and dir_real; never silently expands when enclosing extra root later gains top-level SKILL.md
    const extra8 = testDir('f12b11-8-extra');
    const litChild8 = path.join(extra8, '_root');
    const privAddr8 = ['alerts', 'priv-domain.org'].join('@');
    writeSkill(litChild8, 'lit-child-8', 'Child secret ' + privAddr8 + '.\n');
    setPastTimes(extra8);
    const h8 = makeHost('f12b11-8', { extraDirs: [extra8] });
    expect(mineJson(h8.env, 'keep-local', 'host/extra-1/_root').status).toBe(0);
    const keepDoc8 = readJson(hostKeepLocalFile(h8.paths));
    expect(keepDoc8.skills['host/extra-1/_root'].is_root_skill).toBe(false);
    expect(keepDoc8.skills['host/extra-1/_root'].dir_real).toBe(fs.realpathSync(litChild8));
    // Now delete literal _root child and place a flagged top-level SKILL.md directly in extra8
    fs.rmSync(litChild8, { recursive: true, force: true });
    const siblingSecret = ['billing', 'other-domain.org'].join('@');
    writeSkill(extra8, 'enclosing-root-8', 'Sibling secret ' + siblingSecret + '.\n');
    setPastTimes(extra8);
    const s8 = mineJson(h8.env, 'save');
    expect(s8.status, s8.out).toBe(0);
    expect(s8.json.host.held_privacy.length).toBe(1);
    expect(git(h8.paths.mine, 'show', HOST_REF + ':host/extra-1/_root/SKILL.md')).not.toContain(siblingSecret);

    // 2) #9 + #10 + N7: keep-local skill under privacy-flagged path segment resolves redacted keys across log, diff, restore, skip, unskip, unkeep without leaking the raw segment anywhere
    const h9 = makeHost('f12b11-9');
    const flaggedSeg = ['ops-team', 'secret-corp.org'].join('@');
    const flaggedDir = path.join(h9.wsMain, 'skills', flaggedSeg, 'priv-tool');
    writeSkill(flaggedDir, 'priv-tool', 'Clean body v1.\n');
    setPastTimes(flaggedDir);
    const kl9 = mineJson(h9.env, 'keep-local', 'priv-tool');
    expect(kl9.status, kl9.out).toBe(0);
    const redactedKey = kl9.json.resolved_path;
    expect(redactedKey).toMatch(/^host\/workspace-1\/<redacted-[0-9a-f]{8}>\/(?:<redacted-[0-9a-f]{8}>|priv-tool)$/);
    expect(kl9.out).not.toContain(flaggedSeg);
    const klHuman = mineRun(h9.env, 'keep-local', redactedKey);
    expect(klHuman.status, klHuman.stdout + klHuman.stderr).toBe(0);
    expect(klHuman.stdout).toContain("gskills mine unkeep '" + redactedKey + "'");
    expect(klHuman.stdout).not.toContain(flaggedSeg);

    // Save v2 so log and diff have multiple versions
    writeSkill(flaggedDir, 'priv-tool', 'Clean body v2.\n');
    setPastTimes(flaggedDir);
    expect(mineJson(h9.env, 'save').status).toBe(0);
    const logAll9 = mineJson(h9.env, 'log', '--source', 'host');
    expect(logAll9.status).toBe(0);
    expect(logAll9.out).not.toContain(flaggedSeg);
    const logOne9 = mineJson(h9.env, 'log', redactedKey);
    expect(logOne9.status, logOne9.out).toBe(0);
    expect(logOne9.json.versions.length).toBeGreaterThanOrEqual(2);
    expect(logOne9.out).not.toContain(flaggedSeg);
    expect(logOne9.json.versions[0].skill).toBe(redactedKey);
    const v1Hash9 = logOne9.json.versions[logOne9.json.versions.length - 1].commit;

    // diff by redacted key resolves and refuses flagged path without leaking raw segment
    const diffRed = mineJson(h9.env, 'diff', redactedKey);
    expect(diffRed.status).not.toBe(0);
    expect(diffRed.out).not.toContain(flaggedSeg);

    // restore by redacted key writes opaque archive/script/backup filenames and redacts live_path
    const res9 = mineJson(h9.env, 'restore', redactedKey, v1Hash9);
    expect(res9.status, res9.out).toBe(0);
    expect(res9.out).not.toContain(flaggedSeg);
    expect(res9.json.archive_dir).not.toContain(flaggedSeg);
    expect(res9.json.putback_script).not.toContain(flaggedSeg);
    expect(res9.json.undo_script).not.toContain(flaggedSeg);
    expect(res9.json.backup_dir).not.toContain(flaggedSeg);
    expect(res9.json.live_path).not.toContain(flaggedSeg);

    // Pending op in status/doctor omits paths (N7); recover includes redacted paths only
    const op9 = readJson(res9.json.op_file);
    fs.writeFileSync(res9.json.op_file, JSON.stringify({ ...op9, status: 'in_progress', phase: 'staging' }, null, 2) + '\n', { mode: 0o600 });
    const st9 = mineJson(h9.env, 'status');
    expect(st9.json.host.pending_restores.length).toBe(1);
    expect(st9.json.host.pending_restores[0].paths).toBeUndefined();
    expect(st9.out).not.toContain(flaggedSeg);
    const doc9 = run(bun(), [CLI, 'doctor', '--json'], h9.env);
    const doc9Json = JSON.parse(doc9.stdout);
    expect(doc9Json.doctor.mine.host.pending_restores[0].paths).toBeUndefined();
    expect(doc9.stdout).not.toContain(flaggedSeg);
    const rec9 = mineJson(h9.env, 'host', 'recover');
    expect(rec9.json.pending[0].paths).toBeDefined();
    expect(rec9.out).not.toContain(flaggedSeg);
    // Reset op to pending so skip/unskip/unkeep can proceed cleanly
    fs.writeFileSync(res9.json.op_file, JSON.stringify({ ...op9, status: 'pending', phase: 'ready_to_run' }, null, 2) + '\n', { mode: 0o600 });

    // skip, unskip, and unkeep all resolve the redacted key cleanly
    const skp9 = mineJson(h9.env, 'host', 'skip', redactedKey);
    expect(skp9.status, skp9.out).toBe(0);
    expect(skp9.json.added).toBe(true);
    expect(skp9.out).not.toContain(flaggedSeg);
    const unskp9 = mineJson(h9.env, 'host', 'unskip', redactedKey);
    expect(unskp9.status, unskp9.out).toBe(0);
    expect(unskp9.json.removed).toBe(true);
    expect(unskp9.out).not.toContain(flaggedSeg);
    const unkp9 = mineJson(h9.env, 'unkeep', redactedKey);
    expect(unkp9.status, unkp9.out).toBe(0);
    expect(unkp9.json.removed).toBe(true);
    expect(unkp9.out).not.toContain(flaggedSeg);
    expect(Object.keys(readJson(hostKeepLocalFile(h9.paths)).skills).length).toBe(0);

    // 3) N15: preserve restrictive 0600 modes on live restore, default deleted-skill files to owner-only 0600/0700, and trip LIVE_CHANGED on permission-only edit
    const h15 = makeHost('f12b11-15');
    const sk15 = path.join(h15.wsMain, 'skills', 'perm-sk');
    writeSkill(sk15, 'perm-sk', 'Perm v1.\n', { 'secret.txt': 'v1\n', 'run.sh': '#!/bin/sh\necho v1\n' });
    fs.chmodSync(path.join(sk15, 'secret.txt'), 0o600);
    fs.chmodSync(path.join(sk15, 'run.sh'), 0o700);
    setPastTimes(sk15);
    const v15 = mineJson(h15.env, 'save').json.host.commit;
    writeSkill(sk15, 'perm-sk', 'Perm v2.\n', { 'secret.txt': 'v2\n', 'run.sh': '#!/bin/sh\necho v2\n' });
    fs.chmodSync(path.join(sk15, 'secret.txt'), 0o600);
    fs.chmodSync(path.join(sk15, 'run.sh'), 0o700);
    setPastTimes(sk15);
    expect(mineJson(h15.env, 'save').status).toBe(0);
    const r15 = mineJson(h15.env, 'restore', 'host/workspace-1/perm-sk', v15);
    expect(r15.status, r15.out).toBe(0);
    expect(fs.statSync(path.join(r15.json.archive_dir, 'secret.txt')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(r15.json.archive_dir, 'run.sh')).mode & 0o777).toBe(0o700);
    // Permission-only edit after restore must trip GSKILLS_MINE_HOST_LIVE_CHANGED
    fs.chmodSync(path.join(sk15, 'secret.txt'), 0o644);
    const pbChmod = runSh(r15.json.putback_script);
    expect(pbChmod.status).toBe(1);
    expect(pbChmod.stderr).toContain('GSKILLS_MINE_HOST_LIVE_CHANGED');
    // Restore original 0600, run put-back, verify installed modes remain 0600 / 0700
    fs.chmodSync(path.join(sk15, 'secret.txt'), 0o600);
    const pb15 = runSh(r15.json.putback_script);
    expect(pb15.status, pb15.stderr).toBe(0);
    expect(fs.statSync(path.join(sk15, 'secret.txt')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(sk15, 'run.sh')).mode & 0o777).toBe(0o700);
    // Deleted skill restore defaults to owner-only 0600 / 0700 (never world-readable 0644 / 0755)
    fs.rmSync(sk15, { recursive: true, force: true });
    const r15Abs = mineJson(h15.env, 'restore', 'host/workspace-1/perm-sk', v15);
    expect(r15Abs.status, r15Abs.out).toBe(0);
    expect(fs.statSync(path.join(r15Abs.json.archive_dir, 'SKILL.md')).mode & 0o077).toBe(0);
    expect(fs.statSync(path.join(r15Abs.json.archive_dir, 'run.sh')).mode & 0o777).toBe(0o700);
    expect(runSh(r15Abs.json.putback_script).status).toBe(0);
    expect(fs.statSync(path.join(sk15, 'secret.txt')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(sk15, 'run.sh')).mode & 0o777).toBe(0o700);

    // 4) N11: ancestor SKILL.md blocks both restore and putback.sh checkRoot
    const h11 = makeHost('f12b11-11');
    const child11 = path.join(h11.wsMain, 'skills', 'group', 'sub');
    writeSkill(child11, 'sub-11', 'Child v1.\n');
    setPastTimes(child11);
    const v11 = mineJson(h11.env, 'save').json.host.commit;
    writeSkill(child11, 'sub-11', 'Child v2.\n');
    setPastTimes(child11);
    expect(mineJson(h11.env, 'save').status).toBe(0);
    // Prepare restore BEFORE ancestor SKILL.md appears, then plant ancestor SKILL.md -> putback.sh checkRoot refuses!
    const r11 = mineJson(h11.env, 'restore', 'host/workspace-1/group/sub', v11);
    expect(r11.status, r11.out).toBe(0);
    writeSkill(path.join(h11.wsMain, 'skills', 'group'), 'group-parent', 'Parent absorbed child.\n');
    const pb11 = runSh(r11.json.putback_script);
    expect(pb11.status).toBe(1);
    expect(pb11.stderr).toContain('ancestor folder holds SKILL.md');
    // And a fresh restore while ancestor SKILL.md exists is refused immediately
    const r11Blocked = mineJson(h11.env, 'restore', 'host/workspace-1/group/sub', v11);
    expect(r11Blocked.status).toBe(2);
    expect(r11Blocked.error.code).toBe('GSKILLS_USAGE');
    expect(r11Blocked.error.message).toContain('ancestor folder');

    // 5) N3: keep-local refuses skills inside excluded node_modules or plugin marker dirs or beyond max depth
    const h3 = makeHost('f12b11-3');
    const nmSkill = path.join(h3.wsMain, 'skills', 'node_modules', 'sneaky');
    writeSkill(nmSkill, 'sneaky', 'Inside node_modules.\n');
    const klNm = mineJson(h3.env, 'keep-local', 'host/workspace-1/node_modules/sneaky');
    expect(klNm.status).toBe(2);
    expect(klNm.error.code).toBe('GSKILLS_USAGE');

    // 6) N6: unreadable subdir inside live skill fails restore with GSKILLS_MINE_HOST_UNREADABLE and leaks zero raw path
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const h6 = makeHost('f12b11-6');
      const sk6 = path.join(h6.wsMain, 'skills', 'locked-sk');
      const lockedSub = path.join(sk6, 'secret-sub');
      writeSkill(sk6, 'locked-sk', 'Locked v1.\n', { 'secret-sub/a.txt': 'a\n' });
      setPastTimes(sk6);
      const v6 = mineJson(h6.env, 'save').json.host.commit;
      fs.chmodSync(lockedSub, 0o000);
      try {
        const r6 = mineJson(h6.env, 'restore', 'host/workspace-1/locked-sk', v6);
        expect(r6.status).toBe(1);
        expect(r6.error.code).toBe('GSKILLS_MINE_HOST_UNREADABLE');
        expect(r6.error.message).not.toContain(lockedSub);
      } finally {
        fs.chmodSync(lockedSub, 0o755);
      }
    }

    // 7) N13: relative skills.load.extraDirs root re-verifies against OpenClaw on restore & keep-local
    const relBase13 = testDir('f12b11-13-rel');
    const relFolderA = path.join(relBase13, 'cwd-a', 'rel-pack');
    const relFolderB = path.join(relBase13, 'cwd-b', 'rel-pack');
    writeSkill(path.join(relFolderA, 'rel-sk'), 'rel-sk', 'From cwd A v1.\n');
    writeSkill(path.join(relFolderB, 'rel-sk'), 'rel-sk', 'From cwd B.\n');
    setPastTimes(relFolderA);
    setPastTimes(relFolderB);
    const h13 = makeHost('f12b11-13');
    const cfg13 = readJson(h13.configPath);
    cfg13.skills = { load: { extraDirs: [h13.paths.skills, './rel-pack'] } };
    fs.writeFileSync(h13.configPath, JSON.stringify(cfg13, null, 2));
    fs.writeFileSync(path.join(h13.root, 'extra-dirs.json'), JSON.stringify([h13.paths.skills, './rel-pack']));
    const metaFile13 = path.join(h13.root, 'oc-meta.json');
    const setMeta13 = (patch) => fs.writeFileSync(metaFile13, JSON.stringify({ ...readJson(metaFile13), ...patch }, null, 2));
    setMeta13({ gatewaySkills: [
      { name: 'rel-sk', source: 'openclaw-extra', filePath: path.join(relFolderA, 'rel-sk', 'SKILL.md') },
      { name: 'fixture-plain-helper', source: 'openclaw-extra', filePath: path.join(h13.paths.skills, 'fixture-plain-helper', 'SKILL.md') },
    ] });
    expect(mineJson(h13.env, 'host', 'refresh').status).toBe(0);
    const relLabel13 = readJson(hostRootsFile(h13.paths)).roots.find((r) => r.from_relative_extra)?.label;
    expect(relLabel13).toBeTruthy();
    const v13 = mineJson(h13.env, 'save').json.host.commit;
    // Gateway moves to cwd-b -> restore and keep-local MUST refuse stale relative extraDir!
    setMeta13({ gatewaySkills: [
      { name: 'rel-sk', source: 'openclaw-extra', filePath: path.join(relFolderB, 'rel-sk', 'SKILL.md') },
      { name: 'fixture-plain-helper', source: 'openclaw-extra', filePath: path.join(h13.paths.skills, 'fixture-plain-helper', 'SKILL.md') },
    ] });
    const r13Moved = mineJson(h13.env, 'restore', 'host/' + relLabel13 + '/rel-sk', v13);
    expect(r13Moved.status).toBe(1);
    expect(r13Moved.error.code).toBe('GSKILLS_MINE_HOST_ROOTS_STALE');
    const kl13Moved = mineJson(h13.env, 'keep-local', 'host/' + relLabel13 + '/rel-sk');
    expect(kl13Moved.status).toBe(1);
    expect(kl13Moved.error.code).toBe('GSKILLS_MINE_HOST_ROOTS_STALE');
    // Gateway back at cwd-a -> restore succeeds!
    setMeta13({ gatewaySkills: [
      { name: 'rel-sk', source: 'openclaw-extra', filePath: path.join(relFolderA, 'rel-sk', 'SKILL.md') },
      { name: 'fixture-plain-helper', source: 'openclaw-extra', filePath: path.join(h13.paths.skills, 'fixture-plain-helper', 'SKILL.md') },
    ] });
    expect(mineJson(h13.env, 'restore', 'host/' + relLabel13 + '/rel-sk', v13).status).toBe(0);

    // 8) N17 + Info 5b: nested package.json needs nested or ancestor node_modules, and restore stdout prints only carried_dependency_dirs
    const h17 = makeHost('f12b11-17');
    const sk17 = path.join(h17.wsMain, 'skills', 'nested-deps');
    writeSkill(sk17, 'nested-deps', 'Nested deps v1.\n', {
      'sub/package.json': JSON.stringify({ name: 'sub-pkg', dependencies: { chalk: '^5.0.0' } }) + '\n',
    });
    setPastTimes(sk17);
    const v17 = mineJson(h17.env, 'save').json.host.commit;
    // In v2, live has an uncarried dep dir under a folder not present in v1 (old-only/node_modules) and NO sub/node_modules
    fs.mkdirSync(path.join(sk17, 'only-in-v2', 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(sk17, 'only-in-v2', 'node_modules', 'x', 'index.js'), '1\n');
    const r17Miss = mineJson(h17.env, 'restore', 'host/workspace-1/nested-deps', v17);
    expect(r17Miss.status, r17Miss.out).toBe(0);
    expect(r17Miss.json.post_putback_status).toBe('archive-only');
    expect(r17Miss.json.missing_dependency_dirs.some((m) => m.dir === 'sub/node_modules')).toBe(true);
    expect(r17Miss.json.carried_dependency_dirs).toEqual([]);
    const r17Human = mineRun(h17.env, 'restore', 'host/workspace-1/nested-deps', v17);
    expect(r17Human.stdout).not.toContain('only-in-v2/node_modules');
    // Adding root node_modules satisfies nested sub/package.json too
    fs.mkdirSync(path.join(sk17, 'node_modules', 'chalk'), { recursive: true });
    fs.writeFileSync(path.join(sk17, 'node_modules', 'chalk', 'index.js'), 'module.exports = {};\n');
    const r17Sat = mineJson(h17.env, 'restore', 'host/workspace-1/nested-deps', v17);
    expect(r17Sat.status, r17Sat.out).toBe(0);
    expect(r17Sat.json.post_putback_status).toBe('ready');
    expect(r17Sat.json.missing_dependency_dirs).toEqual([]);

    // 9) Info 7: bare-name collision between Stage 0 installed skill and OpenClaw host skill fails with GSKILLS_MINE_TRACK_COLLISION on keep-local, restore, and undo
    const h7 = makeHost('f12b11-info7');
    const colDir = path.join(h7.wsMain, 'skills', 'fixture-recall-first');
    writeSkill(colDir, 'fixture-recall-first', 'Host skill colliding with installed skill name.\n');
    setPastTimes(colDir);
    const v7 = mineJson(h7.env, 'save').json.host.commit;
    for (const args of [['keep-local', 'fixture-recall-first'], ['restore', 'fixture-recall-first', v7], ['undo', 'fixture-recall-first']]) {
      const rCol = mineJson(h7.env, ...args);
      expect(rCol.status, args.join(' ')).toBe(2);
      expect(rCol.error?.code, args.join(' ')).toBe('GSKILLS_MINE_TRACK_COLLISION');
    }
  });

  test('Stage 2 PR 12b-1.1 script & recovery hardening: N2 active-op block, N4 file-vs-dep collision, N5 undo park_conflict, N8 early undo_in_progress, N10 symlink SKILL.md undo, N12 op binding, N14 park rm failure, Info 1/3/4/6', () => {
    const inject = (src, needle, replacement) => {
      expect(src).toContain(needle);
      return src.replace(needle, () => replacement);
    };

    // 1) N4: snapshot has regular file named ".cache" while live has ".cache/" directory -> carriedDepDirs excludes ".cache" and put-back succeeds cleanly
    const h4 = makeHost('f12b11-n4');
    const sk4 = path.join(h4.wsMain, 'skills', 'cache-file-sk');
    writeSkill(sk4, 'cache-file-sk', 'Cache file v1.\n', { '.cache': 'regular file content\n' });
    setPastTimes(sk4);
    const v4 = mineJson(h4.env, 'save').json.host.commit;
    fs.rmSync(path.join(sk4, '.cache'));
    fs.mkdirSync(path.join(sk4, '.cache', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(sk4, '.cache', 'sub', 'tmp.bin'), 'live dep dir\n');
    setPastTimes(sk4);
    const r4 = mineJson(h4.env, 'restore', 'host/workspace-1/cache-file-sk', v4);
    expect(r4.status, r4.out).toBe(0);
    expect(r4.json.carried_dependency_dirs).toEqual([]);
    const pb4 = runSh(r4.json.putback_script);
    expect(pb4.status, pb4.stderr).toBe(0);
    expect(fs.lstatSync(path.join(sk4, '.cache')).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(sk4, '.cache'), 'utf8')).toBe('regular file content\n');

    // 2) N10: restoring over an unsaved live skill whose SKILL.md is a broken symlink under stage_inside_root=true -> putback and undo both exit 0
    const base10 = testDir('f12b11-n10-parent');
    const extra10 = path.join(base10, 'extra');
    const sk10 = path.join(extra10, 'sym-sk');
    writeSkill(sk10, 'sym-sk', 'Clean v1.\n');
    setPastTimes(sk10);
    const h10 = makeHost('f12b11-n10', { extraDirs: [extra10] });
    const v10 = mineJson(h10.env, 'save').json.host.commit;
    fs.rmSync(path.join(sk10, 'SKILL.md'));
    fs.symlinkSync('./missing-target.md', path.join(sk10, 'SKILL.md'));
    fs.chmodSync(base10, 0o555);
    try {
      const r10 = mineJson(h10.env, 'restore', 'host/extra-1/sym-sk', v10);
      expect(r10.status, r10.out).toBe(0);
      expect(readJson(r10.json.op_file).stage_inside_root).toBe(true);
      const pb10 = runSh(r10.json.putback_script);
      expect(pb10.status, pb10.stderr).toBe(0);
      expect(fs.lstatSync(path.join(sk10, 'SKILL.md')).isFile()).toBe(true);
      const u10 = runSh(r10.json.undo_script);
      expect(u10.status, u10.stderr).toBe(0);
      expect(fs.lstatSync(path.join(sk10, 'SKILL.md')).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(path.join(sk10, 'SKILL.md'))).toBe('./missing-target.md');
    } finally {
      fs.chmodSync(base10, 0o755);
    }

    // 3) N12: tampering op.json immutable fields causes putback.sh and undo.sh to refuse before moving anything
    const h12 = makeHost('f12b11-n12');
    const sk12 = path.join(h12.wsMain, 'skills', 'bind-sk');
    writeSkill(sk12, 'bind-sk', 'Bind v1.\n');
    setPastTimes(sk12);
    const v12 = mineJson(h12.env, 'save').json.host.commit;
    writeSkill(sk12, 'bind-sk', 'Bind v2.\n');
    setPastTimes(sk12);
    expect(mineJson(h12.env, 'save').status).toBe(0);
    const r12 = mineJson(h12.env, 'restore', 'host/workspace-1/bind-sk', v12);
    const origOp12 = readJson(r12.json.op_file);
    fs.writeFileSync(r12.json.op_file, JSON.stringify({ ...origOp12, live_path: path.join(h12.wsMain, 'skills', 'other') }, null, 2) + '\n', { mode: 0o600 });
    const pb12Bad = runSh(r12.json.putback_script);
    expect(pb12Bad.status).toBe(1);
    expect(pb12Bad.stderr).toContain('operation record does not match');
    fs.writeFileSync(r12.json.op_file, JSON.stringify(origOp12, null, 2) + '\n', { mode: 0o600 });
    expect(runSh(r12.json.putback_script).status).toBe(0);
    const doneOp12 = readJson(r12.json.op_file);
    fs.writeFileSync(r12.json.op_file, JSON.stringify({ ...doneOp12, installed_digest: '0'.repeat(64) }, null, 2) + '\n', { mode: 0o600 });
    const u12Bad = runSh(r12.json.undo_script);
    expect(u12Bad.status).toBe(1);
    expect(u12Bad.stderr).toContain('missing or mismatched');
    fs.writeFileSync(r12.json.op_file, JSON.stringify(doneOp12, null, 2) + '\n', { mode: 0o600 });
    expect(runSh(r12.json.undo_script).status).toBe(0);

    // 4) N14: unremovable old_park_dir fails put-back instead of reporting completed
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const h14 = makeHost('f12b11-n14');
      const sk14 = path.join(h14.wsMain, 'skills', 'park-rm-sk');
      writeSkill(sk14, 'park-rm-sk', 'Park v1.\n');
      setPastTimes(sk14);
      const v14 = mineJson(h14.env, 'save').json.host.commit;
      writeSkill(sk14, 'park-rm-sk', 'Park v2.\n', { 'sub/keep.txt': 'x\n' });
      setPastTimes(sk14);
      expect(mineJson(h14.env, 'save').status).toBe(0);
      const r14 = mineJson(h14.env, 'restore', 'host/workspace-1/park-rm-sk', v14);
      const probe14 = path.join(path.dirname(r14.json.putback_script), 'lock-park.sh');
      fs.writeFileSync(probe14, inject(
        fs.readFileSync(r14.json.putback_script, 'utf8'),
        'if ! verify_and_remove_old_park; then',
        'chmod 555 "$OLD_PARK_DIR/sub"\nif ! verify_and_remove_old_park; then',
      ), { mode: 0o700 });
      try {
        const res14 = runSh(probe14);
        expect(res14.status).toBe(1);
        expect(readJson(r14.json.op_file).status).toBe('in_progress');
        expect(readJson(r14.json.op_file).phase).toBe('park_conflict');
      } finally {
        const park14 = readJson(r14.json.op_file).old_park_dir;
        try { fs.chmodSync(path.join(park14, 'sub'), 0o755); } catch {}
      }
    }

    // 5) N2 + N8: early undo_in_progress before staging skips active root in save/preview and blocks overlapping child restore/keep-local
    const h8 = makeHost('f12b11-n8');
    const sk8a = path.join(h8.wsMain, 'skills', 'parent-op');
    const sk8b = path.join(h8.wsMain, 'skills', 'sibling-op');
    writeSkill(sk8a, 'parent-op', 'P v1.\n');
    writeSkill(sk8b, 'sibling-op', 'S v1.\n');
    setPastTimes(sk8a);
    setPastTimes(sk8b);
    const v8 = mineJson(h8.env, 'save').json.host.commit;
    writeSkill(sk8a, 'parent-op', 'P v2.\n');
    setPastTimes(sk8a);
    expect(mineJson(h8.env, 'save').status).toBe(0);
    const r8 = mineJson(h8.env, 'restore', 'host/workspace-1/parent-op', v8);
    expect(runSh(r8.json.putback_script).status).toBe(0);
    const killEarlyUndo = path.join(path.dirname(r8.json.undo_script), 'kill-early-undo.sh');
    fs.writeFileSync(killEarlyUndo, inject(
      fs.readFileSync(r8.json.undo_script, 'utf8'),
      'UNDO_STEP="keep_displaced"',
      'kill -9 $$\nUNDO_STEP="keep_displaced"',
    ), { mode: 0o700 });
    expect(runSh(killEarlyUndo).signal).toBe('SIGKILL');
    expect(readJson(r8.json.op_file).status).toBe('undo_in_progress');
    // Save & preview skip active root (sibling-op isn't deleted even if temporarily absent)
    const pv8 = mineJson(h8.env, 'host', 'preview');
    expect(pv8.status).toBe(0);
    expect(pv8.json.keep.some((k) => k.key === 'host/workspace-1/parent-op')).toBe(false);
    // keep-local on the active op skill is blocked while undo_in_progress
    const kl8Blocked = mineJson(h8.env, 'keep-local', 'host/workspace-1/parent-op');
    expect(kl8Blocked.status).toBe(1);
    expect(kl8Blocked.error.code).toBe('GSKILLS_MINE_HOST_PUTBACK_FAILED');
    // Finish the interrupted undo cleanly
    expect(runSh(r8.json.undo_script).status).toBe(0);

    // 6) N5 + Info 4: interrupted undo with live already restored + tampered park fails closed as park_conflict; interrupted put-back with tampered backup_dir disables can_resume
    const h5 = makeHost('f12b11-n5-i4');
    const sk5 = path.join(h5.wsMain, 'skills', 'conflict-sk');
    writeSkill(sk5, 'conflict-sk', 'C v1.\n');
    setPastTimes(sk5);
    const v5 = mineJson(h5.env, 'save').json.host.commit;
    writeSkill(sk5, 'conflict-sk', 'C v2.\n');
    setPastTimes(sk5);
    expect(mineJson(h5.env, 'save').status).toBe(0);
    const r5 = mineJson(h5.env, 'restore', 'host/workspace-1/conflict-sk', v5);
    const op5 = readJson(r5.json.op_file);
    // Info 4: tampered backup_dir disables can_resume
    fs.mkdirSync(op5.backup_dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(op5.backup_dir, 'tampered.txt'), 'not original\n');
    fs.writeFileSync(r5.json.op_file, JSON.stringify({ ...op5, status: 'in_progress', phase: 'backing_up' }, null, 2) + '\n', { mode: 0o600 });
    const recI4 = mineJson(h5.env, 'host', 'recover');
    expect(recI4.json.pending[0].can_resume).toBe(false);
    expect(recI4.json.pending[0].reason).toContain('backup');
    fs.rmSync(op5.backup_dir, { recursive: true, force: true });
    fs.writeFileSync(r5.json.op_file, JSON.stringify(op5, null, 2) + '\n', { mode: 0o600 });
    expect(runSh(r5.json.putback_script).status).toBe(0);
    // N5: live already matches original (v2), displaced matches installed (v1), but undo_park has foreign extra file -> park_conflict refuses without moving anything
    const doneOp5 = readJson(r5.json.op_file);
    const undoPark5 = path.join(doneOp5.op_temp_dir, '.gskills-undo-old-' + doneOp5.op_id);
    const undoStage5 = path.join(doneOp5.op_temp_dir, '.gskills-undo-stage-' + doneOp5.op_id);
    const disp5 = path.join(path.dirname(doneOp5.archive_dir), 'displaced-n5');
    fs.mkdirSync(doneOp5.op_temp_dir, { recursive: true, mode: 0o700 });
    fs.cpSync(sk5, disp5, { recursive: true });
    fs.rmSync(sk5, { recursive: true, force: true });
    fs.cpSync(doneOp5.backup_dir, sk5, { recursive: true });
    fs.mkdirSync(undoPark5, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(undoPark5, 'foreign.txt'), 'unexpected\n');
    fs.writeFileSync(r5.json.op_file, JSON.stringify({ ...doneOp5, status: 'undo_in_progress', phase: 'undo_swapping', undo_park: undoPark5, undo_stage: undoStage5, displaced_dir: disp5 }, null, 2) + '\n', { mode: 0o600 });
    const u5Held = runSh(r5.json.undo_script);
    expect(u5Held.status).toBe(1);
    expect(u5Held.stderr).toContain('unexpected contents');
    expect(fs.existsSync(path.join(undoPark5, 'foreign.txt'))).toBe(true);
    fs.rmSync(undoPark5, { recursive: true, force: true });
    expect(runSh(r5.json.undo_script).status).toBe(0);

    // 7) Info 1 + Info 3: was_absent skill with multi-level created_parents cleans empty parents on --put-back even when live is absent, and --resume finishes cleanly
    const hAbs = makeHost('f12b11-info13');
    const deepDir = path.join(hAbs.wsMain, 'skills', 'deep-a', 'deep-b', 'gone-sk');
    writeSkill(deepDir, 'gone-sk', 'Deep gone v1.\n');
    setPastTimes(deepDir);
    const vAbs = mineJson(hAbs.env, 'save').json.host.commit;
    fs.rmSync(path.join(hAbs.wsMain, 'skills', 'deep-a'), { recursive: true, force: true });
    const rAbs1 = mineJson(hAbs.env, 'restore', 'host/workspace-1/deep-a/deep-b/gone-sk', vAbs);
    const opAbs1 = readJson(rAbs1.json.op_file);
    fs.mkdirSync(path.join(hAbs.wsMain, 'skills', 'deep-a', 'deep-b'), { recursive: true });
    fs.writeFileSync(rAbs1.json.op_file, JSON.stringify({
      ...opAbs1,
      status: 'in_progress',
      phase: 'swapping',
      created_parents: [path.join(hAbs.wsMain, 'skills', 'deep-a'), path.join(hAbs.wsMain, 'skills', 'deep-a', 'deep-b')],
    }, null, 2) + '\n', { mode: 0o600 });
    expect(runSh(rAbs1.json.putback_script, ['--put-back']).status).toBe(0);
    expect(fs.existsSync(path.join(hAbs.wsMain, 'skills', 'deep-a'))).toBe(false);
    // And --resume on a fresh interrupted was_absent op installs and verifies cleanly
    const rAbs2 = mineJson(hAbs.env, 'restore', 'host/workspace-1/deep-a/deep-b/gone-sk', vAbs);
    const opAbs2 = readJson(rAbs2.json.op_file);
    fs.writeFileSync(rAbs2.json.op_file, JSON.stringify({ ...opAbs2, status: 'in_progress', phase: 'staging' }, null, 2) + '\n', { mode: 0o600 });
    const resAbs2 = runSh(rAbs2.json.putback_script, ['--resume']);
    expect(resAbs2.status, resAbs2.stderr).toBe(0);
    expect(fs.existsSync(path.join(deepDir, 'SKILL.md'))).toBe(true);

    // 8) Info 6: depth-0 mid-swap interrupted state (mix of known backup + archive entries) offers both --resume and --put-back, and --resume recovers cleanly
    const extra6 = testDir('f12b11-info6-d0');
    writeSkill(extra6, 'd0-mid', 'Depth-0 v1.\n', { 'old-file.txt': 'old\n' });
    setPastTimes(extra6);
    const hD0 = makeHost('f12b11-info6', { extraDirs: [extra6] });
    const vD0 = mineJson(hD0.env, 'save').json.host.commit;
    writeSkill(extra6, 'd0-mid', 'Depth-0 v2.\n', { 'new-only.txt': 'v2\n' });
    setPastTimes(extra6);
    expect(mineJson(hD0.env, 'save').status).toBe(0);
    const rD0 = mineJson(hD0.env, 'restore', 'host/extra-1/_root', vD0);
    const opD0 = readJson(rD0.json.op_file);
    // Simulate mid-swap crash: backup_dir holds intact v2, live holds a partial mix (old-file.txt from archive + new-only.txt from backup, no SKILL.md yet)
    fs.cpSync(extra6, opD0.backup_dir, { recursive: true });
    fs.rmSync(path.join(extra6, 'SKILL.md'));
    fs.writeFileSync(path.join(extra6, 'old-file.txt'), 'old\n');
    fs.writeFileSync(rD0.json.op_file, JSON.stringify({ ...opD0, status: 'in_progress', phase: 'swapping' }, null, 2) + '\n', { mode: 0o600 });
    const recD0 = mineJson(hD0.env, 'host', 'recover');
    expect(recD0.json.pending[0].state).toBe('partial');
    expect(recD0.json.pending[0].can_resume).toBe(true);
    expect(recD0.json.pending[0].can_putback).toBe(true);
    const resD0 = runSh(rD0.json.putback_script, ['--resume']);
    expect(resD0.status, resD0.stderr).toBe(0);
    expect(dirDigest(extra6)).toBe(opD0.expected_installed_digest);
    expect(readJson(rD0.json.op_file).status).toBe('completed');

    // 9) N16: preserveLive handles a non-directory (regular file or symlink) replacing LIVE_DIR during rollback without skipping verification or deleting it unpreserved
    const h16 = makeHost('f12b11-n16');
    const sk16 = path.join(h16.wsMain, 'skills', 'pres-sk');
    writeSkill(sk16, 'pres-sk', 'P16 v1.\n');
    setPastTimes(sk16);
    const v16 = mineJson(h16.env, 'save').json.host.commit;
    writeSkill(sk16, 'pres-sk', 'P16 v2.\n');
    setPastTimes(sk16);
    expect(mineJson(h16.env, 'save').status).toBe(0);
    const r16 = mineJson(h16.env, 'restore', 'host/workspace-1/pres-sk', v16);
    const probe16 = path.join(path.dirname(r16.json.putback_script), 'replace-with-file.sh');
    fs.writeFileSync(probe16, inject(
      fs.readFileSync(r16.json.putback_script, 'utf8'),
      'STEP="swapped"',
      'STEP="swapped"\nrm -rf "$LIVE_DIR"\nprintf "concurrent file replacing live dir\\n" > "$LIVE_DIR"',
    ), { mode: 0o700 });
    const pb16 = runSh(probe16);
    expect(pb16.status).toBe(1);
    expect(pb16.stderr).toContain('GSKILLS_MINE_HOST_PUTBACK_FAILED');
    // Original v2 live folder rolled back AND concurrent file preserved in conflict_dir!
    expect(fs.readFileSync(path.join(sk16, 'SKILL.md'), 'utf8')).toContain('P16 v2.');
    const op16After = readJson(r16.json.op_file);
    expect(op16After.status).toBe('rolled_back');
    expect(op16After.conflict_dir).toBeTruthy();
    expect(fs.readFileSync(op16After.conflict_dir, 'utf8')).toBe('concurrent file replacing live dir\n');
  });

  test('Stage 2 PR 12b-1.1 Pass 1 hardening: runnable redacted-home recover, depth-0 archive verification, created_parents bounds, per-site dep satisfiers, v1/v2 dir-mode digests, host-prefixed redaction, dep reason sanitization, live file-vs-dir restore, clean keep_local save output, and partial displaced cleanup', () => {
    // 1) p1/red-team#1 (dup targeted#4, outside-voice#3): /home/<name> default GSKILLS_HOME keeps recovery commands runnable without leaking login name
    const hHome = makeHost('p1-home-login', { homeSubdir: 'alice', gskillsUnderHome: true });
    const skHome = path.join(hHome.wsMain, 'skills', 'home-sk');
    writeSkill(skHome, 'home-sk', 'Home v1.\n');
    setPastTimes(skHome);
    const vHome1 = mineJson(hHome.env, 'save').json.host.commit;
    writeSkill(skHome, 'home-sk', 'Home v2.\n');
    setPastTimes(skHome);
    expect(mineJson(hHome.env, 'save').status).toBe(0);
    const rHome = mineJson(hHome.env, 'restore', 'host/workspace-1/home-sk', vHome1);
    expect(rHome.status, rHome.stderr).toBe(0);
    const opHome = readJson(rHome.json.op_file);
    opHome.status = 'in_progress';
    opHome.phase = 'staging';
    fs.writeFileSync(rHome.json.op_file, JSON.stringify(opHome, null, 2) + '\n');
    const recHome = mineJson(hHome.env, 'host', 'recover');
    expect(recHome.status).toBe(0);
    expect(recHome.json.pending.length).toBe(1);
    const pHome = recHome.json.pending[0];
    expect(pHome.state).toBe('partial');
    expect(pHome.resume_command).toContain('"$HOME"');
    expect(pHome.resume_command).not.toContain('alice');
    expect(pHome.resume_command).not.toContain('<redacted-');
    expect(pHome.putback_command).toContain('"$HOME"');
    expect(pHome.putback_command).not.toContain('alice');
    expect(pHome.paths.putback_script).toContain('~/.gskills/');
    expect(pHome.paths.putback_script).not.toContain('alice');
    expect(pHome.paths.op_file).not.toContain('alice');
    const conflictRestore = mineJson(hHome.env, 'restore', 'host/workspace-1/home-sk', vHome1);
    expect(conflictRestore.status).not.toBe(0);
    expect(conflictRestore.error.fix).toContain('"$HOME"');
    expect(conflictRestore.error.fix).not.toContain('alice');
    const runResumed = spawnSync('/bin/sh', ['-c', pHome.resume_command], { encoding: 'utf8', env: hHome.env });
    expect(runResumed.status, runResumed.stderr).toBe(0);
    expect(fs.readFileSync(path.join(skHome, 'SKILL.md'), 'utf8')).toContain('Home v1.');

    // 1b) Custom GSKILLS_HOME outside $HOME under a /home/<name> prefix uses "$GSKILLS_HOME" and executes
    const customBase = testDir('p1-gskills-custom');
    const customGskills = path.join(customBase, 'home', 'bob', 'my-gskills');
    const hCustom = makeHost('p1-custom-gh', { gskillsCustomPath: customGskills });
    const skCustom = path.join(hCustom.wsMain, 'skills', 'cust-sk');
    writeSkill(skCustom, 'cust-sk', 'Cust v1.\n');
    setPastTimes(skCustom);
    const vCust1 = mineJson(hCustom.env, 'save').json.host.commit;
    writeSkill(skCustom, 'cust-sk', 'Cust v2.\n');
    setPastTimes(skCustom);
    expect(mineJson(hCustom.env, 'save').status).toBe(0);
    const rCust = mineJson(hCustom.env, 'restore', 'host/workspace-1/cust-sk', vCust1);
    const opCust = readJson(rCust.json.op_file);
    opCust.status = 'in_progress';
    opCust.phase = 'staging';
    fs.writeFileSync(rCust.json.op_file, JSON.stringify(opCust, null, 2) + '\n');
    const recCust = mineJson(hCustom.env, 'host', 'recover');
    expect(recCust.json.pending[0].resume_command).toContain('"$GSKILLS_HOME"');
    expect(recCust.json.pending[0].resume_command).not.toContain('bob');
    const runCust = spawnSync('/bin/sh', ['-c', recCust.json.pending[0].resume_command], { encoding: 'utf8', env: hCustom.env });
    expect(runCust.status, runCust.stderr).toBe(0);
    expect(fs.readFileSync(path.join(skCustom, 'SKILL.md'), 'utf8')).toContain('Cust v1.');

    // 2) p1/targeted#1: depth-0 recovery refuses unverified tampered archive entries
    const extraT1 = testDir('p1-t1-d0');
    writeSkill(extraT1, 't1-d0', 'T1 v1.\n', { 'keep.txt': 'v1\n' });
    setPastTimes(extraT1);
    const hT1 = makeHost('p1-t1', { extraDirs: [extraT1] });
    const vT1 = mineJson(hT1.env, 'save').json.host.commit;
    writeSkill(extraT1, 't1-d0', 'T1 v2.\n', { 'keep.txt': 'v2\n' });
    setPastTimes(extraT1);
    expect(mineJson(hT1.env, 'save').status).toBe(0);
    const rT1 = mineJson(hT1.env, 'restore', 'host/extra-1/_root', vT1);
    const opT1 = readJson(rT1.json.op_file);
    // Copy valid backup of v2, tamper archive_dir with an unexpected file, and place that same file into live
    fs.cpSync(extraT1, opT1.backup_dir, { recursive: true });
    fs.chmodSync(opT1.backup_dir, fs.lstatSync(extraT1).mode & 0o777);
    fs.writeFileSync(path.join(opT1.archive_dir, 'injected.txt'), 'untrusted edit\n');
    fs.writeFileSync(path.join(extraT1, 'injected.txt'), 'untrusted edit\n');
    opT1.status = 'in_progress';
    opT1.phase = 'swapping';
    fs.writeFileSync(rT1.json.op_file, JSON.stringify(opT1, null, 2) + '\n');
    const recT1 = mineJson(hT1.env, 'host', 'recover');
    expect(recT1.json.pending[0].state).toBe('unknown');
    expect(recT1.json.pending[0].can_putback).toBe(false);
    expect(recT1.json.pending[0].can_resume).toBe(false);
    const pbT1 = runSh(rT1.json.putback_script, ['--put-back']);
    expect(pbT1.status).toBe(1);
    expect(fs.readFileSync(path.join(extraT1, 'injected.txt'), 'utf8')).toBe('untrusted edit\n');

    // 3) p1/targeted#2 (dup outside-voice#8): created_parents cleanup refuses paths outside bound ancestor chain
    const hT2 = makeHost('p1-t2');
    const skT2 = path.join(hT2.wsMain, 'skills', 'nested', 'sub', 'gone-sk');
    writeSkill(skT2, 'gone-sk', 'Gone v1.\n');
    setPastTimes(skT2);
    const vT2 = mineJson(hT2.env, 'save').json.host.commit;
    fs.rmSync(path.join(hT2.wsMain, 'skills', 'nested'), { recursive: true, force: true });
    expect(mineJson(hT2.env, 'save').status).toBe(0);
    expect(mineJson(hT2.env, 'save').status).toBe(0);
    const rT2 = mineJson(hT2.env, 'restore', 'host/workspace-1/nested/sub/gone-sk', vT2);
    expect(runSh(rT2.json.putback_script).status).toBe(0);
    const siblingEmpty = path.join(hT2.wsMain, 'skills', 'unrelated-empty-dir');
    fs.mkdirSync(siblingEmpty, { recursive: true });
    const opT2 = readJson(rT2.json.op_file);
    opT2.created_parents = [...(opT2.created_parents ?? []), siblingEmpty];
    fs.writeFileSync(rT2.json.op_file, JSON.stringify(opT2, null, 2) + '\n');
    const undoT2 = runSh(rT2.json.undo_script);
    expect(undoT2.status).not.toBe(0);
    expect(fs.existsSync(siblingEmpty)).toBe(true);

    // 4) p1/targeted#3 (dup outside-voice#6): sibling subpackage node_modules does not satisfy another subpackage import
    const hT3 = makeHost('p1-t3');
    const skT3 = path.join(hT3.wsMain, 'skills', 'multi-pkg');
    writeSkill(skT3, 'multi-pkg', 'Multi-pkg.\n', {
      'a/index.mjs': "import left from 'left-pkg';\nexport default left;\n",
      'b/index.mjs': "import right from 'right-pkg';\nexport default right;\n",
    });
    fs.mkdirSync(path.join(skT3, 'a', 'node_modules', 'left-pkg'), { recursive: true });
    fs.writeFileSync(path.join(skT3, 'a', 'node_modules', 'left-pkg', 'index.js'), 'module.exports = 1;\n');
    setPastTimes(skT3);
    const vT3 = mineJson(hT3.env, 'save').json.host.commit;
    const rT3a = mineJson(hT3.env, 'restore', 'host/workspace-1/multi-pkg', vT3);
    expect(rT3a.status, rT3a.stderr).toBe(0);
    expect(rT3a.json.carried_dependency_dirs).toContain('a/node_modules');
    expect(rT3a.json.missing_dependency_dirs.map((m) => m.dir)).toContain('b/node_modules');
    expect(rT3a.json.post_putback_status).toBe('archive-only');
    // Adding root node_modules satisfies both a/index.mjs and b/index.mjs
    fs.mkdirSync(path.join(skT3, 'node_modules', 'right-pkg'), { recursive: true });
    fs.writeFileSync(path.join(skT3, 'node_modules', 'right-pkg', 'index.js'), 'module.exports = 2;\n');
    const rT3b = mineJson(hT3.env, 'restore', 'host/workspace-1/multi-pkg', vT3);
    expect(rT3b.status, rT3b.stderr).toBe(0);
    expect(rT3b.json.missing_dependency_dirs).toEqual([]);
    expect(rT3b.json.post_putback_status).toBe('ready');

    // 5) p1/targeted#5 (dup outside-voice#5): pre-upgrade v1 journal (missing digest_version) still recovers a 0600 file
    const hT5 = makeHost('p1-t5');
    const skT5 = path.join(hT5.wsMain, 'skills', 'priv-mode');
    writeSkill(skT5, 'priv-mode', 'Private v1.\n', { 'secret.txt': 'only-owner\n' });
    fs.chmodSync(path.join(skT5, 'secret.txt'), 0o600);
    setPastTimes(skT5);
    const vT5 = mineJson(hT5.env, 'save').json.host.commit;
    writeSkill(skT5, 'priv-mode', 'Private v2.\n', { 'secret.txt': 'only-owner-v2\n' });
    fs.chmodSync(path.join(skT5, 'secret.txt'), 0o600);
    setPastTimes(skT5);
    expect(mineJson(hT5.env, 'save').status).toBe(0);
    const rT5 = mineJson(hT5.env, 'restore', 'host/workspace-1/priv-mode', vT5);
    expect(rT5.status).toBe(0);
    const opT5 = readJson(rT5.json.op_file);
    expect(opT5.digest_version).toBe(2);
    delete opT5.digest_version;
    opT5.expected_live_digest = dirDigest(skT5, { digestVersion: 1 });
    opT5.expected_archive_digest = dirDigest(opT5.archive_dir, { digestVersion: 1 });
    opT5.expected_installed_digest = opT5.expected_archive_digest;
    opT5.status = 'in_progress';
    opT5.phase = 'staging';
    fs.writeFileSync(rT5.json.op_file, JSON.stringify(opT5, null, 2) + '\n');
    const recT5 = mineJson(hT5.env, 'host', 'recover');
    expect(recT5.json.pending[0].state).toBe('partial');
    expect(recT5.json.pending[0].live_state).toBe('matches_old');
    expect(recT5.json.pending[0].can_putback).toBe(true);
    expect(recT5.json.pending[0].can_resume).toBe(true);

    // 6) p1/targeted#6 + p2/outside-voice#7: directory-only chmod blocks checked undo, carried nested dep under restored subdir survives v2 put-back, and dep under archive-absent parent is not carried
    const hT6 = makeHost('p1-t6');
    const skT6 = path.join(hT6.wsMain, 'skills', 'dir-mode');
    writeSkill(skT6, 'dir-mode', 'DirMode v1.\n', { 'sub/data.txt': 'v1\n' });
    fs.chmodSync(skT6, 0o755);
    fs.chmodSync(path.join(skT6, 'sub'), 0o755);
    setPastTimes(skT6);
    const vT6 = mineJson(hT6.env, 'save').json.host.commit;
    writeSkill(skT6, 'dir-mode', 'DirMode v2.\n', { 'sub/data.txt': 'v2\n' });
    fs.chmodSync(skT6, 0o755);
    fs.chmodSync(path.join(skT6, 'sub'), 0o755);
    // Add both a carried dep under restored subdir (sub/) and a non-carried dep under an archive-absent folder (depbox/)
    fs.mkdirSync(path.join(skT6, 'sub', 'node_modules', 'kept'), { recursive: true });
    fs.writeFileSync(path.join(skT6, 'sub', 'node_modules', 'kept', 'index.js'), 'module.exports = 2;\n');
    fs.mkdirSync(path.join(skT6, 'depbox', 'node_modules', 'tiny'), { recursive: true });
    fs.writeFileSync(path.join(skT6, 'depbox', 'node_modules', 'tiny', 'index.js'), 'module.exports = 1;\n');
    setPastTimes(skT6);
    expect(mineJson(hT6.env, 'save').status).toBe(0);
    const rT6 = mineJson(hT6.env, 'restore', 'host/workspace-1/dir-mode', vT6);
    expect(rT6.status, rT6.stderr).toBe(0);
    expect(rT6.json.live_dependency_dirs).toContain('depbox/node_modules');
    expect(rT6.json.carried_dependency_dirs).toContain('sub/node_modules');
    expect(rT6.json.carried_dependency_dirs).not.toContain('depbox/node_modules');
    const pbT6 = runSh(rT6.json.putback_script);
    expect(pbT6.status, pbT6.stderr).toBe(0);
    expect(fs.existsSync(path.join(skT6, 'sub', 'node_modules', 'kept', 'index.js'))).toBe(true);
    expect(fs.existsSync(path.join(skT6, 'depbox', 'node_modules', 'tiny', 'index.js'))).toBe(false);
    // Tighten subdir mode after put-back -> undo must refuse!
    fs.chmodSync(path.join(skT6, 'sub'), 0o700);
    const undoSubBlocked = runSh(rT6.json.undo_script);
    expect(undoSubBlocked.status).toBe(1);
    expect(fs.lstatSync(path.join(skT6, 'sub')).mode & 0o777).toBe(0o700);
    // Restore subdir mode, tighten root skill dir mode -> undo must also refuse!
    fs.chmodSync(path.join(skT6, 'sub'), 0o755);
    fs.chmodSync(skT6, 0o700);
    const undoRootBlocked = runSh(rT6.json.undo_script);
    expect(undoRootBlocked.status).toBe(1);
    expect(fs.lstatSync(skT6).mode & 0o777).toBe(0o700);
    // Restoring root mode lets checked undo succeed
    fs.chmodSync(skT6, 0o755);
    expect(runSh(rT6.json.undo_script).status).toBe(0);

    // 7) p1/outside-voice#1: redactHostFilePath does not confuse skill-relative host/<private>/... with a host key
    const privSeg = ['ops-p1', 'priv-corp.org'].join('@');
    const relHostPriv = redactHostFilePath('host/' + privSeg + '/notes.txt');
    expect(relHostPriv).not.toContain(privSeg);
    expect(relHostPriv).toContain('<redacted-');
    expect(redactHostFilePath('host/sub/notes.txt')).toBe('host/sub/notes.txt');
    const fullHostPriv = redactHostFilePath('host/workspace-1/' + privSeg + '/notes.txt', { isHostPrefixed: true });
    expect(fullHostPriv.startsWith('host/workspace-1/<redacted-')).toBe(true);
    expect(fullHostPriv).not.toContain(privSeg);

    // 8) p1/outside-voice#2: restore JSON & human output sanitize private dep folder names and missing-dep reasons
    const hO2 = makeHost('p1-o2');
    const skO2 = path.join(hO2.wsMain, 'skills', 'dep-priv');
    writeSkill(skO2, 'dep-priv', 'Dep priv.\n', {
      ['host/' + privSeg + '/package.json']: JSON.stringify({ dependencies: { chalk: '^5.0.0' } }) + '\n',
      [privSeg + '/carried.txt']: 'ok\n',
    });
    fs.mkdirSync(path.join(skO2, privSeg, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(skO2, privSeg, 'node_modules', 'x', 'index.js'), 'module.exports = 1;\n');
    setPastTimes(skO2);
    expect(mineJson(hO2.env, 'keep-local', 'host/workspace-1/dep-priv').status).toBe(0);
    const logO2 = mineJson(hO2.env, 'log', '--source', 'host', 'host/workspace-1/dep-priv');
    expect(JSON.stringify(logO2.json)).not.toContain(privSeg);
    const vO2 = logO2.json.versions[0].commit;
    const rO2 = mineJson(hO2.env, 'restore', 'host/workspace-1/dep-priv', vO2);
    expect(rO2.status, rO2.stderr).toBe(0);
    expect(JSON.stringify(rO2.json.live_dependency_dirs)).not.toContain(privSeg);
    expect(JSON.stringify(rO2.json.carried_dependency_dirs)).not.toContain(privSeg);
    expect(JSON.stringify(rO2.json.missing_dependency_dirs)).not.toContain(privSeg);
    const pbScriptText = fs.readFileSync(rO2.json.putback_script, 'utf8');
    const missingLine = pbScriptText.split('\n').find((l) => l.startsWith('MISSING_DEPS_SUMMARY=')) ?? '';
    expect(missingLine).not.toContain(privSeg);
    const rO2Human = mineRun(hO2.env, 'restore', 'host/workspace-1/dep-priv', vO2);
    expect(rO2Human.status).toBe(0);
    expect(rO2Human.stdout).not.toContain(privSeg);
    // Put-back still carries over the private dependency folder cleanly and prints sanitized missing-dep output
    const pbO2 = runSh(rO2.json.putback_script);
    expect(pbO2.status, pbO2.stderr).toBe(0);
    expect(pbO2.stdout + pbO2.stderr).not.toContain(privSeg);
    expect(fs.existsSync(path.join(skO2, privSeg, 'node_modules', 'x', 'index.js'))).toBe(true);

    // 9) p1/outside-voice#4 (dup adversarial-native#4): restoring historical subdir over a live regular file does not crash with ENOTDIR
    const hO4 = makeHost('p1-o4');
    const skO4 = path.join(hO4.wsMain, 'skills', 'type-swap');
    writeSkill(skO4, 'type-swap', 'Swap v1.\n', { 'sub/nested/leaf.txt': 'dir-in-v1\n' });
    setPastTimes(skO4);
    const vO4 = mineJson(hO4.env, 'save').json.host.commit;
    fs.rmSync(path.join(skO4, 'sub'), { recursive: true, force: true });
    fs.writeFileSync(path.join(skO4, 'sub'), 'regular-file-in-v2\n');
    setPastTimes(skO4);
    expect(mineJson(hO4.env, 'save').status).toBe(0);
    const rO4 = mineJson(hO4.env, 'restore', 'host/workspace-1/type-swap', vO4);
    expect(rO4.status, rO4.stderr).toBe(0);
    const pbO4 = runSh(rO4.json.putback_script);
    expect(pbO4.status, pbO4.stderr).toBe(0);
    expect(fs.readFileSync(path.join(skO4, 'sub', 'nested', 'leaf.txt'), 'utf8')).toBe('dir-in-v1\n');
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const lockedSub = path.join(skO4, 'sub');
      fs.chmodSync(lockedSub, 0o000);
      try {
        const rO4Locked = mineJson(hO4.env, 'restore', 'host/workspace-1/type-swap', vO4);
        expect(rO4Locked.status).not.toBe(0);
        expect(rO4Locked.error.code).toBe('GSKILLS_MINE_HOST_UNREADABLE');
      } finally {
        fs.chmodSync(lockedSub, 0o755);
      }
    }

    // 10) p1/outside-voice#7 (dup adversarial-native#2): mine save host.keep_local emits only real host keys (no internal :child:<hash>)
    const extraO7 = testDir('p1-o7-d0');
    writeSkill(extraO7, 'root-kl', 'Contact ' + privSeg + '.\n');
    writeSkill(path.join(extraO7, 'child-sk'), 'child-sk', 'Child skill.\n');
    setPastTimes(extraO7);
    const hO7 = makeHost('p1-o7', { extraDirs: [extraO7] });
    expect(mineJson(hO7.env, 'keep-local', 'host/extra-1/_root').status).toBe(0);
    const saveO7 = mineJson(hO7.env, 'save');
    expect(saveO7.status).toBe(0);
    expect(saveO7.json.host.keep_local).toEqual(['host/extra-1/_root']);
    expect(JSON.stringify(saveO7.json.host.keep_local)).not.toContain(':child:');

    // 11) p1/adversarial-native#3: undo restart removes partial displaced_dir subset before creating a clean displaced copy
    const hA3 = makeHost('p1-a3');
    const skA3 = path.join(hA3.wsMain, 'skills', 'disp-retry');
    writeSkill(skA3, 'disp-retry', 'A3 v1.\n', { 'a.txt': 'a1\n', 'b.txt': 'b1\n' });
    setPastTimes(skA3);
    const vA3 = mineJson(hA3.env, 'save').json.host.commit;
    writeSkill(skA3, 'disp-retry', 'A3 v2.\n', { 'a.txt': 'a2\n', 'b.txt': 'b2\n' });
    setPastTimes(skA3);
    expect(mineJson(hA3.env, 'save').status).toBe(0);
    const rA3 = mineJson(hA3.env, 'restore', 'host/workspace-1/disp-retry', vA3);
    expect(runSh(rA3.json.putback_script).status).toBe(0);
    const opA3 = readJson(rA3.json.op_file);
    const dispPrefixA3 = path.basename(opA3.archive_dir).replace(/-[0-9a-f]{12}$/, '') + '-undone-' + opA3.op_id.slice(0, 6);
    const partialDisp = path.join(path.dirname(opA3.archive_dir), dispPrefixA3 + '-7');
    fs.mkdirSync(partialDisp, { recursive: true });
    fs.copyFileSync(path.join(skA3, 'a.txt'), path.join(partialDisp, 'a.txt'));
    fs.chmodSync(path.join(partialDisp, 'a.txt'), fs.lstatSync(path.join(skA3, 'a.txt')).mode & 0o7777);
    opA3.status = 'undo_in_progress';
    opA3.phase = 'undo_copying_displaced';
    opA3.displaced_dir = partialDisp;
    fs.writeFileSync(rA3.json.op_file, JSON.stringify(opA3, null, 2) + '\n');
    const uA3 = runSh(rA3.json.undo_script);
    expect(uA3.status, uA3.stderr).toBe(0);
    expect(fs.existsSync(partialDisp)).toBe(false);
    expect(readJson(rA3.json.op_file).displaced_dir).toBe(path.join(path.dirname(opA3.archive_dir), dispPrefixA3));
    expect(fs.readFileSync(path.join(skA3, 'SKILL.md'), 'utf8')).toContain('A3 v2.');
  });

  test('Pass 2 review hardening: scoped partial-displaced cleanup, preserveLive post-verify safety, special mode bits, depth-0 root-mode guard, and private command withholding', () => {
    // 1) p2/outside-voice#2: cleanup-partial-displaced only deletes non-empty dirs matching displacedPrefix (-N ok); refuses unrelated, archive, empty, and symlink dirs
    const hP1 = makeHost('p2-r1');
    const skP1 = path.join(hP1.wsMain, 'skills', 'disp-scope');
    writeSkill(skP1, 'disp-scope', 'P1 v1.\n', { 'a.txt': 'a1\n', 'b.txt': 'b1\n' });
    setPastTimes(skP1);
    const vP1 = mineJson(hP1.env, 'save').json.host.commit;
    writeSkill(skP1, 'disp-scope', 'P1 v2.\n', { 'a.txt': 'a2\n', 'b.txt': 'b2\n' });
    setPastTimes(skP1);
    expect(mineJson(hP1.env, 'save').status).toBe(0);
    const rP1 = mineJson(hP1.env, 'restore', 'host/workspace-1/disp-scope', vP1);
    expect(runSh(rP1.json.putback_script).status).toBe(0);
    const opP1 = readJson(rP1.json.op_file);
    const dispBase = path.dirname(opP1.archive_dir);
    const dispPrefix = path.basename(opP1.archive_dir).replace(/-[0-9a-f]{12}$/, '') + '-undone-' + opP1.op_id.slice(0, 6);
    const undoScriptText = fs.readFileSync(rP1.json.undo_script, 'utf8');
    const helperMatch = undoScriptText.match(/"\$RUNTIME" -e '([\s\S]+?)' "\$@"/);
    expect(helperMatch).not.toBeNull();
    const helperSrc = helperMatch[1].replace(/'\\''/g, "'");
    const runHelper = (args, preloadPath = null) => spawnSync(
      process.execPath,
      [...(preloadPath ? ['--preload', preloadPath] : []), '-e', helperSrc, ...args],
      { encoding: 'utf8', env: { ...process.env, GSKILLS_DIGEST_VERSION: '2' } },
    );
    // Unrelated dir holding a subset of live files must NOT be removed
    const unrelatedDir = path.join(dispBase, 'unrelated-keep');
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.copyFileSync(path.join(skP1, 'a.txt'), path.join(unrelatedDir, 'a.txt'));
    fs.chmodSync(path.join(unrelatedDir, 'a.txt'), fs.lstatSync(path.join(skP1, 'a.txt')).mode & 0o7777);
    expect(runHelper(['cleanup-partial-displaced', dispBase, dispPrefix, unrelatedDir, skP1, '']).status).toBe(0);
    expect(fs.existsSync(unrelatedDir)).toBe(true);
    // Archive dir itself must NOT be removed
    expect(runHelper(['cleanup-partial-displaced', dispBase, dispPrefix, opP1.archive_dir, skP1, '']).status).toBe(0);
    expect(fs.existsSync(opP1.archive_dir)).toBe(true);
    // Empty dir matching exact prefix must NOT be removed vacuously
    const emptyDisp = path.join(dispBase, dispPrefix);
    fs.mkdirSync(emptyDisp, { recursive: true });
    expect(runHelper(['cleanup-partial-displaced', dispBase, dispPrefix, emptyDisp, skP1, '']).status).toBe(0);
    expect(fs.existsSync(emptyDisp)).toBe(true);
    // Matching numbered suffix (-1) holding non-empty subset of live files IS removed
    const numberedDisp = path.join(dispBase, dispPrefix + '-1');
    fs.mkdirSync(numberedDisp, { recursive: true });
    fs.copyFileSync(path.join(skP1, 'a.txt'), path.join(numberedDisp, 'a.txt'));
    fs.chmodSync(path.join(numberedDisp, 'a.txt'), fs.lstatSync(path.join(skP1, 'a.txt')).mode & 0o7777);
    expect(runHelper(['cleanup-partial-displaced', dispBase, dispPrefix, numberedDisp, skP1, '']).status).toBe(0);
    expect(fs.existsSync(numberedDisp)).toBe(false);
    // Symlink baseDir or target is refused
    const symTarget = path.join(dispBase, dispPrefix + '-2');
    fs.symlinkSync(unrelatedDir, symTarget);
    expect(runHelper(['cleanup-partial-displaced', dispBase, dispPrefix, symTarget, skP1, '']).status).toBe(0);
    expect(fs.lstatSync(symTarget).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(unrelatedDir)).toBe(true);

    // 2) p2/red-team#1 + p2/red-team#2: preserveLive does not delete verified destDir if parked rmSync throws (both non-depth0 and depth0), and copy-dir-mode skips chmod when modes match
    const p2Sandbox = testDir('p2-preserve');
    const preloadFile = path.join(p2Sandbox, 'hook.cjs');
    fs.writeFileSync(preloadFile, [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const mode = process.env.P2_HOOK_MODE || '';",
      "if (mode === 'preserve-rm-fail') {",
      "  const origRename = fs.renameSync.bind(fs);",
      "  const origRm = fs.rmSync.bind(fs);",
      "  fs.renameSync = (a, b) => {",
      "    if (String(b).includes('dest-preserved')) { const e = new Error('EXDEV'); e.code = 'EXDEV'; throw e; }",
      "    return origRename(a, b);",
      "  };",
      "  fs.rmSync = (p, opts) => {",
      "    if (String(p).includes('.gskills-conflict-park-')) {",
      "      const aFile = path.join(String(p), 'extra.txt');",
      "      if (fs.existsSync(aFile)) fs.unlinkSync(aFile);",
      "      const e = new Error('EACCES removing parked'); e.code = 'EACCES'; throw e;",
      "    }",
      "    return origRm(p, opts);",
      "  };",
      "} else if (mode === 'count-chmod') {",
      "  let count = 0;",
      "  const origChmod = fs.chmodSync.bind(fs);",
      "  fs.chmodSync = (p, m) => { count++; return origChmod(p, m); };",
      "  process.on('exit', () => { fs.writeFileSync(process.env.P2_CHMOD_COUNT_FILE, String(count)); });",
      "}",
    ].join('\n'));
    for (const [label, inPlace, stageInside] of [['non-depth0', '0', '0'], ['depth0-inside', '1', '1']]) {
      const caseDir = path.join(p2Sandbox, label);
      const liveD = path.join(caseDir, 'live');
      const opTmp = stageInside === '1' ? path.join(liveD, '.gskills-tmp-op') : path.join(caseDir, 'op-tmp');
      const destD = path.join(caseDir, 'dest-preserved');
      fs.mkdirSync(opTmp, { recursive: true });
      writeSkill(liveD, 'keep-edit-' + label, 'User precious edits.\n', { 'extra.txt': 'precious\n' });
      const res = spawnSync(
        process.execPath,
        ['--preload', preloadFile, '-e', helperSrc, 'preserve-live', liveD, destD, stageInside === '1' ? '.gskills-tmp-op' : '', inPlace, opTmp, stageInside],
        { encoding: 'utf8', env: { ...process.env, GSKILLS_DIGEST_VERSION: '2', P2_HOOK_MODE: 'preserve-rm-fail' } },
      );
      expect(res.status).toBe(1);
      // Verified destination MUST still exist with full user edits despite parked rmSync failure
      expect(fs.readFileSync(path.join(destD, 'SKILL.md'), 'utf8')).toContain('User precious edits.');
      expect(fs.readFileSync(path.join(destD, 'extra.txt'), 'utf8')).toBe('precious\n');
      if (stageInside === '1') {
        const parkDir = fs.readdirSync(opTmp).find((n) => n.startsWith('.gskills-conflict-park-'));
        expect(parkDir).toBeTruthy();
        expect(fs.existsSync(path.join(opTmp, parkDir, 'SKILL.md'))).toBe(false);
        expect(fs.existsSync(path.join(opTmp, parkDir, '.gskills-parked-SKILL.md'))).toBe(true);
      }
    }
    // p2/red-team#2: copy-dir-mode skips chmodSync when modes already match
    const modeSrc = path.join(p2Sandbox, 'mode-src');
    const modeDst = path.join(p2Sandbox, 'mode-dst');
    fs.mkdirSync(modeSrc, { recursive: true });
    fs.mkdirSync(modeDst, { recursive: true });
    fs.chmodSync(modeSrc, 0o750);
    fs.chmodSync(modeDst, 0o750);
    const countFile = path.join(p2Sandbox, 'chmod-count.txt');
    const cmRes = spawnSync(
      process.execPath,
      ['--preload', preloadFile, '-e', helperSrc, 'copy-dir-mode', modeSrc, modeDst],
      { encoding: 'utf8', env: { ...process.env, P2_HOOK_MODE: 'count-chmod', P2_CHMOD_COUNT_FILE: countFile } },
    );
    expect(cmRes.status).toBe(0);
    expect(fs.readFileSync(countFile, 'utf8')).toBe('0');

    // 3) p2/targeted#3: special mode bits (setgid/sticky) on dirs preserved & hashed; special-bit live regular files refused cleanly
    const hP3 = makeHost('p2-t3');
    const skP3 = path.join(hP3.wsMain, 'skills', 'spec-bits');
    writeSkill(skP3, 'spec-bits', 'Spec v1.\n', { 'sub/note.txt': 'v1\n' });
    fs.chmodSync(skP3, 0o2755);
    fs.chmodSync(path.join(skP3, 'sub'), 0o1755);
    const canSetgid = (fs.lstatSync(skP3).mode & 0o7777) === 0o2755;
    const canSticky = (fs.lstatSync(path.join(skP3, 'sub')).mode & 0o7777) === 0o1755;
    setPastTimes(skP3);
    const vP3 = mineJson(hP3.env, 'save').json.host.commit;
    writeSkill(skP3, 'spec-bits', 'Spec v2.\n', { 'sub/note.txt': 'v2\n' });
    if (canSetgid) fs.chmodSync(skP3, 0o2755);
    if (canSticky) fs.chmodSync(path.join(skP3, 'sub'), 0o1755);
    setPastTimes(skP3);
    expect(mineJson(hP3.env, 'save').status).toBe(0);
    const rP3 = mineJson(hP3.env, 'restore', 'host/workspace-1/spec-bits', vP3);
    expect(rP3.status, rP3.stderr).toBe(0);
    const pbP3 = runSh(rP3.json.putback_script);
    expect(pbP3.status, pbP3.stderr).toBe(0);
    if (canSetgid) {
      expect(fs.lstatSync(skP3).mode & 0o7777).toBe(0o2755);
      // Stripping setgid bit after put-back must block checked undo
      fs.chmodSync(skP3, 0o755);
      expect(runSh(rP3.json.undo_script).status).toBe(1);
      // Restoring setgid bit lets undo succeed and preserves 02755
      fs.chmodSync(skP3, 0o2755);
      expect(runSh(rP3.json.undo_script).status).toBe(0);
      expect(fs.lstatSync(skP3).mode & 0o7777).toBe(0o2755);
    }
    if (canSticky) {
      expect(fs.lstatSync(path.join(skP3, 'sub')).mode & 0o7777).toBe(0o1755);
    }
    // Live regular file with sticky bit is refused cleanly at restore admission
    fs.chmodSync(path.join(skP3, 'sub', 'note.txt'), 0o1644);
    if ((fs.lstatSync(path.join(skP3, 'sub', 'note.txt')).mode & 0o7000) !== 0) {
      const rSpecFile = mineJson(hP3.env, 'restore', 'host/workspace-1/spec-bits', vP3);
      expect(rSpecFile.status).not.toBe(0);
      expect(rSpecFile.error.code).toBe('GSKILLS_MINE_ADMISSION');
      fs.chmodSync(path.join(skP3, 'sub', 'note.txt'), 0o644);
    }

    // 4) p2/targeted#2: depth-0 root-mode change alone blocks depth0MidSwapKnown, only-known, and undo-inspect copy_from_backup
    const extraP4 = testDir('p2-o2-d0');
    writeSkill(extraP4, 'root-mode', 'D0 v1.\n', { 'f.txt': 'v1\n' });
    fs.chmodSync(extraP4, 0o755);
    setPastTimes(extraP4);
    const hP4 = makeHost('p2-o2', { extraDirs: [extraP4] });
    const vP4 = mineJson(hP4.env, 'save').json.host.commit;
    writeSkill(extraP4, 'root-mode', 'D0 v2.\n', { 'f.txt': 'v2\n' });
    fs.chmodSync(extraP4, 0o755);
    setPastTimes(extraP4);
    expect(mineJson(hP4.env, 'save').status).toBe(0);
    const rP4 = mineJson(hP4.env, 'restore', 'host/extra-1/_root', vP4);
    expect(rP4.status, rP4.stderr).toBe(0);
    const opP4 = readJson(rP4.json.op_file);
    // Simulate a backup existing matching old v2 (0o755), op in_progress, and live root dir chmodded to 0o700
    fs.cpSync(extraP4, opP4.backup_dir, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    fs.chmodSync(opP4.backup_dir, 0o755);
    opP4.status = 'in_progress';
    opP4.phase = 'swapping';
    fs.writeFileSync(rP4.json.op_file, JSON.stringify(opP4, null, 2) + '\n');
    fs.chmodSync(extraP4, 0o700);
    const recP4 = mineJson(hP4.env, 'host', 'recover');
    expect(recP4.status).toBe(0);
    expect(recP4.json.pending.length).toBe(1);
    expect(recP4.json.pending[0].can_resume).toBe(false);
    // only-known helper also rejects mismatched root mode
    const okHelper = runHelper(['only-known', extraP4, '', opP4.backup_dir, opP4.archive_dir]);
    expect(okHelper.status).toBe(1);
    // interrupted undo also refuses copy_from_backup when live root mode diverges
    opP4.status = 'undo_in_progress';
    opP4.phase = 'undo_swapping';
    fs.writeFileSync(rP4.json.op_file, JSON.stringify(opP4, null, 2) + '\n');
    const uiHelper = runHelper(['undo-inspect', rP4.json.op_file]);
    expect(uiHelper.status).toBe(0);
    expect(JSON.parse(uiHelper.stdout).action).toBe('unknown');
    fs.chmodSync(extraP4, 0o755);

    // 5) p2/outside-voice#5 + p2/targeted#4: nested GSKILLS_HOME under HOME uses $GSKILLS_HOME, and private suffix commands are withheld in mine host summary
    const privP5 = ['ops-p2', 'priv-corp.org'].join('@');
    const hP5 = makeHost('p2-o5', { gskillsUnderHome: path.join('nested-' + privP5, 'gskills') });
    const gHomeNested = hP5.env.GSKILLS_HOME;
    const skP5 = path.join(hP5.wsMain, 'skills', 'cmd-redact');
    writeSkill(skP5, 'cmd-redact', 'Cmd v1.\n');
    setPastTimes(skP5);
    const vP5 = mineJson(hP5.env, 'save').json.host.commit;
    writeSkill(skP5, 'cmd-redact', 'Cmd v2.\n');
    setPastTimes(skP5);
    expect(mineJson(hP5.env, 'save').status).toBe(0);
    const rP5 = mineJson(hP5.env, 'restore', 'host/workspace-1/cmd-redact', vP5);
    expect(rP5.status, rP5.stderr).toBe(0);
    const opP5 = readJson(rP5.json.op_file);
    opP5.status = 'in_progress';
    opP5.phase = 'staging';
    fs.writeFileSync(rP5.json.op_file, JSON.stringify(opP5, null, 2) + '\n');
    // Case A: GSKILLS_HOME nested under clean HOME -> command uses $GSKILLS_HOME, never leaks privP5
    const hostSumA = mineJson(hP5.env, 'status');
    expect(hostSumA.status).toBe(0);
    expect(JSON.stringify(hostSumA.json.host.pending_restores)).not.toContain(privP5);
    expect(hostSumA.json.host.pending_restores[0].resume_command).toContain('$GSKILLS_HOME');
    // Case B: script path has private segment inside relative suffix (cannot be hidden by $HOME or $GSKILLS_HOME)
    const privScriptDir = path.join(gHomeNested, 'priv-' + privP5);
    fs.mkdirSync(privScriptDir, { recursive: true });
    const privScript = path.join(privScriptDir, 'put-back.sh');
    fs.copyFileSync(opP5.putback_script, privScript);
    opP5.putback_script = privScript;
    fs.writeFileSync(rP5.json.op_file, JSON.stringify(opP5, null, 2) + '\n');
    const hostSumB = mineJson(hP5.env, 'status');
    expect(hostSumB.status).toBe(0);
    expect(JSON.stringify(hostSumB.json.host.pending_restores)).not.toContain(privP5);
    expect(hostSumB.json.host.pending_restores[0].can_resume).toBe(true);
    expect(hostSumB.json.host.pending_restores[0].resume_command).toBeNull();
    const hostHumanB = mineRun(hP5.env, 'status');
    expect(hostHumanB.status).toBe(0);
    expect(hostHumanB.stdout).not.toContain('priv-' + privP5);
    expect(hostHumanB.stdout).toContain('Recovery command withheld from summary');
    const docB = run(bun(), [CLI, 'doctor', '--json'], hP5.env);
    expect(docB.status).toBe(0);
    expect(JSON.stringify(JSON.parse(docB.stdout).doctor.mine.host.pending_restores)).not.toContain(privP5);
    // Whereas mine host recover (includePaths: true) still gives the runnable command
    const recB = mineJson(hP5.env, 'host', 'recover');
    expect(recB.status).toBe(0);
    expect(recB.json.pending[0].resume_command).toBeTruthy();
  });

  test('Stage 2 PR 12b-1.2 Pass 3 hardening: depth-0 empty root-mode guard, live-only special bits, quarantined relative extraDir, legacy _root keep-local rebind, nested dep satisfiers, park_conflict redaction, checked depth-0 clear, own-.git restore refusal, and 0700 ensure-parents', () => {
    // 1) Item 7 + Item 14 + Item 16 note 1: depth-0 live==='empty' root-mode guard, swap-in-place-checked TOCTOU refusal, and ensure-parents 0700 mode
    const extra7 = testDir('p3-depth0-empty');
    fs.chmodSync(extra7, 0o755);
    const h7 = makeHost('p3-depth0', { extraDirs: [extra7] });
    writeSkill(extra7, 'd0-sk', 'Depth-0 v1.\n');
    setPastTimes(extra7);
    const s7a = mineJson(h7.env, 'save');
    expect(s7a.status).toBe(0);
    const v7a = s7a.json.host.commit;
    writeSkill(extra7, 'd0-sk', 'Depth-0 v2.\n', { 'extra.txt': 'v2\n' });
    setPastTimes(extra7);
    expect(mineJson(h7.env, 'save').status).toBe(0);
    const r7 = mineJson(h7.env, 'restore', 'host/extra-1/_root', v7a);
    expect(r7.status, r7.stderr).toBe(0);
    const scriptText7 = fs.readFileSync(r7.json.putback_script, 'utf8');
    const helperMatch7 = scriptText7.match(/"\$RUNTIME" -e '([\s\S]+?)' "\$@"/);
    expect(helperMatch7).not.toBeNull();
    const helperSrc7 = helperMatch7[1].replace(/'\\''/g, "'");
    const runHelper7 = (args) => spawnSync(
      process.execPath,
      ['-e', helperSrc7, ...args],
      { encoding: 'utf8', env: { ...process.env, GSKILLS_DIGEST_VERSION: '2' } },
    );

    // Item 16 note 1: ensure-parents creates missing dirs with 0o700
    const parRoot = testDir('p3-ensure-parents');
    const parOpFile = path.join(parRoot, 'op.json');
    fs.writeFileSync(parOpFile, JSON.stringify({ created_parents: [] }));
    const parTarget = path.join(parRoot, 'lvl1', 'lvl2', 'skill');
    const ep = runHelper7(['ensure-parents', parRoot, parTarget, parOpFile]);
    expect(ep.status, ep.stderr).toBe(0);
    expect(fs.lstatSync(path.join(parRoot, 'lvl1')).mode & 0o777).toBe(0o700);
    expect(fs.lstatSync(path.join(parRoot, 'lvl1', 'lvl2')).mode & 0o777).toBe(0o700);

    // Prepare an empty depth-0 live dir with a valid backup and drifted mode 0o777
    const op7 = readJson(r7.json.op_file);
    fs.mkdirSync(op7.backup_dir, { recursive: true });
    fs.cpSync(extra7, op7.backup_dir, { recursive: true });
    fs.chmodSync(op7.backup_dir, 0o755);
    for (const n of fs.readdirSync(extra7)) fs.rmSync(path.join(extra7, n), { recursive: true, force: true });
    fs.chmodSync(extra7, 0o777);
    op7.status = 'in_progress';
    op7.phase = 'swapping';
    fs.writeFileSync(r7.json.op_file, JSON.stringify(op7, null, 2) + '\n');
    // Host-side inspectPendingHostRestoreOps must refuse resume & put-back when depth-0 empty dir mode drifted
    const pend7 = inspectPendingHostRestoreOps(h7.paths, { includePaths: true, env: h7.env });
    expect(pend7.length).toBe(1);
    expect(pend7[0].can_resume).toBe(false);
    expect(pend7[0].can_putback).toBe(false);
    // Embedded inspect must also refuse
    const emb7 = JSON.parse(runHelper7(['inspect', r7.json.op_file]).stdout);
    expect(emb7.canResume).toBe(false);
    expect(emb7.canPutback).toBe(false);
    // Undo path with drifted empty depth-0 dir must also return unknown
    op7.status = 'undo_in_progress';
    op7.phase = 'undo_swapping';
    op7.installed_digest = op7.expected_installed_digest;
    fs.writeFileSync(r7.json.op_file, JSON.stringify(op7, null, 2) + '\n');
    const embUndo7 = JSON.parse(runHelper7(['undo-inspect', r7.json.op_file]).stdout);
    expect(embUndo7.action).toBe('unknown');
    // Item 14: swap-in-place-checked refuses when live depth-0 folder holds an unrecognized file
    fs.chmodSync(extra7, 0o755);
    fs.writeFileSync(path.join(extra7, 'rogue.txt'), 'unrecognized concurrent file\n');
    const srcMoveDir = testDir('p3-checked-src');
    writeSkill(srcMoveDir, 'd0-sk', 'Replacement.\n');
    const swapRefused = runHelper7(['swap-in-place-checked', r7.json.op_file, extra7, srcMoveDir, '', '', 'resume', '0']);
    expect(swapRefused.status).not.toBe(0);
    expect(swapRefused.stderr).toContain('refusing to delete unrecognized contents');
    expect(fs.existsSync(path.join(extra7, 'rogue.txt'))).toBe(true);

    // 2) Item 8: live-only regular file carrying special mode bits (0o2755) is refused by restore
    const h8 = makeHost('p3-special-bits');
    const sk8 = path.join(h8.wsMain, 'skills', 'spec-sk');
    writeSkill(sk8, 'spec-sk', 'Special v1.\n');
    setPastTimes(sk8);
    const v8 = mineJson(h8.env, 'save').json.host.commit;
    writeSkill(sk8, 'spec-sk', 'Special v2.\n', { 'live-only.bin': 'payload\n' });
    fs.chmodSync(path.join(sk8, 'live-only.bin'), 0o2755);
    setPastTimes(sk8);
    const r8 = mineJson(h8.env, 'restore', 'host/workspace-1/spec-sk', v8);
    expect(r8.status).not.toBe(0);
    expect(r8.error.code).toBe('GSKILLS_MINE_ADMISSION');
    expect(r8.error.message).toContain('special permission bits');

    // 3) Item 9: verifyRelativeExtraRootLive refuses a quarantined relative extraDir candidate
    const relRoot9 = testDir('p3-rel-quar');
    const relDir9 = path.join(relRoot9, 'gw', 'rel-pack');
    writeSkill(path.join(relDir9, 'q-sk'), 'q-sk', 'Q v1.\n');
    setPastTimes(path.join(relDir9, 'q-sk'));
    const h9 = makeHost('p3-quar');
    const cfg9 = readJson(h9.configPath);
    cfg9.skills = { load: { extraDirs: ['rel-pack'] } };
    fs.writeFileSync(h9.configPath, JSON.stringify(cfg9, null, 2));
    fs.writeFileSync(path.join(h9.root, 'extra-dirs.json'), JSON.stringify(['rel-pack']));
    const meta9 = readJson(path.join(h9.root, 'oc-meta.json'));
    meta9.gatewaySkills = [{ name: 'q-sk', source: 'openclaw-extra', filePath: path.join(relDir9, 'q-sk', 'SKILL.md') }];
    fs.writeFileSync(path.join(h9.root, 'oc-meta.json'), JSON.stringify(meta9, null, 2));
    expect(mineJson(h9.env, 'host', 'refresh').status).toBe(0);
    const s9 = mineJson(h9.env, 'save');
    expect(s9.status).toBe(0);
    const v9 = s9.json.host.commit;
    // Now make openclaw skills list fail (inventoryFailed = true) so relative extra candidate is quarantined
    const origSkillsShim = fs.readFileSync(path.join(h9.root, 'skills-shim.mjs'), 'utf8');
    fs.writeFileSync(path.join(h9.root, 'skills-shim.mjs'), 'console.error("skills list fail"); process.exit(1);\n');
    const r9 = mineJson(h9.env, 'restore', 'host/extra-1/q-sk', v9);
    fs.writeFileSync(path.join(h9.root, 'skills-shim.mjs'), origSkillsShim);
    expect(r9.status).not.toBe(0);
    expect(r9.error.code).toBe('GSKILLS_MINE_HOST_ROOTS_STALE');
    expect(r9.error.message).toContain('quarantined');

    // 4) Item 10: keep-local rebinding a legacy unbound host/extra-1/_root writes is_root_skill and Host-Root-Skills trailer even when bytes are unchanged
    const extra10 = testDir('p3-rebind');
    const h10 = makeHost('p3-kl-rebind', { extraDirs: [extra10] });
    const privMail10 = ['sec', 'rebind-test.example'].join('@');
    writeSkill(extra10, 'rebind-d0', 'Contact ' + privMail10 + ' for access.\n');
    setPastTimes(extra10);
    // First keep-local cleanly saves it
    const kl10a = mineJson(h10.env, 'keep-local', 'host/extra-1/_root');
    expect(kl10a.status, kl10a.stderr).toBe(0);
    // Simulate a legacy unbound keep-local record (missing is_root_skill in both host-keep-local.json and HOST_RECORDS)
    const klDoc10 = readJson(hostKeepLocalFile(h10.paths));
    delete klDoc10.skills['host/extra-1/_root'].is_root_skill;
    fs.writeFileSync(hostKeepLocalFile(h10.paths), JSON.stringify(klDoc10, null, 2));
    const recJson10 = JSON.parse(git(h10.paths.mine, 'show', HOST_RECORDS + ':records.json'));
    delete recJson10.skills['host/extra-1/_root'].is_root_skill;
    const legacyBlob10 = spawnSync('git', ['-C', h10.paths.mine, 'hash-object', '-w', '--stdin'], { input: JSON.stringify(recJson10, null, 2) + '\n', encoding: 'utf8' }).stdout.trim();
    const legacyTree10 = spawnSync('git', ['-C', h10.paths.mine, 'mktree'], { input: '100644 blob ' + legacyBlob10 + '\trecords.json\n', encoding: 'utf8' }).stdout.trim();
    const oldRecParent10 = git(h10.paths.mine, 'rev-parse', HOST_RECORDS).trim();
    const legacyRecCommit10 = spawnSync('git', ['-C', h10.paths.mine, 'commit-tree', legacyTree10, '-p', oldRecParent10, '-m', 'legacy records without is_root_skill'], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 't@example.com' } }).stdout.trim();
    git(h10.paths.mine, 'update-ref', HOST_RECORDS, legacyRecCommit10);
    const headBefore10 = git(h10.paths.mine, 'rev-parse', HOST_REF).trim();
    // Re-running keep-local with identical bytes must update the entry AND record the Host-Root-Skills trailer
    const kl10b = mineJson(h10.env, 'keep-local', 'host/extra-1/_root');
    expect(kl10b.status, kl10b.stderr).toBe(0);
    const klDoc10After = readJson(hostKeepLocalFile(h10.paths));
    expect(klDoc10After.skills['host/extra-1/_root'].is_root_skill).toBe(true);
    const headAfter10 = git(h10.paths.mine, 'rev-parse', HOST_REF).trim();
    expect(headAfter10).not.toBe(headBefore10);
    const commitMsg10 = git(h10.paths.mine, 'log', '-1', '--format=%B', HOST_REF);
    expect(commitMsg10).toContain('Host-Root-Skills: host/extra-1/_root');

    // 5) Item 12: nested .venv / .cache / __pycache__ require same-site satisfiers (root dep dir does not satisfy nested site and vice versa)
    const h12 = makeHost('p3-dep-site');
    const sk12 = path.join(h12.wsMain, 'skills', 'py-nested');
    writeSkill(sk12, 'py-nested', 'Py v1.\n', {
      'sub/pyproject.toml': '[project]\nname = "sub"\ndependencies = ["requests"]\n',
      'sub/run.sh': '#!/bin/sh\ncat ./.cache/data\n',
      'root.sh': '#!/bin/sh\n.venv/bin/python -V\n',
    });
    // Live only has root .cache and root .venv? Wait: test root .venv NOT satisfying sub/pyproject.toml AND root .cache NOT satisfying sub/.cache!
    fs.mkdirSync(path.join(sk12, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(sk12, '.venv', 'bin', 'python'), '#!/bin/sh\n');
    fs.mkdirSync(path.join(sk12, '.cache'), { recursive: true });
    fs.writeFileSync(path.join(sk12, '.cache', 'data'), 'x\n');
    setPastTimes(sk12);
    const v12a = mineJson(h12.env, 'save').json.host.commit;
    writeSkill(sk12, 'py-nested', 'Py v2.\n', {
      'sub/pyproject.toml': '[project]\nname = "sub"\ndependencies = ["requests"]\n',
      'sub/run.sh': '#!/bin/sh\ncat ./.cache/data\n',
      'root.sh': '#!/bin/sh\n.venv/bin/python -V\n',
    });
    setPastTimes(sk12);
    expect(mineJson(h12.env, 'save').status).toBe(0);
    const r12 = mineJson(h12.env, 'restore', 'host/workspace-1/py-nested', v12a);
    expect(r12.status, r12.stderr).toBe(0);
    const missing12 = (r12.json.missing_dependency_dirs ?? []).map((d) => d.dir);
    expect(missing12).toContain('sub/.venv');
    expect(missing12).toContain('sub/.cache');
    // Conversely, when only sub/.venv exists (not root .venv), root.sh's .venv must be flagged missing!
    fs.rmSync(path.join(sk12, '.venv'), { recursive: true, force: true });
    fs.mkdirSync(path.join(sk12, 'sub', '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(sk12, 'sub', '.venv', 'bin', 'python'), '#!/bin/sh\n');
    const r12b = mineJson(h12.env, 'restore', 'host/workspace-1/py-nested', v12a);
    expect(r12b.status, r12b.stderr).toBe(0);
    const missing12b = (r12b.json.missing_dependency_dirs ?? []).map((d) => d.dir);
    expect(missing12b).toContain('.venv');
    expect(missing12b).not.toContain('sub/.venv');

    // 6) Item 13: park_conflict reason omits old_park_dir path when includePaths: false
    const priv13 = ['ops13', 'park-secret.example'].join('@');
    const h13 = makeHost('p3-park-redact', { homeSubdir: 'home-' + priv13 });
    const sk13 = path.join(h13.wsMain, 'skills', 'pk-sk');
    writeSkill(sk13, 'pk-sk', 'Park v1.\n');
    setPastTimes(sk13);
    const v13 = mineJson(h13.env, 'save').json.host.commit;
    writeSkill(sk13, 'pk-sk', 'Park v2.\n');
    setPastTimes(sk13);
    expect(mineJson(h13.env, 'save').status).toBe(0);
    const r13 = mineJson(h13.env, 'restore', 'host/workspace-1/pk-sk', v13);
    expect(r13.status, r13.stderr).toBe(0);
    const op13 = readJson(r13.json.op_file);
    op13.status = 'in_progress';
    op13.phase = 'park_conflict';
    fs.mkdirSync(op13.old_park_dir, { recursive: true });
    fs.writeFileSync(path.join(op13.old_park_dir, 'unexpected.txt'), 'conflict\n');
    fs.writeFileSync(r13.json.op_file, JSON.stringify(op13, null, 2) + '\n');
    const pendRedacted13 = inspectPendingHostRestoreOps(h13.paths, { includePaths: false, env: h13.env });
    expect(pendRedacted13.length).toBe(1);
    expect(pendRedacted13[0].reason).not.toContain(priv13);
    expect(pendRedacted13[0].reason).not.toContain(op13.old_park_dir);
    expect(pendRedacted13[0].reason).toContain('Parked copy holds unexpected contents');

    // 7) Item 15: restore refuses a live target owning a .git repo with GSKILLS_MINE_HOST_OWN_GIT
    const h15 = makeHost('p3-own-git');
    const sk15 = path.join(h15.wsMain, 'skills', 'git-sk');
    writeSkill(sk15, 'git-sk', 'Before git.\n');
    setPastTimes(sk15);
    const v15 = mineJson(h15.env, 'save').json.host.commit;
    // Turn live target into a git repo after v15 was saved
    fs.mkdirSync(path.join(sk15, '.git'), { recursive: true });
    fs.writeFileSync(path.join(sk15, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const r15 = mineJson(h15.env, 'restore', 'host/workspace-1/git-sk', v15);
    expect(r15.status).not.toBe(0);
    expect(r15.error.code).toBe('GSKILLS_MINE_HOST_OWN_GIT');

    // 8) Pass 1 hardening: depth-0 swap-in-place-checked preserves an unbacked concurrent edit landing right before clear (via preload hook)
    const hConc = testDir('p3-d0-conc');
    const concPreload = path.join(hConc, 'conc-hook.cjs');
    const concTarget = extra7;
    // Restore extra7 to match backup_dir (known content), then mutate extra.txt right on the first renameSync into .gskills-clear-verify-
    fs.rmSync(path.join(concTarget, 'rogue.txt'), { force: true });
    for (const n of fs.readdirSync(op7.backup_dir)) fs.cpSync(path.join(op7.backup_dir, n), path.join(concTarget, n), { recursive: true });
    fs.chmodSync(concTarget, 0o755);
    fs.writeFileSync(concPreload, [
      "const fs = require('node:fs');",
      "const origRename = fs.renameSync.bind(fs);",
      "let fired = false;",
      "fs.renameSync = (a, b) => {",
      "  if (!fired && String(b).includes('.gskills-clear-verify-') && String(a).endsWith('extra.txt')) {",
      "    fired = true;",
      "    fs.writeFileSync(a, 'UNBACKED CONCURRENT USER EDIT\\n');",
      "  }",
      "  return origRename(a, b);",
      "};",
    ].join('\n'));
    const concRun = spawnSync(
      process.execPath,
      ['--preload', concPreload, '-e', helperSrc7, 'swap-in-place-checked', r7.json.op_file, concTarget, srcMoveDir, '', '', 'resume', '0'],
      { encoding: 'utf8', env: { ...process.env, GSKILLS_DIGEST_VERSION: '2' } },
    );
    expect(concRun.status).not.toBe(0);
    expect(concRun.stderr).toContain('preserved without deletion');
    expect(fs.readFileSync(path.join(concTarget, 'extra.txt'), 'utf8')).toBe('UNBACKED CONCURRENT USER EDIT\n');

    // 8) Pass 2 hardening:
    // (a) Rollback conflict does not overwrite newly created concurrent file and keeps clear_verify_dir journaled so recover/inspect refuse automatic recovery
    const concTarget2 = op7.live_path;
    for (const n of fs.readdirSync(op7.backup_dir)) fs.cpSync(path.join(op7.backup_dir, n), path.join(concTarget2, n), { recursive: true, force: true });
    fs.chmodSync(concTarget2, 0o755);
    const concPreload2 = path.join(path.dirname(r7.json.putback_script), 'preload-conc-conflict.cjs');
    fs.writeFileSync(concPreload2, [
      "const fs = require('node:fs');",
      "const origRename = fs.renameSync.bind(fs);",
      "let fired = false;",
      "fs.renameSync = (a, b) => {",
      "  if (!fired && String(b).includes('.gskills-clear-verify-') && String(a).endsWith('extra.txt')) {",
      "    fired = true;",
      "    fs.writeFileSync(a, 'MUTATED BEFORE MOVE\\n');",
      "    const r = origRename(a, b);",
      "    fs.writeFileSync(a, 'NEW CONCURRENT EDITOR SAVE\\n');",
      "    return r;",
      "  }",
      "  return origRename(a, b);",
      "};",
    ].join('\n'));
    const concRun2 = spawnSync(
      process.execPath,
      ['--preload', concPreload2, '-e', helperSrc7, 'swap-in-place-checked', r7.json.op_file, concTarget2, srcMoveDir, '', '', 'resume', '0'],
      { encoding: 'utf8', env: { ...process.env, GSKILLS_DIGEST_VERSION: '2' } },
    );
    expect(concRun2.status).not.toBe(0);
    expect(fs.readFileSync(path.join(concTarget2, 'extra.txt'), 'utf8'), concRun2.stderr).toBe('NEW CONCURRENT EDITOR SAVE\n');
    const opAfterConflict = readJson(r7.json.op_file);
    expect(typeof opAfterConflict.clear_verify_dir).toBe('string');
    expect(fs.readFileSync(path.join(opAfterConflict.clear_verify_dir, 'extra.txt'), 'utf8')).toBe('MUTATED BEFORE MOVE\n');
    fs.rmSync(path.join(concTarget2, 'extra.txt'), { force: true });
    fs.rmSync(path.join(concTarget2, 'SKILL.md'), { force: true });
    const recBlocked = mineJson(h7.env, 'host', 'recover');
    expect(recBlocked.json.pending[0].state).toBe('unknown');
    expect(recBlocked.json.pending[0].can_resume).toBe(false);
    expect(recBlocked.json.pending[0].can_putback).toBe(false);
    expect(recBlocked.json.pending[0].reason).toContain('Unverified entries retained');
    const inspBlocked = spawnSync(
      process.execPath,
      ['-e', helperSrc7, 'inspect', r7.json.op_file],
      { encoding: 'utf8', env: { ...process.env, GSKILLS_DIGEST_VERSION: '2' } },
    );
    expect(inspBlocked.status).toBe(0);
    expect(JSON.parse(inspBlocked.stdout).verdict).toBe('unknown');
    fs.rmSync(path.dirname(opAfterConflict.clear_verify_dir), { recursive: true, force: true });
    fs.writeFileSync(r7.json.op_file, JSON.stringify({ ...opAfterConflict, clear_verify_dir: null }, null, 2) + '\n');
    const placeRacePreload = path.join(path.dirname(r7.json.putback_script), 'preload-place-race.cjs');
    fs.writeFileSync(placeRacePreload, [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const origReaddir = fs.readdirSync.bind(fs);",
      "let armed = false;",
      "fs.readdirSync = (p, opts) => {",
      "  const out = origReaddir(p, opts);",
      "  if (!armed && String(p) === " + JSON.stringify(srcMoveDir) + ") {",
      "    armed = true;",
      "    fs.writeFileSync(path.join(" + JSON.stringify(concTarget2) + ", 'SKILL.md'), 'CONCURRENT EDITOR SAVE DURING PLACEMENT\\n');",
      "  }",
      "  return out;",
      "};",
    ].join('\n'));
    const placeMoveRace = spawnSync(
      process.execPath,
      ['--preload', placeRacePreload, '-e', helperSrc7, 'swap-in-place-checked', r7.json.op_file, concTarget2, srcMoveDir, '', '', 'empty', '0'],
      { encoding: 'utf8', env: { ...process.env, GSKILLS_DIGEST_VERSION: '2' } },
    );
    expect(placeMoveRace.status).not.toBe(0);
    expect(placeMoveRace.stderr).toContain('refused overwriting concurrent entry');
    expect(fs.readFileSync(path.join(concTarget2, 'SKILL.md'), 'utf8')).toBe('CONCURRENT EDITOR SAVE DURING PLACEMENT\n');
    expect(fs.existsSync(path.join(srcMoveDir, 'SKILL.md'))).toBe(true);
    fs.rmSync(path.join(concTarget2, 'SKILL.md'), { force: true });
    const placeCopyRace = spawnSync(
      process.execPath,
      ['--preload', placeRacePreload, '-e', helperSrc7, 'copy-in-place-checked', r7.json.op_file, concTarget2, srcMoveDir, '', '', 'empty', '0'],
      { encoding: 'utf8', env: { ...process.env, GSKILLS_DIGEST_VERSION: '2' } },
    );
    expect(placeCopyRace.status).not.toBe(0);
    expect(placeCopyRace.stderr).toContain('refused overwriting concurrent entry');
    expect(fs.readFileSync(path.join(concTarget2, 'SKILL.md'), 'utf8')).toBe('CONCURRENT EDITOR SAVE DURING PLACEMENT\n');

    // (b) detectNeededDependencyDirs: root-invoked nested script with ./.venv uses root .venv, and ../.venv + ../.cache resolve to root
    const hDep2 = makeHost('p2-dep-invocation');
    const skInv = path.join(hDep2.wsMain, 'skills', 'inv-skill');
    writeSkill(skInv, 'inv-skill', 'Run sh tools/run.sh from the skill root.\n', {
      'tools/run.sh': '#!/bin/sh\n./.venv/bin/python -V\n',
    });
    fs.mkdirSync(path.join(skInv, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(skInv, '.venv', 'bin', 'python'), '#!/bin/sh\n');
    setPastTimes(skInv);
    const vInv1 = mineJson(hDep2.env, 'save').json.host.commit;
    writeSkill(skInv, 'inv-skill', 'Run sh tools/run.sh from the skill root (v2).\n', {
      'tools/run.sh': '#!/bin/sh\n./.venv/bin/python -V\n',
    });
    setPastTimes(skInv);
    expect(mineJson(hDep2.env, 'save').status).toBe(0);
    const rInvReady = mineJson(hDep2.env, 'restore', 'host/workspace-1/inv-skill', vInv1);
    expect(rInvReady.status, rInvReady.stderr).toBe(0);
    expect(rInvReady.json.post_putback_status).toBe('ready');
    expect(rInvReady.json.missing_dependency_dirs).toEqual([]);
    fs.rmSync(path.join(skInv, '.venv'), { recursive: true, force: true });
    fs.mkdirSync(path.join(skInv, 'tools', '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(skInv, 'tools', '.venv', 'bin', 'python'), '#!/bin/sh\n');
    const rInvMiss = mineJson(hDep2.env, 'restore', 'host/workspace-1/inv-skill', vInv1);
    expect(rInvMiss.status, rInvMiss.stderr).toBe(0);
    expect(rInvMiss.json.post_putback_status).toBe('archive-only');
    expect((rInvMiss.json.missing_dependency_dirs ?? []).map((d) => d.dir)).toContain('.venv');

    const skUp = path.join(hDep2.wsMain, 'skills', 'up-skill');
    writeSkill(skUp, 'up-skill', 'Parent relative v1.\n', {
      'scripts/run.sh': '#!/bin/sh\n../.venv/bin/python x.py\ncat ../.cache/data\n',
    });
    setPastTimes(skUp);
    const vUp1 = mineJson(hDep2.env, 'save').json.host.commit;
    writeSkill(skUp, 'up-skill', 'Parent relative v2.\n', {
      'scripts/run.sh': '#!/bin/sh\n../.venv/bin/python x.py\ncat ../.cache/data\n',
    });
    setPastTimes(skUp);
    expect(mineJson(hDep2.env, 'save').status).toBe(0);
    const rUpMiss = mineJson(hDep2.env, 'restore', 'host/workspace-1/up-skill', vUp1);
    expect(rUpMiss.status, rUpMiss.stderr).toBe(0);
    expect(rUpMiss.json.post_putback_status).toBe('archive-only');
    const upMissing = (rUpMiss.json.missing_dependency_dirs ?? []).map((d) => d.dir);
    expect(upMissing).toContain('.venv');
    expect(upMissing).toContain('.cache');
    fs.mkdirSync(path.join(skUp, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(skUp, '.venv', 'bin', 'python'), '#!/bin/sh\n');
    fs.mkdirSync(path.join(skUp, '.cache'), { recursive: true });
    fs.writeFileSync(path.join(skUp, '.cache', 'data'), 'ok\n');
    const rUpReady = mineJson(hDep2.env, 'restore', 'host/workspace-1/up-skill', vUp1);
    expect(rUpReady.status, rUpReady.stderr).toBe(0);
    expect(rUpReady.json.post_putback_status).toBe('ready');
  });

  test('Stage 2 PR 12b-1.3: safe clear-verify wrapper rmdir, PARKED_SKILL_MD inside stage_inside_root clearDir, and relative restore refusal on skills info failure', () => {
    // 1) Item 2a + 2b: safe .gskills-clear-verify-* cleanup preserves operator-moved file in wrapper,
    //    and stage_inside_root hides SKILL.md as PARKED_SKILL_MD inside clearDir.
    const clearParentRoot = testDir('f12b13-clear-parent');
    const roParent = path.join(clearParentRoot, 'ro-parent');
    const depth0Dir = path.join(roParent, 'd0-skill');
    writeSkill(depth0Dir, 'd0-skill', 'Version 1 body.\n', { 'extra.txt': 'v1-extra\n' });
    setPastTimes(depth0Dir);
    const hClear = makeHost('f12b13-clear-safe', { extraDirs: [depth0Dir] });
    const v1 = mineJson(hClear.env, 'save').json.host.commit;
    writeSkill(depth0Dir, 'd0-skill', 'Version 2 body.\n', { 'extra.txt': 'v2-extra\n' });
    setPastTimes(depth0Dir);
    expect(mineJson(hClear.env, 'save').status).toBe(0);
    const d0Label = readJson(hostRootsFile(hClear.paths)).roots.find((r) => r.path === depth0Dir).label;

    // Make parent read-only so stage_inside_root is forced true
    fs.chmodSync(roParent, 0o500);
    try {
      const rest = mineJson(hClear.env, 'restore', 'host/' + d0Label + '/_root', v1);
      expect(rest.status, rest.stderr).toBe(0);
      const op = readJson(rest.json.op_file);
      expect(op.stage_inside_root).toBe(true);
      const pbText = fs.readFileSync(rest.json.putback_script, 'utf8');
      const helperMatch = pbText.match(/"\$RUNTIME" -e '([\s\S]+?)' "\$@"/);
      expect(helperMatch).not.toBeNull();
      const helperSrc = helperMatch[1].replace(/'\\''/g, "'");

      // Prepare backup_dir matching live v2 so verifyAndClearDepth0Target accepts live as known
      fs.mkdirSync(op.backup_dir, { recursive: true });
      for (const n of ['SKILL.md', 'extra.txt']) {
        fs.copyFileSync(path.join(depth0Dir, n), path.join(op.backup_dir, n));
      }
      fs.chmodSync(op.backup_dir, fs.statSync(depth0Dir).mode & 0o7777);
      fs.mkdirSync(op.op_temp_dir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(op.stage_dir, { recursive: true, mode: 0o700 });
      for (const n of fs.readdirSync(rest.json.archive_dir)) {
        fs.copyFileSync(path.join(rest.json.archive_dir, n), path.join(op.stage_dir, n));
      }
      fs.chmodSync(op.stage_dir, fs.statSync(depth0Dir).mode & 0o7777);
      const excludeTop = path.basename(op.op_temp_dir);

      // (a) Simulate an operator who followed the recovery message and moved an unrecognized file
      //     out of moved/ one level up into .gskills-clear-verify-prev/operator-saved.txt.
      const prevWrap = path.join(op.op_temp_dir, '.gskills-clear-verify-prev');
      const prevMoved = path.join(prevWrap, 'moved');
      fs.mkdirSync(prevMoved, { recursive: true, mode: 0o700 });
      const opSavedFile = path.join(prevWrap, 'operator-saved.txt');
      fs.writeFileSync(opSavedFile, 'KEEP THIS OPERATOR FILE\n');
      const opWithPrev = { ...op, clear_verify_dir: prevMoved };
      fs.writeFileSync(rest.json.op_file, JSON.stringify(opWithPrev, null, 2));

      // Run swap-in-place-checked: prevMoved (empty) is verified and deleted, wrapper stays because of operator-saved.txt!
      const swapOk = spawnSync(
        process.execPath,
        ['-e', helperSrc, 'swap-in-place-checked', rest.json.op_file, depth0Dir, op.stage_dir, '', excludeTop, 'resume', '0'],
        { encoding: 'utf8', env: { ...process.env, GSKILLS_DIGEST_VERSION: '2' } },
      );
      expect(swapOk.status, swapOk.stderr).toBe(0);
      expect(fs.existsSync(prevMoved)).toBe(false);
      expect(fs.readFileSync(opSavedFile, 'utf8')).toBe('KEEP THIS OPERATOR FILE\n');

      // Clean up the operator file, restore v2 live + fresh empty wrapper, verify empty wrapper IS rmdir'd
      fs.rmSync(prevWrap, { recursive: true, force: true });
      const emptyWrap = path.join(op.op_temp_dir, '.gskills-clear-verify-empty');
      const emptyMoved = path.join(emptyWrap, 'moved');
      fs.mkdirSync(emptyMoved, { recursive: true, mode: 0o700 });
      for (const n of ['SKILL.md', 'extra.txt']) {
        fs.copyFileSync(path.join(op.backup_dir, n), path.join(depth0Dir, n));
      }
      fs.mkdirSync(op.stage_dir, { recursive: true, mode: 0o700 });
      for (const n of fs.readdirSync(rest.json.archive_dir)) {
        fs.copyFileSync(path.join(rest.json.archive_dir, n), path.join(op.stage_dir, n));
      }
      fs.chmodSync(op.stage_dir, fs.statSync(depth0Dir).mode & 0o7777);
      fs.writeFileSync(rest.json.op_file, JSON.stringify({ ...op, clear_verify_dir: emptyMoved }, null, 2));
      const swapEmpty = spawnSync(
        process.execPath,
        ['-e', helperSrc, 'swap-in-place-checked', rest.json.op_file, depth0Dir, op.stage_dir, '', excludeTop, 'resume', '0'],
        { encoding: 'utf8', env: { ...process.env, GSKILLS_DIGEST_VERSION: '2' } },
      );
      expect(swapEmpty.status, swapEmpty.stderr).toBe(0);
      expect(fs.existsSync(emptyWrap)).toBe(false);

      // (b) Opus PARKED_SKILL_MD note: when stage_inside_root is true and clearDir is retained on conflict,
      //     clearDir holds PARKED_SKILL_MD and NEVER a live SKILL.md inside the root!
      for (const n of ['SKILL.md', 'extra.txt']) {
        fs.copyFileSync(path.join(op.backup_dir, n), path.join(depth0Dir, n));
      }
      fs.mkdirSync(op.stage_dir, { recursive: true, mode: 0o700 });
      for (const n of fs.readdirSync(rest.json.archive_dir)) {
        fs.copyFileSync(path.join(rest.json.archive_dir, n), path.join(op.stage_dir, n));
      }
      fs.chmodSync(op.stage_dir, fs.statSync(depth0Dir).mode & 0o7777);
      fs.writeFileSync(rest.json.op_file, JSON.stringify({ ...op, clear_verify_dir: null }, null, 2));
      const parkedPreload = path.join(hClear.root, 'parked-clear-hook.cjs');
      fs.writeFileSync(parkedPreload, [
        "const fs = require('node:fs');",
        "const origRename = fs.renameSync.bind(fs);",
        "let fired = false;",
        "fs.renameSync = (a, b) => {",
        "  if (!fired && String(b).includes('.gskills-clear-verify-') && String(a).endsWith('SKILL.md')) {",
        "    fired = true;",
        "    fs.writeFileSync(a, 'MUTATED SKILL BEFORE MOVE\\n');",
        "    const r = origRename(a, b);",
        "    fs.writeFileSync(a, 'CONCURRENT NEW LIVE SKILL\\n');",
        "    return r;",
        "  }",
        "  return origRename(a, b);",
        "};",
      ].join('\n'));
      const retainedRun = spawnSync(
        process.execPath,
        ['--preload', parkedPreload, '-e', helperSrc, 'swap-in-place-checked', rest.json.op_file, depth0Dir, op.stage_dir, '', excludeTop, 'resume', '0'],
        { encoding: 'utf8', env: { ...process.env, GSKILLS_DIGEST_VERSION: '2' } },
      );
      expect(retainedRun.status).not.toBe(0);
      const opRetained = readJson(rest.json.op_file);
      expect(typeof opRetained.clear_verify_dir).toBe('string');
      expect(fs.existsSync(path.join(opRetained.clear_verify_dir, 'SKILL.md'))).toBe(false);
      expect(fs.readFileSync(path.join(opRetained.clear_verify_dir, PARKED_SKILL_MD), 'utf8')).toBe('MUTATED SKILL BEFORE MOVE\n');
      expect(fs.readFileSync(path.join(depth0Dir, 'SKILL.md'), 'utf8')).toBe('CONCURRENT NEW LIVE SKILL\n');

      // (c) Red-team #1: an unrecognized concurrent file written inside moved/ fails verification;
      //     rollback returns moved[] entries and uses nonrecursive rmdir so the unrecognized file
      //     is retained (never recursively deleted) with clear_verify_dir preserved in the op journal.
      fs.rmSync(path.dirname(opRetained.clear_verify_dir), { recursive: true, force: true });
      for (const n of ['SKILL.md', 'extra.txt']) {
        fs.copyFileSync(path.join(op.backup_dir, n), path.join(depth0Dir, n));
      }
      fs.writeFileSync(rest.json.op_file, JSON.stringify({ ...op, clear_verify_dir: null }, null, 2));
      const strangerPreload = path.join(hClear.root, 'stranger-in-moved-hook.cjs');
      fs.writeFileSync(strangerPreload, [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const origRename = fs.renameSync.bind(fs);",
        "let injected = false;",
        "fs.renameSync = (a, b) => {",
        "  const r = origRename(a, b);",
        "  if (!injected && String(b).includes('.gskills-clear-verify-') && String(a).endsWith('extra.txt')) {",
        "    injected = true;",
        "    fs.writeFileSync(path.join(path.dirname(b), 'stranger.txt'), 'DO NOT DELETE ME\\n');",
        "  }",
        "  return r;",
        "};",
      ].join('\n'));
      const strangerRun = spawnSync(
        process.execPath,
        ['--preload', strangerPreload, '-e', helperSrc, 'swap-in-place-checked', rest.json.op_file, depth0Dir, op.stage_dir, '', excludeTop, 'resume', '0'],
        { encoding: 'utf8', env: { ...process.env, GSKILLS_DIGEST_VERSION: '2' } },
      );
      expect(strangerRun.status).not.toBe(0);
      const opStranger = readJson(rest.json.op_file);
      expect(typeof opStranger.clear_verify_dir).toBe('string');
      expect(strangerRun.stderr).toContain(opStranger.clear_verify_dir);
      expect(fs.readFileSync(path.join(opStranger.clear_verify_dir, 'stranger.txt'), 'utf8')).toBe('DO NOT DELETE ME\n');
      expect(fs.readFileSync(path.join(depth0Dir, 'extra.txt'), 'utf8')).toBe('v2-extra\n');

      // Also verify the move-error rollback path retains an unrecognized file inside moved/
      fs.rmSync(path.dirname(opStranger.clear_verify_dir), { recursive: true, force: true });
      fs.writeFileSync(rest.json.op_file, JSON.stringify({ ...op, clear_verify_dir: null }, null, 2));
      const failMovePreload = path.join(hClear.root, 'fail-move-stranger-hook.cjs');
      fs.writeFileSync(failMovePreload, [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const origRename = fs.renameSync.bind(fs);",
        "let step = 0;",
        "fs.renameSync = (a, b) => {",
        "  if (String(b).includes('.gskills-clear-verify-')) {",
        "    step++;",
        "    if (step === 1) {",
        "      const r = origRename(a, b);",
        "      fs.writeFileSync(path.join(path.dirname(b), 'stranger-err.txt'), 'KEEP ON MOVE ERROR\\n');",
        "      return r;",
        "    }",
        "    const err = new Error('simulated rename failure');",
        "    err.code = 'EIO';",
        "    throw err;",
        "  }",
        "  return origRename(a, b);",
        "};",
      ].join('\n'));
      const failMoveRun = spawnSync(
        process.execPath,
        ['--preload', failMovePreload, '-e', helperSrc, 'swap-in-place-checked', rest.json.op_file, depth0Dir, op.stage_dir, '', excludeTop, 'resume', '0'],
        { encoding: 'utf8', env: { ...process.env, GSKILLS_DIGEST_VERSION: '2' } },
      );
      expect(failMoveRun.status).not.toBe(0);
      const opFailMove = readJson(rest.json.op_file);
      expect(typeof opFailMove.clear_verify_dir).toBe('string');
      expect(failMoveRun.stderr).toContain(opFailMove.clear_verify_dir);
      expect(fs.readFileSync(path.join(opFailMove.clear_verify_dir, 'stranger-err.txt'), 'utf8')).toBe('KEEP ON MOVE ERROR\n');
      expect(fs.readFileSync(path.join(depth0Dir, 'SKILL.md'), 'utf8')).toContain('name: d0-skill');
    } finally {
      fs.chmodSync(roParent, 0o755);
    }

    // 2) Item 4 restore integration: verifyRelativeExtraRootLive refuses when late skills info probe fails
    const hRelLate = makeHost('f12b13-rel-late-fail');
    const relDirLate = path.join(hRelLate.root, 'gw-cwd', 'rel-late');
    writeSkill(path.join(relDirLate, 'rl-sk'), 'rl-sk', 'Relative late v1.\n');
    setPastTimes(relDirLate);
    const cfgRL = readJson(hRelLate.configPath);
    cfgRL.skills = { load: { extraDirs: ['rel-late'] } };
    fs.writeFileSync(hRelLate.configPath, JSON.stringify(cfgRL, null, 2));
    fs.writeFileSync(path.join(hRelLate.root, 'extra-dirs.json'), JSON.stringify(['rel-late']));
    const metaRLPath = path.join(hRelLate.root, 'oc-meta.json');
    const metaRL = readJson(metaRLPath);
    metaRL.gatewaySkills = [{ name: 'rl-sk', source: 'openclaw-extra', filePath: path.join(relDirLate, 'rl-sk', 'SKILL.md') }];
    fs.writeFileSync(metaRLPath, JSON.stringify(metaRL, null, 2));
    expect(mineJson(hRelLate.env, 'host', 'refresh').status).toBe(0);
    const vRL1 = mineJson(hRelLate.env, 'save').json.host.commit;
    writeSkill(path.join(relDirLate, 'rl-sk'), 'rl-sk', 'Relative late v2.\n');
    setPastTimes(relDirLate);
    expect(mineJson(hRelLate.env, 'save').status).toBe(0);
    const rlLabel = readJson(hostRootsFile(hRelLate.paths)).roots.find((r) => r.path === relDirLate).label;
    // Now make skills list return an unowned openclaw-extra whose skills info fails (inventory_failed = true)
    const metaRLFail = readJson(metaRLPath);
    metaRLFail.skillsByAgent = { main: [{ name: 'broken-extra-probe', source: 'openclaw-extra' }] };
    fs.writeFileSync(metaRLPath, JSON.stringify(metaRLFail, null, 2));
    const rRLBlocked = mineJson(hRelLate.env, 'restore', 'host/' + rlLabel + '/rl-sk', vRL1);
    expect(rRLBlocked.status).not.toBe(0);
    expect(rRLBlocked.error.code).toBe('GSKILLS_MINE_HOST_ROOTS_STALE');
    expect(rRLBlocked.error.message).toContain('quarantined');

    // 3) Restore refuses to replace a live extra-root skill containing a dynamically excluded
    //    descendant directory (e.g. workshop-skills/ with assets and no SKILL.md) omitted by save.
    const extraExcl = testDir('f12b13-restore-excl-desc');
    writeSkill(path.join(extraExcl, 'parent-sk'), 'parent-sk', 'Parent v1.\n');
    setPastTimes(extraExcl);
    const hExclDesc = makeHost('f12b13-restore-excl-desc', { extraDirs: [extraExcl] });
    const vExcl1 = mineJson(hExclDesc.env, 'save').json.host.commit;
    const workshopAssets = path.join(extraExcl, 'parent-sk', 'workshop-skills');
    fs.mkdirSync(workshopAssets, { recursive: true });
    fs.writeFileSync(path.join(workshopAssets, 'asset.txt'), 'KEEP WORKSHOP ASSET\n');
    writeSkill(path.join(extraExcl, 'parent-sk'), 'parent-sk', 'Parent v2.\n');
    setPastTimes(extraExcl);
    expect(mineJson(hExclDesc.env, 'save').status).toBe(0);
    const rExclRefused = mineJson(hExclDesc.env, 'restore', 'host/extra-1/parent-sk', vExcl1);
    expect(rExclRefused.status).not.toBe(0);
    expect(rExclRefused.error.code).toBe('GSKILLS_USAGE');
    expect(rExclRefused.error.message).toContain('excluded OpenClaw folder');
    expect(fs.readFileSync(path.join(workshopAssets, 'asset.txt'), 'utf8')).toBe('KEEP WORKSHOP ASSET\n');


    // 4) Restore checks the excluded bases OpenClaw reports right now for a relative extraDirs root,
    //    not only the ones recorded in host-roots.json.
    const hRelFresh = makeHost('f12b13-rel-fresh-excl');
    const relDirFresh = path.join(hRelFresh.root, 'gw-cwd', 'rel-fresh');
    writeSkill(path.join(relDirFresh, 'rf-sk'), 'rf-sk', 'Relative fresh v1.\n');
    setPastTimes(relDirFresh);
    const cfgRF = readJson(hRelFresh.configPath);
    cfgRF.skills = { load: { extraDirs: ['rel-fresh'] } };
    fs.writeFileSync(hRelFresh.configPath, JSON.stringify(cfgRF, null, 2));
    fs.writeFileSync(path.join(hRelFresh.root, 'extra-dirs.json'), JSON.stringify(['rel-fresh']));
    const metaRFPath = path.join(hRelFresh.root, 'oc-meta.json');
    const metaRF = readJson(metaRFPath);
    metaRF.gatewaySkills = [{ name: 'rf-sk', source: 'openclaw-extra', filePath: path.join(relDirFresh, 'rf-sk', 'SKILL.md') }];
    fs.writeFileSync(metaRFPath, JSON.stringify(metaRF, null, 2));
    expect(mineJson(hRelFresh.env, 'host', 'refresh').status).toBe(0);
    const vRF1 = mineJson(hRelFresh.env, 'save').json.host.commit;
    writeSkill(path.join(relDirFresh, 'rf-sk'), 'rf-sk', 'Relative fresh v2.\n');
    setPastTimes(relDirFresh);
    expect(mineJson(hRelFresh.env, 'save').status).toBe(0);
    const rfLabel = readJson(hostRootsFile(hRelFresh.paths)).roots.find((r) => r.path === relDirFresh).label;
    const rfInner = path.join(relDirFresh, 'rf-sk', 'vendor-pack');
    fs.mkdirSync(rfInner, { recursive: true });
    fs.writeFileSync(path.join(rfInner, 'asset.txt'), 'KEEP BUNDLED ASSET\n');
    expect(readJson(hostRootsFile(hRelFresh.paths)).excluded_bases ?? []).not.toContain(fs.realpathSync(rfInner));
    const metaRFExcl = readJson(metaRFPath);
    metaRFExcl.skillsByAgent = { main: [{ name: 'vendor-pack', source: 'openclaw-bundled', bundled: true, baseDir: rfInner }] };
    fs.writeFileSync(metaRFPath, JSON.stringify(metaRFExcl, null, 2));
    const rRFRefused = mineJson(hRelFresh.env, 'restore', 'host/' + rfLabel + '/rf-sk', vRF1);
    expect(rRFRefused.status).not.toBe(0);
    expect(rRFRefused.error.code).toBe('GSKILLS_USAGE');
    expect(rRFRefused.error.message).toContain('excluded OpenClaw folder');
    expect(fs.readFileSync(path.join(rfInner, 'asset.txt'), 'utf8')).toBe('KEEP BUNDLED ASSET\n');  });
});
