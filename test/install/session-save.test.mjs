import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pluginSkills } from '../../lib/install/claude.mjs';
import { save, SESSION_BUDGET_MS, SESSION_CEILING_MS, sessionSave, status } from '../../lib/install/mine.mjs';
import { installedDigest } from '../../lib/install/receipt.mjs';
import { gskillsPaths, hashTree, treeDigest, writeJson } from '../../lib/install/util.mjs';
import { FIXTURES, git, makeEnv, REPO, shimBin, testDir, whichReal } from './helpers.mjs';

setDefaultTimeout(120_000);

// The save at session start (gskills' SessionStart hook), and the PR 2 fixes it
// carries: a new file copied into the other copy keeps a private mode, the
// other copy is written only after the commit, and held copies sort by age.
const HOOK = path.join(REPO, 'hooks', 'gskills-hook.mjs');
const SKILL = 'fixture-plain-helper';
const BRIEF = '<session_start_brief>';

// A gskills home as an install leaves it, without running the installer: the
// fixture skills in ~/.gskills/skills (and in the copy Claude Code loads, with
// claude-code), and a state.json whose session-start brief names one of them.
function home(label, { harness = 'codex', extra = {} } = {}) {
  const root = testDir(label);
  const env = makeEnv(root, extra);
  const paths = gskillsPaths(env);
  fs.cpSync(path.join(FIXTURES, 'skills-v1'), paths.skills, { recursive: true });
  const names = fs.readdirSync(paths.skills).filter((n) => fs.existsSync(path.join(paths.skills, n, 'SKILL.md')));
  const state = { level: 1, skills_dir: paths.skills, skills: Object.fromEntries(names.map((n) => [n, { digest: treeDigest(hashTree(path.join(paths.skills, n), { markLinks: true })) }])), harnesses: { [harness]: {} }, session_start: { [harness]: [{ name: SKILL, id: SKILL, path: path.join(paths.skills, SKILL, 'SKILL.md') }] } };
  if (harness === 'claude-code') {
    fs.cpSync(path.join(FIXTURES, 'skills-v1'), pluginSkills(paths), { recursive: true });
    state.plugin_digests = Object.fromEntries(names.map((n) => [n, installedDigest(path.join(pluginSkills(paths), n))]));
  }
  fs.writeFileSync(paths.state, JSON.stringify(state));
  return { root, env, paths, state, repo: paths.mine };
}

const ownSkill = (h, name) => {
  fs.mkdirSync(path.join(h.paths.skills, name), { recursive: true });
  fs.writeFileSync(path.join(h.paths.skills, name, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Use when the user asks for ' + name + '.\n---\n\nDo it.\n');
};
const edit = (h, text = '\nMy edit.\n', name = SKILL) => fs.appendFileSync(path.join(h.paths.skills, name, 'SKILL.md'), text);
const savedSkills = (h) => (fs.existsSync(h.repo) ? git(h.repo, 'ls-tree', '--name-only', 'main:skills').split('\n').filter(Boolean) : []);
const commitsOf = (h, name) => git(h.repo, 'log', '--format=%H', 'main', '--', 'skills/' + name).split('\n').filter(Boolean);
const harnessSkill = (h, dir, name) => {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, name, 'SKILL.md'), '---\nname: ' + name + '\n---\n');
};

// Runs the hook as the harness does, and returns its exit code, the context it
// adds and the line about the user's own skills.
function fire(h, { env = h.env, source = 'startup', harness = 'codex' } = {}) {
  const r = spawnSync(process.execPath, [HOOK, 'session-start', '--harness', harness], { input: JSON.stringify({ source }), encoding: 'utf8', env });
  const text = r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
  return { status: r.status, text, line: text.match(/<gskills_mine>\n[^:]+: (.*)\n<\/gskills_mine>/)?.[1] ?? null };
}
const fireAsync = (h) => new Promise((resolve) => {
  const p = spawn(process.execPath, [HOOK, 'session-start', '--harness', 'codex'], { env: h.env });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.on('close', (status) => resolve({ status, text: out.trim() ? JSON.parse(out).hookSpecificOutput.additionalContext : '' }));
  p.stdin.end(JSON.stringify({ source: 'startup' }));
});

