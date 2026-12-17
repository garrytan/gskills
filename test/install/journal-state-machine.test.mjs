import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { withLocks } from '../../lib/follow/apply.mjs';
import { GskillsError } from '../../lib/install/errors.mjs';
import {
  canRecoverInterruptedCodexMigration,
  classifyJournal,
  evaluateJournalLockPolicy,
  isValidJournalShape,
  Journal,
  JOURNAL_OP_KINDS,
  makeRollbackIncompleteError,
  quarantineJournal,
  ROLLBACK_PHASES,
  rollback,
  rollbackOps,
  writeJournal,
} from '../../lib/install/journal.mjs';
import { inspectFolderInventory, inventoryDigest } from '../../lib/install/folder-host.mjs';
import { buildRollbackDeps, parseArgs, takeLock } from '../../lib/install/main.mjs';
import { doctor } from '../../lib/install/receipt.mjs';
import { applyCodexMigration, planCodexMigration } from '../../lib/install/codex-migrate.mjs';
import { detachOpenclawPlugin, rollbackOpenclawPluginDetachOp, rollbackOpenclawPluginOp } from '../../lib/install/openclaw-plugin.mjs';
import { refreshPluginHosts } from '../../lib/install/plugin-host.mjs';
import { pruneResolverBundles, reindexStandaloneCatalogs, tryNonBlockingLock, tryNonBlockingLockDetailed } from '../../lib/install/resolver.mjs';
import { pruneGenerations } from '../../lib/install/sync-state.mjs';
import { gskillsPaths, sha256 } from '../../lib/install/util.mjs';
import {
  bun,
  install,
  isolatedPath,
  jsonError,
  makeEnv,
  makeFakeGbrainShim,
  makeSource,
  readJson,
  REPO,
  run,
  shimBin,
  testDir,
} from './helpers.mjs';

setDefaultTimeout(600_000);

const cli = (args, env) => run(bun(), [path.join(REPO, 'lib', 'install', 'cli.mjs'), ...args], env);

function makePaths(label) {
  const root = testDir(label);
  const env = makeEnv(root, { PATH: isolatedPath() });
  const paths = gskillsPaths(env);
  fs.mkdirSync(paths.gskills, { recursive: true, mode: 0o700 });
  return { root, env, paths };
}

function makeFakeOpenclawShim(root, { configPath, stateDir, workspace = null, inspectExit = 1, inspectJson = null, version = '2026.4.14' } = {}) {
  const agentsCfg = workspace ? { defaults: { workspace }, list: [{ id: 'main', workspace }] } : { list: [] };
  const agentsList = workspace ? [{ id: 'main', workspace }] : [];
  return shimBin(root, {
    openclaw: [
      'if [ "$1" = "--version" ]; then echo ' + JSON.stringify('openclaw ' + version) + '; exit 0; fi',
      'if [ "$1" = "plugins" ] && [ "$2" = "inspect" ]; then',
      inspectJson !== null
        ? '  echo ' + JSON.stringify(JSON.stringify(inspectJson)) + '; exit ' + inspectExit
        : '  echo "Error: plugin not found: $3" >&2; exit 1',
      'fi',
      'if [ "$1" = "agents" ] && [ "$2" = "list" ]; then echo ' + JSON.stringify(JSON.stringify(agentsList)) + '; exit 0; fi',
      'if [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "agents" ]; then echo ' + JSON.stringify(JSON.stringify(agentsCfg)) + '; exit 0; fi',
      'if [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "skills.load.extraDirs" ]; then echo "[]"; exit 0; fi',
      'if [ "$1" = "skills" ] && [ "$2" = "list" ]; then echo "[]"; exit 0; fi',
      'if [ "$1" = "config" ] && [ "$2" = "file" ]; then echo ' + JSON.stringify(configPath) + '; exit 0; fi',
      'exit 0',
    ].join('\n'),
  });
}

describe('PR 3a static invariants: centralized journal I/O and real op kinds', () => {
  test('zero direct paths.journal filesystem I/O outside lib/install/journal.mjs and zero .prev.json writes', () => {
    const violations = [];
    const rawIoRe = /\b(?:readJson|writeJson|readFileSync|writeFileSync|rmSync|existsSync|lstatSync|statSync|renameSync|openSync|unlinkSync)\s*\([^\n;]*paths\.journal\b/;
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.[cm]?js$/.test(e.name)) {
          const rel = path.relative(REPO, full);
          if (rel === 'lib/install/journal.mjs') continue;
          const lines = fs.readFileSync(full, 'utf8').split('\n');
          lines.forEach((line, idx) => {
            if (rawIoRe.test(line)) violations.push(rel + ':' + (idx + 1) + ': ' + line.trim());
          });
        }
      }
    };
    walk(path.join(REPO, 'lib'));
    expect(violations).toEqual([]);
    expect(JOURNAL_OP_KINDS).toEqual(['openclaw_plugin', 'openclaw_plugin_detach', 'pi_extension', 'json_hooks', 'workspace_meta_skill']);
    expect(JOURNAL_OP_KINDS).not.toContain('muse_plugin_detach');

    const { paths } = makePaths('durable-write');
    writeJournal(paths, { schema_version: 1, id: 'j-atomic', status: 'complete', steps: [], touched: [] });
    const entries = fs.readdirSync(paths.gskills);
    expect(entries).toContain('install-journal.json');
    expect(entries.some((n) => n.includes('.prev.json') || n.includes('.gskills-tmp-'))).toBe(false);
    expect(fs.statSync(paths.journal).mode & 0o777).toBe(0o600);
  });
});

