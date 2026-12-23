import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { applyMerges, mineCommand, prepareMerges, save, sessionSave } from '../../lib/install/mine.mjs';
import { recordFor } from '../../lib/install/levels.mjs';
import { gskillsPaths, hashTree, parseFrontmatter, treeDigest } from '../../lib/install/util.mjs';
import { mergeSkill } from '../../skills/upstream-skill-sync/scripts/merge.mjs';
import { bun, FIXTURES, git, gskills, install, makeLinkedEnv as makeEnv, makeSource, readJson, run, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

// The ten review notes carried from the upgrade-merge pull request: what a
// waiting update may hold, how a hand merge is matched to it, and two crashes of the session-start save.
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

  test('an upgrade that drops a skill gskills no longer ships drops the update that waited for it', () => {
    const s = setup('carry-install-remove');
    expect(install(s.v2, ['--harness', 'codex', '--yes'], s.env).status).toBe(0);
    expect(pendRef(s)).toBeTruthy();
    fs.rmSync(path.dirname(s.copy), { recursive: true });
    fs.cpSync(path.join(s.v2, 'skills', SKILL), path.dirname(s.copy), { recursive: true });
    const v3 = makeSource(s.root, 'skills-v2', { name: 'skills-v3' });
    fs.rmSync(path.join(v3, 'skills', SKILL), { recursive: true });
    const up = install(v3, ['--harness', 'codex', '--yes'], s.env);
    expect(up.status, up.out).toBe(0);
    expect(fs.existsSync(s.copy)).toBe(false);
    expect(pendRef(s)).toBeNull();
    expect(recs(s)[SKILL].pending).toBeUndefined();
  });

  test.each([false, true])('an install killed after a merge is in the history and before it is written finishes without merging again (edited since: %s)', (edited) => {
    const s = setup('carry-install-kill');
    const killer = path.join(s.root, 'kill-after-commit.mjs');
    fs.writeFileSync(killer, "import cp from 'node:child_process';\nconst spawn = cp.spawnSync;\ncp.spawnSync = function (cmd, args, ...rest) {\n  const r = spawn.call(this, cmd, args, ...rest);\n  if (Array.isArray(args) && args.includes('update-ref') && String(rest[0]?.input ?? '').includes('refs/heads/main') && String(rest[0]?.input ?? '').includes('refs/gskills/base/')) process.kill(process.pid, 'SIGKILL');\n  return r;\n};\n");
    const killed = run(bun(), ['--preload', killer, path.join(s.v2, 'install.mjs'), '--harness', 'codex', '--mine-merge', 'auto'], s.env);
    expect(killed.status).not.toBe(0);
    expect(text(s.copy)).toContain('Version 1.');
    if (edited) fs.appendFileSync(s.copy, '\nmy edit after the kill\n');
    const beside = (pid) => path.join(path.dirname(path.dirname(s.copy)), '.' + SKILL + '.new-' + pid);
    for (const [pid, file, data] of [[4242, 'notes.md', 'my notes'], [4243, 'SKILL.md', '---\nname: ']]) {
      fs.mkdirSync(beside(pid));
      fs.writeFileSync(path.join(beside(pid), file), data);
    }
    const again = install(s.v2, ['--harness', 'codex', '--mine-merge', 'auto'], s.env);
    expect([4242, 4243].map((pid) => fs.existsSync(beside(pid)))).toEqual([true, false]);
    expect(again.status, again.out).toBe(0);
    expect(git(s.repo, 'log', '--format=%s', 'main', '--', 'skills/' + SKILL).split('\n').filter((l) => l.startsWith('Merge gskills'))).toHaveLength(1);
    expect(text(s.copy)).toContain(edited ? 'my edit after the kill' : 'Version 2.');
    expect(again.out.includes('Kept the edit made to ')).toBe(edited);
    expect(text(s.copy)).toContain(MY_DESC);
  });
});
