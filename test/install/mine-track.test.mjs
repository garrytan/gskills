import { describe, expect, setDefaultTimeout, test } from 'bun:test';

setDefaultTimeout(120_000);
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODES, GskillsError } from '../../lib/install/errors.mjs';
import { pluginSkills } from '../../lib/install/claude.mjs';
import { detach, diff, mineCommand, rehydrateLinkedClaudeLinks, save, sessionSave, status, verifyExportConsent, versions } from '../../lib/install/mine.mjs';
import { findDisallowedSymlink, inspectPathAncestors, legacyLinkedSourceId, legacyTrackedSourceId, privateRoot, privateSourcesFile, probeGbrainSaveLog, readPrivateSources, restoredRoot, syncConfigFile, trackStateFile, verifyWriteBackTarget } from '../../lib/install/mine-track.mjs';
import { gskillsPaths, hashTree, treeDigest, writeJson } from '../../lib/install/util.mjs';
import { bun, FIXTURES, jsonError, makeEnv, REPO, run, testDir } from './helpers.mjs';

const CLI = path.join(REPO, 'lib', 'install', 'cli.mjs');
const HOOK = path.join(REPO, 'hooks', 'gskills-hook.mjs');
const SKILL = 'fixture-plain-helper';
const FAKE_BIN = path.join(REPO, 'test', 'install', 'fixtures');

function whichReal(name) {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const p = path.join(dir, name);
    try { if (fs.statSync(p).isFile()) { fs.accessSync(p, fs.constants.X_OK); return p; } } catch {}
  }
  throw new Error(name + ' not on PATH');
}

function shimBin(root, scripts, name = 'bin') {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [cmd, body] of Object.entries(scripts)) {
    const p = path.join(dir, cmd);
    fs.writeFileSync(p, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  }
  return dir;
}

function home(label, { harness = 'codex' } = {}) {
  const root = testDir(label);
  const env = makeEnv(root);
  const paths = gskillsPaths(env);
  fs.mkdirSync(paths.skills, { recursive: true });
  fs.mkdirSync(path.join(paths.app, 'skills'), { recursive: true });
  fs.cpSync(path.join(FIXTURES, 'skills-v1', SKILL), path.join(paths.skills, SKILL), { recursive: true });
  fs.cpSync(path.join(FIXTURES, 'skills-v1', SKILL), path.join(paths.app, 'skills', SKILL), { recursive: true });
  if (harness === 'claude-code') {
    fs.mkdirSync(pluginSkills(paths), { recursive: true });
    fs.cpSync(path.join(FIXTURES, 'skills-v1', SKILL), path.join(pluginSkills(paths), SKILL), { recursive: true });
  }
  const state = {
    schema: 1,
    level: 1,
    installed_sets: ['default'],
    harnesses: { [harness]: { installed: true } },
    skills: {
      [SKILL]: {
        digest: treeDigest(hashTree(path.join(paths.skills, SKILL))),
        proactive: false,
        level: 1,
        line: '',
      },
    },
  };
  writeJson(paths.state, state, 0o600);
  return { root, env, paths, state, repo: paths.mine };
}

function writeSkill(dir, name, body = 'Do the task cleanly.\n') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Test skill ' + name + '.\n---\n\n' + body);
  return dir;
}

function mine(env, ...args) {
  return run(bun(), [CLI, 'mine', ...args], env);
}

function mineJson(env, ...args) {
  const r = mine(env, ...args, '--json');
  const line = r.stdout.trim().split('\n').reverse().find((l) => l.startsWith('{'));
  return { ...r, json: line ? JSON.parse(line) : null, error: jsonError(r) };
}

function mineJsonTty(h, ...args) {
  const opts = args.length && typeof args.at(-1) === 'object' && !Array.isArray(args.at(-1)) ? args.pop() : {};
  const out = [];
  let error = null;
  let code = 0;
  try {
    code = mineCommand(args, {
      paths: h.paths,
      env: opts.env ?? h.env,
      state: JSON.parse(fs.readFileSync(h.paths.state, 'utf8')),
      json: true,
      log: (l) => out.push(l),
      terminal: opts.terminal ?? { isTTY: true, ask: async () => '' },
    });
  } catch (e) {
    error = e;
    code = e.exit ?? 1;
  }
  const last = out.at(-1);
  return { status: code, error, json: last?.startsWith('{') ? JSON.parse(last) : null, out: out.join('\n') };
}

function git(repo, ...args) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr);
  return r.stdout.trim();
}