describe('7-state classifyJournal, strict shape validation, and fail-closed consumers (R4, R5, R6)', () => {
  test('classifies all 7 journal states accurately and retains legacy status "done"', () => {
    const { root, paths } = makePaths('classify-7');
    expect(classifyJournal(paths).state).toBe('absent');

    writeJournal(paths, { schema_version: 1, id: 'j1', status: 'complete', steps: ['runtime'], touched: [] });
    expect(classifyJournal(paths).state).toBe('complete');

    writeJournal(paths, { schema_version: 1, id: 'j-legacy', status: 'done', steps: [], touched: [] });
    expect(classifyJournal(paths).state).toBe('complete');
    expect(isValidJournalShape({ id: 'j-legacy', status: 'done', touched: [] })).toBe(true);

    writeJournal(paths, { schema_version: 1, id: 'j2', status: 'rolled_back', steps: [], touched: [] });
    expect(classifyJournal(paths).state).toBe('rolled_back');

    writeJournal(paths, { schema_version: 1, id: 'j3', status: 'running', current_step: 'skills', steps: ['runtime'], touched: [] });
    expect(classifyJournal(paths).state).toBe('install_interrupted');

    writeJournal(paths, { schema_version: 1, id: 'j4', status: 'failed', rollback_phase: 'in_progress', rollback_stage: ROLLBACK_PHASES.P3_CATALOG_AND_TOUCHED, steps: [], touched: [] });
    expect(classifyJournal(paths).state).toBe('rollback_in_progress');

    writeJournal(paths, { schema_version: 1, id: 'j5', status: 'failed', rollback_phase: 'in_progress', rollback_incomplete: true, unhandled_ops: [{ id: 'op1', kind: 'custom_op' }], steps: [], touched: [] });
    expect(classifyJournal(paths).state).toBe('rollback_incomplete');

    for (const bad of [
      '{not-json',
      '[]',
      JSON.stringify({ id: 'x', status: 'bogus', touched: [] }),
      JSON.stringify({ id: '', status: 'complete', touched: [] }),
      JSON.stringify({ id: 'x', status: 'complete' }),
      JSON.stringify({ id: 'x', status: 'rolled_back', rollback_incomplete: true, touched: [] }),
      JSON.stringify({ id: 'x', status: 'complete', rollback_incomplete: true, rollback_phase: 'in_progress', touched: [] }),
      JSON.stringify({ id: 'x', status: 'failed', rollback_incomplete: true, unhandled_ops: [null] }),
      JSON.stringify({ id: 'x', status: 'failed', rollback_incomplete: true, unhandled_ops: [{ id: '' }] }),
    ]) {
      fs.writeFileSync(paths.journal, bad);
      expect(classifyJournal(paths).state, bad).toBe('untrusted');
    }

    const decoy = path.join(root, 'decoy.json');
    fs.writeFileSync(decoy, JSON.stringify({ id: 'x', status: 'complete', touched: [] }));
    fs.rmSync(paths.journal, { force: true });
    fs.symlinkSync(decoy, paths.journal);
    expect(classifyJournal(paths)).toMatchObject({ state: 'untrusted', reason: 'symlink' });
    expect(() => writeJournal(paths, { schema_version: 1, id: 'sym', status: 'complete', touched: [] })).toThrow(/not a regular file/);
    fs.unlinkSync(paths.journal);
    fs.mkdirSync(paths.journal);
    expect(classifyJournal(paths)).toMatchObject({ state: 'untrusted', reason: 'directory' });
    fs.rmdirSync(paths.journal);

    // v1.0.2 downgrade recovery: older binary committing terminal status without clearing rollback_phase/stage stays trusted
    writeJournal(paths, { schema_version: 1, id: 'j-v102-rb', status: 'rolled_back', rollback_phase: 'in_progress', rollback_stage: ROLLBACK_PHASES.P5_HERMES, touched: [] });
    expect(classifyJournal(paths).state).toBe('rolled_back');
    writeJournal(paths, { schema_version: 1, id: 'j-v102-res', status: 'complete', rollback_phase: 'in_progress', rollback_stage: ROLLBACK_PHASES.P3_CATALOG_AND_TOUCHED, touched: [] });
    expect(classifyJournal(paths).state).toBe('complete');

    // Legacy v1.0.2 rollback_incomplete journal (status:'complete' without rollback_phase/stage) stays rollback_incomplete
    writeJournal(paths, { schema_version: 1, id: 'j-v102-inc', status: 'complete', rollback_incomplete: true, unhandled_ops: [{ id: 'op:1', kind: 'future_op' }], touched: [] });
    expect(classifyJournal(paths).state).toBe('rollback_incomplete');
  });

  test('canRecoverInterruptedCodexMigration prevents undefined-collapse (R5) and doctor/prune fail closed on untrusted journals (R4)', () => {
    const activeMig = { migration_id: 'mig-42' };
    expect(canRecoverInterruptedCodexMigration({ state: 'absent', journal: null }, activeMig)).toBe(true);
    expect(canRecoverInterruptedCodexMigration({ state: 'rolled_back', journal: { id: 'j1' } }, activeMig)).toBe(true);
    expect(canRecoverInterruptedCodexMigration({ state: 'complete', journal: { id: 'j1', codex_migration: { id: 'other' } } }, activeMig)).toBe(true);
    expect(canRecoverInterruptedCodexMigration({ state: 'complete', journal: { id: 'j1', codex_migration: { id: 'mig-42' } } }, activeMig)).toBe(false);
    expect(canRecoverInterruptedCodexMigration({ state: 'untrusted', journal: null }, activeMig)).toBe(false);
    expect(canRecoverInterruptedCodexMigration({ state: 'install_interrupted', journal: { id: 'j1' } }, activeMig)).toBe(false);
    expect(canRecoverInterruptedCodexMigration({ state: 'rollback_in_progress', journal: { id: 'j1' } }, activeMig)).toBe(false);
    expect(canRecoverInterruptedCodexMigration({ state: 'rollback_incomplete', journal: { id: 'j1' } }, activeMig)).toBe(false);

    const { env, paths } = makePaths('fail-closed-consumers');
    const b1 = path.join(paths.gskills, 'lib-bundles', 'a'.repeat(64));
    const g1 = path.join(paths.gskills, 'app-generations', 'gen-1');
    const g2 = path.join(paths.gskills, 'app-generations', 'gen-2');
    const g3 = path.join(paths.gskills, 'app-generations', 'gen-3');
    for (const d of [b1, g1, g2, g3]) fs.mkdirSync(d, { recursive: true });

    fs.writeFileSync(paths.journal, '{corrupt');
    expect(doctor(paths, env)).toMatchObject({ status: 'error', code: 'GSKILLS_PARTIAL_INSTALL', reason: 'journal_untrusted' });
    expect(pruneResolverBundles(paths)).toEqual({ kept: [], removed: [] });
    expect(fs.existsSync(b1)).toBe(true);
    expect(pruneGenerations(paths, env, { keepExtra: 0 })).toEqual([]);
    expect(fs.existsSync(g1)).toBe(true);

    writeJournal(paths, { schema_version: 1, id: 'j-rb', status: 'failed', rollback_phase: 'in_progress', rollback_stage: ROLLBACK_PHASES.P3_CATALOG_AND_TOUCHED, steps: [], touched: [] });
    expect(doctor(paths, env)).toMatchObject({ status: 'error', code: 'GSKILLS_PARTIAL_INSTALL', reason: 'rollback_in_progress' });

    writeJournal(paths, { schema_version: 1, id: 'j-inc', status: 'failed', rollback_phase: 'in_progress', rollback_incomplete: true, unhandled_ops: [{ id: 'op-x', kind: 'custom_op', inverse_argv: ['host', 'undo'] }], steps: [], touched: [] });
    const dInc = doctor(paths, env);
    expect(dInc).toMatchObject({ status: 'error', code: 'GSKILLS_PARTIAL_INSTALL', reason: 'rollback_incomplete' });
    expect(dInc.fix).toContain('--host-steps-done op-x');
  });
});

