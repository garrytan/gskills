import { expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { gitWarnings } from '../../lib/install/mine.mjs';
import { gskillsPaths } from '../../lib/install/util.mjs';
import { git, gskills, hookEntries, fireHook, install, makeEnv, makeSource, readJson, REPO, run, shimBin, snapshot, testDir } from './helpers.mjs';

setDefaultTimeout(300_000);

const IDENTITY = { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };

function home(label) {
  const root = testDir(label);
  const env = makeEnv(root, IDENTITY);
  env.PATH = path.join(env.HOME, '.bun', 'bin') + ':' + shimBin(root, { codex: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(REPO, 'test', 'install', 'stand-ins', 'codex.mjs')) + ' "$@"' }) + ':' + env.PATH;
  fs.mkdirSync(path.join(env.HOME, '.codex'), { recursive: true });
  const src = makeSource(root);
  const names = fs.readdirSync(path.join(src, 'skills')).filter((n) => fs.existsSync(path.join(src, 'skills', n, 'SKILL.md')));
  fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ schema_version: 1, skills: Object.fromEntries(names.map((n) => [n, { brain_mode: 'none' }])) }));
  fs.writeFileSync(path.join(src, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Default skills.', skills: [] } } }));
  const r = install(src, ['--yes', '--standalone', '--harness', 'codex', '--no-schedule'], env);
  expect(r.status, r.out).toBe(0);
  return { root, env, paths: gskillsPaths(env) };
}

function skill(dir, body = 'File the note.') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + path.basename(dir) + '\ndescription: Use when the user asks to file a note.\n---\n\n' + body + '\n');
  return dir;
}

const sh = (cmd, env) => { const r = run('/bin/sh', ['-c', cmd], env); expect(r.status, cmd + '\n' + r.out).toBe(0); };
function doctor(env) {
  const r = gskills(['doctor', '--json'], env);
  return { status: r.status, warnings: JSON.parse(r.stdout.trim().split('\n').at(-1)).git_warnings };
}

test('doctor warns when skills are kept only on this machine or not in git, changes nothing, and each printed fix clears its warning', () => {
  const { root, env, paths } = home('doctor-git');
  expect(doctor(env)).toEqual({ status: 0, warnings: [] });

  // Saved by gskills, opted out of tracking, reached through a link, already in git, and another tool's.
  skill(path.join(env.HOME, '.claude', 'skills', 'fresh'));
  const optedOut = skill(path.join(env.HOME, '.claude', 'skills', 'opted-out'));
  const linked = path.join(env.HOME, '.claude', 'skills', 'linked');
  fs.symlinkSync(skill(path.join(root, 'my skills', 'linked')), linked);
  const repo = path.join(root, 'repo');
  skill(path.join(repo, 'kept'));
  sh('git init -q ' + repo + ' && git -C ' + repo + ' add . && git -C ' + repo + ' commit -qm kept', env);
  fs.symlinkSync(path.join(repo, 'kept'), path.join(env.HOME, '.claude', 'skills', 'kept'));
  const marked = skill(path.join(root, 'other-tool', 'marked'));
  fs.writeFileSync(path.join(marked, '.gstack-owned'), '');
  fs.symlinkSync(marked, path.join(env.HOME, '.claude', 'skills', 'marked'));
  const id = JSON.parse(gskills(['mine', 'status', '--json'], env).stdout).tracked_sources.find((s) => s.path === optedOut).source_id;
  expect(gskills(['mine', 'untrack', id], env).status).toBe(0);
  fs.appendFileSync(path.join(paths.skills, fs.readdirSync(paths.skills).find((n) => fs.existsSync(path.join(paths.skills, n, 'SKILL.md'))), 'SKILL.md'), '\nMy own line.\n');
  expect(gskills(['mine', 'save'], env).status).toBe(0);
  const second = skill(path.join(env.HOME, '.agents', 'skills', 'second'));
  expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);

  const files = () => ['home/.gskills', 'home/.claude', 'home/.agents', 'home/.codex', 'my skills', 'repo', 'other-tool'].map((d) => snapshot(path.join(root, d)));
  const before = files();
  const first = doctor(env);
  const text = gskills(['doctor'], env);
  expect(files()).toEqual(before);
  expect(first.status).toBe(0);
  expect(text.status).toBe(0);
  expect(first.warnings.map((w) => w.kind)).toEqual(['autosave_off', 'history_only_here', 'folder_not_in_git', 'folder_not_in_git', 'folder_not_in_git']);
  expect(first.warnings.slice(2).map((w) => w.path).sort()).toEqual([second, optedOut, linked].sort());
  for (const w of first.warnings) { expect(text.stdout).toContain('Warning: ' + w.message); expect(text.stdout).toContain('Fix: ' + w.fix); }

  const start = hookEntries(readJson(path.join(env.HOME, '.codex', 'hooks.json')), 'SessionStart', (h) => h.command.includes('gskills-hook'))[0];
  expect(fireHook(start.command, env, { hook_event_name: 'SessionStart', cwd: env.HOME }).stdout).not.toContain('private repository');

  const remote = path.join(root, 'remote.git');
  sh('git init -q --bare ' + remote, env);
  for (const w of first.warnings) sh(w.fix.replace('<private repository URL>', remote), env);
  const after = doctor(env);
  expect(after.warnings.map((w) => w.kind)).toEqual(['history_only_here']);
  expect(after.warnings[0].message).toContain('The newest saves');
  sh(after.warnings[0].fix, env);
  expect(doctor(env)).toEqual({ status: 0, warnings: [] });
  expect(git(remote, 'rev-parse', 'main')).toBe(git(paths.mine, 'rev-parse', 'main'));
});

