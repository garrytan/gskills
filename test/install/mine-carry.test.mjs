import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { applyMerges, mineCommand, pendingNow, prepareMerges, rollbackMerges, save, sessionSave, settleMerges } from '../../lib/install/mine.mjs';
import { recordFor } from '../../lib/install/levels.mjs';
import { gskillsPaths, hashTree, parseFrontmatter, treeDigest } from '../../lib/install/util.mjs';
import { mergeSkill } from '../../skills/upstream-skill-sync/scripts/merge.mjs';
import { bun, FIXTURES, git, gskills, install, makeLinkedEnv as makeEnv, makeSource, readJson, run, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

// The ten review notes carried from the upgrade-merge pull request: what a
// waiting update may hold, how a hand merge is matched to it, what a rollback
// puts back, and two crashes of the session-start save.
const SKILL = 'fixture-plain-helper';
const DESC = 'description: Format a table when asked.';
const MY_DESC = 'description: Format a table when asked, in my own words.';
const text = (f) => fs.readFileSync(f, 'utf8');
const digest = (d) => treeDigest(hashTree(d, { markLinks: true }));

// A gskills home as an install of skills-v1 leaves it, without the installer:
// the runtime's copy of each skill (the base a merge starts from), the copy
// Codex loads, and state.json.
function home(label, edit = (s) => s.replace(DESC, MY_DESC)) {
  const root = testDir(label);
  const env = makeEnv(root);
  const paths = gskillsPaths(env);
  fs.cpSync(path.join(FIXTURES, 'skills-v1'), paths.skills, { recursive: true });
  fs.cpSync(path.join(FIXTURES, 'skills-v1'), path.join(paths.app, 'skills'), { recursive: true });
  const names = fs.readdirSync(paths.skills);
  const meta = (n) => parseFrontmatter(text(path.join(paths.skills, n, 'SKILL.md')));
  const state = { level: 1, skills_dir: paths.skills, skills: Object.fromEntries(names.map((n) => [n, recordFor(meta(n), digest(path.join(paths.skills, n)))])), harnesses: { codex: {} } };
  fs.writeFileSync(paths.state, JSON.stringify(state));
  const h = { root, env, paths, state, repo: paths.mine, copy: path.join(paths.skills, SKILL, 'SKILL.md') };
  fs.writeFileSync(h.copy, edit(text(h.copy)));
  save(paths, env, state);
  return h;
}

// A new release's copy of the skill, in a folder of its own.
function release(h, change = (s) => s.replace('Version 1.', 'Version 2.'), label = 'release') {
  const dir = path.join(h.root, label, SKILL);
  fs.cpSync(path.join(FIXTURES, 'skills-v1', SKILL), dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), change(text(path.join(dir, 'SKILL.md'))));
  return dir;
}
const prepare = (h, dir, label = 'test') => prepareMerges(h.paths, h.env, h.state, [{ name: SKILL, dir, digest: digest(dir) }], { release: label })[0];
const records = (h) => JSON.parse(git(h.repo, 'cat-file', 'blob', 'refs/gskills/records:records.json')).skills;
const rev = (h, ref) => { try { return git(h.repo, 'rev-parse', '-q', '--verify', ref); } catch { return null; } };
const allObjects = (h) => git(h.repo, 'cat-file', '--batch-all-objects', '--batch');
const mine = (h, args, terminal) => {
  const out = [];
  let error = null;
  let status = 0;
  try { status = mineCommand(args, { paths: h.paths, env: h.env, state: readJson(h.paths.state), json: true, log: (l) => out.push(l), terminal }); } catch (e) { error = e; status = e.exit; }
  const last = out.at(-1);
  return { status, error, json: last?.startsWith('{') ? JSON.parse(last) : null, out };
};