describe('4-policy lock matrix, withLocks propagation, and bare OpenClaw host capture (R3, R4, R7)', () => {
  test('enforces all 4 lock policies across journal states and propagates GSKILLS_PARTIAL_INSTALL in withLocks', async () => {
    const { env, paths } = makePaths('lock-matrix');
    const lockFile = path.join(paths.gskills, 'install.lock');

    // rollback_in_progress
    writeJournal(paths, { schema_version: 1, id: 'j-rb', status: 'failed', rollback_phase: 'in_progress', rollback_stage: ROLLBACK_PHASES.P2_HOST_OPS, steps: [], touched: [] });
    expect(evaluateJournalLockPolicy(paths, 'normal_write', { env })).toMatchObject({ allow: false, action: 'block', state: 'rollback_in_progress' });
    expect(evaluateJournalLockPolicy(paths, 'auto_save', { env })).toMatchObject({ allow: false, action: 'skip', state: 'rollback_in_progress' });
    expect(evaluateJournalLockPolicy(paths, 'rollback', { env })).toMatchObject({ allow: true, action: 'allow', state: 'rollback_in_progress' });
    expect(evaluateJournalLockPolicy(paths, 'openclaw_host_save', { env })).toMatchObject({ allow: true, action: 'host_only', state: 'rollback_in_progress' });

    // takeLock releases install.lock cleanly when refusing normal_write or skipping auto_save
    expect(() => takeLock(paths, env, { policy: 'normal_write' })).toThrow(/GSKILLS_PARTIAL_INSTALL|rollback/i);
    expect(fs.existsSync(lockFile)).toBe(false);
    expect(takeLock(paths, env, { policy: 'auto_save' })).toBeNull();
    expect(fs.existsSync(lockFile)).toBe(false);

    // rollback policy acquires lock cleanly
    const relRb = takeLock(paths, env, { policy: 'rollback' });
    expect(typeof relRb).toBe('function');
    expect(fs.existsSync(lockFile)).toBe(true);
    relRb();
    expect(fs.existsSync(lockFile)).toBe(false);

    // untrusted blocks rollback unless allowUntrusted: true
    fs.writeFileSync(paths.journal, '{broken');
    expect(evaluateJournalLockPolicy(paths, 'rollback', { env })).toMatchObject({ allow: false, action: 'block', state: 'untrusted' });
    expect(evaluateJournalLockPolicy(paths, 'rollback', { env, allowUntrusted: true })).toMatchObject({ allow: true, action: 'allow', state: 'untrusted' });
    expect(evaluateJournalLockPolicy(paths, 'openclaw_host_save', { env })).toMatchObject({ allow: true, action: 'host_only', state: 'untrusted' });

    // withLocks propagates non-GSKILLS_USAGE immediately without 60s busy-wait masking
    const fp = { ...paths, followRoot: path.join(paths.gskills, 'follow') };
    const t0 = Date.now();
    let caught = null;
    try { await withLocks(fp, () => {}); } catch (e) { caught = e; }
    // gstack-timing-ok: regression guard proving withLocks aborts immediately instead of spinning its 60s busy-wait
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(caught?.code).toBe('GSKILLS_PARTIAL_INSTALL');
  });

  test('bare OpenClaw gskills mine save still captures host skills (side: partial) during rollback_in_progress (R7)', () => {
    const root = testDir('oc-host-save-rb');
    const stateDir = path.join(root, 'home', '.openclaw');
    const cfgPath = path.join(stateDir, 'openclaw.json');
    const wsSkills = path.join(stateDir, 'workspace', 'skills', 'my-host-skill');
    fs.mkdirSync(wsSkills, { recursive: true });
    fs.writeFileSync(path.join(wsSkills, 'SKILL.md'), '---\nname: my-host-skill\ndescription: Host skill.\n---\n\nHost body v1.\n');
    fs.writeFileSync(cfgPath, JSON.stringify({ agents: { defaults: { workspace: path.join(stateDir, 'workspace') } } }));
    const ocBin = makeFakeOpenclawShim(root, { configPath: cfgPath, stateDir, workspace: path.join(stateDir, 'workspace') });
    const gbBin = makeFakeGbrainShim(root);
    const env = makeEnv(root, { PATH: isolatedPath([ocBin, gbBin]), OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: cfgPath });
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.skills, { recursive: true, mode: 0o700 });
    fs.writeFileSync(paths.state, JSON.stringify({
      schema_version: 1,
      level: 0,
      skills: {},
      harnesses: { openclaw: { state_dir: stateDir, config_path: cfgPath, version: '2026.4.14', mode: 'linked' } },
    }, null, 2));
    writeJournal(paths, {
      schema_version: 1,
      id: 'j-oc-rb',
      status: 'failed',
      rollback_phase: 'in_progress',
      rollback_stage: ROLLBACK_PHASES.P3_CATALOG_AND_TOUCHED,
      steps: [],
      touched: [],
    });

    const r = cli(['mine', 'save', '--json'], env);
    const lines = r.stdout.trim().split('\n').filter(Boolean);
    const payload = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((x) => x && 'stage0_error' in x);
    expect(r.status, r.out).toBe(1);
    expect(payload?.host?.saved?.some((s) => s.name === 'my-host-skill'), r.out).toBe(true);
    expect(payload?.stage0_error).toMatchObject({ code: 'GSKILLS_PARTIAL_INSTALL', reason: 'rollback_in_progress' });
    expect(jsonError(r)).toMatchObject({ code: 'GSKILLS_PARTIAL_INSTALL', side_effects: 'partial' });
  });
});

