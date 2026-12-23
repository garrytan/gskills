import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { updateSyncState } from '../../lib/install/sync-state.mjs';
import { gskillsPaths } from '../../lib/install/util.mjs';
import { git, gskills, install, makeLinkedEnv, makeSource, publish, readJson, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

const HOSTS = ['--yes', '--no-schedule', '--harness', 'claude-code,codex'];

function release(root, tag, fixture) {
  const r = publish(root, tag, fixture, { edit: (dir) => {
    fs.writeFileSync(path.join(dir, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Default skills.', skills: [] } } }) + '\n');
    fs.appendFileSync(path.join(dir, 'lib', 'install', 'util.mjs'), '\n// ' + tag + '\n');
  } });
  git(r.origin, 'tag', '-f', 'stable', tag + '^{}');
  return r;
}

// An install of v1.0.0 with an edited skill. held is what an older gskills could
// leave behind: a pinned receipt, a hold on the release that is stable now, and
// the mark of an update that stopped before that.
function installed(name, { held = false, fixture = 'skills-v2' } = {}) {
  const root = testDir(name);
  const env = makeLinkedEnv(root, { GSKILLS_AUTO_UPDATE: 'off' });
  const paths = gskillsPaths(env);
  const v1 = release(root, 'v1.0.0', 'skills-v1');
  const args = ['--release', 'v1.0.0', '--origin', v1.origin, ...(held ? ['--expect-commit', v1.commit] : []), ...HOSTS];
  const src = makeSource(root, 'skills-v1', { name: 'runner' });
  const first = install(src, args, env);
  expect(first.status, first.out).toBe(0);
  const edited = path.join(paths.skills, 'fixture-plain-helper', 'my-notes.md');
  fs.writeFileSync(edited, 'EDITED-BEFORE\n');
  const target = fixture ? release(root, 'v1.1.0', fixture) : v1;
  if (held) updateSyncState(paths, env, (s) => ({ ...s, rollback_hold: { blocked_commit: target.commit, commit: target.commit }, in_progress_sync_id: 'sync-2026-01-01T00-00-00-000Z-abcdef', in_progress_commit: '1'.repeat(40) }));
  return { env, paths, edited, target, repeat: (e) => install(src, args, e) };
}

const killedIn = (env, step, at) => ({ ...env, BUN_OPTIONS: '--preload=' + path.join(import.meta.dir, 'interrupt.mjs'), GSKILLS_TEST_INTERRUPT_STEP: step, GSKILLS_TEST_INTERRUPT_AT: at });

function finishes({ env, paths, edited, target }, step) {
  expect(readJson(paths.unfinished).step).toBe(step);
  expect(gskills(['doctor'], env).out).toContain('stopped before it finished');
  const late = path.join(paths.skills, 'fixture-meeting-prep', 'my-notes.md');
  fs.writeFileSync(late, 'EDITED-AFTER\n');
  const again = gskills(['sync'], env);
  expect([0, 4, 6], again.out).toContain(again.status);
  expect(fs.existsSync(paths.unfinished)).toBe(false);
  expect(readJson(paths.receipt).source.commit).toBe(target.commit);
  const doctor = gskills(['doctor'], env);
  expect(doctor.status, doctor.out).toBe(0);
  expect([edited, late].map((f) => fs.readFileSync(f, 'utf8'))).toEqual(['EDITED-BEFORE\n', 'EDITED-AFTER\n']);
}

describe('gskills sync alone finishes what was killed', () => {
  test.each([
    ['an update', 'runtime', 'touch', false], ['an update', 'skills', 'touch', true], ['an update', 'claude-plugin', 'start', false], ['an update', 'receipt', 'touch', true],
    ['a repeated install with nothing newer out', 'skills', 'start', true], ['a repeated install with nothing newer out', 'receipt', 'touch', false],
  ])('%s, killed in %s (at %s, pin and hold left behind: %p)', (what, step, at, held) => {
    const update = what === 'an update';
    const home = installed('sync-stopped-' + step + update, { held, ...(update ? {} : { fixture: null }) });
    const env = killedIn(home.env, step, at);
    expect((update ? gskills(['sync'], env) : home.repeat(env)).status).not.toBe(0);
    finishes(home, step);
  });
});

test('a scheduled sync of a pinned install says it is unfinished instead of up to date', () => {
  const home = installed('sync-stopped-scheduled', { held: true, fixture: null });
  expect(home.repeat(killedIn(home.env, 'skills', 'start')).status).not.toBe(0);
  const r = gskills(['sync', '--scheduled', '--json'], home.env);
  expect(r.status, r.out).toBe(0);
  expect(JSON.parse(r.stdout.trim().split('\n').at(-1)), r.out).toMatchObject({ status: 'error', code: 'GSKILLS_PARTIAL_INSTALL', side_effects: 'none' });
  finishes(home, 'skills');
});

test('an update makes no needless copy of an edit that is saved', () => {
  const { env, paths, edited } = installed('sync-saved-edit');
  const r = gskills(['sync'], env);
  expect([0, 4, 6], r.out).toContain(r.status);
  expect(r.out).not.toContain('differs from what gskills put there');
  expect(fs.existsSync(path.join(paths.gskills, 'kept-edits'))).toBe(false);
  expect(fs.readFileSync(edited, 'utf8')).toBe('EDITED-BEFORE\n');
});
