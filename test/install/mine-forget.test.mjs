import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { mineCommand, save } from '../../lib/install/mine.mjs';
import { gskillsPaths } from '../../lib/install/util.mjs';
import { FIXTURES, git, makeEnv, readJson, REPO, snapshot, testDir } from './helpers.mjs';

setDefaultTimeout(300_000);

// gskills mine forget: it deletes only the versions of one skill that were
// never pushed, shows what goes and what stays without any file's text, and
// needs a person in a terminal; cancelling changes nothing.
const NAME = 'private-notes';
const SECRET = 'The plan for the reorg.';

function home(label) {
  const root = testDir(label);
  const env = makeEnv(root);
  const paths = gskillsPaths(env);
  fs.cpSync(path.join(FIXTURES, 'skills-v1'), paths.skills, { recursive: true });
  fs.writeFileSync(paths.state, JSON.stringify({ level: 1, skills: {}, harnesses: { codex: {} } }));
  const h = { root, env, paths, repo: paths.mine };
  h.write = (name, body) => { fs.mkdirSync(path.join(paths.skills, name), { recursive: true }); fs.writeFileSync(path.join(paths.skills, name, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Use for ' + name + '.\n---\n\n' + body + '\n'); };
  h.save = () => save(paths, env, readJson(paths.state));
  h.run = async (args, terminal = { isTTY: false, ask: async () => '' }, env2 = env) => {
    const out = [];
    let error = null;
    let status;
    try { status = await mineCommand(args, { paths, env: env2, state: readJson(paths.state), json: true, log: (l) => out.push(l), terminal }); } catch (e) { error = e; status = e.exit; }
    const last = out.at(-1);
    return { status, error, json: last?.startsWith('{') ? JSON.parse(last) : null, text: out.join('\n') };
  };
  return h;
}

// Every ref with its commit, and every held and repository file with its bytes.
const state = (h) => ({ refs: git(h.repo, 'for-each-ref', '--format=%(refname) %(objectname)'), held: snapshot(h.paths.held), objects: git(h.repo, 'cat-file', '--batch-all-objects', '--batch-check'), backups: snapshot(h.paths.journalDir) });

function history(h) {
  h.write(NAME, 'Version one.');
  h.write('other-skill', 'Other one.');
  h.save();
  const pushed = git(h.repo, 'rev-parse', 'main');
  git(h.repo, 'update-ref', 'refs/remotes/origin/main', pushed);
  h.write(NAME, 'Version two. ' + SECRET);
  h.save();
  h.write('other-skill', 'Other two.');
  h.save();
  h.write(NAME, 'Version three. ' + SECRET);
  h.save();
  const email = 'jo.person' + '@' + 'fastmail.com';
  h.write(NAME, 'Version four. ' + SECRET + ' ' + email);
  h.save();
  return { pushed };
}

describe('gskills mine forget', () => {
  test('--dry-run --json lists every local version, ref and held copy, what stays and how to cancel, without any text of the skill', async () => {
    const h = home('forget-preview');
    const { pushed } = history(h);
    const before = state(h);
    const r = await h.run(['forget', NAME, '--dry-run']);
    expect(r.status).toBe(0);
    expect(r.text).not.toContain(SECRET);
    expect(r.text).not.toContain('fastmail');
    const v = r.json;
    expect(v.goes.versions).toHaveLength(2);
    expect(v.goes.held).toHaveLength(1);
    expect(v.goes.refs).toEqual([]);
    expect(v.stays.pushed).toEqual([{ ref: 'refs/remotes/origin/main', commit: pushed }]);
    expect(v.stays.shared_history).toContain(pushed.slice(0, 12));
    expect(v.stays.installed).toEqual([path.join(h.paths.skills, NAME)]);
    expect(v.undo).toBe(false);
    expect(v.cannot_undo).toContain('git gc --prune=now');
    expect(v.cancel).toEqual(['do nothing: review ' + v.review_id + ' expires at ' + v.expires_at, 'gskills mine forget --cancel ' + v.review_id]);
    expect(v.confirm).toBe('gskills mine forget ' + NAME + ' --confirm ' + v.digest);
    const { objects: _o, ...rest } = state(h);
    const { objects: _b, ...was } = before;
    expect(rest).toEqual(was);
  });

  test('without a terminal, or in an agent harness, it needs a person and names the terminal command; a cancelled review is refused', async () => {
    const h = home('forget-person');
    history(h);
    const before = state(h);
    const { json: v } = await h.run(['forget', NAME, '--dry-run']);
    const noTerm = await h.run(['forget', NAME, '--confirm', v.digest]);
    expect(noTerm.error.code).toBe('GSKILLS_MINE_NEEDS_PERSON');
    expect(noTerm.status).toBe(6);
    expect(noTerm.error.fix).toBe('gskills mine forget ' + NAME + ' --confirm ' + v.digest + '   (run by a person in a terminal)');
    expect(noTerm.error.context.review_id).toBe(v.review_id);
    const agent = await h.run(['forget', NAME, '--confirm', v.digest], { isTTY: true, ask: async () => NAME }, { ...h.env, CLAUDECODE: '1' });
    expect(agent.error.code).toBe('GSKILLS_MINE_NEEDS_PERSON');
    expect(agent.error.message).toContain('Claude Code');
    expect((await h.run(['forget', '--cancel', v.review_id])).json.cancelled).toBe(true);
    const stale = await h.run(['forget', NAME, '--confirm', v.digest], { isTTY: true, ask: async () => NAME });
    expect(stale.error.code).toBe('GSKILLS_MINE_REVIEW_STALE');
    const typo = await h.run(['forget', NAME], { isTTY: true, ask: async () => 'no' });
    expect(typo.json.forgotten).toBe(false);
    const { objects: _o, ...rest } = state(h);
    const { objects: _b, ...was } = before;
    expect(rest).toEqual(was);
  });

  test('confirmed in a terminal, it rewrites only unpushed history of that skill, keeps the pushed copy and other skills, and prunes the old versions', async () => {
    const h = home('forget-apply');
    const { pushed } = history(h);
    const other = git(h.repo, 'log', '--format=%s', 'main', '--', 'skills/other-skill').split('\n');
    const { json: v } = await h.run(['forget', NAME, '--dry-run']);
    const asked = [];
    const r = await h.run(['forget', NAME, '--confirm', v.digest], { isTTY: true, ask: async (q) => { asked.push(q); return NAME; } });
    expect(r.status, String(r.error?.message)).toBe(0);
    expect(asked[0]).toContain('Type ' + NAME + ' to delete these for good');
    expect(git(h.repo, 'rev-parse', 'refs/remotes/origin/main')).toBe(pushed);
    expect(git(h.repo, 'merge-base', '--is-ancestor', pushed, 'main')).toBe('');
    expect(git(h.repo, 'show', 'main:skills/' + NAME + '/SKILL.md')).toContain('Version one.');
    expect(git(h.repo, 'log', '--format=%H', pushed + '..main', '--', 'skills/' + NAME)).toBe('');
    expect(git(h.repo, 'log', '--format=%s', 'main', '--', 'skills/other-skill').split('\n')).toEqual(other);
    expect(git(h.repo, 'show', 'main:skills/other-skill/SKILL.md')).toContain('Other two.');
    expect(git(h.repo, 'cat-file', '--batch-all-objects', '--batch')).not.toContain(SECRET);
    for (const x of v.goes.versions) expect(spawnSync('git', ['-C', h.repo, 'cat-file', '-e', x.commit]).status).not.toBe(0);
    expect(fs.existsSync(path.join(h.paths.held, NAME))).toBe(false);
    expect(fs.readFileSync(path.join(h.paths.skills, NAME, 'SKILL.md'), 'utf8')).toContain('Version four.');
    expect(h.save().saved).toEqual([]);
    expect((await h.run(['forget', NAME, '--dry-run'])).error.code).toBe('GSKILLS_USAGE');
  });

  test('a review past its expiry is stale, and forgetting a skill with no local version leaves every commit id and deletes its upgrade difference', async () => {
    const h = home('forget-expired');
    history(h);
    const before = state(h);
    const { json: v } = await h.run(['forget', NAME, '--dry-run']);
    const file = path.join(h.paths.gskills, 'reviews', v.review_id + '.json');
    fs.writeFileSync(file, JSON.stringify({ ...readJson(file), expires_at: new Date(0).toISOString() }));
    const late = await h.run(['forget', NAME, '--confirm', v.digest], { isTTY: true, ask: async () => NAME });
    expect(late.error.code).toBe('GSKILLS_MINE_REVIEW_STALE');
    expect(late.status).toBe(7);
    const { objects: _o, ...rest } = state(h);
    const { objects: _b, ...was } = before;
    expect(rest).toEqual(was);

    const main = git(h.repo, 'rev-parse', 'main');
    const log = git(h.repo, 'log', '--format=%H %s', 'main');
    fs.mkdirSync(path.join(h.paths.held, 'loose-notes', '20261201T000000Z'), { recursive: true });
    fs.writeFileSync(path.join(h.paths.held, 'loose-notes', '20261201T000000Z', 'SKILL.md'), '---\nname: loose-notes\ndescription: Use for loose notes.\n---\n\n' + SECRET + '\n');
    fs.mkdirSync(h.paths.diffs, { recursive: true });
    fs.writeFileSync(path.join(h.paths.diffs, 'loose-notes.patch'), SECRET + '\n');
    const { json: w } = await h.run(['forget', 'loose-notes', '--dry-run']);
    expect(w.goes.versions).toEqual([]);
    expect(w.goes.diffs).toEqual([path.join(h.paths.diffs, 'loose-notes.patch')]);
    const r = await h.run(['forget', 'loose-notes', '--confirm', w.digest], { isTTY: true, ask: async () => 'loose-notes' });
    expect(r.status, String(r.error?.message)).toBe(0);
    expect(git(h.repo, 'rev-parse', 'main')).toBe(main);
    expect(git(h.repo, 'log', '--format=%H %s', 'main')).toBe(log);
    expect(fs.existsSync(path.join(h.paths.diffs, 'loose-notes.patch'))).toBe(false);
    expect(fs.existsSync(path.join(h.paths.held, 'loose-notes'))).toBe(false);
  });

  test('a version on a merged side branch is forgotten too, and a merge is rewritten rather than kept with its side branch', async () => {
    const h = home('forget-merge');
    h.write(NAME, 'Version one.');
    h.write('other-skill', 'Other one.');
    h.save();
    const pushed = git(h.repo, 'rev-parse', 'main');
    git(h.repo, 'update-ref', 'refs/remotes/origin/main', pushed);
    const idx = { ...h.env, GIT_INDEX_FILE: path.join(h.root, 'side-index') };
    const g2 = (...a) => { const r = spawnSync('git', ['-C', h.repo, ...a], { env: { ...process.env, ...idx }, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); return r.stdout.trim(); };
    fs.writeFileSync(path.join(h.root, 'side.md'), '---\nname: ' + NAME + '\ndescription: Use for ' + NAME + '.\n---\n\n' + SECRET + '\n');
    g2('read-tree', pushed);
    g2('update-index', '--cacheinfo', '100644,' + g2('hash-object', '-w', path.join(h.root, 'side.md')) + ',skills/' + NAME + '/SKILL.md');
    const x = g2('commit-tree', g2('write-tree'), '-p', pushed, '-m', 'side');
    const x2 = g2('commit-tree', git(h.repo, 'rev-parse', pushed + '^{tree}'), '-p', x, '-m', 'side back');
    h.write('other-skill', 'Other two.');
    h.save();
    const y = git(h.repo, 'rev-parse', 'main');
    git(h.repo, 'update-ref', 'refs/heads/main', g2('commit-tree', git(h.repo, 'rev-parse', y + '^{tree}'), '-p', y, '-p', x2, '-m', 'merge by hand'));
    const { json: v } = await h.run(['forget', NAME, '--dry-run']);
    expect(v.goes.versions.map((c) => c.commit)).toEqual([x2, x]);
    const r = await h.run(['forget', NAME, '--confirm', v.digest], { isTTY: true, ask: async () => NAME });
    expect(r.status, String(r.error?.message)).toBe(0);
    expect(spawnSync('git', ['-C', h.repo, 'cat-file', '-e', x]).status).not.toBe(0);
    expect(git(h.repo, 'cat-file', '--batch-all-objects', '--batch')).not.toContain(SECRET);
    expect(git(h.repo, 'show', 'main:skills/other-skill/SKILL.md')).toContain('Other two.');
  });

  test('the cancel transcript with stdin closed leaves every ref and held file byte for byte as it was', () => {
    const h = home('forget-cancel');
    history(h);
    const before = state(h);
    const cli = (...args) => {
      const r = spawnSync(process.execPath, [path.join(REPO, 'lib', 'install', 'cli.mjs'), 'mine', ...args, '--json'], { env: h.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      const err = r.stderr.trim().split('\n').reverse().find((l) => l.startsWith('{"error"'));
      return { status: r.status, out: r.stdout, json: r.stdout.trim() ? JSON.parse(r.stdout.trim().split('\n').pop()) : null, error: err ? JSON.parse(err).error : null };
    };
    const dry = cli('forget', NAME, '--dry-run');
    expect(dry.status).toBe(0);
    expect(dry.out).not.toContain(SECRET);
    const ask = cli('forget', NAME);
    expect(ask.status).toBe(6);
    expect(ask.error).toMatchObject({ code: 'GSKILLS_MINE_NEEDS_PERSON', outcome: 'waiting' });
    const confirm = cli('forget', NAME, '--confirm', dry.json.digest);
    expect(confirm.status).toBe(6);
    expect(confirm.error.fix).toContain('--confirm ' + dry.json.digest);
    const cancel = cli('forget', '--cancel', dry.json.review_id);
    expect(cancel.status).toBe(0);
    expect(cancel.json).toMatchObject({ cancelled: true, existed: true });
    expect(cli('forget', NAME, '--confirm', dry.json.digest).status).toBe(6);
    expect(state(h)).toEqual(before);
  });

  test('local branches and stashes are disclosed in stays.other_refs without shielding main from being rewritten', async () => {
    const h = home('forget-other-refs');
    h.write(NAME, 'Version one.');
    h.write('other-skill', 'Other one.');
    h.save();
    const pushed = git(h.repo, 'rev-parse', 'main');
    git(h.repo, 'update-ref', 'refs/remotes/origin/main', pushed);
    h.write(NAME, 'Version two. ' + SECRET);
    h.save();
    const tip = git(h.repo, 'rev-parse', 'main');
    git(h.repo, 'update-ref', 'refs/heads/backup', pushed);
    fs.writeFileSync(path.join(h.repo, 'scratch.txt'), 'untracked-work\n');
    git(h.repo, 'add', 'scratch.txt');
    git(h.repo, 'stash', 'push', '-m', 'unrelated-stash');

    const { json: v } = await h.run(['forget', NAME, '--dry-run']);
    expect(v.goes.versions.map((c) => c.commit)).toEqual([tip]);
    expect(v.stays.other_refs.map((r) => r.ref).sort()).toEqual(['refs/heads/backup', 'stash@{0}']);

    const r = await h.run(['forget', NAME, '--confirm', v.digest], { isTTY: true, ask: async () => NAME });
    expect(r.status, String(r.error?.message)).toBe(0);
    expect(git(h.repo, 'rev-parse', 'refs/heads/backup')).toBe(pushed);
    expect(git(h.repo, 'log', '-p', 'main')).not.toContain(SECRET);
    expect(git(h.repo, 'show', 'main:skills/' + NAME + '/SKILL.md')).toContain('Version one.');
  });

  test('forget fails closed when git for-each-ref fails', async () => {
    const h = home('forget-fail-closed');
    history(h);
    const binDir = path.join(h.root, 'fake-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
    const wrapper = path.join(binDir, 'git');
    fs.writeFileSync(wrapper, '#!/usr/bin/env bash\nfor a in "$@"; do if [ "$a" = "for-each-ref" ]; then echo "boom" >&2; exit 2; fi; done\nexec ' + JSON.stringify(realGit) + ' "$@"\n', { mode: 0o755 });
    const badEnv = { ...h.env, PATH: binDir + ':' + h.env.PATH };
    const r = await h.run(['forget', NAME, '--dry-run'], undefined, badEnv);
    expect(r.status).not.toBe(0);
    expect(r.error).toBeTruthy();
  });

  test('forget drops only forgotten commits from main reflog, preserving a recently reset commit of another skill and older stash entries', async () => {
    const h = home('forget-reflog-scope');
    h.write(NAME, 'Version one.');
    h.write('other-skill', 'Other one.');
    h.save();
    const pushed = git(h.repo, 'rev-parse', 'main');
    git(h.repo, 'update-ref', 'refs/remotes/origin/main', pushed);

    // Create a commit of another skill, then reset main back so it lives only in main's reflog.
    h.write('other-skill', 'Other reset-only secret.');
    h.save();
    const resetOther = git(h.repo, 'rev-parse', 'main');
    git(h.repo, 'reset', '--hard', pushed);

    // Create two stash entries (stash@{1} lives only in refs/stash's reflog).
    fs.writeFileSync(path.join(h.repo, 'stash-note.txt'), 'first-stash-entry\n');
    git(h.repo, 'add', 'stash-note.txt');
    git(h.repo, 'stash', 'push', '-m', 'first-stash');
    fs.writeFileSync(path.join(h.repo, 'stash-note.txt'), 'second-stash-entry\n');
    git(h.repo, 'add', 'stash-note.txt');
    git(h.repo, 'stash', 'push', '-m', 'second-stash');

    // Now add a local version of NAME to forget.
    h.write(NAME, 'Version two. ' + SECRET);
    h.save();

    const { json: v } = await h.run(['forget', NAME, '--dry-run']);
    const r = await h.run(['forget', NAME, '--confirm', v.digest], { isTTY: true, ask: async () => NAME });
    expect(r.status, String(r.error?.message)).toBe(0);

    // Forgotten secret is pruned, while the reset commit of other-skill and both stash entries survive.
    const allObjects = git(h.repo, 'cat-file', '--batch-all-objects', '--batch');
    expect(allObjects).not.toContain(SECRET);
    expect(spawnSync('git', ['-C', h.repo, 'cat-file', '-e', resetOther]).status).toBe(0);
    expect(allObjects).toContain('Other reset-only secret.');
    expect(git(h.repo, 'stash', 'list')).toContain('first-stash');
    expect(git(h.repo, 'stash', 'list')).toContain('second-stash');
  });

  test('forget prunes a version of the forgotten skill that only main reflog holds', async () => {
    const h = home('forget-reflog-only');
    h.write(NAME, 'Version one.');
    h.save();
    const pushed = git(h.repo, 'rev-parse', 'main');
    git(h.repo, 'update-ref', 'refs/remotes/origin/main', pushed);
    h.write(NAME, 'Version reset. ' + SECRET);
    h.save();
    git(h.repo, 'reset', '--hard', pushed);
    h.write(NAME, 'Version two.');
    h.save();
    const { json: v } = await h.run(['forget', NAME, '--dry-run']);
    expect(v.goes.reflog_versions.length).toBeGreaterThanOrEqual(1);
    const r = await h.run(['forget', NAME, '--confirm', v.digest], { isTTY: true, ask: async () => NAME });
    expect(r.status, String(r.error?.message)).toBe(0);
    expect(git(h.repo, 'cat-file', '--batch-all-objects', '--batch')).not.toContain(SECRET);
  });

  test('forget previews and prunes a reflog-only version even when main has no local version, keeps mixed reset tips intact, protects older stash entries, and leaves refs/gskills/local/followed/* untouched', async () => {
    const h = home('forget-edge-cases');
    h.write(NAME, 'Version one.');
    h.write('other-skill', 'Other one.');
    h.save();
    const pushed = git(h.repo, 'rev-parse', 'main');
    git(h.repo, 'update-ref', 'refs/remotes/origin/main', pushed);

    // 1. Reflog-only version when main has NO local version of NAME
    h.write(NAME, 'Reflog-only. ' + SECRET);
    h.save();
    git(h.repo, 'reset', '--hard', pushed);
    const { json: vOnly } = await h.run(['forget', NAME, '--dry-run']);
    expect(vOnly.goes.versions).toEqual([]);
    expect(vOnly.goes.reflog_versions).toHaveLength(1);
    const rOnly = await h.run(['forget', NAME, '--confirm', vOnly.digest], { isTTY: true, ask: async () => NAME });
    expect(rOnly.status, String(rOnly.error?.message)).toBe(0);
    expect(git(h.repo, 'cat-file', '--batch-all-objects', '--batch')).not.toContain(SECRET);

    // 2. Mixed reset tip (save NAME, then save other-skill, then reset before both): other-skill survives and appears in stays.other_refs
    h.write(NAME, 'Mixed A.');
    h.save();
    h.write('other-skill', 'Mixed B unique edit.');
    h.save();
    const mixedTip = git(h.repo, 'rev-parse', 'main');
    git(h.repo, 'reset', '--hard', pushed);
    h.write(NAME, 'Pure local. ' + SECRET);
    h.save();
    const { json: vMixed } = await h.run(['forget', NAME, '--dry-run']);
    expect(vMixed.stays.other_refs.some((x) => x.commit === mixedTip && x.mixed === true)).toBe(true);
    const rMixed = await h.run(['forget', NAME, '--confirm', vMixed.digest], { isTTY: true, ask: async () => NAME });
    expect(rMixed.status, String(rMixed.error?.message)).toBe(0);
    expect(spawnSync('git', ['-C', h.repo, 'cat-file', '-e', mixedTip]).status).toBe(0);
    expect(git(h.repo, 'cat-file', '--batch-all-objects', '--batch')).toContain('Mixed B unique edit.');
    expect(git(h.repo, 'cat-file', '--batch-all-objects', '--batch')).not.toContain(SECRET);

    // 3. Older stash entry (stash@{1}) holding NAME appears in stays.other_refs
    fs.writeFileSync(path.join(h.repo, 'skills', NAME, 'SKILL.md'), '---\nname: ' + NAME + '\ndescription: Stashed.\n---\n\nOlder stash copy.\n');
    git(h.repo, 'add', 'skills/' + NAME + '/SKILL.md');
    git(h.repo, 'stash', 'push', '-m', 'older-stash-with-skill');
    fs.writeFileSync(path.join(h.repo, 'unrelated.txt'), 'top-stash\n');
    git(h.repo, 'add', 'unrelated.txt');
    git(h.repo, 'stash', 'push', '-m', 'newer-unrelated-stash');
    h.write(NAME, 'After stash. ' + SECRET);
    h.save();
    const { json: vStash } = await h.run(['forget', NAME, '--dry-run']);
    expect(vStash.stays.other_refs.some((x) => x.ref === 'stash@{1}')).toBe(true);

    // 4. Forgetting skill named followed deletes refs/gskills/local/skills/followed while keeping refs/gskills/local/followed/...
    git(h.repo, 'update-ref', 'refs/gskills/local/followed/demo/unit', pushed);
    git(h.repo, 'update-ref', 'refs/gskills/local/skills/followed', pushed);
    const { json: vFol } = await h.run(['forget', 'followed', '--dry-run']);
    expect(vFol.goes.refs.map((r) => r.ref)).toEqual(['refs/gskills/local/skills/followed']);
    const rFol = await h.run(['forget', 'followed', '--confirm', vFol.digest], { isTTY: true, ask: async () => 'followed' });
    expect(rFol.status, String(rFol.error?.message)).toBe(0);
    expect(git(h.repo, 'rev-parse', 'refs/gskills/local/followed/demo/unit')).toBe(pushed);
    expect(spawnSync('git', ['-C', h.repo, 'rev-parse', '-q', '--verify', 'refs/gskills/local/skills/followed']).status).not.toBe(0);
  });

  test('forget prunes every version when the skill is the only content of unpushed history and discloses a reset other-skill tip built on main', async () => {
    // 1. Unpushed history holding ONLY the forgotten skill deletes main and still prunes HEAD's reflog
    const h = home('forget-only-skill');
    fs.rmSync(h.paths.skills, { recursive: true, force: true });
    h.write(NAME, 'One. ' + SECRET);
    h.save();
    h.write(NAME, 'Two. ' + SECRET);
    h.save();
    const { json: v } = await h.run(['forget', NAME, '--dry-run']);
    const r = await h.run(['forget', NAME, '--confirm', v.digest], { isTTY: true, ask: async () => NAME });
    expect(r.status, String(r.error?.message)).toBe(0);
    expect(r.json.left).toEqual([]);
    expect(git(h.repo, 'cat-file', '--batch-all-objects', '--batch')).not.toContain(SECRET);

    // 2. Save A on main, save B on top of A, reset main back to A: B's reflog tip reaches A and is disclosed in stays.other_refs
    const h2 = home('forget-reset-on-main');
    h2.write(NAME, 'A on main. ' + SECRET);
    h2.save();
    const aCommit = git(h2.repo, 'rev-parse', 'main');
    h2.write('other-skill', 'B on top of A.');
    h2.save();
    const bCommit = git(h2.repo, 'rev-parse', 'main');
    git(h2.repo, 'reset', '--hard', aCommit);
    const { json: v2 } = await h2.run(['forget', NAME, '--dry-run']);
    expect(v2.stays.other_refs.some((x) => x.commit === bCommit && x.mixed === true)).toBe(true);
    expect(v2.stays.pinned_versions).toContain(aCommit);
    expect(v2.cannot_undo).toContain('stay in git\'s object store');

    // 3. Reset tip sitting on top of another skill already on main is classified pure (not mixed) and pruned
    const h3 = home('forget-reset-after-other');
    h3.write(NAME, 'Base.');
    h3.save();
    const p3 = git(h3.repo, 'rev-parse', 'main');
    git(h3.repo, 'update-ref', 'refs/remotes/origin/main', p3);
    h3.write('other-skill', 'Unpushed B on main.');
    h3.save();
    const bOnMain = git(h3.repo, 'rev-parse', 'main');
    h3.write(NAME, 'Reset private A. ' + SECRET);
    h3.save();
    git(h3.repo, 'reset', '--hard', bOnMain);
    h3.write(NAME, 'Newer A.');
    h3.save();
    const { json: v3 } = await h3.run(['forget', NAME, '--dry-run']);
    expect(v3.goes.reflog_versions).toHaveLength(1);
    expect(v3.stays.other_refs).toEqual([]);
    const r3 = await h3.run(['forget', NAME, '--confirm', v3.digest], { isTTY: true, ask: async () => NAME });
    expect(r3.status, String(r3.error?.message)).toBe(0);
    expect(git(h3.repo, 'cat-file', '--batch-all-objects', '--batch')).not.toContain(SECRET);
    expect(git(h3.repo, 'show', 'main:skills/other-skill/SKILL.md')).toContain('Unpushed B on main.');

    // 4. Another local branch's moved reflog (both main tip and keep-local commit) is pruned, and live tip holding a keep-local commit is reported in pinned_versions and left
    const h4 = home('forget-branch-reflog');
    h4.write(NAME, 'Version one.');
    h4.write('other-skill', 'Other one.');
    h4.save();
    const p4 = git(h4.repo, 'rev-parse', 'main');
    git(h4.repo, 'update-ref', 'refs/remotes/origin/main', p4);
    h4.write(NAME, 'Version two. ' + SECRET);
    h4.save();
    const tip4 = git(h4.repo, 'rev-parse', 'main');
    git(h4.repo, 'update-ref', '-m', 'mk', 'refs/heads/backup', tip4);
    git(h4.repo, 'update-ref', '-m', 'mv', 'refs/heads/backup', p4);
    const { json: v4 } = await h4.run(['forget', NAME, '--dry-run']);
    const r4 = await h4.run(['forget', NAME, '--confirm', v4.digest], { isTTY: true, ask: async () => NAME });
    expect(r4.status, String(r4.error?.message)).toBe(0);
    expect(r4.json.left).toEqual([]);
    expect(git(h4.repo, 'rev-parse', 'refs/heads/backup')).toBe(p4);
    expect(git(h4.repo, 'cat-file', '--batch-all-objects', '--batch')).not.toContain(SECRET);

    // 5. Interrupted refs/gskills/migrating/local-skills is visible to forget skills and deleted on confirm
    const kTree = git(h4.repo, 'rev-parse', p4 + '^{tree}');
    const kCommit = git(h4.repo, 'commit-tree', kTree, '-m', 'migrating local skills');
    git(h4.repo, 'update-ref', 'refs/gskills/migrating/local-skills', kCommit);
    const { json: vMig } = await h4.run(['forget', 'skills', '--dry-run']);
    expect(vMig.goes.refs.map((x) => x.ref)).toContain('refs/gskills/migrating/local-skills');
    const rMig = await h4.run(['forget', 'skills', '--confirm', vMig.digest], { isTTY: true, ask: async () => 'skills' });
    expect(rMig.status, String(rMig.error?.message)).toBe(0);
    expect(rMig.json.left).toEqual([]);
    expect(spawnSync('git', ['-C', h4.repo, 'rev-parse', '-q', '--verify', 'refs/gskills/migrating/local-skills']).status).not.toBe(0);

    // 6. A keep-local ref pinned by another branch's live tip is disclosed in pinned_versions and reported in left
    const kLocal = git(h4.repo, 'commit-tree', kTree, '-m', 'keep-local secret');
    git(h4.repo, 'update-ref', 'refs/gskills/local/skills/pinned-local', kLocal);
    git(h4.repo, 'update-ref', 'refs/heads/pin-branch', kLocal);
    const { json: vPin } = await h4.run(['forget', 'pinned-local', '--dry-run']);
    expect(vPin.stays.pinned_versions).toContain(kLocal);
    const rPin = await h4.run(['forget', 'pinned-local', '--confirm', vPin.digest], { isTTY: true, ask: async () => 'pinned-local' });
    expect(rPin.status, String(rPin.error?.message)).toBe(0);
    expect(rPin.json.left).toContain(kLocal);
  });
});