describe('the save at session start', () => {
  test('the first save tracks baseline harness folders, saves new ones, names skipped .git checkouts once, and then stays quiet', () => {
    const h = home('session-first');
    const claudeOwn = path.join(h.env.HOME, '.claude', 'skills');
    harnessSkill(h, claudeOwn, 'already-there');
    const baseline = sessionSave(h.paths, h.env, h.state);
    expect(baseline).not.toBeNull();
    expect(baseline.created).toBe(true);
    expect(baseline.tracked_saved.map((s) => s.skill)).toEqual(['already-there']);
    expect(fs.existsSync(h.repo)).toBe(true);
    expect(fs.existsSync(path.join(h.paths.skills, 'already-there'))).toBe(false);

    edit(h);
    ownSkill(h, 'my-notes');
    harnessSkill(h, claudeOwn, 'agent-wrote-this');
    harnessSkill(h, path.join(h.env.HOME, '.agents', 'skills'), 'from-codex');
    fs.mkdirSync(path.join(claudeOwn, 'a-checkout', '.git'), { recursive: true });
    fs.writeFileSync(path.join(claudeOwn, 'a-checkout', 'SKILL.md'), 'x\n');
    const first = fire(h);
    expect(first.status).toBe(0);
    expect(first.text).toContain(BRIEF);
    let combined = first.line ?? '';
    for (let i = 0; i < 4 && combined.includes('GSKILLS_MINE_SLOW'); i++) {
      const more = fire(h);
      if (more.line) combined += ' ' + more.line;
      if (!more.line || !more.line.includes('GSKILLS_MINE_SLOW')) break;
    }
    expect(combined).toContain('gskills saved your own skills: ' + SKILL + ', my-notes');
    expect(combined).toContain('Tracking agent-wrote-this');
    expect(combined).toContain('from-codex');
    expect(combined).toContain('Skipped harness folder not tracked: ' + path.join(claudeOwn, 'a-checkout'));
    expect(combined).not.toContain('already-there');
    expect(savedSkills(h)).toEqual([SKILL, 'my-notes']);

    const again = fire(h);
    expect(again.text).toContain(BRIEF);
    expect(again.line).toBeNull();
    edit(h, 'Second edit.\n');
    expect(fire(h).line).toBe('gskills saved your own skills: ' + SKILL + ' (gskills mine log lists every version).');
    expect(commitsOf(h, SKILL)).toHaveLength(2);
  });

  test('with nothing changed it runs no git and reads no skill, and a resumed session saves without the brief', () => {
    const h = home('session-hot');
    const log = path.join(h.root, 'git-calls');
    const shim = shimBin(h.root, { git: 'echo "$@" >> ' + JSON.stringify(log) + '\nexec ' + JSON.stringify(whichReal('git')) + ' "$@"' });
    h.env.PATH = shim + ':' + h.env.PATH;
    edit(h);
    expect(sessionSave(h.paths, h.env, h.state).saved).toEqual([SKILL]);
    expect(sessionSave(h.paths, h.env, h.state)).toBeNull();
    fs.rmSync(log, { force: true });
    expect(sessionSave(h.paths, h.env, h.state)).toBeNull();
    expect(fs.existsSync(log)).toBe(false);

    edit(h, 'Resumed.\n');
    const resumed = fire(h, { source: 'resume' });
    expect(resumed.text).not.toContain(BRIEF);
    expect(resumed.line).toContain('saved your own skills: ' + SKILL);
  });

  test('two sessions starting at once save each skill once, and both print the brief', async () => {
    const h = home('session-race');
    const names = Array.from({ length: 6 }, (_, i) => 'mine-' + i);
    for (const n of names) ownSkill(h, n);
    const [a, b] = await Promise.all([fireAsync(h), fireAsync(h)]);
    for (const r of [a, b]) {
      expect(r.status).toBe(0);
      expect(r.text).toContain(BRIEF);
    }
    expect([a, b].filter((r) => r.text.includes('<gskills_mine>')).length).toBeGreaterThanOrEqual(1);
    expect(savedSkills(h).length).toBeGreaterThan(0);
    // What the two didn't fit in the one-second budget (on a slow machine) is
    // left to later sessions, as the budget test below checks; here only that
    // nothing is saved twice and no lock is left matters.
    for (let i = 0; i < 20 && savedSkills(h).length < names.length; i++) sessionSave(h.paths, h.env, h.state);
    expect(savedSkills(h)).toEqual(names);
    for (let i = 0; i < 6; i++) expect(commitsOf(h, 'mine-' + i)).toHaveLength(1);
    expect(fs.existsSync(h.repo + '.lock')).toBe(false);
    expect(fs.existsSync(path.join(h.paths.gskills, 'install.lock'))).toBe(false);
  });

  test('a save while an install or another save holds its lock is skipped, and the next session saves', () => {
    const h = home('session-locked');
    edit(h);
    const sleeper = spawn('sleep', ['30']);
    try {
      fs.writeFileSync(path.join(h.paths.gskills, 'install.lock'), sleeper.pid + '\n');
      const during = fire(h);
      expect(during.status).toBe(0);
      expect(during.text).toContain(BRIEF);
      expect(during.line).toBeNull();
      expect(fs.existsSync(h.repo)).toBe(false);
      expect(fs.readFileSync(path.join(h.paths.gskills, 'install.lock'), 'utf8')).toBe(sleeper.pid + '\n');
      fs.rmSync(path.join(h.paths.gskills, 'install.lock'));

      fs.writeFileSync(h.repo + '.lock', sleeper.pid + ' held\n');
      expect(fire(h).line).toBeNull();
      expect(fs.existsSync(h.repo)).toBe(false);
      fs.rmSync(h.repo + '.lock');
    } finally { sleeper.kill(); }
    expect(fire(h).line).toContain('saved ' + SKILL);
  });

  test('a batch bigger than the one-second budget saves what fits, stops on time and finishes over later sessions', () => {
    const h = home('session-budget');
    h.env.PATH = shimBin(h.root, { git: 'sleep 0.02\nexec ' + JSON.stringify(whichReal('git')) + ' "$@"' }) + ':' + h.env.PATH;
    const names = Array.from({ length: 6 }, (_, i) => 'batch-' + i);
    for (const n of names) ownSkill(h, n);
    const lines = [];
    for (let i = 0; i < 20 && savedSkills(h).length < names.length; i++) {
      const before = savedSkills(h).length;
      const r = sessionSave(h.paths, h.env, h.state);
      expect(savedSkills(h).length).toBeGreaterThan(before);
      lines.push(r?.line ?? null);
    }
    expect(savedSkills(h)).toEqual(names);
    for (let i = 0; i < 3 && git(h.repo, 'status', '--porcelain'); i++) sessionSave(h.paths, h.env, h.state);
    expect(git(h.repo, 'status', '--porcelain')).toBe('');
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0]).toContain('(GSKILLS_MINE_SLOW); the next session start carries on');
    for (const n of names) expect(commitsOf(h, n)).toHaveLength(1);
    expect(fs.existsSync(h.repo + '.lock')).toBe(false);
    expect(sessionSave(h.paths, h.env, h.state)).toBeNull();
  });

  test('where every git call is slow, each session start still saves a skill', () => {
    const h = home('session-slow-git');
    h.env.PATH = shimBin(h.root, { git: 'sleep 0.05\nexec ' + JSON.stringify(whichReal('git')) + ' "$@"' }) + ':' + h.env.PATH;
    const names = ['slow-0', 'slow-1'];
    for (const n of names) ownSkill(h, n);
    const first = sessionSave(h.paths, h.env, h.state);
    expect(first.saved).toHaveLength(1);
    expect(first.line).toContain('gskills now keeps a history of your own skills in ' + h.repo + ', and saved ' + first.saved[0] + '.');
    expect(first.line).toContain('(GSKILLS_MINE_SLOW); the next session start carries on');
    expect(sessionSave(h.paths, h.env, h.state).saved).toHaveLength(1);
    expect(savedSkills(h)).toEqual(names);
  }, 30_000);

  test('a skill whose budget ran out before its first commit is saved whole, with both copies recorded', () => {
    const h = home('session-first-skill', { harness: 'claude-code' });
    ownSkill(h, 'my-own');
    save(h.paths, h.env, h.state);
    edit(h);
    const log = path.join(h.root, 'git-calls');
    const env = { ...h.env, PATH: shimBin(h.root, { git: 'echo "$@" >> ' + JSON.stringify(log) + '\nexec ' + JSON.stringify(whichReal('git')) + ' "$@"' }) + ':' + h.env.PATH };
    const r = sessionSave(h.paths, env, h.state, { budgetMs: 1 });
    expect(r.saved).toEqual([SKILL]);
    expect(fs.readFileSync(log, 'utf8')).not.toContain('read-tree');
    const recs = JSON.parse(git(h.repo, 'cat-file', 'blob', 'refs/gskills/records:records.json'));
    expect(Object.keys(recs.skills[SKILL].copies).sort()).toEqual(['claude-code', 'codex']);
    edit(h, 'Second edit.\n');
    expect(save(h.paths, h.env, h.state)).toMatchObject({ saved: [expect.objectContaining({ skill: SKILL })], held: [] });
  });

  test('where git is too slow for even one skill, the save stops at its ceiling and the brief still prints', () => {
    const h = home('session-ceiling');
    edit(h);
    const env = { ...h.env, PATH: shimBin(h.root, { git: 'sleep 1\nexec ' + JSON.stringify(whichReal('git')) + ' "$@"' }) + ':' + h.env.PATH };
    const t0 = Date.now();
    const r = fire(h, { env });
    expect(Date.now() - t0).toBeLessThan(SESSION_CEILING_MS + 1500);
    expect(r.status).toBe(0);
    expect(r.text).toContain(BRIEF);
    expect(r.line).toContain('GSKILLS_MINE_SLOW');
  }, 30_000);

  test('a save is skipped while an install is running or has stopped part way', () => {
    const h = home('session-unfinished');
    edit(h);
    for (const [file, doc] of [[h.paths.unfinished, { step: 'skills' }], [h.paths.journal, { status: 'running' }], [h.paths.journal, { status: 'failed' }]]) {
      writeJson(file, doc);
      expect(sessionSave(h.paths, h.env, h.state)).toBeNull();
      expect(fs.existsSync(h.repo)).toBe(false);
      expect(fs.existsSync(path.join(h.paths.gskills, 'install.lock'))).toBe(false);
      fs.rmSync(file);
    }
    expect(sessionSave(h.paths, h.env, h.state).saved).toEqual([SKILL]);
  });

  test('a save that fails is tried again at the next session start', () => {
    const h = home('session-retry');
    const flag = path.join(h.root, 'fail-commit');
    h.env.PATH = shimBin(h.root, { git: 'for a in "$@"; do [ "$a" = commit-tree ] && [ -e ' + JSON.stringify(flag) + ' ] && exit 1; done\nexec ' + JSON.stringify(whichReal('git')) + ' "$@"' }) + ':' + h.env.PATH;
    edit(h);
    expect(sessionSave(h.paths, h.env, h.state).saved).toEqual([SKILL]);
    edit(h, 'Second edit.\n');
    fs.writeFileSync(flag, '');
    expect(sessionSave(h.paths, h.env, h.state).code).toBe('GSKILLS_MINE_COMMIT_FAILED');
    expect(sessionSave(h.paths, h.env, h.state)).toBeNull();
    fs.rmSync(flag);
    expect(sessionSave(h.paths, h.env, h.state).saved).toEqual([SKILL]);
  });

  test('the brief still prints, and the hook exits 0, when the save stops or cannot run', () => {
    const h = home('session-fail');
    edit(h);
    expect(fire(h).line).toContain('now keeps a history');
    git(h.repo, 'checkout', '-q', '--detach');
    edit(h, 'While detached.\n');
    const detached = fire(h);
    expect(detached.status).toBe(0);
    expect(detached.text).toContain(BRIEF);
    expect(detached.line).toContain('gskills did not save your own skills (GSKILLS_MINE_DETACHED)');
    expect(fire(h).line).toBeNull();
    git(h.repo, 'switch', '-q', 'main');

    fs.writeFileSync(path.join(h.repo, '.git', 'MERGE_HEAD'), git(h.repo, 'rev-parse', 'main') + '\n');
    expect(fire(h).line).toContain('(GSKILLS_MINE_MERGE_IN_PROGRESS)');
    fs.rmSync(path.join(h.repo, '.git', 'MERGE_HEAD'));
    expect(fire(h).line).toContain('saved your own skills: ' + SKILL);

    const bin = path.join(h.root, 'bin-without-git');
    fs.mkdirSync(bin);
    fs.symlinkSync(process.execPath, path.join(bin, 'bun'));
    edit(h, 'No git.\n');
    const nogit = fire(h, { env: { ...h.env, PATH: bin } });
    expect(nogit.status).toBe(0);
    expect(nogit.text).toContain(BRIEF);
    expect(nogit.line).toBeNull();

    fs.renameSync(h.repo, h.repo + '.aside');
    fs.writeFileSync(h.repo, 'not a repository\n');
    const broken = fire(h);
    expect(broken.text).toContain(BRIEF);
    expect(broken.line).toContain('(GSKILLS_MINE_COMMIT_FAILED)');

    const app = path.join(h.root, 'app');
    fs.cpSync(path.join(REPO, 'hooks'), path.join(app, 'hooks'), { recursive: true });
    const noLib = spawnSync(process.execPath, [path.join(app, 'hooks', 'gskills-hook.mjs'), 'session-start', '--harness', 'codex'], { input: '{}', encoding: 'utf8', env: h.env });
    expect(noLib.status).toBe(0);
    expect(JSON.parse(noLib.stdout).hookSpecificOutput.additionalContext).toContain(BRIEF);
  });

  test('a held skill and copies edited differently are named with their codes, and nothing is saved with autosave off or on OpenClaw', () => {
    const h = home('session-held', { harness: 'claude-code' });
    edit(h, '\nWrite to ' + 'jane.doe' + '@' + 'mailbox.org\n', 'fixture-recall-first');
    edit(h, '\nCodex edit.\n');
    fs.appendFileSync(path.join(pluginSkills(h.paths), SKILL, 'SKILL.md'), '\nClaude Code edit.\n');
    const r = fire(h, { harness: 'claude-code' });
    expect(r.text).toContain(BRIEF);
    expect(r.line).toContain('Held back fixture-recall-first (GSKILLS_MINE_FLAGGED)');
    expect(r.line).toContain('Held back ' + SKILL + ' (GSKILLS_MINE_COPIES_DIFFER)');
    expect(r.line).toContain('gskills mine save ' + SKILL + ' --from claude-code');
    expect(r.line).not.toContain('mailbox.org');

    const off = home('session-off');
    edit(off);
    fs.writeFileSync(off.repo + '.off', 'off\n');
    expect(sessionSave(off.paths, off.env, off.state)).toBeNull();
    expect(sessionSave(off.paths, off.env, { ...off.state, harnesses: { openclaw: {} } })).toBeNull();
    fs.rmSync(off.repo + '.off');
    expect(sessionSave(off.paths, off.env, { ...off.state, harnesses: { openclaw: {} } })).toBeNull();
    expect(fs.existsSync(off.repo)).toBe(false);
  });
});