describe('local tracking for harness skill folders (Stage 1 PR 1.1)', () => {
  test('bounded walk resumes across budget cutoffs with an injected clock and completes cleanly', () => {
    const h = home('track-bounded-walk');
    const claudeDir = path.join(h.env.HOME, '.claude', 'skills');
    const agentsDir = path.join(h.env.HOME, '.agents', 'skills');
    const codexDir = path.join(h.paths.codex, 'skills');
    writeSkill(path.join(claudeDir, 'alpha'), 'alpha', 'Alpha body.\n');
    writeSkill(path.join(claudeDir, 'beta'), 'beta', 'Beta body.\n');
    writeSkill(path.join(agentsDir, 'gamma'), 'gamma', 'Gamma body.\n');
    writeSkill(path.join(codexDir, 'delta'), 'delta', 'Delta body.\n');

    // Inject a clock that finishes the first skill under ceilingMs, then exceeds budgetMs so the walk pauses.
    let tick = 1_700_000_000_000;
    const now = () => {
      tick += 20;
      return tick;
    };

    const first = sessionSave(h.paths, h.env, h.state, { budgetMs: 100, ceilingMs: 60_000, now });
    expect(first).not.toBeNull();
    expect(first.walk_partial).toBe(true);
    expect(first.code).toBe('GSKILLS_MINE_SLOW');
    expect(first.tracked_saved.length).toBeGreaterThanOrEqual(1);
    expect(first.tracked_saved.length).toBeLessThan(4);

    const midStatus = status(h.paths, h.env, h.state);
    expect(midStatus.tracking.walk_in_progress).toBe(true);
    expect(midStatus.tracking.last_completed_walk).toBeNull();
    expect(midStatus.tracking.resume_after).toBeTruthy();

    // Resume on subsequent session starts with a normal clock until all 4 are tracked.
    const seenIds = new Set(first.tracked_saved.map((s) => s.source_id));
    let t = 1_700_000_010_000;
    for (let i = 0; i < 6; i++) {
      const next = sessionSave(h.paths, h.env, h.state, { budgetMs: 5000, ceilingMs: 5000, now: () => (t += 1) });
      if (!next) break;
      for (const s of next.tracked_saved) seenIds.add(s.source_id);
      if (!next.walk_partial) break;
    }
    expect(seenIds.size).toBe(4);

    const doneStatus = status(h.paths, h.env, h.state);
    expect(doneStatus.tracking.walk_in_progress).toBe(false);
    expect(doneStatus.tracking.last_completed_walk).toBeTruthy();
    expect(doneStatus.tracked_sources.filter((s) => s.state === 'saved')).toHaveLength(4);

    // Once complete and nothing changed, the next session start runs zero git commands.
    const gitLog = path.join(h.root, 'git.log');
    const envWithLog = {
      ...h.env,
      PATH: shimBin(h.root, { git: 'echo "$@" >> ' + JSON.stringify(gitLog) + '\nexec ' + JSON.stringify(whichReal('git')) + ' "$@"' }) + ':' + h.env.PATH,
    };
    // Warm seen signature once with the shimmed git binary path using an injected clock,
    // then verify zero git commands on an unchanged repeat session start.
    const fastOpts = { budgetMs: 60_000, ceilingMs: 60_000, now: () => (t += 1) };
    const warm = sessionSave(h.paths, envWithLog, h.state, fastOpts);
    expect(warm?.walk_partial ?? false).toBe(false);
    fs.rmSync(gitLog, { force: true });
    expect(sessionSave(h.paths, envWithLog, h.state, fastOpts)).toBeNull();
    expect(fs.existsSync(gitLog)).toBe(false);
  });

  test('GBrain save-log prioritizes walk order as a hint only, never calls saved or sets save_dir, and a healthy gap:false log still catches manual edits and new folders', () => {
    const h = home('track-gbrain-log');
    const claudeDir = path.join(h.env.HOME, '.claude', 'skills');
    const alphaDir = writeSkill(path.join(claudeDir, 'alpha'), 'alpha', 'Alpha v1.\n');
    const zetaDir = writeSkill(path.join(claudeDir, 'zeta'), 'zeta', 'Zeta v1.\n');

    const logFile = path.join(h.root, 'gbrain-calls.log');
    const payloadFile = path.join(h.root, 'gbrain-payload.json');
    writeJson(payloadFile, {
      cursor: 'cur-100',
      gap: false,
      saves: [{ path: zetaDir, name: 'zeta' }],
    });
    const fakeGbrain = shimBin(h.root, {
      gbrain: [
        'echo "$@" >> ' + JSON.stringify(logFile),
        'if [ "$1" = "skills" ] && [ "$2" = "saves" ]; then',
        '  case " $* " in',
        '    *" --limit 0 "*) cat ' + JSON.stringify(payloadFile) + '; exit 0 ;;',
        '    *) cat ' + JSON.stringify(payloadFile) + '; exit 0 ;;',
        '  esac',
        'fi',
        'echo "unexpected gbrain call: $*" >&2',
        'exit 2',
      ].join('\n'),
    }, 'gbrain-bin');
    h.env.PATH = fakeGbrain + ':' + h.env.PATH;

    // Cut off right after 1 tracked skill: zeta (from save-log hint) MUST be saved first, before alpha!
    let tick = 1_700_000_000_000;
    const now = () => {
      tick += 20;
      return tick;
    };
    const r1 = sessionSave(h.paths, h.env, h.state, { budgetMs: 100, ceilingMs: 60_000, now });
    expect(r1).not.toBeNull();
    expect(r1.walk_partial).toBe(true);
    expect(r1.tracked_saved[0].skill).toBe('zeta');

    // Finish the walk cleanly.
    let t = 1_700_000_020_000;
    const r2 = sessionSave(h.paths, h.env, h.state, { budgetMs: 5000, ceilingMs: 5000, now: () => (t += 1) });
    expect(r2).not.toBeNull();
    expect(r2.tracked_saved.map((s) => s.skill)).toContain('alpha');

    const st1 = status(h.paths, h.env, h.state);
    expect(st1.tracking.last_completed_walk).toBeTruthy();
    expect(st1.tracking.save_log.supported).toBe(true);
    expect(st1.tracking.save_log.cursor).toBe('cur-100');
    expect(st1.tracking.save_log.gap).toBe(false);

    // Now the save-log returns gap:false with ZERO new saves, while a user manually edits alpha
    // AND creates a brand-new skill folder GBrain never wrote. Both MUST be captured!
    writeJson(payloadFile, { cursor: 'cur-100', gap: false, saves: [] });
    fs.appendFileSync(path.join(alphaDir, 'SKILL.md'), '\nManual edit outside GBrain.\n');
    writeSkill(path.join(claudeDir, 'manual-folder'), 'manual-folder', 'Created by hand.\n');

    const r3 = sessionSave(h.paths, h.env, h.state, { budgetMs: 5000, ceilingMs: 5000, now: () => (t += 1) });
    expect(r3).not.toBeNull();
    const names3 = r3.tracked_saved.map((s) => s.skill).sort();
    expect(names3).toEqual(['alpha', 'manual-folder']);

    // Verify gbrain was NEVER called with "saved" or "save_dir".
    const gbrainCalls = fs.readFileSync(logFile, 'utf8');
    expect(gbrainCalls).not.toMatch(/\bsaved\b/);
    expect(gbrainCalls).not.toContain('save_dir');
  });

  test('missing or unsupported GBrain save-log degrades cleanly to bounded walk only', () => {
    const h = home('track-gbrain-unsupported');
    const claudeDir = path.join(h.env.HOME, '.claude', 'skills');
    writeSkill(path.join(claudeDir, 'solo-skill'), 'solo-skill', 'Solo.\n');
    const fakeGbrain = shimBin(h.root, {
      gbrain: 'echo "unknown subcommand" >&2; exit 1',
    }, 'gbrain-old');
    h.env.PATH = fakeGbrain + ':' + h.env.PATH;

    const r = sessionSave(h.paths, h.env, h.state);
    expect(r).not.toBeNull();
    expect(r.tracked_saved.map((s) => s.skill)).toEqual(['solo-skill']);
    const st = status(h.paths, h.env, h.state);
    expect(st.tracking.save_log.supported).toBe(false);
    expect(st.tracking.last_completed_walk).toBeTruthy();
  });

  test('skips .git checkouts, symlinks, gstack layout (.gstack-owned, .source-path), installer markers, and external symlinks inside folders, naming skipped folders once', () => {
    const h = home('track-skip-foreign');
    const claudeDir = path.join(h.env.HOME, '.claude', 'skills');
    const codexDir = path.join(h.paths.codex, 'skills');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    // Real gstack checkout symlink (~/.claude/skills/gstack -> external checkout)
    const gstackCheckout = path.join(h.root, 'external-gstack');
    writeSkill(gstackCheckout, 'gstack', 'Upstream gstack.\n');
    fs.symlinkSync(gstackCheckout, path.join(claudeDir, 'gstack'));

    // Real gstack per-skill folder with .gstack-owned marker
    const gstackSkill = path.join(claudeDir, 'gstack-review');
    writeSkill(gstackSkill, 'gstack-review', 'Review.\n');
    fs.writeFileSync(path.join(gstackSkill, '.gstack-owned'), '1\n');

    // Real gstack Codex folder with .source-path marker
    const codexGstack = path.join(codexDir, 'gstack-codex');
    writeSkill(codexGstack, 'gstack-codex', 'Codex gstack.\n');
    fs.writeFileSync(path.join(codexGstack, '.source-path'), gstackCheckout + '\n');

    // Other installer marker (.clawhub.json)
    const clawDir = path.join(claudeDir, 'other-installer-skill');
    writeSkill(clawDir, 'other-installer-skill', 'Clawhub.\n');
    fs.writeFileSync(path.join(clawDir, '.clawhub.json'), '{}');

    // Git checkout folder (.git)
    const gitSkill = path.join(claudeDir, 'git-managed');
    writeSkill(gitSkill, 'git-managed', 'Git managed.\n');
    fs.mkdirSync(path.join(gitSkill, '.git'), { recursive: true });

    // Plain folder holding an external symlink inside
    const escapeSkill = path.join(claudeDir, 'escape-link');
    writeSkill(escapeSkill, 'escape-link', 'Has external link.\n');
    const outsideFile = path.join(h.root, 'outside.txt');
    fs.writeFileSync(outsideFile, 'outside\n');
    fs.symlinkSync(outsideFile, path.join(escapeSkill, 'ext.md'));

    // Genuine plain harness skill (should be the ONLY tracked folder)
    const plainDir = writeSkill(path.join(claudeDir, 'plain-agent-skill'), 'plain-agent-skill', 'Plain agent skill.\n');

    const first = sessionSave(h.paths, h.env, h.state);
    expect(first).not.toBeNull();
    expect(first.tracked_saved.map((s) => s.skill)).toEqual(['plain-agent-skill']);
    const skippedNames = first.skipped_folders.map((f) => f.name).sort();
    expect(skippedNames).toEqual(['escape-link', 'git-managed', 'gstack', 'gstack-codex', 'gstack-review', 'other-installer-skill']);
    expect(first.line).toContain('Skipped harness folders not tracked');
    expect(fs.existsSync(path.join(h.paths.skills, 'plain-agent-skill'))).toBe(false);
    expect(fs.existsSync(path.join(plainDir, 'SKILL.md'))).toBe(true);

    // Second session start: skipped folders are NOT named again!
    expect(sessionSave(h.paths, h.env, h.state)).toBeNull();

    // Even when the tracked skill changes on a later session, already-named skipped folders stay quiet!
    fs.appendFileSync(path.join(plainDir, 'SKILL.md'), '\nUpdated.\n');
    const second = sessionSave(h.paths, h.env, h.state);
    expect(second).not.toBeNull();
    expect(second.tracked_saved.map((s) => s.skill)).toEqual(['plain-agent-skill']);
    expect(second.skipped_folders).toEqual([]);
    expect(second.line).not.toContain('Skipped harness');
  });

  test('stable source_id, zero personal home paths inside ~/.gskills/mine git, private 0600 files, and fast privacy tier holds private tracked skills', () => {
    const h = home('track-privacy-and-paths');
    const claudeDir = path.join(h.env.HOME, '.claude', 'skills');
    const cleanDir = writeSkill(path.join(claudeDir, 'clean-helper'), 'clean-helper', 'Clean instructions.\n');
    const email = 'jo.person' + '@' + 'fastmail.com';
    const flaggedDir = writeSkill(path.join(claudeDir, 'secret-helper'), 'secret-helper', 'Send mail to ' + email + '.\n');

    const first = mineJson(h.env, 'save');
    expect(first.status).toBe(1);
    expect(first.error.code).toBe('GSKILLS_MINE_FLAGGED');
    expect(first.json.tracked_saved.map((s) => s.skill)).toEqual(['clean-helper']);
    expect(first.json.held.map((s) => s.skill)).toEqual(['secret-helper']);

    const sourceId = first.json.tracked_saved[0].source_id;
    expect(sourceId).toMatch(/^trk-[0-9a-f]{12}$/);

    // Edit clean-helper and re-save: source_id must stay identical!
    fs.appendFileSync(path.join(cleanDir, 'SKILL.md'), '\nSecond version.\n');
    // Also clean the private text from secret-helper so it saves now.
    fs.writeFileSync(path.join(flaggedDir, 'SKILL.md'), '---\nname: secret-helper\ndescription: Clean now.\n---\n\nClean body.\n');
    const second = mineJson(h.env, 'save');
    expect(second.status, second.out).toBe(0);
    const cleanRec = second.json.tracked_saved.find((s) => s.skill === 'clean-helper');
    expect(cleanRec.source_id).toBe(sourceId);

    // Check private dir & file permissions (0700 / 0600) outside git.
    expect(fs.statSync(privateRoot(h.paths)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(privateSourcesFile(h.paths)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(trackStateFile(h.paths)).mode & 0o777).toBe(0o600);

    // Verify ZERO personal home paths appear in any git commit, tree, or blob inside ~/.gskills/mine!
    const allObjs = git(h.repo, 'rev-list', '--all', '--objects').split('\n').filter(Boolean);
    for (const line of allObjs) {
      const oid = line.split(' ')[0];
      const raw = git(h.repo, 'cat-file', '-p', oid);
      expect(raw, 'git object ' + oid + ' leaked HOME path').not.toContain(h.env.HOME);
      expect(raw, 'git object ' + oid + ' leaked test root path').not.toContain(h.root);
      expect(raw, 'git object ' + oid + ' leaked email').not.toContain(email);
    }

    // Export defaults to local-only, storage is history only, and never activated into ~/.gskills/skills.
    const st = mineJson(h.env, 'status').json;
    const cleanStatus = st.tracked_sources.find((s) => s.source_id === sourceId);
    expect(cleanStatus).toMatchObject({ storage: 'history only', export: 'local-only', state: 'saved' });
    expect(fs.existsSync(path.join(h.paths.skills, 'clean-helper'))).toBe(false);
  });

  test('sync include (--dry-run, --confirm, --cancel, exit-4 waiting, stale drift) and sync exclude', () => {
    const h = home('track-sync-include-exclude');
    const claudeDir = path.join(h.env.HOME, '.claude', 'skills');
    const skillDir = writeSkill(path.join(claudeDir, 'sync-candidate'), 'sync-candidate', 'Ready for review.\n');
    const saved = mineJson(h.env, 'save');
    expect(saved.status, saved.out).toBe(0);
    const sourceId = saved.json.tracked_saved[0].source_id;

    // Bare sync include exits 4 with GSKILLS_MINE_WAITING and next_action naming --dry-run!
    const waitRes = mineJson(h.env, 'sync', 'include', sourceId);
    expect(waitRes.status).toBe(4);
    expect(waitRes.error.code).toBe('GSKILLS_MINE_WAITING');
    expect(waitRes.error.context.next_action).toEqual(['gskills', 'mine', 'sync', 'include', sourceId, '--dry-run']);
    expect(waitRes.error.fix).not.toMatch(/--confirm inc-/);
    expect(fs.existsSync(path.join(privateRoot(h.paths), 'reviews'))).toBe(false);
    expect(waitRes.error.recovery).not.toContain('--resume');
    expect(waitRes.error.recovery).not.toContain('--rollback');
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === sourceId).export).toBe('local-only');

    // --dry-run lists exact files and target_repo_id without mutating export.
    const dry1 = mineJson(h.env, 'sync', 'include', sourceId, '--dry-run');
    expect(dry1.status, dry1.out).toBe(0);
    expect(dry1.json.review_id).toMatch(/^inc-[0-9a-f]{12}$/);
    expect(dry1.json.target_repo_id).toBe('pending-local');
    expect(dry1.json.files.map((f) => f.path)).toEqual(['sync-candidate/SKILL.md']);
    expect(dry1.json.sent).toBe(false);

    // Non-TTY CLI confirm is refused with GSKILLS_MINE_NEEDS_PERSON (exit 6).
    const noTtyConfirm = mineJson(h.env, 'sync', 'include', sourceId, '--confirm', dry1.json.review_id);
    expect(noTtyConfirm.status).toBe(6);
    expect(noTtyConfirm.error.code).toBe('GSKILLS_MINE_NEEDS_PERSON');

    // Editing the skill after --dry-run makes --confirm fail with GSKILLS_MINE_REVIEW_STALE!
    fs.appendFileSync(path.join(skillDir, 'SKILL.md'), '\nEdited after dry run.\n');
    const staleEdit = mineJsonTty(h, 'sync', 'include', sourceId, '--confirm', dry1.json.review_id);
    expect(staleEdit.status).toBe(7);
    expect(staleEdit.error.code).toBe('GSKILLS_MINE_REVIEW_STALE');
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === sourceId).export).toBe('local-only');

    // Re-save, dry-run, then cancel: confirm must fail as stale!
    expect(mineJson(h.env, 'save').status).toBe(0);
    const dry2 = mineJson(h.env, 'sync', 'include', sourceId, '--dry-run');
    expect(dry2.status, dry2.out).toBe(0);
    const cancelled = mineJson(h.env, 'sync', 'include', '--cancel', dry2.json.review_id);
    expect(cancelled.status, cancelled.out).toBe(0);
    expect(cancelled.json.cancelled).toBe(true);
    expect(mineJsonTty(h, 'sync', 'include', sourceId, '--confirm', dry2.json.review_id).error.code).toBe('GSKILLS_MINE_REVIEW_STALE');

    // Dry-run, then change target_repo_id binding before confirm -> GSKILLS_MINE_REVIEW_STALE!
    const dry3 = mineJson(h.env, 'sync', 'include', sourceId, '--dry-run');
    writeJson(syncConfigFile(h.paths), { repo_id: 'repo-999', repo_slug: 'example/skills-mine' }, 0o600);
    expect(mineJsonTty(h, 'sync', 'include', sourceId, '--confirm', dry3.json.review_id).error.code).toBe('GSKILLS_MINE_REVIEW_STALE');

    // Fresh dry-run with repo-999 binding, then confirm in a terminal -> export becomes included for repo-999 (zero network).
    const dry4 = mineJson(h.env, 'sync', 'include', sourceId, '--dry-run');
    expect(dry4.json.target_repo_id).toBe('repo-999');
    const conf = mineJsonTty(h, 'sync', 'include', sourceId, '--confirm', dry4.json.review_id);
    expect(conf.status, conf.out).toBe(0);
    expect(conf.json).toMatchObject({ source_id: sourceId, export: 'included', target_repo_id: 'repo-999', sent: false });
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === sourceId)).toMatchObject({ export: 'included', export_repo_id: 'repo-999' });

    // Exclude switches it back to excluded and states already-sent snapshots are not recalled.
    const excl = mine(h.env, 'sync', 'exclude', sourceId);
    expect(excl.status, excl.out).toBe(0);
    expect(excl.stdout).toContain('stay local-only');
    expect(excl.stdout).toContain('not recalled');
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === sourceId).export).toBe('excluded');

    // Exclude also works on an installed skill and survives a later save!
    fs.appendFileSync(path.join(h.paths.skills, SKILL, 'SKILL.md'), '\nEdited installed skill.\n');
    expect(mineJson(h.env, 'save').status).toBe(0);
    const exclInst = mineJson(h.env, 'sync', 'exclude', SKILL);
    expect(exclInst.status, exclInst.out).toBe(0);
    expect(exclInst.json).toMatchObject({ skill: SKILL, export: 'excluded', recalls_sent: false });
    fs.appendFileSync(path.join(h.paths.skills, SKILL, 'SKILL.md'), '\nEdited again.\n');
    expect(mineJson(h.env, 'save').status).toBe(0);
    expect(status(h.paths, h.env, h.state).skills.find((s) => s.name === SKILL).export).toBe('excluded');
  });

  test('GSKILLS_MINE_TRACK_COLLISION refuses ambiguous names without modifying either registration', () => {
    const h = home('track-collision');
    writeSkill(path.join(h.env.HOME, '.claude', 'skills', 'shared-skill'), 'shared-skill', 'Claude version.\n');
    writeSkill(path.join(h.env.HOME, '.agents', 'skills', 'shared-skill'), 'shared-skill', 'Agents version.\n');

    const saved = mineJson(h.env, 'save');
    expect(saved.status, saved.out).toBe(0);
    expect(saved.json.tracked_saved).toHaveLength(2);
    const [idA, idB] = saved.json.tracked_saved.map((s) => s.source_id);
    expect(idA).not.toBe(idB);

    // Every ambiguous command fails with exit 2 and GSKILLS_MINE_TRACK_COLLISION, naming both source ids.
    for (const args of [
      ['sync', 'include', 'shared-skill', '--dry-run'],
      ['sync', 'exclude', 'shared-skill'],
      ['untrack', 'shared-skill'],
      ['diff', 'shared-skill'],
      ['restore', 'shared-skill', saved.json.tracked_saved[0].commit],
    ]) {
      const r = mineJson(h.env, ...args);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.error.code, args.join(' ')).toBe('GSKILLS_MINE_TRACK_COLLISION');
      expect(r.error.message, args.join(' ')).toContain(idA);
      expect(r.error.message, args.join(' ')).toContain(idB);
      expect(r.error.recovery, args.join(' ')).not.toContain('--resume');
      expect(r.error.recovery, args.join(' ')).not.toContain('--rollback');
    }

    // Verify NEITHER registration was modified!
    const st = status(h.paths, h.env, h.state);
    expect(st.tracked_sources.find((s) => s.source_id === idA)).toMatchObject({ state: 'saved', export: 'local-only' });
    expect(st.tracked_sources.find((s) => s.source_id === idB)).toMatchObject({ state: 'saved', export: 'local-only' });

    // Addressing by source id succeeds cleanly for idA while idB stays untouched!
    expect(mineJson(h.env, 'sync', 'exclude', idA).status).toBe(0);
    const stAfter = status(h.paths, h.env, h.state);
    expect(stAfter.tracked_sources.find((s) => s.source_id === idA).export).toBe('excluded');
    expect(stAfter.tracked_sources.find((s) => s.source_id === idB).export).toBe('local-only');
  });

  test('untrack keeps the original harness folder and history, and stops future auto-tracking', () => {
    const h = home('track-untrack');
    const dir = writeSkill(path.join(h.env.HOME, '.claude', 'skills', 'ephemeral-skill'), 'ephemeral-skill', 'v1.\n');
    const s1 = mineJson(h.env, 'save');
    expect(s1.status, s1.out).toBe(0);
    const sourceId = s1.json.tracked_saved[0].source_id;

    const u = mineJson(h.env, 'untrack', sourceId);
    expect(u.status, u.out).toBe(0);
    expect(u.json).toMatchObject({ source_id: sourceId, untracked: true, folder_kept: true, history_kept: true });
    expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toContain('v1.');
    expect(versions(h.paths, h.env, sourceId)).toHaveLength(1);

    // Editing the folder later must NOT auto-retrack it!
    fs.appendFileSync(path.join(dir, 'SKILL.md'), '\nv2 after untrack.\n');
    expect(sessionSave(h.paths, h.env, h.state)).toBeNull();
    const s2 = mineJson(h.env, 'save');
    expect(s2.status, s2.out).toBe(0);
    expect(s2.json.tracked_saved).toEqual([]);
    expect(versions(h.paths, h.env, sourceId)).toHaveLength(1);
  });

  test('add promotes a tracked folder cleanly (and rollback undoes it), while refusing name collisions with a different tracked source', () => {
    const h = home('track-add-promote');
    const trackedDir = writeSkill(path.join(h.env.HOME, '.claude', 'skills', 'promo-skill'), 'promo-skill', 'From harness.\n');
    const s1 = mineJson(h.env, 'save');
    expect(s1.status, s1.out).toBe(0);
    const sourceId = s1.json.tracked_saved[0].source_id;

    // Adding a DIFFERENT folder with the same name collides!
    const otherDir = writeSkill(path.join(h.root, 'external', 'promo-skill'), 'promo-skill', 'External copy.\n');
    const collide = mineJson(h.env, 'add', otherDir);
    expect(collide.status).toBe(2);
    expect(collide.error.code).toBe('GSKILLS_MINE_TRACK_COLLISION');
    expect(collide.error.message).toContain(sourceId);

    // Promoting the tracked folder itself (by path) succeeds and marks the tracked source promoted/untracked!
    const promoted = mineJson(h.env, 'add', trackedDir);
    expect(promoted.status, promoted.out).toBe(0);
    expect(promoted.json.promoted_source).toBe(sourceId);
    expect(fs.readFileSync(path.join(h.paths.skills, 'promo-skill', 'SKILL.md'), 'utf8')).toContain('From harness.');
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === sourceId)).toMatchObject({ state: 'untracked', promoted_to: 'promo-skill' });

    // Rolling back undoes both the installed copy and the promotion!
    const rb = run(bun(), [CLI, 'rollback'], h.env);
    expect(rb.status, rb.out).toBe(0);
    expect(fs.existsSync(path.join(h.paths.skills, 'promo-skill'))).toBe(false);
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === sourceId).state).toBe('saved');
  });

  test('link records an existing skill repo read-only, maps harness symlinks, loads only with --load, and sessionStart names project skill folders once', () => {
    const h = home('track-link-repo');
    const repoDir = path.join(h.root, 'my-pack');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    writeSkill(path.join(repoDir, 'skills', 'pack-one'), 'pack-one', 'Pack one.\n');
    writeSkill(path.join(repoDir, 'skills', 'pack-two'), 'pack-two', 'Pack two.\n');

    // Symlink in ~/.claude/skills pointing into my-pack
    const claudeDir = path.join(h.env.HOME, '.claude', 'skills');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.symlinkSync(path.join(repoDir, 'skills', 'pack-one'), path.join(claudeDir, 'pack-one'));

    // Before link, the symlink is skipped.
    const before = status(h.paths, h.env, h.state);
    expect(before.skipped_folders.map((f) => f.name)).toContain('pack-one');

    // Link without --load: read-only, zero writes to repoDir, no symlinks in ~/.gskills/skills, maps harness symlink!
    const linked = mineJson(h.env, 'link', repoDir);
    expect(linked.status, linked.out).toBe(0);
    expect(linked.json.source_id).toMatch(/^lnk-[0-9a-f]{12}$/);
    expect(linked.json.load).toBe(false);
    expect(linked.json.export).toBe('local-only');
    expect(linked.json.skills).toEqual(['pack-one', 'pack-two']);
    expect(fs.existsSync(path.join(h.paths.skills, 'pack-one'))).toBe(false);

    const afterLink = status(h.paths, h.env, h.state);
    expect(afterLink.skipped_folders).toEqual([]);
    const lnkRow = afterLink.tracked_sources.find((s) => s.source_id === linked.json.source_id);
    expect(lnkRow.mapped_harness_links).toEqual([path.join(claudeDir, 'pack-one')]);

    // Link with --load: wires symlinks into ~/.gskills/skills, save succeeds cleanly, untrack removes only those symlinks!
    const loaded = mineJson(h.env, 'link', repoDir, '--load');
    expect(loaded.status, loaded.out).toBe(0);
    expect(loaded.json.load).toBe(true);
    expect(fs.lstatSync(path.join(h.paths.skills, 'pack-one')).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(h.paths.skills, 'pack-two')).isSymbolicLink()).toBe(true);
    expect(mineJson(h.env, 'save').status).toBe(0);

    // Zero personal paths in ~/.gskills/mine git even after link!
    const allObjs = git(h.repo, 'rev-list', '--all', '--objects').split('\n').filter(Boolean);
    for (const line of allObjs) {
      const raw = git(h.repo, 'cat-file', '-p', line.split(' ')[0]);
      expect(raw).not.toContain(h.env.HOME);
      expect(raw).not.toContain(h.root);
    }

    const untracked = mineJson(h.env, 'untrack', linked.json.source_id);
    expect(untracked.status, untracked.out).toBe(0);
    expect(fs.existsSync(path.join(h.paths.skills, 'pack-one'))).toBe(false);
    expect(fs.existsSync(path.join(repoDir, 'skills', 'pack-one', 'SKILL.md'))).toBe(true);

    // Project skill folder under cwd is named once with gskills mine link <folder>, never auto-tracked!
    const projectDir = path.join(h.root, 'work-project');
    writeSkill(path.join(projectDir, '.claude', 'skills', 'proj-helper'), 'proj-helper', 'Project skill.\n');
    const p1 = sessionSave(h.paths, h.env, h.state, { cwd: projectDir });
    expect(p1).not.toBeNull();
    expect(p1.project_folders).toEqual([path.join(projectDir, '.claude', 'skills')]);
    expect(p1.line).toContain('gskills mine link');
    expect(p1.tracked_saved).toEqual([]);
    // Named once: second session start in same cwd stays quiet.
    expect(sessionSave(h.paths, h.env, h.state, { cwd: projectDir })).toBeNull();
  });

  test('restore of a tracked skill is archive-only by default, and --write-back writes back with journaled rollback and symlink safety', () => {
    const h = home('track-restore');
    const dir = writeSkill(path.join(h.env.HOME, '.claude', 'skills', 'rev-skill'), 'rev-skill', 'Version one.\n');
    const s1 = mineJson(h.env, 'save');
    expect(s1.status, s1.out).toBe(0);
    const sourceId = s1.json.tracked_saved[0].source_id;
    const v1 = s1.json.tracked_saved[0].commit;

    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: rev-skill\ndescription: Test skill rev-skill.\n---\n\nVersion two.\n');
    const s2 = mineJson(h.env, 'save');
    expect(s2.status, s2.out).toBe(0);

    // Diff between live and saved, and between v1 and newest.
    expect(diff(h.paths, h.env, h.state, sourceId, v1).patch).toContain('Version two.');

    // Default restore is archive-only: original live harness folder MUST stay at Version two!
    const arch = mineJson(h.env, 'restore', sourceId, v1);
    expect(arch.status, arch.out).toBe(0);
    expect(arch.json).toMatchObject({ source_id: sourceId, mode: 'archive', live_untouched: true });
    expect(fs.readFileSync(path.join(arch.json.restored_path, 'SKILL.md'), 'utf8')).toContain('Version one.');
    expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toContain('Version two.');

    // --write-back overwrites the live harness folder AND is undone by gskills rollback!
    const wb = mineJson(h.env, 'restore', sourceId, v1, '--write-back');
    expect(wb.status, wb.out).toBe(0);
    expect(wb.json).toMatchObject({ source_id: sourceId, mode: 'write-back', live_untouched: false });
    expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toContain('Version one.');

    const rb = run(bun(), [CLI, 'rollback'], h.env);
    expect(rb.status, rb.out).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toContain('Version two.');

    // If the live folder becomes a foreign git checkout or symlink, --write-back refuses safely!
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    const refused = mineJson(h.env, 'restore', sourceId, v1, '--write-back');
    expect(refused.status).toBe(1);
    expect(refused.error.code).toBe('GSKILLS_MINE_ADMISSION');
    expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toContain('Version two.');
  });

  test('OpenClaw refuses new Stage 1 mutating commands with exit 2 while keeping status and help readable, and new error codes carry dedicated recovery text', () => {
    const oc = home('track-openclaw', { harness: 'openclaw' });
    for (const args of [
      ['sync', 'include', 'trk-0123456789ab', '--dry-run'],
      ['sync', 'exclude', SKILL],
      ['untrack', SKILL],
      ['link', oc.root],
      ['restore', 'trk-0123456789ab', 'deadbeef', '--write-back'],
    ]) {
      const r = mineJson(oc.env, ...args);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.error.code, args.join(' ')).toBe('GSKILLS_MINE_OPENCLAW_UNSUPPORTED');
      expect(r.error.recovery, args.join(' ')).not.toContain('--resume');
      expect(r.error.recovery, args.join(' ')).not.toContain('--rollback');
    }
    const st = mineJson(oc.env, 'status');
    expect(st.status, st.out).toBe(0);
    expect(st.json.openclaw).toBe(true);
    const help = mine(oc.env, 'help');
    expect(help.status, help.out).toBe(0);
    expect(help.stdout).toContain('gskills mine sync include');

    // Every new PR 1.1 error code declares dedicated non-installer recovery text.
    for (const code of ['GSKILLS_MINE_TRACK_COLLISION', 'GSKILLS_MINE_WAITING', 'GSKILLS_MINE_OPENCLAW_UNSUPPORTED']) {
      expect(CODES[code]).toBeTruthy();
      expect(CODES[code].recovery).toBeTruthy();
      expect(CODES[code].recovery).not.toContain('--resume');
      expect(CODES[code].recovery).not.toContain('--rollback');
    }
  });

  test('installed-vs-tracked collision on sync exclude is disambiguated via source id or skills/<name>, hook passes cwd, and symlinked restored/private dirs are refused', () => {
    const h = home('track-edge-cases');
    // Installed skill SKILL and a tracked harness folder with the same name!
    fs.appendFileSync(path.join(h.paths.skills, SKILL, 'SKILL.md'), '\nEdited installed copy.\n');
    writeSkill(path.join(h.env.HOME, '.claude', 'skills', SKILL), SKILL, 'Tracked copy with same name.\n');
    const saved = mineJson(h.env, 'save');
    expect(saved.status, saved.out).toBe(0);
    const sourceId = saved.json.tracked_saved[0].source_id;
    const v1 = saved.json.tracked_saved[0].commit;

    const ambig = mineJson(h.env, 'sync', 'exclude', SKILL);
    expect(ambig.status).toBe(2);
    expect(ambig.error.code).toBe('GSKILLS_MINE_TRACK_COLLISION');
    expect(ambig.error.message).toContain(sourceId);
    expect(ambig.error.message).toContain('skills/' + SKILL);

    expect(mineJson(h.env, 'sync', 'exclude', sourceId).status).toBe(0);
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === sourceId).export).toBe('excluded');
    expect(status(h.paths, h.env, h.state).skills.find((s) => s.name === SKILL).export).toBeUndefined();

    expect(mineJson(h.env, 'sync', 'exclude', 'skills/' + SKILL).status).toBe(0);
    expect(status(h.paths, h.env, h.state).skills.find((s) => s.name === SKILL).export).toBe('excluded');

    // Symlinked ~/.gskills/restored is refused before archive restore writes through it.
    const decoy = path.join(h.root, 'decoy');
    fs.mkdirSync(decoy, { recursive: true });
    const restoredDir = restoredRoot(h.paths);
    fs.symlinkSync(decoy, restoredDir);
    const symRestore = mineJson(h.env, 'restore', sourceId, v1);
    expect(symRestore.status).toBe(1);
    expect(symRestore.error.code).toBe('GSKILLS_MINE_ADMISSION');
    expect(fs.readdirSync(decoy)).toEqual([]);
    fs.rmSync(restoredDir);

    // End-to-end hook invocation passes cwd to sessionSave and names project skill folder once.
    const proj = path.join(h.root, 'my-proj');
    writeSkill(path.join(proj, '.claude', 'skills', 'local-proj-skill'), 'local-proj-skill', 'Proj.\n');
    const hookRun = run(bun(), [HOOK, 'session-start', '--harness', 'codex'], h.env, { input: JSON.stringify({ source: 'startup', cwd: proj }) });
    expect(hookRun.status, hookRun.out).toBe(0);
    expect(hookRun.stdout).toContain('gskills mine link');
    expect(hookRun.stdout).toContain(path.join(proj, '.claude', 'skills'));
  });

  test('dangling linked symlinks on untrack/link and oversized harness folders in signature() are handled cleanly', () => {
    const h = home('track-dangling-and-sig');
    const repoA = path.join(h.root, 'repo-a');
    const repoB = path.join(h.root, 'repo-b');
    const repoC = path.join(h.root, 'repo-c');
    writeSkill(path.join(repoA, 'alpha-one'), 'alpha-one', 'Alpha.\n');
    writeSkill(path.join(repoB, 'beta-two'), 'beta-two', 'Beta.\n');
    writeSkill(path.join(repoC, 'gamma-three'), 'gamma-three', 'Gamma.\n');

    const linkA = mineJson(h.env, 'link', repoA, '--load');
    const linkB = mineJson(h.env, 'link', repoB, '--load');
    const linkC = mineJson(h.env, 'link', repoC, '--load');
    expect(linkA.status, linkA.out).toBe(0);
    expect(linkB.status, linkB.out).toBe(0);
    expect(linkC.status, linkC.out).toBe(0);

    // Delete repoB and repoC so their loaded symlinks become dangling.
    fs.rmSync(repoB, { recursive: true, force: true });
    fs.rmSync(repoC, { recursive: true, force: true });

    // Untracking repoA while repoB/repoC have dangling symlinks succeeds cleanly and leaves repoB/repoC links intact.
    const untrackA = mineJson(h.env, 'untrack', linkA.json.source_id);
    expect(untrackA.status, untrackA.out).toBe(0);
    expect(fs.lstatSync(path.join(h.paths.skills, 'alpha-one'), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.lstatSync(path.join(h.paths.skills, 'beta-two'), { throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(h.paths.skills, 'gamma-three'), { throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);

    // Re-linking a moved copy of repoB into the dangling beta-two symlink reports a clean collision (exit 2), never a TypeError.
    const repoBMoved = path.join(h.root, 'repo-b-moved');
    writeSkill(path.join(repoBMoved, 'beta-two'), 'beta-two', 'Beta moved.\n');
    const movedCollision = mineJson(h.env, 'link', repoBMoved, '--load');
    expect(movedCollision.status).toBe(2);
    expect(movedCollision.error.code).toBe('GSKILLS_MINE_TRACK_COLLISION');
    expect(movedCollision.error.message).toContain(linkB.json.source_id);

    // Untracking deleted repoB removes only repoB's dangling symlink and never touches repoC's dangling symlink.
    const untrackB = mineJson(h.env, 'untrack', linkB.json.source_id);
    expect(untrackB.status, untrackB.out).toBe(0);
    expect(fs.lstatSync(path.join(h.paths.skills, 'beta-two'), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.lstatSync(path.join(h.paths.skills, 'gamma-three'), { throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);

    // Now linking repoBMoved --load succeeds, and moving beta-two into skills/beta-two inside the same repo replaces the symlink cleanly.
    const relinkMoved = mineJson(h.env, 'link', repoBMoved, '--load');
    expect(relinkMoved.status, relinkMoved.out).toBe(0);
    fs.mkdirSync(path.join(repoBMoved, 'skills'), { recursive: true });
    fs.renameSync(path.join(repoBMoved, 'beta-two'), path.join(repoBMoved, 'skills', 'beta-two'));
    const relinkSubdir = mineJson(h.env, 'link', repoBMoved, '--load');
    expect(relinkSubdir.status, relinkSubdir.out).toBe(0);
    expect(fs.realpathSync(path.join(h.paths.skills, 'beta-two'))).toBe(fs.realpathSync(path.join(repoBMoved, 'skills', 'beta-two')));

    // An oversized harness skill folder (>512 files in a subdirectory) stays bounded in signature()
    // so unchanged repeat session starts still take the zero-git fast path.
    const hugeSkill = writeSkill(path.join(h.env.HOME, '.claude', 'skills', 'huge-skill'), 'huge-skill', 'Huge v1.\n');
    const bloatDir = path.join(hugeSkill, 'aaa-bloat');
    fs.mkdirSync(bloatDir, { recursive: true });
    for (let i = 0; i < 600; i++) fs.writeFileSync(path.join(bloatDir, 'f' + i + '.txt'), 'x');
    writeSkill(path.join(h.env.HOME, '.claude', 'skills', 'normal-skill'), 'normal-skill', 'Normal v1.\n');

    const gitLog = path.join(h.root, 'git-sig.log');
    const envWithLog = {
      ...h.env,
      PATH: shimBin(h.root, { git: 'echo "$@" >> ' + JSON.stringify(gitLog) + '\nexec ' + JSON.stringify(whichReal('git')) + ' "$@"' }) + ':' + h.env.PATH,
    };
    let t = 1_800_000_000_000;
    const opts = { budgetMs: 60_000, ceilingMs: 60_000, now: () => (t += 1) };
    const firstRun = sessionSave(h.paths, envWithLog, h.state, opts);
    expect(firstRun?.walk_partial ?? false).toBe(false);
    // Warm seen signature on the post-save tree, then verify zero git on the unchanged repeat.
    const warmRun = sessionSave(h.paths, envWithLog, h.state, opts);
    expect(warmRun?.walk_partial ?? false).toBe(false);
    fs.rmSync(gitLog, { force: true });
    expect(sessionSave(h.paths, envWithLog, h.state, opts)).toBeNull();
    expect(fs.existsSync(gitLog)).toBe(false);

    // Editing normal-skill still invalidates the bounded signature and saves immediately.
    fs.appendFileSync(path.join(h.env.HOME, '.claude', 'skills', 'normal-skill', 'SKILL.md'), 'Updated.\n');
    const afterEdit = sessionSave(h.paths, envWithLog, h.state, opts);
    expect(afterEdit).not.toBeNull();
    expect(afterEdit.tracked_saved.map((s) => s.skill)).toContain('normal-skill');
  });

  test('review hardening: linked privacy in git, consent-preserving rollback, restore collision, symlinked harness root, owned links, and safe uninstall', () => {
    const h = home('track-review-hardening');

    // 1. Linked repo basename and skill folder names never enter git records (Astra #2).
    const sensitiveName = 'alice.' + 'private' + '@' + 'example.org-pack';
    const privRepo = path.join(h.root, sensitiveName);
    writeSkill(path.join(privRepo, 'team-playbook'), 'team-playbook', 'Playbook.\n');
    const linked = mineJson(h.env, 'link', privRepo);
    expect(linked.status, linked.out).toBe(0);
    const gitRecords = git(h.repo, 'cat-file', 'blob', 'refs/gskills/records:records.json');
    expect(gitRecords).not.toContain(sensitiveName);
    expect(gitRecords).not.toContain('team-playbook');
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === linked.json.source_id).name).toBe(sensitiveName);

    // 2. link without --load followed by untrack NEVER removes pre-existing user symlinks (Astra #5).
    const userAlias = path.join(h.paths.skills, 'team-playbook');
    fs.symlinkSync(path.join(privRepo, 'team-playbook'), userAlias);
    expect(mineJson(h.env, 'untrack', linked.json.source_id).status).toBe(0);
    expect(fs.lstatSync(userAlias, { throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
    fs.rmSync(userAlias);

    // 3. Rollback of tracked --write-back preserves a subsequent sync exclude consent decision (Astra #3).
    const claudeDir = path.join(h.env.HOME, '.claude', 'skills');
    const rbDir = writeSkill(path.join(claudeDir, 'consent-skill'), 'consent-skill', 'Version 1.\n');
    const s1 = mineJson(h.env, 'save');
    const trkId = s1.json.tracked_saved.find((s) => s.skill === 'consent-skill').source_id;
    const v1 = s1.json.tracked_saved.find((s) => s.skill === 'consent-skill').commit;
    fs.appendFileSync(path.join(rbDir, 'SKILL.md'), 'Version 2.\n');
    expect(mineJson(h.env, 'save').status).toBe(0);
    const dry = mineJson(h.env, 'sync', 'include', trkId, '--dry-run');
    expect(mineJsonTty(h, 'sync', 'include', trkId, '--confirm', dry.json.review_id).status).toBe(0);
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === trkId).export).toBe('included');
    expect(mineJson(h.env, 'restore', trkId, v1, '--write-back').status).toBe(0);
    expect(mineJson(h.env, 'sync', 'exclude', trkId).status).toBe(0);
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === trkId).export).toBe('excluded');
    const rb = run(bun(), [CLI, 'rollback'], h.env);
    expect(rb.status, rb.out).toBe(0);
    expect(fs.readFileSync(path.join(rbDir, 'SKILL.md'), 'utf8')).toContain('Version 2.');
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === trkId).export).toBe('excluded');

    // 4. Bare restore <name> <version> refuses ambiguity when both installed and tracked copies exist (Astra #8).
    fs.appendFileSync(path.join(h.paths.skills, SKILL, 'SKILL.md'), '\nInstalled v1.\n');
    writeSkill(path.join(claudeDir, SKILL), SKILL, 'Tracked v1.\n');
    const bothSaved = mineJson(h.env, 'save');
    const instCommit = bothSaved.json.saved.find((s) => s.skill === SKILL).commit;
    const ambigRestore = mineJson(h.env, 'restore', SKILL, instCommit);
    expect(ambigRestore.status).toBe(2);
    expect(ambigRestore.error.code).toBe('GSKILLS_MINE_TRACK_COLLISION');
    expect(ambigRestore.error.message).toContain('skills/' + SKILL);
    // Explicit skills/<name> disambiguates cleanly.
    const explicitRestore = mineJson(h.env, 'restore', 'skills/' + SKILL, instCommit);
    expect(explicitRestore.status, explicitRestore.out).toBe(0);

    // 5. add rechecks tracked name collision AFTER mandatory save (Astra #12).
    writeSkill(path.join(claudeDir, 'race-name'), 'race-name', 'Harness copy created right before add.\n');
    const otherFolder = writeSkill(path.join(h.root, 'external', 'race-name'), 'race-name', 'External copy.\n');
    const raceAdd = mineJson(h.env, 'add', otherFolder);
    expect(raceAdd.status).toBe(2);
    expect(raceAdd.error.code).toBe('GSKILLS_MINE_TRACK_COLLISION');

    // 6. Symlinked harness root (~/.agents/skills -> dotfiles folder) still triggers sessionSave on edits (Red-team P2 #2 / Astra #9).
    const hSym = home('track-sym-root');
    const dotfilesSkills = path.join(hSym.root, 'dotfiles-skills');
    const symSkill = writeSkill(path.join(dotfilesSkills, 'stow-skill'), 'stow-skill', 'Stow v1.\n');
    fs.mkdirSync(path.join(hSym.env.HOME, '.agents'), { recursive: true });
    fs.symlinkSync(dotfilesSkills, path.join(hSym.env.HOME, '.agents', 'skills'));
    let ts = 1_900_000_000_000;
    const symOpts = { budgetMs: 60_000, ceilingMs: 60_000, now: () => (ts += 1) };
    expect(sessionSave(hSym.paths, hSym.env, hSym.state, symOpts).tracked_saved.map((s) => s.skill)).toContain('stow-skill');
    expect(sessionSave(hSym.paths, hSym.env, hSym.state, symOpts)).toBeNull();
    fs.appendFileSync(path.join(symSkill, 'SKILL.md'), 'Stow v2.\n');
    const afterSymEdit = sessionSave(hSym.paths, hSym.env, hSym.state, symOpts);
    expect(afterSymEdit).not.toBeNull();
    expect(afterSymEdit.tracked_saved.map((s) => s.skill)).toContain('stow-skill');

    // 7. link --load refuses symlinked ~/.gskills/skills (Astra #6).
    const hLinkSym = home('track-link-sym-skills');
    const extSkills = path.join(hLinkSym.root, 'ext-skills');
    fs.mkdirSync(extSkills, { recursive: true });
    fs.rmSync(hLinkSym.paths.skills, { recursive: true, force: true });
    fs.symlinkSync(extSkills, hLinkSym.paths.skills);
    const loadRepo = path.join(hLinkSym.root, 'load-repo');
    writeSkill(path.join(loadRepo, 'linked-x'), 'linked-x', 'Linked X.\n');
    const badLoad = mineJson(hLinkSym.env, 'link', loadRepo, '--load');
    expect(badLoad.status).toBe(2);
    expect(badLoad.error.code).toBe('GSKILLS_USAGE');
    expect(fs.readdirSync(extSkills)).toEqual([]);

    // 8. Uninstall never recursively deletes unrelated user files in ~/.gskills/private/ (Astra #1).
    const hUn = home('track-safe-uninstall');
    const userNote = path.join(privateRoot(hUn.paths), 'user-unrelated.txt');
    fs.mkdirSync(privateRoot(hUn.paths), { recursive: true, mode: 0o700 });
    fs.writeFileSync(userNote, 'do not delete\n');
    const un = run(bun(), [CLI, 'uninstall', '--yes'], hUn.env);
    expect(un.status, un.out).toBe(0);
    expect(fs.readFileSync(userNote, 'utf8')).toBe('do not delete\n');

    // 9. rehydrateLinkedClaudeLinks restores Claude Code marketplace links after a rebuild (Astra #7).
    const hReh = home('track-rehydrate-claude');
    const claudePluginSkills = pluginSkills(hReh.paths);
    fs.mkdirSync(claudePluginSkills, { recursive: true });
    hReh.state.harnesses['claude-code'] = { version: '2.0.0' };
    writeJson(hReh.paths.state, hReh.state);
    const rPack = path.join(hReh.root, 'rehydrate-pack');
    writeSkill(path.join(rPack, 'rehy-skill'), 'rehy-skill', 'Rehydrate.\n');
    expect(mineJson(hReh.env, 'link', rPack, '--load').status).toBe(0);
    const claudeCopy = path.join(claudePluginSkills, 'rehy-skill');
    expect(fs.lstatSync(claudeCopy, { throwIfNoEntry: false })?.isDirectory()).toBe(true);
    expect(fs.lstatSync(claudeCopy, { throwIfNoEntry: false })?.isSymbolicLink()).toBe(false);
    // Simulate marketplace rebuild wiping the directory.
    fs.rmSync(claudePluginSkills, { recursive: true, force: true });
    fs.mkdirSync(claudePluginSkills, { recursive: true });
    expect(fs.lstatSync(claudeCopy, { throwIfNoEntry: false })).toBeUndefined();
    rehydrateLinkedClaudeLinks(hReh.paths);
    expect(fs.lstatSync(claudeCopy, { throwIfNoEntry: false })?.isDirectory()).toBe(true);
    expect(fs.lstatSync(claudeCopy, { throwIfNoEntry: false })?.isSymbolicLink()).toBe(false);
  });

  test('Pass 3 hardening: EACCES resilience, hook redaction, linked symlink containment, cursor/signature, missing write-back, rollback consent, save collision, unedited exclude, review uninstall, linked include, and probe backoff', () => {
    const h = home('track-pass3-hardening');
    const claudeDir = path.join(h.env.HOME, '.claude', 'skills');

    // 1. EACCES on an unreadable harness subfolder never crashes status(), save(), or sessionSave().
    const readableDir = writeSkill(path.join(claudeDir, 'alpha-good'), 'alpha-good', 'Good skill.\n');
    const lockedDir = writeSkill(path.join(claudeDir, 'locked-dir'), 'locked-dir', 'Locked skill.\n');
    if (process.getuid?.() !== 0) {
      fs.chmodSync(lockedDir, 0o000);
      try {
        const stLocked = status(h.paths, h.env, h.state);
        const lockedEntry = stLocked.tracked_sources.find((s) => s.skill === 'locked-dir');
        expect(lockedEntry?.state).toBe('refused');
        expect(lockedEntry?.code).toBe('GSKILLS_MINE_ADMISSION');

        const svLocked = save(h.paths, h.env, h.state);
        expect(svLocked.tracked_saved.map((s) => s.skill)).toContain('alpha-good');
        expect(svLocked.refused.some((r) => r.skill === 'locked-dir' && r.code === 'GSKILLS_MINE_ADMISSION')).toBe(true);

        fs.appendFileSync(path.join(readableDir, 'SKILL.md'), 'Edited alongside locked.\n');
        const ssLocked = sessionSave(h.paths, h.env, h.state, { budgetMs: 60_000, ceilingMs: 60_000 });
        expect(ssLocked?.tracked_saved.map((s) => s.skill)).toContain('alpha-good');
      } finally {
        fs.chmodSync(lockedDir, 0o700);
      }
    }
    fs.rmSync(lockedDir, { recursive: true, force: true });

    // 2. Secret-looking folder names are redacted from sessionSave() hook additionalContext lines.
    const secretFolderName = ['sk', 'ant', 'synthetic9876543210abcdef'].join('-');
    const secretGitName = ['sk', 'ant', 'synthetic1234567890fedcba'].join('-');
    const secretSkillDir = writeSkill(path.join(claudeDir, secretFolderName), secretFolderName, 'Regular body.\n');
    const secretGitDir = writeSkill(path.join(claudeDir, secretGitName), secretGitName, 'Regular body.\n');
    fs.mkdirSync(path.join(secretGitDir, '.git'), { recursive: true });
    const ssRedacted = sessionSave(h.paths, h.env, h.state, { budgetMs: 60_000, ceilingMs: 60_000 });
    expect(ssRedacted).not.toBeNull();
    expect(ssRedacted.line).not.toContain(secretFolderName);
    expect(ssRedacted.line).not.toContain(secretGitName);
    expect(ssRedacted.line).toContain('[private folder]');
    fs.rmSync(secretSkillDir, { recursive: true, force: true });
    fs.rmSync(secretGitDir, { recursive: true, force: true });

    // 3. discoverLinkedSkills() refuses symlinks escaping the linked root (skills/ or child entry).
    const outsideDir = path.join(h.root, 'outside-secret-pack');
    writeSkill(path.join(outsideDir, 'escaped-skill'), 'escaped-skill', 'Escaped!\n');
    const linkedRepo = path.join(h.root, 'contained-pack');
    writeSkill(path.join(linkedRepo, 'skills', 'inside-skill'), 'inside-skill', 'Inside v1.\n');
    fs.symlinkSync(path.join(outsideDir, 'escaped-skill'), path.join(linkedRepo, 'skills', 'escaped-skill'));
    const linkedRes = mineJson(h.env, 'link', linkedRepo, '--load');
    expect(linkedRes.status, linkedRes.out).toBe(0);
    expect(linkedRes.json.skills).toEqual(['inside-skill']);
    expect(fs.lstatSync(path.join(h.paths.skills, 'escaped-skill'), { throwIfNoEntry: false })).toBeUndefined();
    const symSkillsRootRepo = path.join(h.root, 'sym-skills-root-pack');
    fs.mkdirSync(symSkillsRootRepo, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(symSkillsRootRepo, 'skills'));
    const badSymRepo = mineJson(h.env, 'link', symSkillsRootRepo);
    expect(badSymRepo.status).toBe(2);

    // 4. Linked source sync include --dry-run -> --confirm -> stale on edit (complete matrix cell).
    const lnkId = linkedRes.json.source_id;
    const lnkDry = mineJson(h.env, 'sync', 'include', lnkId, '--dry-run');
    expect(lnkDry.status, lnkDry.out).toBe(0);
    expect(lnkDry.json.review_id).toMatch(/^inc-[0-9a-f]{12}$/);
    expect(lnkDry.json.source_id).toBe(lnkId);
    const lnkConfirm = mineJsonTty(h, 'sync', 'include', lnkId, '--confirm', lnkDry.json.review_id);
    expect(lnkConfirm.status, lnkConfirm.out).toBe(0);
    expect(lnkConfirm.json.export).toBe('included');
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === lnkId).export).toBe('included');
    const lnkDry2 = mineJson(h.env, 'sync', 'include', lnkId, '--dry-run');
    expect(lnkDry2.status, lnkDry2.out).toBe(0);
    fs.appendFileSync(path.join(linkedRepo, 'skills', 'inside-skill', 'SKILL.md'), 'Changed before confirm.\n');
    const lnkStale = mineJsonTty(h, 'sync', 'include', lnkId, '--confirm', lnkDry2.json.review_id);
    expect(lnkStale.status).toBe(7);
    expect(lnkStale.error.code).toBe('GSKILLS_MINE_REVIEW_STALE');

    // 5. Explicit unbounded mine save checks pre-cursor folders even when walk.in_progress is set,
    //    and a resumed bounded sessionSave does not certify seen.signature for skipped prefix folders.
    const preCursorDir = writeSkill(path.join(claudeDir, 'aa-before-cursor'), 'aa-before-cursor', 'Pre-cursor v1.\n');
    writeSkill(path.join(claudeDir, 'zz-after-cursor'), 'zz-after-cursor', 'Post-cursor v1.\n');
    const tsFile = path.join(privateRoot(h.paths), 'track-state.json');
    const tsDoc = JSON.parse(fs.readFileSync(tsFile, 'utf8'));
    tsDoc.walk.in_progress = {
      started_at: new Date().toISOString(),
      resume_after: '0:claude-code:mm-midpoint',
      priority_remaining: [],
      save_log_batch_cursor: null,
      folders_checked: 1,
    };
    fs.writeFileSync(tsFile, JSON.stringify(tsDoc, null, 2) + '\n');
    const resumedSession = sessionSave(h.paths, h.env, h.state, { budgetMs: 60_000, ceilingMs: 60_000 });
    expect(resumedSession?.tracked_saved.map((s) => s.skill)).toContain('zz-after-cursor');
    const seenAfterResume = JSON.parse(fs.readFileSync(h.paths.mine + '.seen.json', 'utf8'));
    expect(seenAfterResume.signature).toBeNull();
    // Now set cursor again and prove explicit unbounded mine save STILL saves pre-cursor aa-before-cursor!
    const tsDoc2 = JSON.parse(fs.readFileSync(tsFile, 'utf8'));
    tsDoc2.walk.in_progress = {
      started_at: new Date().toISOString(),
      resume_after: '0:claude-code:mm-midpoint',
      priority_remaining: [],
      save_log_batch_cursor: null,
      folders_checked: 1,
    };
    fs.writeFileSync(tsFile, JSON.stringify(tsDoc2, null, 2) + '\n');
    const explicitSave = mineJson(h.env, 'save');
    expect(explicitSave.status, explicitSave.out).toBe(0);
    expect(explicitSave.json.tracked_saved.map((s) => s.skill)).toContain('aa-before-cursor');
    expect(fs.existsSync(preCursorDir)).toBe(true);

    // 6. restore --write-back recreates a deleted tracked folder AND works on an untracked source.
    const delDir = writeSkill(path.join(claudeDir, 'deleted-restore'), 'deleted-restore', 'Recover me v1.\n');
    const delSaved = mineJson(h.env, 'save');
    const delEntry = delSaved.json.tracked_saved.find((s) => s.skill === 'deleted-restore');
    fs.rmSync(delDir, { recursive: true, force: true });
    expect(fs.existsSync(delDir)).toBe(false);
    const wbDeleted = mineJson(h.env, 'restore', delEntry.source_id, delEntry.commit, '--write-back');
    expect(wbDeleted.status, wbDeleted.out).toBe(0);
    expect(fs.readFileSync(path.join(delDir, 'SKILL.md'), 'utf8')).toContain('Recover me v1.');
    // Also works when source is untracked and deleted.
    expect(mineJson(h.env, 'untrack', delEntry.source_id).status).toBe(0);
    fs.rmSync(delDir, { recursive: true, force: true });
    const wbUntracked = mineJson(h.env, 'restore', delEntry.source_id, delEntry.commit, '--write-back');
    expect(wbUntracked.status, wbUntracked.out).toBe(0);
    expect(fs.readFileSync(path.join(delDir, 'SKILL.md'), 'utf8')).toContain('Recover me v1.');

    // 7. Rollback of an installed-skill change preserves a subsequent sync exclude on that skill.
    const instSkillPath = path.join(h.paths.skills, SKILL, 'SKILL.md');
    fs.appendFileSync(instSkillPath, '\nInstalled edit v1.\n');
    const svInst1 = mineJson(h.env, 'save');
    const instV1 = svInst1.json.saved.find((s) => s.skill === SKILL).commit;
    fs.appendFileSync(instSkillPath, '\nInstalled edit v2.\n');
    expect(mineJson(h.env, 'save').status).toBe(0);
    expect(mineJson(h.env, 'restore', 'skills/' + SKILL, instV1).status).toBe(0);
    expect(mineJson(h.env, 'sync', 'exclude', 'skills/' + SKILL).status).toBe(0);
    expect(status(h.paths, h.env, h.state).skills.find((s) => s.name === SKILL).export).toBe('excluded');
    const rbInst = run(bun(), [CLI, 'rollback'], h.env);
    expect(rbInst.status, rbInst.out).toBe(0);
    expect(fs.readFileSync(instSkillPath, 'utf8')).toContain('Installed edit v2.');
    expect(status(h.paths, h.env, h.state).skills.find((s) => s.name === SKILL).export).toBe('excluded');

    // 8. Bare mine save <name> throws GSKILLS_MINE_TRACK_COLLISION when both installed and tracked copies exist,
    //    while skills/<name> and <source-id> disambiguate cleanly.
    const colTrackedDir = writeSkill(path.join(claudeDir, SKILL), SKILL, 'Tracked colliding copy.\n');
    fs.appendFileSync(instSkillPath, '\nInstalled edit v3.\n');
    const ambigSave = mineJson(h.env, 'save', SKILL);
    expect(ambigSave.status).toBe(2);
    expect(ambigSave.error.code).toBe('GSKILLS_MINE_TRACK_COLLISION');
    expect(ambigSave.error.message).toContain('skills/' + SKILL);
    const explicitInstSave = mineJson(h.env, 'save', 'skills/' + SKILL);
    expect(explicitInstSave.status, explicitInstSave.out).toBe(0);
    expect(explicitInstSave.json.saved.map((s) => s.skill)).toContain(SKILL);
    fs.rmSync(colTrackedDir, { recursive: true, force: true });

    // 9. sync exclude on an unedited shipped skill does NOT make it appear as user-edited until edited.
    const hExcl = home('track-unedited-excl');
    const exclUnedited = mineJson(hExcl.env, 'sync', 'exclude', SKILL);
    expect(exclUnedited.status, exclUnedited.out).toBe(0);
    expect(status(hExcl.paths, hExcl.env, hExcl.state).skills.find((s) => s.name === SKILL)).toBeUndefined();
    const svAfterExcl = mineJson(hExcl.env, 'save');
    expect(svAfterExcl.status, svAfterExcl.out).toBe(0);
    expect(svAfterExcl.json.saved.map((s) => s.skill)).not.toContain(SKILL);
    // Once edited later, it saves with export: excluded preserved.
    fs.appendFileSync(path.join(hExcl.paths.skills, SKILL, 'SKILL.md'), '\nNow user edited.\n');
    const svEdited = mineJson(hExcl.env, 'save', 'skills/' + SKILL);
    expect(svEdited.status, svEdited.out).toBe(0);
    expect(status(hExcl.paths, hExcl.env, hExcl.state).skills.find((s) => s.name === SKILL)?.export).toBe('excluded');

    // 10. Uninstall preserves unrelated user files inside ~/.gskills/reviews/ and ~/.gskills/private/reviews/.
    const hUnRev = home('track-safe-reviews-uninstall');
    const pubRevDir = path.join(hUnRev.paths.gskills, 'reviews');
    const privRevDir = path.join(privateRoot(hUnRev.paths), 'reviews');
    fs.mkdirSync(pubRevDir, { recursive: true });
    fs.mkdirSync(privRevDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(pubRevDir, 'rev-111122223333.json'), '{}');
    fs.writeFileSync(path.join(pubRevDir, 'my-notes.txt'), 'keep public review note\n');
    fs.writeFileSync(path.join(privRevDir, 'inc-444455556666.json'), '{}');
    fs.writeFileSync(path.join(privRevDir, 'my-private-notes.txt'), 'keep private review note\n');
    const unRev = run(bun(), [CLI, 'uninstall', '--yes'], hUnRev.env);
    expect(unRev.status, unRev.out).toBe(0);
    expect(fs.existsSync(path.join(pubRevDir, 'rev-111122223333.json'))).toBe(false);
    expect(fs.readFileSync(path.join(pubRevDir, 'my-notes.txt'), 'utf8')).toBe('keep public review note\n');
    expect(fs.existsSync(path.join(privRevDir, 'inc-444455556666.json'))).toBe(false);
    expect(fs.readFileSync(path.join(privRevDir, 'my-private-notes.txt'), 'utf8')).toBe('keep private review note\n');

    // 11. GBrain save-log 250ms timeout backs off instead of respawning on every session start.
    const hSlowGb = home('track-slow-gbrain-backoff');
    const gbCountFile = path.join(hSlowGb.root, 'gbrain-calls.log');
    const slowBin = shimBin(hSlowGb.root, {
      gbrain: 'echo call >> ' + JSON.stringify(gbCountFile) + '\nsleep 1\nexit 0',
    });
    const slowEnv = { ...hSlowGb.env, PATH: slowBin + ':' + hSlowGb.env.PATH };
    // Prime completed walk and seen signature first without slow gbrain, then swap in slow gbrain.
    expect(mineJson(hSlowGb.env, 'save').status).toBe(0);
    let tNow = 1_950_000_000_000;
    const fastClock = () => tNow;
    sessionSave(hSlowGb.paths, hSlowGb.env, hSlowGb.state, { budgetMs: 60_000, ceilingMs: 60_000, now: fastClock });
    // First session start with slow gbrain hits the 250ms cap once and records timeout_until.
    expect(sessionSave(hSlowGb.paths, slowEnv, hSlowGb.state, { budgetMs: 300, ceilingMs: 500, now: fastClock })).toBeNull();
    const callsAfterFirst = fs.readFileSync(gbCountFile, 'utf8').trim().split('\n').filter(Boolean).length;
    expect(callsAfterFirst).toBe(1);
    // Immediate repeat session start skips spawning gbrain during backoff window.
    tNow += 5_000;
    expect(sessionSave(hSlowGb.paths, slowEnv, hSlowGb.state, { budgetMs: 300, ceilingMs: 500, now: fastClock })).toBeNull();
    const callsAfterSecond = fs.readFileSync(gbCountFile, 'utf8').trim().split('\n').filter(Boolean).length;
    expect(callsAfterSecond).toBe(1);
  });

  test('Pass 4 hardening: diff rejects linked IDs, same-name refused harness folder never blocks undo, sync exclude blocks secret names, link --load respects unowned symlinks, root-SKILL git repo sync include works, bare sync include collides, and expiry fails closed', () => {
    const h = home('track-pass4-hardening');
    const claudeDir = path.join(h.env.HOME, '.claude', 'skills');

    // 1. mine diff rejects lnk- IDs and never reads or prints a root .env file in a linked repo.
    const envRepo = path.join(h.root, 'env-linked-repo');
    writeSkill(path.join(envRepo, 'skills', 'clean-linked'), 'clean-linked', 'Clean.\n');
    const fakeSecretLine = 'API_TOKEN=' + ['tok', '99887766554433221100aabbccdd'].join('_') + '\n';
    fs.writeFileSync(path.join(envRepo, '.env'), fakeSecretLine);
    const linkedEnv = mineJson(h.env, 'link', envRepo);
    expect(linkedEnv.status, linkedEnv.out).toBe(0);
    const diffLinked = mineJson(h.env, 'diff', linkedEnv.json.source_id);
    expect(diffLinked.status).toBe(2);
    expect(diffLinked.error.code).toBe('GSKILLS_USAGE');
    expect(diffLinked.out).not.toContain('99887766554433221100aabbccdd');

    // 2. A refused same-name harness folder never blocks undo of an installed skill.
    const instMd = path.join(h.paths.skills, SKILL, 'SKILL.md');
    fs.appendFileSync(instMd, '\nInstalled edit A.\n');
    expect(mineJson(h.env, 'save').status).toBe(0);
    fs.appendFileSync(instMd, '\nInstalled edit B.\n');
    expect(mineJson(h.env, 'save').status).toBe(0);
    const badHarnessSame = writeSkill(path.join(claudeDir, SKILL), SKILL, 'Harness colliding.\n');
    fs.symlinkSync('/dev/null', path.join(badHarnessSame, 'alias.md'));
    const undoRes = mineJson(h.env, 'undo', SKILL);
    expect(undoRes.status, undoRes.out).toBe(0);
    expect(fs.readFileSync(instMd, 'utf8')).toContain('Installed edit A.');
    expect(fs.readFileSync(instMd, 'utf8')).not.toContain('Installed edit B.');
    fs.rmSync(badHarnessSame, { recursive: true, force: true });

    // 3. sync exclude refuses secret-shaped installed skill names without writing them to Git records.
    const secretSkillName = ['sk', 'ant', 'excluded1234567890abcdef12'].join('-');
    writeSkill(path.join(h.paths.skills, secretSkillName), secretSkillName, 'Body.\n');
    const exclSecret = mineJson(h.env, 'sync', 'exclude', 'skills/' + secretSkillName);
    expect(exclSecret.status).toBe(1);
    expect(exclSecret.error.code).toBe('GSKILLS_MINE_FLAGGED');
    const gitRecs = git(h.repo, 'cat-file', 'blob', 'refs/gskills/records:records.json');
    expect(gitRecs).not.toContain(secretSkillName);
    fs.rmSync(path.join(h.paths.skills, secretSkillName), { recursive: true, force: true });

    // 4. link --load refuses replacing a pre-existing unowned user symlink pointing elsewhere inside the same repo.
    const aliasRepo = path.join(h.root, 'alias-repo');
    const skillA = writeSkill(path.join(aliasRepo, 'skills', 'skill-a'), 'skill-a', 'Skill A.\n');
    const skillB = writeSkill(path.join(aliasRepo, 'skills', 'skill-b'), 'skill-b', 'Skill B.\n');
    const userAliasDest = path.join(h.paths.skills, 'skill-a');
    fs.symlinkSync(skillB, userAliasDest);
    const linkAlias = mineJson(h.env, 'link', aliasRepo, '--load');
    expect(linkAlias.status).toBe(2);
    expect(linkAlias.error.code).toBe('GSKILLS_MINE_TRACK_COLLISION');
    expect(fs.realpathSync(userAliasDest)).toBe(fs.realpathSync(skillB));
    expect(fs.existsSync(skillA)).toBe(true);
    fs.rmSync(userAliasDest);

    // 5. sync include --dry-run succeeds on a root-SKILL.md linked git repository (ignores top-level .git only).
    const rootGitRepo = path.join(h.root, 'root-single-skill');
    writeSkill(rootGitRepo, 'root-single-skill', 'Single skill git repo.\n');
    fs.mkdirSync(path.join(rootGitRepo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(rootGitRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const linkRoot = mineJson(h.env, 'link', rootGitRepo);
    expect(linkRoot.status, linkRoot.out).toBe(0);
    const rootDry = mineJson(h.env, 'sync', 'include', linkRoot.json.source_id, '--dry-run');
    expect(rootDry.status, rootDry.out).toBe(0);
    expect(rootDry.json.files.some((f) => f.path === 'root-single-skill/SKILL.md')).toBe(true);
    expect(rootDry.json.files.some((f) => f.path.includes('.git'))).toBe(false);

    // 6. sync include <bare-name> collides when both installed and tracked copies share the name,
    //    and confirm fails closed (exit 7 REVIEW_STALE) when expires_at is missing or unparseable.
    const sameTracked = writeSkill(path.join(claudeDir, SKILL), SKILL, 'Tracked same name.\n');
    const svSame = mineJson(h.env, 'save');
    const sameId = svSame.json.tracked_saved.find((s) => s.skill === SKILL).source_id;
    const bareIncCol = mineJson(h.env, 'sync', 'include', SKILL, '--dry-run');
    expect(bareIncCol.status).toBe(2);
    expect(bareIncCol.error.code).toBe('GSKILLS_MINE_TRACK_COLLISION');
    expect(bareIncCol.error.message).toContain('skills/' + SKILL);
    expect(bareIncCol.error.message).toContain(sameId);

    const goodDry = mineJson(h.env, 'sync', 'include', sameId, '--dry-run');
    expect(goodDry.status, goodDry.out).toBe(0);
    const revFile = path.join(privateRoot(h.paths), 'reviews', goodDry.json.review_id + '.json');
    const revObj = JSON.parse(fs.readFileSync(revFile, 'utf8'));
    delete revObj.expires_at;
    fs.writeFileSync(revFile, JSON.stringify(revObj, null, 2) + '\n');
    const badExp = mineJsonTty(h, 'sync', 'include', sameId, '--confirm', goodDry.json.review_id);
    expect(badExp.status).toBe(7);
    expect(badExp.error.code).toBe('GSKILLS_MINE_REVIEW_STALE');
    fs.rmSync(sameTracked, { recursive: true, force: true });
  });

  test('Pre-PR-1.2 hardening #1: external CODEX_HOME symlink conversion and physical root validation block save, status, and restore --write-back', () => {
    const h = home('track-ext-codex-symlink');
    const extParent = path.join(h.root, 'ext-zone');
    const extCodex = path.join(extParent, 'codex-home');
    const extEnv = { ...h.env, CODEX_HOME: extCodex };
    const extPaths = gskillsPaths(extEnv);
    const skillDir = writeSkill(path.join(extCodex, 'skills', 'codex-tool'), 'codex-tool', 'Version 1.\n');

    const s1 = mineJson(extEnv, 'save');
    expect(s1.status, s1.out).toBe(0);
    const srcId = s1.json.tracked_saved.find((s) => s.skill === 'codex-tool').source_id;
    const v1 = s1.json.tracked_saved.find((s) => s.skill === 'codex-tool').commit;

    // Legitimate external CODEX_HOME write-back succeeds when nothing became a symlink.
    fs.appendFileSync(path.join(skillDir, 'SKILL.md'), 'Version 2.\n');
    expect(mineJson(extEnv, 'save').status).toBe(0);
    const okWb = mineJson(extEnv, 'restore', srcId, v1, '--write-back');
    expect(okWb.status, okWb.out).toBe(0);
    expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).not.toContain('Version 2.');

    // Case A: CODEX_HOME itself converted to a symlink pointing to another directory with same-named skill.
    const decoyCodex = path.join(h.root, 'decoy-codex');
    const decoySkill = writeSkill(path.join(decoyCodex, 'skills', 'codex-tool'), 'codex-tool', 'DO NOT OVERWRITE DECOY.\n');
    const movedCodex = path.join(extParent, 'codex-home-real');
    fs.renameSync(extCodex, movedCodex);
    fs.symlinkSync(decoyCodex, extCodex);

    const badWb = mineJson(extEnv, 'restore', srcId, v1, '--write-back');
    expect(badWb.status).toBe(1);
    expect(badWb.error.code).toBe('GSKILLS_MINE_ADMISSION');
    expect(fs.readFileSync(path.join(decoySkill, 'SKILL.md'), 'utf8')).toContain('DO NOT OVERWRITE DECOY.');
    expect(fs.existsSync(path.join(extPaths.held, 'tracked-' + srcId))).toBe(false);

    // save() and status() also refuse the redirected physical harness root!
    const badSv = save(extPaths, extEnv, h.state);
    expect(badSv.refused.some((r) => r.source_id === srcId && r.code === 'GSKILLS_MINE_ADMISSION')).toBe(true);
    expect(status(extPaths, extEnv, h.state).tracked_sources.find((s) => s.source_id === srcId)).toMatchObject({ state: 'refused', code: 'GSKILLS_MINE_ADMISSION' });

    // Restore CODEX_HOME, then test Case B: ancestor ABOVE CODEX_HOME converted to a symlink.
    fs.rmSync(extCodex);
    fs.renameSync(movedCodex, extCodex);
    const decoyParent = path.join(h.root, 'decoy-zone');
    const decoyParentSkill = writeSkill(path.join(decoyParent, 'codex-home', 'skills', 'codex-tool'), 'codex-tool', 'ANCESTOR DECOY.\n');
    const movedParent = path.join(h.root, 'ext-zone-real');
    fs.renameSync(extParent, movedParent);
    fs.symlinkSync(decoyParent, extParent);

    const badAncestorWb = mineJson(extEnv, 'restore', srcId, v1, '--write-back');
    expect(badAncestorWb.status).toBe(1);
    expect(badAncestorWb.error.code).toBe('GSKILLS_MINE_ADMISSION');
    expect(fs.readFileSync(path.join(decoyParentSkill, 'SKILL.md'), 'utf8')).toContain('ANCESTOR DECOY.');
  });

  test('Pre-PR-1.2 hardening #2 & #10A/#10B: write-back holds history lock across refreshCopy, fixes non-held error text, and cleans absent-target journal entry so rollback never deletes an intervening symlink', () => {
    // Part 1 (#2 & #10B): absent target appears as a symlink between journal.touch and refreshCopy.
    const h = home('track-wb-intervening-sym');
    const claudeDir = path.join(h.env.HOME, '.claude', 'skills');
    const skillDir = writeSkill(path.join(claudeDir, 'race-wb'), 'race-wb', 'Original v1.\n');
    const s1 = mineJson(h.env, 'save');
    expect(s1.status, s1.out).toBe(0);
    const srcId = s1.json.tracked_saved[0].source_id;
    const v1 = s1.json.tracked_saved[0].commit;

    // Delete the live folder so journal.touch records existed: false (EXPECT_ABSENT).
    fs.rmSync(skillDir, { recursive: true, force: true });
    const outsideTarget = path.join(h.root, 'someone-else-folder');
    fs.mkdirSync(outsideTarget, { recursive: true });
    fs.writeFileSync(path.join(outsideTarget, 'keep.txt'), 'must survive rollback\n');

    // Use a git shim that plants a symlink at skillDir right after update-ref (after journal.touch, before refreshCopy).
    const flag = path.join(h.root, 'plant-sym-once');
    fs.writeFileSync(flag, '1');
    const realGit = whichReal('git');
    const shimDir = shimBin(h.root, {
      git: [
        'rc=0',
        JSON.stringify(realGit) + ' "$@" || rc=$?',
        'for a in "$@"; do',
        '  if [ "$a" = "update-ref" ] && [ -e ' + JSON.stringify(flag) + ' ]; then',
        '    rm -f ' + JSON.stringify(flag),
        '    ln -s ' + JSON.stringify(outsideTarget) + ' ' + JSON.stringify(skillDir),
        '  fi',
        'done',
        'exit $rc',
      ].join('\n'),
    }, 'shim-wb-sym');
    const raceEnv = { ...h.env, PATH: shimDir + ':' + h.env.PATH };

    const wbFail = mineJson(raceEnv, 'restore', srcId, v1, '--write-back');
    expect(wbFail.status).toBe(1);
    expect(wbFail.error.code).toBe('GSKILLS_MINE_COMMIT_FAILED');
    // #10B: Nothing was held in held/, so the message must not claim it was kept in held/.
    expect(wbFail.error.message).not.toContain('kept in held');
    expect(wbFail.error.message).toContain('Nothing was written to the folder');
    expect(fs.lstatSync(skillDir).isSymbolicLink()).toBe(true);

    // #2: Non-forced gskills rollback undoes the restore commit without deleting the intervening symlink or its target!
    const rb = run(bun(), [CLI, 'rollback'], h.env);
    expect(rb.status, rb.out).toBe(0);
    expect(fs.lstatSync(skillDir).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(outsideTarget, 'keep.txt'), 'utf8')).toBe('must survive rollback\n');

    // Part 2 (#10A): verify history lock (mine.lock) remains held while refreshCopy writes the target folder.
    const hLock = home('track-wb-lock');
    const dir2 = writeSkill(path.join(hLock.env.HOME, '.claude', 'skills', 'lock-wb'), 'lock-wb', 'Lock v1.\n');
    const ls1 = mineJson(hLock.env, 'save');
    const id2 = ls1.json.tracked_saved[0].source_id;
    const lv1 = ls1.json.tracked_saved[0].commit;
    fs.appendFileSync(path.join(dir2, 'SKILL.md'), 'Lock v2.\n');
    expect(mineJson(hLock.env, 'save').status).toBe(0);

    let sawLockDuringRename = false;
    let concurrentSaveBusy = false;
    const origRenameSync = fs.renameSync;
    fs.renameSync = function (from, to) {
      if (String(to) === dir2) {
        sawLockDuringRename = fs.existsSync(hLock.repo + '.lock');
        try {
          save(hLock.paths, hLock.env, hLock.state);
        } catch (e) {
          concurrentSaveBusy = e?.code === 'GSKILLS_MINE_BUSY';
        }
      }
      return origRenameSync.call(this, from, to);
    };
    try {
      const wbOk = mineJsonTty(hLock, 'restore', id2, lv1, '--write-back');
      expect(wbOk.status, wbOk.out).toBe(0);
    } finally {
      fs.renameSync = origRenameSync;
    }
    expect(sawLockDuringRename).toBe(true);
    expect(concurrentSaveBusy).toBe(true);
    expect(fs.existsSync(hLock.repo + '.lock')).toBe(false);
  });

  test('Pre-PR-1.2 hardening #3: installed skill export exclusion survives drop and uninstall/reinstall', () => {
    const h = home('track-exclude-survives');
    const installedMd = path.join(h.paths.skills, SKILL, 'SKILL.md');
    fs.appendFileSync(installedMd, '\nLocal edit 1.\n');
    expect(mineJson(h.env, 'save').status).toBe(0);
    const excl = mineJson(h.env, 'sync', 'exclude', SKILL);
    expect(excl.status, excl.out).toBe(0);
    expect(status(h.paths, h.env, h.state).skills.find((s) => s.name === SKILL).export).toBe('excluded');

    // 1. Survives drop --yes -> re-edit -> status & save.
    const dropped = mineJson(h.env, 'drop', SKILL, '--yes');
    expect(dropped.status, dropped.out).toBe(0);
    fs.appendFileSync(installedMd, '\nLocal edit after drop.\n');
    expect(status(h.paths, h.env, h.state).skills.find((s) => s.name === SKILL).export).toBe('excluded');
    expect(mineJson(h.env, 'save').status).toBe(0);
    expect(status(h.paths, h.env, h.state).skills.find((s) => s.name === SKILL)).toMatchObject({ state: 'saved', export: 'excluded' });

    // 2. Survives uninstall (detach) -> reinstall copy -> re-edit -> status & save.
    detach(h.paths, h.env);
    fs.cpSync(path.join(FIXTURES, 'skills-v1', SKILL), path.join(h.paths.skills, SKILL), { recursive: true });
    fs.appendFileSync(installedMd, '\nLocal edit after reinstall.\n');
    expect(status(h.paths, h.env, h.state).skills.find((s) => s.name === SKILL).export).toBe('excluded');
    expect(mineJson(h.env, 'save').status).toBe(0);
    expect(status(h.paths, h.env, h.state).skills.find((s) => s.name === SKILL)).toMatchObject({ state: 'saved', export: 'excluded' });
  });

  test('Pre-PR-1.2 hardening #4 & #7: sync include dry-run locks and binds consent revision, --confirm requires person check, and content drift resets/blocks unsent export', () => {
    const h = home('track-consent-hardening');
    const claudeDir = path.join(h.env.HOME, '.claude', 'skills');
    const skillDir = writeSkill(path.join(claudeDir, 'consent-guard'), 'consent-guard', 'v1 content.\n');
    const s1 = mineJson(h.env, 'save');
    expect(s1.status, s1.out).toBe(0);
    const srcId = s1.json.tracked_saved[0].source_id;
    const v1 = s1.json.tracked_saved[0].commit;

    // #4A: sync include --dry-run takes the mine lock (fails with GSKILLS_MINE_BUSY when lock is held).
    fs.writeFileSync(h.repo + '.lock', process.pid + ' held\n');
    try {
      const busyDry = mineJson(h.env, 'sync', 'include', srcId, '--dry-run');
      expect(busyDry.status).toBe(1);
      expect(busyDry.error.code).toBe('GSKILLS_MINE_BUSY');
    } finally {
      fs.rmSync(h.repo + '.lock', { force: true });
    }

    // #4B: A review created before sync exclude cannot confirm even if its review file reappears on disk (consent_rev mismatch).
    const preExclDry = mineJson(h.env, 'sync', 'include', srcId, '--dry-run');
    expect(preExclDry.status, preExclDry.out).toBe(0);
    const revFile = path.join(privateRoot(h.paths), 'reviews', preExclDry.json.review_id + '.json');
    const savedRevJson = fs.readFileSync(revFile, 'utf8');
    expect(mineJson(h.env, 'sync', 'exclude', srcId).status).toBe(0);
    expect(fs.existsSync(revFile)).toBe(false);
    // Simulate a racing writer landing the pre-exclusion review file after exclude ran.
    fs.writeFileSync(revFile, savedRevJson, { mode: 0o600 });
    const replayConfirm = mineJsonTty(h, 'sync', 'include', srcId, '--confirm', preExclDry.json.review_id);
    expect(replayConfirm.status).toBe(7);
    expect(replayConfirm.error.code).toBe('GSKILLS_MINE_REVIEW_STALE');
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === srcId).export).toBe('excluded');

    // #7A: Fresh dry-run + --confirm requires a real person in a terminal (refuses non-TTY and agent harnesses).
    const dryOk = mineJson(h.env, 'sync', 'include', srcId, '--dry-run');
    expect(dryOk.status, dryOk.out).toBe(0);
    expect(dryOk.json.needs).toBe('a person, in a terminal');

    const nonTty = mineJson(h.env, 'sync', 'include', srcId, '--confirm', dryOk.json.review_id);
    expect(nonTty.status).toBe(6);
    expect(nonTty.error.code).toBe('GSKILLS_MINE_NEEDS_PERSON');

    const agentClaude = mineJsonTty(h, 'sync', 'include', srcId, '--confirm', dryOk.json.review_id, { env: { ...h.env, CLAUDECODE: '1' } });
    expect(agentClaude.status).toBe(6);
    expect(agentClaude.error.code).toBe('GSKILLS_MINE_NEEDS_PERSON');
    expect(agentClaude.error.message).toContain('Claude Code');

    const agentCodex = mineJsonTty(h, 'sync', 'include', srcId, '--confirm', dryOk.json.review_id, { env: { ...h.env, CODEX_SANDBOX: 'seatbelt' } });
    expect(agentCodex.status).toBe(6);
    expect(agentCodex.error.code).toBe('GSKILLS_MINE_NEEDS_PERSON');
    expect(agentCodex.error.message).toContain('Codex');

    // Confirmed by a real person in a terminal succeeds.
    const confirmed = mineJsonTty(h, 'sync', 'include', srcId, '--confirm', dryOk.json.review_id);
    expect(confirmed.status, confirmed.out).toBe(0);
    expect(confirmed.json.export).toBe('included');
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === srcId).export).toBe('included');

    // #7B: Unsaved disk edit makes status/verifyExportConsent treat unsent include as stale (local-only).
    fs.appendFileSync(path.join(skillDir, 'SKILL.md'), 'v2 unreviewed edit.\n');
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === srcId)).toMatchObject({ export: 'local-only', export_stale: true });

    // Saving v2 resets stored export back to local-only and clears export_digest in refs/gskills/records!
    expect(mineJson(h.env, 'save').status).toBe(0);
    const recsAfterEdit = JSON.parse(git(h.repo, 'show', 'refs/gskills/records:records.json'));
    expect(recsAfterEdit.sources[srcId].export).toBe('local-only');
    expect(recsAfterEdit.sources[srcId].export_digest).toBeUndefined();
    expect(recsAfterEdit.sources[srcId].export_repo_id).toBeUndefined();
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === srcId).export).toBe('local-only');

    // #7C: Rollback of restore --write-back does not carry an unsent include from v1 onto rolled-back v2.
    expect(mineJson(h.env, 'restore', srcId, v1, '--write-back').status).toBe(0);
    const dryV1 = mineJson(h.env, 'sync', 'include', srcId, '--dry-run');
    expect(mineJsonTty(h, 'sync', 'include', srcId, '--confirm', dryV1.json.review_id).status).toBe(0);
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === srcId).export).toBe('included');
    const rb = run(bun(), [CLI, 'rollback'], h.env);
    expect(rb.status, rb.out).toBe(0);
    const recsAfterRb = JSON.parse(git(h.repo, 'show', 'refs/gskills/records:records.json'));
    expect(recsAfterRb.sources[srcId].export).toBe('local-only');
    expect(recsAfterRb.sources[srcId].export_digest).toBeUndefined();

    // #7D: Linked source drift after unsent confirm invalidates export consent in status() and verifyExportConsent().
    const lnkRepo = path.join(h.root, 'linked-drift-repo');
    writeSkill(path.join(lnkRepo, 'lnk-alpha'), 'lnk-alpha', 'Linked v1.\n');
    const linked = mineJson(h.env, 'link', lnkRepo);
    const lnkId = linked.json.source_id;
    const lnkDry = mineJson(h.env, 'sync', 'include', lnkId, '--dry-run');
    expect(mineJsonTty(h, 'sync', 'include', lnkId, '--confirm', lnkDry.json.review_id).status).toBe(0);
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === lnkId).export).toBe('included');
    fs.appendFileSync(path.join(lnkRepo, 'lnk-alpha', 'SKILL.md'), 'Linked v2 unreviewed.\n');
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === lnkId)).toMatchObject({ export: 'local-only', export_stale: true });
    const recsNow = JSON.parse(git(h.repo, 'show', 'refs/gskills/records:records.json'));
    expect(verifyExportConsent(h.paths, null, null, recsNow.sources[lnkId], readPrivateSources(h.paths)).ok).toBe(false);
  });

  test('Pre-PR-1.2 hardening #5: rehydrateLinkedClaudeLinks recreates only registered skills and re-checks tracked-name collisions', () => {
    const h = home('track-rehydrate-hardening', { harness: 'claude-code' });
    const claudePluginSkills = pluginSkills(h.paths);
    const packDir = path.join(h.root, 'rehy-pack');
    writeSkill(path.join(packDir, 'keep-linked'), 'keep-linked', 'Registered A.\n');
    writeSkill(path.join(packDir, 'later-collides'), 'later-collides', 'Registered B.\n');

    const linked = mineJson(h.env, 'link', packDir, '--load');
    expect(linked.status, linked.out).toBe(0);
    expect(linked.json.skills).toEqual(['keep-linked', 'later-collides']);

    // Add a brand-new unregistered skill to the linked repo AND create a colliding tracked harness skill!
    writeSkill(path.join(packDir, 'unregistered-new'), 'unregistered-new', 'Added after link --load.\n');
    writeSkill(path.join(h.env.HOME, '.claude', 'skills', 'later-collides'), 'later-collides', 'Tracked harness copy.\n');

    // Simulate a marketplace rebuild clearing Claude plugin copies.
    fs.rmSync(path.join(claudePluginSkills, 'keep-linked'), { recursive: true, force: true });
    fs.rmSync(path.join(claudePluginSkills, 'later-collides'), { recursive: true, force: true });

    const added = rehydrateLinkedClaudeLinks(h.paths);
    expect(added.map((a) => a.skill)).toEqual(['keep-linked']);
    expect(fs.lstatSync(path.join(claudePluginSkills, 'keep-linked'), { throwIfNoEntry: false })?.isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(claudePluginSkills, 'keep-linked'), { throwIfNoEntry: false })?.isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(path.join(claudePluginSkills, 'unregistered-new'), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.lstatSync(path.join(claudePluginSkills, 'later-collides'), { throwIfNoEntry: false })).toBeUndefined();
  });

  test('Pre-PR-1.2 hardening #6: untrack works on unsaved live folders advertised by mine status without touching Git', () => {
    const h = home('track-untrack-unsaved');
    const claudeDir = path.join(h.env.HOME, '.claude', 'skills');
    const email = 'private.owner' + '@' + 'example.org';
    const liveDir = writeSkill(path.join(claudeDir, 'never-track-me'), 'never-track-me', 'Private note ' + email + '.\n');

    // Before any save: mine status advertises a trk-... id while ~/.gskills/mine does not exist yet.
    const stBefore = mineJson(h.env, 'status');
    expect(stBefore.status, stBefore.out).toBe(0);
    const row = stBefore.json.tracked_sources.find((s) => s.skill === 'never-track-me');
    expect(row?.source_id).toMatch(/^trk-[0-9a-f]{12}$/);
    expect(fs.existsSync(h.repo)).toBe(false);

    // Untrack using the exact source_id advertised by mine status!
    const u = mineJson(h.env, 'untrack', row.source_id);
    expect(u.status, u.out).toBe(0);
    expect(u.json).toMatchObject({ source_id: row.source_id, untracked: true, folder_kept: true });

    // Zero contents read into Git, zero repo created, zero held copy created, live folder untouched!
    expect(fs.existsSync(h.repo)).toBe(false);
    expect(fs.existsSync(h.paths.held)).toBe(false);
    expect(fs.existsSync(liveDir)).toBe(true);

    // Subsequent save & sessionSave ignore the opted-out folder completely.
    const sv = mineJson(h.env, 'save');
    expect(sv.status, sv.out).toBe(0);
    expect(sv.json.tracked_saved).toEqual([]);
    expect(sv.json.held).toEqual([]);
    expect(fs.existsSync(h.repo)).toBe(false);
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === row.source_id).state).toBe('untracked');

    // Also test untracking a second unsaved live folder by bare name after id_salt already exists.
    writeSkill(path.join(claudeDir, 'skip-by-name'), 'skip-by-name', 'Never save this either.\n');
    const uByName = mineJson(h.env, 'untrack', 'skip-by-name');
    expect(uByName.status, uByName.out).toBe(0);
    expect(uByName.json.source_id).not.toBe(legacyTrackedSourceId('claude-code', path.join(claudeDir, 'skip-by-name')));
    expect(mineJson(h.env, 'save').json.tracked_saved).toEqual([]);
  });

  test('Pre-PR-1.2 hardening #8: salted per-install tracked/linked IDs stay off git while preserving legacy recorded entries', () => {
    const h = home('track-salted-ids');
    const claudeDir = path.join(h.env.HOME, '.claude', 'skills');
    const skillDir = writeSkill(path.join(claudeDir, 'salted-skill'), 'salted-skill', 'Salted body.\n');
    const repoDir = path.join(h.root, 'salted-link-repo');
    writeSkill(path.join(repoDir, 'linked-salted'), 'linked-salted', 'Linked body.\n');

    const s1 = mineJson(h.env, 'save');
    expect(s1.status, s1.out).toBe(0);
    const trkId = s1.json.tracked_saved[0].source_id;
    const legacyTrk = legacyTrackedSourceId('claude-code', skillDir);
    expect(trkId).toMatch(/^trk-[0-9a-f]{12}$/);
    expect(trkId).not.toBe(legacyTrk);

    const linked = mineJson(h.env, 'link', repoDir);
    expect(linked.status, linked.out).toBe(0);
    const lnkId = linked.json.source_id;
    const legacyLnk = legacyLinkedSourceId(fs.realpathSync(repoDir));
    expect(lnkId).toMatch(/^lnk-[0-9a-f]{12}$/);
    expect(lnkId).not.toBe(legacyLnk);

    // Salt is stored in 0600 private/sources.json and NEVER appears in any git object or ref.
    const privDoc = readPrivateSources(h.paths);
    expect(privDoc.id_salt).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.statSync(privateSourcesFile(h.paths)).mode & 0o777).toBe(0o600);
    const allObjs = git(h.repo, 'rev-list', '--all', '--objects').split('\n').filter(Boolean);
    for (const line of allObjs) {
      const raw = git(h.repo, 'cat-file', '-p', line.split(' ')[0]);
      expect(raw).not.toContain(privDoc.id_salt);
    }

    // Legacy compatibility: if an existing install already recorded an unsalted trk-... entry (even without id_salt),
    // subsequent status and save reuse that exact legacy ID seamlessly.
    const hLeg = home('track-legacy-compat');
    const legSkillDir = writeSkill(path.join(hLeg.env.HOME, '.claude', 'skills', 'legacy-skill'), 'legacy-skill', 'Legacy v1.\n');
    const legId = legacyTrackedSourceId('claude-code', legSkillDir);
    writeJson(privateSourcesFile(hLeg.paths), {
      schema: 1,
      sources: { [legId]: { kind: 'tracked', harness: 'claude-code', skill: 'legacy-skill', path: legSkillDir } },
    }, 0o600);
    const legSave = mineJson(hLeg.env, 'save');
    expect(legSave.status, legSave.out).toBe(0);
    expect(legSave.json.tracked_saved[0].source_id).toBe(legId);
    // Even if private/sources.json is removed later, records.json still resolves the legacy ID!
    fs.rmSync(privateSourcesFile(hLeg.paths));
    fs.appendFileSync(path.join(legSkillDir, 'SKILL.md'), 'Legacy v2.\n');
    const legSave2 = mineJson(hLeg.env, 'save');
    expect(legSave2.status, legSave2.out).toBe(0);
    expect(legSave2.json.tracked_saved[0].source_id).toBe(legId);
  });

  test('Pre-PR-1.2 hardening #9: probeGbrainSaveLog computes budget once with Math.max(1, ...) so spawnSync never waits infinitely on timeout 0', () => {
    const h = home('track-probe-budget');
    const slowBin = shimBin(h.root, {
      gbrain: 'sleep 5\necho "{}"',
    }, 'slow-gbrain-zero');
    const envSlow = { ...h.env, PATH: slowBin + ':' + h.env.PATH };

    // First call returns deadline - 1 (budgetLeft = 1), later calls return deadline + 10 (would have yielded timeout: 0 before fix!).
    let calls = 0;
    const deadline = 1_900_000_000_010;
    const clock = () => {
      calls++;
      return calls === 1 ? deadline - 1 : deadline + 10;
    };
    const t0 = Date.now();
    const res = probeGbrainSaveLog(h.paths, envSlow, null, { deadline, now: clock });
    const elapsed = Date.now() - t0;
    expect(res.timed_out).toBe(true);
    // gstack-timing-ok: regression check proves spawnSync enforces Math.max(1, budget) instead of blocking for the full 5s sleep on timeout 0
    expect(elapsed).toBeLessThan(2000);
  });

  test('Pre-PR-1.2 hardening #10C: bare mine save exits 0 on unrelated auto-tracked harness admission refusals while failing on named targets and privacy holds', () => {
    const h = home('track-bare-save-exit');
    const claudeDir = path.join(h.env.HOME, '.claude', 'skills');
    writeSkill(path.join(claudeDir, 'good-tracked'), 'good-tracked', 'Good skill.\n');
    // Unrelated harness folder with invalid skill name (uppercase/underscore -> GSKILLS_MINE_ADMISSION).
    writeSkill(path.join(claudeDir, 'My_Custom_Folder'), 'My_Custom_Folder', 'Custom non-slug folder.\n');

    // Bare gskills mine save succeeds (exit 0), saves good-tracked, and reports My_Custom_Folder in refused with untrack hint!
    const bare = mineJson(h.env, 'save');
    expect(bare.status, bare.out).toBe(0);
    expect(bare.json.tracked_saved.map((s) => s.skill)).toEqual(['good-tracked']);
    const refusedRow = bare.json.refused.find((r) => r.skill === 'My_Custom_Folder');
    expect(refusedRow).toMatchObject({ tracked: true, code: 'GSKILLS_MINE_ADMISSION' });

    const bareHuman = mine(h.env, 'save');
    expect(bareHuman.status, bareHuman.out).toBe(0);
    expect(bareHuman.stdout).toContain('gskills mine untrack ' + refusedRow.source_id);

    // Explicitly naming that refused tracked source STILL fails non-zero (exit 1)!
    const named = mineJson(h.env, 'save', refusedRow.source_id);
    expect(named.status).toBe(1);
    expect(named.error.code).toBe('GSKILLS_MINE_ADMISSION');

    // Installed skill admission refusal STILL fails bare gskills mine save non-zero!
    const badInstalled = path.join(h.paths.skills, 'bad-link-skill');
    writeSkill(badInstalled, 'bad-link-skill', 'Has external link.\n');
    const outside = path.join(h.root, 'outside.md');
    fs.writeFileSync(outside, 'outside\n');
    fs.symlinkSync(outside, path.join(badInstalled, 'link.md'));
    const withInstalledRefusal = mineJson(h.env, 'save');
    expect(withInstalledRefusal.status).toBe(1);
    expect(withInstalledRefusal.error.code).toBe('GSKILLS_MINE_ADMISSION');
  });

  test('Pass 1 red-team fixes: crash-safe absent write-back rollback, pre-existing external CODEX_HOME ancestor symlink, multi-untrack/sessionSave provisional aliases, and exact-ID untrack with corrupt host-roots.json', () => {
    // Fix #1: interrupted write-back on absent target is journaled as busy before refreshCopy,
    // so if a new folder appears before rollback, ordinary rollback refuses instead of deleting it.
    const hCrash = home('track-wb-crash-absent');
    const claudeCrash = path.join(hCrash.env.HOME, '.claude', 'skills');
    const crashSkillDir = writeSkill(path.join(claudeCrash, 'crash-wb'), 'crash-wb', 'Original v1.\n');
    const cs1 = mineJson(hCrash.env, 'save');
    expect(cs1.status, cs1.out).toBe(0);
    const crashId = cs1.json.tracked_saved[0].source_id;
    const crashV1 = cs1.json.tracked_saved[0].commit;
    fs.rmSync(crashSkillDir, { recursive: true, force: true });

    // Simulate a crash right after git update-ref (before refreshCopy runs) by interrupting in a git shim.
    const crashFlag = path.join(hCrash.root, 'crash-once');
    fs.writeFileSync(crashFlag, '1');
    const realGit = whichReal('git');
    const crashShim = shimBin(hCrash.root, {
      git: [
        'rc=0',
        JSON.stringify(realGit) + ' "$@" || rc=$?',
        'for a in "$@"; do',
        '  if [ "$a" = "update-ref" ] && [ -e ' + JSON.stringify(crashFlag) + ' ]; then',
        '    rm -f ' + JSON.stringify(crashFlag),
        '    kill -9 $PPID',
        '  fi',
        'done',
        'exit $rc',
      ].join('\n'),
    }, 'shim-wb-crash');
    const crashEnv = { ...hCrash.env, PATH: crashShim + ':' + hCrash.env.PATH };
    mine(crashEnv, 'restore', crashId, crashV1, '--write-back');

    // Journal was persisted with existed: false AND after: busy before the crash!
    const jCrash = JSON.parse(fs.readFileSync(hCrash.paths.journal, 'utf8'));
    const tCrash = jCrash.touched.find((t) => t.path === crashSkillDir);
    expect(tCrash?.existed).toBe(false);
    expect(tCrash?.after).toBe('busy');

    // Harness recreates a brand-new folder at crashSkillDir before rollback runs.
    writeSkill(crashSkillDir, 'crash-wb', 'Brand new harness work.\n');
    const rbBlocked = run(bun(), [CLI, 'rollback', '--json'], hCrash.env);
    expect(rbBlocked.status).toBe(1);
    expect(jsonError(rbBlocked).code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(fs.readFileSync(path.join(crashSkillDir, 'SKILL.md'), 'utf8')).toContain('Brand new harness work.');

    // Fix #2: pre-existing symlink in an ancestor above external CODEX_HOME is refused at discovery, save, status, and write-back.
    const hExt = home('track-ext-parent-sym-initial');
    const realExtZone = path.join(hExt.root, 'real-ext-zone');
    const symExtZone = path.join(hExt.root, 'sym-ext-zone');
    fs.mkdirSync(realExtZone, { recursive: true });
    fs.symlinkSync(realExtZone, symExtZone);
    const extCodex = path.join(symExtZone, 'codex-home');
    const extEnv = { ...hExt.env, CODEX_HOME: extCodex };
    const extPaths = gskillsPaths(extEnv);
    writeSkill(path.join(extCodex, 'skills', 'ext-sym-skill'), 'ext-sym-skill', 'Through parent symlink.\n');
    expect(status(extPaths, extEnv, hExt.state).tracked_sources.find((s) => s.skill === 'ext-sym-skill')).toMatchObject({ state: 'refused', code: 'GSKILLS_MINE_ADMISSION' });
    expect(save(extPaths, extEnv, hExt.state).refused.some((r) => r.skill === 'ext-sym-skill' && r.code === 'GSKILLS_MINE_ADMISSION')).toBe(true);

    // Fix #3: copying multiple provisional IDs from one fresh mine status (and interleaving sessionSave) stays valid for untrack!
    const hAlias = home('track-provisional-aliases');
    const aliasClaude = path.join(hAlias.env.HOME, '.claude', 'skills');
    writeSkill(path.join(aliasClaude, 'first-unsaved'), 'first-unsaved', 'First.\n');
    writeSkill(path.join(aliasClaude, 'second-unsaved'), 'second-unsaved', 'Second.\n');
    writeSkill(path.join(aliasClaude, 'third-saved-midway'), 'third-saved-midway', 'Third.\n');
    const stInit = mineJson(hAlias.env, 'status');
    expect(stInit.status, stInit.out).toBe(0);
    const id1 = stInit.json.tracked_sources.find((s) => s.skill === 'first-unsaved').source_id;
    const id2 = stInit.json.tracked_sources.find((s) => s.skill === 'second-unsaved').source_id;
    const id3 = stInit.json.tracked_sources.find((s) => s.skill === 'third-saved-midway').source_id;
    // Untracking #1 creates id_salt, yet #2 copied from the same status still works without creating git!
    expect(mineJson(hAlias.env, 'untrack', id1).status).toBe(0);
    expect(mineJson(hAlias.env, 'untrack', id2).status).toBe(0);
    expect(fs.existsSync(hAlias.repo)).toBe(false);
    // Now save() saves #3 under its salted ID; untracking #3 using the earlier provisional id3 resolves to its salted record!
    const sMid = mineJson(hAlias.env, 'save');
    expect(sMid.status, sMid.out).toBe(0);
    const saltedId3 = sMid.json.tracked_saved.find((s) => s.skill === 'third-saved-midway').source_id;
    expect(saltedId3).not.toBe(id3);
    const u3 = mineJson(hAlias.env, 'untrack', id3);
    expect(u3.status, u3.out).toBe(0);
    expect(u3.json.source_id).toBe(saltedId3);
    expect(status(hAlias.paths, hAlias.env, hAlias.state).tracked_sources.find((s) => s.source_id === saltedId3).state).toBe('untracked');

    // Fix #4: exact-ID untrack of a registered linked (or tracked) source succeeds even when host-roots.json is corrupt!
    const hCorrupt = home('track-untrack-corrupt-host-roots', { harness: 'claude-code' });
    const lnkDir = path.join(hCorrupt.root, 'corrupt-hr-pack');
    writeSkill(path.join(lnkDir, 'corrupt-hr-skill'), 'corrupt-hr-skill', 'Linked skill.\n');
    const lnk = mineJson(hCorrupt.env, 'link', lnkDir, '--load');
    expect(lnk.status, lnk.out).toBe(0);
    const linkedId = lnk.json.source_id;
    fs.writeFileSync(path.join(privateRoot(hCorrupt.paths), 'host-roots.json'), '{not valid json', { mode: 0o600 });
    const uCorrupt = mineJson(hCorrupt.env, 'untrack', linkedId);
    expect(uCorrupt.status, uCorrupt.out).toBe(0);
    expect(uCorrupt.json.untracked).toBe(true);
    expect(uCorrupt.json.removed_links.length).toBeGreaterThan(0);
  });

  test('Pass 2 red-team fixes: single-write absent journal entry, EACCES isolation in status, ancestor inspection, sync include/write-back refusal, and fail-closed rehydration', () => {
    // Pass 2 Fix #1: first persisted journal snapshot for absent write-back already includes existed: false AND after: busy atomically!
    const hAtom = home('track-wb-atomic-absent');
    const claudeAtom = path.join(hAtom.env.HOME, '.claude', 'skills');
    const atomDir = writeSkill(path.join(claudeAtom, 'atom-wb'), 'atom-wb', 'Atomic v1.\n');
    const as1 = mineJson(hAtom.env, 'save');
    const atomId = as1.json.tracked_saved[0].source_id;
    const atomV1 = as1.json.tracked_saved[0].commit;
    fs.rmSync(atomDir, { recursive: true, force: true });

    const snapshots = [];
    const origRename = fs.renameSync;
    fs.renameSync = function (from, to) {
      const res = origRename.call(this, from, to);
      if (String(to) === hAtom.paths.journal) {
        try { snapshots.push(JSON.parse(fs.readFileSync(hAtom.paths.journal, 'utf8'))); } catch {}
      }
      return res;
    };
    try {
      expect(mineJsonTty(hAtom, 'restore', atomId, atomV1, '--write-back').status).toBe(0);
    } finally {
      fs.renameSync = origRename;
    }
    const touchedSnapshots = snapshots.filter((s) => s.touched?.some((t) => t.path === atomDir));
    expect(touchedSnapshots.length).toBeGreaterThan(0);
    const firstWithTouch = touchedSnapshots[0].touched.find((t) => t.path === atomDir);
    expect(firstWithTouch).toMatchObject({ path: atomDir, existed: false, after: 'busy' });

    // Pass 2 Fix #2: EACCES on one registered external source's ancestor marks ONLY that source refused without aborting status() for other skills!
    const hPerm = home('track-status-eacces-ancestor');
    writeSkill(path.join(hPerm.env.HOME, '.claude', 'skills', 'healthy-skill'), 'healthy-skill', 'Healthy.\n');
    const lockedParent = path.join(hPerm.root, 'locked-zone');
    const lockedCodex = path.join(lockedParent, 'codex-home');
    const permEnv = { ...hPerm.env, CODEX_HOME: lockedCodex };
    const permPaths = gskillsPaths(permEnv);
    const lockedSkillDir = writeSkill(path.join(lockedCodex, 'skills', 'locked-ext'), 'locked-ext', 'External.\n');
    const ps1 = mineJson(permEnv, 'save');
    expect(ps1.status, ps1.out).toBe(0);
    const lockedId = ps1.json.tracked_saved.find((s) => s.skill === 'locked-ext').source_id;
    const lockedV1 = ps1.json.tracked_saved.find((s) => s.skill === 'locked-ext').commit;

    // Also verify external parent symlink refusal directly in verifyWriteBackTarget, findDisallowedSymlink, and sync include!
    const realZone = path.join(hPerm.root, 'real-zone-2');
    const symZone = path.join(hPerm.root, 'sym-zone-2');
    fs.mkdirSync(realZone, { recursive: true });
    fs.symlinkSync(realZone, symZone);
    expect(findDisallowedSymlink(path.join(symZone, 'codex-home', 'skills', 'x'), null)).toBe(symZone);
    expect(inspectPathAncestors(path.join(realZone, 'plain'), null)).toEqual({ ok: true });
    if (fs.lstatSync('/bin', { throwIfNoEntry: false })?.isSymbolicLink()) {
      expect(findDisallowedSymlink('/bin/nonexistent-child', null)).toBeNull();
    }
    if (fs.lstatSync('/tmp', { throwIfNoEntry: false })?.isSymbolicLink()) {
      expect(findDisallowedSymlink('/tmp/nonexistent-child', null)).toBeNull();
    }

    if (process.getuid?.() !== 0) {
      fs.chmodSync(lockedParent, 0o000);
      try {
        // status() must NOT throw EACCES; healthy-skill stays visible and locked-ext is reported refused!
        const stPerm = status(permPaths, permEnv, hPerm.state);
        expect(stPerm.tracked_sources.find((s) => s.skill === 'healthy-skill')?.state).toBe('saved');
        expect(stPerm.tracked_sources.find((s) => s.source_id === lockedId)).toMatchObject({ state: 'refused', code: 'GSKILLS_MINE_ADMISSION' });
        // write-back and sync include fail closed with GSKILLS_MINE_ADMISSION!
        expect(verifyWriteBackTarget(permPaths, 'codex', lockedSkillDir).ok).toBe(false);
        const badInc = mineJson(permEnv, 'sync', 'include', lockedId, '--dry-run');
        expect(badInc.status).toBe(1);
        expect(badInc.error.code).toBe('GSKILLS_MINE_ADMISSION');
        const badWb = mineJson(permEnv, 'restore', lockedId, lockedV1, '--write-back');
        expect(badWb.status).toBe(1);
        expect(badWb.error.code).toBe('GSKILLS_MINE_ADMISSION');
      } finally {
        fs.chmodSync(lockedParent, 0o755);
      }
    }

    // Fail-closed rehydration when host-roots.json is corrupt: no links recreated when collision check cannot run.
    const hRehCorrupt = home('track-rehydrate-fail-closed', { harness: 'claude-code' });
    const packC = path.join(hRehCorrupt.root, 'rehy-corrupt-pack');
    writeSkill(path.join(packC, 'safe-link'), 'safe-link', 'Safe.\n');
    expect(mineJson(hRehCorrupt.env, 'link', packC, '--load').status).toBe(0);
    const linkDest = path.join(pluginSkills(hRehCorrupt.paths), 'safe-link');
    fs.rmSync(linkDest, { recursive: true, force: true });
    fs.writeFileSync(path.join(privateRoot(hRehCorrupt.paths), 'host-roots.json'), '{corrupt', { mode: 0o600 });
    expect(rehydrateLinkedClaudeLinks(hRehCorrupt.paths)).toEqual([]);
    expect(fs.lstatSync(linkDest, { throwIfNoEntry: false })).toBeUndefined();
  });

  test('a symlinked GSKILLS_HOME still takes installed-skill writes, and a harness root swapped for a link mid-restore is never written through', () => {
    const h = home('track-symlinked-gskills-home');
    const realGskills = path.join(h.root, 'real-gskills');
    fs.renameSync(h.paths.gskills, realGskills);
    fs.symlinkSync(realGskills, h.paths.gskills);
    const own = writeSkill(path.join(h.root, 'own-skill'), 'own-skill', 'Mine to keep.\n');
    const added = mineJson(h.env, 'add', own);
    expect(added.status, added.out).toBe(0);
    expect(fs.readFileSync(path.join(h.paths.skills, 'own-skill', 'SKILL.md'), 'utf8')).toContain('Mine to keep.');

    const hSwap = home('track-wb-root-swap');
    const claudeRoot = path.join(hSwap.env.HOME, '.claude', 'skills');
    const liveDir = writeSkill(path.join(claudeRoot, 'swap-wb'), 'swap-wb', 'Swap v1.\n');
    const s1 = mineJson(hSwap.env, 'save');
    expect(s1.status, s1.out).toBe(0);
    const srcId = s1.json.tracked_saved[0].source_id;
    const v1 = s1.json.tracked_saved[0].commit;
    fs.appendFileSync(path.join(liveDir, 'SKILL.md'), 'Swap v2.\n');
    expect(mineJson(hSwap.env, 'save').status).toBe(0);
    const decoyRoot = path.join(hSwap.root, 'decoy-skills');
    const decoy = writeSkill(path.join(decoyRoot, 'swap-wb'), 'swap-wb', 'DECOY MUST SURVIVE.\n');
    const movedRoot = path.join(hSwap.root, 'moved-skills');
    const flag = path.join(hSwap.root, 'swap-once');
    fs.writeFileSync(flag, '1');
    const shimDir = shimBin(hSwap.root, {
      git: [
        'rc=0',
        JSON.stringify(whichReal('git')) + ' "$@" || rc=$?',
        'for a in "$@"; do',
        '  if [ "$a" = "update-ref" ] && [ -e ' + JSON.stringify(flag) + ' ]; then',
        '    rm -f ' + JSON.stringify(flag),
        '    mv ' + JSON.stringify(claudeRoot) + ' ' + JSON.stringify(movedRoot),
        '    ln -s ' + JSON.stringify(decoyRoot) + ' ' + JSON.stringify(claudeRoot),
        '  fi',
        'done',
        'exit $rc',
      ].join('\n'),
    }, 'shim-wb-root-swap');
    const swapped = mineJson({ ...hSwap.env, PATH: shimDir + ':' + hSwap.env.PATH }, 'restore', srcId, v1, '--write-back');
    expect(swapped.status).toBe(1);
    expect(swapped.error.code).toBe('GSKILLS_MINE_COMMIT_FAILED');
    expect(fs.existsSync(flag)).toBe(false);
    expect(fs.readFileSync(path.join(decoy, 'SKILL.md'), 'utf8')).toContain('DECOY MUST SURVIVE.');
    expect(fs.readFileSync(path.join(movedRoot, 'swap-wb', 'SKILL.md'), 'utf8')).toContain('Swap v2.');
  });

  test('plain mine link on a loaded repository keeps the loaded set, so a skill added since is not wired in until --load names it', () => {
    const h = home('track-link-loaded-set', { harness: 'claude-code' });
    const plugin = pluginSkills(h.paths);
    const pack = path.join(h.root, 'loaded-pack');
    writeSkill(path.join(pack, 'approved-one'), 'approved-one', 'Approved.\n');
    const loaded = mineJson(h.env, 'link', pack, '--load');
    expect(loaded.status, loaded.out).toBe(0);
    expect(loaded.json.loaded_skills).toEqual(['approved-one']);

    writeSkill(path.join(pack, 'added-later'), 'added-later', 'Never approved.\n');
    const relinked = mineJson(h.env, 'link', pack);
    expect(relinked.status, relinked.out).toBe(0);
    expect(relinked.json).toMatchObject({ load: true, skills: ['added-later', 'approved-one'], loaded_skills: ['approved-one'] });
    const human = mine(h.env, 'link', pack);
    expect(human.stdout).toContain('Not loaded: added-later');
    expect(readPrivateSources(h.paths).sources[loaded.json.source_id].loaded_skills).toEqual(['approved-one']);

    fs.rmSync(path.join(plugin, 'approved-one'), { recursive: true, force: true });
    expect(rehydrateLinkedClaudeLinks(h.paths).map((a) => a.skill)).toEqual(['approved-one']);
    expect(fs.lstatSync(path.join(plugin, 'added-later'), { throwIfNoEntry: false })).toBeUndefined();

    // A record written before loaded_skills was kept falls back to the links --load made.
    const priv = readPrivateSources(h.paths);
    delete priv.sources[loaded.json.source_id].loaded_skills;
    writeJson(privateSourcesFile(h.paths), priv, 0o600);
    fs.rmSync(path.join(plugin, 'approved-one'), { recursive: true, force: true });
    expect(rehydrateLinkedClaudeLinks(h.paths).map((a) => a.skill)).toEqual(['approved-one']);
    expect(fs.lstatSync(path.join(plugin, 'added-later'), { throwIfNoEntry: false })).toBeUndefined();

    const reloaded = mineJson(h.env, 'link', pack, '--load');
    expect(reloaded.status, reloaded.out).toBe(0);
    expect(reloaded.json.loaded_skills).toEqual(['added-later', 'approved-one']);
    expect(fs.lstatSync(path.join(plugin, 'added-later')).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(plugin, 'added-later')).isSymbolicLink()).toBe(false);
  });

  test('an unreadable private/sync.json marks an unsent inclusion stale instead of taking down mine status', () => {
    const h = home('track-sync-config-unreadable');
    writeSkill(path.join(h.env.HOME, '.claude', 'skills', 'included-skill'), 'included-skill', 'Included.\n');
    writeSkill(path.join(h.env.HOME, '.claude', 'skills', 'other-skill'), 'other-skill', 'Other.\n');
    const s1 = mineJson(h.env, 'save');
    expect(s1.status, s1.out).toBe(0);
    const srcId = s1.json.tracked_saved.find((s) => s.skill === 'included-skill').source_id;
    const dry = mineJson(h.env, 'sync', 'include', srcId, '--dry-run');
    expect(dry.status, dry.out).toBe(0);
    expect(mineJsonTty(h, 'sync', 'include', srcId, '--confirm', dry.json.review_id).status).toBe(0);
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === srcId).export).toBe('included');

    fs.mkdirSync(path.dirname(syncConfigFile(h.paths)), { recursive: true });
    fs.writeFileSync(syncConfigFile(h.paths), '{not json', { mode: 0o600 });
    const st = status(h.paths, h.env, h.state);
    expect(st.tracked_sources.find((s) => s.source_id === srcId)).toMatchObject({ export: 'local-only', export_stale: true, export_stale_reason: 'sync-config-unreadable' });
    expect(st.tracked_sources.find((s) => s.skill === 'other-skill').state).toBe('saved');
    const viaCli = mineJson(h.env, 'status');
    expect(viaCli.status, viaCli.out).toBe(0);
  });

  test('a write-back that stops midway never lets an ordinary rollback write over a later edit or remove a link that appeared since', () => {
    const crashShim = (h, name) => {
      const flag = path.join(h.root, name + '-once');
      fs.writeFileSync(flag, '1');
      const dir = shimBin(h.root, {
        git: [
          'rc=0',
          JSON.stringify(whichReal('git')) + ' "$@" || rc=$?',
          'for a in "$@"; do',
          '  if [ "$a" = "update-ref" ] && [ -e ' + JSON.stringify(flag) + ' ]; then',
          '    rm -f ' + JSON.stringify(flag),
          '    kill -9 $PPID',
          '  fi',
          'done',
          'exit $rc',
        ].join('\n'),
      }, name);
      return { ...h.env, PATH: dir + ':' + h.env.PATH };
    };

    // The live folder exists: its journal entry carries the folder's digest from before the write.
    const hLive = home('track-wb-crash-existing');
    const liveDir = writeSkill(path.join(hLive.env.HOME, '.claude', 'skills', 'live-wb'), 'live-wb', 'Live v1.\n');
    const l1 = mineJson(hLive.env, 'save');
    expect(l1.status, l1.out).toBe(0);
    const liveId = l1.json.tracked_saved[0].source_id;
    const liveV1 = l1.json.tracked_saved[0].commit;
    fs.appendFileSync(path.join(liveDir, 'SKILL.md'), 'Live v2.\n');
    expect(mineJson(hLive.env, 'save').status).toBe(0);
    mine(crashShim(hLive, 'shim-crash-existing'), 'restore', liveId, liveV1, '--write-back');
    const tLive = JSON.parse(fs.readFileSync(hLive.paths.journal, 'utf8')).touched.find((t) => t.path === liveDir);
    expect(tLive).toMatchObject({ existed: true });
    expect(tLive.after).toMatch(/^[0-9a-f]{64}$/);
    fs.appendFileSync(path.join(liveDir, 'SKILL.md'), 'Edit made after the crash.\n');
    const rbLive = run(bun(), [CLI, 'rollback', '--json'], hLive.env);
    expect(rbLive.status).toBe(1);
    expect(jsonError(rbLive).code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(fs.readFileSync(path.join(liveDir, 'SKILL.md'), 'utf8')).toContain('Edit made after the crash.');

    // The live folder is absent: a dangling link that appears there is not a missing path.
    const hGone = home('track-wb-crash-dangling');
    const goneDir = writeSkill(path.join(hGone.env.HOME, '.claude', 'skills', 'gone-wb'), 'gone-wb', 'Gone v1.\n');
    const g1 = mineJson(hGone.env, 'save');
    expect(g1.status, g1.out).toBe(0);
    fs.rmSync(goneDir, { recursive: true, force: true });
    mine(crashShim(hGone, 'shim-crash-dangling'), 'restore', g1.json.tracked_saved[0].source_id, g1.json.tracked_saved[0].commit, '--write-back');
    expect(JSON.parse(fs.readFileSync(hGone.paths.journal, 'utf8')).touched.find((t) => t.path === goneDir)).toMatchObject({ existed: false, after: 'busy' });
    fs.symlinkSync(path.join(hGone.root, 'not-there-yet'), goneDir);
    const rbGone = run(bun(), [CLI, 'rollback', '--json'], hGone.env);
    expect(rbGone.status).toBe(1);
    expect(jsonError(rbGone).code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(fs.lstatSync(goneDir).isSymbolicLink()).toBe(true);
  });

  test('the id mine status shows before the first save keeps working in log, diff, restore and sync after the save registers a salted id', () => {
    const h = home('track-provisional-id-commands');
    const skillDir = writeSkill(path.join(h.env.HOME, '.claude', 'skills', 'early-id'), 'early-id', 'Early v1.\n');
    const before = mineJson(h.env, 'status');
    expect(before.status, before.out).toBe(0);
    const shownId = before.json.tracked_sources.find((s) => s.skill === 'early-id').source_id;
    expect(shownId).toBe(legacyTrackedSourceId('claude-code', skillDir));
    const s1 = mineJson(h.env, 'save', shownId);
    expect(s1.status, s1.out).toBe(0);
    const savedId = s1.json.tracked_saved[0].source_id;
    expect(savedId).not.toBe(shownId);

    expect(versions(h.paths, h.env, shownId).map((v) => v.commit)).toEqual([s1.json.tracked_saved[0].commit]);
    expect(versions(h.paths, h.env, 'tracked/' + shownId).length).toBe(1);
    fs.appendFileSync(path.join(skillDir, 'SKILL.md'), 'Early v2.\n');
    const d = diff(h.paths, h.env, h.state, shownId);
    expect(d.source_id).toBe(savedId);
    expect(d.patch).toContain('+Early v2.');
    const restored = mineJson(h.env, 'restore', shownId, s1.json.tracked_saved[0].commit);
    expect(restored.status, restored.out).toBe(0);
    expect(restored.json.source_id).toBe(savedId);
    const dry = mineJson(h.env, 'sync', 'include', shownId, '--dry-run');
    expect(dry.status, dry.out).toBe(0);
    const excluded = mineJson(h.env, 'sync', 'exclude', shownId);
    expect(excluded.status, excluded.out).toBe(0);
    expect(status(h.paths, h.env, h.state).tracked_sources.find((s) => s.source_id === savedId).export).toBe('excluded');
    const unknown = mineJson(h.env, 'diff', 'trk-000000000000');
    expect(unknown.status).toBe(2);
    expect(unknown.error.code).toBe('GSKILLS_USAGE');
  });

  test('bare mine save fails when a folder with saved history is refused, and still exits 0 for a folder it never saved', () => {
    const h = home('track-bare-save-registered');
    const claudeRoot = path.join(h.env.HOME, '.claude', 'skills');
    writeSkill(path.join(claudeRoot, 'has-history'), 'has-history', 'History v1.\n');
    writeSkill(path.join(claudeRoot, 'Never_Saved'), 'Never_Saved', 'Refused from the start.\n');
    const first = mineJson(h.env, 'save');
    expect(first.status, first.out).toBe(0);
    const srcId = first.json.tracked_saved.find((s) => s.skill === 'has-history').source_id;
    expect(first.json.refused.find((r) => r.skill === 'Never_Saved').registered).toBeUndefined();
    expect(mineJson(h.env, 'save').status).toBe(0);

    const movedRoot = path.join(h.root, 'moved-claude-skills');
    fs.renameSync(claudeRoot, movedRoot);
    fs.symlinkSync(movedRoot, claudeRoot);
    const swapped = mineJson(h.env, 'save');
    expect(swapped.status).toBe(1);
    expect(swapped.error.code).toBe('GSKILLS_MINE_ADMISSION');
    expect(swapped.error.message).toContain(srcId);
    expect(swapped.error.message).not.toContain('Never_Saved');
    expect(swapped.json.refused.find((r) => r.source_id === srcId)).toMatchObject({ tracked: true, code: 'GSKILLS_MINE_ADMISSION', registered: true });
  });
});
