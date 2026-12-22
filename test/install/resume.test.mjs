import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { bun, configSnapshot, gskills, install, jsonError, makeLinkedEnv as makeEnv, makeSource, readJson, run, testDir, whichReal } from './helpers.mjs';

setDefaultTimeout(600_000);

const BOTH = 'claude-code,codex';
// Each step with its interruption point: after it records the first path it has
// not recorded before (touch), or as it starts when every path it changes was
// already recorded by an earlier step, or it records none (start).
const STEPS = [
  ['runtime', 'touch'], ['skills', 'touch'],
  ['claude-plugin', 'touch'], ['claude-resolver', 'touch'], ['claude-hooks', 'start'],
  ['codex-dirs', 'start'], ['codex-resolver', 'touch'], ['codex-hooks', 'start'],
  ['session-budget', 'start'], ['level', 'start'], ['guard', 'start'], ['verify', 'start'], ['receipt', 'touch'],
];
const journal = (env) => readJson(path.join(env.HOME, '.gskills', 'install-journal.json'));

// Runs install.mjs and kills it with SIGKILL part way through one step.
function interrupted(src, args, env, step, at) {
  return run(bun(), ['--preload', path.join(import.meta.dir, 'interrupt.mjs'), path.join(src, 'install.mjs'), ...args], { ...env, GSKILLS_TEST_INTERRUPT_STEP: step, GSKILLS_TEST_INTERRUPT_AT: at });
}

const V1 = fs.readdirSync(path.join(import.meta.dir, 'fixtures', 'skills-v1')).sort();

describe('an install killed part way through each step', () => {
  test.each(STEPS)('killed in %s (at %s): --resume finishes it, and rollback still restores everything', (step, at) => {
    const dir = testDir('resume-' + step);
    const env = makeEnv(dir);
    const src = makeSource(dir, 'skills-v1');
    expect(run('gbrain', ['init', '--pglite', '--no-embedding'], env).status).toBe(0);
    const before = configSnapshot(env);

    const killed = interrupted(src, ['--yes', '--harness', BOTH], env, step, at);
    expect(killed.status, killed.out).toBeNull();
    expect(journal(env)).toMatchObject({ status: 'running', current_step: step });

    const fresh = install(src, ['--yes', '--harness', BOTH, '--json'], env);
    expect(jsonError(fresh)?.code, fresh.out).toBe('GSKILLS_PARTIAL_INSTALL');

    const resumed = install(src, ['--resume'], env);
    expect(resumed.status, resumed.out).toBe(0);
    for (const [prior] of STEPS.slice(0, STEPS.findIndex(([s]) => s === step))) expect(resumed.stdout).toContain('done already: ' + prior);
    expect(journal(env)).toMatchObject({ status: 'complete', steps: STEPS.map(([s]) => s) });
    const state = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect({ skills: Object.keys(state.skills).sort(), level: state.level, harnesses: Object.keys(state.harnesses).sort(), sets: state.sets }).toEqual({ skills: V1, level: readJson(path.join(src, 'levels.json')).default, harnesses: ['claude-code', 'codex'], sets: ['default'] });
    const status = JSON.parse(gskills(['status', '--json'], env).stdout);
    expect([status.harnesses['claude-code'].hooks, status.harnesses.codex.hooks]).toEqual(['wired', 'wired']);

    const back = gskills(['rollback'], env);
    expect(back.status, back.out).toBe(0);
    expect(configSnapshot(env)).toEqual(before);
  });
});

