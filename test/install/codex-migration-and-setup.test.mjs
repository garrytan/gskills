import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { codexTrustPrefix } from '../../lib/core/hooks.js';
import { probeGbrain } from '../../lib/install/gbrain.mjs';
import { install as installApi } from '../../lib/install/main.mjs';
import { gskillsPaths, sha256, shellQuote, writeJson } from '../../lib/install/util.mjs';
import { commitAll, git, gskills, install, jsonError, makeEnv, readJson, REPO, shimBin, testDir, whichReal } from './helpers.mjs';

setDefaultTimeout(180_000);

function standaloneSkillNames(repoDir = REPO) {
  const modes = readJson(path.join(repoDir, 'brain-modes.json')).skills;
  const sets = readJson(path.join(repoDir, 'sets.json')).sets;
  const optIn = new Set(Object.values(sets).filter((s) => s.opt_in_only === true).flatMap((s) => s.skills));
  return Object.keys(modes).filter((n) => modes[n].brain_mode !== 'required' && !optIn.has(n)).sort();
}

function makeCodexMachine(label, { codexVersion = '0.174.0', extraShims = {}, extraEnv = {} } = {}) {
  const root = testDir(label);
  const shim = shimBin(root, {
    codex: 'FAKE_CODEX_VERSION=' + shellQuote(codexVersion) + ' exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(REPO, 'test/install/stand-ins/codex.mjs')) + ' "$@"',
    ...extraShims,
  });
  for (const [name, bin] of [
    ['bun', process.execPath],
    ['node', whichReal('node')],
    ['git', whichReal('git')],
    ['env', whichReal('env')],
  ]) {
    if (!fs.existsSync(path.join(shim, name)) && bin) {
      fs.symlinkSync(bin, path.join(shim, name));
    }
  }
  const env = makeEnv(root, {
    PATH: shim + ':/usr/bin:/bin',
    GSKILLS_CODEX_APP_BIN: 'none',
    ...extraEnv,
  });
  return { root, shim, env, paths: gskillsPaths(env) };
}

function seedLegacyPackSymlinks(root, codexSkillsDir, names, { repoDir = REPO, variant = 'different', packName = 'legacy-pack' } = {}) {
  fs.mkdirSync(codexSkillsDir, { recursive: true });
  const packRoot = path.join(root, packName);
  const records = [];
  for (const name of names) {
    const targetDir = path.join(packRoot, name);
    fs.mkdirSync(targetDir, { recursive: true });
    const upstreamPath = path.join(repoDir, 'skills', name, 'SKILL.md');
    const upstreamText = fs.readFileSync(upstreamPath, 'utf8');
    if (variant === 'identical') {
      fs.cpSync(path.join(repoDir, 'skills', name), targetDir, {
        recursive: true,
        filter: (p) => path.basename(p) !== 'evals',
      });
    } else {
      fs.writeFileSync(path.join(targetDir, 'SKILL.md'), upstreamText + '\n<!-- external ' + packName + ' variant -->\n');
    }
    const linkPath = path.join(codexSkillsDir, name);
    fs.symlinkSync(targetDir, linkPath);
    const skillMdPath = path.join(targetDir, 'SKILL.md');
    const st = fs.statSync(skillMdPath);
    records.push({
      name,
      targetDir,
      linkPath,
      skillMdPath,
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      sha256: sha256(fs.readFileSync(skillMdPath)),
    });
  }
  return { packRoot, records };
}

function assertTargetsUntouched(records) {
  for (const r of records) {
    expect(fs.existsSync(r.skillMdPath)).toBe(true);
    const st = fs.statSync(r.skillMdPath);
    expect(st.ino).toBe(r.ino);
    expect(st.mtimeMs).toBe(r.mtimeMs);
    expect(sha256(fs.readFileSync(r.skillMdPath))).toBe(r.sha256);
  }
}

function parseLastJson(stdout) {
  const lines = stdout.trim().split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('{')) {
      try { return JSON.parse(lines[i]); } catch {}
    }
  }
  throw new Error('No JSON line in stdout:\n' + stdout);
}