describe('P0-P7 rollback state machine, crash-resume, v1.0.2 downgrade safety & --host-steps-done', () => {
  test('P0 preflights j.ops before mutating j.touched (Handoff #2) and P1 clears steps into rollback_saved_steps for v1.0.2 --resume safety', () => {
    const { env, paths } = makePaths('p0-p1-downgrade');
    const touchedFile = path.join(paths.gskills, 'settings.txt');
    const backupFile = path.join(paths.journalDir, 'j-p0', 'backup', '0');
    fs.mkdirSync(path.dirname(backupFile), { recursive: true });
    fs.writeFileSync(backupFile, 'before-v1\n');
    fs.writeFileSync(touchedFile, 'after-v2\n');
    const afterDig = sha256(fs.readFileSync(touchedFile));

    const extTarget = path.join(paths.gskills, 'pi-ext.js');
    fs.writeFileSync(extTarget, 'user-edited-ext\n');

    writeJournal(paths, {
      schema_version: 1,
      id: 'j-p0',
      status: 'complete',
      steps: ['runtime', 'skills', 'pi-ext'],
      touched: [{ path: touchedFile, existed: true, backup: backupFile, after: afterDig }],
      ops: [{ id: 'pi_extension:1', kind: 'pi_extension', target: extTarget, before: null, digest: sha256('gskills-written-ext\n'), status: 'applied' }],
    });

    // P0 blocks on edited pi_extension op BEFORE touching touchedFile or mutating journal
    expect(() => rollback(paths, { env })).toThrow(/GSKILLS_ROLLBACK_BLOCKED|changed after gskills wrote it/);
    expect(fs.readFileSync(touchedFile, 'utf8')).toBe('after-v2\n');
    expect(readJson(paths.journal)).toMatchObject({ status: 'complete', steps: ['runtime', 'skills', 'pi-ext'] });

    // Now fix extTarget back to applied digest, crash right after P1_MARK_ROLLING_BACK
    fs.writeFileSync(extTarget, 'gskills-written-ext\n');
    let p1Seen = false;
    expect(() => rollback(paths, {
      env,
      onPhase: (phase) => {
        if (phase === ROLLBACK_PHASES.P1_MARK_ROLLING_BACK) { p1Seen = true; throw new Error('simulated-crash-p1'); }
      },
    })).toThrow('simulated-crash-p1');
    expect(p1Seen).toBe(true);

    const mid = readJson(paths.journal);
    expect(mid.status).toBe('failed');
    expect(mid.rollback_phase).toBe('in_progress');
    expect(mid.steps).toEqual([]);
    expect(mid.rollback_saved_steps).toEqual(['runtime', 'skills', 'pi-ext']);
    expect(classifyJournal(paths).state).toBe('rollback_in_progress');

    // Downgrade proof: v1.0.2 --resume checks prior.steps.includes(step) -> false for all steps;
    // current Journal.open({ resume: true }) refuses rollback_in_progress cleanly.
    for (const s of ['runtime', 'skills', 'pi-ext']) expect(mid.steps.includes(s)).toBe(false);
    expect(() => Journal.open(paths, { resume: true })).toThrow(/rollback/i);

    // Re-running rollback completes cleanly from P1 -> P7
    const done = rollback(paths, { env });
    expect(done.id).toBe('j-p0');
    expect(fs.readFileSync(touchedFile, 'utf8')).toBe('before-v1\n');
    expect(fs.existsSync(extTarget)).toBe(false);
    const fin = readJson(paths.journal);
    expect(fin.status).toBe('rolled_back');
    expect(fin.rollback_phase).toBeUndefined();
    expect(fin.rollback_stage).toBeUndefined();
  });

  test('P2 per-op checkpoints, crash-interval reconciliation (Handoff #1), --host-steps-done, and monotonic rollback_incomplete clear (R8)', () => {
    const { env, paths } = makePaths('p2-ops-crash');
    const piFile = path.join(paths.gskills, 'ext', 'index.js');
    fs.mkdirSync(path.dirname(piFile), { recursive: true });
    fs.writeFileSync(piFile, 'applied-v2\n');
    const claudeCfg = path.join(paths.gskills, 'claude-settings.json');
    fs.writeFileSync(claudeCfg, JSON.stringify({ theme: 'user-edit', hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'env GSKILLS_HOME=' + paths.gskills + ' bun ' + paths.app + '/hooks/gskills-hook.mjs user-prompt --harness claude-code' }] }] } }, null, 2) + '\n');

    writeJournal(paths, {
      schema_version: 1,
      id: 'j-p2',
      status: 'complete',
      steps: ['hooks', 'pi', 'custom'],
      touched: [],
      ops: [
        { id: 'json_hooks:1', kind: 'json_hooks', harness: 'claude-code', target: claudeCfg, before: '{"theme":"old"}\n', before_sha256: sha256('{"theme":"old"}\n'), digest: sha256('stale-digest'), status: 'applied' },
        { id: 'pi_extension:2', kind: 'pi_extension', target: piFile, before: 'prior-v1\n', before_sha256: sha256('prior-v1\n'), digest: sha256('applied-v2\n'), status: 'applied' },
        { id: 'manual_host:3', kind: 'future_host_op', target: '/host/ext', inverse_argv: ['myhost', 'plugin', 'remove', 'gsk'], status: 'applied' },
      ],
      hermes_tx: { id: 'h-1' },
    });

    // Simulate crash inside rollback() P2 handler after onBeforeMutate + disk write, before op.status='rolled_back' persisted
    let sawInProgressOnDisk = false;
    let sawResumingFlag = false;
    expect(() => rollback(paths, {
      env,
      opHandlers: {
        pi_extension: (op, ctx) => {
          if (ctx.dryRun) return { status: 'dry_run' };
          ctx.onBeforeMutate();
          sawInProgressOnDisk = readJson(paths.journal).ops.find((o) => o.id === 'pi_extension:2')?.rollback_state === 'in_progress';
          fs.writeFileSync(op.target, op.before);
          throw new Error('crash-after-pi-write');
        },
      },
    })).toThrow('crash-after-pi-write');
    expect(sawInProgressOnDisk).toBe(true);
    expect(readJson(paths.journal).ops.find((o) => o.id === 'pi_extension:2').rollback_state).toBe('in_progress');

    // Now run full rollback(): pi_extension built-in reconciles its already-restored before-state (resuming=true),
    // json_hooks surgically removes hook preserving user's "theme":"user-edit",
    // and manual_host:3 halts with rollback_incomplete + persisted inverse_argv.
    const inc = rollback(paths, {
      env,
      opHandlers: {
        pi_extension: (op, ctx) => {
          sawResumingFlag = ctx.resuming;
          expect(ctx.currentDigest).toBe(op.before_sha256);
          return { status: 'restored', reconciled: true };
        },
      },
    });
    expect(sawResumingFlag).toBe(true);
    expect(inc.incomplete).toBe(true);
    expect(inc.unhandledOps).toEqual([{ id: 'manual_host:3', kind: 'future_host_op', target: '/host/ext', inverse_argv: ['myhost', 'plugin', 'remove', 'gsk'] }]);
    expect(readJson(claudeCfg).theme).toBe('user-edit');
    expect(readJson(paths.journal).ops.find((o) => o.id === 'json_hooks:1').status).toBe('rolled_back');
    expect(readJson(paths.journal).ops.find((o) => o.id === 'pi_extension:2').status).toBe('rolled_back');
    expect(classifyJournal(paths).state).toBe('rollback_incomplete');

    const incErr = makeRollbackIncompleteError(inc, paths, env);
    expect(incErr.code).toBe('GSKILLS_PARTIAL_INSTALL');
    expect(incErr.fix).toContain('myhost plugin remove gsk');
    expect(incErr.fix).toContain('--host-steps-done manual_host:3');

    // R5: --host-steps-done rejects comma lists, unknown ids, and auto-handled ops with GSKILLS_USAGE
    expect(() => rollback(paths, { env, hostStepsDone: ['a,b'] })).toThrow(/GSKILLS_USAGE|one operation id/i);
    expect(() => rollback(paths, { env, hostStepsDone: ['nonexistent:9'] })).toThrow(/Unknown host step id/i);
    expect(() => rollback(paths, { env, hostStepsDone: ['json_hooks:1'] })).toThrow(/rolled back automatically/i);

    // R8: passing --host-steps-done manual_host:3 monotonically clears rollback_incomplete BEFORE P5_HERMES;
    // even if P5_HERMES fails, state transitions to rollback_in_progress (NOT stuck in rollback_incomplete) and error has side='partial'
    let p5Err = null;
    try {
      rollback(paths, {
        env,
        hostStepsDone: ['manual_host:3'],
        hermesRollback: () => { throw new GskillsError('GSKILLS_HERMES_CONFIG_CONFLICT', 'Hermes locked. Nothing was changed.'); },
      });
    } catch (e) { p5Err = e; }
    expect(p5Err?.side).toBe('partial');
    expect(p5Err?.message).not.toContain('Nothing was changed.');
    expect(p5Err?.recovery).toContain('do not run install.mjs --resume');
    expect(classifyJournal(paths).state).toBe('rollback_in_progress');
    expect(readJson(paths.journal).rollback_incomplete).toBeUndefined();
    expect(readJson(paths.journal).unhandled_ops).toBeUndefined();

    // Retry without needing --host-steps-done again finishes P5 -> P7 cleanly
    const finished = rollback(paths, { env, hermesRollback: () => ({ rolledBack: true }) });
    expect(finished.incomplete).toBe(false);
    expect(finished.hermes).toBe(true);
    expect(classifyJournal(paths).state).toBe('rolled_back');
  });

  test('P3 per-touched crash reconciliation and P6_POST_CLEANUP step checkpointing + persisted meta (R4)', () => {
    const { env, paths } = makePaths('p3-p6-crash');
    const f1 = path.join(paths.gskills, 'a.txt');
    const f2 = path.join(paths.gskills, 'b.txt');
    const b1 = path.join(paths.journalDir, 'j-p36', 'backup', '0');
    const b2 = path.join(paths.journalDir, 'j-p36', 'backup', '1');
    fs.mkdirSync(path.dirname(b1), { recursive: true });
    fs.writeFileSync(b1, 'a-before\n');
    fs.writeFileSync(b2, 'b-before\n');
    fs.writeFileSync(f1, 'a-after\n');
    fs.writeFileSync(f2, 'b-after\n');

    writeJournal(paths, {
      schema_version: 1,
      id: 'j-p36',
      status: 'failed',
      rollback_phase: 'in_progress',
      rollback_stage: ROLLBACK_PHASES.P3_CATALOG_AND_TOUCHED,
      steps: [],
      touched: [
        { path: f1, existed: true, backup: b1, after: sha256('a-after\n') },
        { path: f2, existed: true, backup: b2, after: sha256('b-after\n') },
      ],
    });
    // Simulate crash right after f2 was restored on disk BEFORE f2.restored=true persisted
    fs.writeFileSync(f2, 'b-before\n');

    const cleanupCalls = [];
    const seenMeta = [];
    expect(() => rollback(paths, {
      env,
      postCleanupMeta: { pinned: { agentA: ['s1'] }, launcher_existed_before: true },
      postCleanup: (_r, j) => [
        { id: 'step_one', run: () => { cleanupCalls.push('step_one'); seenMeta.push(j.rollback_cleanup.meta); } },
        { id: 'step_two', run: () => { cleanupCalls.push('step_two'); throw new Error('crash-in-p6-step-two'); } },
      ],
    })).toThrow('crash-in-p6-step-two');

    expect(fs.readFileSync(f1, 'utf8')).toBe('a-before\n');
    expect(fs.readFileSync(f2, 'utf8')).toBe('b-before\n');
    expect(readJson(paths.journal).rollback_cleanup.done_steps).toEqual(['step_one']);
    expect(readJson(paths.journal).rollback_stage).toBe(ROLLBACK_PHASES.P6_POST_CLEANUP);

    // Retry skips step_one and executes step_two with the persisted P1 meta, then commits P7
    const res = rollback(paths, {
      env,
      postCleanupMeta: { pinned: null, launcher_existed_before: false },
      postCleanup: (_r, j) => [
        { id: 'step_one', run: () => cleanupCalls.push('step_one_dup') },
        { id: 'step_two', run: () => { cleanupCalls.push('step_two_retry'); seenMeta.push(j.rollback_cleanup.meta); } },
      ],
    });
    expect(res.incomplete).toBe(false);
    expect(cleanupCalls).toEqual(['step_one', 'step_two', 'step_two_retry']);
    expect(seenMeta[1]).toEqual({ pinned: { agentA: ['s1'] }, launcher_existed_before: true });
    expect(classifyJournal(paths).state).toBe('rolled_back');
  });

  test('P3 resume handles double-crash monotonic rollback_stage, external_restore_parent V2 inventory digest, and parseArgs/buildRollbackDeps baseline', async () => {
    const { root, env, paths } = makePaths('p3-double-crash-v2');
    const skillDir = path.join(root, 'external-host', 'my-skill');
    const backupDir = path.join(paths.journalDir, 'j-v2', 'backup', '0');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'SKILL.md'), '---\nname: my-skill\ndescription: before\n---\n');
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: my-skill\ndescription: before\n---\n');

    writeJournal(paths, {
      schema_version: 1,
      id: 'j-v2',
      status: 'failed',
      rollback_phase: 'in_progress',
      rollback_stage: ROLLBACK_PHASES.P3_CATALOG_AND_TOUCHED,
      steps: [],
      touched: [{
        path: skillDir,
        existed: true,
        backup: backupDir,
        external_restore_parent: path.dirname(skillDir),
        after: sha256('stale-after'),
      }],
    });

    // Double-crash between P2 and P3 must NOT regress rollback_stage from P3 back to P2
    expect(() => rollback(paths, {
      env,
      onPhase: (phase) => { if (phase === ROLLBACK_PHASES.P2_HOST_OPS) throw new Error('second-crash-at-p2'); },
    })).toThrow('second-crash-at-p2');
    expect(readJson(paths.journal).rollback_stage).toBe(ROLLBACK_PHASES.P3_CATALOG_AND_TOUCHED);

    // Retry reconciles external_restore_parent directory via matching V2 inventoryDigest without GSKILLS_ROLLBACK_BLOCKED
    expect(inventoryDigest(inspectFolderInventory(skillDir))).toBe(inventoryDigest(inspectFolderInventory(backupDir)));
    const done = rollback(paths, { env });
    expect(done.id).toBe('j-v2');
    expect(classifyJournal(paths).state).toBe('rolled_back');

    // parseArgs negative validation & buildRollbackDeps plugin_hosts_baseline persistence
    expect(() => parseArgs(['--host-steps-done', 'op:1'])).toThrow(/requires --rollback/);
    expect(() => parseArgs(['--quarantine-journal'])).toThrow(/requires --rollback/);
    expect(() => parseArgs(['--rollback', '--quarantine-journal', '--force'])).toThrow(/Cannot combine/);
    expect(() => parseArgs(['--rollback', '--quarantine-journal', '--host-steps-done', 'op:1'])).toThrow(/Cannot combine/);
    const deps = buildRollbackDeps(paths, env, {
      includePostCleanup: true,
      preRollbackState: { harnesses: { grok: { installed_path: '/g/grok', package_digest: 'abc' }, codex: { version: '1' } } },
    });
    expect(deps.postCleanupMeta.plugin_hosts_baseline).toEqual({ grok: { installed_path: '/g/grok', package_digest: 'abc' } });

    // Symlink safety: dangling symlink at protect_unstamped !existed path blocks instead of deleting symlink;
    // symlink at t.path matching t.backup bytes is NOT treated as alreadyMatchesBefore on P3 resume
    const symDangle = path.join(paths.gskills, 'user-dangle');
    fs.symlinkSync(path.join(root, 'nonexistent-target'), symDangle);
    writeJournal(paths, { schema_version: 1, id: 'j-sym-1', status: 'running', steps: [], touched: [{ path: symDangle, existed: false, protect_unstamped: true }] });
    expect(() => rollback(paths, { env })).toThrow(/GSKILLS_ROLLBACK_BLOCKED|changed after gskills/);
    expect(fs.lstatSync(symDangle).isSymbolicLink()).toBe(true);

    const regTarget = path.join(paths.gskills, 'reg-file');
    const regBackup = path.join(paths.journalDir, 'j-sym-2', 'backup', '0');
    fs.mkdirSync(path.dirname(regBackup), { recursive: true });
    fs.writeFileSync(regBackup, 'backup-bytes\n');
    fs.symlinkSync(regBackup, regTarget);
    writeJournal(paths, { schema_version: 1, id: 'j-sym-2', status: 'failed', rollback_phase: 'in_progress', rollback_stage: ROLLBACK_PHASES.P3_CATALOG_AND_TOUCHED, steps: [], touched: [{ path: regTarget, existed: true, backup: regBackup, after: sha256('after\n') }] });
    expect(() => rollback(paths, { env })).toThrow(/GSKILLS_ROLLBACK_BLOCKED|changed after gskills/);
    expect(fs.lstatSync(regTarget).isSymbolicLink()).toBe(true);

    // Fresh rollback on a v1.0.2-recovered complete journal resets stale rollback_stage instead of retaining P5_HERMES
    writeJournal(paths, { schema_version: 1, id: 'j-v102-stale', status: 'complete', rollback_phase: 'in_progress', rollback_stage: ROLLBACK_PHASES.P5_HERMES, steps: ['runtime'], touched: [] });
    expect(() => rollback(paths, { env, onPhase: (p) => { if (p === ROLLBACK_PHASES.P1_MARK_ROLLING_BACK) throw new Error('stop-p1'); } })).toThrow('stop-p1');
    expect(readJson(paths.journal).rollback_stage).toBe(ROLLBACK_PHASES.P1_MARK_ROLLING_BACK);

    // P6 plugin_hosts_refresh step runs cleanly with persisted meta.plugin_hosts_baseline when preRollbackState is null
    fs.writeFileSync(paths.state, JSON.stringify({ schema_version: 1, level: 0, skills: {}, harnesses: {} }));
    const depsNoPre = buildRollbackDeps(paths, env, { includePostCleanup: true, preRollbackState: null });
    const p6Steps = depsNoPre.postCleanup({ mine: true, restoredPluginHosts: [] }, { rollback_cleanup: { meta: { plugin_hosts_baseline: { grok: { installed_path: '/g/grok', package_digest: 'abc' } } } } });
    expect(() => p6Steps.find((s) => s.id === 'plugin_hosts_refresh').run()).not.toThrow();

    // Fresh rollback on a v1.0.2-resumed complete journal ignores stale restored/plan flags and restores disk files
    const staleFile = path.join(paths.gskills, 'stale-target.txt');
    const staleBak = path.join(paths.journalDir, 'j-stale-flags', 'backup', '0');
    fs.mkdirSync(path.dirname(staleBak), { recursive: true });
    fs.writeFileSync(staleBak, 'prior-bytes\n');
    fs.writeFileSync(staleFile, 'installed-bytes\n');
    writeJournal(paths, {
      schema_version: 1, id: 'j-stale-flags', status: 'complete', rollback_phase: 'in_progress', rollback_stage: ROLLBACK_PHASES.P5_HERMES,
      touched_restored: true, plugin_hosts_restored: true, openclaw_config_unregistered: true, openclaw_plugin_plan_done: true, hermes_rolled_back: true,
      steps: ['runtime'], touched: [{ path: staleFile, existed: true, backup: staleBak, after: sha256('installed-bytes\n'), restored: true }],
    });
    const rStale = rollback(paths, { env });
    expect(rStale.restored).toContain(staleFile);
    expect(fs.readFileSync(staleFile, 'utf8')).toBe('prior-bytes\n');

    // Stamped regular file replaced with symlink to matching bytes blocks (no symlink following),
    // and undoBuiltInOp does not reconcile BUSY === BUSY on symlinked json_hooks target
    const stampedTarget = path.join(paths.gskills, 'stamped.txt');
    const decoyTarget = path.join(root, 'stamped-decoy.txt');
    fs.writeFileSync(decoyTarget, 'installed-bytes\n');
    fs.symlinkSync(decoyTarget, stampedTarget);
    writeJournal(paths, { schema_version: 1, id: 'j-stamped-sym', status: 'complete', steps: [], touched: [{ path: stampedTarget, existed: true, backup: staleBak, after: sha256('installed-bytes\n') }] });
    expect(() => rollback(paths, { env })).toThrow(/GSKILLS_ROLLBACK_BLOCKED|changed after gskills/);

    const realSettings = path.join(root, 'real-claude-settings.json');
    const symSettings = path.join(paths.gskills, 'sym-claude-settings.json');
    const origReal = JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'keep-me' }] }] } }, null, 2) + '\n';
    fs.writeFileSync(realSettings, origReal);
    fs.symlinkSync(realSettings, symSettings);
    const jBusyOp = { id: 'j-busy-op', status: 'complete', ops: [{ id: 'json_hooks:1', kind: 'json_hooks', harness: 'claude-code', target: symSettings, before: '{}', before_sha256: 'busy', digest: 'other', status: 'applied' }] };
    expect(() => rollbackOps(jBusyOp, paths, { dryRun: true, preflight: true })).toThrow(/GSKILLS_ROLLBACK_BLOCKED|symbolic link/);
    expect(fs.readFileSync(realSettings, 'utf8')).toBe(origReal);
    const badJsonFile = path.join(paths.gskills, 'corrupt-settings.json');
    for (const [body, harness, pat] of [['{bad-json', 'claude-code', /invalid JSON/], ['[]', 'claude-code', /not a JSON object/], ['{"schema_version":2,"hooks":{}}', 'muse', /schema_version/], ['{"hooks":[]}', 'claude-code', /hooks is not an object/], ['{"hooks":{"BeforeAgent":{}}}', 'gemini', /malformed hooks/]]) {
      fs.writeFileSync(badJsonFile, body);
      expect(() => rollbackOps({ id: 'j-bad-json', ops: [{ id: 'json_hooks:2', kind: 'json_hooks', harness, target: badJsonFile, before: '{}', digest: 'other', status: 'applied' }] }, paths, { dryRun: true, preflight: true })).toThrow(pat);
    }
    const dirTarget = path.join(paths.gskills, 'dir-settings.json');
    const piDir = path.join(paths.gskills, 'pi-dir.js');
    fs.mkdirSync(dirTarget, { recursive: true }); fs.mkdirSync(piDir, { recursive: true });
    expect(rollbackOps({ id: 'j-dir-force', ops: [{ id: 'json_hooks:3', kind: 'json_hooks', harness: 'claude-code', target: dirTarget, before: '{}', digest: 'other', status: 'applied' }, { id: 'pi:1', kind: 'pi_extension', target: piDir, before: '//v1', digest: 'other', status: 'applied' }] }, paths, { force: true, onPersist: () => {} }).every((r) => r.status === 'restored')).toBe(true);
    expect(fs.readFileSync(dirTarget, 'utf8')).toBe('{}'); expect(fs.readFileSync(piDir, 'utf8')).toBe('//v1');
    const noOcEnv = { ...env, PATH: '/nonexistent-bin', OPENCLAW_STATE_DIR: path.join(root, 'oc-pre'), OPENCLAW_CONFIG_PATH: path.join(root, 'oc-pre', 'openclaw.json') };
    const prePlugDir = path.join(paths.gskills, 'plugins', 'openclaw', 'gskills-skill-resolver');
    fs.mkdirSync(path.join(root, 'oc-pre'), { recursive: true }); fs.mkdirSync(prePlugDir, { recursive: true });
    fs.writeFileSync(path.join(prePlugDir, 'openclaw.plugin.json'), JSON.stringify({ id: 'gskills-skill-resolver' }));
    fs.writeFileSync(noOcEnv.OPENCLAW_CONFIG_PATH, JSON.stringify({ plugins: { installs: { 'gskills-skill-resolver': { installPath: prePlugDir, sourcePath: prePlugDir } } } }));
    expect(detachOpenclawPlugin(paths, noOcEnv, { plugin_dir: prePlugDir, state_dir: noOcEnv.OPENCLAW_STATE_DIR, openclaw_delivery: 'plugin' }, { dryRun: true, preflight: true })).toMatchObject({ ok: false, verdict: 'unverifiable' });
    expect(() => rollbackOpenclawPluginOp({ id: 'oc:1', kind: 'openclaw_plugin', target: prePlugDir, status: 'applied', before: { existed: true, had_prior_files: true, prior_files: { 'openclaw.plugin.json': '{"id":"gskills-skill-resolver"}' }, had_prior_registration: false, state_dir: noOcEnv.OPENCLAW_STATE_DIR } }, { paths, env: noOcEnv, dryRun: true, preflight: true })).toThrow(/openclaw CLI is not on PATH/);
    fs.writeFileSync(noOcEnv.OPENCLAW_CONFIG_PATH, '{}');
    expect(() => rollbackOpenclawPluginDetachOp({ id: 'oc:2', kind: 'openclaw_plugin_detach', target: path.join(root, 'missing-plug'), status: 'applied', before: { existed: true, had_prior_files: false, had_prior_registration: true, state_dir: noOcEnv.OPENCLAW_STATE_DIR } }, { paths, env: noOcEnv, dryRun: true, preflight: true })).toThrow(/openclaw CLI is not on PATH/);
    const withOcEnv = { ...noOcEnv, PATH: isolatedPath([makeFakeOpenclawShim(root, { configPath: noOcEnv.OPENCLAW_CONFIG_PATH, stateDir: noOcEnv.OPENCLAW_STATE_DIR })]) };
    expect(() => rollbackOpenclawPluginDetachOp({ id: 'oc:3', kind: 'openclaw_plugin_detach', target: path.join(root, 'missing-plug'), status: 'applied', before: { existed: true, had_prior_files: false, had_prior_registration: true, state_dir: noOcEnv.OPENCLAW_STATE_DIR } }, { paths, env: withOcEnv, dryRun: true, preflight: true })).toThrow(/not a regular directory/);

    // tryNonBlockingLock refuses unsettled journals and releases lock; Journal.open({resume:true}) defaults missing steps/touched
    writeJournal(paths, { schema_version: 1, id: 'j-nb', status: 'failed', rollback_phase: 'in_progress', rollback_stage: ROLLBACK_PHASES.P2_HOST_OPS, steps: [], touched: [] });
    expect(tryNonBlockingLock(paths, env)).toBeNull();
    expect(fs.existsSync(path.join(paths.gskills, 'install.lock'))).toBe(false);

    writeJournal(paths, { schema_version: 1, id: 'j-minimal-run', status: 'running' });
    const resumedJ = Journal.open(paths, { resume: true });
    expect(resumedJ.data.steps).toEqual([]);
    expect(resumedJ.data.touched).toEqual([]);

    // install_interrupted: preflightUnregister rejects cleanly in P0 (side='none'), then defers actual unregister to P2 after P1
    writeJournal(paths, { schema_version: 1, id: 'j-oc-int', status: 'failed', steps: ['runtime'], touched: [], openclaw_config: { applied: false, setting: 'extraDirs', after: ['/tmp/a'] } });
    let preErr = null;
    try { rollback(paths, { env, preflightUnregister: () => { throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'mismatch. Nothing was changed.', { side: 'none' }); }, unregister: () => { throw new Error('must not run'); } }); } catch (e) { preErr = e; }
    expect(preErr).toMatchObject({ code: 'GSKILLS_ROLLBACK_BLOCKED', side: 'none' });
    expect(readJson(paths.journal).rollback_phase).toBeUndefined();
    const ocOrder = [];
    rollback(paths, { env, preflightUnregister: () => ocOrder.push('pre'), onPhase: (p) => ocOrder.push(p), unregister: () => { ocOrder.push('unreg'); expect(readJson(paths.journal).rollback_stage).toBe(ROLLBACK_PHASES.P2_HOST_OPS); } });
    expect(ocOrder.slice(0, 4)).toEqual(['pre', ROLLBACK_PHASES.P0_PREFLIGHT, ROLLBACK_PHASES.P1_MARK_ROLLING_BACK, ROLLBACK_PHASES.P2_HOST_OPS]);
    expect(ocOrder.indexOf('unreg')).toBeGreaterThan(ocOrder.indexOf(ROLLBACK_PHASES.P2_HOST_OPS));

    // Plain Error thrown in P2-P7 or P1 after unregisterBeforeP1 is wrapped as GskillsError(side='partial') without --resume fix
    writeJournal(paths, { schema_version: 1, id: 'j-plain-err', status: 'complete', steps: ['runtime'], touched: [] });
    let plainErr = null;
    try { rollback(paths, { env, postCleanup: [{ id: 'boom', run: () => { throw new Error('ENOSPC disk full'); } }] }); } catch (e) { plainErr = e; }
    expect(plainErr).toBeInstanceOf(GskillsError);
    expect(plainErr).toMatchObject({ code: 'GSKILLS_UNEXPECTED', side: 'partial' });
    expect(plainErr.fix).toContain('rollback');
    expect(plainErr.fix).toContain('do not run --resume');
    expect(plainErr.context).toMatchObject({ rollback_phase: ROLLBACK_PHASES.P6_POST_CLEANUP, journal_id: 'j-plain-err' });

    writeJournal(paths, { schema_version: 1, id: 'j-p1-fail', status: 'complete', steps: ['runtime'], touched: [], openclaw_config: { applied: true, setting: 'extraDirs', after: ['/tmp/a'] } });
    let p1FailErr = null;
    try { rollback(paths, { env, unregister: () => { fs.rmSync(paths.journal); fs.symlinkSync(path.join(root, 'bad-link'), paths.journal); } }); } catch (e) { p1FailErr = e; }
    expect(p1FailErr).toBeInstanceOf(GskillsError);
    expect(p1FailErr).toMatchObject({ side: 'partial' });
    expect(p1FailErr.context).toMatchObject({ p1_persisted: false, journal_id: 'j-p1-fail' });
    expect(p1FailErr.recovery).not.toContain('Earlier rollback steps are recorded in the install journal');
    fs.rmSync(paths.journal, { force: true });

    // tryNonBlockingLockDetailed + reindexStandaloneCatalogs + refreshPluginHosts distinguish journal vs lock and honor normal_write
    writeJournal(paths, { schema_version: 1, id: 'j-int-nb', status: 'failed', steps: ['runtime'], touched: [] });
    fs.writeFileSync(paths.state, JSON.stringify({ schema_version: 1, level: 0, skills: {}, harnesses: { gemini: { status: 'ok', catalog: 'gskills-gemini' }, grok: { status: 'ok' } } }));
    const autoSkip = await reindexStandaloneCatalogs(paths, env);
    expect(autoSkip[0]).toMatchObject({ ok: false, status: 'skipped', code: 'GSKILLS_PARTIAL_INSTALL' });
    const nbNorm = tryNonBlockingLockDetailed(paths, env, { policy: 'normal_write' });
    expect(nbNorm.ok).toBe(true);
    nbNorm.release();
    const phLogs = [];
    refreshPluginHosts(paths, readJson(paths.state), env, (m) => phLogs.push(m));
    expect(phLogs.join(' ')).toContain('GSKILLS_PARTIAL_INSTALL');
    expect(phLogs.join(' ')).not.toContain('another gskills command is running');
  });

  test('applyCodexMigration propagates unhandled_ops and --host-steps-done fix when rollback returns incomplete', async () => {
    const { env, paths } = makePaths('codex-mig-incomplete');
    fs.mkdirSync(path.join(paths.codex, 'skills'), { recursive: true });
    const migPlan = planCodexMigration({ paths, env });
    const migErr = await applyCodexMigration({
      paths, env, confirmToken: migPlan.plan_token,
      runInstall: async () => { writeJournal(paths, { schema_version: 1, id: 'j-mig-inc', status: 'failed', steps: [], touched: [] }); throw new Error('install-boom'); },
      rollbackInstall: () => ({ id: 'j-mig-inc', incomplete: true, unhandledOps: [{ id: 'op:9', kind: 'future_op', inverse_argv: ['host', 'undo'] }] }),
    }).catch((e) => e);
    expect(migErr).toBeInstanceOf(GskillsError);
    expect(migErr.code).toBe('GSKILLS_MIGRATE_FAILED');
    expect(migErr.fix).toContain('--host-steps-done');
    expect(migErr.context.unhandled_ops).toHaveLength(1);
    expect(readJson(paths.journal).id).toBe('j-mig-inc');
  });
});