test('finishing a killed install stops on an edit made in the copy Claude Code loads after the kill, and keeps an edit made before it', () => {
  const dir = testDir('resume-edit');
  const env = makeEnv(dir);
  expect(run('gbrain', ['init', '--pglite', '--no-embedding'], env).status).toBe(0);
  expect(install(makeSource(dir, 'skills-v1'), ['--yes', '--harness', BOTH], env).status).toBe(0);
  const home = path.join(env.HOME, '.gskills');
  const loaded = path.join(home, 'claude-marketplace', 'plugins', 'gsk', 'skills');
  const [early, late] = V1.filter((n) => fs.existsSync(path.join(loaded, n, 'SKILL.md')));
  fs.appendFileSync(path.join(loaded, early, 'SKILL.md'), '\nEdited before.\n');
  const [both] = V1.filter((n) => n !== early && n !== late && fs.existsSync(path.join(loaded, n, 'SKILL.md')));
  for (const d of [loaded, path.join(home, 'skills')]) fs.appendFileSync(path.join(d, both, 'SKILL.md'), '\nEdited in both.\n');
  const src = makeSource(dir, 'skills-v2');
  expect(interrupted(src, ['--yes', '--harness', BOTH, '--take-upstream-skill', both], env, 'claude-plugin', 'start').status).toBeNull();
  fs.appendFileSync(path.join(loaded, late, 'SKILL.md'), '\nEdited after.\n');

  const stopped = install(src, ['--resume', '--json'], env);
  expect(jsonError(stopped)?.code, stopped.out).toBe('GSKILLS_PLUGIN_EDIT_CONFLICT');
  expect(jsonError(stopped).message).toContain(late);
  expect(fs.readFileSync(path.join(loaded, late, 'SKILL.md'), 'utf8')).toContain('Edited after.');

  fs.cpSync(path.join(loaded, late), path.join(home, 'skills', late), { recursive: true });
  expect(interrupted(src, ['--resume'], env, 'claude-plugin', 'touch').status).toBeNull();
  const added = fs.readdirSync(path.join(home, 'skills')).find((n) => !V1.includes(n) && fs.existsSync(path.join(home, 'skills', n, 'SKILL.md')));
  const editAdded = (line) => {
    fs.rmSync(path.join(loaded, added), { recursive: true, force: true });
    fs.cpSync(path.join(home, 'skills', added), path.join(loaded, added), { recursive: true });
    fs.appendFileSync(path.join(loaded, added, 'SKILL.md'), '\n' + line + '\n');
  };
  editAdded('First edit while it was being built.');
  expect(interrupted(src, ['--resume'], env, 'claude-plugin', 'touch').status).toBeNull();
  editAdded('Second edit while it was being built.');
  const resumed = install(src, ['--resume'], env);
  expect(resumed.status, resumed.out).toBe(0);
  expect(fs.readFileSync(path.join(loaded, late, 'SKILL.md'), 'utf8')).toContain('Edited after.');
  expect(fs.readFileSync(path.join(loaded, early, 'SKILL.md'), 'utf8')).toContain('Edited before.');
  expect(fs.readFileSync(path.join(loaded, both, 'SKILL.md'), 'utf8')).not.toContain('Edited in both.');
  expect(gskills(['rollback'], env).status).toBe(0);
  const kept = fs.readdirSync(path.join(home, 'kept-edits')).map((d) => fs.readFileSync(path.join(home, 'kept-edits', d, 'SKILL.md'), 'utf8')).join('');
  expect(kept).toContain('First edit while it was being built.');
  expect(kept).toContain('Second edit while it was being built.');
});

// Kills an update in one step, changes skills and settings after it, and rolls
// back, straight away or once --resume has finished the update.
test.each([['skills', 'touch', 'straight away'], ['skills', 'touch', 'after --resume'], ['claude-hooks', 'start', 'straight away'], ['codex-hooks', 'start', 'after --resume'], ['receipt', 'touch', 'straight away']])('an update killed in %s (at %s) and rolled back %s: what the user changed after the kill is kept as a copy', (step, at, when) => {
  const resume = when === 'after --resume';
  const dir = testDir('resume-rollback-' + step + (resume ? '-resumed' : ''));
  const env = makeEnv(dir);
  expect(run('gbrain', ['init', '--pglite', '--no-embedding'], env).status).toBe(0);
  expect(install(makeSource(dir, 'skills-v1'), ['--yes', '--harness', BOTH], env).status).toBe(0);
  expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);
  const home = path.join(env.HOME, '.gskills');
  const skills = path.join(home, 'skills');
  const loaded = path.join(home, 'claude-marketplace', 'plugins', 'gsk', 'skills');
  const [edited, inPlugin] = V1.filter((n) => fs.existsSync(path.join(loaded, n, 'SKILL.md')));
  const src = makeSource(dir, 'skills-v2');
  expect(interrupted(src, ['--yes', '--harness', BOTH], env, step, at).status).toBeNull();

  const drafts = path.join(loaded, 'my-draft', 'notes.md');
  const edits = [path.join(skills, edited, 'SKILL.md'), path.join(skills, 'my-own', 'SKILL.md'), ...(step === 'skills' ? [] : [path.join(loaded, inPlugin, 'SKILL.md'), drafts]), ...(step === 'receipt' ? [] : [path.join(env.HOME, '.codex', 'config.toml'), ...(resume ? [] : [path.join(env.HOME, '.claude', 'settings.json')])])];
  const line = (f) => (f.endsWith('.json') ? '\n\n\n' : '\n# Written in ' + f + ' after the kill.\n');
  for (const f of edits) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, line(f)); }
  if (resume) {
    const resumed = install(src, ['--resume'], env);
    expect(resumed.status, resumed.out).toBe(0);
  }
  const folder = path.join(home, 'kept-edits');
  fs.symlinkSync(skills, folder);
  const blocked = gskills(['rollback', '--json'], env);
  expect(jsonError(blocked)?.code, blocked.out).toBe('GSKILLS_ROLLBACK_BLOCKED');
  for (const f of edits) expect(fs.readFileSync(f, 'utf8')).toContain(line(f));
  fs.unlinkSync(folder);

  const back = gskills(['rollback', '--json'], env);
  expect(back.status, back.out).toBe(0);
  expect(fs.existsSync(path.join(skills, 'my-own'))).toBe(false);
  const kept = JSON.parse(back.stdout.trim().split('\n').at(-1)).kept;
  for (const f of edits) if (!fs.existsSync(f) || !fs.readFileSync(f, 'utf8').includes(line(f))) expect(fs.readFileSync(path.join(kept, f), 'utf8')).toContain(line(f));
});