describe('Codex install/upgrade symlink migration and setup status', () => {
  test('1. exact 55 + 54 fixture: reproduces skips, previews accurately, adopts 54 cleanly, doctor verifies 109 managed & 0 skips, targets untouched', () => {
    const { root, env, paths } = makeCodexMachine('mig-55-54');
    const allStandalone = standaloneSkillNames();
    expect(allStandalone).toHaveLength(109);
    const seeded54 = allStandalone.slice(0, 54);
    const codexSkills = path.join(paths.codex, 'skills');
    const { records } = seedLegacyPackSymlinks(root, codexSkills, seeded54, { variant: 'different' });

    // Before migration: normal installer installs 55 and skips 54 by name.
    const before = install(REPO, ['--yes', '--harness', 'codex', '--standalone'], env);
    expect(before.status, before.out).toBe(0);
    const stBefore = readJson(paths.state);
    expect(Object.keys(stBefore.skills)).toHaveLength(55);
    expect(stBefore.skipped).toHaveLength(54);

    // Preview mode: read-only, exact counts, never guesses locally_modified without known base.
    const previewRes = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--standalone', '--json'], env);
    expect(previewRes.status, previewRes.out).toBe(0);
    const preview = parseLastJson(previewRes.stdout).codex_migration;
    expect(preview.counts).toMatchObject({
      total: 109,
      already_managed: 55,
      new: 0,
      identical: 0,
      different: 54,
      locally_modified: 0,
      ambiguous: 0,
      multiply_sourced: 0,
      selected_adopt: 54,
    });
    expect(preview.plan_token).toMatch(/^cmig_[0-9a-f]{24}$/);
    expect(fs.existsSync(path.join(paths.gskills, 'migrations'))).toBe(false);

    // Explicit apply with plan token: moves 54 Codex-only symlinks into structured backup and adopts all 109.
    const applyRes = install(REPO, ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', preview.plan_token, '--standalone', '--yes', '--json'], env);
    expect(applyRes.status, applyRes.out).toBe(0);
    const applied = parseLastJson(applyRes.stdout).codex_migration;
    expect(applied.status).toBe('applied');
    expect(applied.adopted).toHaveLength(54);
    expect(fs.existsSync(path.join(applied.backup_dir, 'manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(applied.backup_dir, 'prior-state', 'state.json'))).toBe(true);
    const backupManifest = readJson(path.join(applied.backup_dir, 'manifest.json'));
    expect(backupManifest.status).toBe('committed');
    expect(backupManifest.symlinks).toHaveLength(54);

    // Verify all 54 symlinks were moved out of ~/.codex/skills into backup, and external targets are 100% untouched.
    for (const r of records) {
      expect(fs.lstatSync(r.linkPath, { throwIfNoEntry: false })).toBeUndefined();
      const backed = path.join(applied.backup_dir, 'symlinks', r.name);
      expect(fs.lstatSync(backed).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(backed)).toBe(r.targetDir);
    }
    assertTargetsUntouched(records);

    // Verify doctor reports 109 managed, 0 skips, ok status, and healthy codex index.
    const docRes = gskills(['doctor', '--json'], env);
    expect(docRes.status, docRes.out).toBe(0);
    const doc = parseLastJson(docRes.stdout).doctor;
    expect(doc.status).toBe('ok');
    expect(doc.counts.ok).toBe(109);
    expect(doc.counts.expected_skip).toBe(0);
    expect(doc.codex.skills.managed_count).toBe(109);
    expect(doc.codex.skills.skipped_count).toBe(0);
    expect(doc.codex.skills.index.healthy).toBe(true);
    expect(doc.codex.skills.index.indexed_count).toBe(109);
  });

  test('2. another harness sharing targets: surfaces shared targets, leaves external targets and other harness symlinks untouched', () => {
    const { root, env, paths } = makeCodexMachine('mig-shared');
    const allStandalone = standaloneSkillNames();
    const sharedNames = allStandalone.slice(0, 3);
    const codexOnlyNames = allStandalone.slice(3, 6);
    const codexSkills = path.join(paths.codex, 'skills');
    const claudeSkills = path.join(paths.claude, 'skills');
    const openclawSkills = path.join(paths.home, '.openclaw', 'workspace', 'skills');
    fs.mkdirSync(claudeSkills, { recursive: true });
    fs.mkdirSync(openclawSkills, { recursive: true });

    const { records: sharedRecs } = seedLegacyPackSymlinks(root, codexSkills, sharedNames, { variant: 'different', packName: 'shared-pack' });
    const { records: codexOnlyRecs } = seedLegacyPackSymlinks(root, codexSkills, codexOnlyNames, { variant: 'different', packName: 'codex-only-pack' });

    // Reference the first two shared targets from Claude Code and the third from OpenClaw.
    fs.symlinkSync(sharedRecs[0].targetDir, path.join(claudeSkills, sharedRecs[0].name));
    fs.symlinkSync(sharedRecs[1].targetDir, path.join(claudeSkills, 'alias-' + sharedRecs[1].name));
    fs.symlinkSync(sharedRecs[2].targetDir, path.join(openclawSkills, sharedRecs[2].name));

    const prev = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--standalone', '--json'], env);
    expect(prev.status, prev.out).toBe(0);
    const plan = parseLastJson(prev.stdout).codex_migration;
    expect(plan.counts.ambiguous).toBe(3);
    expect(plan.counts.multiply_sourced).toBe(3);
    expect(plan.counts.different).toBe(3);
    expect(plan.counts.selected_adopt).toBe(3);

    for (const r of sharedRecs) {
      const entry = plan.entries.find((e) => e.name === r.name);
      expect(entry.classification).toBe('ambiguous');
      expect(entry.multiply_sourced).toBe(true);
      expect(entry.reasons).toContain('shared_target_other_harness');
      expect(entry.shared_with.length).toBeGreaterThan(0);
    }

    const applied = install(REPO, ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', plan.plan_token, '--standalone', '--yes', '--json'], env);
    expect(applied.status, applied.out).toBe(0);
    const res = parseLastJson(applied.stdout).codex_migration;
    expect(res.adopted.sort()).toEqual([...codexOnlyNames].sort());

    // Shared targets, Codex links to shared targets, and other harness links must be completely untouched.
    assertTargetsUntouched(sharedRecs);
    assertTargetsUntouched(codexOnlyRecs);
    for (const r of sharedRecs) {
      expect(fs.lstatSync(r.linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(r.linkPath)).toBe(r.targetDir);
    }
    expect(fs.readlinkSync(path.join(claudeSkills, sharedRecs[0].name))).toBe(sharedRecs[0].targetDir);
    expect(fs.readlinkSync(path.join(claudeSkills, 'alias-' + sharedRecs[1].name))).toBe(sharedRecs[1].targetDir);
    expect(fs.readlinkSync(path.join(openclawSkills, sharedRecs[2].name))).toBe(sharedRecs[2].targetDir);
  });

  test('3. TOCTOU drift between preview and apply aborts before writes and leaves Codex untouched', () => {
    const { root, env, paths } = makeCodexMachine('mig-toctou');
    const names = standaloneSkillNames().slice(0, 5);
    const codexSkills = path.join(paths.codex, 'skills');
    const { records } = seedLegacyPackSymlinks(root, codexSkills, names, { variant: 'different' });

    const prev = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--standalone', '--json'], env);
    expect(prev.status, prev.out).toBe(0);
    const token = parseLastJson(prev.stdout).codex_migration.plan_token;

    // Drift: repoint one symlink to a different directory after preview.
    const altTarget = path.join(root, 'alt-pack', names[0]);
    fs.mkdirSync(altTarget, { recursive: true });
    fs.writeFileSync(path.join(altTarget, 'SKILL.md'), '---\nname: ' + names[0] + '\ndescription: mutated target\n---\n');
    fs.unlinkSync(records[0].linkPath);
    fs.symlinkSync(altTarget, records[0].linkPath);

    const applyRes = install(REPO, ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', token, '--standalone', '--yes', '--json'], env);
    expect(applyRes.status).toBe(7);
    const err = jsonError(applyRes);
    expect(err.code).toBe('GSKILLS_MIGRATE_STALE');
    expect(err.side_effects).toBe('none');

    // Zero writes: no ~/.gskills created, all Codex symlinks untouched.
    expect(fs.existsSync(paths.gskills)).toBe(false);
    expect(fs.readlinkSync(records[0].linkPath)).toBe(altTarget);
    for (const r of records.slice(1)) {
      expect(fs.readlinkSync(r.linkPath)).toBe(r.targetDir);
    }
    assertTargetsUntouched(records);
  });

  test('4. user-edit conflicts: locally_modified ONLY with known base, real user directory never displaced, chained/broken links held back', () => {
    const { root, env, paths } = makeCodexMachine('mig-conflicts');
    const names = standaloneSkillNames().slice(0, 6);
    const codexSkills = path.join(paths.codex, 'skills');
    fs.mkdirSync(codexSkills, { recursive: true });

    // [0]: identical symlink -> adoptable
    const identicalRec = seedLegacyPackSymlinks(root, codexSkills, [names[0]], { variant: 'identical', packName: 'pack-id' }).records[0];
    // [1]: different symlink WITH NO known base -> MUST be "different", NEVER "locally_modified"
    const diffNoBaseRec = seedLegacyPackSymlinks(root, codexSkills, [names[1]], { variant: 'different', packName: 'pack-diff' }).records[0];
    // [2]: different symlink WITH a known base hash that differs -> MUST be "locally_modified"
    const localModRec = seedLegacyPackSymlinks(root, codexSkills, [names[2]], { variant: 'different', packName: 'pack-mod' }).records[0];
    const baselineFile = path.join(root, 'baseline.json');
    writeJson(baselineFile, {
      skills: {
        [names[2]]: { skill_md_sha256: sha256('original-known-base-content') },
      },
    });
    // [3]: real user directory (NOT a symlink) -> MUST be ambiguous(real_directory) and NEVER displaced
    const realDirPath = path.join(codexSkills, names[3]);
    fs.mkdirSync(realDirPath, { recursive: true });
    const realDirSkillMd = path.join(realDirPath, 'SKILL.md');
    const realDirContent = '---\nname: ' + names[3] + '\ndescription: hand-crafted user dir\n---\nUser notes.\n';
    fs.writeFileSync(realDirSkillMd, realDirContent);
    const realDirStat = fs.statSync(realDirSkillMd);
    // [4]: chained symlink (codex -> hop -> target) -> ambiguous(chained_symlink)
    const chainTarget = path.join(root, 'chain-target', names[4]);
    fs.mkdirSync(chainTarget, { recursive: true });
    fs.writeFileSync(path.join(chainTarget, 'SKILL.md'), '---\nname: ' + names[4] + '\ndescription: chain\n---\n');
    const chainHop = path.join(root, 'chain-hop-' + names[4]);
    fs.symlinkSync(chainTarget, chainHop);
    fs.symlinkSync(chainHop, path.join(codexSkills, names[4]));
    // [5]: broken symlink -> ambiguous(broken_symlink)
    fs.symlinkSync(path.join(root, 'does-not-exist', names[5]), path.join(codexSkills, names[5]));

    const prev = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--migrate-baseline', baselineFile, '--standalone', '--json'], env);
    expect(prev.status, prev.out).toBe(0);
    const plan = parseLastJson(prev.stdout).codex_migration;
    const byName = new Map(plan.entries.map((e) => [e.name, e]));

    expect(byName.get(names[0]).classification).toBe('identical');
    expect(byName.get(names[1]).classification).toBe('different');
    expect(byName.get(names[2]).classification).toBe('locally_modified');
    expect(byName.get(names[3]).classification).toBe('ambiguous');
    expect(byName.get(names[3]).reasons).toContain('real_directory');
    expect(byName.get(names[4]).classification).toBe('ambiguous');
    expect(byName.get(names[4]).reasons).toContain('chained_symlink');
    expect(byName.get(names[5]).classification).toBe('ambiguous');
    expect(byName.get(names[5]).reasons).toContain('broken_symlink');

    expect(plan.counts.identical).toBe(1);
    expect(plan.counts.different).toBe(1);
    expect(plan.counts.locally_modified).toBe(1);
    expect(plan.counts.ambiguous).toBe(3);
    expect(plan.counts.selected_adopt).toBe(2);

    // Explicit attempt to force migrating the real directory is refused.
    const forced = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--migrate-select', names[3], '--standalone', '--json'], env);
    expect(forced.status).toBe(2);
    expect(jsonError(forced).code).toBe('GSKILLS_USAGE');

    // Apply migrates ONLY [0] and [1], leaving [2], [3], [4], [5] untouched.
    const applyRes = install(REPO, ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', plan.plan_token, '--migrate-baseline', baselineFile, '--standalone', '--yes', '--json'], env);
    expect(applyRes.status, applyRes.out).toBe(0);
    const applied = parseLastJson(applyRes.stdout).codex_migration;
    expect(applied.adopted.sort()).toEqual([names[0], names[1]].sort());

    // Verify real directory was NEVER displaced and kept exact content + inode.
    expect(fs.lstatSync(realDirPath).isDirectory()).toBe(true);
    expect(fs.lstatSync(realDirPath).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(realDirSkillMd, 'utf8')).toBe(realDirContent);
    expect(fs.statSync(realDirSkillMd).ino).toBe(realDirStat.ino);
    // Verify locally_modified symlink stayed untouched.
    expect(fs.lstatSync(localModRec.linkPath).isSymbolicLink()).toBe(true);
    assertTargetsUntouched([identicalRec, diffNoBaseRec, localModRec]);

    // Managed skill edited after install (known base from state.skills[name].digest) MUST classify as locally_modified.
    const managedSkillMd = path.join(paths.skills, names[0], 'SKILL.md');
    fs.appendFileSync(managedSkillMd, '\n<!-- user edit on managed skill -->\n');
    const postEditPrev = gskills(['migrate', 'codex', '--preview', '--standalone', '--json'], env);
    expect(postEditPrev.status, postEditPrev.out).toBe(0);
    const postEditByName = new Map(parseLastJson(postEditPrev.stdout).codex_migration.entries.map((e) => [e.name, e]));
    expect(postEditByName.get(names[0]).classification).toBe('locally_modified');
    expect(postEditByName.get(names[0]).reasons).toContain('managed_local_edit_against_recorded_base');
  });

  test('5. failed mid-migration rolls back cleanly and leaves Codex using exact previous working set', async () => {
    const { root, env, paths } = makeCodexMachine('mig-rollback');
    const names = standaloneSkillNames().slice(0, 12);
    const codexSkills = path.join(paths.codex, 'skills');
    const { records } = seedLegacyPackSymlinks(root, codexSkills, names, { variant: 'different' });

    // Start from an existing partial install (75 managed, 12 skipped) so rollback must restore prior state too.
    expect(install(REPO, ['--yes', '--harness', 'codex', '--standalone'], env).status).toBe(0);
    const priorStateRaw = fs.readFileSync(paths.state, 'utf8');
    const priorReceiptRaw = fs.readFileSync(paths.receipt, 'utf8');

    const prev = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--standalone', '--json'], env);
    expect(prev.status, prev.out).toBe(0);
    const token = parseLastJson(prev.stdout).codex_migration.plan_token;

    // Case 5A: failure mid-loop after moving 5 symlinks.
    const logsA = [];
    const rcA = await installApi(
      ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', token, '--standalone', '--yes'],
      {
        srcDir: REPO,
        env,
        log: (s) => logsA.push(s),
        migrateHooks: {
          afterMoveSymlink(_entry, idx) {
            if (idx === 4) throw new Error('injected disk error during symlink move');
          },
        },
      },
    );
    expect(rcA).toBe(1);
    for (const r of records) {
      expect(fs.lstatSync(r.linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(r.linkPath)).toBe(r.targetDir);
    }
    expect(fs.readFileSync(paths.state, 'utf8')).toBe(priorStateRaw);
    expect(fs.readFileSync(paths.receipt, 'utf8')).toBe(priorReceiptRaw);
    expect(fs.existsSync(path.join(paths.gskills, 'migrations'))).toBe(false);
    assertTargetsUntouched(records);

    // Case 5B: failure AFTER all symlinks moved and install step ran (afterInstall).
    const logsB = [];
    const rcB = await installApi(
      ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', token, '--standalone', '--yes'],
      {
        srcDir: REPO,
        env,
        log: (s) => logsB.push(s),
        migrateHooks: {
          afterInstall() {
            throw new Error('injected failure after install commit');
          },
        },
      },
    );
    expect(rcB).toBe(1);
    for (const r of records) {
      expect(fs.lstatSync(r.linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(r.linkPath)).toBe(r.targetDir);
    }
    expect(fs.readFileSync(paths.state, 'utf8')).toBe(priorStateRaw);
    expect(fs.readFileSync(paths.receipt, 'utf8')).toBe(priorReceiptRaw);
    expect(fs.existsSync(path.join(paths.gskills, 'migrations'))).toBe(false);
    for (const n of names) {
      expect(fs.existsSync(path.join(paths.skills, n))).toBe(false);
    }
    assertTargetsUntouched(records);
  });

  test('6. second run after migration is a complete idempotent no-op with zero mutations and zero redundant backups', () => {
    const { root, env, paths } = makeCodexMachine('mig-idempotent');
    const names = standaloneSkillNames().slice(0, 10);
    const codexSkills = path.join(paths.codex, 'skills');
    seedLegacyPackSymlinks(root, codexSkills, names, { variant: 'different' });

    const prev1 = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--standalone', '--json'], env);
    expect(prev1.status, prev1.out).toBe(0);
    const token1 = parseLastJson(prev1.stdout).codex_migration.plan_token;

    const app1 = install(REPO, ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', token1, '--standalone', '--yes', '--json'], env);
    expect(app1.status, app1.out).toBe(0);
    const migrationsAfterFirst = fs.readdirSync(path.join(paths.gskills, 'migrations'));
    expect(migrationsAfterFirst).toHaveLength(1);
    const stateBeforeSecond = fs.readFileSync(paths.state, 'utf8');
    const receiptBeforeSecond = fs.readFileSync(paths.receipt, 'utf8');

    // Re-running the exact same apply command with the already-applied token is a complete no-op.
    const app2 = install(REPO, ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', token1, '--standalone', '--yes', '--json'], env);
    expect(app2.status, app2.out).toBe(0);
    const res2 = parseLastJson(app2.stdout).codex_migration;
    expect(res2.status).toBe('noop');
    expect(res2.applied).toBe(false);
    expect(res2.backup_dir).toBeNull();
    expect(fs.readdirSync(path.join(paths.gskills, 'migrations'))).toEqual(migrationsAfterFirst);
    expect(fs.readFileSync(paths.state, 'utf8')).toBe(stateBeforeSecond);
    expect(fs.readFileSync(paths.receipt, 'utf8')).toBe(receiptBeforeSecond);

    // Fresh preview shows 109 already_managed, 0 adoptable; applying that fresh token is also a no-op.
    const prev2 = gskills(['migrate', 'codex', '--preview', '--standalone', '--json'], env);
    expect(prev2.status, prev2.out).toBe(0);
    const plan2 = parseLastJson(prev2.stdout).codex_migration;
    expect(plan2.counts.already_managed).toBe(109);
    expect(plan2.counts.selected_adopt).toBe(0);

    const app3 = gskills(['migrate', 'codex', '--apply', '--confirm', plan2.plan_token, '--standalone', '--yes', '--json'], env);
    expect(app3.status, app3.out).toBe(0);
    expect(parseLastJson(app3.stdout).codex_migration.status).toBe('noop');
    expect(fs.readdirSync(path.join(paths.gskills, 'migrations'))).toEqual(migrationsAfterFirst);
    expect(fs.readFileSync(paths.state, 'utf8')).toBe(stateBeforeSecond);
  });

  test('7. next normal gskills sync updates adopted skills automatically when upstream changes', () => {
    const { root, env, paths } = makeCodexMachine('mig-sync');
    const originDir = path.join(root, 'origin-repo');
    fs.cpSync(REPO, originDir, {
      recursive: true,
      filter: (p) => path.basename(p) !== '.git' && path.basename(p) !== 'node_modules',
    });
    git(originDir, 'init', '-q', '-b', 'main');
    const c1 = commitAll(originDir, 'initial release');
    expect(c1).toMatch(/^[0-9a-f]{40}$/);

    const adoptedName = standaloneSkillNames(originDir)[0];
    const codexSkills = path.join(paths.codex, 'skills');
    const { records } = seedLegacyPackSymlinks(root, codexSkills, [adoptedName], { repoDir: originDir, variant: 'different' });

    const prev = install(originDir, ['--harness', 'codex', '--migrate-codex', 'preview', '--standalone', '--json'], env);
    expect(prev.status, prev.out).toBe(0);
    const token = parseLastJson(prev.stdout).codex_migration.plan_token;

    const app = install(originDir, ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', token, '--standalone', '--yes', '--json'], env);
    expect(app.status, app.out).toBe(0);
    expect(readJson(paths.state).skills[adoptedName].adopted_from_codex_migration).toBeTruthy();

    // Update the adopted skill upstream on main.
    const marker = 'UPSTREAM_SYNC_UPDATE_MARKER_V2';
    fs.appendFileSync(path.join(originDir, 'skills', adoptedName, 'SKILL.md'), '\n' + marker + '\n');
    const c2 = commitAll(originDir, 'update adopted skill');
    expect(c2).not.toBe(c1);

    // Run normal gskills sync pointing at local origin on main (no fake GBRAIN_HOME!).
    const syncRes = gskills(['sync', '--adopt-channel', 'main', '--origin', originDir, '--yes', '--json'], env);
    expect(syncRes.status, syncRes.out).toBe(0);
    const installedText = fs.readFileSync(path.join(paths.skills, adoptedName, 'SKILL.md'), 'utf8');
    expect(installedText).toContain(marker);

    // Doctor is clean and external legacy target remains untouched.
    const doc = gskills(['doctor', '--json'], env);
    expect(doc.status, doc.out).toBe(0);
    expect(parseLastJson(doc.stdout).doctor.status).toBe('ok');
    assertTargetsUntouched(records);
  });

  test('8. Bun/GBrain runtime resolution reports underlying error + selected binaries, prefers newer ~/.bun/bin/bun, and --standalone works cleanly without fake GBRAIN_HOME', () => {
    const root = testDir('bun-gbrain');
    const home = path.join(root, 'home');
    const oldBinDir = path.join(root, 'old-path-bin');
    const homeBunBin = path.join(home, '.bun', 'bin');
    fs.mkdirSync(oldBinDir, { recursive: true });
    fs.mkdirSync(homeBunBin, { recursive: true });

    // Create configured ~/.gbrain/config.json in the REAL HOME (no fake GBRAIN_HOME override!).
    fs.mkdirSync(path.join(home, '.gbrain'), { recursive: true });
    writeJson(path.join(home, '.gbrain', 'config.json'), { engine: 'pglite' });

    // Fake old bun 1.3.10 on PATH and newer ~/.bun/bin/bun 1.4.3.
    const oldBun = path.join(oldBinDir, 'bun');
    fs.writeFileSync(oldBun, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.3.10"; exit 0; fi\nexec ' + shellQuote(process.execPath) + ' "$@"\n', { mode: 0o755 });
    const newBun = path.join(homeBunBin, 'bun');
    fs.writeFileSync(newBun, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.4.3"; exit 0; fi\nexec ' + shellQuote(process.execPath) + ' "$@"\n', { mode: 0o755 });

    // Fake codex on PATH.
    fs.writeFileSync(path.join(oldBinDir, 'codex'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi\nif [ "$1" = "features" ]; then echo "codex_hooks true"; exit 0; fi\n', { mode: 0o755 });
    for (const name of ['node', 'git', 'env']) {
      const real = whichReal(name);
      if (real) fs.symlinkSync(real, path.join(oldBinDir, name));
    }

    // Fake gbrain that fails under bun 1.3.10 with a runtime error, but reports 0.52.1 under bun 1.4.3.
    const gbrainBin = path.join(homeBunBin, 'gbrain');
    fs.writeFileSync(gbrainBin, [
      '#!/bin/sh',
      'v=$(bun --version 2>/dev/null)',
      'if [ "$v" = "1.3.10" ]; then',
      '  echo "SyntaxError: bun 1.3.10 cannot load gbrain runtime" >&2',
      '  exit 2',
      'fi',
      'if [ "$1" = "--version" ]; then echo "gbrain 0.52.1"; exit 0; fi',
      'exit 0',
    ].join('\n'), { mode: 0o755 });

    const baseEnv = {
      PATH: oldBinDir + ':/usr/bin:/bin',
      HOME: home,
      LANG: 'C.UTF-8',
      TMPDIR: root,
      GSKILLS_AUTO_UPDATE: 'off',
      GSKILLS_CODEX_APP_BIN: 'none',
    };

    // 8A: Probing gbrain falls back from failing PATH bun 1.3.10 to ~/.bun/bin/bun 1.4.3,
    // detects real GBrain 0.52.1 (never "unknown version"), and reports both binaries + initial error!
    const oldGbrainRes = install(REPO, ['--harness', 'codex', '--json'], baseEnv);
    expect(oldGbrainRes.status).toBe(1);
    const oldErr = jsonError(oldGbrainRes);
    expect(oldErr.code).toBe('GSKILLS_GBRAIN_TOO_OLD');
    expect(oldErr.message).toContain('0.52.1');
    expect(oldErr.message).not.toContain('unknown version');
    expect(oldErr.message).toContain('1.3.10');
    expect(oldErr.message).toContain('1.4.3');
    expect(oldErr.message).toContain('SyntaxError: bun 1.3.10 cannot load gbrain runtime');
    expect(oldErr.context.gbrain).toBe(gbrainBin);
    expect(oldErr.context.gbrain_version).toBe('0.52.1');
    expect(oldErr.context.bun_selected).toMatchObject({ path: newBun, version: '1.4.3', source: 'bun_home' });
    expect(oldErr.context.bun_candidates.map((c) => c.version)).toEqual(['1.3.10', '1.4.3']);
    expect(oldErr.fix).toContain('--standalone');

    // 8B: When gbrain fails under ALL bun candidates, report GSKILLS_GBRAIN_RUNTIME_ERROR (never GSKILLS_GBRAIN_TOO_OLD!).
    fs.writeFileSync(gbrainBin, '#!/bin/sh\necho "fatal: missing native addon libfoo.so" >&2\nexit 127\n', { mode: 0o755 });
    const rtErrRes = install(REPO, ['--harness', 'codex', '--json'], baseEnv);
    expect(rtErrRes.status).toBe(1);
    const rtErr = jsonError(rtErrRes);
    expect(rtErr.code).toBe('GSKILLS_GBRAIN_RUNTIME_ERROR');
    expect(rtErr.message).toContain('exited with code 127');
    expect(rtErr.message).toContain('missing native addon libfoo.so');
    expect(rtErr.context.gbrain).toBe(gbrainBin);
    expect(rtErr.context.exit_code).toBe(127);
    expect(rtErr.context.bun_candidates.length).toBeGreaterThanOrEqual(2);
    expect(rtErr.fix).toContain('--standalone');

    // 8C: Explicit --standalone works cleanly even with broken gbrain and configured ~/.gbrain/config.json (NO fake GBRAIN_HOME!).
    const stRes = install(REPO, ['--standalone', '--yes', '--harness', 'codex'], baseEnv);
    expect(stRes.status, stRes.out).toBe(0);
    const paths = gskillsPaths(baseEnv);
    const st = readJson(paths.state);
    expect(st.install_profile).toBe('standalone');
    expect(st.standalone_explicit).toBe(true);
    expect(Object.keys(st.skills)).toHaveLength(109);

    // Doctor and status succeed cleanly without GBrain or fake GBRAIN_HOME, and report runtime info.
    const doc = gskills(['doctor', '--json'], baseEnv);
    expect(doc.status, doc.out).toBe(0);
    const docJson = parseLastJson(doc.stdout).doctor;
    expect(docJson.status).toBe('ok');
    expect(docJson.runtime.install_profile).toBe('standalone');
    expect(docJson.runtime.standalone_explicit).toBe(true);
    expect(docJson.runtime.bun.selected.path).toBe(newBun);
    expect(docJson.runtime.bun.selected.version).toBe('1.4.3');
    expect(docJson.runtime.bun.shadowed_by_older_path).toBe(true);

    // Re-running install.mjs without --standalone keeps standalone profile cleanly.
    const rerun = install(REPO, ['--yes', '--harness', 'codex'], baseEnv);
    expect(rerun.status, rerun.out).toBe(0);
    expect(readJson(paths.state).install_profile).toBe('standalone');

    // 8D: When PATH bun (1.3.10) fails gbrain --version and newer ~/.bun/bin/bun (1.4.3) succeeds
    // with a current GBrain version, runtime probing selects ~/.bun/bin/bun cleanly.
    const freshRoot = testDir('bun-fallback-ok');
    const freshHome = path.join(freshRoot, 'home');
    const freshBunHome = path.join(freshHome, '.bun', 'bin');
    const freshOldBin = path.join(freshRoot, 'old-bin');
    fs.mkdirSync(freshBunHome, { recursive: true });
    fs.mkdirSync(freshOldBin, { recursive: true });
    fs.writeFileSync(path.join(freshOldBin, 'bun'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.3.10"; exit 0; fi\nexec ' + shellQuote(process.execPath) + ' "$@"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(freshBunHome, 'bun'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.4.3"; exit 0; fi\nexec ' + shellQuote(process.execPath) + ' "$@"\n', { mode: 0o755 });
    const okGbrainBin = path.join(freshOldBin, 'gbrain');
    fs.writeFileSync(okGbrainBin, [
      '#!/bin/sh',
      'VER=$(bun --version 2>/dev/null || echo unknown)',
      'if [ "$VER" = "1.3.10" ]; then',
      '  echo "SyntaxError: bun 1.3.10 cannot load gbrain runtime" >&2',
      '  exit 1',
      'fi',
      'if [ "$1" = "--version" ]; then echo "0.61.0"; exit 0; fi',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });
    const probeEnv = {
      ...process.env,
      HOME: freshHome,
      PATH: freshOldBin + ':' + '/usr/local/bin:/usr/bin:/bin',
    };
    // Direct runtime probe check for PATH->~/.bun/bin/bun fallback success
    const probed = probeGbrain(okGbrainBin, gskillsPaths(probeEnv), probeEnv);
    expect(probed.ok).toBe(true);
    expect(probed.version).toBe('0.61.0');
    expect(probed.fallback_used).toBe(true);
    expect(probed.selected_bun.source).toBe('bun_home');
    expect(probed.selected_bun.version).toBe('1.4.3');
    expect(probed.bun_runtime.shadowed_by_older_path).toBe(true);
    expect(probed.attempts).toHaveLength(2);
    expect(probed.attempts[0].ok).toBe(false);
    expect(probed.attempts[1].ok).toBe(true);
  });

  test('9. Codex app-bundled vs shell CLI displayed separately; distinct installed/indexed, hooks-wired, hooks-approved, guard status; never auto-approves hooks or rewrites unrelated MCP settings', () => {
    const root = testDir('codex-status-invariants');
    const appBundledDir = path.join(root, 'Codex.app', 'Contents', 'Resources');
    fs.mkdirSync(appBundledDir, { recursive: true });
    const appCodexBin = path.join(appBundledDir, 'codex');
    fs.writeFileSync(appCodexBin, '#!/bin/sh\necho "codex-cli 0.168.0"\n', { mode: 0o755 });

    const { env, paths } = makeCodexMachine('codex-status-inner', {
      codexVersion: '0.174.0',
      extraEnv: { GSKILLS_CODEX_APP_BIN: appCodexBin },
    });

    // Seed unrelated MCP settings in config.toml AND unrelated JSON settings in ~/.codex/settings.json.
    fs.mkdirSync(paths.codex, { recursive: true });
    const unrelatedSection = [
      '# user custom config header',
      'model = "gpt-5-codex"',
      '',
      '[mcp_servers.custom_docs]',
      'command = "npx"',
      'args = ["-y", "@example/docs-mcp"]',
      '',
      '[mcp_servers.custom_docs.env]',
      'DOCS_MODE = "readonly"',
      '',
    ].join('\n');
    fs.writeFileSync(paths.codexConfig, unrelatedSection);
    const unrelatedJsonPath = path.join(paths.codex, 'settings.json');
    const unrelatedJsonRaw = JSON.stringify({ theme: 'dark', mcpServers: { notes: { command: 'notes-mcp' } } }, null, 2) + '\n';
    fs.writeFileSync(unrelatedJsonPath, unrelatedJsonRaw);

    // Install for Codex standalone.
    const inst = install(REPO, ['--yes', '--harness', 'codex', '--standalone'], env);
    expect(inst.status, inst.out).toBe(0);

    // Install output distinguishes shell CLI vs app-bundled AND all 4 facets.
    expect(inst.stdout).toContain('0.174.0');
    expect(inst.stdout).toContain('0.168.0');
    expect(inst.stdout).toContain('codex skills: 109 installed (0 skipped), index ok (109 indexed in codex-user)');
    expect(inst.stdout).toContain('codex hooks: wired; hooks approval: unapproved');

    // Hard invariant: hooks are NEVER auto-approved!
    const configAfter = fs.readFileSync(paths.codexConfig, 'utf8');
    expect(configAfter).not.toContain('trusted_hash');
    // Hard invariant: unrelated MCP settings and JSON settings are preserved untouched!
    expect(configAfter).toContain('# user custom config header');
    expect(configAfter).toContain('model = "gpt-5-codex"');
    expect(configAfter).toContain('[mcp_servers.custom_docs]\ncommand = "npx"\nargs = ["-y", "@example/docs-mcp"]');
    expect(configAfter).toContain('[mcp_servers.custom_docs.env]\nDOCS_MODE = "readonly"');
    expect(fs.readFileSync(unrelatedJsonPath, 'utf8')).toBe(unrelatedJsonRaw);

    // gskills status (JSON + text) shows differing binaries separately + all 4 distinct facets.
    const statusJsonRes = gskills(['status', '--json'], env);
    expect(statusJsonRes.status, statusJsonRes.out).toBe(0);
    const stJson = parseLastJson(statusJsonRes.stdout);
    const cx = stJson.harnesses.codex;
    expect(cx.binaries.differ).toBe(true);
    expect(cx.binaries.versions_differ).toBe(true);
    expect(cx.binaries.shell_cli.version).toBe('0.174.0');
    expect(cx.binaries.app_bundled.version).toBe('0.168.0');
    expect(cx.codex_status.skills.managed_count).toBe(109);
    expect(cx.codex_status.skills.skipped_count).toBe(0);
    expect(cx.codex_status.skills.index.healthy).toBe(true);
    expect(cx.hooks).toBe('wired');
    expect(cx.hooks_approved).toBe(false);
    expect(cx.hooks_approval_status).toBe('unapproved');
    expect(['enforced', 'partially_enforced']).toContain(cx.guard_enforcement.mode);
    expect(cx.guard_enforcement.enforced_entries).toBeGreaterThan(0);

    const statusText = gskills(['status'], env);
    expect(statusText.status, statusText.out).toBe(0);
    expect(statusText.stdout).toContain('shell CLI 0.174.0');
    expect(statusText.stdout).toContain('app-bundled 0.168.0');
    expect(statusText.stdout).toContain('codex skills: 109 installed (0 skipped)');
    expect(statusText.stdout).toContain('codex hooks: wired; hooks approval: unapproved');

    // gskills doctor (JSON + text) reports the same distinct binaries & facets.
    const docText = gskills(['doctor'], env);
    expect(docText.status, docText.out).toBe(0);
    expect(docText.stdout).toContain('shell CLI 0.174.0');
    expect(docText.stdout).toContain('app-bundled 0.168.0');
    expect(docText.stdout).toContain('codex hooks: wired; hooks approval: unapproved');

    // When the user approves all wired hooks in Codex config.toml, status/doctor detect approved!
    const hooksDoc = readJson(paths.codexHooks);
    const prefix = codexTrustPrefix(paths.codexHooks, env);
    const approvalBlocks = [];
    for (const event of ['UserPromptSubmit', 'SessionStart']) {
      const label = event === 'SessionStart' ? 'session_start' : 'user_prompt_submit';
      for (const [gi, g] of (hooksDoc.hooks?.[event] ?? []).entries()) {
        for (const [hi, h] of (g.hooks ?? []).entries()) {
          const handler = {
            ...(h.additionalContextLimit !== undefined && h.additionalContextLimit !== 2500 ? { additionalContextLimit: h.additionalContextLimit } : {}),
            async: h.async ?? false,
            command: h.command,
            ...(h.statusMessage !== undefined ? { statusMessage: h.statusMessage } : {}),
            timeout: Math.max(1, h.timeout ?? 600),
            type: 'command',
          };
          const identity = {
            event_name: label,
            hooks: [handler],
            ...(event === 'SessionStart' && g.matcher != null ? { matcher: g.matcher } : {}),
          };
          const hash = 'sha256:' + sha256(JSON.stringify(identity));
          const key = prefix + ':' + label + ':' + gi + ':' + hi;
          approvalBlocks.push('[hooks.state.' + JSON.stringify(key) + ']\ntrusted_hash = ' + JSON.stringify(hash) + '\nenabled = true\n');
        }
      }
    }
    fs.appendFileSync(paths.codexConfig, '\n' + approvalBlocks.join('\n'));

    const approvedStatus = parseLastJson(gskills(['status', '--json'], env).stdout);
    expect(approvedStatus.harnesses.codex.hooks_approved).toBe(true);
    expect(approvedStatus.harnesses.codex.hooks_approval_status).toBe('approved');
    expect(gskills(['status'], env).stdout).toContain('hooks approval: approved');

    // Verify reminder-only guard reporting when guard is turned off or level is 1.
    expect(gskills(['level', '1'], env).status).toBe(0);
    const remStatus = gskills(['status', '--json'], env);
    expect(parseLastJson(remStatus.stdout).harnesses.codex.guard_enforcement.mode).toBe('reminder_only');
    expect(gskills(['status'], env).stdout).toContain('codex guard: reminder-only');

    // Corrupting or deleting skill-index/codex-user/index.bin while leaving receipt.json intact
    // MUST report healthy=false, index_verified=false, and status='corrupt'/'missing' (never 'ok').
    const indexBinPath = path.join(paths.gskills, 'skill-index', 'codex-user', 'index.bin');
    const origIndexBytes = fs.readFileSync(indexBinPath);
    fs.writeFileSync(indexBinPath, Buffer.from('corrupted-index-bytes'));
    const corruptStatus = parseLastJson(gskills(['status', '--json'], env).stdout).harnesses.codex.skills_index;
    const corruptDocRes = gskills(['doctor', '--json'], env);
    expect(corruptDocRes.status).toBe(1);
    const corruptDoctor = parseLastJson(corruptDocRes.stdout).doctor;
    expect(corruptStatus.healthy).toBe(false);
    expect(corruptStatus.index_verified).toBe(false);
    expect(corruptStatus.status).toBe('corrupt');
    expect(corruptDoctor.status).toBe('mismatch');
    expect(corruptDoctor.code).toBe('GSKILLS_INDEX_CORRUPT');
    expect(corruptDoctor.resolver_indexes.find((x) => x.catalog === 'codex-user')?.status).toBe('corrupt');

    fs.rmSync(indexBinPath);
    const missingStatus = parseLastJson(gskills(['status', '--json'], env).stdout).harnesses.codex.skills_index;
    const missingDocRes = gskills(['doctor', '--json'], env);
    expect(missingDocRes.status).toBe(1);
    const missingDoctor = parseLastJson(missingDocRes.stdout).doctor;
    expect(missingStatus.healthy).toBe(false);
    expect(missingStatus.index_verified).toBe(false);
    expect(missingStatus.status).toBe('missing');
    expect(missingDoctor.status).toBe('mismatch');
    expect(missingDoctor.code).toBe('GSKILLS_INDEX_CORRUPT');
    expect(missingDoctor.resolver_indexes.find((x) => x.catalog === 'codex-user')?.status).toBe('corrupt');

    // Restoring index.bin restores healthy=true, status='ok'.
    fs.writeFileSync(indexBinPath, origIndexBytes);
    const restoredStatus = parseLastJson(gskills(['status', '--json'], env).stdout).harnesses.codex.skills_index;
    expect(restoredStatus.healthy).toBe(true);
    expect(restoredStatus.index_verified).toBe(true);
    expect(restoredStatus.status).toBe('ok');
  });

  test('10. regression guards: --migrate-codex apply --dry-run is rejected, co-installed harnesses & printed apply command preserve all harnesses, and partial rollback keeps active journal', async () => {
    const { root, env, paths } = makeCodexMachine('mig-dryrun-coinstall', {
      extraShims: {
        claude: 'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs')) + ' "$@"',
      },
      extraEnv: { FAKE_CLAUDE_VERSION: '2.1.332' },
    });
    const names = standaloneSkillNames().slice(0, 4);
    const codexSkills = path.join(paths.codex, 'skills');
    const { records } = seedLegacyPackSymlinks(root, codexSkills, names, { variant: 'different' });

    // Co-install both Claude Code and Codex standalone.
    const coInst = install(REPO, ['--standalone', '--yes', '--harness', 'claude-code,codex'], env);
    expect(coInst.status, coInst.out).toBe(0);
    expect(Object.keys(readJson(paths.state).harnesses).sort()).toEqual(['claude-code', 'codex']);

    // Preview via gskills migrate codex --preview.
    const prev = gskills(['migrate', 'codex', '--preview', '--standalone', '--json'], env);
    expect(prev.status, prev.out).toBe(0);
    const token = parseLastJson(prev.stdout).codex_migration.plan_token;

    // --migrate-codex apply --dry-run MUST be refused before touching any symlink!
    const badDry = install(REPO, ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', token, '--dry-run', '--standalone', '--json'], env);
    expect(badDry.status).toBe(2);
    expect(jsonError(badDry).code).toBe('GSKILLS_USAGE');
    const badCliDry = gskills(['migrate', 'codex', '--apply', '--confirm', token, '--dry-run', '--standalone', '--json'], env);
    expect(badCliDry.status).toBe(2);
    expect(jsonError(badCliDry).code).toBe('GSKILLS_USAGE');
    for (const r of records) {
      expect(fs.lstatSync(r.linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(r.linkPath)).toBe(r.targetDir);
    }
    expect(fs.existsSync(path.join(paths.gskills, 'migrations'))).toBe(false);

    // Real gskills migrate codex --apply MUST preserve claude-code alongside codex!
    const app = gskills(['migrate', 'codex', '--apply', '--confirm', token, '--standalone', '--yes', '--json'], env);
    expect(app.status, app.out).toBe(0);
    const postState = readJson(paths.state);
    expect(Object.keys(postState.harnesses).sort()).toEqual(['claude-code', 'codex']);
    expect(postState.pending_detach ?? {}).toEqual({});
    for (const n of names) {
      expect(postState.skills[n]).toBeTruthy();
      expect(fs.existsSync(path.join(codexSkills, n))).toBe(false);
    }
    assertTargetsUntouched(records);

    // Printed Apply command from preview MUST preserve co-installed harnesses (and sets/quoted paths),
    // and post-migration state.json is stamped inside the install journal so gskills rollback never refuses.
    const co2 = makeCodexMachine('mig-printed-apply', {
      extraShims: {
        claude: 'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs')) + ' "$@"',
      },
      extraEnv: { FAKE_CLAUDE_VERSION: '2.1.332' },
    });
    const names2 = standaloneSkillNames().slice(4, 7);
    seedLegacyPackSymlinks(co2.root, path.join(co2.paths.codex, 'skills'), names2, { variant: 'different' });
    expect(install(REPO, ['--standalone', '--yes', '--harness', 'claude-code,codex'], co2.env).status).toBe(0);

    const textPrev = gskills(['migrate', 'codex', '--preview', '--standalone'], co2.env);
    expect(textPrev.status, textPrev.out).toBe(0);
    const applyLine = textPrev.stdout.split('\n').find((l) => l.includes('Apply command:'));
    expect(applyLine).toBeTruthy();
    const applyArgv = applyLine.split('Apply command:')[1].trim().split(/\s+/).slice(1);
    const ranPrinted = install(REPO, applyArgv, co2.env);
    expect(ranPrinted.status, ranPrinted.out).toBe(0);
    expect(Object.keys(readJson(co2.paths.state).harnesses).sort()).toEqual(['claude-code', 'codex']);
    for (const n of names2) {
      expect(readJson(co2.paths.state).skills[n]).toBeTruthy();
      expect(fs.existsSync(path.join(co2.paths.codex, 'skills', n))).toBe(false);
    }

    // Partial rollback guard: if journal rollback throws during mid-migration failure,
    // keep the active install journal and state intact (side='partial') and still restore Codex symlinks.
    const prb = makeCodexMachine('mig-partial-rb');
    const names3 = standaloneSkillNames().slice(0, 3);
    const prbLinks = seedLegacyPackSymlinks(prb.root, path.join(prb.paths.codex, 'skills'), names3, { variant: 'different' }).records;
    const prbPrev = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--standalone', '--json'], prb.env);
    expect(prbPrev.status, prbPrev.out).toBe(0);
    const prbToken = parseLastJson(prbPrev.stdout).codex_migration.plan_token;
    const prbRc = await installApi(
      ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', prbToken, '--standalone', '--yes', '--json'],
      {
        srcDir: REPO,
        env: prb.env,
        log: () => {},
        migrateHooks: {
          afterInstall: () => { throw new Error('injected post-install boom'); },
          beforeRollback: () => { throw new Error('injected journal rollback failure'); },
        },
      },
    );
    expect(prbRc).toBe(1);
    const migDirs = fs.readdirSync(path.join(prb.paths.gskills, 'migrations'));
    expect(migDirs).toHaveLength(1);
    const migManifest = readJson(path.join(prb.paths.gskills, 'migrations', migDirs[0], 'manifest.json'));
    expect(migManifest.status).toBe('rollback_incomplete');
    expect(migManifest.rollback_error).toContain('injected journal rollback failure');
    expect(fs.existsSync(prb.paths.journal)).toBe(true);
    expect(fs.existsSync(prb.paths.state)).toBe(true);
    for (const r of prbLinks) {
      expect(fs.lstatSync(r.linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(r.linkPath)).toBe(r.targetDir);
    }

    // Aliased harness skills folder (~/.claude/skills -> ~/.codex/skills) MUST flag every entry shared/ambiguous.
    const aliased = makeCodexMachine('mig-aliased-root');
    const aNames = standaloneSkillNames().slice(0, 2);
    seedLegacyPackSymlinks(aliased.root, path.join(aliased.paths.codex, 'skills'), aNames, { variant: 'identical' });
    fs.mkdirSync(aliased.paths.claude, { recursive: true });
    fs.symlinkSync(path.join(aliased.paths.codex, 'skills'), path.join(aliased.paths.claude, 'skills'));
    const aPrev = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--standalone', '--json'], aliased.env);
    expect(aPrev.status, aPrev.out).toBe(0);
    const aPlan = parseLastJson(aPrev.stdout).codex_migration;
    for (const n of aNames) {
      const e = aPlan.entries.find((x) => x.name === n);
      expect(e.classification).toBe('ambiguous');
      expect(e.reasons).toContain('shared_target_other_harness');
    }
    expect(aPlan.counts.selected_adopt).toBe(0);

    // Rollback MUST refuse to delete a newly created real directory occupying a moved symlink's original path.
    const conflictRb = makeCodexMachine('mig-rb-dir-conflict');
    const cNames = standaloneSkillNames().slice(0, 2);
    const cRecs = seedLegacyPackSymlinks(conflictRb.root, path.join(conflictRb.paths.codex, 'skills'), cNames, { variant: 'different' }).records;
    const cPrev = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--standalone', '--json'], conflictRb.env);
    expect(cPrev.status, cPrev.out).toBe(0);
    const cToken = parseLastJson(cPrev.stdout).codex_migration.plan_token;
    const recreatedDir = cRecs[0].linkPath;
    const userMarkerFile = path.join(recreatedDir, 'user-created.txt');
    const cRc = await installApi(
      ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', cToken, '--standalone', '--yes', '--json'],
      {
        srcDir: REPO,
        env: conflictRb.env,
        log: () => {},
        migrateHooks: {
          beforeInstall: () => {
            fs.mkdirSync(recreatedDir, { recursive: true });
            fs.writeFileSync(userMarkerFile, 'keep-me-safe');
            throw new Error('injected failure after external tool created real dir');
          },
        },
      },
    );
    expect(cRc).toBe(1);
    expect(fs.lstatSync(recreatedDir).isDirectory()).toBe(true);
    expect(fs.readFileSync(userMarkerFile, 'utf8')).toBe('keep-me-safe');
  });

  // ── 11. Post-commit rollback + interrupted recovery + unrelated file safety ──
  test('11. gskills rollback restores migrated symlinks, recovers interrupted migrations, and preserves unrelated files on failure', async () => {
    // 11A: Committed migration followed by install.mjs --rollback MUST restore original Codex symlinks.
    const rbHome = makeCodexMachine('mig-post-commit-rollback');
    const names = standaloneSkillNames().slice(0, 3);
    const seeded = seedLegacyPackSymlinks(rbHome.root, path.join(rbHome.paths.codex, 'skills'), names, { variant: 'identical' });
    const prev = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--standalone', '--json'], rbHome.env);
    expect(prev.status, prev.out).toBe(0);
    const token = parseLastJson(prev.stdout).codex_migration.plan_token;
    const app = install(REPO, ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', token, '--standalone', '--yes', '--json'], rbHome.env);
    expect(app.status, app.out).toBe(0);
    for (const r of seeded.records) {
      expect(fs.existsSync(r.linkPath)).toBe(false);
      expect(fs.existsSync(path.join(rbHome.paths.skills, r.name, 'SKILL.md'))).toBe(true);
    }
    expect(fs.existsSync(path.join(rbHome.paths.gskills, 'codex-migration-active.json'))).toBe(false);
    const jAfter = readJson(rbHome.paths.journal);
    expect(jAfter.codex_migration?.adopted).toEqual([...names].sort());

    const rb = gskills(['rollback', '--force'], rbHome.env);
    expect(rb.status, rb.out).toBe(0);
    expect(rb.out).toContain('Restored 3 migrated Codex symlinks');
    for (const r of seeded.records) {
      expect(fs.lstatSync(r.linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(r.linkPath)).toBe(r.targetDir);
    }

    // 11B: Interrupted migration before Journal.open (simulated SIGKILL via active pointer + moved links)
    // MUST block a new install with GSKILLS_PARTIAL_INSTALL and recover cleanly via install.mjs --rollback.
    const intr = makeCodexMachine('mig-interrupted-sigkill');
    const iNames = standaloneSkillNames().slice(0, 2);
    const iSeeded = seedLegacyPackSymlinks(intr.root, path.join(intr.paths.codex, 'skills'), iNames, { variant: 'identical' });
    const fakeMigId = '2026-12-09T20-00-00-000Z-deadbeef';
    const fakeMigDir = path.join(intr.paths.gskills, 'migrations', fakeMigId);
    const fakeSymlinksDir = path.join(fakeMigDir, 'symlinks');
    fs.mkdirSync(fakeSymlinksDir, { recursive: true });
    const manifestEntries = iSeeded.records.map((r) => {
      const backupLink = path.join(fakeSymlinksDir, r.name);
      fs.renameSync(r.linkPath, backupLink);
      return { skill: r.name, original_path: r.linkPath, backup_link_path: backupLink, link_target: r.targetDir };
    });
    const fakeManifest = path.join(fakeMigDir, 'manifest.json');
    fs.writeFileSync(fakeManifest, JSON.stringify({ schema_version: 1, id: fakeMigId, status: 'in_progress', symlinks: manifestEntries }, null, 2));
    fs.writeFileSync(path.join(intr.paths.gskills, 'codex-migration-active.json'), JSON.stringify({ schema_version: 1, migration_id: fakeMigId, backup_dir: fakeMigDir, manifest_path: fakeManifest }, null, 2));

    const blocked = install(REPO, ['--harness', 'codex', '--standalone', '--yes', '--json'], intr.env);
    expect(blocked.status).not.toBe(0);
    expect(jsonError(blocked).code).toBe('GSKILLS_PARTIAL_INSTALL');

    const recovered = install(REPO, ['--rollback'], intr.env);
    expect(recovered.status, recovered.out).toBe(0);
    expect(recovered.out).toContain('Recovered interrupted Codex migration');
    expect(fs.existsSync(path.join(intr.paths.gskills, 'codex-migration-active.json'))).toBe(false);
    for (const r of iSeeded.records) {
      expect(fs.lstatSync(r.linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(r.linkPath)).toBe(r.targetDir);
    }

    // Also verify `gskills rollback` itself recovers an interrupted migration without rolling back an earlier good install.
    const intrCli = makeCodexMachine('mig-interrupted-cli-rb');
    const icBase = install(REPO, ['--harness', 'codex', '--standalone', '--yes'], intrCli.env);
    expect(icBase.status, icBase.out).toBe(0);
    const icPriorJournalId = readJson(intrCli.paths.journal).id;
    const icSkill = standaloneSkillNames()[0];
    fs.rmSync(path.join(intrCli.paths.skills, icSkill), { recursive: true, force: true });
    const icSeeded = seedLegacyPackSymlinks(intrCli.root, path.join(intrCli.paths.codex, 'skills'), [icSkill], { variant: 'identical' });
    const icMigId = '2026-12-09T20-10-00-000Z-cafebabe';
    const icMigDir = path.join(intrCli.paths.gskills, 'migrations', icMigId);
    const icSymDir = path.join(icMigDir, 'symlinks');
    fs.mkdirSync(icSymDir, { recursive: true });
    const icBackup = path.join(icSymDir, icSkill);
    fs.renameSync(icSeeded.records[0].linkPath, icBackup);
    const icManifest = path.join(icMigDir, 'manifest.json');
    fs.writeFileSync(icManifest, JSON.stringify({
      schema_version: 1,
      id: icMigId,
      status: 'in_progress',
      symlinks: [{ skill: icSkill, original_path: icSeeded.records[0].linkPath, backup_link_path: icBackup, link_target: icSeeded.records[0].targetDir }],
    }, null, 2));
    fs.writeFileSync(path.join(intrCli.paths.gskills, 'codex-migration-active.json'), JSON.stringify({ schema_version: 1, migration_id: icMigId, backup_dir: icMigDir, manifest_path: icManifest }, null, 2));

    const icRec = gskills(['rollback'], intrCli.env);
    expect(icRec.status, icRec.out).toBe(0);
    expect(icRec.out).toContain('Recovered interrupted Codex migration');
    expect(fs.lstatSync(icSeeded.records[0].linkPath).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(icSeeded.records[0].linkPath)).toBe(icSeeded.records[0].targetDir);
    // Prior healthy install journal MUST remain 'complete' (not rolled back!).
    expect(readJson(intrCli.paths.journal).id).toBe(icPriorJournalId);
    expect(readJson(intrCli.paths.journal).status).toBe('complete');

    // 11C: Failed migration rollback MUST NOT delete an unrelated file/folder created under ~/.gskills during the run.
    const unr = makeCodexMachine('mig-preserve-unrelated');
    const uNames = standaloneSkillNames().slice(0, 2);
    const uSeeded = seedLegacyPackSymlinks(unr.root, path.join(unr.paths.codex, 'skills'), uNames, { variant: 'different' });
    const uPrev = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--standalone', '--json'], unr.env);
    expect(uPrev.status, uPrev.out).toBe(0);
    const uToken = parseLastJson(uPrev.stdout).codex_migration.plan_token;
    const unrelatedDir = path.join(unr.paths.gskills, 'custom-user-notes');
    const unrelatedFile = path.join(unrelatedDir, 'keep.txt');
    const uRc = await installApi(
      ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', uToken, '--standalone', '--yes', '--json'],
      {
        srcDir: REPO,
        env: unr.env,
        log: () => {},
        migrateHooks: {
          beforeInstall: () => {
            fs.mkdirSync(unrelatedDir, { recursive: true });
            fs.writeFileSync(unrelatedFile, 'do-not-delete-me');
            throw new Error('injected failure after concurrent external write');
          },
        },
      },
    );
    expect(uRc).toBe(1);
    expect(fs.readFileSync(unrelatedFile, 'utf8')).toBe('do-not-delete-me');
    for (const r of uSeeded.records) {
      expect(fs.lstatSync(r.linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(r.linkPath)).toBe(r.targetDir);
    }
  });

  // ── 12. Follow-override token consistency, empty Codex home, mutually exclusive flags & Apply command flags ──
  test('12. follow-override preview/apply token matches, fresh Codex home works, --rollback conflict rejected, and Apply command preserves flags', () => {
    // 12A: Followed-source override (skill set aside in follow/replaced) MUST match token between preview and apply.
    const fol = makeCodexMachine('mig-follow-override');
    const baseIns = install(REPO, ['--harness', 'codex', '--standalone', '--yes'], fol.env);
    expect(baseIns.status, baseIns.out).toBe(0);
    const allNames = standaloneSkillNames();
    const followedSkill = allNames[0];
    const adoptSkill = allNames[1];
    // Simulate a followed source replacing followedSkill: set aside release copy in follow/replaced + record source.
    const followRoot = path.join(fol.paths.gskills, 'follow');
    const replacedDir = path.join(followRoot, 'replaced', followedSkill);
    const followCodexDir = path.join(followRoot, 'codex', followedSkill);
    fs.mkdirSync(path.dirname(replacedDir), { recursive: true });
    fs.renameSync(path.join(fol.paths.skills, followedSkill), replacedDir);
    fs.mkdirSync(followCodexDir, { recursive: true });
    fs.writeFileSync(path.join(followCodexDir, 'SKILL.md'), '---\nname: ' + followedSkill + '\ndescription: followed override\n---\n# Override\n');
    fs.writeFileSync(path.join(followRoot, 'records.json'), JSON.stringify({
      schema: 1,
      sources: {
        'local-test': {
          identity: 'local-test',
          harnesses: ['codex'],
          replace: [followedSkill],
        },
      },
    }, null, 2));
    // Also remove managed adoptSkill and seed a Codex-only symlink to adopt.
    fs.rmSync(path.join(fol.paths.skills, adoptSkill), { recursive: true, force: true });
    const aSeeded = seedLegacyPackSymlinks(fol.root, path.join(fol.paths.codex, 'skills'), [adoptSkill], { variant: 'identical' });

    const fPrev = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--standalone', '--json'], fol.env);
    expect(fPrev.status, fPrev.out).toBe(0);
    const fToken = parseLastJson(fPrev.stdout).codex_migration.plan_token;
    const fApp = install(REPO, ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', fToken, '--standalone', '--yes', '--json'], fol.env);
    expect(fApp.status, fApp.out).toBe(0);
    expect(parseLastJson(fApp.stdout).codex_migration.status).toBe('applied');
    expect(fs.existsSync(aSeeded.records[0].linkPath)).toBe(false);
    expect(fs.existsSync(path.join(fol.paths.skills, adoptSkill, 'SKILL.md'))).toBe(true);
    // Followed override stays set aside cleanly (not leaked into ~/.gskills/skills).
    expect(fs.existsSync(replacedDir)).toBe(true);

    // 12B: Fresh Codex home WITHOUT ~/.codex/skills directory MUST preview & apply with 0 adopted links cleanly.
    const fresh = makeCodexMachine('mig-fresh-no-skills-dir');
    expect(fs.existsSync(path.join(fresh.paths.codex, 'skills'))).toBe(false);
    const frPrev = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--standalone', '--json'], fresh.env);
    expect(frPrev.status, frPrev.out).toBe(0);
    const frPlan = parseLastJson(frPrev.stdout).codex_migration;
    expect(frPlan.counts.selected_adopt).toBe(0);
    const frApp = install(REPO, ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', frPlan.plan_token, '--standalone', '--yes', '--json'], fresh.env);
    expect(frApp.status, frApp.out).toBe(0);

    // 12C: --migrate-codex preview --rollback and apply --rollback MUST fail with GSKILLS_USAGE before touching journal.
    const rbConflict1 = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--rollback', '--json'], fresh.env);
    expect(rbConflict1.status).not.toBe(0);
    expect(jsonError(rbConflict1).code).toBe('GSKILLS_USAGE');
    const rbConflict2 = install(REPO, ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', 'cmig_1234', '--rollback', '--json'], fresh.env);
    expect(rbConflict2.status).not.toBe(0);
    expect(jsonError(rbConflict2).code).toBe('GSKILLS_USAGE');
    // Fresh install state MUST still be intact (not rolled back!).
    expect(fs.existsSync(fresh.paths.state)).toBe(true);

    // 12D: Printed Apply command MUST preserve behavior-changing flags (--no-schedule, --no-auto-update, --level).
    const flagHome = makeCodexMachine('mig-apply-flags');
    seedLegacyPackSymlinks(flagHome.root, path.join(flagHome.paths.codex, 'skills'), [allNames[0]], { variant: 'identical' });
    const flagPrev = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--standalone', '--no-schedule', '--no-auto-update', '--level', '0'], flagHome.env);
    expect(flagPrev.status, flagPrev.out).toBe(0);
    const applyLine = flagPrev.stdout.split('\n').find((l) => l.includes('Apply command:')) ?? '';
    expect(applyLine).toContain('--no-schedule');
    expect(applyLine).toContain('--no-auto-update');
    expect(applyLine).toContain('--level 0');
    expect(applyLine).toContain('--standalone');
  });

  // ── 13. Configured Hermes external_dirs + OpenClaw extraDirs sharing & move-boundary digest TOCTOU ──
  test('13. configured Hermes external_dirs & OpenClaw extraDirs mark Codex links shared, and target digest drift at move boundary aborts', async () => {
    const sh = makeCodexMachine('mig-configured-roots');
    const names = standaloneSkillNames().slice(0, 3);
    const seeded = seedLegacyPackSymlinks(sh.root, path.join(sh.paths.codex, 'skills'), names, { variant: 'identical' });

    // Point Hermes config.yaml skills.external_dirs at an external dir holding link 0's target.
    const hermesExtDir = path.join(sh.root, 'hermes-ext-skills');
    fs.mkdirSync(hermesExtDir, { recursive: true });
    fs.symlinkSync(seeded.records[0].targetDir, path.join(hermesExtDir, names[0]));
    fs.mkdirSync(sh.paths.hermes, { recursive: true });
    fs.writeFileSync(path.join(sh.paths.hermes, 'config.yaml'), 'skills:\n  external_dirs:\n    - ' + JSON.stringify(hermesExtDir) + '\n');

    // Point OpenClaw openclaw.json skills.load.extraDirs at an external dir holding link 1's target.
    const ocExtDir = path.join(sh.root, 'openclaw-ext-skills');
    fs.mkdirSync(ocExtDir, { recursive: true });
    fs.symlinkSync(seeded.records[1].targetDir, path.join(ocExtDir, names[1]));
    const ocStateDir = path.join(sh.paths.home, '.openclaw');
    fs.mkdirSync(ocStateDir, { recursive: true });
    fs.writeFileSync(path.join(ocStateDir, 'openclaw.json'), JSON.stringify({ skills: { load: { extraDirs: [ocExtDir] } } }, null, 2));

    const prev = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--standalone', '--json'], sh.env);
    expect(prev.status, prev.out).toBe(0);
    const plan = parseLastJson(prev.stdout).codex_migration;
    const e0 = plan.entries.find((e) => e.name === names[0]);
    const e1 = plan.entries.find((e) => e.name === names[1]);
    const e2 = plan.entries.find((e) => e.name === names[2]);
    expect(e0.classification).toBe('ambiguous');
    expect(e0.reasons).toContain('shared_target_other_harness');
    expect(e0.shared_with.some((s) => s.harness === 'hermes')).toBe(true);
    expect(e1.classification).toBe('ambiguous');
    expect(e1.reasons).toContain('shared_target_other_harness');
    expect(e1.shared_with.some((s) => s.harness === 'openclaw')).toBe(true);
    expect(e2.classification).toBe('identical');
    expect(plan.counts.selected_adopt).toBe(1);

    // Move-boundary TOCTOU: mutate target content of link 1 while link 0 is moved under --migrate-select identical.
    const drift = makeCodexMachine('mig-target-digest-toctou');
    const dNames = standaloneSkillNames().slice(0, 2);
    const dSeeded = seedLegacyPackSymlinks(drift.root, path.join(drift.paths.codex, 'skills'), dNames, { variant: 'identical' });
    const dPrev = install(REPO, ['--harness', 'codex', '--migrate-codex', 'preview', '--migrate-select', 'identical', '--standalone', '--json'], drift.env);
    expect(dPrev.status, dPrev.out).toBe(0);
    const dToken = parseLastJson(dPrev.stdout).codex_migration.plan_token;
    const dLogs = [];
    const dRc = await installApi(
      ['--harness', 'codex', '--migrate-codex', 'apply', '--migrate-confirm', dToken, '--migrate-select', 'identical', '--standalone', '--yes', '--json'],
      {
        srcDir: REPO,
        env: drift.env,
        log: (line) => dLogs.push(line),
        migrateHooks: {
          afterMoveSymlink: (_entry, idx) => {
            if (idx === 0) {
              fs.appendFileSync(path.join(dSeeded.records[1].targetDir, 'SKILL.md'), '\n<!-- mutated mid-move -->\n');
            }
          },
        },
      },
    );
    expect(dRc).toBe(7);
    // Symlink 0 MUST have been atomically restored on abort!
    expect(fs.lstatSync(dSeeded.records[0].linkPath).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(dSeeded.records[0].linkPath)).toBe(dSeeded.records[0].targetDir);
  });

  // ── 14. --resume preserves explicit --standalone & OpenClaw refreshIndex uses fallback Bun env ──
  test('14. --resume preserves --standalone against broken GBrain, and OpenClaw refreshIndex receives resolved fallback Bun env', () => {
    // 14A: Unfinished journal from an explicit --standalone install MUST resume standalone even if a broken GBrain is configured.
    const resHome = makeCodexMachine('mig-resume-standalone');
    // Seed a configured GBrain at paths.gbrainDir whose wrapper fails hard if probed.
    const gbDir = resHome.paths.gbrainDir;
    fs.mkdirSync(gbDir, { recursive: true });
    fs.writeFileSync(path.join(gbDir, 'config.json'), JSON.stringify({ engine: 'pglite' }));
    const brokenGb = path.join(resHome.shim, 'gbrain');
    fs.writeFileSync(brokenGb, '#!/bin/sh\necho "broken gbrain runtime" >&2\nexit 1\n');
    fs.chmodSync(brokenGb, 0o755);
    fs.mkdirSync(resHome.paths.gskills, { recursive: true });
    fs.writeFileSync(resHome.paths.journal, JSON.stringify({
      schema_version: 1,
      id: '2026-12-09T20-00-00-000Z',
      status: 'failed',
      failed_step: 'skills',
      started_at: '2026-12-09T20:00:00.000Z',
      argv: ['--harness', 'codex', '--standalone', '--yes'],
      source: { kind: 'checkout', path: REPO },
      selected_harnesses: ['codex'],
      install_profile: 'standalone',
      standalone_explicit: true,
      steps: [],
      touched: [],
    }, null, 2));

    const resumed = install(REPO, ['--resume', '--yes'], resHome.env);
    expect(resumed.status, resumed.out).toBe(0);
    const st = readJson(resHome.paths.state);
    expect(st.install_profile).toBe('standalone');
    expect(st.standalone_explicit).toBe(true);

    // 14B: OpenClaw refreshIndex MUST invoke gbrain with the resolved working fallback Bun PATH, not the broken primary PATH.
    const oc = makeCodexMachine('mig-openclaw-fallback-bun');
    const badBunDir = path.join(oc.root, 'bad-bun');
    const goodBunDir = path.join(oc.root, '.bun', 'bin');
    fs.mkdirSync(badBunDir, { recursive: true });
    fs.mkdirSync(goodBunDir, { recursive: true });
    fs.writeFileSync(path.join(badBunDir, 'bun'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.3.0"; exit 0; fi\necho "dyld: bad bun" >&2\nexit 134\n');
    fs.chmodSync(path.join(badBunDir, 'bun'), 0o755);
    fs.writeFileSync(path.join(goodBunDir, 'bun'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.4.4"; exit 0; fi\necho "good-bun-ok"\nexit 0\n');
    fs.chmodSync(path.join(goodBunDir, 'bun'), 0o755);
    const ocProbeLog = path.join(oc.root, 'gbrain-openclaw-env.log');
    const gbBin = path.join(oc.shim, 'gbrain');
    fs.writeFileSync(gbBin, '#!/bin/sh\nif [ "$1" = "--version" ]; then\n  bun -e "1" >/dev/null 2>&1 || exit 134\n  echo "gbrain 0.60.833.0"\n  exit 0\nfi\nif [ "$1" = "setup" ] && [ "$2" = "openclaw" ]; then\n  echo "$PATH" > ' + JSON.stringify(ocProbeLog) + '\n  bun -e "1" >/dev/null 2>&1 || exit 134\n  echo "{\"ok\":true}"\n  exit 0\nfi\necho "{}"\nexit 0\n');
    fs.chmodSync(gbBin, 0o755);
    const ocState = path.join(oc.root, '.openclaw');
    const ocPluginDir = path.join(ocState, 'gbrain', 'gbrain-skill-resolver');
    fs.mkdirSync(ocPluginDir, { recursive: true });
    fs.writeFileSync(path.join(ocPluginDir, 'index.js'), 'const HOME = ' + JSON.stringify(path.join(oc.root, '.gbrain')) + ';\n');
    fs.mkdirSync(path.join(oc.root, '.gbrain'), { recursive: true });
    fs.writeFileSync(path.join(oc.root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite' }));
    const ocWs = path.join(ocState, 'workspace');
    fs.mkdirSync(ocWs, { recursive: true });
    const ocCli = path.join(oc.shim, 'openclaw');
    fs.writeFileSync(ocCli, [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "openclaw 1.0.0"; exit 0; fi',
      'if [ "$1" = "config" ] && [ "$2" = "get" ]; then echo "[]"; exit 0; fi',
      'if [ "$1" = "config" ] && [ "$2" = "set" ]; then exit 0; fi',
      'if [ "$1" = "agents" ]; then printf "%s\\n" ' + shellQuote(JSON.stringify([{ id: 'main', workspace: ocWs }])) + '; exit 0; fi',
      'if [ "$1" = "skills" ]; then printf "%s\\n" ' + shellQuote('{"skills":[]}') + '; exit 0; fi',
      'echo "{}"',
    ].join('\n') + '\n');
    fs.chmodSync(ocCli, 0o755);

    const ocEnv = { ...oc.env, PATH: badBunDir + ':' + oc.shim + ':/usr/bin:/bin', HOME: oc.root, GBRAIN_HOME: oc.root, OPENCLAW_STATE_DIR: ocState };
    const ocIns = install(REPO, ['--harness', 'openclaw', '--level', '0', '--yes'], ocEnv);
    expect(ocIns.status, ocIns.out).toBe(0);
    expect(fs.existsSync(ocProbeLog)).toBe(true);
    expect(fs.readFileSync(ocProbeLog, 'utf8').trim().startsWith(goodBunDir + ':')).toBe(true);
    // Rollback of the OpenClaw install MUST also invoke gbrain refreshIndex with the working fallback Bun env.
    fs.rmSync(ocProbeLog, { force: true });
    const ocRb = install(REPO, ['--rollback', '--force'], ocEnv);
    expect(ocRb.status, ocRb.out).toBe(0);
    expect(fs.existsSync(ocProbeLog)).toBe(true);
    expect(fs.readFileSync(ocProbeLog, 'utf8').trim().startsWith(goodBunDir + ':')).toBe(true);
  });
});
