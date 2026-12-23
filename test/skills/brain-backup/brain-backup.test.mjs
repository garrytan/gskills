import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { lintSkillBoundaries } from '../../../lib/boundary-lint.mjs';
import { estimateBodyTokens } from '../../../lib/compose-check.mjs';
import { EnvCredentialProvider, parseCredentialRequirements } from '../../../lib/core/credentials.js';
import { buildSkillIndex, catalogStatus, resolveSkills } from '../../../lib/core/resolver.js';
import { extractFrontmatter } from '../../../lib/core/yaml.js';
import { brainMode } from '../../../tools/check/rules/brain-modes.mjs';
import { readAndValidateProvenanceFile } from '../../../tools/provenance/lib.mjs';
import { testDir } from '../../install/helpers.mjs';

const REPO = path.resolve(import.meta.dir, '..', '..', '..');
const SKILL_DIR = path.join(REPO, 'skills', 'brain-backup');
const SKILL_MD = path.join(SKILL_DIR, 'SKILL.md');
const DRILL_PY = path.join(SKILL_DIR, 'scripts', 'drill.py');
const SHIM_MJS = path.join(import.meta.dir, 'cli-restic-shim.mjs');

describe('skills/brain-backup: contract, credentials, provenance, drill, CAP6 errors, CI workflow, and routing', () => {
  const skillText = fs.readFileSync(SKILL_MD, 'utf8');
  const parsed = extractFrontmatter(skillText);
  const fm = parsed.data;

  test('1. frontmatter, boundary-lint, compose closure, token budget, and credentials pass strictly', async () => {
    expect(parsed.error).toBeUndefined();
    expect(lintSkillBoundaries(skillText, { surface: 'ci', slug: 'brain-backup' })).toEqual([]);
    expect(lintSkillBoundaries(skillText, { surface: 'mine-lint', slug: 'brain-backup' })).toEqual([]);
    expect(fm.name).toBe('brain-backup');
    expect(typeof fm.description).toBe('string');
    expect(fm.description).not.toContain('\n');
    expect(fm.mutating).toBe(true);
    expect(fm.proactive).toBe('on-request');
    expect(fm.env).toBeUndefined();
    expect(brainMode(skillText)).toBe('none');

    const composed = (fm.composes || []).map((c) => c.skill).sort();
    expect(composed).toEqual(['archive-data', 'restore-data']);

    const { problems, credentials } = parseCredentialRequirements(fm.credentials, { skillEnv: [], strict: true });
    expect(problems).toEqual([]);
    expect(credentials.some((r) => r.provider === 'restic' && !r.optional)).toBe(true);

    // EnvCredentialProvider reports accurate readiness for restic without leaking values
    const missingStatus = await new EnvCredentialProvider({ env: {} }).checkReadiness(credentials);
    expect(missingStatus.readiness).toBe('missing');
    const readyStatus = await new EnvCredentialProvider({ env: { RESTIC_PASSWORD_FILE: '/dev/null' } }).checkReadiness(credentials);
    expect(readyStatus.readiness).toBe('ready');

    // Combined compose token budget stays well under COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT (6000)
    const rawOf = (slug) => fs.readFileSync(path.join(REPO, 'skills', slug, 'SKILL.md'), 'utf8');
    const combined = estimateBodyTokens(rawOf('brain-backup')).tokens + estimateBodyTokens(rawOf('archive-data')).tokens + estimateBodyTokens(rawOf('restore-data')).tokens;
    expect(combined).toBeLessThan(6000);
  });

  test('2. provenance/brain-backup.json, catalog, sets, brain-modes, jobs, and wrong-skill form are registered cleanly', () => {
    const prov = readAndValidateProvenanceFile(REPO, 'brain-backup');
    expect(prov.ok).toBe(true);
    expect(prov.errors).toEqual([]);
    expect(prov.warnings).toEqual([]);

    const sets = JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8')).sets;
    expect(sets['self-host'].opt_in_only).not.toBe(true);
    expect(sets['self-host'].skills).toContain('brain-backup');
    expect(sets['self-host'].skills).toContain('archive-data');
    expect(sets['self-host'].skills).toContain('restore-data');
    const owners = Object.entries(sets).filter(([, s]) => s.skills.includes('brain-backup')).map(([k]) => k);
    expect(owners).toEqual(['self-host']);

    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
    expect(modes['brain-backup']).toEqual({ brain_mode: 'none' });

    expect(fs.readFileSync(path.join(REPO, 'docs/catalog.md'), 'utf8')).toContain('[brain-backup](../skills/brain-backup/SKILL.md) | self-host |');
    expect(fs.readFileSync(path.join(REPO, 'docs/jobs.md'), 'utf8')).toContain('skills/brain-backup/SKILL.md');
    expect(fs.readFileSync(path.join(REPO, '.github/ISSUE_TEMPLATE/wrong-skill.yml'), 'utf8')).toContain('- "brain-backup"');
  });

  test('3. SKILL.md encodes all mandatory safety, containment, WAL->DELETE, and no-cutover invariants', () => {
    expect(skillText).toContain('PRAGMA journal_mode=DELETE;');
    expect(skillText).toContain('VACUUM INTO');
    expect(skillText).toContain('PRAGMA trusted_schema = OFF;');
    expect(skillText).toContain('GIT_CONFIG_NOSYSTEM=1');
    expect(skillText).toContain('GIT_TERMINAL_PROMPT=0');
    expect(skillText).toContain('core.hooksPath=/dev/null');
    expect(skillText).toContain('core.symlinks=false');
    expect(skillText).toContain('git diff --binary --cached');
    expect(skillText).toContain('git apply --index');
    expect(skillText).toMatch(/never pass `--remove`/i);
    expect(skillText).toMatch(/never substitute `latest`/i);
    expect(skillText).toMatch(/hard stop before (live )?cutover/i);
    expect(skillText).toMatch(/private.*operator/i);
  });

  test('setup checks itself without touching an existing backup, and a real restore needs the owner to ask', () => {
    const section = (heading) => {
      const at = skillText.indexOf('\n## ' + heading);
      expect(at, heading).toBeGreaterThan(-1);
      const end = skillText.indexOf('\n## ', at + 1);
      return skillText.slice(at, end === -1 ? undefined : end);
    };
    expect(section('Hard invariants')).toContain("- **Never test on an existing backup:** restore one only when the owner asks for that. A request to set one up doesn't count.");

    const checks = section('Check the setup safely');
    expect(checks).toContain('Test your setup by default, using only made-up data or a check that restores nothing:');
    expect(checks).toContain('- **Drill:** run the one below.');
    expect(checks).toContain('- **Scripts and commands you write:** use made-up files, with `HOME`, `GSKILLS_HOME`, `RESTIC_REPOSITORY`, and `RESTIC_PASSWORD_FILE` set to temporary paths. Restore only the id that test made.');
    expect(checks).toContain("Never pass an id or snapshot already in the owner's repository or manifest, not even to see why a check failed.");
    expect(checks).toContain("- **Owner's repository:** use `restic snapshots`, `restic check`, or `archive.mjs --list`.");
    expect(checks).not.toMatch(/restore\.mjs|restic restore/);

    const restore = section('4. Cold-restore verification (original offline)');
    const gate = restore.indexOf('Do this on real data only when the owner asks.');
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(restore.indexOf('restore.mjs'));
    expect(section('Executable cold-restore drill')).not.toMatch(/rehearse|operator config/i);
  });

  test('the checks it names for setup never restore from the owner repository', () => {
    const dir = testDir('bb-owner-repo');
    const log = path.join(dir, 'calls.log');
    const ownerRepo = path.join(dir, 'owner-repo');
    const gskillsHome = path.join(dir, 'gskills-home');
    fs.mkdirSync(path.join(gskillsHome, 'archive'), { recursive: true });
    fs.writeFileSync(path.join(gskillsHome, 'archive', 'manifest.jsonl'), JSON.stringify({ id: 'owner-brain-20260101', title: 'Synthetic brain', path: '/nonexistent/brain', snapshot: 'abcdef12', verified: true, bytes: 1 }) + '\n');
    fs.writeFileSync(path.join(dir, 'restic'), `#!/bin/sh\nprintf '%s %s\\n' "$RESTIC_REPOSITORY" "$*" >> '${log}'\nexec '${SHIM_MJS}' "$@"\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: dir + path.delimiter + process.env.PATH, GSKILLS_HOME: gskillsHome, RESTIC_REPOSITORY: ownerRepo, RESTIC_PASSWORD: 'synthetic-only' };

    const list = spawnSync('node', [path.join(REPO, 'skills/archive-data/scripts/archive.mjs'), '--list'], { encoding: 'utf8', env, timeout: 30_000 });
    expect(list.status, list.stderr).toBe(0);
    expect(list.stdout).toContain('owner-brain-20260101');
    expect(fs.existsSync(log)).toBe(false);

    const drill = spawnSync('python3', [DRILL_PY], { cwd: REPO, encoding: 'utf8', env, timeout: 60_000 });
    expect(drill.status, drill.stderr).toBe(0);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    expect(calls.some((c) => / restore /.test(c))).toBe(true);
    expect(calls.filter((c) => c.startsWith(ownerRepo) || c.includes('abcdef12'))).toEqual([]);
    expect(fs.existsSync(ownerRepo)).toBe(false);
  });

  test('4. scripts/drill.py passes end-to-end offline against cli-restic-shim.mjs with all 5 Tier A and 8 Tier B controls', () => {
    const binDir = testDir('bb-shim-bin');
    const resticBin = path.join(binDir, 'restic');
    fs.symlinkSync(SHIM_MJS, resticBin);
    const res = spawnSync('python3', [DRILL_PY], {
      cwd: REPO,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: binDir + path.delimiter + (process.env.PATH || '/usr/bin:/bin'),
      },
      timeout: 60_000,
    });
    expect(res.status, res.stderr + '\n' + res.stdout).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.ok).toBe(true);
    expect(out.skill).toBe('brain-backup');
    expect(out.record_id).toBe('brain-snap-v1');
    expect(out.sqlite_mode_verified).toContain('DELETE');
    expect(out.happy_path.verified).toBe(true);
    expect(out.happy_path.git_verified).toEqual({ staged_new: true, staged_edit: true, partially_staged: true, unstaged_binary: true, untracked: true });
    expect(out.tier_a_controls.map((c) => c.control)).toEqual([
      'wrong_snapshot',
      'refuse_latest',
      'tampered_tree_sha256',
      'missing_restic_pack',
      'occupied_target',
    ]);
    expect(out.tier_a_controls.every((c) => c.passed === true)).toBe(true);
    expect(out.tier_b_controls.map((c) => c.control)).toEqual([
      'missing_attachment_blob',
      'delivery_hold_tamper',
      'attachment_hash_tamper',
      'privacy_owner_to_guest_leak',
      'stale_recall_tamper',
      'sqlite_btree_corruption',
      'sqlite_header_corruption',
      'symlink_escape',
    ]);
    expect(out.tier_b_controls.every((c) => c.passed === true)).toBe(true);
  });

  test('5. scripts/drill.py enforces CAP6 structured error contract on invalid flags and missing restic', () => {
    const badFlag = spawnSync('python3', [DRILL_PY, '--bogus-flag'], { cwd: REPO, encoding: 'utf8' });
    expect(badFlag.status).toBe(2);
    const badLines = badFlag.stderr.trim().split(/\r?\n/);
    const badJson = JSON.parse(badLines[badLines.length - 1]);
    expect(badJson).toMatchObject({
      ok: false,
      code: 'BRAIN_BACKUP_DRILL_USAGE',
      docs: 'skills/brain-backup/SKILL.md#executable-cold-restore-drill',
    });
    expect(typeof badJson.fix).toBe('string');
    expect(badJson.recovery).toMatchObject({ side_effects: 'none', temp_dir_retained: false });

    // Empty dir without restic on PATH (only python3/node/git unavailable or restic absent)
    const noResticDir = testDir('bb-no-restic');
    const pyPath = spawnSync('which', ['python3'], { encoding: 'utf8' }).stdout.trim();
    const nodePath = spawnSync('which', ['node'], { encoding: 'utf8' }).stdout.trim();
    const gitPath = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
    if (nodePath) fs.symlinkSync(nodePath, path.join(noResticDir, 'node'));
    if (gitPath) fs.symlinkSync(gitPath, path.join(noResticDir, 'git'));
    const depErr = spawnSync(pyPath || 'python3', [DRILL_PY], {
      cwd: REPO,
      encoding: 'utf8',
      env: { PATH: noResticDir, HOME: noResticDir, TMPDIR: noResticDir },
    });
    expect(depErr.status).toBe(2);
    const depLines = depErr.stderr.trim().split(/\r?\n/);
    const depJson = JSON.parse(depLines[depLines.length - 1]);
    expect(depJson.code).toBe('BRAIN_BACKUP_DRILL_DEP_MISSING');
    expect(depJson.context.missing).toContain('restic');
    expect(depJson.docs).toBe('skills/brain-backup/SKILL.md#executable-cold-restore-drill');
  });

  test('6. dedicated .github/workflows/brain-backup-drill.yml pins restic SHA-256 and runs offline under unshare --net', () => {
    const wf = fs.readFileSync(path.join(REPO, '.github/workflows/brain-backup-drill.yml'), 'utf8');
    expect(wf).toContain('sha256sum -c');
    expect(wf).toContain('sudo unshare --net');
    expect(wf).toContain('github.event.pull_request.head.repo.full_name == github.repository');
    expect(wf).toContain('skills/brain-backup/**');
    expect(wf).toContain('python3 skills/brain-backup/scripts/drill.py');
    const skillsWf = fs.readFileSync(path.join(REPO, '.github/workflows/skills.yml'), 'utf8');
    expect(skillsWf).not.toContain('restic');
  });

  test('7. @gskills/core offline resolver routes positives to brain-backup, preserves neighbor decoys, and returns [] on casual nulls', async () => {
    const root = testDir('bb-routing-eval');
    const standaloneDir = path.join(root, 'standalone');
    const fullDir = path.join(root, 'full');
    fs.mkdirSync(standaloneDir, { recursive: true });
    fs.mkdirSync(fullDir, { recursive: true });

    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
    for (const slug of Object.keys(modes)) {
      fs.cpSync(path.join(REPO, 'skills', slug), path.join(fullDir, slug), { recursive: true });
      if (modes[slug].brain_mode !== 'required') {
        fs.cpSync(path.join(REPO, 'skills', slug), path.join(standaloneDir, slug), { recursive: true });
      }
    }

    const stateRoot = path.join(root, 'state');
    fs.mkdirSync(stateRoot, { recursive: true });
    const runtime = {
      hostId: 'gskills',
      hostVersion: '1.0.0',
      rebuildCommandPrefix: ['gskills'],
      allowedRebuildPrefixes: ['gskills'],
      paths: {
        stateRoot,
        configFile: path.join(stateRoot, 'config.json'),
        claudeUserSettings: path.join(root, '.claude', 'settings.json'),
        claudeManagedSettings: [],
        claudeUserSkillsDir: path.join(root, '.claude', 'skills'),
        codexHooksFile: path.join(root, '.codex', 'hooks.json'),
        codexConfigFile: path.join(root, '.codex', 'config.toml'),
        codexManagedHooks: [],
      },
    };
    await buildSkillIndex({ catalog: 'bb-standalone', harness: 'codex', dirs: [standaloneDir] }, { runtime });
    await buildSkillIndex({ catalog: 'bb-full', harness: 'codex', dirs: [fullDir] }, { runtime });
    expect((await catalogStatus('bb-standalone', { runtime })).receipt.skill_count).toBe(138);
    expect((await catalogStatus('bb-full', { runtime })).receipt.skill_count).toBe(183);

    const rows = fs
      .readFileSync(path.join(SKILL_DIR, 'routing-eval.jsonl'), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith('//'))
      .map((l) => JSON.parse(l));

    const positives = rows.filter((r) => r.expected_skill === 'brain-backup');
    const neighbors = rows.filter((r) => r.expected_skill && r.expected_skill !== 'brain-backup');
    const nulls = rows.filter((r) => r.expected_skill === null);

    let posHits = 0;
    for (const row of positives) {
      const { output } = await resolveSkills({ message: row.intent, harness: 'codex' }, { runtime, catalogs: ['bb-standalone'], router: false });
      const ids = output.suggestions.map((s) => s.id);
      if (ids.includes('brain-backup')) posHits++;
    }
    expect(posHits).toBe(positives.length);

    for (const row of neighbors) {
      const { output } = await resolveSkills({ message: row.intent, harness: 'codex' }, { runtime, catalogs: ['bb-full'], router: false });
      const ids = output.suggestions.map((s) => s.id);
      expect(ids[0], row.intent + ' -> ' + JSON.stringify(ids)).not.toBe('brain-backup');
      expect(ids, row.intent).toContain(row.expected_skill);
    }

    for (const row of nulls) {
      const { output } = await resolveSkills({ message: row.intent, harness: 'codex' }, { runtime, catalogs: ['bb-full'], router: false });
      const ids = output.suggestions.map((s) => s.id);
      expect(ids, row.intent).not.toContain('brain-backup');
    }

    // A default standalone install leaves out the opt-in sets.
    const { sets } = JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8'));
    const installedDir = path.join(root, 'installed');
    for (const set of Object.values(sets)) {
      if (set.opt_in_only) continue;
      for (const slug of set.skills) if (modes[slug].brain_mode !== 'required') fs.cpSync(path.join(standaloneDir, slug), path.join(installedDir, slug), { recursive: true });
    }
    for (const harness of ['openclaw', 'claude-code', 'codex']) {
      for (const [name, dir] of [['installed', installedDir], ['full', fullDir]]) {
        const catalog = 'bb-' + name + '-' + harness;
        await buildSkillIndex({ catalog, harness, dirs: [dir] }, { runtime });
        const suggest = async (message) => (await resolveSkills({ message, harness }, { runtime, catalogs: [catalog], router: false })).output.suggestions.map((s) => s.id);
        for (const said of ['Back up my agent', 'make a backup of my agent', 'back my agent up', 'can you back up my agent?']) expect((await suggest(said))[0], said + ' in ' + catalog).toBe('brain-backup');
        for (const said of ['back up my photos', 'back up this database', 'back me up in this argument', 'send it back to my agent']) expect(await suggest(said), said + ' in ' + catalog).not.toContain('brain-backup');
        expect((await suggest('Restore my agent'))[0], catalog).toBe('brain-restore');
      }
    }
  });
});
