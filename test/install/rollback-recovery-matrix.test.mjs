import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { classifyJournal, inspectJournal, Journal, rollback } from '../../lib/install/journal.mjs';
import { captureRollbackCleanup, runPostRollbackCleanup, takeLock } from '../../lib/install/main.mjs';
import { readSyncState } from '../../lib/install/sync-state.mjs';
import {
  OPENCLAW_PLUGIN_FILES,
  OPENCLAW_RESOLVER_PLUGIN_ID,
  rollbackOpenclawMetaSkillOp,
  rollbackOpenclawPluginDetachOp,
  rollbackOpenclawPluginOp,
} from '../../lib/install/openclaw-plugin.mjs';
import { gskillsPaths, pathDigest, readJson, sha256, writeJson } from '../../lib/install/util.mjs';
import { bun, gskills, install, jsonError, makeEnv, makeSource, manifestPath, REPO, run, shimBin, testDir } from './helpers.mjs';

const CLI = path.join(REPO, 'lib', 'install', 'cli.mjs');
const FLOOR = String(readJson(manifestPath()).requires.gbrain.version);

function makeMultiOpFixture(label, { includeHermes = false, includeUnhandled = false, preReleaseCommit = null, rolledCommit = null } = {}) {
  const root = testDir('rb-matrix-' + label);
  const env = makeEnv(root);
  const paths = gskillsPaths(env);
  const touchedFile = path.join(env.HOME, 'touched.txt');
  const createdFile = path.join(env.HOME, 'created-by-install.txt');
  const extA = path.join(env.HOME, 'pi', 'ext-a.js');
  const metaB = path.join(env.HOME, 'ws', 'meta-b.md');
  const backupDir = path.join(paths.journalDir, 'inst-matrix-1', 'backup');

  fs.mkdirSync(path.dirname(extA), { recursive: true });
  fs.mkdirSync(path.dirname(metaB), { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });

  const touchedBefore = 'touched-before-v1\n';
  const touchedAfter = 'touched-after-v2\n';
  const createdAfter = 'created-after-v2\n';
  const extABefore = 'ext-a-before\n';
  const extAAfter = 'ext-a-after\n';
  const metaBBefore = 'meta-b-before\n';
  const metaBAfter = 'meta-b-after\n';

  const backupTouched = path.join(backupDir, '0');
  fs.writeFileSync(backupTouched, touchedBefore);
  fs.writeFileSync(touchedFile, touchedAfter);
  fs.writeFileSync(createdFile, createdAfter);
  fs.writeFileSync(extA, extAAfter);
  fs.writeFileSync(metaB, metaBAfter);

  const touched = [
    { path: touchedFile, existed: true, backup: backupTouched, after: pathDigest(touchedFile) },
    { path: createdFile, existed: false, after: pathDigest(createdFile) },
  ];

  if (preReleaseCommit && rolledCommit) {
    const stateBefore = { schema_version: 1, level: 1, harnesses: {} };
    const stateAfter = { schema_version: 1, level: 2, harnesses: {} };
    const receiptBefore = { schema_version: 1, id: 'rcpt-old', source: { kind: 'release', tag: 'v1.0.1', commit: preReleaseCommit } };
    const receiptAfter = { schema_version: 1, id: 'rcpt-new', source: { kind: 'release', tag: 'v1.0.2', commit: rolledCommit } };
    const backupState = path.join(backupDir, 'state');
    const backupReceipt = path.join(backupDir, 'receipt');
    writeJson(backupState, stateBefore, 0o600);
    writeJson(backupReceipt, receiptBefore, 0o600);
    writeJson(paths.state, stateAfter, 0o600);
    writeJson(paths.receipt, receiptAfter, 0o600);
    touched.push(
      { path: paths.state, existed: true, backup: backupState, after: pathDigest(paths.state) },
      { path: paths.receipt, existed: true, backup: backupReceipt, after: pathDigest(paths.receipt) },
    );
  }

  const ops = [
    {
      id: 'op-later',
      kind: 'workspace_meta_skill',
      target: metaB,
      before: metaBBefore,
      before_sha256: sha256(metaBBefore),
      digest: sha256(metaBAfter),
      status: 'applied',
    },
    {
      id: 'op-first',
      kind: 'pi_extension',
      target: extA,
      before: extABefore,
      before_sha256: sha256(extABefore),
      digest: sha256(extAAfter),
      status: 'applied',
    },
  ];
  if (includeUnhandled) {
    ops.unshift({
      id: 'op-unhandled',
      kind: 'muse_plugin_detach',
      target: path.join(env.HOME, 'muse-plugin'),
      inverse_argv: ['muse', 'plugin', 'install', 'gsk'],
      status: 'applied',
    });
  }

  writeJson(paths.journal, {
    schema_version: 1,
    id: 'inst-matrix-1',
    status: 'complete',
    ...(rolledCommit ? { source: { kind: 'release', tag: 'v1.0.2', commit: rolledCommit } } : {}),
    steps: ['install'],
    touched,
    ops,
    ...(includeHermes ? { hermes_tx: { home: path.join(env.HOME, '.hermes'), mode: 'fresh', after: {} } } : {}),
  }, 0o600);

  return {
    root, env, paths,
    touchedFile, createdFile, extA, metaB,
    touchedBefore, touchedAfter, createdAfter,
    extABefore, extAAfter, metaBBefore, metaBAfter,
  };
}