describe('fixes carried from the installer integration', () => {
  test('a file copied into the other copy for the first time keeps a private mode', () => {
    const h = home('mine-new-file-mode', { harness: 'claude-code' });
    const secret = path.join(h.paths.skills, SKILL, 'notes.md');
    fs.writeFileSync(secret, 'Kept to myself.\n', { mode: 0o600 });
    fs.chmodSync(secret, 0o600);
    const script = path.join(h.paths.skills, SKILL, 'run.sh');
    fs.writeFileSync(script, 'echo hi\n', { mode: 0o700 });
    fs.chmodSync(script, 0o700);
    const other = path.join(pluginSkills(h.paths), SKILL);
    fs.chmodSync(other, 0o755);
    const r = save(h.paths, h.env, h.state);
    expect(r.saved[0]).toMatchObject({ skill: SKILL, from: 'codex', refreshed: ['claude-code'] });
    expect(fs.readFileSync(path.join(other, 'notes.md'), 'utf8')).toBe('Kept to myself.\n');
    expect(fs.statSync(path.join(other, 'notes.md')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(other, 'run.sh')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(other, 'SKILL.md')).mode & 0o777).toBe(0o644);
  });

  test('a new private folder copied into the other copy stays private', () => {
    const h = home('mine-new-folder-mode', { harness: 'claude-code' });
    const sub = path.join(h.paths.skills, SKILL, 'private');
    fs.mkdirSync(sub, { mode: 0o700 });
    fs.chmodSync(sub, 0o700);
    fs.writeFileSync(path.join(sub, 'notes.md'), 'Kept to myself.\n', { mode: 0o644 });
    const other = path.join(pluginSkills(h.paths), SKILL);
    fs.chmodSync(other, 0o755);
    expect(save(h.paths, h.env, h.state).saved[0]).toMatchObject({ skill: SKILL, refreshed: ['claude-code'] });
    expect(fs.readFileSync(path.join(other, 'private', 'notes.md'), 'utf8')).toBe('Kept to myself.\n');
    expect(fs.statSync(path.join(other, 'private')).mode & 0o777).toBe(0o700);
  });

  test('an edit to the other copy made while the save runs is held, not replaced', () => {
    const h = home('mine-concurrent-edit', { harness: 'claude-code' });
    const flag = path.join(h.root, 'edit-during-commit');
    const other = path.join(pluginSkills(h.paths), SKILL, 'SKILL.md');
    h.env.PATH = shimBin(h.root, { git: 'for a in "$@"; do if [ "$a" = commit-tree ] && [ -e ' + JSON.stringify(flag) + ' ]; then rm ' + JSON.stringify(flag) + '; printf "Edited meanwhile.\\n" >> ' + JSON.stringify(other) + '; fi; done\nexec ' + JSON.stringify(whichReal('git')) + ' "$@"' }) + ':' + h.env.PATH;
    edit(h);
    fs.writeFileSync(flag, '');
    const r = save(h.paths, h.env, h.state);
    expect(r.saved[0]).toMatchObject({ skill: SKILL, refreshed: [] });
    expect(fs.readFileSync(other, 'utf8')).toContain('Edited meanwhile.');
    expect(r.held).toEqual([expect.objectContaining({ skill: SKILL, code: 'GSKILLS_MINE_COPIES_DIFFER' })]);
    expect(fs.readFileSync(path.join(r.held[0].copies['claude-code'].copy, 'SKILL.md'), 'utf8')).toContain('Edited meanwhile.');
  });

  test('a save whose commit fails leaves the other copy as it was, and the next save copies it there', () => {
    const h = home('mine-refresh-after-commit', { harness: 'claude-code' });
    edit(h);
    save(h.paths, h.env, h.state);
    const other = path.join(pluginSkills(h.paths), SKILL, 'SKILL.md');
    const before = fs.readFileSync(other, 'utf8');
    edit(h, 'Second edit.\n');
    const lock = path.join(h.repo, '.git', 'refs', 'heads', 'main.lock');
    fs.writeFileSync(lock, '');
    expect(() => save(h.paths, h.env, h.state)).toThrow(expect.objectContaining({ code: 'GSKILLS_MINE_COMMIT_FAILED' }));
    expect(fs.readFileSync(other, 'utf8')).toBe(before);
    fs.rmSync(lock);
    const r = save(h.paths, h.env, h.state);
    expect(r.saved[0]).toMatchObject({ skill: SKILL, from: 'codex', refreshed: ['claude-code'] });
    expect(fs.readFileSync(other, 'utf8')).toContain('Second edit.');
    expect(status(h.paths, h.env, h.state).skills.find((s) => s.name === SKILL).state).toBe('saved');
  });

  test('a save stopped after its commit and before the other copy is written leaves the edit saved and loaded', () => {
    const h = home('mine-stop-before-refresh', { harness: 'claude-code' });
    edit(h);
    const r = spawnSync(process.execPath, ['--preload', path.join(REPO, 'test', 'install', 'mine-interrupt.mjs'), path.join(REPO, 'lib', 'install', 'cli.mjs'), 'mine', 'save'], { env: { ...h.env, GSKILLS_TEST_KILL_AT: 'update-ref:after' }, encoding: 'utf8' });
    expect(r.signal ?? r.status).not.toBe(0);
    expect(fs.readFileSync(path.join(h.paths.skills, SKILL, 'SKILL.md'), 'utf8')).toContain('My edit.');
    expect(git(h.repo, 'show', 'main:skills/' + SKILL + '/SKILL.md')).toContain('My edit.');
    expect(status(h.paths, h.env, h.state).skills.find((s) => s.name === SKILL).state).not.toBe('unsaved');
    save(h.paths, h.env, h.state);
    expect(fs.readFileSync(path.join(h.paths.skills, SKILL, 'SKILL.md'), 'utf8')).toContain('My edit.');
    expect(git(h.repo, 'show', 'main:skills/' + SKILL + '/SKILL.md')).toContain('My edit.');
  });

  test('of two held copies made in the same second, the second is the newest', () => {
    const h = home('mine-held-order');
    const base = path.join(h.paths.held, SKILL);
    for (const d of ['20261130T075700Z-codex', '20261130T075700Z-2-codex', '20261130T075700Z-10-codex', '20261130T075659Z-3-codex']) {
      fs.mkdirSync(path.join(base, d), { recursive: true });
      fs.writeFileSync(path.join(base, d, 'SKILL.md'), d + '\n');
    }
    expect(status(h.paths, h.env, h.state).held[0].copies.map((c) => path.basename(c))).toEqual(['20261130T075659Z-3-codex', '20261130T075700Z-codex', '20261130T075700Z-2-codex', '20261130T075700Z-10-codex']);
  });
});

