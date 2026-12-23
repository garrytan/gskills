import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { reportError, scrubErrorText } from '../../lib/install/errors.mjs';
import { FOLDER_HOST_DIGEST_V2, folderInventoryDigest } from '../../lib/install/folder-host.mjs';
import { writeJournal } from '../../lib/install/journal.mjs';
import { GBRAIN_ISSUES_URL, LOCKED_UPSTREAM_GBRAIN_SKILLS } from '../../lib/install/locked-upstream.mjs';
import { buildManifest, dirSource } from '../../lib/install/manifest.mjs';
import { gskillsTreeDigest } from '../../lib/install/merge-core.mjs';
import { doctor } from '../../lib/install/receipt.mjs';
import { evaluateDiffability, MAX_EXTRA_DIR_NODES, readSkillSnapshot, reconcileCommand, reconcileStatus, verifyInstallCoherence } from '../../lib/install/reconcile-status.mjs';
import { parseTolerantJson5 } from '../../lib/install/sync-discovery.mjs';
import { EXCLUDED_REPO_SKILL_DIRS, gskillsPaths, sha256, writeJson } from '../../lib/install/util.mjs';
import { git, gskills, install, isolatedPath, jsonError, makeFakeGbrainShim, makeLinkedEnv, makeSource, REPO, testDir } from './helpers.mjs';

setDefaultTimeout(300_000);

const digestOf = (d) => readSkillSnapshot(d).digest;

function statTree(rootDir, skip = '', out = []) {
  const walk = (cur) => {
    const lst = fs.lstatSync(cur, { bigint: true, throwIfNoEntry: false }), rel = path.relative(rootDir, cur) || '.';
    if (!lst || (skip && (rel === skip || rel.startsWith(skip + '/')))) return;
    if (lst.isSymbolicLink()) out.push(rel + '|L|' + fs.readlinkSync(cur));
    else if (lst.isFile()) out.push(rel + '|F|' + Number(lst.mode & 0o777n) + '|' + lst.size + '|' + lst.mtimeNs + '|' + sha256(fs.readFileSync(cur)));
    else if (lst.isDirectory()) { out.push(rel + '|D|' + Number(lst.mode & 0o777n)); for (const n of fs.readdirSync(cur).sort()) walk(path.join(cur, n)); }
  };
  walk(rootDir); return out;
}
function freezeWritable(dir, saved = []) {
  const lst = fs.lstatSync(dir, { throwIfNoEntry: false }); if (!lst || lst.isSymbolicLink()) return saved;
  const orig = lst.mode & 0o777; saved.push([dir, orig]);
  if (lst.isDirectory()) { for (const n of fs.readdirSync(dir)) freezeWritable(path.join(dir, n), saved); fs.chmodSync(dir, orig & ~0o222); } else if (lst.isFile()) fs.chmodSync(dir, orig & ~0o222);
  return saved;
}
const restoreModes = (saved) => { for (const [p, m] of saved) try { fs.chmodSync(p, m); } catch {} };
function setupInstall(label, extraShims = {}) {
  const root = testDir(label), src = makeSource(root, 'skills-v1'), gbShim = makeFakeGbrainShim(root, { extraScripts: { codex: 'echo "codex-cli 0.40.0"', ...extraShims } });
  const env = makeLinkedEnv(root, { PATH: isolatedPath([gbShim]) }), r = install(src, ['--harness', 'codex', '--yes', '--no-schedule'], env);
  expect(r.status, r.out).toBe(0); return { root, src, env, paths: gskillsPaths(env) };
}
const writeSkill = (dir, slug, body = 'Step one.\n', fmName = slug) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + fmName + '\ndescription: "Test skill."\n---\n\n' + body); };