test('on OpenClaw doctor names the host history too, and turns autosave on with the command OpenClaw takes', () => {
  const root = testDir('doctor-git-openclaw');
  const env = makeEnv(root);
  const paths = gskillsPaths(env);
  fs.mkdirSync(paths.mine, { recursive: true });
  git(paths.mine, 'init', '-q', '-b', 'main');
  git(paths.mine, 'commit', '-q', '--allow-empty', '-m', 'host');
  git(paths.mine, 'update-ref', 'refs/gskills/host', 'main');
  git(paths.mine, 'update-ref', '-d', 'refs/heads/main');
  fs.writeFileSync(path.join(paths.gskills, 'mine.off'), '');
  const state = { skills: {}, harnesses: { openclaw: {} } };
  const warnings = gitWarnings(paths, env, state);
  expect(warnings.map((w) => w.kind)).toEqual(['autosave_off', 'history_only_here']);
  expect(warnings[0].fix).toBe('gskills mine on');
  const remote = path.join(root, 'remote.git');
  sh('git init -q --bare ' + remote, env);
  sh(warnings[1].fix.replace('<private repository URL>', remote), env);
  expect(gitWarnings(paths, env, state).map((w) => w.kind)).toEqual(['autosave_off']);
});

test('doctor warns about a skill file that is a link to a file outside git, until that file is in git too', () => {
  const { root, env } = home('doctor-git-links');
  const notes = path.join(root, 'my notes');
  fs.mkdirSync(notes);
  const target = path.join(notes, '[note].md');
  fs.writeFileSync(target, '---\nname: noted\ndescription: Use when the user asks to file a note.\n---\n\nFile the note.\n');
  fs.writeFileSync(path.join(notes, 'n.md'), 'Another file.\n');
  const noted = path.join(env.HOME, '.claude', 'skills', 'noted');
  fs.mkdirSync(noted, { recursive: true });
  fs.symlinkSync(target, path.join(noted, 'SKILL.md'));
  fs.symlinkSync('SKILL.md', path.join(noted, 'same.md'));
  fs.mkdirSync(path.join(noted, 'closed'), { mode: 0o000 });

  const first = doctor(env).warnings;
  expect(first.map((w) => [w.kind, w.path])).toEqual([['folder_not_in_git', noted], ['linked_file_not_in_git', target]]);
  sh(first[0].fix, env);
  expect(doctor(env).warnings.map((w) => w.kind)).toEqual(['linked_file_not_in_git']);
  sh('git init -q "' + notes + '" && git -C "' + notes + '" add n.md && git -C "' + notes + '" commit -qm other', env);
  expect(doctor(env).warnings.map((w) => w.kind)).toEqual(['linked_file_not_in_git']);
  sh('git -C "' + notes + '" add . && git -C "' + notes + '" commit -qm notes', env);
  expect(doctor(env)).toEqual({ status: 0, warnings: [] });
  fs.chmodSync(path.join(noted, 'closed'), 0o700);
});