describe('what a waiting update may hold', () => {
  test('a release copy with text that looks private is screened before anything of it is kept, and is never merged', () => {
    const h = home('carry-screen');
    const email = 'carry.person' + '@' + 'fastmail.com';
    const dir = release(h, (s) => s + '\nWrite to ' + email + '.\n');
    const p = prepare(h, dir);
    expect(p.state).toBe('refused');
    expect(p.findings.map((f) => f.kind)).toContain('email');
    expect(records(h)[SKILL].pending).toMatchObject({ state: 'refused', incoming: true });
    expect(git(h.repo, 'ls-tree', 'refs/gskills/pending/' + SKILL)).toBe('');
    expect(allObjects(h)).not.toContain(email);
    const head = rev(h, 'main');
    const r = applyMerges(h.paths, h.env, [SKILL]);
    expect(r.applied).toEqual([]);
    expect(r.refused[0]).toMatchObject({ skill: SKILL, code: 'GSKILLS_MINE_ADMISSION' });
    expect(r.refused[0].reasons.join(' ')).toContain('(email)');
    expect(r.refused[0].reasons.join(' ')).not.toContain(email);
    expect(rev(h, 'main')).toBe(head);
  });

  test('a release copy with a linked file or past the file limit is kept out whole, and a merge named on the command line is refused', () => {
    const h = home('carry-partial');
    const dir = release(h);
    fs.symlinkSync('SKILL.md', path.join(dir, 'linked.md'));
    expect(prepare(h, dir).state).toBe('refused');
    expect(git(h.repo, 'ls-tree', 'refs/gskills/pending/' + SKILL)).toBe('');
    const named = mine(h, ['merge', SKILL]);
    expect(named.error?.code).toBe('GSKILLS_MINE_ADMISSION');
    expect(text(h.copy)).toContain('Version 1.');

    const big = release(h, undefined, 'release-big');
    for (let i = 0; i < 201; i++) fs.writeFileSync(path.join(big, 'f' + i + '.md'), 'x\n');
    expect(prepare(h, big).state).toBe('refused');
    expect(git(h.repo, 'ls-tree', 'refs/gskills/pending/' + SKILL)).toBe('');
    expect(applyMerges(h.paths, h.env, [SKILL]).refused[0].code).toBe('GSKILLS_MINE_ADMISSION');
  });
});

describe('a folder merged by hand', () => {
  test('applied straight from the command line, it must name the copy it was merged toward, by its note or --toward', () => {
    const h = home('carry-toward');
    const dir = release(h);
    expect(prepare(h, dir).state).toBe('clean');
    const pend = records(h)[SKILL].pending;
    const out = path.join(h.root, 'merged', SKILL);
    fs.cpSync(dir, out, { recursive: true });
    fs.writeFileSync(path.join(out, 'SKILL.md'), text(path.join(out, 'SKILL.md')).replace(DESC, MY_DESC));

    const bare = mine(h, ['merge', SKILL, '--apply', out]);
    expect(bare.error?.code).toBe('GSKILLS_USAGE');
    expect(bare.error.fix).toContain('--toward ' + pend.digest);
    const wrong = mine(h, ['merge', SKILL, '--apply', out, '--toward', 'f'.repeat(64)]);
    expect(wrong.error?.code).toBe('GSKILLS_MINE_MERGE_CONFLICT');

    const older = path.join(h.root, 'older');
    expect(mergeSkill(path.join(h.paths.skills, SKILL), path.join(FIXTURES, 'skills-v1', SKILL), release(h, (s) => s.replace('Version 1.', 'Version 1b.'), 'release-old'), older).ok).toBe(true);
    const stale = mine(h, ['merge', SKILL, '--apply', older]);
    expect(stale.error?.code).toBe('GSKILLS_MINE_MERGE_CONFLICT');
    expect(text(h.copy)).toContain('Version 1.');
    expect(records(h)[SKILL].pending.state).toBe('clean');

    const ok = mine(h, ['merge', SKILL, '--apply', out, '--toward', pend.digest]);
    expect(ok.status, String(ok.error?.message)).toBe(0);
    expect(text(h.copy)).toContain('Version 2.');
    expect(text(h.copy)).toContain(MY_DESC);
  });

  test('upstream-skill-sync refuses to write its note through a link', () => {
    const h = home('carry-sidecar');
    const victim = path.join(h.root, 'victim.txt');
    fs.writeFileSync(victim, 'keep me\n');
    const out = path.join(h.root, 'merged-out');
    fs.symlinkSync(victim, out + '.gskills-merge.json');
    const r = mergeSkill(path.join(h.paths.skills, SKILL), path.join(FIXTURES, 'skills-v1', SKILL), release(h), out);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('already exists');
    expect(text(victim)).toBe('keep me\n');
    expect(fs.existsSync(out)).toBe(false);
  });
});

describe('a deferred merge', () => {
  test('blocks frontmatter level escalation until --allow-safety-change, then refreshes proactive and level fields in state.json with the base', () => {
    const h = home('carry-fields', (s) => s + '\nMy edit.\n');
    expect(readJson(h.paths.state).skills[SKILL].proactive).toBe('on-request');
    expect(prepare(h, release(h, (s) => s.replace('name: ' + SKILL, 'name: ' + SKILL + '\nproactive: always-on\nlevel: 2'))).state).toBe('safety-blocked');
    const blocked = mine(h, ['merge', SKILL]);
    expect(blocked.error?.code).toBe('GSKILLS_MINE_SAFETY_BLOCKED');
    expect(readJson(h.paths.state).skills[SKILL].proactive).toBe('on-request');
    expect(mine(h, ['merge', SKILL, '--allow-safety-change'], { isTTY: true, ask: async () => '' }).status).toBe(0);
    const rec = readJson(h.paths.state).skills[SKILL];
    expect(rec).toMatchObject({ proactive: 'always-on', level: '2' });
    expect(rec.base).toBe(records(h)[SKILL].base_digest);
  });
});

