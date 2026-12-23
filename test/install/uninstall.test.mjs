import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { removeHooks } from '../../lib/install/codex.mjs';
import { ALL_HARNESS_BINS, bun, configSnapshot, filteredPath, git, gskills, install, jsonError, makeEnv as makeStandaloneEnv, makeLinkedEnv as makeEnv, makeSource, readJson, REPO, run, shimBin, snapshot, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

const cli = (args, env) => run(process.execPath, [path.join(env.HOME, '..', 'src-skills-v1', 'lib', 'install', 'cli.mjs'), ...args], env);

// A home where GBrain already loads the user's own skill for the harness, so
// what the installer adds is the only difference an uninstall has to undo.
function gbrainHome(root, h) {
  const env = makeEnv(root);
  expect(run('gbrain', ['init', '--pglite', '--no-embedding'], env).status).toBe(0);
  const own = path.join(env.HOME, h === 'codex' ? '.agents' : '.claude', 'skills', 'my-notes');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: my-notes\ndescription: Use when the user asks to file a note in their notes folder.\n---\n\nFile the note.\n');
  const r = run('gbrain', ['setup', h, '--skill-loading', 'resolve', '--json'], env);
  expect(r.status, r.out).toBe(0);
  // The Codex home starts with a session budget the user set, at the value the
  // installer would pick, so only the installer's record can tell them apart.
  if (h === 'codex') expect(run('gbrain', ['config', 'set', 'skills.resolver.session_token_budget', '8000'], env).status).toBe(0);
  return env;
}

for (const h of ['claude-code', 'codex']) {
  describe('uninstall for ' + h, () => {
    test('puts the home back as it was before the install, keeps an edited skill and is safe to run twice', () => {
      const root = testDir(h + '-un');
      const env = gbrainHome(root, h);
      const src = makeSource(root, 'skills-v1');
      const before = configSnapshot(env);
      const r = install(src, ['--yes', '--harness', h], env);
      expect(r.status, r.out).toBe(0);
      const skills = path.join(env.HOME, '.gskills', 'skills');
      const edited = fs.readdirSync(skills).find((n) => n !== 'conventions');
      fs.appendFileSync(path.join(skills, edited, 'SKILL.md'), '\nMy own note.\n');
      fs.writeFileSync(path.join(skills, 'notes.md'), 'my notes\n');
      if (h === 'claude-code') {
        // An upgrade made before the plugin step kept hooks intact left a second,
        // unmarked pair of gskills hooks behind; uninstall must take both.
        const settings = path.join(env.HOME, '.claude', 'settings.json');
        const doc = readJson(settings);
        for (const groups of Object.values(doc.hooks)) {
          for (const g of [...groups]) if (g.hooks.some((x) => x.command?.includes('gskills-hook.mjs'))) groups.push({ ...g, hooks: g.hooks.map(({ _gskills, ...x }) => x) });
        }
        fs.writeFileSync(settings, JSON.stringify(doc, null, 2));
      }
      const mine = path.join(env.HOME, '.gskills', 'mine.txt');
      fs.writeFileSync(mine, 'not from gskills\n');
      const un = gskills(['uninstall', '--yes'], env);
      expect(un.status, un.out).toBe(0);
      expect(un.stdout).toContain('mine.txt');
      fs.rmSync(path.dirname(mine), { recursive: true });
      expect(configSnapshot(env)).toEqual(before);
      const [kept] = fs.readdirSync(env.HOME).filter((n) => n.startsWith('gskills-kept-'));
      expect(un.stdout).toContain(path.join(env.HOME, kept));
      expect(fs.readdirSync(path.join(env.HOME, kept, 'skills')).sort()).toEqual([edited, 'notes.md'].sort());
      expect(fs.statSync(path.join(env.HOME, kept)).mode & 0o077).toBe(0);
      expect(fs.readFileSync(path.join(env.HOME, kept, 'skills', edited, 'SKILL.md'), 'utf8')).toContain('My own note.');
      const again = cli(['uninstall', '--yes'], env);
      expect(again.status, again.out).toBe(0);
      expect(again.stdout).toContain('nothing to remove');
      expect(configSnapshot(env)).toEqual(before);
    });
  });
}

test('uninstall changes nothing while an install is unfinished, or when it cannot ask', () => {
  const root = testDir('un-refuse');
  const env = makeEnv(root);
  expect(install(makeSource(root, 'skills-v1'), ['--yes', '--harness', 'codex'], env).status).toBe(0);
  const before = configSnapshot(env);
  const unasked = gskills(['uninstall', '--json'], env);
  expect(unasked.status).toBe(2);
  expect(jsonError(unasked).code).toBe('GSKILLS_USAGE');
  const unfinished = path.join(env.HOME, '.gskills', 'install-unfinished.json');
  fs.writeFileSync(unfinished, JSON.stringify({ schema_version: 1, step: 'codex-hooks' }));
  const refused = gskills(['uninstall', '--yes', '--json'], env);
  expect(refused.status).toBe(1);
  expect(jsonError(refused)).toMatchObject({ code: 'GSKILLS_PARTIAL_INSTALL', side_effects: 'none' });
  fs.rmSync(unfinished);
  expect(configSnapshot(env)).toEqual(before);
  fs.rmSync(path.join(env.HOME, '.gskills'), { recursive: true });
  const stray = cli(['uninstall', '--yes', '--json'], env);
  expect(jsonError(stray).code).toBe('GSKILLS_NOT_INSTALLED');
  expect(fs.existsSync(path.join(env.HOME, '.bun', 'bin', 'gskills'))).toBe(true);
});

test('uninstall --force over an install an older gskills left unfinished keeps the copies it saved', () => {
  const root = testDir('un-old-journal');
  const env = gbrainHome(root, 'codex');
  const first = install(makeSource(root, 'skills-v1'), ['--yes', '--harness', 'codex'], env);
  expect(first.status, first.out).toBe(0);
  const home = path.join(env.HOME, '.gskills');
  const saved = path.join(home, 'journal', 'old', 'backup', '0', 'SKILL.md');
  fs.mkdirSync(path.dirname(saved), { recursive: true });
  fs.writeFileSync(saved, 'my own skill');
  fs.writeFileSync(path.join(home, 'install-journal.json'), JSON.stringify({ id: '9999', status: 'failed', touched: [{ path: 'x', backup: path.dirname(saved) }] }));
  const r = gskills(['uninstall', '--yes', '--force'], env);
  expect(r.status, r.out).toBe(0);
  expect(fs.readFileSync(saved, 'utf8')).toBe('my own skill');
  expect(r.out).toContain(path.join(home, 'journal'));
  expect(fs.existsSync(path.join(home, 'install-journal.json'))).toBe(false);
});

test('removing gskills Codex hooks renumbers the trust entries of the hooks after them', () => {
  const dir = testDir('un-codex-trust');
  const paths = { app: '/g/app', gskills: '/g', codexHooks: path.join(dir, 'hooks.json'), codexConfig: path.join(dir, 'config.toml') };
  const group = (command) => ({ hooks: [{ type: 'command', command, timeout: 5 }] });
  fs.writeFileSync(paths.codexHooks, JSON.stringify({ hooks: { UserPromptSubmit: [group('theirs-a'), group('env GSKILLS_HOME=/g bun /g/app/hooks/gskills-hook.mjs user-prompt --harness codex'), group('theirs-b')] } }));
  const key = (i) => '[hooks.state.' + JSON.stringify(paths.codexHooks + ':user_prompt_submit:' + i + ':0') + ']';
  fs.writeFileSync(paths.codexConfig, [key(0), 'trusted_hash = "a"', '', '# gskills: trusts its own hook below; gskills rewrites or removes this table', key(1), 'trusted_hash = "ours"', '', key(2), 'trusted_hash = "b"', ''].join('\n'));
  removeHooks(paths);
  expect(readJson(paths.codexHooks).hooks.UserPromptSubmit.map((g) => g.hooks[0].command)).toEqual(['theirs-a', 'theirs-b']);
  expect(fs.readFileSync(paths.codexConfig, 'utf8')).toBe([key(0), 'trusted_hash = "a"', '', key(1), 'trusted_hash = "b"', ''].join('\n'));
});

test('uninstall saves first, then leaves the history of your own skills and their held copies where they are', () => {
  const root = testDir('uninstall-mine');
  const env = gbrainHome(root, 'codex');
  const r = install(makeSource(root, 'skills-v1'), ['--yes', '--harness', 'codex'], env);
  expect(r.status, r.out).toBe(0);
  const gs = path.join(env.HOME, '.gskills');
  fs.appendFileSync(path.join(gs, 'skills', 'fixture-plain-helper', 'SKILL.md'), '\nMy edit.\n');
  const own = path.join(gs, 'skills', 'my-contacts');
  fs.mkdirSync(own);
  fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: my-contacts\ndescription: Use when the user asks who to email.\n---\n\nEmail ' + 'jane.doe' + '@' + 'mailbox.org.\n');
  expect(gskills(['mine', 'save'], env).status).toBe(1);
  const repo = path.join(gs, 'mine');
  const held = path.join(gs, 'held');
  expect(fs.existsSync(path.join(held, 'my-contacts'))).toBe(true);
  const before = { main: git(repo, 'rev-parse', 'main'), held: snapshot(held) };
  const un = gskills(['uninstall', '--yes'], env);
  expect(un.status, un.out).toBe(0);
  expect(un.stdout).toContain('Kept the history of your own skills: ' + repo + ' and ' + held + '.');
  expect(un.stdout).not.toContain('did not write');
  expect(git(repo, 'rev-parse', 'main')).toBe(before.main);
  expect(snapshot(held)).toMatchObject(before.held);
  expect(git(repo, 'show', 'main:skills/fixture-plain-helper/SKILL.md')).toContain('My edit.');
  const recs = JSON.parse(git(repo, 'cat-file', 'blob', 'refs/gskills/records:records.json')).skills;
  expect(recs['fixture-plain-helper']).toMatchObject({ uninstalled: true });
  expect(recs['fixture-plain-helper'].copies).toBeUndefined();
});

test('fresh standalone uninstall removes empty skeleton settings/hooks files created by gskills but preserves pre-existing or user-edited files', () => {
  const claudeStandin = path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs');
  const museStandin = path.join(REPO, 'test', 'install', 'stand-ins', 'muse.mjs');
  const makeShimEnv = (root) => {
    const bin = shimBin(path.join(root, 'bin'), {
      claude: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(claudeStandin) + ' "$@"',
      codex: 'echo "codex-cli 0.174.0"',
      muse: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(museStandin) + ' "$@"',
    });
    const basePath = filteredPath(process.env.PATH || '', ALL_HARNESS_BINS);
    return makeStandaloneEnv(root, { PATH: bin + ':' + basePath });
  };
  const rootFresh = testDir('un-fresh-skeleton');
  const envFresh = makeShimEnv(rootFresh);
  const srcFresh = makeSource(rootFresh, 'skills-v1');
  const bm = {};
  for (const ent of fs.readdirSync(path.join(srcFresh, 'skills'), { withFileTypes: true })) {
    if (ent.isDirectory()) bm[ent.name] = { brain_mode: 'none' };
  }
  fs.writeFileSync(path.join(srcFresh, 'brain-modes.json'), JSON.stringify({ skills: bm }, null, 2) + '\n');
  const claudeSettings = path.join(envFresh.HOME, '.claude', 'settings.json');
  const codexHooks = path.join(envFresh.HOME, '.codex', 'hooks.json');
  const museSettings = path.join(envFresh.XDG_CONFIG_HOME || path.join(envFresh.HOME, '.config'), 'muse', 'settings.json');
  expect(fs.existsSync(claudeSettings)).toBe(false);
  expect(fs.existsSync(codexHooks)).toBe(false);
  expect(fs.existsSync(museSettings)).toBe(false);
  const insFresh = install(srcFresh, ['--yes', '--harness', 'claude-code,codex,muse'], envFresh);
  expect(insFresh.status, insFresh.out).toBe(0);
  // Simulate Muse CLI creating an empty settings.json skeleton during install
  fs.mkdirSync(path.dirname(museSettings), { recursive: true });
  fs.writeFileSync(museSettings, '{}\n');
  expect(fs.existsSync(claudeSettings)).toBe(true);
  expect(fs.existsSync(codexHooks)).toBe(true);
  const unFresh = gskills(['uninstall', '--yes'], envFresh);
  expect(unFresh.status, unFresh.out).toBe(0);
  expect(fs.existsSync(claudeSettings)).toBe(false);
  expect(fs.existsSync(codexHooks)).toBe(false);
  expect(fs.existsSync(museSettings)).toBe(false);

  // Pre-existing empty settings.json is preserved; newly created hooks.json is removed
  const rootKeep = testDir('un-keep-skeleton');
  const envKeep = makeShimEnv(rootKeep);
  const srcKeep = makeSource(rootKeep, 'skills-v1');
  fs.writeFileSync(path.join(srcKeep, 'brain-modes.json'), JSON.stringify({ skills: bm }, null, 2) + '\n');
  const preSettings = path.join(envKeep.HOME, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(preSettings), { recursive: true });
  fs.writeFileSync(preSettings, '{}\n');
  const insKeep = install(srcKeep, ['--yes', '--harness', 'claude-code,codex'], envKeep);
  expect(insKeep.status, insKeep.out).toBe(0);
  const unKeep = gskills(['uninstall', '--yes'], envKeep);
  expect(unKeep.status, unKeep.out).toBe(0);
  expect(fs.existsSync(preSettings)).toBe(true);
  expect(fs.existsSync(path.join(envKeep.HOME, '.codex', 'hooks.json'))).toBe(false);

  // Fresh install where user later adds a real setting preserves settings.json on uninstall
  const rootUser = testDir('un-user-edit-skeleton');
  const envUser = makeShimEnv(rootUser);
  const srcUser = makeSource(rootUser, 'skills-v1');
  fs.writeFileSync(path.join(srcUser, 'brain-modes.json'), JSON.stringify({ skills: bm }, null, 2) + '\n');
  const userSettings = path.join(envUser.HOME, '.claude', 'settings.json');
  const insUser = install(srcUser, ['--yes', '--harness', 'claude-code'], envUser);
  expect(insUser.status, insUser.out).toBe(0);
  const doc = readJson(userSettings);
  doc.theme = 'dark';
  fs.writeFileSync(userSettings, JSON.stringify(doc, null, 2) + '\n');
  const unUser = gskills(['uninstall', '--yes'], envUser);
  expect(unUser.status, unUser.out).toBe(0);
  expect(fs.existsSync(userSettings)).toBe(true);
  expect(readJson(userSettings).theme).toBe('dark');

  // Changing XDG_CONFIG_HOME before Muse uninstall cleans only the recorded install path and never touches the new profile
  const rootDrift = testDir('un-muse-xdg-drift');
  const origXdg = path.join(rootDrift, 'xdg-orig');
  const otherXdg = path.join(rootDrift, 'xdg-other');
  const envDrift = { ...makeShimEnv(rootDrift), XDG_CONFIG_HOME: origXdg };
  const srcDrift = makeSource(rootDrift, 'skills-v1');
  fs.writeFileSync(path.join(srcDrift, 'brain-modes.json'), JSON.stringify({ skills: bm }, null, 2) + '\n');
  const origMuseSettings = path.join(origXdg, 'muse', 'settings.json');
  const otherMuseSettings = path.join(otherXdg, 'muse', 'settings.json');
  const insDrift = install(srcDrift, ['--yes', '--harness', 'muse'], envDrift);
  expect(insDrift.status, insDrift.out).toBe(0);
  fs.mkdirSync(path.dirname(origMuseSettings), { recursive: true });
  fs.writeFileSync(origMuseSettings, '{}\n');
  fs.mkdirSync(path.dirname(otherMuseSettings), { recursive: true });
  fs.writeFileSync(otherMuseSettings, '{}\n');
  const unDrift = gskills(['uninstall', '--yes'], { ...envDrift, XDG_CONFIG_HOME: otherXdg });
  expect(unDrift.status, unDrift.out).toBe(0);
  expect(fs.existsSync(origMuseSettings)).toBe(false);
  expect(fs.existsSync(otherMuseSettings)).toBe(true);

  // Leftover install.lock.reap from a crashed reaper is not flagged as a foreign user file on uninstall
  const rootReap = testDir('un-lock-reap-skip');
  const envReap = makeShimEnv(rootReap);
  const srcReap = makeSource(rootReap, 'skills-v1');
  fs.writeFileSync(path.join(srcReap, 'brain-modes.json'), JSON.stringify({ skills: bm }, null, 2) + '\n');
  expect(install(srcReap, ['--yes', '--harness', 'claude-code'], envReap).status).toBe(0);
  fs.writeFileSync(path.join(envReap.HOME, '.gskills', 'install.lock.reap'), '999999\nreap-token\n');
  const unReap = gskills(['uninstall', '--yes'], envReap);
  expect(unReap.status, unReap.out).toBe(0);
  expect(unReap.out).not.toContain('install.lock.reap');
});