// The -e and -c flags below are util-linux's; macOS's BSD script has neither.
const utilLinuxScript = whichReal('script') && /util-linux/.test(spawnSync('script', ['--version'], { encoding: 'utf8' }).stdout ?? '');

// Runs a gskills command in a pseudo-terminal, the way a user would at a shell,
// typing the given answers.
function inTerminal(env, args, answers) {
  const command = [path.join(env.HOME, '.bun', 'bin', 'gskills'), ...args].map((a) => "'" + a + "'").join(' ');
  return run('script', ['-qec', command, '/dev/null'], env, { input: answers });
}

describe('removing a set with a skill the user edited, at a terminal', () => {
  test.skipIf(!utilLinuxScript)('asks about that skill by name with its diff, and keeps or removes it as answered', () => {
    const root = testDir('sets-prompt');
    const env = makeEnv(root);
    const src = makeSource(root, 'skills-v1', { extraSkills: ['skills-sets/fixture-extra-one', 'skills-sets/fixture-extra-two'] });
    fs.writeFileSync(path.join(src, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Every install.', skills: V1 }, reading: { description: 'Optional set reading.', skills: ['fixture-extra-one', 'fixture-extra-two'] } } }));
    expect(install(src, ['--yes', '--harness', 'codex', '--set', 'reading'], env).status).toBe(0);
    const skills = path.join(env.HOME, '.gskills', 'skills');
    const mine = path.join(skills, 'fixture-extra-one', 'SKILL.md');
    fs.appendFileSync(mine, '\nMy own note.\n');
    const patch = path.join(env.HOME, '.gskills', 'upgrade-diffs', 'fixture-extra-one.patch');
    const question = 'You edited "fixture-extra-one", which is in a set being removed (diff: ' + patch + '). Keep it installed (k) or remove it (t)? [k]';

    const keep = inTerminal(env, ['remove', 'reading'], 'k\n');
    expect(keep.status, keep.out).toBe(0);
    expect(keep.out.replace(/\r/g, '')).toContain(question);
    expect(keep.out).not.toContain('fixture-extra-two"');
    expect(fs.readFileSync(patch, 'utf8')).toContain('My own note.');
    expect(fs.readFileSync(mine, 'utf8')).toContain('My own note.');
    expect(fs.existsSync(path.join(skills, 'fixture-extra-two'))).toBe(false);

    expect(gskills(['rollback'], env).status).toBe(0);
    const take = inTerminal(env, ['remove', 'reading'], 't\n');
    expect(take.status, take.out).toBe(0);
    expect(take.out.replace(/\r/g, '')).toContain(question);
    expect(fs.existsSync(path.join(skills, 'fixture-extra-one'))).toBe(false);
    expect(fs.existsSync(path.join(skills, 'fixture-extra-two'))).toBe(false);
  });
});