describe('the save at session start beside other session-start notices', () => {
  test('a Codex session with an edited followed copy held out and an edit of yours gets the brief, the save line and the hold-out notice', () => {
    const h = home('session-save-combined');
    edit(h);
    const fp = path.join(h.paths.gskills, 'follow');
    const copy = path.join(h.paths.gskills, 'followed', 'skills', 'followed-notes');
    fs.mkdirSync(copy, { recursive: true });
    fs.writeFileSync(path.join(copy, 'SKILL.md'), '---\nname: followed-notes\ndescription: Use for notes.\n---\n\nMy own change.\n');
    fs.mkdirSync(fp, { recursive: true });
    fs.writeFileSync(path.join(fp, 'records.json'), JSON.stringify({ schema: 1, codex_dir_added: false, sources: { 'local:notes': { harnesses: ['codex'], machine_local: true, destination: { router: { model: 'approved-elsewhere' } }, skills: [{ name: 'followed-notes' }] } }, built: { 'local:notes': { codex: { 'followed-notes': 'a digest that no longer matches' } } } }));
    const r = fire(h);
    expect(r.status).toBe(0);
    expect(r.text).toContain(BRIEF);
    expect(r.line).toContain(SKILL);
    expect(r.text).toContain('gskills held a followed source out of Codex');
    expect(r.text).toContain(copy);
    expect(fs.existsSync(path.join(copy, 'SKILL.md'))).toBe(true);
    expect(savedSkills(h)).toEqual([SKILL]);
  });
});


describe('the save at session start through linked folders', () => {
  test('an edit inside a linked ~/.gskills/skills folder is seen by the next session, not skipped as unchanged', () => {
    const h = home('session-save-linked');
    const real = path.join(h.root, 'real-skills');
    fs.renameSync(h.paths.skills, real);
    fs.symlinkSync(real, h.paths.skills);
    edit(h);
    expect(fire(h).line).toContain('and saved ' + SKILL);
    expect(fire(h).line).toBeNull();
    fs.appendFileSync(path.join(real, SKILL, 'SKILL.md'), '\nA later edit.\n');
    expect(fire(h).line).toContain('saved your own skills: ' + SKILL);
    expect(commitsOf(h, SKILL)).toHaveLength(2);
  });
});