function makeOpenclawHostFixture(label) {
  const root = testDir('oc-policy-' + label);
  const home = path.join(root, 'home');
  const gs = path.join(root, 'gskills-home');
  const ocState = path.join(root, 'oc-state');
  const wsMain = path.join(root, 'ws-main');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(path.join(ocState, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(wsMain, 'skills', 'host-only-sk'), { recursive: true });
  fs.mkdirSync(path.join(wsMain, '.agents', 'skills'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  fs.writeFileSync(
    path.join(wsMain, 'skills', 'host-only-sk', 'SKILL.md'),
    '---\nname: host-only-sk\ndescription: Host skill.\n---\n\nHost v1.\n',
  );
  const agentsCfg = { entries: { main: { workspace: wsMain } } };
  fs.writeFileSync(path.join(ocState, 'openclaw.json'), JSON.stringify({ agents: agentsCfg }, null, 2));
  const metaPath = path.join(root, 'oc-meta.json');
  fs.writeFileSync(metaPath, JSON.stringify({ roster: [{ id: 'main', isDefault: true }], agents: agentsCfg }, null, 2));

  const configShim = path.join(root, 'config-shim.mjs');
  fs.writeFileSync(configShim, [
    "import fs from 'node:fs';",
    "const [dir, , verb, , value] = process.argv.slice(2);",
    "const file = dir + '/extra-dirs.json';",
    "const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined);",
    "if (verb === 'get') { const cur = read(); if (cur === undefined) { console.log(JSON.stringify({ ok: false, error: { type: 'cli_error', message: 'Config path is valid but unset: skills.load.extraDirs.' } })); process.exit(1); } console.log(JSON.stringify(cur)); process.exit(0); }",
    "if (verb === 'unset') { fs.rmSync(file, { force: true }); process.exit(0); }",
    "fs.writeFileSync(file, JSON.stringify(JSON.parse(value))); console.log('Updated');",
  ].join('\n') + '\n');
  const skillsShim = path.join(root, 'skills-shim.mjs');
  fs.writeFileSync(skillsShim, "if (process.argv[4] === 'list') { console.log(JSON.stringify({ skills: [] })); process.exit(0); } process.exit(1);\n");
  const agentsShim = path.join(root, 'agents-shim.mjs');
  fs.writeFileSync(agentsShim, "import fs from 'node:fs'; const d = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); console.log(JSON.stringify(process.argv[3] === 'cfg' ? d.agents : d.roster));\n");

  const scripts = {
    openclaw: [
      '[ "$1" = --version ] && { echo "OpenClaw 2026.11.4 (test)"; exit 0; }',
      'case "$1 $3" in "config skills.load.extraDirs") exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(configShim) + ' ' + JSON.stringify(root) + ' "$@";; esac',
      '[ "$1" = skills ] && exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(skillsShim) + ' ' + JSON.stringify(root) + ' "$@"',
      '[ "$1 $2 $3" = "config get agents" ] && exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(agentsShim) + ' ' + JSON.stringify(metaPath) + ' cfg',
      '[ "$1 $2" = "agents list" ] && exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(agentsShim) + ' ' + JSON.stringify(metaPath),
      'exit 0',
    ].join('\n'),
    gbrain: [
      '[ "$1" = --version ] && { echo "gbrain ' + FLOOR + '"; exit 0; }',
      '[ "$1" = config ] && [ "$2" = get ] && exit 1',
      'exit 0',
    ].join('\n'),
  };
  const bunDir = path.join(root, 'bun-dir');
  fs.mkdirSync(bunDir, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bunDir, 'bun'));

  const env = makeEnv(root, {
    HOME: home,
    PATH: shimBin(root, scripts) + ':' + bunDir + ':/usr/bin:/bin',
    GSKILLS_HOME: gs,
    OPENCLAW_STATE_DIR: ocState,
    GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR: '',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  });
  const src = makeSource(root, 'skills-v1');
  const inst = install(src, ['--harness', 'openclaw', '--yes'], env);
  expect(inst.status, inst.out).toBe(0);
  const paths = gskillsPaths(env);
  const installedSkill = fs.readdirSync(paths.skills).find((d) => fs.existsSync(path.join(paths.skills, d, 'SKILL.md')));
  expect(installedSkill).toBeTruthy();

  return { root, env, paths, wsMain, installedSkill, src };
}

test('interrupted multi-op rollback recovers via dry-run and unforced retry on both entrypoints and matches uninterrupted control', () => {
  // Uninterrupted control via public CLI
  const ctrl = makeMultiOpFixture('control');
  expect(install(REPO, ['--rollback', '--dry-run'], ctrl.env).status).toBe(0);
  const ctrlRun = install(REPO, ['--rollback'], ctrl.env);
  expect(ctrlRun.status, ctrlRun.out).toBe(0);
  const ctrlJournal = readJson(ctrl.paths.journal);
  expect(ctrlJournal.status).toBe('rolled_back');
  expect(fs.readFileSync(ctrl.touchedFile, 'utf8')).toBe(ctrl.touchedBefore);
  expect(fs.existsSync(ctrl.createdFile)).toBe(false);
  expect(fs.readFileSync(ctrl.extA, 'utf8')).toBe(ctrl.extABefore);
  expect(fs.readFileSync(ctrl.metaB, 'utf8')).toBe(ctrl.metaBBefore);

  // Case 1A: Interposed throw after op-first restores extA -> op-first is persisted rolled_back, retry succeeds on install.mjs
  const f1a = makeMultiOpFixture('case1a');
  expect(() => rollback(f1a.paths, {
    opHandlers: {
      workspace_meta_skill: () => { throw new Error('INTERPOSED_THROW'); },
    },
  })).toThrow(/Rollback is incomplete/);
  expect(fs.readFileSync(f1a.extA, 'utf8')).toBe(f1a.extABefore);
  const j1aMid = readJson(f1a.paths.journal);
  expect(j1aMid.status).toBe('rolling_back');
  expect(j1aMid.touched_restored).toBe(true);
  expect(j1aMid.ops.find((o) => o.id === 'op-first')?.status).toBe('rolled_back');
  expect(j1aMid.ops.find((o) => o.id === 'op-later')?.status).toBe('applied');

  const rawMid1a = fs.readFileSync(f1a.paths.journal, 'utf8');
  const dry1a1 = install(REPO, ['--rollback', '--dry-run'], f1a.env);
  expect(dry1a1.status, dry1a1.out).toBe(0);
  const dry1a2 = install(REPO, ['--rollback', '--dry-run'], f1a.env);
  expect(dry1a2.status, dry1a2.out).toBe(0);
  expect(fs.readFileSync(f1a.paths.journal, 'utf8')).toBe(rawMid1a);
  expect(fs.readFileSync(f1a.metaB, 'utf8')).toBe(f1a.metaBAfter);

  const retry1a = install(REPO, ['--rollback'], f1a.env);
  expect(retry1a.status, retry1a.out).toBe(0);
  expect(readJson(f1a.paths.journal).status).toBe('rolled_back');
  expect(fs.readFileSync(f1a.touchedFile, 'utf8')).toBe(ctrl.touchedBefore);
  expect(fs.existsSync(f1a.createdFile)).toBe(false);
  expect(fs.readFileSync(f1a.extA, 'utf8')).toBe(ctrl.extABefore);
  expect(fs.readFileSync(f1a.metaB, 'utf8')).toBe(ctrl.metaBBefore);
  // Repeating rollback after completion reports already rolled back
  const afterDone1a = install(REPO, ['--rollback', '--json'], f1a.env);
  expect(afterDone1a.status).not.toBe(0);
  expect(jsonError(afterDone1a)?.code).toBe('GSKILLS_USAGE');

  // Case 1B: 100% pure public CLI — foreign edit on op-later blocks after op-first restores; resolving conflict lets both entrypoints succeed
  for (const entrypoint of ['install', 'cli']) {
    const f1b = makeMultiOpFixture('case1b-' + entrypoint);
    const runRb = (extraArgs) => (entrypoint === 'install'
      ? install(REPO, ['--rollback', ...extraArgs], f1b.env)
      : run(bun(), [CLI, 'rollback', ...extraArgs], f1b.env));

    fs.writeFileSync(f1b.metaB, 'foreign-concurrent-edit\n');
    const first = runRb([]);
    expect(first.status).toBe(1);
    expect(fs.readFileSync(f1b.extA, 'utf8')).toBe(f1b.extABefore);
    expect(fs.readFileSync(f1b.metaB, 'utf8')).toBe('foreign-concurrent-edit\n');
    const jMid = readJson(f1b.paths.journal);
    expect(jMid.ops.find((o) => o.id === 'op-first')?.status).toBe('rolled_back');
    expect(jMid.ops.find((o) => o.id === 'op-later')?.status).toBe('applied');

    // User also makes a brand-new edit to already-restored extA; retry must preserve it!
    fs.writeFileSync(f1b.extA, 'user-new-work-after-op-first-done\n');

    // Before resolving conflict, dry-run and unforced retry still fail on metaB
    expect(runRb(['--dry-run']).status).toBe(1);
    expect(runRb([]).status).toBe(1);
    expect(fs.readFileSync(f1b.metaB, 'utf8')).toBe('foreign-concurrent-edit\n');

    // Resolve conflict on metaB by restoring applied bytes
    fs.writeFileSync(f1b.metaB, f1b.metaBAfter);
    const journalBeforeDry = fs.readFileSync(f1b.paths.journal, 'utf8');
    const dryOk = runRb(['--dry-run']);
    expect(dryOk.status, dryOk.out).toBe(0);
    expect(fs.readFileSync(f1b.paths.journal, 'utf8')).toBe(journalBeforeDry);

    const retryOk = runRb([]);
    expect(retryOk.status, retryOk.out).toBe(0);
    expect(readJson(f1b.paths.journal).status).toBe('rolled_back');
    expect(fs.readFileSync(f1b.metaB, 'utf8')).toBe(f1b.metaBBefore);
    expect(fs.readFileSync(f1b.extA, 'utf8')).toBe('user-new-work-after-op-first-done\n');
  }
}, 60_000);

test('crash-interval reconciliation recovers provable postconditions without replay and blocks every third state', () => {
  // 1. Crash after touched[0] restored & touched[1] removed, BEFORE t.restored persisted
  const fTouched = makeMultiOpFixture('crash-touched');
  const jT = readJson(fTouched.paths.journal);
  jT.status = 'rolling_back';
  writeJson(fTouched.paths.journal, jT, 0o600);
  fs.writeFileSync(fTouched.touchedFile, fTouched.touchedBefore);
  fs.rmSync(fTouched.createdFile, { force: true });

  // Dry-run succeeds with zero writes
  const rawJT = fs.readFileSync(fTouched.paths.journal, 'utf8');
  expect(install(REPO, ['--rollback', '--dry-run'], fTouched.env).status).toBe(0);
  expect(fs.readFileSync(fTouched.paths.journal, 'utf8')).toBe(rawJT);

  // Third-state concurrent edit on touched[0] MUST block and stay intact
  fs.writeFileSync(fTouched.touchedFile, 'third-state-edit\n');
  expect(install(REPO, ['--rollback', '--dry-run'], fTouched.env).status).toBe(1);
  expect(install(REPO, ['--rollback'], fTouched.env).status).toBe(1);
  expect(fs.readFileSync(fTouched.touchedFile, 'utf8')).toBe('third-state-edit\n');

  // Restoring exact before-state lets unforced retry succeed
  fs.writeFileSync(fTouched.touchedFile, fTouched.touchedBefore);
  const okT = install(REPO, ['--rollback'], fTouched.env);
  expect(okT.status, okT.out).toBe(0);
  expect(readJson(fTouched.paths.journal).status).toBe('rolled_back');

  // 2. Crash during removeForRestore (restoring_path set, file missing) vs third-state new file
  const fRm = makeMultiOpFixture('crash-restoring-path');
  const jRm = readJson(fRm.paths.journal);
  jRm.status = 'rolling_back';
  jRm.restoring_path = fRm.touchedFile;
  writeJson(fRm.paths.journal, jRm, 0o600);
  fs.rmSync(fRm.touchedFile, { force: true });
  expect(install(REPO, ['--rollback', '--dry-run'], fRm.env).status).toBe(0);

  // Placing an unrelated third-state file at restoring_path MUST block
  fs.writeFileSync(fRm.touchedFile, 'user-created-during-window\n');
  expect(install(REPO, ['--rollback'], fRm.env).status).toBe(1);
  expect(fs.readFileSync(fRm.touchedFile, 'utf8')).toBe('user-created-during-window\n');

  // Removing third-state file lets unforced retry restore from backup
  fs.rmSync(fRm.touchedFile, { force: true });
  const okRm = install(REPO, ['--rollback'], fRm.env);
  expect(okRm.status, okRm.out).toBe(0);
  expect(fs.readFileSync(fRm.touchedFile, 'utf8')).toBe(fRm.touchedBefore);

  // 3. Crash interval between op file mutation and op.status = 'rolled_back' checkpoint
  //    Covers pi_extension (string before + null before), workspace_meta_skill (built-in & OpenClaw handler),
  //    json_hooks (exact & surgical), and older rolling_back journal without rollback_state.
  for (const withMarker of [true, false]) {
    const fOp = makeMultiOpFixture('crash-op-' + (withMarker ? 'marked' : 'legacy'));
    const jOp = readJson(fOp.paths.journal);
    jOp.status = 'rolling_back';
    jOp.touched_restored = true;
    fs.writeFileSync(fOp.touchedFile, fOp.touchedBefore);
    fs.rmSync(fOp.createdFile, { force: true });
    // Simulate crash right after op-first restored extA on disk, before op-first.status = 'rolled_back' wrote
    fs.writeFileSync(fOp.extA, fOp.extABefore);
    if (withMarker) jOp.ops[1].rollback_state = 'in_progress';
    // Add a before: null pi_extension already deleted before checkpoint
    const deletedTarget = path.join(fOp.env.HOME, 'pi', 'ext-created.js');
    jOp.ops.push({
      id: 'op-created',
      kind: 'pi_extension',
      target: deletedTarget,
      before: null,
      before_sha256: null,
      digest: sha256('created-ext\n'),
      status: 'applied',
      ...(withMarker ? { rollback_state: 'in_progress' } : {}),
    });
    writeJson(fOp.paths.journal, jOp, 0o600);

    // Negative control A: third-state edit on extA MUST block
    fs.writeFileSync(fOp.extA, 'third-state-ext\n');
    expect(install(REPO, ['--rollback', '--dry-run'], fOp.env).status).toBe(1);
    expect(install(REPO, ['--rollback'], fOp.env).status).toBe(1);
    expect(fs.readFileSync(fOp.extA, 'utf8')).toBe('third-state-ext\n');
    fs.writeFileSync(fOp.extA, fOp.extABefore);

    // Negative control B: reset journal to pre-checkpoint state before placing an unexpected file where before === null
    // (the preceding real retry in Negative control A already reconciled and checkpointed op-created as rolled_back!)
    expect(readJson(fOp.paths.journal).ops.find((o) => o.id === 'op-created')?.status).toBe('rolled_back');
    writeJson(fOp.paths.journal, jOp, 0o600);
    fs.writeFileSync(deletedTarget, 'user-new-ext\n');
    expect(install(REPO, ['--rollback', '--dry-run'], fOp.env).status).toBe(1);
    expect(install(REPO, ['--rollback'], fOp.env).status).toBe(1);
    expect(fs.readFileSync(deletedTarget, 'utf8')).toBe('user-new-ext\n');
    fs.rmSync(deletedTarget, { force: true });

    // Provable postconditions satisfied: dry-run succeeds with ZERO writes, then unforced retry succeeds
    const rawJOp = fs.readFileSync(fOp.paths.journal, 'utf8');
    const dryOp = install(REPO, ['--rollback', '--dry-run'], fOp.env);
    expect(dryOp.status, dryOp.out).toBe(0);
    expect(fs.readFileSync(fOp.paths.journal, 'utf8')).toBe(rawJOp);

    const okOp = install(REPO, ['--rollback'], fOp.env);
    expect(okOp.status, okOp.out).toBe(0);
    const finalJ = readJson(fOp.paths.journal);
    expect(finalJ.status).toBe('rolled_back');
    expect(finalJ.ops.every((o) => o.status === 'rolled_back' && !o.rollback_state)).toBe(true);
    expect(fs.readFileSync(fOp.extA, 'utf8')).toBe(fOp.extABefore);
    expect(fs.readFileSync(fOp.metaB, 'utf8')).toBe(fOp.metaBBefore);
  }

  // 4. OpenClaw workspace_meta_skill handler + json_hooks crash-interval reconciliation + third-state guard
  const rootJH = testDir('crash-jh-ocmeta');
  const envJH = makeEnv(rootJH);
  const pathsJH = gskillsPaths(envJH);
  fs.mkdirSync(pathsJH.gskills, { recursive: true });
  const claudeSettings = path.join(envJH.HOME, '.claude', 'settings.json');
  const ocMeta = path.join(envJH.HOME, 'ws', 'skills', 'gskills', 'SKILL.md');
  fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
  fs.mkdirSync(path.dirname(ocMeta), { recursive: true });
  const beforeSettings = JSON.stringify({ theme: 'dark', hooks: {} }, null, 2) + '\n';
  const beforeMeta = 'meta-prior-v1\n';
  fs.writeFileSync(claudeSettings, beforeSettings);
  fs.writeFileSync(ocMeta, beforeMeta);

  writeJson(pathsJH.journal, {
    schema_version: 1,
    id: 'inst-jh-1',
    status: 'rolling_back',
    touched_restored: true,
    touched: [],
    ops: [
      {
        id: 'op-jh',
        kind: 'json_hooks',
        harness: 'claude-code',
        target: claudeSettings,
        before: beforeSettings,
        digest: sha256('{"applied":true}\n'),
        status: 'applied',
        rollback_state: 'in_progress',
      },
      {
        id: 'op-oc-meta',
        kind: 'workspace_meta_skill',
        target: ocMeta,
        before: beforeMeta,
        before_sha256: sha256(beforeMeta),
        digest: sha256('meta-applied-v2\n'),
        status: 'applied',
        rollback_state: 'in_progress',
      },
    ],
  }, 0o600);

  // Third state on ocMeta blocks even with rollback_state === 'in_progress'
  fs.writeFileSync(ocMeta, 'concurrent-meta-edit\n');
  expect(() => rollback(pathsJH, {
    opHandlers: { workspace_meta_skill: (op, ctx) => rollbackOpenclawMetaSkillOp(op, ctx) },
  })).toThrow(/Rollback is incomplete|refusing to overwrite/);
  expect(fs.readFileSync(ocMeta, 'utf8')).toBe('concurrent-meta-edit\n');

  // Exact restored postcondition reconciles in dry-run and real run
  fs.writeFileSync(ocMeta, beforeMeta);
  const dryJH = rollback(pathsJH, {
    dryRun: true,
    opHandlers: { workspace_meta_skill: (op, ctx) => rollbackOpenclawMetaSkillOp(op, ctx) },
  });
  expect(dryJH.ops.length).toBe(2);
  const okJH = rollback(pathsJH, {
    opHandlers: { workspace_meta_skill: (op, ctx) => rollbackOpenclawMetaSkillOp(op, ctx) },
  });
  expect(okJH.incomplete).toBe(false);
  expect(readJson(pathsJH.journal).status).toBe('rolled_back');
  expect(fs.readFileSync(claudeSettings, 'utf8')).toBe(beforeSettings);
  expect(fs.readFileSync(ocMeta, 'utf8')).toBe(beforeMeta);

  // 5. openclaw_plugin crash-interval reconciliation (upgrade prior_files restored before checkpoint + third-state block)
  const rootOcP = testDir('crash-oc-plugin');
  const ocStateP = path.join(rootOcP, 'oc-state');
  fs.mkdirSync(ocStateP, { recursive: true });
  fs.writeFileSync(path.join(ocStateP, 'openclaw.json'), JSON.stringify({
    plugins: {
      entries: { 'gskills-skill-resolver': { enabled: true } },
      installs: { 'gskills-skill-resolver': { installPath: path.join(rootOcP, 'plugin-dir') } },
    },
  }, null, 2));
  const envOcP = makeEnv(rootOcP, { OPENCLAW_STATE_DIR: ocStateP });
  const pathsOcP = gskillsPaths(envOcP);
  const pluginDir = path.join(rootOcP, 'plugin-dir');
  fs.mkdirSync(pathsOcP.gskills, { recursive: true });
  fs.mkdirSync(pluginDir, { recursive: true });
  const priorPluginFiles = {
    'openclaw.plugin.json': JSON.stringify({ id: 'gskills-skill-resolver', version: '1.0.0' }) + '\n',
    'index.mjs': 'export default function prior() {}\n',
  };
  for (const [n, c] of Object.entries(priorPluginFiles)) fs.writeFileSync(path.join(pluginDir, n), c);

  writeJson(pathsOcP.journal, {
    schema_version: 1,
    id: 'inst-ocp-1',
    status: 'rolling_back',
    touched_restored: true,
    touched: [],
    ops: [{
      id: 'op-ocp',
      kind: 'openclaw_plugin',
      harness: 'openclaw',
      target: pluginDir,
      before: {
        existed: true,
        had_prior_files: true,
        had_prior_registration: true,
        state_dir: ocStateP,
        prior_files: priorPluginFiles,
        entry_before: { enabled: true },
      },
      digest: sha256('applied-digest-placeholder'),
      status: 'applied',
      rollback_state: 'in_progress',
      meta: { state_dir: ocStateP, allow_entry_added: false },
    }],
  }, 0o600);

  // Third-state edit in pluginDir MUST block even with rollback_state === 'in_progress'
  fs.writeFileSync(path.join(pluginDir, 'index.mjs'), 'export default function foreignEdit() {}\n');
  expect(() => rollback(pathsOcP, {
    opHandlers: { openclaw_plugin: (op, ctx) => rollbackOpenclawPluginOp(op, { ...ctx, paths: pathsOcP, env: envOcP }) },
  })).toThrow(/Rollback is incomplete|changed after|refusing to overwrite/);
  expect(fs.readFileSync(path.join(pluginDir, 'index.mjs'), 'utf8')).toContain('foreignEdit');

  // Exact restored prior_files + matching OpenClaw config reconciles cleanly in dry-run & real run without replay
  fs.writeFileSync(path.join(pluginDir, 'index.mjs'), priorPluginFiles['index.mjs']);
  const dryOcP = rollback(pathsOcP, {
    dryRun: true,
    opHandlers: { openclaw_plugin: (op, ctx) => rollbackOpenclawPluginOp(op, { ...ctx, paths: pathsOcP, env: envOcP }) },
  });
  expect(dryOcP.ops[0]?.status).toBe('dry_run');
  const okOcP = rollback(pathsOcP, {
    opHandlers: { openclaw_plugin: (op, ctx) => rollbackOpenclawPluginOp(op, { ...ctx, paths: pathsOcP, env: envOcP }) },
  });
  expect(okOcP.incomplete).toBe(false);
  expect(readJson(pathsOcP.journal).status).toBe('rolled_back');
}, 60_000);

test('completed host ops survive Hermes and post-cleanup failures, preserving pre-undo source snapshot and rollback_incomplete recovery', () => {
  // 1. Hermes failure after touched + ops completed; retry skips completed ops and finishes Hermes + cleanup
  const fH = makeMultiOpFixture('hermes-retry', {
    includeHermes: true,
    preReleaseCommit: '1111111111111111111111111111111111111111',
    rolledCommit: '2222222222222222222222222222222222222222',
  });
  let hermesCalls = 0;
  let opCalls = 0;
  const captureOnce = () => captureRollbackCleanup({
    state: readJson(fH.paths.state, null),
    receipt: readJson(fH.paths.receipt, null),
    launcherExistedBefore: false,
  });

  expect(() => rollback(fH.paths, {
    captureCleanup: captureOnce,
    hermesRollback: () => { hermesCalls++; throw new Error('HERMES_CONFLICT'); },
    opHandlers: {
      workspace_meta_skill: (op, ctx) => { opCalls++; return rollbackOpenclawMetaSkillOp(op, ctx); },
    },
  })).toThrow(/HERMES_CONFLICT/);

  expect(hermesCalls).toBe(1);
  expect(opCalls).toBe(1);
  const jAfterHermesFail = readJson(fH.paths.journal);
  expect(jAfterHermesFail.status).toBe('rolling_back');
  expect(jAfterHermesFail.touched_restored).toBe(true);
  expect(jAfterHermesFail.ops.every((o) => o.status === 'rolled_back')).toBe(true);
  expect(jAfterHermesFail.rollback_cleanup?.receipt_source?.commit).toBe('2222222222222222222222222222222222222222');
  // state.json and receipt.json on disk are already restored to pre-install (1111...); cleanup snapshot MUST still hold 2222...
  expect(readJson(fH.paths.receipt).source.commit).toBe('1111111111111111111111111111111111111111');

  // Now fail inside postCleanup AFTER Hermes succeeds!
  let cleanupCalls = 0;
  expect(() => rollback(fH.paths, {
    captureCleanup: captureOnce,
    hermesRollback: () => { hermesCalls++; return { rolledBack: true }; },
    postCleanup: () => { cleanupCalls++; throw new Error('CLEANUP_TRANSIENT_FAILURE'); },
    opHandlers: {
      workspace_meta_skill: (op, ctx) => { opCalls++; return rollbackOpenclawMetaSkillOp(op, ctx); },
    },
  })).toThrow(/CLEANUP_TRANSIENT_FAILURE/);

  // opCalls MUST NOT increase (already rolled_back); Hermes ran once and persisted hermes_rolled_back; journal NOT prematurely rolled_back!
  expect(opCalls).toBe(1);
  expect(hermesCalls).toBe(2);
  expect(cleanupCalls).toBe(1);
  const jAfterCleanupFail = readJson(fH.paths.journal);
  expect(jAfterCleanupFail.status).toBe('rolling_back');
  expect(jAfterCleanupFail.hermes_rolled_back).toBe(true);
  expect(jAfterCleanupFail.rollback_cleanup?.receipt_source?.commit).toBe('2222222222222222222222222222222222222222');

  // Dry-run retry before final cleanup succeeds with zero writes and does not re-run Hermes or ops
  const dryBeforeCleanup = rollback(fH.paths, {
    dryRun: true,
    captureCleanup: captureOnce,
    hermesRollback: () => { hermesCalls++; return { rolledBack: true }; },
    opHandlers: {
      workspace_meta_skill: (op, ctx) => { opCalls++; return rollbackOpenclawMetaSkillOp(op, ctx); },
    },
  });
  expect(dryBeforeCleanup.incomplete).toBe(false);
  expect(opCalls).toBe(1);
  expect(hermesCalls).toBe(2);

  // Final unforced retry runs ONLY postCleanup (Hermes & ops skipped!), records rollback_hold using preserved 2222... snapshot, then marks rolled_back!
  const finalRes = rollback(fH.paths, {
    captureCleanup: captureOnce,
    hermesRollback: () => { hermesCalls++; return { rolledBack: true }; },
    postCleanup: (res) => {
      cleanupCalls++;
      runPostRollbackCleanup(fH.paths, fH.env, {
        result: res,
        journal: readJson(fH.paths.journal, null),
        preState: readJson(fH.paths.state, null),
        preReceipt: readJson(fH.paths.receipt, null),
        launcherExistedBefore: false,
        dryRun: false,
        json: false,
        log: () => {},
      });
    },
    opHandlers: {
      workspace_meta_skill: (op, ctx) => { opCalls++; return rollbackOpenclawMetaSkillOp(op, ctx); },
    },
  });
  expect(finalRes.incomplete).toBe(false);
  expect(opCalls).toBe(1);
  expect(hermesCalls).toBe(2);
  expect(cleanupCalls).toBe(2);
  expect(readJson(fH.paths.journal).status).toBe('rolled_back');
  const syncState = readSyncState(fH.paths, fH.env);
  expect(syncState?.rollback_hold?.commit).toBe('2222222222222222222222222222222222222222');

  // Preflight failure in openclawPluginPlan or unregister MUST keep journal status 'complete' (not poisoned to 'rolling_back')
  const fPre = makeMultiOpFixture('preflight-no-poison');
  const jPre = readJson(fPre.paths.journal);
  jPre.openclaw_config = { setting: 'skills.load.extraDirs', after: ['/expected'], applied: true };
  writeJson(fPre.paths.journal, jPre, 0o600);
  expect(() => rollback(fPre.paths, {
    unregister: () => { throw new Error('UNREGISTER_REFUSED'); },
  })).toThrow(/UNREGISTER_REFUSED/);
  expect(readJson(fPre.paths.journal).status).toBe('complete');

  // 2. Unhandled op -> rollback_incomplete -> handled ops already persisted -> --host-steps-done finishes cleanly
  const fU = makeMultiOpFixture('unhandled-complete', { includeUnhandled: true });
  const rFirst = install(REPO, ['--rollback', '--json'], fU.env);
  expect(rFirst.status).toBe(1);
  expect(jsonError(rFirst)?.code).toBe('GSKILLS_PARTIAL_INSTALL');
  const jInc = readJson(fU.paths.journal);
  expect(jInc.status).toBe('rollback_incomplete');
  expect(jInc.ops.find((o) => o.id === 'op-first')?.status).toBe('rolled_back');
  expect(jInc.ops.find((o) => o.id === 'op-later')?.status).toBe('rolled_back');
  expect(jInc.unhandled_ops.map((u) => u.id)).toEqual(['op-unhandled']);

  // Confirming manual steps transitions to rolled_back cleanly without re-running handled ops
  const rDone = install(REPO, ['--rollback', '--host-steps-done'], fU.env);
  expect(rDone.status, rDone.out).toBe(0);
  expect(readJson(fU.paths.journal).status).toBe('rolled_back');
}, 60_000);

test('OpenClaw lock-policy matrix splits host-only capture from installed-copy save and blocks explicit mutations under held lock', () => {
  const states = [
    { label: 'missing', mutate: (p) => fs.rmSync(p, { force: true }), settled: true },
    { label: 'complete', mutate: (p) => { const j = readJson(p); j.status = 'complete'; writeJson(p, j, 0o600); }, settled: true },
    { label: 'done-legacy', mutate: (p) => { const j = readJson(p); j.status = 'done'; writeJson(p, j, 0o600); }, settled: true },
    { label: 'rolled_back', mutate: (p) => { const j = readJson(p); j.status = 'rolled_back'; writeJson(p, j, 0o600); }, settled: true },
    { label: 'running', mutate: (p) => { const j = readJson(p); j.status = 'running'; writeJson(p, j, 0o600); }, settled: false },
    { label: 'failed', mutate: (p) => { const j = readJson(p); j.status = 'failed'; writeJson(p, j, 0o600); }, settled: false },
    { label: 'rolling_back', mutate: (p) => { const j = readJson(p); j.status = 'rolling_back'; writeJson(p, j, 0o600); }, settled: false },
    {
      label: 'rollback_incomplete',
      mutate: (p) => {
        const j = readJson(p);
        j.status = 'rollback_incomplete';
        j.rollback_incomplete = true;
        j.touched_restored = true;
        j.unhandled_ops = [{ id: 'custom:1', kind: 'muse_plugin_detach', target: '/x' }];
        writeJson(p, j, 0o600);
      },
      settled: false,
    },
    {
      label: 'legacy-complete-rollback-incomplete',
      mutate: (p) => {
        const j = readJson(p);
        j.status = 'complete';
        j.rollback_incomplete = true;
        j.touched_restored = true;
        j.unhandled_ops = [{ id: 'custom:1', kind: 'muse_plugin_detach', target: '/x' }];
        writeJson(p, j, 0o600);
      },
      settled: false,
    },
    { label: 'corrupt-json', mutate: (p) => fs.writeFileSync(p, '{broken'), settled: false, untrusted: true },
    { label: 'malformed-catalog-restore', mutate: (p) => writeJson(p, { schema_version: 1, id: 'bad-cr', status: 'rolling_back', touched: [{ path: '/a', catalog_restore: true }] }, 0o600), settled: false, untrusted: true },
    { label: 'bare-rollback-incomplete', mutate: (p) => writeJson(p, { schema_version: 1, id: 'bad-ri', status: 'rollback_incomplete' }, 0o600), settled: false, untrusted: true },
    { label: 'unknown-status', mutate: (p) => writeJson(p, { schema_version: 1, id: 'bad-st', status: 'mystery', touched: [] }, 0o600), settled: false, untrusted: true },
    { label: 'symlink-journal', mutate: (p) => { const real = p + '.target'; writeJson(real, { schema_version: 1, id: 'sym', status: 'complete', touched: [] }, 0o600); fs.rmSync(p, { force: true }); fs.symlinkSync(real, p); }, settled: false, untrusted: true },
  ];

  for (const s of states) {
    const h = makeOpenclawHostFixture(s.label);
    const hostSkillPath = path.join(h.wsMain, 'skills', 'host-only-sk', 'SKILL.md');
    const instSkillPath = path.join(h.paths.skills, h.installedSkill, 'SKILL.md');
    const hostEditText = 'Host v2 edit under ' + s.label + '.';
    const instEditText = 'Installed edit under ' + s.label + '.';
    fs.writeFileSync(hostSkillPath, '---\nname: host-only-sk\ndescription: Host skill.\n---\n\n' + hostEditText + '\n');
    fs.writeFileSync(instSkillPath, '---\nname: ' + h.installedSkill + '\ndescription: Edited.\n---\n\n' + instEditText + '\n');

    s.mutate(h.paths.journal);
    if (s.untrusted) expect(inspectJournal(h.paths), s.label).toBeUndefined();

    // 1. Bare OpenClaw 'gskills mine save --json': MUST capture host-only edit in EVERY state,
    //    and MUST block installed-copy save on ALL unsettled/untrusted states!
    const saveRes = run(bun(), [CLI, 'mine', 'save', '--json'], h.env);
    const hostShow = spawnSync('git', ['-C', h.paths.mine, 'show', 'refs/gskills/host:host/workspace-1/host-only-sk/SKILL.md'], { encoding: 'utf8', env: h.env });
    const mainShow = spawnSync('git', ['-C', h.paths.mine, 'show', 'refs/heads/main:skills/' + h.installedSkill + '/SKILL.md'], { encoding: 'utf8', env: h.env });

    expect(hostShow.status, s.label + ' host git show').toBe(0);
    expect(hostShow.stdout, s.label + ' host edit captured').toContain(hostEditText);

    if (s.settled) {
      expect(saveRes.status, s.label + ': ' + saveRes.out).toBe(0);
      expect(mainShow.status, s.label + ' main git show').toBe(0);
      expect(mainShow.stdout, s.label + ' installed copy saved').toContain(instEditText);
    } else {
      expect(saveRes.status, s.label + ': ' + saveRes.out).toBe(1);
      expect(mainShow.status === 0 && mainShow.stdout.includes(instEditText), s.label + ' installed copy blocked').toBe(false);
      const outLine = saveRes.stdout.trim().split('\n').reverse().find((l) => l.startsWith('{'));
      const body = outLine ? JSON.parse(outLine) : null;
      expect(body?.stage0_error?.code, s.label + ' stage0_error').toBe('GSKILLS_PARTIAL_INSTALL');
      expect(jsonError(saveRes)?.code, s.label + ' stderr error').toBe('GSKILLS_PARTIAL_INSTALL');
    }

    // 2. Explicit installed-skill mutation (mine save <name>) and uninstall MUST stay blocked on rolling_back, rollback_incomplete, and untrusted!
    if (['rolling_back', 'rollback_incomplete', 'legacy-complete-rollback-incomplete', 'corrupt-json', 'malformed-catalog-restore', 'bare-rollback-incomplete'].includes(s.label)) {
      const explicitRes = run(bun(), [CLI, 'mine', 'save', h.installedSkill, '--json'], h.env);
      expect(explicitRes.status, s.label + ' explicit save blocked').toBe(1);
      const errExp = jsonError(explicitRes);
      expect(errExp?.code, s.label + ' explicit code').toBe('GSKILLS_PARTIAL_INSTALL');
      expect(errExp?.side_effects, s.label + ' explicit side').toBe('none');

      const uninstRes = run(bun(), [CLI, 'uninstall', '--yes', '--json'], h.env);
      expect(uninstRes.status, s.label + ' uninstall blocked').toBe(1);
      expect(jsonError(uninstRes)?.code, s.label + ' uninstall code').toBe('GSKILLS_PARTIAL_INSTALL');
    }
  }

  // 3. Actual held install lock contention test during rolling_back (proves NO blind lock bypass!)
  const hBusy = makeOpenclawHostFixture('held-lock-busy');
  const jBusy = readJson(hBusy.paths.journal);
  jBusy.status = 'rolling_back';
  writeJson(hBusy.paths.journal, jBusy, 0o600);
  const release = takeLock(hBusy.paths, hBusy.env, { policy: 'rollback' });
  try {
    const busyRes = run(bun(), [CLI, 'mine', 'save', '--json'], hBusy.env);
    expect(busyRes.status, busyRes.out).not.toBe(0);
    expect(jsonError(busyRes)?.code).toBe('GSKILLS_MINE_BUSY');
  } finally {
    release();
  }
}, 240_000);

function makeMockOpenclawCliFixture(label) {
  const root = testDir('rb-oc-contract-' + label);
  const env = makeEnv(root);
  const paths = gskillsPaths(env);
  const binDir = path.join(root, 'mock-bin');
  const stateDir = path.join(env.HOME, '.openclaw');
  const logFile = path.join(root, 'openclaw-calls.jsonl');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(paths.gskills, { recursive: true });

  const shim = [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const stateDir = process.env.OPENCLAW_STATE_DIR;',
    "const cfgPath = path.join(stateDir, 'openclaw.json');",
    'const logPath = process.env.MOCK_OC_LOG;',
    'const args = process.argv.slice(2);',
    "if (logPath) fs.appendFileSync(logPath, JSON.stringify(args) + String.fromCharCode(10));",
    "const readCfg = () => (fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {});",
    'const writeCfg = (c) => { fs.mkdirSync(stateDir, { recursive: true }); fs.writeFileSync(cfgPath, JSON.stringify(c, null, 2)); };',
    "const failStep = process.env.MOCK_OC_FAIL_STEP || '';",
    "if (args[0] === 'plugins' && args[1] === 'install' && args[2] === '--link') {",
    "  if (failStep === 'install') { process.stderr.write('simulated install failure'); process.exit(1); }",
    '  const target = args[3];',
    '  const c = readCfg();',
    '  c.plugins = c.plugins || {};',
    '  c.plugins.installs = c.plugins.installs || {};',
    "  c.plugins.installs['gskills-skill-resolver'] = { installPath: target, sourcePath: target };",
    '  c.plugins.load = c.plugins.load || {};',
    '  const lp = Array.isArray(c.plugins.load.paths) ? c.plugins.load.paths : [];',
    '  if (!lp.includes(target)) lp.push(target);',
    '  c.plugins.load.paths = lp;',
    '  writeCfg(c); process.exit(0);',
    '}',
    "if (args[0] === 'config' && args[1] === 'set') {",
    '  const key = args[2];',
    "  const val = args.includes('--json') ? JSON.parse(args[3]) : (args[3] === 'true' ? true : args[3] === 'false' ? false : args[3]);",
    "  if (failStep === 'entry' && key.startsWith('plugins.entries.')) { process.stderr.write('simulated entry failure'); process.exit(1); }",
    "  if (failStep === 'enabled' && key.endsWith('.enabled')) { process.stderr.write('simulated enabled failure'); process.exit(1); }",
    "  if (failStep === 'conv' && key.endsWith('.allowConversationAccess')) { process.stderr.write('simulated conv failure'); process.exit(1); }",
    "  if (failStep === 'allow' && key === 'plugins.allow') { process.stderr.write('simulated allow failure'); process.exit(1); }",
    '  const c = readCfg();',
    "  const parts = key.split('.');",
    '  let cur = c;',
    '  for (let i = 0; i < parts.length - 1; i++) {',
    "    cur[parts[i]] = (cur[parts[i]] && typeof cur[parts[i]] === 'object') ? cur[parts[i]] : {};",
    '    cur = cur[parts[i]];',
    '  }',
    '  cur[parts[parts.length - 1]] = val;',
    '  writeCfg(c); process.exit(0);',
    '}',
    "if (args[0] === 'plugins' && args[1] === 'enable') {",
    "  if (failStep === 'enable') { process.stderr.write('simulated enable failure'); process.exit(1); }",
    '  const id = args[2];',
    '  const c = readCfg();',
    '  c.plugins = c.plugins || {};',
    '  c.plugins.entries = c.plugins.entries || {};',
    '  c.plugins.entries[id] = { ...(c.plugins.entries[id] || {}), enabled: true };',
    '  writeCfg(c); process.exit(0);',
    '}',
    "if (args[0] === 'plugins' && args[1] === 'uninstall') {",
    '  const id = args[2];',
    '  const c = readCfg();',
    '  if (c.plugins?.installs) delete c.plugins.installs[id];',
    '  writeCfg(c); process.exit(0);',
    '}',
    "if (args[0] === 'config' && args[1] === 'unset') {",
    '  const key = args[2];',
    '  const c = readCfg();',
    "  const parts = key.split('.');",
    '  let cur = c;',
    '  for (let i = 0; i < parts.length - 1 && cur; i++) cur = cur[parts[i]];',
    '  if (cur) delete cur[parts[parts.length - 1]];',
    '  writeCfg(c); process.exit(0);',
    '}',
    'process.exit(0);',
  ].join('\n') + '\n';

  fs.writeFileSync(path.join(binDir, 'openclaw'), shim, { mode: 0o755 });
  const ocEnv = {
    ...env,
    PATH: binDir + ':' + env.PATH,
    OPENCLAW_STATE_DIR: stateDir,
    MOCK_OC_LOG: logFile,
  };
  const cfgPath = path.join(stateDir, 'openclaw.json');
  const readCalls = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const clearCalls = () => { if (fs.existsSync(logFile)) fs.unlinkSync(logFile); };
  return { root, env: ocEnv, paths, stateDir, cfgPath, readCalls, clearCalls };
}

function makeManagedPluginFiles(tag) {
  return Object.fromEntries(OPENCLAW_PLUGIN_FILES.map((name) => [name, '// ' + tag + ' ' + name + '\n']));
}

function expectRollbackBlocked(fn) {
  let err = null;
  try { fn(); } catch (e) { err = e; }
  expect(err).not.toBeNull();
  expect(err?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
  return err;
}

test('openclaw_plugin_detach crash-interval recovery restores full entry_before + plugins.allow across every boundary and blocks unexpected files/edits/foreign registrations', () => {
  const priorFiles = makeManagedPluginFiles('prior-detach');
  const entryBefore = {
    enabled: false,
    config: { excludedAgentIds: ['ops-bot', 'triage'] },
    hooks: { allowConversationAccess: false },
  };

  // Interleave crash at every boundary: install -> entry -> allow (plus partial-files retry)
  for (const failStep of ['install', 'entry', 'allow']) {
    const f = makeMockOpenclawCliFixture('detach-crash-' + failStep);
    const pluginDir = path.join(f.stateDir, 'extensions', OPENCLAW_RESOLVER_PLUGIN_ID);
    writeJson(f.cfgPath, { plugins: { allow: ['other-plugin'], entries: {}, installs: {} } });

    const j = {
      id: 'inst-detach-' + failStep,
      status: 'failed',
      touched: [],
      ops: [{
        id: 'op-detach-1',
        kind: 'openclaw_plugin_detach',
        target: pluginDir,
        status: 'applied',
        meta: { state_dir: f.stateDir },
        before: {
          existed: true,
          had_prior_files: true,
          prior_files: priorFiles,
          had_prior_registration: true,
          entry_before: entryBefore,
          was_in_allow: true,
          state_dir: f.stateDir,
        },
      }],
    };
    writeJson(f.paths.journal, j, 0o600);

    // Attempt 1 crashes at failStep
    expect(() => rollback(f.paths, {
      opHandlers: {
        openclaw_plugin_detach: (op, ctx) => rollbackOpenclawPluginDetachOp(op, {
          ...ctx, paths: f.paths, env: { ...f.env, MOCK_OC_FAIL_STEP: failStep },
        }),
      },
    })).toThrow(/GSKILLS_ROLLBACK_BLOCKED|Rollback is incomplete/);

    const midJournal = readJson(f.paths.journal);
    expect(midJournal.status, failStep + ' mid status').toBe('rolling_back');
    expect(midJournal.ops[0].status, failStep + ' op still applied').toBe('applied');
    expect(midJournal.ops[0].rollback_state, failStep + ' op in_progress').toBe('in_progress');

    // Attempt 2 retries with healthy CLI: MUST NOT falsely reconcile early; MUST finish all missing config steps
    f.clearCalls();
    const res = rollback(f.paths, {
      opHandlers: {
        openclaw_plugin_detach: (op, ctx) => rollbackOpenclawPluginDetachOp(op, { ...ctx, paths: f.paths, env: f.env }),
      },
    });
    expect(res.incomplete, failStep + ' complete').toBe(false);
    expect(readJson(f.paths.journal).status, failStep + ' rolled_back').toBe('rolled_back');

    const finalCfg = readJson(f.cfgPath);
    expect(finalCfg.plugins.installs[OPENCLAW_RESOLVER_PLUGIN_ID].installPath, failStep + ' installPath').toBe(pluginDir);
    expect(finalCfg.plugins.entries[OPENCLAW_RESOLVER_PLUGIN_ID], failStep + ' full entry_before').toEqual(entryBefore);
    expect(finalCfg.plugins.allow, failStep + ' plugins.allow').toEqual(['other-plugin', OPENCLAW_RESOLVER_PLUGIN_ID]);
    for (const [name, content] of Object.entries(priorFiles)) {
      expect(fs.readFileSync(path.join(pluginDir, name), 'utf8'), failStep + ' ' + name).toBe(content);
    }

    // Retry skips already-completed steps (e.g. 'entry' and 'allow' crashes must NOT re-run plugins install --link)
    const retryCalls = f.readCalls();
    if (failStep === 'entry') {
      expect(retryCalls.some((a) => a[0] === 'plugins' && a[1] === 'install')).toBe(false);
    }
    if (failStep === 'allow') {
      expect(retryCalls.some((a) => a[0] === 'plugins' && a[1] === 'install')).toBe(false);
      expect(retryCalls.some((a) => a[0] === 'config' && a[2]?.startsWith('plugins.entries.'))).toBe(false);
    }
  }

  // Crash AFTER all files + link + entry + allow restored, right before journal checkpoint: reconciles with 0 CLI calls
  const fDone = makeMockOpenclawCliFixture('detach-post-all-reconcile');
  const dirDone = path.join(fDone.stateDir, 'extensions', OPENCLAW_RESOLVER_PLUGIN_ID);
  fs.mkdirSync(dirDone, { recursive: true });
  for (const [name, content] of Object.entries(priorFiles)) fs.writeFileSync(path.join(dirDone, name), content);
  writeJson(fDone.cfgPath, {
    plugins: {
      allow: ['other-plugin', OPENCLAW_RESOLVER_PLUGIN_ID],
      installs: { [OPENCLAW_RESOLVER_PLUGIN_ID]: { installPath: dirDone, sourcePath: dirDone } },
      entries: { [OPENCLAW_RESOLVER_PLUGIN_ID]: entryBefore },
    },
  });
  writeJson(fDone.paths.journal, {
    id: 'inst-detach-reconcile',
    status: 'rolling_back',
    touched_restored: true,
    touched: [],
    ops: [{
      id: 'op-detach-done',
      kind: 'openclaw_plugin_detach',
      target: dirDone,
      status: 'applied',
      rollback_state: 'in_progress',
      meta: { state_dir: fDone.stateDir },
      before: {
        existed: true, had_prior_files: true, prior_files: priorFiles,
        had_prior_registration: true, entry_before: entryBefore, was_in_allow: true, state_dir: fDone.stateDir,
      },
    }],
  }, 0o600);
  const resDone = rollback(fDone.paths, {
    opHandlers: {
      openclaw_plugin_detach: (op, ctx) => rollbackOpenclawPluginDetachOp(op, { ...ctx, paths: fDone.paths, env: fDone.env }),
    },
  });
  expect(resDone.ops[0].reconciled).toBe(true);
  expect(fDone.readCalls().length).toBe(0);
  expect(readJson(fDone.paths.journal).status).toBe('rolled_back');

  // !entry_before branch: crash before plugins enable does NOT falsely reconcile; retry enables plugin
  const fEn = makeMockOpenclawCliFixture('detach-no-entry-before');
  const dirEn = path.join(fEn.stateDir, 'extensions', OPENCLAW_RESOLVER_PLUGIN_ID);
  writeJson(fEn.cfgPath, { plugins: { entries: {}, installs: {} } });
  writeJson(fEn.paths.journal, {
    id: 'inst-detach-en',
    status: 'failed',
    touched: [],
    ops: [{
      id: 'op-detach-en',
      kind: 'openclaw_plugin_detach',
      target: dirEn,
      status: 'applied',
      meta: { state_dir: fEn.stateDir },
      before: {
        existed: true, had_prior_files: true, prior_files: priorFiles,
        had_prior_registration: true, entry_before: null, was_in_allow: false, state_dir: fEn.stateDir,
      },
    }],
  }, 0o600);
  expect(() => rollback(fEn.paths, {
    opHandlers: {
      openclaw_plugin_detach: (op, ctx) => rollbackOpenclawPluginDetachOp(op, {
        ...ctx, paths: fEn.paths, env: { ...fEn.env, MOCK_OC_FAIL_STEP: 'enable' },
      }),
    },
  })).toThrow(/GSKILLS_ROLLBACK_BLOCKED|Rollback is incomplete/);
  rollback(fEn.paths, {
    opHandlers: {
      openclaw_plugin_detach: (op, ctx) => rollbackOpenclawPluginDetachOp(op, { ...ctx, paths: fEn.paths, env: fEn.env }),
    },
  });
  expect(readJson(fEn.cfgPath).plugins.entries[OPENCLAW_RESOLVER_PLUGIN_ID].enabled).toBe(true);

  // Pending detach that never mutated disk (refused due to adjacent USER_NOTES.md) reconciles cleanly and preserves USER_NOTES.md
  const fPend = makeMockOpenclawCliFixture('detach-pending-adjacent');
  const dirPend = path.join(fPend.stateDir, 'extensions', OPENCLAW_RESOLVER_PLUGIN_ID);
  fs.mkdirSync(dirPend, { recursive: true });
  for (const [name, content] of Object.entries(priorFiles)) fs.writeFileSync(path.join(dirPend, name), content);
  fs.writeFileSync(path.join(dirPend, 'USER_NOTES.md'), 'never-detached-note\n');
  writeJson(fPend.cfgPath, {
    plugins: {
      allow: ['other-plugin', OPENCLAW_RESOLVER_PLUGIN_ID],
      installs: { [OPENCLAW_RESOLVER_PLUGIN_ID]: { installPath: dirPend, sourcePath: dirPend } },
      entries: { [OPENCLAW_RESOLVER_PLUGIN_ID]: entryBefore },
    },
  });
  writeJson(fPend.paths.journal, {
    id: 'inst-detach-pend', status: 'failed', touched: [],
    ops: [{
      id: 'op-detach-pend', kind: 'openclaw_plugin_detach', target: dirPend, status: 'pending',
      meta: { state_dir: fPend.stateDir },
      before: { existed: true, had_prior_files: true, prior_files: priorFiles, had_prior_registration: true, entry_before: entryBefore, was_in_allow: true, state_dir: fPend.stateDir },
    }],
  }, 0o600);
  const resPend = rollback(fPend.paths, {
    opHandlers: { openclaw_plugin_detach: (op, ctx) => rollbackOpenclawPluginDetachOp(op, { ...ctx, paths: fPend.paths, env: fPend.env }) },
  });
  expect(resPend.ops[0].reconciled).toBe(true);
  expect(readJson(fPend.paths.journal).status).toBe('rolled_back');
  expect(fs.readFileSync(path.join(dirPend, 'USER_NOTES.md'), 'utf8')).toBe('never-detached-note\n');

  // Orphaned writeFileAtomic temp file from crash during detach rollback is cleaned on retry without blocking
  const fTmp = makeMockOpenclawCliFixture('detach-orphan-tmp');
  const dirTmp = path.join(fTmp.stateDir, 'extensions', OPENCLAW_RESOLVER_PLUGIN_ID);
  fs.mkdirSync(dirTmp, { recursive: true });
  for (const [name, content] of Object.entries(priorFiles)) fs.writeFileSync(path.join(dirTmp, name), content);
  const orphanTmp = path.join(dirTmp, 'openclaw.plugin.json.gskills-tmp-4242-0123456789ab');
  fs.writeFileSync(orphanTmp, 'partial temp write');
  writeJson(fTmp.cfgPath, {
    plugins: {
      allow: ['other-plugin', OPENCLAW_RESOLVER_PLUGIN_ID],
      installs: { [OPENCLAW_RESOLVER_PLUGIN_ID]: { installPath: dirTmp, sourcePath: dirTmp } },
      entries: { [OPENCLAW_RESOLVER_PLUGIN_ID]: entryBefore },
    },
  });
  writeJson(fTmp.paths.journal, {
    id: 'inst-detach-tmp', status: 'rolling_back', touched_restored: true, touched: [],
    ops: [{
      id: 'op-detach-tmp', kind: 'openclaw_plugin_detach', target: dirTmp, status: 'applied', rollback_state: 'in_progress',
      meta: { state_dir: fTmp.stateDir },
      before: { existed: true, had_prior_files: true, prior_files: priorFiles, had_prior_registration: true, entry_before: entryBefore, was_in_allow: true, state_dir: fTmp.stateDir },
    }],
  }, 0o600);
  rollback(fTmp.paths, {
    opHandlers: { openclaw_plugin_detach: (op, ctx) => rollbackOpenclawPluginDetachOp(op, { ...ctx, paths: fTmp.paths, env: fTmp.env }) },
  });
  expect(fs.existsSync(orphanTmp)).toBe(false);
  expect(readJson(fTmp.paths.journal).status).toBe('rolled_back');

  // Partial-files crash boundary: only 2 of 4 prior managed files written before crash -> retry completes remaining files + config
  const fPart = makeMockOpenclawCliFixture('detach-partial-files');
  const dirPart = path.join(fPart.stateDir, 'extensions', OPENCLAW_RESOLVER_PLUGIN_ID);
  fs.mkdirSync(dirPart, { recursive: true });
  fs.writeFileSync(path.join(dirPart, OPENCLAW_PLUGIN_FILES[0]), priorFiles[OPENCLAW_PLUGIN_FILES[0]]);
  fs.writeFileSync(path.join(dirPart, OPENCLAW_PLUGIN_FILES[1]), priorFiles[OPENCLAW_PLUGIN_FILES[1]]);
  writeJson(fPart.cfgPath, { plugins: { allow: ['other-plugin'], entries: {}, installs: {} } });
  writeJson(fPart.paths.journal, {
    id: 'inst-detach-part', status: 'rolling_back', touched_restored: true, touched: [],
    ops: [{
      id: 'op-detach-part', kind: 'openclaw_plugin_detach', target: dirPart, status: 'applied', rollback_state: 'in_progress',
      meta: { state_dir: fPart.stateDir },
      before: { existed: true, had_prior_files: true, prior_files: priorFiles, had_prior_registration: true, entry_before: entryBefore, was_in_allow: true, state_dir: fPart.stateDir },
    }],
  }, 0o600);
  rollback(fPart.paths, {
    opHandlers: { openclaw_plugin_detach: (op, ctx) => rollbackOpenclawPluginDetachOp(op, { ...ctx, paths: fPart.paths, env: fPart.env }) },
  });
  for (const [name, content] of Object.entries(priorFiles)) expect(fs.readFileSync(path.join(dirPart, name), 'utf8')).toBe(content);
  expect(readJson(fPart.cfgPath).plugins.entries[OPENCLAW_RESOLVER_PLUGIN_ID]).toEqual(entryBefore);
  expect(readJson(fPart.cfgPath).plugins.allow).toEqual(['other-plugin', OPENCLAW_RESOLVER_PLUGIN_ID]);

  // Negative controls: post-detach managed edit, unexpected post-detach file in vacated dir, symlink, and foreign registration MUST block
  const fNeg = makeMockOpenclawCliFixture('detach-neg');
  const dirNeg = path.join(fNeg.stateDir, 'extensions', OPENCLAW_RESOLVER_PLUGIN_ID);
  fs.mkdirSync(dirNeg, { recursive: true });
  fs.writeFileSync(path.join(dirNeg, 'index.js'), '// user wrote a new managed index.js after detach\n');
  writeJson(fNeg.cfgPath, { plugins: { entries: {}, installs: {} } });
  const baseNegOp = {
    id: 'op-detach-neg',
    kind: 'openclaw_plugin_detach',
    target: dirNeg,
    status: 'applied',
    meta: { state_dir: fNeg.stateDir },
    before: {
      existed: true, had_prior_files: true, prior_files: priorFiles,
      had_prior_registration: true, entry_before: entryBefore, was_in_allow: false, state_dir: fNeg.stateDir,
    },
  };
  expectRollbackBlocked(() => rollbackOpenclawPluginDetachOp(baseNegOp, { paths: fNeg.paths, env: fNeg.env }));
  expect(fs.readFileSync(path.join(dirNeg, 'index.js'), 'utf8')).toContain('user wrote a new managed index.js');

  fs.unlinkSync(path.join(dirNeg, 'index.js'));
  fs.writeFileSync(path.join(dirNeg, 'custom.txt'), 'unexpected post-detach file');
  expectRollbackBlocked(() => rollbackOpenclawPluginDetachOp(baseNegOp, { paths: fNeg.paths, env: fNeg.env }));
  expect(fs.readFileSync(path.join(dirNeg, 'custom.txt'), 'utf8')).toBe('unexpected post-detach file');
  fs.unlinkSync(path.join(dirNeg, 'custom.txt'));
  fs.symlinkSync('/tmp/does-not-exist-target', path.join(dirNeg, 'worker.js'));
  expectRollbackBlocked(() => rollbackOpenclawPluginDetachOp(baseNegOp, { paths: fNeg.paths, env: fNeg.env }));

  fs.unlinkSync(path.join(dirNeg, 'worker.js'));
  writeJson(fNeg.cfgPath, {
    plugins: { installs: { [OPENCLAW_RESOLVER_PLUGIN_ID]: { installPath: path.join(fNeg.root, 'foreign-plugin') } } },
  });
  expectRollbackBlocked(() => rollbackOpenclawPluginDetachOp(baseNegOp, { paths: fNeg.paths, env: fNeg.env }));
}, 60_000);

test('openclaw_plugin managed-scope rule preserves adjacent user files across pending/applied/retry, handles empty prior_files & missing target, and recovers mid-config crashes', () => {
  const priorFiles = makeManagedPluginFiles('prior-upg');
  const upgradedFiles = makeManagedPluginFiles('upgraded');
  const intendedDigests = Object.fromEntries(Object.entries(upgradedFiles).map(([k, v]) => [k, sha256(v)]));

  // 1. Both pending interrupted upgrade AND completed applied upgrade with adjacent user files & subdir succeed and preserve user files
  for (const opStatus of ['pending', 'applied']) {
    const f = makeMockOpenclawCliFixture('oc-adj-' + opStatus);
    const pluginDir = path.join(f.stateDir, 'extensions', OPENCLAW_RESOLVER_PLUGIN_ID);
    fs.mkdirSync(path.join(pluginDir, 'user-dir'), { recursive: true });
    for (const [k, v] of Object.entries(upgradedFiles)) fs.writeFileSync(path.join(pluginDir, k), v);
    // Compute op.digest BEFORE adding user files so op.digest differs from current pathDigest(pluginDir)!
    const digestWithoutUserFiles = pathDigest(pluginDir);
    fs.writeFileSync(path.join(pluginDir, 'USER_NOTES.md'), 'personal-note-' + opStatus + '\n');
    fs.writeFileSync(path.join(pluginDir, 'user-dir', 'keep.txt'), 'nested-note-' + opStatus + '\n');
    writeJson(f.cfgPath, {
      plugins: {
        installs: { [OPENCLAW_RESOLVER_PLUGIN_ID]: { installPath: pluginDir } },
        entries: { [OPENCLAW_RESOLVER_PLUGIN_ID]: { enabled: true } },
      },
    });
    const op = {
      id: 'op-oc-' + opStatus,
      kind: 'openclaw_plugin',
      target: pluginDir,
      status: opStatus,
      digest: opStatus === 'applied' ? digestWithoutUserFiles : undefined,
      meta: { state_dir: f.stateDir, intended_file_digests: intendedDigests },
      before: {
        existed: true, had_prior_files: true, prior_files: priorFiles,
        had_prior_registration: true, entry_before: { enabled: true }, state_dir: f.stateDir,
      },
    };
    const res = rollbackOpenclawPluginOp(op, { paths: f.paths, env: f.env });
    expect(res.status, opStatus).toBe('restored');
    for (const [k, v] of Object.entries(priorFiles)) {
      expect(fs.readFileSync(path.join(pluginDir, k), 'utf8'), opStatus + ' ' + k).toBe(v);
    }
    expect(fs.readFileSync(path.join(pluginDir, 'USER_NOTES.md'), 'utf8')).toBe('personal-note-' + opStatus + '\n');
    expect(fs.readFileSync(path.join(pluginDir, 'user-dir', 'keep.txt'), 'utf8')).toBe('nested-note-' + opStatus + '\n');
  }

  // 2. Crash-retry reconciliation when managed files already restored + adjacent user file present
  const fRec = makeMockOpenclawCliFixture('oc-reconcile-adj');
  const dirRec = path.join(fRec.stateDir, 'extensions', OPENCLAW_RESOLVER_PLUGIN_ID);
  fs.mkdirSync(dirRec, { recursive: true });
  for (const [k, v] of Object.entries(priorFiles)) fs.writeFileSync(path.join(dirRec, k), v);
  fs.writeFileSync(path.join(dirRec, 'USER_NOTES.md'), 'adjacent-survives\n');
  writeJson(fRec.cfgPath, {
    plugins: {
      installs: { [OPENCLAW_RESOLVER_PLUGIN_ID]: { installPath: dirRec } },
      entries: { [OPENCLAW_RESOLVER_PLUGIN_ID]: { enabled: true } },
    },
  });
  const resRec = rollbackOpenclawPluginOp({
    id: 'op-oc-rec', kind: 'openclaw_plugin', target: dirRec, status: 'applied', rollback_state: 'in_progress',
    meta: { state_dir: fRec.stateDir, intended_file_digests: intendedDigests },
    before: { existed: true, had_prior_files: true, prior_files: priorFiles, had_prior_registration: true, entry_before: { enabled: true }, state_dir: fRec.stateDir },
  }, { paths: fRec.paths, env: fRec.env, resuming: true });
  expect(resRec.reconciled).toBe(true);
  expect(fs.readFileSync(path.join(dirRec, 'USER_NOTES.md'), 'utf8')).toBe('adjacent-survives\n');

  // 3. Pre-existing directory with ONLY adjacent user file (existed:true, had_prior_files:false, prior_files:{})
  const fEmpty = makeMockOpenclawCliFixture('oc-empty-prior');
  const dirEmpty = path.join(fEmpty.stateDir, 'extensions', OPENCLAW_RESOLVER_PLUGIN_ID);
  fs.mkdirSync(dirEmpty, { recursive: true });
  for (const [k, v] of Object.entries(upgradedFiles)) fs.writeFileSync(path.join(dirEmpty, k), v);
  fs.writeFileSync(path.join(dirEmpty, 'USER_NOTES.md'), 'pre-existing-user-file\n');
  writeJson(fEmpty.cfgPath, { plugins: { entries: {}, installs: {} } });
  const resEmpty = rollbackOpenclawPluginOp({
    id: 'op-oc-empty', kind: 'openclaw_plugin', target: dirEmpty, status: 'pending',
    meta: { state_dir: fEmpty.stateDir, intended_file_digests: intendedDigests },
    before: { existed: true, had_prior_files: false, prior_files: {}, had_prior_registration: false, state_dir: fEmpty.stateDir },
  }, { paths: fEmpty.paths, env: fEmpty.env });
  expect(resEmpty.status).toBe('restored');
  for (const name of OPENCLAW_PLUGIN_FILES) expect(fs.existsSync(path.join(dirEmpty, name))).toBe(false);
  expect(fs.readFileSync(path.join(dirEmpty, 'USER_NOTES.md'), 'utf8')).toBe('pre-existing-user-file\n');

  // 4. Missing op.target is guarded (no unguarded lstatSync TypeError)
  const fMiss = makeMockOpenclawCliFixture('oc-missing-target');
  expect(rollbackOpenclawPluginOp({ id: 'op-miss-1', kind: 'openclaw_plugin', status: 'pending', before: {} }, { paths: fMiss.paths, env: fMiss.env }).status).toBe('noop');
  expectRollbackBlocked(() => rollbackOpenclawPluginOp({ id: 'op-miss-2', kind: 'openclaw_plugin', status: 'applied', before: { existed: true } }, { paths: fMiss.paths, env: fMiss.env }));

  // 5. Mid-config crash retry on openclaw_plugin upgrade rollback (allow cleaned -> fail on enabled -> retry completes enabled, conv, files)
  const fCfg = makeMockOpenclawCliFixture('oc-mid-config-retry');
  const dirCfg = path.join(fCfg.stateDir, 'extensions', OPENCLAW_RESOLVER_PLUGIN_ID);
  fs.mkdirSync(dirCfg, { recursive: true });
  for (const [k, v] of Object.entries(upgradedFiles)) fs.writeFileSync(path.join(dirCfg, k), v);
  fs.writeFileSync(path.join(dirCfg, 'USER_NOTES.md'), 'survives-mid-config\n');
  writeJson(fCfg.cfgPath, {
    plugins: {
      allow: ['other-plugin', OPENCLAW_RESOLVER_PLUGIN_ID],
      installs: { [OPENCLAW_RESOLVER_PLUGIN_ID]: { installPath: dirCfg } },
      entries: { [OPENCLAW_RESOLVER_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
    },
  });
  writeJson(fCfg.paths.journal, {
    id: 'inst-oc-cfg', status: 'failed', touched: [],
    ops: [{
      id: 'op-oc-cfg', kind: 'openclaw_plugin', target: dirCfg, status: 'applied',
      meta: { state_dir: fCfg.stateDir, allow_entry_added: true, intended_file_digests: intendedDigests },
      before: {
        existed: true, had_prior_files: true, prior_files: priorFiles, had_prior_registration: true,
        entry_before: { enabled: false, hooks: { allowConversationAccess: false } }, state_dir: fCfg.stateDir,
      },
    }],
  }, 0o600);
  expect(() => rollback(fCfg.paths, {
    opHandlers: {
      openclaw_plugin: (op, ctx) => rollbackOpenclawPluginOp(op, { ...ctx, paths: fCfg.paths, env: { ...fCfg.env, MOCK_OC_FAIL_STEP: 'enabled' } }),
    },
  })).toThrow(/GSKILLS_ROLLBACK_BLOCKED|Rollback is incomplete/);
  // plugins.allow already removed before failure; retry skips allow and finishes enabled=false, conv=false, files
  expect(readJson(fCfg.cfgPath).plugins.allow).toEqual(['other-plugin']);
  fCfg.clearCalls();
  rollback(fCfg.paths, {
    opHandlers: {
      openclaw_plugin: (op, ctx) => rollbackOpenclawPluginOp(op, { ...ctx, paths: fCfg.paths, env: fCfg.env }),
    },
  });
  const cfgAfter = readJson(fCfg.cfgPath);
  expect(cfgAfter.plugins.allow).toEqual(['other-plugin']);
  expect(cfgAfter.plugins.entries[OPENCLAW_RESOLVER_PLUGIN_ID].enabled).toBe(false);
  expect(cfgAfter.plugins.entries[OPENCLAW_RESOLVER_PLUGIN_ID].hooks.allowConversationAccess).toBe(false);
  expect(fCfg.readCalls().some((a) => a[0] === 'config' && a[2] === 'plugins.allow')).toBe(false);
  expect(fs.readFileSync(path.join(dirCfg, 'USER_NOTES.md'), 'utf8')).toBe('survives-mid-config\n');
  expect(fs.readFileSync(path.join(dirCfg, 'index.js'), 'utf8')).toBe(priorFiles['index.js']);

  // 5b. --force with unreadable JSON5 openclaw.json + failing config get MUST NOT silently skip allow/config cleanup and mark op rolled_back
  const fBadCfg = makeMockOpenclawCliFixture('oc-force-unreadable-cfg');
  const dirBadCfg = path.join(fBadCfg.stateDir, 'extensions', OPENCLAW_RESOLVER_PLUGIN_ID);
  fs.mkdirSync(dirBadCfg, { recursive: true });
  for (const [k, v] of Object.entries(upgradedFiles)) fs.writeFileSync(path.join(dirBadCfg, k), v);
  fs.writeFileSync(fBadCfg.cfgPath, '{ // JSON5 comment making JSON.parse fail\n  plugins: { allow: ["gskills-skill-resolver"] }\n}\n');
  const badCfgOp = {
    id: 'op-oc-badcfg', kind: 'openclaw_plugin', target: dirBadCfg, status: 'applied',
    meta: { state_dir: fBadCfg.stateDir, allow_entry_added: true, intended_file_digests: intendedDigests },
    before: { existed: true, had_prior_files: true, prior_files: priorFiles, had_prior_registration: true, entry_before: { enabled: true }, state_dir: fBadCfg.stateDir },
  };
  expectRollbackBlocked(() => rollbackOpenclawPluginOp(badCfgOp, { paths: fBadCfg.paths, env: fBadCfg.env, force: true }));
  // And with no openclaw CLI on PATH, --force also refuses to drop config cleanup
  expectRollbackBlocked(() => rollbackOpenclawPluginOp(badCfgOp, { paths: fBadCfg.paths, env: { ...fBadCfg.env, PATH: '/nonexistent' }, force: true }));

  // 6. Negative control: genuine user edit to a managed file STILL blocks without --force
  const fNeg = makeMockOpenclawCliFixture('oc-neg-managed-edit');
  const dirNeg = path.join(fNeg.stateDir, 'extensions', OPENCLAW_RESOLVER_PLUGIN_ID);
  fs.mkdirSync(dirNeg, { recursive: true });
  for (const [k, v] of Object.entries(upgradedFiles)) fs.writeFileSync(path.join(dirNeg, k), v);
  fs.writeFileSync(path.join(dirNeg, OPENCLAW_PLUGIN_FILES[0]), '// genuine user edit to managed package.json\n');
  writeJson(fNeg.cfgPath, {
    plugins: {
      installs: { [OPENCLAW_RESOLVER_PLUGIN_ID]: { installPath: dirNeg } },
      entries: { [OPENCLAW_RESOLVER_PLUGIN_ID]: { enabled: true } },
    },
  });
  expectRollbackBlocked(() => rollbackOpenclawPluginOp({
    id: 'op-oc-neg', kind: 'openclaw_plugin', target: dirNeg, status: 'applied',
    meta: { state_dir: fNeg.stateDir, intended_file_digests: intendedDigests },
    before: { existed: true, had_prior_files: true, prior_files: priorFiles, had_prior_registration: true, entry_before: { enabled: true }, state_dir: fNeg.stateDir },
  }, { paths: fNeg.paths, env: fNeg.env }));
  expect(fs.readFileSync(path.join(dirNeg, OPENCLAW_PLUGIN_FILES[0]), 'utf8')).toContain('genuine user edit');
}, 60_000);

test('restoreJournal transitions phase-monotonically out of rollback_incomplete before hermesRollback and postCleanup', () => {
  // Case A: all previously unhandled ops resolved without --host-steps-done, then hermesRollback throws
  const rootA = testDir('rb-phase-hermes');
  const pathsA = gskillsPaths(makeEnv(rootA));
  fs.mkdirSync(pathsA.gskills, { recursive: true });
  writeJson(pathsA.journal, {
    id: 'inst-phase-a', status: 'rollback_incomplete', rollback_incomplete: true, touched_restored: true, touched: [],
    ops: [{ id: 'op-h-1', kind: 'custom_host_op', target: path.join(rootA, 'step'), status: 'applied' }],
    unhandled_ops: [{ id: 'op-h-1', kind: 'custom_host_op', target: path.join(rootA, 'step'), inverse_argv: ['echo', 'undo'] }],
    hermes_tx: { id: 'h-a' }, rollback_steps: {},
  }, 0o600);
  expect(() => rollback(pathsA, {
    opHandlers: { custom_host_op: () => ({ status: 'restored', surgical: true }) },
    hermesRollback: () => { throw new Error('HERMES_CRASH'); },
  })).toThrow(/HERMES_CRASH/);
  const jA = readJson(pathsA.journal);
  expect(jA.ops[0].status).toBe('rolled_back');
  expect(jA.status).toBe('rolling_back');
  expect(jA.rollback_incomplete).toBeUndefined();
  expect(jA.unhandled_ops).toBeUndefined();
  expect(classifyJournal(inspectJournal(pathsA))).toBe('rolling_back');
  // Retry succeeds cleanly without --host-steps-done
  const resA = rollback(pathsA, {
    opHandlers: { custom_host_op: () => { throw new Error('must not rerun already rolled_back op'); } },
    hermesRollback: () => ({ rolledBack: true }),
  });
  expect(resA.incomplete).toBe(false);
  expect(readJson(pathsA.journal).status).toBe('rolled_back');

  // Case B: ops + hermes succeed, postCleanup step 1 succeeds and step 2 throws
  const rootB = testDir('rb-phase-cleanup');
  const pathsB = gskillsPaths(makeEnv(rootB));
  fs.mkdirSync(pathsB.gskills, { recursive: true });
  writeJson(pathsB.journal, {
    id: 'inst-phase-b', status: 'rollback_incomplete', rollback_incomplete: true, touched_restored: true, touched: [],
    ops: [{ id: 'op-c-1', kind: 'custom_host_op', target: path.join(rootB, 'step'), status: 'applied' }],
    unhandled_ops: [{ id: 'op-c-1', kind: 'custom_host_op', target: path.join(rootB, 'step'), inverse_argv: ['echo', 'undo'] }],
    hermes_tx: { id: 'h-b' }, rollback_steps: {},
  }, 0o600);
  let step1Runs = 0;
  let step2Runs = 0;
  expect(() => rollback(pathsB, {
    opHandlers: { custom_host_op: () => ({ status: 'restored', surgical: true }) },
    hermesRollback: () => ({ rolledBack: true }),
    postCleanup: (_res, step) => {
      step('cleanup-1', () => { step1Runs++; });
      step('cleanup-2', () => { step2Runs++; throw new Error('CLEANUP_STEP2_CRASH'); });
    },
  })).toThrow(/CLEANUP_STEP2_CRASH/);
  const jB = readJson(pathsB.journal);
  expect(jB.status).toBe('rolling_back');
  expect(jB.rollback_incomplete).toBeUndefined();
  expect(jB.unhandled_ops).toBeUndefined();
  expect(jB.hermes_rolled_back).toBe(true);
  expect(jB.rollback_cleanup.done_steps).toEqual(['cleanup-1']);
  // Retry skips ops, hermes, and cleanup-1, runs only cleanup-2 and finishes rolled_back
  rollback(pathsB, {
    opHandlers: { custom_host_op: () => { throw new Error('must not rerun op'); } },
    hermesRollback: () => { throw new Error('must not rerun hermes'); },
    postCleanup: (_res, step) => {
      step('cleanup-1', () => { step1Runs++; });
      step('cleanup-2', () => { step2Runs++; });
    },
  });
  expect(step1Runs).toBe(1);
  expect(step2Runs).toBe(2);
  expect(readJson(pathsB.journal).status).toBe('rolled_back');

  // Case C: 2 previously unhandled ops where 1 resolves and 1 stays unhandled, then hermesRollback throws -> disk unhandled_ops shrinks to ONLY the 1 remaining op
  const rootC = testDir('rb-phase-partial-unhandled');
  const pathsC = gskillsPaths(makeEnv(rootC));
  fs.mkdirSync(pathsC.gskills, { recursive: true });
  writeJson(pathsC.journal, {
    id: 'inst-phase-c', status: 'rollback_incomplete', rollback_incomplete: true, touched_restored: true, touched: [],
    ops: [
      { id: 'op-resolved', kind: 'resolvable_op', target: path.join(rootC, 'a'), status: 'applied' },
      { id: 'op-still-unhandled', kind: 'unknown_future_op', target: path.join(rootC, 'b'), status: 'applied', inverse_argv: ['echo', 'b'] },
    ],
    unhandled_ops: [
      { id: 'op-resolved', kind: 'resolvable_op', target: path.join(rootC, 'a'), inverse_argv: ['echo', 'a'] },
      { id: 'op-still-unhandled', kind: 'unknown_future_op', target: path.join(rootC, 'b'), inverse_argv: ['echo', 'b'] },
    ],
    hermes_tx: { id: 'h-c' }, rollback_steps: {},
  }, 0o600);
  expect(() => rollback(pathsC, {
    opHandlers: { resolvable_op: () => ({ status: 'restored', surgical: true }) },
    hermesRollback: () => { throw new Error('HERMES_PARTIAL_CRASH'); },
  })).toThrow(/HERMES_PARTIAL_CRASH/);
  const jC = readJson(pathsC.journal);
  expect(jC.status).toBe('rollback_incomplete');
  expect(jC.rollback_incomplete).toBe(true);
  expect(jC.ops.find((o) => o.id === 'op-resolved').status).toBe('rolled_back');
  expect(jC.unhandled_ops.map((u) => u.id)).toEqual(['op-still-unhandled']);
}, 60_000);

test('openclaw_plugin pending op blocks non-forced rollback on foreign registration and --force cleans unsafe non-prior managed paths', () => {
  const makeFixture = (label, { hadPriorRegistration, registerAtTarget = false }) => {
    const root = testDir('rb-pending-foreign-' + label);
    const env = makeEnv(root);
    const stateDir = path.join(root, 'openclaw-state');
    const targetDir = path.join(root, 'target-plugin');
    const foreignDir = path.join(root, 'foreign-plugin');
    const binDir = path.join(root, 'bin');
    const logFile = path.join(root, 'openclaw-calls.log');
    const cfgPath = path.join(stateDir, 'openclaw.json');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    fs.mkdirSync(foreignDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const ocBin = path.join(binDir, 'openclaw');
    fs.writeFileSync(ocBin, [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const logFile = ' + JSON.stringify(logFile) + ';',
      'const cfgPath = ' + JSON.stringify(cfgPath) + ';',
      'const args = process.argv.slice(2);',
      'fs.appendFileSync(logFile, JSON.stringify(args) + String.fromCharCode(10));',
      'const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));',
      'if (args[0] === "plugins" && args[1] === "uninstall") {',
      '  delete cfg.plugins?.installs?.["gskills-skill-resolver"];',
      '  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));',
      '} else if (args[0] === "config" && args[1] === "unset" && args[2] === "plugins.entries.gskills-skill-resolver") {',
      '  delete cfg.plugins?.entries?.["gskills-skill-resolver"];',
      '  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));',
      '} else if (args[0] === "config" && args[1] === "set" && args[2] === "plugins.entries.gskills-skill-resolver.enabled") {',
      '  cfg.plugins.entries["gskills-skill-resolver"].enabled = (args[3] === "true");',
      '  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));',
      '}',
      'process.exit(0);',
    ].join('\n') + '\n', { mode: 0o755 });

    const regDir = registerAtTarget ? targetDir : foreignDir;
    writeJson(cfgPath, {
      plugins: {
        installs: { [OPENCLAW_RESOLVER_PLUGIN_ID]: { installPath: regDir, sourcePath: regDir } },
        entries: { [OPENCLAW_RESOLVER_PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
        load: { paths: [regDir] },
      },
    });

    const priorFiles = {
      'openclaw.plugin.json': '{"id":"gskills-skill-resolver","version":"1.0.0"}\n',
      'package.json': '{"name":"gskills-skill-resolver","version":"1.0.0"}\n',
      'index.js': '// prior index\n',
      'worker.js': '// prior worker\n',
    };
    for (const [k, v] of Object.entries(priorFiles)) {
      fs.writeFileSync(path.join(targetDir, k), v);
    }

    const op = {
      id: 'op-pending-' + label,
      kind: 'openclaw_plugin',
      status: 'pending',
      target: targetDir,
      before: {
        existed: true,
        had_prior_registration: hadPriorRegistration,
        had_prior_files: true,
        prior_files: priorFiles,
        entry_before: hadPriorRegistration ? { enabled: false } : null,
        state_dir: stateDir,
      },
      meta: { state_dir: stateDir, allow_entry_added: false, intended_file_digests: {} },
    };
    const ocEnv = { ...env, PATH: binDir + ':' + (env.PATH ?? ''), OPENCLAW_STATE_DIR: stateDir };
    const readCalls = () => (fs.existsSync(logFile)
      ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : []);
    return { root, targetDir, foreignDir, cfgPath, op, ocEnv, readCalls, paths: gskillsPaths(ocEnv) };
  };

  // Case A: pending op with !had_prior_registration must block non-forced rollback when a foreign plugin is registered
  const a = makeFixture('no-prior', { hadPriorRegistration: false });
  expect(() => rollbackOpenclawPluginOp(a.op, { paths: a.paths, env: a.ocEnv, force: false })).toThrow(/Cannot verify the OpenClaw plugin registration/);
  expect(a.readCalls()).toEqual([]);
  const cfgA = readJson(a.cfgPath);
  expect(cfgA.plugins.installs[OPENCLAW_RESOLVER_PLUGIN_ID].installPath).toBe(a.foreignDir);
  expect(cfgA.plugins.entries[OPENCLAW_RESOLVER_PLUGIN_ID].enabled).toBe(true);

  // Case B: pending op with had_prior_registration (entry_before disabled) must also block instead of mutating foreign plugin
  const b = makeFixture('had-prior', { hadPriorRegistration: true });
  expect(() => rollbackOpenclawPluginOp(b.op, { paths: b.paths, env: b.ocEnv, force: false })).toThrow(/Cannot verify the OpenClaw plugin registration/);
  expect(b.readCalls()).toEqual([]);
  expect(readJson(b.cfgPath).plugins.entries[OPENCLAW_RESOLVER_PLUGIN_ID].enabled).toBe(true);

  // Case C (positive control): same-target registration still restores cleanly without --force
  const c = makeFixture('same-target', { hadPriorRegistration: false, registerAtTarget: true });
  const resC = rollbackOpenclawPluginOp(c.op, { paths: c.paths, env: c.ocEnv, force: false });
  expect(resC.status).toBe('restored');
  expect(c.readCalls().some((argv) => argv[0] === 'plugins' && argv[1] === 'uninstall')).toBe(true);
  expect(readJson(c.cfgPath).plugins.installs[OPENCLAW_RESOLVER_PLUGIN_ID]).toBeUndefined();

  // Case D: --force cleans up a symlink at a non-prior managed name without touching its target, and replaces a symlinked empty-prior target
  const rootD = testDir('rb-force-unsafe-managed');
  const envD = makeEnv(rootD);
  const stateDirD = path.join(rootD, 'openclaw-state');
  const targetD = path.join(rootD, 'target-non-prior');
  const outsideFile = path.join(rootD, 'outside-precious.txt');
  fs.mkdirSync(stateDirD, { recursive: true });
  fs.mkdirSync(targetD, { recursive: true });
  writeJson(path.join(stateDirD, 'openclaw.json'), { plugins: {} });
  fs.writeFileSync(outsideFile, 'do-not-delete\n');
  const partialPrior = {
    'openclaw.plugin.json': '{"id":"gskills-skill-resolver","version":"1.0.0"}\n',
    'package.json': '{"name":"gskills-skill-resolver","version":"1.0.0"}\n',
    'index.js': '// prior index\n',
  };
  for (const [k, v] of Object.entries(partialPrior)) fs.writeFileSync(path.join(targetD, k), v);
  fs.symlinkSync(outsideFile, path.join(targetD, 'worker.js'));
  const opD = {
    id: 'op-force-symlink-non-prior',
    kind: 'openclaw_plugin',
    status: 'applied',
    target: targetD,
    before: { existed: true, had_prior_registration: false, had_prior_files: true, prior_files: partialPrior, state_dir: stateDirD },
    meta: { state_dir: stateDirD, allow_entry_added: false, intended_file_digests: {} },
  };
  expect(() => rollbackOpenclawPluginOp(opD, { paths: gskillsPaths(envD), env: { ...envD, OPENCLAW_STATE_DIR: stateDirD }, force: false }))
    .toThrow(/refusing to overwrite concurrent edits/);
  const resD = rollbackOpenclawPluginOp(opD, { paths: gskillsPaths(envD), env: { ...envD, OPENCLAW_STATE_DIR: stateDirD }, force: true });
  expect(resD.status).toBe('restored');
  expect(fs.lstatSync(path.join(targetD, 'worker.js'), { throwIfNoEntry: false })).toBeUndefined();
  expect(fs.readFileSync(outsideFile, 'utf8')).toBe('do-not-delete\n');

  const emptyTarget = path.join(rootD, 'empty-prior-target');
  fs.symlinkSync(outsideFile, emptyTarget);
  const opEmpty = {
    id: 'op-force-empty-prior-symlink',
    kind: 'openclaw_plugin',
    status: 'applied',
    target: emptyTarget,
    before: { existed: true, had_prior_registration: false, had_prior_files: false, prior_files: {}, state_dir: stateDirD },
    meta: { state_dir: stateDirD, allow_entry_added: false, intended_file_digests: {} },
  };
  expect(() => rollbackOpenclawPluginOp(opEmpty, { paths: gskillsPaths(envD), env: { ...envD, OPENCLAW_STATE_DIR: stateDirD }, force: false }))
    .toThrow(/no longer a regular directory/);
  const resEmpty = rollbackOpenclawPluginOp(opEmpty, { paths: gskillsPaths(envD), env: { ...envD, OPENCLAW_STATE_DIR: stateDirD }, force: true });
  expect(resEmpty.status).toBe('restored');
  expect(fs.lstatSync(emptyTarget).isDirectory()).toBe(true);
  expect(fs.readFileSync(outsideFile, 'utf8')).toBe('do-not-delete\n');
}, 60_000);