describe('rolling back merges', () => {
  test('a merge kept in the journal before it was written settles to its commit, and its rollback is not blocked by itself', () => {
    const h = home('carry-intent');
    expect(prepare(h, release(h)).state).toBe('clean');
    let intent = null;
    expect(() => applyMerges(h.paths, h.env, [SKILL], { onIntent: (a) => { intent = a; }, onApplied: () => { throw new Error('stopped before the journal was saved'); } })).toThrow('stopped');
    expect(intent.commit).toBeNull();
    const merged = rev(h, 'main');
    const [settled] = settleMerges(h.paths, h.env, [intent]);
    expect(settled.commit).toBe(merged);
    const r = rollbackMerges(h.paths, h.env, [intent], { id: 'x' });
    expect(r.later).toEqual([]);
    r.apply();
    expect(git(h.repo, 'show', 'main:skills/' + SKILL + '/SKILL.md')).toContain('Version 1.');

    const h2 = home('carry-intent-unlanded');
    expect(prepare(h2, release(h2)).state).toBe('clean');
    expect(settleMerges(h2.paths, h2.env, [{ ...intent, head_before: rev(h2, 'main') }])).toEqual([]);
  });

  test('a rollback after git gc pruned the version the edit started from puts the history back and finds that version again later', () => {
    const h = home('carry-gc');
    expect(prepare(h, release(h)).state).toBe('clean');
    const oldBase = rev(h, 'refs/gskills/base/' + SKILL);
    expect(oldBase).toBeTruthy();
    let entry = null;
    applyMerges(h.paths, h.env, [SKILL], { onApplied: ({ files: _f, ...a }) => { entry = a; } });
    git(h.repo, 'reflog', 'expire', '--expire=now', '--all');
    git(h.repo, 'gc', '--prune=now', '--quiet');
    expect(() => git(h.repo, 'cat-file', '-e', oldBase + '^{commit}')).toThrow();
    const r = rollbackMerges(h.paths, h.env, [entry], { id: 'x' }).apply();
    expect(r.base_lost).toEqual([SKILL]);
    expect(rev(h, 'refs/gskills/base/' + SKILL)).toBeNull();
    expect(records(h)[SKILL].base_ref).toBeUndefined();
    expect(git(h.repo, 'show', 'main:skills/' + SKILL + '/SKILL.md')).toContain('Version 1.');
    expect(prepare(h, release(h, undefined, 'release-again')).state).toBe('clean');
    expect(rev(h, 'refs/gskills/base/' + SKILL)).toBeTruthy();
  });

  test('a rollback puts back the update that waited before, or none', () => {
    const h = home('carry-pending');
    const before = pendingNow(h.paths, h.env, [SKILL]);
    expect(before[0]).toMatchObject({ ref: null, pending: null });
    expect(prepare(h, release(h), 'one').state).toBe('clean');
    const one = pendingNow(h.paths, h.env, [SKILL]);
    expect(prepare(h, release(h, (s) => s.replace('Version 1.', 'Version 3.'), 'release-3'), 'three').state).toBe('clean');
    rollbackMerges(h.paths, h.env, [], { id: 'x', pending: one }).apply();
    expect(rev(h, 'refs/gskills/pending/' + SKILL)).toBe(one[0].ref);
    expect(records(h)[SKILL].pending.release).toBe('one');
    rollbackMerges(h.paths, h.env, [], { id: 'y', pending: before }).apply();
    expect(rev(h, 'refs/gskills/pending/' + SKILL)).toBeNull();
    expect(records(h)[SKILL].pending).toBeUndefined();
  });
});

describe('the session-start save', () => {
  test('a looping link in a harness\'s own skills folder is skipped, not an error', () => {
    const h = home('carry-eloop');
    const own = path.join(h.env.HOME, '.claude', 'skills');
    fs.mkdirSync(own, { recursive: true });
    fs.symlinkSync(path.join(own, 'loop'), path.join(own, 'loop'));
    fs.writeFileSync(h.copy, text(h.copy) + '\nLater.\n');
    expect(() => sessionSave(h.paths, h.env, h.state)).not.toThrow();
    expect(git(h.repo, 'show', 'main:skills/' + SKILL + '/SKILL.md')).toContain('Later.');
  });
});