describe('Unified buildRollbackDeps(), CLI rollback flags, quarantine, and PR 2 Handoff #3 & #4', () => {
  test('gskills rollback enforces openclawPluginPlan via buildRollbackDeps (Handoff #3) and preflightOpenclawPlugin blocks before Journal.open() & on --dry-run (Handoff #4)', () => {
    const root = testDir('oc-handoff-3-4');
    const stateDir = path.join(root, 'home', '.openclaw');
    const cfgPath = path.join(stateDir, 'openclaw.json');
    const foreignDir = path.join(root, 'foreign-plugin');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(foreignDir, { recursive: true });
    fs.writeFileSync(path.join(foreignDir, 'openclaw.plugin.json'), JSON.stringify({ id: 'gskills-skill-resolver' }));
    fs.writeFileSync(cfgPath, JSON.stringify({ plugins: { installs: { 'gskills-skill-resolver': { installPath: foreignDir, sourcePath: foreignDir } } } }));
    const ocBin = makeFakeOpenclawShim(root, { configPath: cfgPath, stateDir });
    const env = makeEnv(root, { PATH: isolatedPath([ocBin]), OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: cfgPath });
    const src = makeSource(root, 'skills-v1');
    const paths = gskillsPaths(env);

    // Handoff #4: foreign plugin blocks BOTH --dry-run and real install BEFORE creating install-journal.json
    for (const extra of [['--dry-run'], []]) {
      const ref = install(src, ['--yes', '--standalone', '--harness', 'openclaw', ...extra, '--json'], env);
      expect(ref.status, ref.out).toBe(1);
      expect(jsonError(ref)?.code).toBe('GSKILLS_PLUGIN_CONFLICT');
      expect(fs.existsSync(paths.journal)).toBe(false);
    }

    // Handoff #3: gskills rollback uses buildRollbackDeps() with openclawPluginPlan -> blocks when plugin still registered
    const ourPluginDir = path.join(paths.gskills, 'plugins', 'openclaw', 'gskills-skill-resolver');
    fs.mkdirSync(ourPluginDir, { recursive: true });
    fs.writeFileSync(path.join(ourPluginDir, 'openclaw.plugin.json'), JSON.stringify({ id: 'gskills-skill-resolver' }));
    fs.writeFileSync(cfgPath, JSON.stringify({ plugins: { installs: { 'gskills-skill-resolver': { installPath: ourPluginDir, sourcePath: ourPluginDir } } } }));
    fs.writeFileSync(paths.state, JSON.stringify({ schema_version: 1, level: 0, skills: {}, harnesses: { openclaw: { state_dir: stateDir, config_path: cfgPath, mode: 'plugin', plugin_dir: ourPluginDir } } }));
    writeJournal(paths, { schema_version: 1, id: 'j-plan', status: 'complete', steps: ['openclaw-plugin'], touched: [], openclaw: { state_dir: stateDir, config_path: cfgPath }, openclaw_plugin_plan: { plugin_id: 'gskills-skill-resolver', plugin_path: ourPluginDir, state_dir: stateDir, prior_registered: false } });

    const rbBlocked = cli(['rollback', '--json'], env);
    expect(rbBlocked.status, rbBlocked.out).toBe(1);
    expect(jsonError(rbBlocked)?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(typeof buildRollbackDeps(paths, env).openclawPluginPlan).toBe('function');
  });

  test('gskills rollback --help, --dry-run on untrusted journal (read-only zero traces), --quarantine-journal [--yes], and latestChange gating', () => {
    const { env, paths } = makePaths('cli-rollback-ux');

    const help = cli(['rollback', '--help'], env);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--host-steps-done');
    expect(help.stdout).toContain('--quarantine-journal');

    // Corrupt journal: --dry-run fails read-only with zero traces
    fs.writeFileSync(paths.journal, '{bad-json');
    const dryErr = cli(['rollback', '--dry-run', '--json'], env);
    expect(dryErr.status).toBe(1);
    expect(jsonError(dryErr)).toMatchObject({ code: 'GSKILLS_UNEXPECTED', side_effects: 'none' });
    expect(fs.existsSync(paths.traces)).toBe(false);

    // --quarantine-journal requires --yes in non-TTY; --dry-run previews without modifying
    const noYes = cli(['rollback', '--quarantine-journal', '--json'], env);
    expect(noYes.status).toBe(2);
    expect(jsonError(noYes)?.code).toBe('GSKILLS_USAGE');

    const qDry = cli(['rollback', '--quarantine-journal', '--dry-run', '--json'], env);
    expect(qDry.status, qDry.out).toBe(0);
    expect(JSON.parse(qDry.stdout).quarantine).toMatchObject({ quarantined: false, dry_run: true, prior_state: 'untrusted' });
    expect(fs.existsSync(paths.journal)).toBe(true);

    const qReal = cli(['rollback', '--quarantine-journal', '--yes', '--json'], env);
    expect(qReal.status, qReal.out).toBe(0);
    const qPayload = JSON.parse(qReal.stdout).quarantine;
    expect(qPayload.quarantined).toBe(true);
    expect(fs.existsSync(paths.journal)).toBe(false);
    expect(fs.existsSync(qPayload.destination)).toBe(true);
    expect(classifyJournal(paths).state).toBe('absent');

    // Direct quarantineJournal on absent journal is a safe no-op
    expect(quarantineJournal(paths)).toMatchObject({ quarantined: false, reason: 'absent' });

    // latestChange gating: when a newer follow change exists beside a rollback_incomplete journal,
    // gskills rollback --host-steps-done must target the install journal, NOT hijack into follow undo
    const followJournalDir = path.join(paths.gskills, 'follow', 'journals');
    fs.mkdirSync(followJournalDir, { recursive: true });
    fs.writeFileSync(path.join(followJournalDir, 'rev-newer.json'), JSON.stringify({ review_id: 'rev-newer', kind: 'follow', identity: 'demo', status: 'complete', finished_at: '2099-01-01T00:00:00.000Z' }));
    writeJournal(paths, { schema_version: 1, id: 'j-gated', status: 'failed', rollback_phase: 'in_progress', rollback_incomplete: true, unhandled_ops: [{ id: 'manual:1', kind: 'future_op', inverse_argv: ['host', 'rm'] }], started_at: '2026-01-01T00:00:00.000Z', steps: [], touched: [], ops: [{ id: 'manual:1', kind: 'future_op', inverse_argv: ['host', 'rm'], status: 'applied' }] });
    const gated = cli(['rollback', '--host-steps-done', 'manual:1', '--json'], env);
    expect(gated.status, gated.out).toBe(0);
    expect(JSON.parse(gated.stdout)).toMatchObject({ command: 'rollback', id: 'j-gated', dry_run: false });
    expect(classifyJournal(paths).state).toBe('rolled_back');
  });
});