describe('Slice 1: digest parity, gskillsTreeDigest lock, and locked-upstream parity', () => {
  test('100% distribution_digest parity across all shipped skills (0 exceeds_size_caps) plus .git/evals/.DS_Store invariance', () => {
    const manifest = buildManifest(dirSource(REPO), { inventory: false });
    expect(manifest.skills.length).toBeGreaterThanOrEqual(174);
    let over48k = 0;
    for (const s of manifest.skills) {
      const snap = readSkillSnapshot(path.join(REPO, 'skills', s.name), { excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS });
      expect(snap.ok, s.name + ': ' + snap.reason).toBe(true); expect(snap.exceeds_size_caps, s.name).toBe(false); expect(snap.digest, s.name).toBe(s.distribution_digest);
      if (Object.values(snap.files).some((f) => f.bytes > 48 * 1024)) over48k++;
    }
    expect(over48k).toBeGreaterThanOrEqual(11);
    const clean = path.join(testDir('digest-inv'), 'sample'); writeSkill(clean, 'sample');
    const baseDig = digestOf(clean), treeBefore = gskillsTreeDigest(clean);
    fs.mkdirSync(path.join(clean, 'evals'), { recursive: true }); fs.writeFileSync(path.join(clean, 'evals', 'check.mjs'), 'export default 1;\n');
    fs.writeFileSync(path.join(clean, '.DS_Store'), 'junk');
    expect(readSkillSnapshot(clean, { excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS }).digest).toBe(baseDig);
    expect(digestOf(clean)).not.toBe(baseDig); // User copies always hash evals/
    fs.rmSync(path.join(clean, 'evals'), { recursive: true, force: true });
    fs.mkdirSync(path.join(clean, '.git'), { recursive: true }); fs.writeFileSync(path.join(clean, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    expect(digestOf(clean)).toBe(baseDig);
    const treeWithGit = gskillsTreeDigest(clean); expect(treeWithGit).not.toBe(treeBefore);
    fs.writeFileSync(path.join(clean, '.git', 'HEAD'), 'ref: refs/heads/other\n'); expect(gskillsTreeDigest(clean)).not.toBe(treeWithGit);
    fs.rmSync(path.join(clean, '.git'), { recursive: true, force: true }); fs.writeFileSync(path.join(clean, '.git'), 'gitdir: /nowhere\n'); expect(digestOf(clean)).toBe(baseDig);
    fs.rmSync(path.join(clean, '.git')); fs.symlinkSync(path.join(clean, 'SKILL.md'), path.join(clean, '.git'));
    expect(readSkillSnapshot(clean)).toMatchObject({ ok: false, reason: 'contains_symlink' });
  });

  test('locked-upstream.mjs matches coverage/gbrain-skills.json 25/25', () => {
    const doc = JSON.parse(fs.readFileSync(path.join(REPO, 'coverage', 'gbrain-skills.json'), 'utf8'));
    const expected = Object.entries(doc.skills).filter(([, v]) => v.disposition === 'move' && v.maintained_in !== 'gskills').map(([k]) => k).sort();
    expect(expected.length).toBe(25);
    expect([...LOCKED_UPSTREAM_GBRAIN_SKILLS]).toEqual(expected);
  });
});

describe('Slice 1: zero-write, zero-subprocess, FIFO O_NONBLOCK, and stale scan guard', () => {
  test('zero filesystem writes under chmod a-w across exit 0/2/4/--diff/human output and zero openclaw spawns', () => {
    const ocLog = path.join(testDir('oc-log'), 'openclaw.calls'), { root, env, paths } = setupInstall('ro-proof', { openclaw: 'echo "$*" >> ' + JSON.stringify(ocLog) + '\nexit 0' }), slug = 'fixture-plain-helper';
    fs.appendFileSync(path.join(paths.skills, slug, 'SKILL.md'), '\nLocal improvement.\n');
    const ocState = path.join(root, 'oc-state'); fs.mkdirSync(path.join(ocState, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(ocState, 'openclaw.json'), '{ skills: { load: { extraDirs: ["relative/bad"] } } }\n');
    const st = JSON.parse(fs.readFileSync(paths.state, 'utf8')); st.harnesses.openclaw = { version: '2026.11.4', state_dir: ocState, config_path: path.join(ocState, 'openclaw.json') }; writeJson(paths.state, st, 0o600);
    const saved = freezeWritable(paths.gskills);
    let beforeG, afterG, beforeH, afterH;
    try {
      beforeG = statTree(paths.gskills); beforeH = statTree(paths.home, '.cache/bun');
      const rPartial = gskills(['reconcile', 'status', '--json'], env);
      expect(rPartial.status, rPartial.out).toBe(4);
      expect(JSON.parse(rPartial.stdout).unread_roots.some((u) => u.reason === 'unresolvable_relative_extra_dir')).toBe(true);
      expect(gskills(['reconcile', 'status'], env).stdout).toContain('local_ahead');
      const rDiff = gskills(['reconcile', 'status', slug, '--diff', '--from', path.join(paths.skills, slug), '--json'], env);
      expect(rDiff.status, rDiff.out).toBe(0);
      expect(JSON.parse(rDiff.stdout).diff).toContain('+Local improvement.');
      expect(jsonError(gskills(['reconcile', 'status', '--bogus', '--json'], env)).code).toBe('GSKILLS_USAGE');
      expect(jsonError(gskills(['reconcile', 'status', '--diff', '--json'], env)).code).toBe('GSKILLS_USAGE');
      expect(gskills(['reconcile', '--help'], env).stdout).toContain('reconcile status');
      afterG = statTree(paths.gskills); afterH = statTree(paths.home, '.cache/bun');
    } finally { restoreModes(saved); }
    expect(afterG).toEqual(beforeG); expect(afterH).toEqual(beforeH);
    expect(fs.existsSync(ocLog)).toBe(false); expect(fs.existsSync(paths.mine)).toBe(false);
  });

  test('FIFO O_NONBLOCK (<1s incl. receipt & git ref), >2 MiB cap, symlinks, name_mismatch, dangling root, and GSKILLS_RECONCILE_STALE', () => {
    const { root, env, paths } = setupInstall('safety-stale');
    const extraRoot = path.join(root, 'extra');
    fs.mkdirSync(extraRoot, { recursive: true });
    const fifoSkill = path.join(extraRoot, 'fifo-skill'); writeSkill(fifoSkill, 'fifo-skill');
    expect(spawnSync('mkfifo', [path.join(fifoSkill, 'pipe.fifo')]).status).toBe(0);
    const t0 = Date.now(), snapFifo = readSkillSnapshot(fifoSkill);
    expect(Date.now() - t0).toBeLessThan(1000); // gstack-timing-ok: O_NONBLOCK FIFO must fail non-blockingly under 1s
    expect(snapFifo).toMatchObject({ ok: false, reason: 'special_entry' });
    const bigSkill = path.join(extraRoot, 'big-skill'); writeSkill(bigSkill, 'big-skill'); fs.writeFileSync(path.join(bigSkill, 'huge.txt'), Buffer.alloc(2 * 1024 * 1024 + 16, 0x61));
    const nestedSym = path.join(extraRoot, 'nested-sym'); writeSkill(nestedSym, 'nested-sym'); fs.symlinkSync(path.join(nestedSym, 'SKILL.md'), path.join(nestedSym, 'link.md'));
    fs.symlinkSync(path.join(root, 'does-not-exist'), path.join(extraRoot, 'dangling-sym'));
    const linkedTarget = path.join(root, 'linked-outside', 'linked-skill'); writeSkill(linkedTarget, 'linked-skill'); fs.symlinkSync(linkedTarget, path.join(extraRoot, 'linked-skill'));
    fs.symlinkSync(path.join(paths.skills, 'fixture-plain-helper'), path.join(extraRoot, 'fixture-plain-helper'));
    writeSkill(path.join(extraRoot, 'mismatch-skill'), 'mismatch-skill', 'Body.\n', 'wrong-name');
    const byKey = new Map(reconcileStatus(paths, env, { roots: [extraRoot] }).skills.map((r) => [r.slug + '@' + r.root_kind, r]));
    for (const [k, exp] of [['fifo-skill', 'special_entry'], ['big-skill', 'exceeds_size_caps'], ['nested-sym', 'contains_symlink'], ['dangling-sym', 'root_is_symlink'], ['mismatch-skill', 'name_mismatch']]) expect(byKey.get(k + '@explicit-root')).toMatchObject({ state: 'broken_or_symlinked', non_proposable_reason: exp });
    expect(byKey.get('linked-skill@explicit-root')).toMatchObject({ state: 'untracked_local', root_linked: true }); expect(byKey.has('fixture-plain-helper@explicit-root')).toBe(false);
    // Cross-skill symlink surfaces in full scan; dangling ~/.claude/skills root fails exit 4.
    fs.mkdirSync(path.join(paths.claude, 'skills'), { recursive: true });
    fs.symlinkSync(path.join(paths.skills, 'fixture-meeting-prep'), path.join(paths.claude, 'skills', 'fixture-plain-helper'));
    expect(reconcileStatus(paths, env).skills.find((r) => r.slug === 'fixture-plain-helper' && r.root_kind === 'harness-claude')).toMatchObject({ state: 'broken_or_symlinked', non_proposable_reason: 'name_mismatch' });
    fs.rmSync(path.join(paths.claude, 'skills'), { recursive: true, force: true });
    fs.symlinkSync(path.join(root, 'missing-target'), path.join(paths.claude, 'skills'));
    expect(reconcileStatus(paths, env)).toMatchObject({ complete: false, exit_code: 4 });
    fs.rmSync(path.join(paths.claude, 'skills'));
    // Mid-scan manifest mutation -> GSKILLS_RECONCILE_STALE (exit 7, side: none) in both status and --diff modes.
    const origManifest = fs.readFileSync(paths.manifest, 'utf8');
    for (const o of [{}, { skill: 'absent-mid-swap', diff: true }]) {
      let caught = null;
      try { reconcileStatus(paths, env, { ...o, _afterStartHook: () => fs.writeFileSync(paths.manifest, origManifest + ' ') }); } catch (e) { caught = e; }
      expect(caught).toMatchObject({ code: 'GSKILLS_RECONCILE_STALE', exit: 7, side: 'none', context: { complete: false } });
      fs.writeFileSync(paths.manifest, origManifest);
    }
    // FIFO install-receipt.json does not hang inside baseline lookup (<1s, exit 4).
    fs.rmSync(paths.receipt);
    expect(spawnSync('mkfifo', [paths.receipt]).status).toBe(0);
    const tRec = Date.now(), rFifo = reconcileStatus(paths, env);
    expect(Date.now() - tRec).toBeLessThan(1000); // gstack-timing-ok: O_NONBLOCK receipt FIFO must not hang
    expect(rFifo).toMatchObject({ install_coherent: false, exit_code: 4 });
  });
});

describe('Slice 1: 5-point doctor() coherence parity, lock inspection, and 6-state classification', () => {
  test('matches doctor() across all 5 coherence failures, tampered app/skills fail-closed, live lock PID, and never emits <paths.app>/install.mjs --resume', () => {
    const { src, env, paths } = setupInstall('coherence');
    const [snapState, snapReceipt, snapManifest] = [paths.state, paths.receipt, paths.manifest].map((p) => fs.readFileSync(p, 'utf8'));
    const restore = () => {
      fs.rmSync(paths.journal, { force: true }); fs.rmSync(path.join(paths.gskills, 'install.lock'), { force: true });
      fs.writeFileSync(paths.state, snapState); fs.writeFileSync(paths.receipt, snapReceipt); fs.writeFileSync(paths.manifest, snapManifest);
    };

    writeJournal(paths, { schema_version: 1, id: 'j-live', status: 'running', current_step: 'skills', steps: ['runtime'], touched: [] });
    fs.writeFileSync(path.join(paths.gskills, 'install.lock'), String(process.pid) + '\n');
    expect(doctor(paths, env).code).toBe('GSKILLS_PARTIAL_INSTALL');
    expect(verifyInstallCoherence(paths, env)).toMatchObject({ install_coherent: false, coherence_reason: 'install_running_now', retries_safe: 3 });
    fs.writeFileSync(path.join(paths.gskills, 'install.lock'), '99999999\n');
    const staleRes = verifyInstallCoherence(paths, env);
    expect(staleRes).toMatchObject({ install_coherent: false, coherence_reason: 'install_in_progress' });
    expect(staleRes.coherence_next_action).toContain(path.join(src, 'install.mjs'));
    expect(staleRes.coherence_next_action).not.toContain(path.join(paths.app, 'install.mjs'));
    const rBadSrc = JSON.parse(snapReceipt); rBadSrc.source.path = paths.app; fs.writeFileSync(paths.receipt, JSON.stringify(rBadSrc));
    const appFallback = verifyInstallCoherence(paths, env);
    expect(appFallback.coherence_next_action).toContain('rollback --dry-run');
    expect(appFallback.coherence_next_action).not.toContain(path.join(paths.app, 'install.mjs'));

    writeJournal(paths, { schema_version: 1, id: 'j-rb', status: 'running', rollback_phase: 'P2_HOST_OPS', steps: [], touched: [] });
    expect(verifyInstallCoherence(paths, env)).toMatchObject({ install_coherent: false, coherence_reason: 'rollback_in_progress' });
    writeJournal(paths, { schema_version: 1, id: 'j-rbi', status: 'running', rollback_incomplete: true, steps: [], touched: [], unhandled_ops: [{ id: 'op1', kind: 'openclaw_plugin' }] });
    expect(verifyInstallCoherence(paths, env)).toMatchObject({ install_coherent: false, coherence_reason: 'rollback_incomplete' });
    fs.writeFileSync(paths.journal, '{bad-json');
    expect(verifyInstallCoherence(paths, env)).toMatchObject({ install_coherent: false, coherence_reason: 'journal_untrusted' });
    restore(); fs.writeFileSync(paths.state, '{bad');
    expect(doctor(paths, env).code).toBe('GSKILLS_DOCTOR_RECEIPT_UNREADABLE');
    expect(verifyInstallCoherence(paths, env)).toMatchObject({ install_coherent: false, coherence_reason: 'state_unreadable' });
    restore(); const rTamper = JSON.parse(snapReceipt); rTamper.receipt_sha256 = '0'.repeat(64); fs.writeFileSync(paths.receipt, JSON.stringify(rTamper));
    expect(doctor(paths, env).code).toBe('GSKILLS_DOCTOR_RECEIPT_UNREADABLE');
    expect(verifyInstallCoherence(paths, env)).toMatchObject({ install_coherent: false, coherence_reason: 'receipt_seal_invalid' });
    restore(); const sWrong = JSON.parse(snapState); sWrong.receipt_id = 'different-id'; fs.writeFileSync(paths.state, JSON.stringify(sWrong));
    expect(doctor(paths, env).code).toBe('GSKILLS_DOCTOR_WRONG_RELEASE');
    expect(verifyInstallCoherence(paths, env)).toMatchObject({ install_coherent: false, coherence_reason: 'receipt_id_mismatch' });
    restore(); fs.writeFileSync(paths.manifest, '{"schema_version":1,"skills":{}}');
    expect(doctor(paths, env).code).toBe('GSKILLS_DOCTOR_WRONG_RELEASE');
    expect(reconcileStatus(paths, env)).toMatchObject({ install_coherent: false, coherence_reason: 'manifest_mismatch', complete: false, exit_code: 4 });
    // Tampering with app/skills/<slug> fails closed (exit 4, refuses --diff, does not misclassify unmodified copy).
    restore();
    const appSkillMd = path.join(paths.app, 'skills', 'fixture-plain-helper', 'SKILL.md');
    const origAppMd = fs.readFileSync(appSkillMd, 'utf8');
    fs.appendFileSync(appSkillMd, '\nTampered upstream.\n');
    expect(reconcileStatus(paths, env)).toMatchObject({ complete: false, exit_code: 4 });
    expect(reconcileStatus(paths, env, { skill: 'fixture-plain-helper', diff: true })).toMatchObject({ diffable: false, diff_reason: 'upstream_unverified', exit_code: 4 });
    fs.writeFileSync(appSkillMd, origAppMd);
    fs.rmSync(paths.state, { force: true });
    expect(() => verifyInstallCoherence(paths, env)).toThrow(/not installed/i);
  });

  test('classifies all 6 states, kept-edit plugin/workspace baselines, --diff, empty-file vs CRLF, and binary rules', () => {
    const { root, env, paths } = setupInstall('six-states');
    const st = JSON.parse(fs.readFileSync(paths.state, 'utf8')), upDir = (s) => path.join(paths.app, 'skills', s);
    fs.appendFileSync(path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md'), '\nAdded guidance.\n');
    const upAheadCopy = path.join(paths.skills, 'fixture-meeting-prep');
    fs.appendFileSync(path.join(upAheadCopy, 'SKILL.md'), '\nOlder local.\n');
    st.skills['fixture-meeting-prep'].base = digestOf(upAheadCopy);
    fs.appendFileSync(path.join(paths.skills, 'fixture-recall-first', 'SKILL.md'), '\nDiverged edit.\n');
    st.skills['fixture-recall-first'].base = 'a'.repeat(64);
    // Claude plugin copy reflecting kept edit from paths.skills -> still local_ahead (not upstream_ahead)!
    const pEditDir = path.join(paths.marketplace, 'plugins', 'gsk', 'skills', 'fixture-save-learnings');
    fs.appendFileSync(path.join(paths.skills, 'fixture-save-learnings', 'SKILL.md'), '\nKept edit.\n');
    fs.cpSync(path.join(paths.skills, 'fixture-save-learnings'), pEditDir, { recursive: true });
    st.skills['fixture-save-learnings'].base = digestOf(upDir('fixture-save-learnings'));
    st.skills['fixture-save-learnings'].digest = digestOf(path.join(paths.skills, 'fixture-save-learnings'));
    st.harnesses['claude-code'] = { version: '2.1.0' };
    st.plugin_digests = { 'fixture-save-learnings': digestOf(pEditDir) };
    // OpenClaw standalone_workspace copy reflecting kept edit with v2 digest -> local_ahead (not upstream_ahead)!
    const ocWs = path.join(root, 'oc-ws'), ocCopy = path.join(ocWs, 'skills', 'fixture-since-last-time');
    fs.appendFileSync(path.join(paths.skills, 'fixture-since-last-time', 'SKILL.md'), '\nKept OC edit.\n');
    fs.cpSync(path.join(paths.skills, 'fixture-since-last-time'), ocCopy, { recursive: true });
    st.skills['fixture-since-last-time'].base = digestOf(upDir('fixture-since-last-time'));
    st.skills['fixture-since-last-time'].digest = digestOf(path.join(paths.skills, 'fixture-since-last-time'));
    st.harnesses.openclaw = { version: '2026.11.4', digest_v: FOLDER_HOST_DIGEST_V2, standalone_workspace: ocWs, workspace_skills: ['fixture-since-last-time'], workspace_skill_digests: { 'fixture-since-last-time': folderInventoryDigest(ocCopy).digest } };
    const agentCopy = path.join(paths.home, '.agents', 'skills', 'fixture-plain-helper');
    fs.cpSync(upDir('fixture-plain-helper'), agentCopy, { recursive: true });
    fs.appendFileSync(path.join(agentCopy, 'SKILL.md'), '\nAgent copy edit.\n');
    writeSkill(path.join(paths.home, '.agents', 'skills', 'my-own-skill'), 'my-own-skill');
    writeJson(paths.state, st, 0o600);
    const res = reconcileStatus(paths, env);
    expect(res).toMatchObject({ complete: true, exit_code: 0 });
    const find = (slug, rk) => res.skills.find((r) => r.slug === slug && r.root_kind === rk);
    for (const [sl, rk, exp] of [['fixture-follow-up-chaser', 'installed', { state: 'in_sync', proposable: false }], ['fixture-plain-helper', 'installed', { state: 'local_ahead', proposable: true }], ['fixture-meeting-prep', 'installed', { state: 'upstream_ahead', proposable: false }], ['fixture-recall-first', 'installed', { state: 'diverged', non_proposable_reason: 'upstream_also_changed' }], ['fixture-save-learnings', 'claude-plugin', { state: 'local_ahead', proposable: true, base_status: 'known' }], ['fixture-since-last-time', 'openclaw-workspace', { state: 'local_ahead', proposable: true, base_status: 'known' }], ['fixture-plain-helper', 'agents', { state: 'diverged', base_status: 'unknown', non_proposable_reason: 'base_unknown' }], ['my-own-skill', 'agents', { state: 'untracked_local', non_proposable_reason: 'not_in_upstream_catalog' }]]) expect(find(sl, rk)).toMatchObject(exp);
    expect(find('fixture-save-learnings', 'installed').next_action).not.toContain('--from'); expect(find('fixture-plain-helper', 'installed').next_action).toContain('--from');
    expect(reconcileStatus(paths, env, { skill: 'fixture-save-learnings', diff: true })).toMatchObject({ diffable: true, exit_code: 0, skill: { root_kind: 'installed' } });
    expect(() => reconcileStatus(paths, env, { skill: 'fixture-plain-helper', diff: true })).toThrow(/2 differing copies/);
    expect(reconcileStatus(paths, env, { skill: 'fixture-plain-helper', diff: true, from: agentCopy }).diff).toContain('+Agent copy edit.');
    expect(reconcileStatus(paths, env, { skill: 'my-own-skill', diff: true })).toMatchObject({ diffable: false, diff_reason: 'not_in_upstream_catalog', exit_code: 0 });
    const brkDiff = path.join(paths.home, '.agents', 'skills', 'brk-skill'); writeSkill(brkDiff, 'brk-skill'); fs.symlinkSync(path.join(brkDiff, 'SKILL.md'), path.join(brkDiff, 'l.md'));
    expect(reconcileStatus(paths, env, { skill: 'brk-skill', diff: true })).toMatchObject({ diffable: false, diff_reason: 'contains_symlink' });
    const v2Ext = path.join(root, 'oc-v2-ext'); fs.cpSync(ocCopy, v2Ext, { recursive: true }); fs.rmSync(path.join(paths.skills, 'fixture-since-last-time'), { recursive: true, force: true }); fs.cpSync(upDir('fixture-since-last-time'), path.join(paths.skills, 'fixture-since-last-time'), { recursive: true }); st.skills['fixture-since-last-time'].digest = digestOf(upDir('fixture-since-last-time')); writeJson(paths.state, st, 0o600);
    expect(reconcileStatus(paths, env).skills.find((r) => r.slug === 'fixture-since-last-time' && r.root_kind === 'openclaw-workspace')).toMatchObject({ state: 'upstream_ahead', base_status: 'known' });
    fs.rmSync(ocCopy, { recursive: true, force: true }); fs.symlinkSync(v2Ext, ocCopy);
    expect(reconcileStatus(paths, env).skills.find((r) => r.slug === 'fixture-since-last-time' && r.root_kind === 'openclaw-workspace')).toMatchObject({ state: 'diverged', base_status: 'unknown', root_linked: true });
    // Even when recD matches clean upstream v2 digest (and via --from on target), symlinked managed slot must not bind managed baseline.
    st.harnesses.openclaw.workspace_skill_digests['fixture-since-last-time'] = folderInventoryDigest(upDir('fixture-since-last-time')).digest; writeJson(paths.state, st, 0o600);
    expect(reconcileStatus(paths, env).skills.find((r) => r.slug === 'fixture-since-last-time' && r.root_kind === 'openclaw-workspace')).toMatchObject({ state: 'diverged', base_status: 'unknown', proposable: false, root_linked: true });
    expect(reconcileStatus(paths, env, { skill: 'fixture-since-last-time', from: v2Ext }).skills[0]).toMatchObject({ state: 'diverged', base_status: 'unknown', proposable: false });
    // Symlinked paths.skills/<slug> and pluginSkills/<slug> also refuse managed baseline binding (direct, --from, and r2a).
    const instBak = path.join(root, 'inst-bak'), plugBak = path.join(root, 'plug-bak');
    fs.renameSync(path.join(paths.skills, 'fixture-save-learnings'), instBak); fs.symlinkSync(instBak, path.join(paths.skills, 'fixture-save-learnings'));
    // Real plugin copy must not trust r2a when paths.skills/<slug> is symlinked.
    expect(reconcileStatus(paths, env).skills.find((r) => r.slug === 'fixture-save-learnings' && r.root_kind === 'installed')).toMatchObject({ state: 'diverged', base_status: 'unknown', proposable: false, root_linked: true });
    expect(reconcileStatus(paths, env).skills.find((r) => r.slug === 'fixture-save-learnings' && r.root_kind === 'claude-plugin')).toMatchObject({ state: 'diverged', base_status: 'unknown', proposable: false, root_linked: false });
    expect(reconcileStatus(paths, env, { skill: 'fixture-save-learnings', from: instBak }).skills[0]).toMatchObject({ state: 'diverged', base_status: 'unknown', proposable: false });
    fs.rmSync(path.join(paths.skills, 'fixture-save-learnings')); fs.renameSync(instBak, path.join(paths.skills, 'fixture-save-learnings'));
    fs.renameSync(pEditDir, plugBak); fs.symlinkSync(plugBak, pEditDir);
    expect(reconcileStatus(paths, env).skills.find((r) => r.slug === 'fixture-save-learnings' && r.root_kind === 'claude-plugin')).toMatchObject({ state: 'diverged', base_status: 'unknown', proposable: false, root_linked: true });
    expect(reconcileStatus(paths, env, { skill: 'fixture-save-learnings', from: plugBak }).skills[0]).toMatchObject({ state: 'diverged', base_status: 'unknown', proposable: false });
    fs.rmSync(pEditDir); fs.renameSync(plugBak, pEditDir);
    // Later journal with id !== receipt.id must not supply U2 backup for a legacy kept skill (base_unknown -> diverged).
    const rDoc = JSON.parse(fs.readFileSync(paths.receipt, 'utf8')), bkState = path.join(root, 'stale-state-backup.json');
    const fakeSt = JSON.parse(fs.readFileSync(paths.state, 'utf8')); fakeSt.skills['fixture-plain-helper'] = { digest: digestOf(upDir('fixture-plain-helper')) }; writeJson(bkState, fakeSt, 0o600);
    delete st.skills['fixture-plain-helper'].base; writeJson(paths.state, st, 0o600);
    rDoc.skills['fixture-plain-helper'] = { ...rDoc.skills['fixture-plain-helper'], status: 'kept' }; const { receipt_sha256: _rs, ...rRest } = rDoc;
    writeJson(paths.receipt, { ...rRest, receipt_sha256: sha256(JSON.stringify(rRest)) }, 0o600);
    for (const [jid, jst, expState, expBase] of [['later-mine-journal', 'complete', 'diverged', 'unknown'], [rDoc.id, 'rolled_back', 'diverged', 'unknown'], [rDoc.id, 'complete', 'local_ahead', 'known']]) {
      writeJournal(paths, { schema_version: 1, id: jid, status: jst, steps: [], touched: [{ path: paths.state, backup: bkState }] });
      expect(reconcileStatus(paths, env).skills.find((r) => r.slug === 'fixture-plain-helper' && r.root_kind === 'installed')).toMatchObject({ state: expState, base_status: expBase });
    }
    const dTmp = testDir('diffability'), bDir = path.join(dTmp, 'base'), cDir = path.join(dTmp, 'copy'), evalD = () => evaluateDiffability(readSkillSnapshot(bDir, { loadText: true }), readSkillSnapshot(cDir, { loadText: true }), 'demo');
    writeSkill(bDir, 'demo', 'Line 1\nLine 2\n'); fs.writeFileSync(path.join(bDir, 'font.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff])); fs.cpSync(bDir, cDir, { recursive: true });
    fs.writeFileSync(path.join(cDir, 'SKILL.md'), fs.readFileSync(path.join(bDir, 'SKILL.md'), 'utf8').replace(/\n/g, '\r\n')); expect(evalD()).toMatchObject({ ok: false, reason: 'whitespace_or_eol_only' });
    fs.cpSync(bDir, cDir, { recursive: true, force: true }); fs.writeFileSync(path.join(cDir, 'empty.txt'), ''); expect(evalD().ok).toBe(true);
    fs.rmSync(path.join(cDir, 'empty.txt')); fs.appendFileSync(path.join(cDir, 'SKILL.md'), 'Text edit beside unchanged binary.\n'); expect(evalD().ok).toBe(true);
    fs.writeFileSync(path.join(cDir, 'font.bin'), Buffer.from([0x00, 0x09, 0x09])); expect(evalD()).toMatchObject({ ok: false, reason: 'binary_file_changed' });
    fs.cpSync(bDir, cDir, { recursive: true, force: true }); fs.writeFileSync(path.join(cDir, 'big.txt'), 'a'.repeat(49 * 1024)); expect(evalD()).toMatchObject({ ok: false, reason: 'diff_too_large' });
    expect(evaluateDiffability(readSkillSnapshot(bDir, { loadText: true }), { ok: true, skipped_managed_pointer: true, files: {}, digest: null }, 'demo').ok).toBe(false);
  });
});

describe('Slice 1: mine opt-outs, JSON5, partial-scan exit 4, linkedEnvironment, and error scrubbing', () => {
  test('honors real mine keep-local, linked-repo exclude, OFS_DELTA packfile, FIFO/truncated pack safety, and fail-closed opt-out errors', () => {
    const { root, env, paths } = setupInstall('opt-outs');
    const [slugA, slugB, slugC, slugD] = ['fixture-plain-helper', 'fixture-meeting-prep', 'fixture-recall-first', 'fixture-save-learnings'];
    for (const s of [slugA, slugB, slugC, slugD]) fs.appendFileSync(path.join(paths.skills, s, 'SKILL.md'), '\nEdit.\n');
    const st = JSON.parse(fs.readFileSync(paths.state, 'utf8'));
    st.follow_overrides = { [slugA]: { source: 'other' } }; st.disabled_skills = [slugB]; writeJson(paths.state, st, 0o600);
    // Real gskills mine keep-local writes { local: { ... } } without local_only/export.
    fs.appendFileSync(path.join(paths.skills, slugC, 'SKILL.md'), '\nContact: ' + ['owner', 'private-acme.co'].join('@') + '\n');
    expect(gskills(['mine', 'keep-local', slugC, '--json'], env).status).toBe(0);
    expect(reconcileStatus(paths, env).skills.find((r) => r.slug === slugC && r.root_kind === 'installed')).toMatchObject({ kept_local_or_excluded: true, proposable: false, non_proposable_reason: 'kept_local_or_excluded' });
    // Linked-repo exclusion + multi-commit packed OFS_DELTA records.json (no git spawn at scan time).
    const linkedRepo = path.join(root, 'linked-repo'), linkedSkill = path.join(linkedRepo, 'fixture-since-last-time');
    fs.cpSync(path.join(paths.app, 'skills', 'fixture-since-last-time'), linkedSkill, { recursive: true });
    fs.appendFileSync(path.join(linkedSkill, 'SKILL.md'), '\nLinked edit.\n');
    writeJson(path.join(paths.gskills, 'private', 'sources.json'), { schema: 1, sources: { 'lnk-1': { kind: 'linked', path: linkedRepo } } }, 0o600);
    const extRoot = path.join(root, 'ext-host'), extCopy = path.join(extRoot, 'fixture-follow-up-chaser');
    fs.cpSync(path.join(paths.app, 'skills', 'fixture-follow-up-chaser'), extCopy, { recursive: true });
    fs.appendFileSync(path.join(extCopy, 'SKILL.md'), '\nHost edit.\n');
    writeJson(path.join(paths.gskills, 'private', 'host-keep-local.json'), { schema: 1, skills: { 'host/workspace-1/fixture-follow-up-chaser': { added_at: '2026-12-17T00:00:00Z', dir_real: fs.realpathSync(extCopy) } } }, 0o600);
    // 25 shrinking revisions packed by standard git gc -> real >16-deep OFS_DELTA chain on tip records.json blob!
    const recFile = path.join(root, 'recs.json');
    const lines = Array.from({ length: 120 }, (_, k) => 'line-' + k + '-' + 'abcdef0123456789'.repeat(4));
    let parent = git(paths.mine, 'rev-parse', 'refs/gskills/records'), tipBlob = '';
    for (let i = 0; i < 25; i++) {
      lines.pop(); lines[i] = 'mod-' + i + '-' + String(i).repeat(8);
      fs.writeFileSync(recFile, JSON.stringify({ schema: 1, skills: { [slugC]: { kind: 'edited', local: { at: '2026-12-17T00:00:00Z', note: lines.join('\n') } }, [slugD]: { kind: 'edited', export: 'excluded', export_excluded_at: '2026-12-17T00:00:00Z' } }, sources: { 'lnk-1': { kind: 'linked', export: 'excluded' } } }));
      tipBlob = git(paths.mine, 'hash-object', '-w', recFile);
      const tree = spawnSync('git', ['-C', paths.mine, 'mktree'], { input: '100644 blob ' + tipBlob + '\trecords.json\n', encoding: 'utf8' }).stdout.trim();
      parent = git(paths.mine, 'commit-tree', tree, '-p', parent, '-m', 'rev ' + i);
      git(paths.mine, 'update-ref', 'refs/gskills/records', parent);
    }
    // With more than one thread, git can split the revisions between threads and store a shorter chain.
    git(paths.mine, '-c', 'pack.threads=1', 'gc', '--prune=now', '--quiet');
    const packDir = path.join(paths.mine, '.git', 'objects', 'pack');
    const idxFile = path.join(packDir, fs.readdirSync(packDir).find((f) => f.endsWith('.idx')));
    const vpLine = git(paths.mine, 'verify-pack', '-v', idxFile).split('\n').find((l) => l.startsWith(tipBlob)) ?? '';
    expect(Number(vpLine.trim().split(/\s+/)[5] ?? 0)).toBeGreaterThan(16);
    const noGitEnv = { ...env, PATH: isolatedPath([], { exclude: ['git', 'openclaw'] }) };
    const res = reconcileStatus(paths, noGitEnv, { roots: [extRoot, linkedRepo] });
    expect(res.complete).toBe(true);
    for (const s of [slugA, slugB, slugC, slugD]) expect(res.skills.find((r) => r.slug === s && r.root_kind === 'installed'), s).toMatchObject({ kept_local_or_excluded: true, proposable: false, non_proposable_reason: 'kept_local_or_excluded' });
    expect(res.skills.find((r) => r.slug === 'fixture-follow-up-chaser' && r.root_kind === 'explicit-root')).toMatchObject({ kept_local_or_excluded: true, proposable: false });
    expect(res.skills.find((r) => r.slug === 'fixture-since-last-time' && r.root_kind === 'explicit-root')).toMatchObject({ kept_local_or_excluded: true, proposable: false });
    // Corrupt inner shape, symlinked private/, and symlinked/file/no-.git paths.mine all fail closed (exit 4, privacy_opt_outs_unverified)!
    fs.appendFileSync(path.join(paths.skills, 'fixture-since-last-time', 'SKILL.md'), '\nFresh edit.\n');
    const assertFailClosed = () => { const r = reconcileStatus(paths, noGitEnv); expect(r).toMatchObject({ complete: false, exit_code: 4 }); expect(r.skills.find((x) => x.slug === 'fixture-since-last-time' && x.root_kind === 'installed')).toMatchObject({ proposable: false, non_proposable_reason: 'privacy_opt_outs_unverified' }); };
    const privDir = path.join(paths.gskills, 'private'), klPath = path.join(privDir, 'host-keep-local.json'), psPath = path.join(privDir, 'sources.json');
    for (const badKl of ['{"schema":1,"skills":["corrupt"]}', '{"schema":1,"skills":{"host/ws/s":{"dir_real":123}}}']) { fs.writeFileSync(klPath, badKl); assertFailClosed(); }
    fs.rmSync(klPath);
    const origPs = fs.readFileSync(psPath, 'utf8'), linkedId = Object.keys(JSON.parse(origPs).sources ?? {})[0];
    for (const fn of [() => fs.writeFileSync(psPath, '{"schema":1,"sources":[]}'), () => fs.rmSync(psPath), () => fs.writeFileSync(psPath, '{"schema":1,"sources":{}}'), () => writeJson(psPath, { schema: 1, sources: { [linkedId]: { kind: 'linked', loaded_copies: { [path.join(root, 'loaded')]: {} } } } }, 0o600)]) { fn(); assertFailClosed(); }
    fs.writeFileSync(psPath, origPs);
    // Live private/ symlink must never traverse redirected host-roots.json or emit sneaky skills.
    const fakePriv = path.join(root, 'fake-priv'), sneakyRoot = path.join(root, 'sneaky-root'), privBak = path.join(root, 'priv-bak');
    writeSkill(path.join(sneakyRoot, 'sneaky-skill'), 'sneaky-skill');
    writeJson(path.join(fakePriv, 'host-roots.json'), { schema: 1, setup: {}, roots: [{ label: 's', kind: 'workspace', path: sneakyRoot }] }, 0o600);
    fs.renameSync(privDir, privBak); fs.symlinkSync(fakePriv, privDir);
    expect(reconcileStatus(paths, noGitEnv).skills.some((s) => s.slug === 'sneaky-skill')).toBe(false); assertFailClosed();
    fs.rmSync(privDir); fs.renameSync(privBak, privDir);
    // Symlinked .git/refs/gskills, truncated .idx, FIFO git ref, and symlinked/file/empty paths.mine all fail closed (<1s, exit 4).
    // Corrupt/SHA-256 packed-refs & symlinked .git/refs/gskills fail closed (exit 4, privacy_opt_outs_unverified).
    const prFile = path.join(paths.mine, '.git', 'packed-refs'), origPr = fs.readFileSync(prFile, 'utf8');
    fs.writeFileSync(prFile, 'a'.repeat(64) + ' refs/gskills/records\n'); assertFailClosed(); fs.writeFileSync(prFile, origPr);
    const refsGs = path.join(paths.mine, '.git', 'refs', 'gskills');
    fs.rmSync(refsGs, { recursive: true, force: true }); fs.symlinkSync(path.join(root, 'missing-refs'), refsGs); assertFailClosed(); fs.rmSync(refsGs);
    fs.chmodSync(idxFile, 0o600); fs.truncateSync(idxFile, 1040); assertFailClosed();
    fs.mkdirSync(refsGs, { recursive: true }); expect(spawnSync('mkfifo', [path.join(refsGs, 'records')]).status).toBe(0);
    const tRef = Date.now(); assertFailClosed(); expect(Date.now() - tRef).toBeLessThan(1000); // gstack-timing-ok: O_NONBLOCK git ref FIFO must not hang
    for (const setupMine of [() => fs.symlinkSync(path.join(root, 'missing-mine'), paths.mine), () => fs.writeFileSync(paths.mine, 'x'), () => fs.mkdirSync(paths.mine, { recursive: true })]) { fs.rmSync(paths.mine, { recursive: true, force: true }); setupMine(); assertFailClosed(); }
  });

  test('JSON5, $include/corrupt/EACCES/2000-dir exit 4, staging filter, GBRAIN_HOME preservation, locked upstream, and error scrubbing', () => {
    const parsed = parseTolerantJson5(`{ // comment\n skills: { load: { extraDirs: ['/tmp/a',], }, }, /* block */ agents: { defaults: { workspace: '~/ws' }, }, }`);
    expect(parsed).toMatchObject({ ok: true, hasInclude: false });
    expect(parsed.value.skills.load.extraDirs).toEqual(['/tmp/a']);
    const { root, env, paths } = setupInstall('partial-json5');
    const ocState = path.join(root, 'oc'), wsDir = path.join(root, 'oc-ws'), extraDir = path.join(root, 'oc-extra'), workshopDir = path.join(wsDir, 'workshop-skills');
    writeSkill(path.join(wsDir, 'skills', 'ws-skill'), 'ws-skill');
    writeSkill(path.join(extraDir, 'group', 'extra-skill'), 'extra-skill');
    fs.symlinkSync(path.join(root, 'missing-extra'), path.join(extraDir, 'dangling-extra'));
    fs.symlinkSync(path.join(extraDir, 'group', 'extra-skill'), path.join(extraDir, 'a-before-extra'));
    writeSkill(path.join(workshopDir, 'wip-skill'), 'wip-skill');
    fs.mkdirSync(ocState, { recursive: true }); fs.writeFileSync(path.join(ocState, 'openclaw.json'), `{ // JSON5\n agents: { defaults: { workspace: '${wsDir}', }, }, skills: { load: { extraDirs: ['${extraDir}',], }, }, }`);
    const st = JSON.parse(fs.readFileSync(paths.state, 'utf8'));
    st.harnesses.openclaw = { version: '2026.11.4', state_dir: ocState, config_path: path.join(ocState, 'openclaw.json') };
    writeJson(paths.state, st, 0o600);
    const okRes = reconcileStatus(paths, env);
    expect(okRes).toMatchObject({ complete: true, exit_code: 0 });
    expect(okRes.skills.some((r) => r.slug === 'ws-skill')).toBe(true);
    expect(okRes.skills.some((r) => r.slug === 'extra-skill')).toBe(true);
    expect(okRes.skills.find((r) => r.slug === 'dangling-extra')).toMatchObject({ root_kind: 'openclaw-extra', state: 'broken_or_symlinked', non_proposable_reason: 'root_is_symlink' });
    expect(okRes.skills.some((r) => r.slug === 'wip-skill')).toBe(false);
    expect(reconcileStatus(paths, env, { roots: [workshopDir] }).skills.some((r) => r.slug === 'wip-skill')).toBe(true);
    // chmod 000 OpenClaw state_dir & --from -> exit 4 / exit 2 cleanly (never uncaught EACCES).
    fs.chmodSync(ocState, 0o000);
    try {
      expect(reconcileStatus(paths, env)).toMatchObject({ complete: false, exit_code: 4 });
      expect(() => reconcileCommand(['status', '--from', ocState], { paths, env, log: () => {} })).toThrow(/readable skill directory/);
    } finally { fs.chmodSync(ocState, 0o700); }
    for (const badOc of ['{ $include: "./more.json5", agents: {} }', '[]']) { fs.writeFileSync(path.join(ocState, 'openclaw.json'), badOc); expect(reconcileStatus(paths, env)).toMatchObject({ complete: false, exit_code: 4 }); }
    fs.writeFileSync(path.join(ocState, 'openclaw.json'), '{}');
    const syncF = path.join(paths.gskills, 'sync', 'state.json'), hrF = path.join(paths.gskills, 'private', 'host-roots.json');
    fs.mkdirSync(path.dirname(syncF), { recursive: true }); fs.writeFileSync(syncF, '{broken'); expect(reconcileStatus(paths, env)).toMatchObject({ complete: false, exit_code: 4 }); fs.rmSync(syncF);
    fs.symlinkSync(path.join(ocState, 'openclaw.json'), syncF); expect(reconcileStatus(paths, env)).toMatchObject({ complete: false, exit_code: 4 }); fs.rmSync(syncF);
    fs.mkdirSync(path.dirname(hrF), { recursive: true }); writeJson(hrF, { schema: 1, setup: {}, roots: [{ label: 'absent', kind: 'workspace', path: path.join(root, 'absent-oc-candidate'), exists: false }] }, 0o600); expect(reconcileStatus(paths, env)).toMatchObject({ complete: true, exit_code: 0 });
    fs.writeFileSync(hrF, '{corrupt'); expect(reconcileStatus(paths, env)).toMatchObject({ complete: false, exit_code: 4 }); fs.rmSync(hrF);
    const lockedDir = path.join(root, 'no-read'); fs.mkdirSync(lockedDir, { mode: 0o700 }); fs.chmodSync(lockedDir, 0o000);
    try { expect(reconcileStatus(paths, env, { roots: [lockedDir] })).toMatchObject({ complete: false, exit_code: 4 }); } finally { fs.chmodSync(lockedDir, 0o700); }
    fs.writeFileSync(path.join(ocState, 'openclaw.json'), JSON.stringify({ skills: { load: { extraDirs: [extraDir] } } }));
    const overlapRes = reconcileStatus(paths, { ...env, GSKILLS_DISCOVERY_ROOTS: extraDir });
    expect(overlapRes.skills.some((r) => r.slug === 'extra-skill')).toBe(true);
    expect(overlapRes.skills.some((r) => r.slug === 'group')).toBe(false);
    expect(overlapRes.skills.filter((r) => r.slug === 'dangling-extra')).toHaveLength(1);
    expect(reconcileStatus(paths, { ...env, GSKILLS_DISCOVERY_ROOTS: extraDir }, { skill: 'dangling-extra', diff: true })).toMatchObject({ diffable: false, diff_reason: 'root_is_symlink', exit_code: 0 });
    // Depth-0 skill extraDir overlapping GSKILLS_DISCOVERY_ROOTS skips internal subdirs, and extraDirs never descends into $GSKILLS_HOME internals (mine/held) via ancestor or symlink.
    const rootSkill = path.join(root, 'depth0-skill'); writeSkill(rootSkill, 'depth0-skill'); fs.mkdirSync(path.join(rootSkill, 'references'), { recursive: true }); fs.writeFileSync(path.join(rootSkill, 'references', 'ref.md'), 'Ref.\n');
    writeSkill(path.join(paths.mine, 'skills', 'mine-internal-leak'), 'mine-internal-leak'); writeSkill(path.join(paths.held, 'held-internal-leak', '2026-01-01'), 'held-internal-leak');
    const sneakyExtra = path.join(root, 'sneaky-extra'); fs.mkdirSync(sneakyExtra, { recursive: true }); fs.symlinkSync(paths.mine, path.join(sneakyExtra, 'to-mine')); fs.symlinkSync(paths.held, path.join(sneakyExtra, 'to-held'));
    fs.writeFileSync(path.join(ocState, 'openclaw.json'), JSON.stringify({ skills: { load: { extraDirs: [rootSkill, paths.home, sneakyExtra] } } }));
    const leakRes = reconcileStatus(paths, { ...env, GSKILLS_DISCOVERY_ROOTS: rootSkill });
    expect(leakRes.skills.some((r) => r.slug === 'depth0-skill')).toBe(true);
    expect(leakRes.skills.some((r) => r.slug === 'references')).toBe(false);
    expect(leakRes.skills.some((r) => r.path.startsWith(paths.mine) || r.path.startsWith(paths.held) || r.slug === 'mine-internal-leak' || r.slug === 'held-internal-leak')).toBe(false);
    fs.rmSync(paths.mine, { recursive: true, force: true }); fs.rmSync(paths.held, { recursive: true, force: true });
    // Cross-skill symlink inside extraDirs surfaces as broken_or_symlinked (name_mismatch), direct $GSKILLS_HOME internal subdir is rejected, and real vs symlinked installed slots match unmapped host-keep-local opt-out rules.
    const crossExtra = path.join(root, 'cross-extra'); fs.mkdirSync(crossExtra, { recursive: true });
    fs.symlinkSync(path.join(paths.skills, 'fixture-meeting-prep'), path.join(crossExtra, 'fixture-plain-helper'));
    fs.writeFileSync(path.join(ocState, 'openclaw.json'), JSON.stringify({ skills: { load: { extraDirs: [crossExtra] } } }));
    expect(reconcileStatus(paths, env).skills.find((r) => r.slug === 'fixture-plain-helper' && r.root_kind === 'openclaw-extra')).toMatchObject({ state: 'broken_or_symlinked', non_proposable_reason: 'name_mismatch' });
    const disDir = path.join(paths.gskills, 'disabled'); writeSkill(path.join(disDir, 'secret-disabled'), 'secret-disabled');
    expect(reconcileStatus(paths, { ...env, GSKILLS_DISCOVERY_ROOTS: disDir }).skills.some((r) => r.slug === 'secret-disabled')).toBe(false);
    fs.rmSync(disDir, { recursive: true, force: true });
    const klUnmap = path.join(paths.gskills, 'private', 'host-keep-local.json'), extOpt = path.join(root, 'ext-opt'), slotDir = path.join(paths.skills, 'fixture-plain-helper'), slotBak = path.join(root, 'slot-bak');
    fs.cpSync(slotDir, extOpt, { recursive: true }); fs.appendFileSync(path.join(slotDir, 'SKILL.md'), '\nReal installed edit.\n');
    writeJson(klUnmap, { schema: 1, skills: { 'host/gone-ws/fixture-plain-helper': { added_at: '2026-12-17T00:00:00Z' } } }, 0o600);
    expect(reconcileStatus(paths, env, { skill: 'fixture-plain-helper', from: slotDir }).skills[0]).toMatchObject({ kept_local_or_excluded: false, proposable: true });
    fs.renameSync(slotDir, slotBak); fs.symlinkSync(extOpt, slotDir);
    expect(reconcileStatus(paths, env).skills.find((r) => r.slug === 'fixture-plain-helper' && r.root_kind === 'installed')).toMatchObject({ kept_local_or_excluded: true, non_proposable_reason: 'kept_local_or_excluded' });
    fs.rmSync(slotDir); fs.renameSync(slotBak, slotDir); fs.rmSync(klUnmap);
    // host-roots.json kind:'extra' overlap + overlapping workspace extraDir preserves missing-SKILL.md broken detection.
    fs.writeFileSync(path.join(ocState, 'openclaw.json'), '{}');
    writeJson(hrF, { schema: 1, setup: {}, roots: [{ label: 'extra-1', kind: 'extra', path: extraDir, exists: true }] }, 0o600);
    expect(reconcileStatus(paths, { ...env, GSKILLS_DISCOVERY_ROOTS: extraDir }).skills.some((r) => r.slug === 'extra-skill')).toBe(true);
    fs.rmSync(hrF);
    fs.mkdirSync(path.join(wsDir, 'skills', 'broken-ws-skill'), { recursive: true });
    fs.writeFileSync(path.join(ocState, 'openclaw.json'), JSON.stringify({ agents: { defaults: { workspace: wsDir } }, skills: { load: { extraDirs: [path.join(wsDir, 'skills')] } } }));
    expect(reconcileStatus(paths, env).skills.some((r) => r.slug === 'broken-ws-skill' && r.state === 'broken_or_symlinked')).toBe(true);
    // --diff on missing skill during incomplete scan returns partial exit 4 (not usage exit 2), and --from + --root is rejected exit 2.
    expect(() => reconcileCommand(['status', '--from', path.join(wsDir, 'skills', 'ws-skill'), '--root', extraDir], { paths, env })).toThrow(/cannot be combined/);
    const partialDiffLogs = [];
    fs.chmodSync(lockedDir, 0o000);
    try {
      const partialDiffCode = reconcileCommand(['status', 'nonexistent-skill', '--diff', '--root', lockedDir], { paths, env, log: (l) => partialDiffLogs.push(l) });
      expect(partialDiffCode).toBe(4);
    } finally { fs.chmodSync(lockedDir, 0o700); }
    expect(partialDiffLogs.join('\n')).toContain('Incomplete scan');
    expect(partialDiffLogs.join('\n')).toContain('Cannot diff nonexistent-skill');
    const recOrig = fs.readFileSync(paths.receipt, 'utf8');
    fs.writeFileSync(paths.receipt, '{corrupt');
    expect(reconcileStatus(paths, env, { skill: 'nonexistent-skill', diff: true })).toMatchObject({ exit_code: 4, complete: false, skill: null, diffable: false, diff_reason: 'install_incoherent' });
    fs.writeFileSync(paths.receipt, recOrig);
    const hugeExtra = path.join(root, 'huge-extra'); fs.mkdirSync(hugeExtra, { recursive: true }); for (let i = 0; i <= MAX_EXTRA_DIR_NODES; i++) fs.mkdirSync(path.join(hugeExtra, 'd' + i));
    fs.writeFileSync(path.join(ocState, 'openclaw.json'), JSON.stringify({ skills: { load: { extraDirs: [hugeExtra] } } })); expect(reconcileStatus(paths, env).unread_roots.some((u) => u.reason === 'extra_dir_node_cap_exceeded')).toBe(true);

    writeSkill(path.join(env.GBRAIN_HOME, 'skills', 'brain-local-skill'), 'brain-local-skill');
    delete st.harnesses.openclaw; writeJson(paths.state, st, 0o600);
    const { GBRAIN_HOME: _omit, ...envWithoutGb } = env;
    const cliRes = gskills(['reconcile', 'status', '--json'], envWithoutGb);
    expect(cliRes.status, cliRes.out).toBe(0);
    expect(JSON.parse(cliRes.stdout).skills.some((r) => r.slug === 'brain-local-skill' && r.root_kind === 'brain')).toBe(true);
    const fakeTok = ['sk', 'ant', 'api03', '1234567890abcdef1234567890abcdef'].join('-'), fakeGh = ['ghp', '123456'].join('_');
    for (const rawMsg of ['Unexpected token \'x\', "{\\"key\\":\\"' + fakeTok + '\\"}" is not valid JSON', 'Unexpected token \'A\', "API_KEY=su"... is not valid JSON', 'Unexpected token \'g\', ..."   ' + fakeGh + '"... is not valid JSON', "Unexpected token ',', \"[\"a\", ,\"" + fakeGh + "\"... is not valid JSON", 'JSON Parse error: Unexpected identifier "RAW_VAL"']) {
      const sc = scrubErrorText(rawMsg); expect(sc).toContain('(input snippet redacted)'); for (const leak of [fakeTok, 'API_KEY=', fakeGh, 'RAW_VAL']) expect(sc).not.toContain(leak);
    }
    const bomDir = path.join(root, 'bom-skill'); fs.mkdirSync(bomDir, { recursive: true }); fs.writeFileSync(path.join(bomDir, 'SKILL.md'), '\uFEFF---\nname: wrong-bom\ndescription: "Test."\n---\n\nBody.\n');
    expect(readSkillSnapshot(bomDir).frontmatter_name).toBe('wrong-bom');
    const skillsBak = path.join(root, 'skills-bak'), notDir = path.join(root, 'afile'), dangling = path.join(root, 'dangling-root'), gbDangle = path.join(root, 'gb-d'); fs.writeFileSync(notDir, 'x'); fs.symlinkSync(path.join(root, 'no-such-target'), dangling); fs.mkdirSync(gbDangle, { recursive: true }); fs.symlinkSync(path.join(root, 'no-such-target'), path.join(gbDangle, 'skills')); fs.writeFileSync(path.join(env.GBRAIN_HOME, 'workshop-skills'), 'staging-file');
    expect(reconcileStatus(paths, env)).toMatchObject({ complete: true, exit_code: 0 }); expect(reconcileStatus(paths, { ...env, GSKILLS_DISCOVERY_ROOTS: path.join(notDir, 'skills') })).toMatchObject({ complete: false, exit_code: 4 }); expect(reconcileStatus(paths, { ...env, GSKILLS_DISCOVERY_ROOTS: dangling })).toMatchObject({ complete: false, exit_code: 4 }); expect(reconcileStatus(paths, { ...env, GBRAIN_HOME: gbDangle })).toMatchObject({ complete: false, exit_code: 4 });
    expect(reconcileStatus({ ...paths, claude: notDir }, env)).toMatchObject({ complete: false, exit_code: 4 }); st.harnesses.openclaw = { version: '2026.11.4', standalone_workspace: path.join(root, 'gone-ws'), workspace_skill_digests: { 'fixture-plain-helper': 'a'.repeat(64) } }; writeJson(paths.state, st, 0o600); expect(reconcileStatus(paths, env)).toMatchObject({ complete: false, exit_code: 4 }); delete st.harnesses.openclaw; writeJson(paths.state, st, 0o600);
    fs.renameSync(paths.skills, skillsBak); expect(reconcileStatus(paths, env)).toMatchObject({ complete: false, exit_code: 4 }); fs.writeFileSync(paths.skills, 'not-a-dir'); expect(reconcileStatus(paths, env)).toMatchObject({ complete: false, exit_code: 4 }); fs.rmSync(paths.skills); fs.renameSync(skillsBak, paths.skills);
    const lockedSlug = LOCKED_UPSTREAM_GBRAIN_SKILLS[0], lCopy = path.join(root, 'locked-root', lockedSlug);
    writeSkill(lCopy, lockedSlug);
    const mDoc = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
    mDoc.skills.push({ name: lockedSlug, set: 'default', version: '1.0.0', distribution_digest: 'b'.repeat(64) });
    const rawM = JSON.stringify(mDoc, null, 2) + '\n'; fs.writeFileSync(paths.manifest, rawM);
    const rDoc = JSON.parse(fs.readFileSync(paths.receipt, 'utf8'));
    rDoc.source.manifest_sha256 = sha256(rawM); const { receipt_sha256: _old, ...rBody } = rDoc;
    fs.writeFileSync(paths.receipt, JSON.stringify({ ...rBody, receipt_sha256: sha256(JSON.stringify(rBody)) }, null, 2) + '\n');
    expect(reconcileStatus(paths, env, { from: lCopy }).skills[0]).toMatchObject({ locked_upstream: true, proposable: false, non_proposable_reason: 'locked_upstream_gbrain', next_action: 'Report upstream at ' + GBRAIN_ISSUES_URL });
    // Real secret thrown from log callback inside reconcileCommand is scrubbed to [REDACTED] with zero rollback advice.
    let errOut = '';
    const origWrite = process.stderr.write; process.stderr.write = (c) => { errOut += String(c); return true; };
    try {
      let wrapped = null;
      try { reconcileCommand(['status'], { paths, env, log: () => { throw new Error('Boom ' + fakeTok); } }); } catch (e) { wrapped = e; }
      expect(wrapped).toMatchObject({ code: 'GSKILLS_RECONCILE_UNEXPECTED', side: 'none' });
      expect(wrapped.context.trace_excerpt).toContain('[REDACTED]');
      expect(wrapped.context.trace_excerpt).not.toContain(fakeTok);
      expect(wrapped.context.trace_excerpt.split('\n').length).toBeLessThanOrEqual(5);
      expect(reportError(wrapped, { json: true, traceDir: null, readOnly: true })).toBe(1);
    } finally { process.stderr.write = origWrite; }
    expect(errOut).toContain('[REDACTED]'); expect(errOut).not.toContain(fakeTok);
    expect(errOut.toLowerCase()).not.toContain('rollback');
  });
});