describe('installs', () => {
  const setup = (label) => {
    const root = testDir(label);
    const env = makeEnv(root);
    const v1 = makeSource(root, 'skills-v1');
    const v2 = makeSource(root, 'skills-v2');
    expect(install(v1, ['--yes', '--harness', 'codex'], env).status).toBe(0);
    const gs = path.join(env.HOME, '.gskills');
    const copy = path.join(gs, 'skills', SKILL, 'SKILL.md');
    fs.writeFileSync(copy, text(copy).replace(DESC, MY_DESC));
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    return { root, env, v1, v2, gs, copy, repo: path.join(gs, 'mine') };
  };
  const pendRef = (s) => { try { return git(s.repo, 'rev-parse', '-q', '--verify', 'refs/gskills/pending/' + SKILL); } catch { return null; } };
  const recs = (s) => JSON.parse(git(s.repo, 'cat-file', 'blob', 'refs/gskills/records:records.json')).skills;

  test('a rollback of an upgrade takes out the update it left waiting and puts back the one that waited before it', () => {
    const s = setup('carry-install-pending');
    expect(install(s.v2, ['--harness', 'codex', '--yes'], s.env).status).toBe(0);
    const two = pendRef(s);
    expect(two).toBeTruthy();
    const v3 = makeSource(s.root, 'skills-v2', { name: 'skills-v3' });
    const f = path.join(v3, 'skills', SKILL, 'SKILL.md');
    fs.writeFileSync(f, text(f).replace('Version 2.', 'Version 3.'));
    expect(install(v3, ['--harness', 'codex', '--yes'], s.env).status).toBe(0);
    expect(pendRef(s)).not.toBe(two);
    const back = gskills(['rollback'], s.env);
    expect(back.status, back.out).toBe(0);
    expect(pendRef(s)).toBe(two);
    expect(recs(s)[SKILL].pending.state).toBe('clean');
    expect(gskills(['rollback'], s.env).status).not.toBe(0);
  });

  test('an upgrade that drops a skill gskills no longer ships drops the update that waited for it, and its rollback puts that back', () => {
    const s = setup('carry-install-remove');
    expect(install(s.v2, ['--harness', 'codex', '--yes'], s.env).status).toBe(0);
    const two = pendRef(s);
    expect(two).toBeTruthy();
    fs.rmSync(path.dirname(s.copy), { recursive: true });
    fs.cpSync(path.join(s.v2, 'skills', SKILL), path.dirname(s.copy), { recursive: true });
    const v3 = makeSource(s.root, 'skills-v2', { name: 'skills-v3' });
    fs.rmSync(path.join(v3, 'skills', SKILL), { recursive: true });
    const up = install(v3, ['--harness', 'codex', '--yes'], s.env);
    expect(up.status, up.out).toBe(0);
    expect(fs.existsSync(s.copy)).toBe(false);
    expect(pendRef(s)).toBeNull();
    expect(recs(s)[SKILL].pending).toBeUndefined();
    expect(gskills(['rollback'], s.env).status).toBe(0);
    expect(pendRef(s)).toBe(two);
  });

  test('an install killed after a merge is written and before the journal records it resumes without merging again, and rolls back cleanly', () => {
    const s = setup('carry-install-kill');
    const killer = path.join(s.root, 'kill-after-commit.mjs');
    fs.writeFileSync(killer, "import cp from 'node:child_process';\nconst spawn = cp.spawnSync;\ncp.spawnSync = function (cmd, args, ...rest) {\n  const r = spawn.call(this, cmd, args, ...rest);\n  if (Array.isArray(args) && args.includes('update-ref') && String(rest[0]?.input ?? '').includes('refs/heads/main') && String(rest[0]?.input ?? '').includes('refs/gskills/base/')) process.kill(process.pid, 'SIGKILL');\n  return r;\n};\n");
    const killed = run(bun(), ['--preload', killer, path.join(s.v2, 'install.mjs'), '--harness', 'codex', '--mine-merge', 'auto'], s.env);
    expect(killed.status).not.toBe(0);
    const j = readJson(path.join(s.gs, 'install-journal.json'));
    expect(j.mine.merges).toHaveLength(1);
    expect(j.mine.merges[0].commit).toBeNull();
    const resumed = install(s.v2, ['--harness', 'codex', '--resume'], s.env);
    expect(resumed.status, resumed.out).toBe(0);
    expect(git(s.repo, 'log', '--format=%s', 'main', '--', 'skills/' + SKILL).split('\n').filter((l) => l.startsWith('Merge gskills'))).toHaveLength(1);
    expect(text(s.copy)).toContain('Version 2.');
    const back = gskills(['rollback'], s.env);
    expect(back.status, back.out).toBe(0);
    expect(text(s.copy)).toContain('Version 1.');
    expect(text(s.copy)).toContain(MY_DESC);
  });
});
