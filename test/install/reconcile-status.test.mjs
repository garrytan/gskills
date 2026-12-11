import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { classifyCopies } from '../../lib/install/merge-core.mjs';
import { buildManifest, dirSource, manifestText } from '../../lib/install/manifest.mjs';
import { reconcileStatus } from '../../lib/install/reconcile-status.mjs';
import { proposeSkill } from '../../lib/install/propose.mjs';
import { hashTree, treeDigest } from '../../lib/install/util.mjs';
import { gskillsPaths, sha256 } from '../../lib/install/util.mjs';
import { makeSource, REPO, run, testDir } from './helpers.mjs';

function makeReconcileEnv(root) {
  const home = path.join(root, 'home');
  const gskillsHome = path.join(root, 'gskills-home');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(gskillsHome, { recursive: true });
  const env = { ...process.env, HOME: home, GSKILLS_HOME: gskillsHome };
  const paths = gskillsPaths(env);

  const srcDir = makeSource(root, 'skills-v1', { name: 'reconcile-src' });
  fs.mkdirSync(path.join(paths.app, 'skills'), { recursive: true });
  fs.mkdirSync(paths.skills, { recursive: true });
  fs.mkdirSync(paths.config, { recursive: true });
  fs.cpSync(path.join(srcDir, 'skills'), path.join(paths.app, 'skills'), { recursive: true });
  fs.cpSync(path.join(srcDir, 'skills'), paths.skills, { recursive: true });

  const manifestObj = buildManifest(dirSource(srcDir), { commit: '2222222222222222222222222222222222222222', tag: 'v1.0.0' });
  const manifestRaw = manifestText(manifestObj);
  fs.writeFileSync(paths.manifest, manifestRaw);

  const skillDigests = {};
  for (const s of manifestObj.skills) skillDigests[s.name] = s.distribution_digest;
  fs.writeFileSync(paths.state, JSON.stringify({ schema_version: 1, skills: skillDigests, harnesses: {} }, null, 2) + '\n');
  fs.writeFileSync(paths.receipt, JSON.stringify({
    schema_version: 1,
    id: 'reconcile-test-1',
    source: { kind: 'checkout', origin: srcDir, tag: 'v1.0.0', commit: manifestObj.commit, manifest_sha256: sha256(manifestRaw) },
    skills: skillDigests,
  }, null, 2) + '\n');
  return { env, paths, manifest: manifestObj, skillDigests };
}

describe('classifyCopies & gskills reconcile status (write-free 3-root divergence scan)', () => {
  test('fresh install reports 0 identical_shadow (NEVER classifies $GSKILLS_HOME/skills/<slug> or managed symlinks as shadows)', () => {
    const root = testDir('reconcile-fresh');
    const { env, paths } = makeReconcileEnv(root);

    // Wire a managed symlink in ~/.claude/skills pointing to $GSKILLS_HOME/skills/<slug>
    const claudeSkills = path.join(paths.claude, 'skills');
    fs.mkdirSync(claudeSkills, { recursive: true });
    fs.symlinkSync(
      path.join(paths.skills, 'fixture-plain-helper'),
      path.join(claudeSkills, 'fixture-plain-helper'),
    );

    const report = reconcileStatus({ paths, env });
    expect(report.read_only).toBe(true);
    expect(report.counts.identical_shadow).toBe(0);
    expect(report.counts.local_ahead).toBe(0);
    expect(report.counts.upstream_ahead).toBe(0);
    expect(report.counts.diverged).toBe(0);
    expect(report.counts.local_only).toBe(0);
    expect(report.counts.locked_upstream).toBe(0);
    expect(report.counts.clean).toBeGreaterThan(0);
    expect(report.proposable).toEqual([]);
  });

  test('classifies all 6 divergence states across Root 1, Root 2, and Root 3 and feeds local_ahead into gskills propose', async () => {
    const root = testDir('reconcile-6states');
    const { env, paths } = makeReconcileEnv(root);

    // 1. identical_shadow: real duplicate external directory matching installed winner
    const extRoot = path.join(root, 'workspace-skills');
    fs.mkdirSync(extRoot, { recursive: true });
    fs.cpSync(path.join(paths.skills, 'fixture-plain-helper'), path.join(extRoot, 'fixture-plain-helper'), { recursive: true });

    // 2. local_ahead: edit $GSKILLS_HOME/skills/fixture-plain-helper while Root 3 == base
    fs.appendFileSync(path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md'), '\nLocal edit ahead.\n');
    // Also add an identical external copy matching the edited winner -> identical_shadow!
    const extRoot2 = path.join(root, 'workspace-skills-2');
    fs.mkdirSync(extRoot2, { recursive: true });
    fs.cpSync(path.join(paths.skills, 'fixture-plain-helper'), path.join(extRoot2, 'fixture-plain-helper'), { recursive: true });

    // 3. upstream_ahead: advance Root 3 for a second skill while Root 2 matches state base
    const allSlugs = fs.readdirSync(paths.skills).filter((s) => fs.existsSync(path.join(paths.skills, s, 'SKILL.md'))).sort();
    const skillB = allSlugs.find((s) => s !== 'fixture-plain-helper');
    expect(skillB).toBeDefined();
    fs.appendFileSync(path.join(paths.app, 'skills', skillB, 'SKILL.md'), '\nUpstream release update.\n');

    // 4. diverged: advance BOTH Root 2 and Root 3 past base on a third skill
    const skillC = allSlugs.find((s) => s !== 'fixture-plain-helper' && s !== skillB);
    expect(skillC).toBeDefined();
    fs.appendFileSync(path.join(paths.skills, skillC, 'SKILL.md'), '\nLocal branch edit.\n');
    fs.appendFileSync(path.join(paths.app, 'skills', skillC, 'SKILL.md'), '\nUpstream branch edit.\n');

    // 5. local_only: custom skill present in Root 2 but absent in Root 3
    const customDir = path.join(paths.skills, 'custom-local-only');
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(path.join(customDir, 'SKILL.md'), '---\nname: custom-local-only\ndescription: Custom local skill.\n---\n\n# Custom\n');

    // 6. locked_upstream: modified skill listed in locked-upstream-skills.json
    const lockedSlug = 'academic-verify';
    fs.mkdirSync(path.join(paths.app, 'skills', lockedSlug), { recursive: true });
    fs.mkdirSync(path.join(paths.skills, lockedSlug), { recursive: true });
    const baseLockedMd = '---\nname: academic-verify\ndescription: Locked skill.\n---\n\n# Locked\n';
    fs.writeFileSync(path.join(paths.app, 'skills', lockedSlug, 'SKILL.md'), baseLockedMd);
    fs.writeFileSync(path.join(paths.skills, lockedSlug, 'SKILL.md'), baseLockedMd + '\nEdited locally.\n');

    // Root 1 workshop copy
    const workshopDir = path.join(paths.gskills, 'workshop', 'fixture-plain-helper');
    fs.mkdirSync(workshopDir, { recursive: true });
    fs.cpSync(path.join(paths.skills, 'fixture-plain-helper'), workshopDir, { recursive: true });
    fs.appendFileSync(path.join(workshopDir, 'SKILL.md'), '\nWorkshop experiment.\n');

    const report = reconcileStatus({ paths, env, extraRoots: [extRoot, extRoot2] });
    expect(report.counts.identical_shadow).toBeGreaterThanOrEqual(1);
    expect(report.counts.local_ahead).toBeGreaterThanOrEqual(2); // installed + workshop
    expect(report.counts.upstream_ahead).toBe(1);
    expect(report.counts.diverged).toBeGreaterThanOrEqual(1);
    expect(report.counts.local_only).toBe(1);
    expect(report.counts.locked_upstream).toBe(1);

    // Proposable list directly suggests gskills propose for local_ahead/diverged and NEVER locked_upstream!
    expect(report.proposable.some((p) => p.skill === 'fixture-plain-helper' && p.suggested_command.includes('propose fixture-plain-helper'))).toBe(true);
    expect(report.proposable.some((p) => p.skill === 'fixture-plain-helper' && p.suggested_command.includes('--from workshop'))).toBe(true);
    expect(report.proposable.some((p) => p.skill === lockedSlug)).toBe(false);

    // Symlinked external skill pointing OUTSIDE managed roots MUST be detected & classified (not dropped)!
    const externalTarget = path.join(root, 'external-real-skill');
    fs.cpSync(path.join(paths.app, 'skills', 'fixture-plain-helper'), externalTarget, { recursive: true });
    fs.appendFileSync(path.join(externalTarget, 'SKILL.md'), '\nIndependent edit via external symlink.\n');
    const claudeSkills = path.join(paths.claude, 'skills');
    fs.mkdirSync(claudeSkills, { recursive: true });
    const symlinkCopy = path.join(claudeSkills, 'fixture-plain-helper');
    fs.symlinkSync(externalTarget, symlinkCopy);
    const reportWithSymlink = reconcileStatus({ paths, env });
    const symSkill = reportWithSymlink.skills.find((s) => s.skill === 'fixture-plain-helper');
    const symEntry = symSkill?.copies.find((c) => c.dir === symlinkCopy);
    expect(symEntry).toBeDefined();
    expect(symEntry?.root_kind).toBe('claude-code');
    expect(symEntry?.state).toBe('local_ahead');
    const symProp = reportWithSymlink.proposable.find((p) => p.dir === symlinkCopy);
    expect(symProp).toBeDefined();
    expect(symProp?.resolved_dir).toBe(fs.realpathSync(externalTarget));
    expect(symProp?.suggested_command).toContain(fs.realpathSync(externalTarget));
    // Verify the suggested --from resolved_dir actually works in proposeSkill (never a symlink dead-end)!
    const draftFromSym = await proposeSkill('fixture-plain-helper', { paths, env, from: symProp.resolved_dir });
    expect(draftFromSym.ok).toBe(true);
    expect(draftFromSym.status).toBe('draft');

    // Direct classifyCopies check: primary installed copy is NEVER identical_shadow
    const cls = classifyCopies('fixture-plain-helper', { gskills: paths.gskills });
    expect(cls.ok).toBe(true);
    expect(cls.primary_state).toBe('local_ahead');
    expect(cls.copies.find((c) => c.is_primary)?.state).not.toBe('identical_shadow');
  });

  test('is strictly write-free with $GSKILLS_HOME mounted read-only (0555) and preserves OpenClaw read-only boundary', () => {
    const root = testDir('reconcile-ro');
    const { env, paths } = makeReconcileEnv(root);

    // Create OpenClaw host-roots.json + openclaw.json + soak marker
    const ocDir = path.join(root, 'openclaw-workspace', 'skills');
    fs.mkdirSync(ocDir, { recursive: true });
    fs.cpSync(path.join(paths.skills, 'fixture-plain-helper'), path.join(ocDir, 'fixture-plain-helper'), { recursive: true });
    const ocConfig = path.join(root, 'openclaw.json');
    fs.writeFileSync(ocConfig, JSON.stringify({ level: 1, soak: true }) + '\n');
    const ocConfigBefore = fs.readFileSync(ocConfig, 'utf8');

    fs.mkdirSync(path.join(paths.gskills, 'private'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(paths.gskills, 'private', 'host-roots.json'),
      JSON.stringify({ roots: [{ label: 'oc-agent', path: ocDir }] }) + '\n',
    );

    // Recursively chmod $GSKILLS_HOME read-only (no write bits anywhere!)
    const chmodTree = (dir, dirMode, fileMode) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          chmodTree(full, dirMode, fileMode);
          fs.chmodSync(full, dirMode);
        } else if (e.isFile()) {
          fs.chmodSync(full, fileMode);
        }
      }
      fs.chmodSync(dir, dirMode);
    };

    chmodTree(paths.gskills, 0o555, 0o444);
    try {
      const r = run(process.execPath, [path.join(REPO, 'lib', 'install', 'cli.mjs'), 'reconcile', 'status', '--json'], env);
      expect(r.status, r.stderr).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.read_only).toBe(true);
      expect(out.counts.identical_shadow).toBe(1);
      expect(out.openclaw_read_only_notices.length).toBe(1);
      expect(fs.existsSync(paths.traces)).toBe(false);
      expect(fs.readFileSync(ocConfig, 'utf8')).toBe(ocConfigBefore);

      // Unexpected error on read-only home emits GSKILLS_RECONCILE_UNEXPECTED to stderr/JSON ONLY (zero trace files written!)
      const badReg = path.join(root, 'bad-locked.json');
      fs.writeFileSync(badReg, '{ invalid json');
      const rErr = run(process.execPath, [path.join(REPO, 'lib', 'install', 'cli.mjs'), 'reconcile', 'status', '--locked-skills-file', badReg, '--json'], env);
      expect(rErr.status).toBe(1);
      const errObj = JSON.parse(rErr.stderr.trim().split('\n').pop());
      expect(errObj.error.code).toBe('GSKILLS_RECONCILE_UNEXPECTED');
      expect(errObj.error.code).not.toBe('GSKILLS_UNEXPECTED');
      expect(errObj.error.trace).toBeUndefined();
      expect(fs.existsSync(paths.traces)).toBe(false);
    } finally {
      chmodTree(paths.gskills, 0o755, 0o644);
    }
  });

  test('reads real installer object-shaped state.skills[name].digest to classify upstream_ahead accurately', () => {
    const root = testDir('reconcile-state-obj');
    const gskills = path.join(root, '.gskills');
    const env = { ...process.env, HOME: root, GSKILLS_HOME: gskills, PATH: process.env.PATH };
    const paths = gskillsPaths(env);
    const oldBody = '---\nname: fixture-plain-helper\ndescription: old\n---\n# Old\n';
    const newBody = '---\nname: fixture-plain-helper\ndescription: new\n---\n# New upstream\n';
    fs.mkdirSync(path.join(paths.skills, 'fixture-plain-helper'), { recursive: true });
    fs.writeFileSync(path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md'), oldBody);
    fs.mkdirSync(path.join(paths.app, 'skills', 'fixture-plain-helper'), { recursive: true });
    fs.writeFileSync(path.join(paths.app, 'skills', 'fixture-plain-helper', 'SKILL.md'), newBody);
    const oldDigest = treeDigest(hashTree(path.join(paths.skills, 'fixture-plain-helper'), { markLinks: true }));
    const newDigest = treeDigest(hashTree(path.join(paths.app, 'skills', 'fixture-plain-helper'), { markLinks: true }));
    fs.writeFileSync(paths.manifest, JSON.stringify({
      schema_version: 1,
      skills: [{ name: 'fixture-plain-helper', distribution_digest: newDigest }],
    }));
    fs.writeFileSync(paths.state, JSON.stringify({
      skills: { 'fixture-plain-helper': { digest: oldDigest, proactive: false, line: 'old' } },
    }));
    const rep = reconcileStatus({ paths, env, hostDirs: [] });
    const entry = rep.skills.find((s) => s.skill === 'fixture-plain-helper');
    expect(entry?.base_source).toBe('state');
    expect(entry?.copies[0]?.state).toBe('upstream_ahead');
    expect(entry?.copies[0]?.proposable).toBe(false);
    expect(rep.proposable).toHaveLength(0);
  });

  test('honors state.skills[name].base (including explicitly unknown null base) matching mine.mjs baseOf', () => {
    const root = testDir('reconcile-state-base');
    const gskills = path.join(root, '.gskills');
    const env = { ...process.env, HOME: root, GSKILLS_HOME: gskills, PATH: process.env.PATH };
    const paths = gskillsPaths(env);
    const v1 = '---\nname: fixture-plain-helper\ndescription: v1\n---\n# V1\n';
    const v2Upstream = '---\nname: fixture-plain-helper\ndescription: v2\n---\n# V2 upstream\n';
    const v1LocalEdit = '---\nname: fixture-plain-helper\ndescription: v1\n---\n# V1 local edit\n';
    const tmpV1 = path.join(root, 'v1-ref');
    fs.mkdirSync(tmpV1, { recursive: true });
    fs.writeFileSync(path.join(tmpV1, 'SKILL.md'), v1);
    const dV1 = treeDigest(hashTree(tmpV1, { markLinks: true }));

    fs.mkdirSync(path.join(paths.skills, 'fixture-plain-helper'), { recursive: true });
    fs.writeFileSync(path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md'), v1LocalEdit);
    fs.mkdirSync(path.join(paths.app, 'skills', 'fixture-plain-helper'), { recursive: true });
    fs.writeFileSync(path.join(paths.app, 'skills', 'fixture-plain-helper', 'SKILL.md'), v2Upstream);
    const dUp = treeDigest(hashTree(path.join(paths.app, 'skills', 'fixture-plain-helper'), { markLinks: true }));
    fs.writeFileSync(paths.manifest, JSON.stringify({
      schema_version: 1,
      skills: [{ name: 'fixture-plain-helper', distribution_digest: dUp }],
    }));

    fs.writeFileSync(paths.state, JSON.stringify({
      skills: { 'fixture-plain-helper': { digest: dUp, base: dV1, proactive: false, line: 'v2' } },
    }));
    const repExplicit = reconcileStatus({ paths, env, hostDirs: [] });
    const e1 = repExplicit.skills.find((s) => s.skill === 'fixture-plain-helper');
    expect(e1?.base_digest).toBe(dV1);
    expect(e1?.base_source).toBe('state-base');
    expect(e1?.copies[0]?.state).toBe('diverged');

    fs.writeFileSync(paths.state, JSON.stringify({
      skills: { 'fixture-plain-helper': { digest: dUp, base: null, proactive: false, line: 'v2' } },
    }));
    const repNull = reconcileStatus({ paths, env, hostDirs: [] });
    const e2 = repNull.skills.find((s) => s.skill === 'fixture-plain-helper');
    expect(e2?.base_digest).toBeNull();
    expect(e2?.base_source).toBeNull();
  });

  test('excludes .git directory and worktree pointer files in external checkouts to align reconcile status with propose', async () => {
    const root = testDir('reconcile-external-git-exclusion');
    const { env, paths } = makeReconcileEnv(root);
    const upstreamDir = path.join(paths.app, 'skills', 'fixture-plain-helper');

    // 1. Unmodified external checkout with .git/ directory must classify as identical_shadow (not false local_ahead)
    const extGitRoot = path.join(root, 'ext-git-checkout');
    const extGitSkill = path.join(extGitRoot, 'fixture-plain-helper');
    fs.mkdirSync(extGitSkill, { recursive: true });
    fs.cpSync(upstreamDir, extGitSkill, { recursive: true });
    fs.mkdirSync(path.join(extGitSkill, '.git', 'objects'), { recursive: true });
    fs.writeFileSync(path.join(extGitSkill, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(extGitSkill, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n');

    // 2. Unmodified external git worktree with a regular .git file also classifies as identical_shadow
    const extWorktreeRoot = path.join(root, 'ext-git-worktree');
    const extWorktreeSkill = path.join(extWorktreeRoot, 'fixture-plain-helper');
    fs.mkdirSync(extWorktreeSkill, { recursive: true });
    fs.cpSync(upstreamDir, extWorktreeSkill, { recursive: true });
    fs.writeFileSync(path.join(extWorktreeSkill, '.git'), 'gitdir: /tmp/fake-repo/.git/worktrees/wt1\n');

    const repClean = reconcileStatus({ paths, env, hostDirs: [], extraRoots: [extGitRoot, extWorktreeRoot] });
    const skillRep = repClean.skills.find((s) => s.skill === 'fixture-plain-helper');
    const gitCopy = skillRep?.copies.find((c) => c.dir === extGitSkill);
    const wtCopy = skillRep?.copies.find((c) => c.dir === extWorktreeSkill);
    expect(gitCopy?.state).toBe('identical_shadow');
    expect(gitCopy?.proposable).toBe(false);
    expect(wtCopy?.state).toBe('identical_shadow');
    expect(wtCopy?.proposable).toBe(false);
    expect(repClean.proposable.some((p) => p.dir === extGitSkill || p.dir === extWorktreeSkill)).toBe(false);

    // 3. Edited external git checkout classifies as local_ahead and proposes cleanly (never GSKILLS_PROPOSE_NO_CHANGES)
    fs.appendFileSync(path.join(extGitSkill, 'SKILL.md'), '\nAdded git-checkout improvement.\n');
    const repEdited = reconcileStatus({ paths, env, hostDirs: [], extraRoots: [extGitRoot] });
    const editedCopy = repEdited.skills.find((s) => s.skill === 'fixture-plain-helper')?.copies.find((c) => c.dir === extGitSkill);
    expect(editedCopy?.state).toBe('local_ahead');
    expect(editedCopy?.proposable).toBe(true);
    const draft = await proposeSkill('fixture-plain-helper', { paths, env, from: extGitSkill });
    expect(draft.ok).toBe(true);
    expect(draft.status).toBe('draft');
  });
});
